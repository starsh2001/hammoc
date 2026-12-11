/**
 * Story 28.3: Harness MCP service.
 *
 * Combines the MCP server definitions the engine reads — the active project's
 * `<projectRoot>/.mcp.json`, the user scope and this project's local scope in
 * the engine's own `~/.claude.json` (`mcpServers` and
 * `projects[<projectRoot>].mcpServers`, RU-10.1.2 #3·#7 — measured with the
 * bundled CLI), and every installed plugin bundle (`<installPath>/.mcp.json` +
 * the `mcpServers` field of `<installPath>/.claude-plugin/plugin.json`) — into a
 * single card list used by the "Harness Workbench → MCP" panel.
 *
 * Spike A routing: `DISABLE_STRATEGY` is wired into every read/list/update
 * path; the post-impl default is `'backup'` (entry moves into a
 * mcp.disabled.json). If Spike A later confirms that Claude Code honors a
 * per-server `enabled` flag on disk, switching the constant to `'flag'` and
 * updating the `disable()` branch of `toggleEnabled()` is the only required change.
 *
 * Earlier builds kept the user scope in `~/.claude/.mcp.json` and the local
 * scope in `<projectRoot>/.mcp.local.json`, neither of which the engine reads.
 * {@link migrateLegacyMcpFiles} moves their servers to the engine's places.
 *
 * Containment guards differ by scope:
 *   - `<projectRoot>/.mcp.json` is the SIBLING of `.claude/`, so the standard
 *     `harnessService` helpers (which clamp to `.claude/`) cannot reach it.
 *     Project-scope reads / writes go through dedicated `MainFileAccessor`
 *     helpers that fs-stat the file directly with a strict containment guard.
 *   - `~/.claude.json` is the engine's file, edited one key at a time through
 *     `utils/engineConfigFile.ts` (atomic, never writes the engine's own changes away).
 *   - plugin reads use `path.resolve()` containment under each plugin's
 *     `installPath`, mirroring `harnessSkillService.enumeratePluginSkills`.
 *   - the `mcp.disabled.json` backup files (project, user, and each project's
 *     local-only one under `~/.claude/local-disabled/<slug>/`) live inside one
 *     of the two `harnessService` scopes, so the round-trip there reuses the
 *     existing clamp.
 */

import path from 'path';
import fs from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import {
  HARNESS_ERRORS,
  type HarnessInstalledPluginEntry,
  type HarnessMcpCard,
  type HarnessMcpCopyRequest,
  type HarnessMcpCopyResponse,
  type HarnessMcpDeleteRequest,
  type HarnessMcpListResponse,
  type HarnessMcpMalformedEntry,
  type HarnessMcpReadResponse,
  type HarnessMcpServerConfig,
  type HarnessMcpServerType,
  type HarnessMcpSource,
  type HarnessMcpSourceFileKind,
  type HarnessMcpSourceLocation,
  type HarnessMcpSourceScope,
  type HarnessMcpUpdateRequest,
  type HarnessMcpUpdateResponse,
  type HarnessEngineJsonNormalizeResponse,
  type HarnessEngineSkippedFile,
  type HarnessPathRef,
} from '@hammoc/shared';
import { harnessService, withFileLock } from './harnessService.js';
import { loadedPluginInstallFor, loadedPluginInstalls } from '../utils/pluginLoadedInstall.js';
import { harnessPluginService } from './harnessPluginService.js';
import { fileWatcherService } from './fileWatcherService.js';
import {
  assertLocalBackupWritable,
  engineProjectKey,
  getEngineConfigPath,
  getUserHarnessRoot,
  localBackupFilePath,
  localBackupRelativePath,
  localBackupNotOwnedField,
  localBackupWithheld,
  resolveHarnessPath,
  resolveProjectRoot,
} from '../utils/harnessPaths.js';
import { pluginManifestMcpParts, pluginMcpFileServers } from '../utils/pluginMcpServers.js';
import { applyJsoncPatch, parseJsoncDocument } from '../utils/structuredEditor.js';
import { parseEngineJson, throwEngineSkipped, toEngineJson } from '../utils/engineJson.js';
import {
  patchEngineConfig,
  readEngineConfig,
  sectionVersion,
  valueAt,
  type EngineConfigRead,
} from '../utils/engineConfigFile.js';
import { createLogger } from '../utils/logger.js';
import { detectSecretsInValue } from '../utils/secretHeuristic.js';
import { assertNoSecretOnShared } from '../utils/assertNoSecretOnShared.js';
import { contentVersion, readTextGeneration } from '../utils/contentVersion.js';

const log = createLogger('harnessMcpService');

/** Spike A outcome — adjust to `'flag'` once Claude Code CLI honors disk `enabled` keys. */
const DISABLE_STRATEGY: 'flag' | 'backup' = 'backup';

/**
 * Where the user scope lives — `mcpServers` of the engine's `~/.claude.json`
 * (RU-10.1.2 #3: the engine does not read `~/.claude/.mcp.json`, measured).
 */
const USER_FILE_KIND = 'claude.json' as const;

/**
 * Priority used to pick a card's `activeScope` when multiple sources exist —
 * the engine's own order for one name: local over project and user (measured).
 */
const SCOPE_PRIORITY: Record<HarnessMcpSourceScope, number> = {
  local: 0,
  project: 1,
  user: 2,
  plugin: 3,
};

/** The scopes a card can be edited in. */
type EditableMcpScope = 'project' | 'user' | 'local';

interface InstalledPluginsFile {
  version?: number;
  plugins?: Record<string, HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry>;
}

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

function isFileNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
}

/**
 * Story 30.1 (Task 1.2): the previous SECRET_PATTERNS / ENV_REF_RE /
 * `detectSecretsInConfig` walker have moved to `utils/secretHeuristic.ts`
 * (`detectSecretsInValue`). MCP's old patterns were stricter than the other
 * three services (40-char anchored base64, anchored bearer); the canonical
 * resolution adopts the looser 32-char unanchored shape so detection is
 * unified across the four harness services. The wrapper below preserves
 * MCP's `{ matched, paths }` external signature.
 */
export interface DetectSecretsResult {
  matched: boolean;
  paths: string[];
}

export function detectSecretsInConfig(
  value: unknown,
  basePath: string[] = [],
): DetectSecretsResult {
  const { matched, paths } = detectSecretsInValue(value, basePath);
  return { matched, paths };
}

const PLUGIN_ROOT_TOKEN = '${CLAUDE_PLUGIN_ROOT}';

function containsPluginRootToken(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(PLUGIN_ROOT_TOKEN);
  if (Array.isArray(value)) return value.some((v) => containsPluginRootToken(v));
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) => containsPluginRootToken(v));
  }
  return false;
}

/** Default-resolve `type` for a config that omitted the key (per official MCP schema). */
function resolveType(config: HarnessMcpServerConfig): HarnessMcpServerType {
  return config.type ?? 'stdio';
}

// ---------------------------------------------------------------------------
// MainFileAccessor — abstracts read / patch over the four "main" file paths:
//   - <projectRoot>/.mcp.json
//   - <projectRoot>/.claude/mcp.disabled.json (backup, project)
//   - the user and local sections of ~/.claude.json (see buildEngineSectionAccessor)
//   - ~/.claude/mcp.disabled.json (backup, global)
// Each accessor exposes the same surface — readMap / patch — so the toggle /
// update / copy / delete code paths do not have to branch on scope.
// ---------------------------------------------------------------------------

/**
 * One read of an MCP file: its servers, mtime, whole text and the content
 * version of that text (RU-15.1 v2 #3). Absent file → mtime '' and version ''.
 */
interface MainFileRead {
  servers: Record<string, HarnessMcpServerConfig>;
  mtime: string;
  version: string;
  rawText: string;
}

interface MainFile {
  /** Returns parsed `mcpServers` map + mtime + version. Empty file → empty map. */
  read(): Promise<MainFileRead>;
  /**
   * Replace `mcpServers.<name>` with `value` (or delete when undefined).
   * `expectedMtime` / `expectedVersion`: what the caller last read — STALE_WRITE
   * when the file moved on (the version also catches a write that kept the mtime).
   */
  patch(
    name: string,
    value: HarnessMcpServerConfig | undefined,
    expectedMtime?: string,
    expectedVersion?: string,
  ): Promise<{ mtime: string; version: string }>;
  /** Absolute path on disk — used to surface the file to the UI. */
  absolutePath: string;
}

async function getProjectMcpFilePath(projectSlug: string): Promise<string> {
  const projectRoot = await resolveProjectRoot(projectSlug);
  return path.join(projectRoot, '.mcp.json');
}

/** Where a scope's servers sit inside `~/.claude.json` — the user scope, or a project's local scope. */
async function engineSectionOf(scope: 'user' | 'local', projectSlug?: string): Promise<string[]> {
  if (scope === 'user') return ['mcpServers'];
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for local scope');
  }
  const projectRoot = await resolveProjectRoot(projectSlug);
  return ['projects', engineProjectKey(projectRoot), 'mcpServers'];
}

/** The servers of one section as read — null when the section is not an object of servers. */
function serversOfSection(section: unknown): Record<string, HarnessMcpServerConfig> | null {
  if (section === undefined) return {};
  return extractServers(section, /*wrapped*/ false);
}

function readEngineSection(cfg: EngineConfigRead, section: string[]): MainFileRead {
  const raw = valueAt(cfg.value, section);
  const servers = serversOfSection(raw);
  if (servers === null) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, `${section.join('.')} of ~/.claude.json is not an object`);
  }
  return { servers, mtime: cfg.mtime, version: sectionVersion(raw), rawText: cfg.text };
}

/**
 * One scope's servers inside the engine's `~/.claude.json` (RU-10.1.2 #3·#7). The
 * engine writes other keys of that file all the time, so `version` names this
 * section's content and is what a write is guarded by: a caller that names a
 * version conflicts only when the section moved; a caller that names only an
 * mtime keeps the whole-file mtime comparison.
 */
function buildEngineSectionAccessor(section: string[]): MainFile {
  const read = async (): Promise<MainFileRead> => readEngineSection(await readEngineConfig(), section);
  return {
    absolutePath: getEngineConfigPath(),
    read,
    async patch(name, value, expectedMtime, expectedVersion) {
      // A private file of this PC — no share-scope secret check (it never reaches a repository).
      const written = await patchEngineConfig([...section, name], value, (current) => {
        const now = readEngineSection(current, section);
        const moved = expectedVersion !== undefined
          ? expectedVersion !== now.version
          : expectedMtime !== undefined && expectedMtime !== now.mtime;
        if (moved) {
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'MCP servers changed on disk', {
            currentMtime: now.mtime,
            currentVersion: now.version,
          });
        }
      });
      return { mtime: written.mtime, version: sectionVersion(valueAt(written.value, section)) };
    },
  };
}

/**
 * STALE_WRITE unless `current` is still what the caller read: same mtime and,
 * when the caller names it, same content version (RU-15.1 v2 #3).
 */
function assertUnchanged(current: MainFileRead, expectedMtime?: string, expectedVersion?: string): void {
  const mtimeMoved = expectedMtime !== undefined && expectedMtime !== current.mtime;
  const contentMoved = expectedVersion !== undefined && expectedVersion !== current.version;
  if (mtimeMoved || contentMoved) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
      currentMtime: current.mtime,
      ...(current.mtime ? { currentVersion: current.version } : {}),
    });
  }
}

function buildHarnessRefAccessor(
  ref: HarnessPathRef,
  absolutePath: string,
): MainFile {
  const read = async (): Promise<MainFileRead> => {
    // The turned-off local servers an unfinished move keeps from this project are not its own:
    // none are listed, none can be turned on (RU-09.1.1 v2 verify30).
    if (await localBackupWithheld(ref)) return { servers: {}, mtime: '', version: '', rawText: '' };
    try {
      // The edit read: full text, a binary file refused as HARNESS_PARSE_ERROR —
      // never an empty document a write would then replace (RU-10.1.2 #17).
      const res = await harnessService.readForEdit(ref);
      const text = res.content;
      const trimmed = text.trim();
      if (!trimmed) return { servers: {}, mtime: res.mtime, version: res.version, rawText: text };
      const parsed = safeParseJsonc(text);
      if (parsed === null) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, `failed to parse ${ref.relativePath}`);
      }
      const servers = extractServers(parsed, /*wrapped*/ true);
      return { servers: servers ?? {}, mtime: res.mtime, version: res.version, rawText: text };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code) {
        return { servers: {}, mtime: '', version: '', rawText: '' };
      }
      throw err;
    }
  };
  return {
    absolutePath,
    read,
    async patch(name, value, expectedMtime, expectedVersion) {
      // Nor can one be turned off into it (verify30).
      await assertLocalBackupWritable(ref);
      const current = await read();
      // Refuse stale writes upfront so we get the conventional 409 envelope
      // even when the file is being created (current.mtime === '').
      assertUnchanged(current, expectedMtime, expectedVersion);
      // Story 30.1 (AC4.b): block writes that would land plaintext secrets
      // in any git-tracked harness-ref MCP file (including the project-scope
      // `mcp.disabled.json` backup). User-scope refs are no-op (guard
      // short-circuits when scope !== 'project').
      if (ref.scope === 'project' && ref.projectSlug) {
        const secrets = detectSecretsInValue(value);
        await assertNoSecretOnShared({
          scope: 'project',
          projectSlug: ref.projectSlug,
          relativePath: `.claude/${ref.relativePath ?? ''}`,
          secretDetected: secrets.matched,
          detectedAt: { paths: secrets.paths },
        });
      }
      const sourceText = current.rawText.length === 0 ? '{}' : current.rawText;
      const patched = applyJsoncPatch(sourceText, [{ path: ['mcpServers', name], value }]);
      // A backup read as missing may sit in a folder that does not exist yet — a fresh
      // project's `.claude/` or a local-only backup's folder (harnessService.write never
      // mkdirs; RU-10.1.2 v2 verify31 신규-A, as the hook writes since #23).
      if (!current.mtime) {
        await fs.mkdir(path.dirname((await resolveHarnessPath(ref)).absolutePath), { recursive: true });
      }
      // The write re-checks the mtime this patch was built on, under the
      // per-file write queue — a save that landed since the read (the secret
      // check above awaits) is a STALE_WRITE, not silently replaced (RU-10.1.2
      // #15); a file read as missing is created exclusively (#16). The version
      // of the text the patch was built on also catches a same-mtime write
      // (RU-15.1 v2 #3).
      const written = current.mtime
        ? await harnessService.write(ref, { content: patched, expectedMtime: current.mtime, expectedVersion: current.version })
        : await harnessService.write(ref, { content: patched }, { exclusiveCreate: true });
      return { mtime: written.mtime, version: written.version };
    },
  };
}

async function buildProjectMcpAccessor(projectSlug: string): Promise<MainFile> {
  const filePath = await getProjectMcpFilePath(projectSlug);
  // Containment guard — strict equality on the resolved sibling so future
  // refactors cannot accidentally widen the surface.
  const projectRoot = path.dirname(filePath);
  if (path.basename(filePath) !== '.mcp.json' || path.dirname(filePath) !== projectRoot) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'project mcp path escapes containment');
  }
  const read = async (): Promise<MainFileRead> => {
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { servers: {}, mtime: '', version: '', rawText: '' };
      }
      throw err;
    }
    if (!stat.isFile()) {
      throwMapped(HARNESS_ERRORS.HARNESS_NOT_A_FILE.code, '.mcp.json is not a regular file');
    }
    // mtime and text through one handle, so `mtime` and `version` name one generation.
    let generation: { mtime: string; content: string };
    try {
      generation = await readTextGeneration(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { servers: {}, mtime: '', version: '', rawText: '' };
      }
      throw err;
    }
    const text = generation.content;
    const mtime = generation.mtime;
    const version = contentVersion(text);
    const trimmed = text.trim();
    if (!trimmed) return { servers: {}, mtime, version, rawText: text };
    // Read the engine's way: a file it skips is not edited in place (RU-10.1.2 v2 #18).
    const doc = parseEngineJson(text);
    if (!doc.ok) {
      if (doc.engineSkipped) {
        throwEngineSkipped('.mcp.json', { target: 'project-mcp', projectSlug, absoluteFile: filePath, mtime, version });
      }
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'failed to parse .mcp.json');
    }
    const servers = extractServers(doc.value, /*wrapped*/ true);
    return { servers: servers ?? {}, mtime, version, rawText: text };
  };
  return {
    absolutePath: filePath,
    read,
    async patch(name, value, expectedMtime, expectedVersion) {
      const current = await read();
      assertUnchanged(current, expectedMtime, expectedVersion);
      // Story 30.1 (AC4.b): block writes that would land plaintext secrets
      // in a git-tracked `.mcp.json`. The MCP project file lives at
      // `<projectRoot>/.mcp.json` (sibling of `.claude/`) which is the
      // canonical relative path the share-scope service expects.
      const secrets = detectSecretsInValue(value);
      await assertNoSecretOnShared({
        scope: 'project',
        projectSlug,
        relativePath: '.mcp.json',
        secretDetected: secrets.matched,
        detectedAt: { paths: secrets.paths },
      });

      const sourceText = current.rawText.length === 0 ? '{}' : current.rawText;
      const patched = applyJsoncPatch(sourceText, [{ path: ['mcpServers', name], value }]);
      return writeProjectFileGuarded(filePath, patched, current);
    },
  };
}

/**
 * Write a project-root MCP file — outside `.claude/`, so not through
 * `harnessService.write` — with the same guard: under the per-file write
 * queue the file must still carry the mtime the caller read (RU-10.1.2 #15),
 * and a file read as missing (`read.mtime` '') must still not exist (#16).
 * RU-15.1 v2 #3: it must also still hold the text the patch was built on
 * (`read.version`) — a write that kept the mtime on a coarse-mtime volume is
 * refused instead of overwritten. Returns the new mtime and content version.
 */
async function writeProjectFileGuarded(
  filePath: string,
  content: string,
  read: { mtime: string; version: string },
): Promise<{ mtime: string; version: string }> {
  const readMtime = read.mtime;
  return withFileLock(filePath, async () => {
    let current: { mtime: string; content: string } | null = null;
    try {
      current = await readTextGeneration(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const currentMtime = current?.mtime ?? '';
    const currentVersion = current ? contentVersion(current.content) : '';
    if (currentMtime !== readMtime || (readMtime !== '' && currentVersion !== read.version)) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
        currentMtime,
        ...(current ? { currentVersion } : {}),
      });
    }
    try {
      await fs.writeFile(filePath, content, { encoding: 'utf-8', flag: readMtime ? 'w' : 'wx' });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        const appeared = await readTextGeneration(filePath).catch(() => null);
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file appeared on disk', appeared
          ? { currentMtime: appeared.mtime, currentVersion: contentVersion(appeared.content) }
          : { currentMtime: '' });
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, `failed to write ${path.basename(filePath)}`);
    }
    fileWatcherService.noteLocalWrite(filePath);
    return { mtime: (await fs.stat(filePath)).mtime.toISOString(), version: contentVersion(content) };
  });
}

/**
 * RU-10.1.2 v2 #18: rewrite the project `.mcp.json` in the engine's form —
 * comments and trailing commas out, nothing else changed — so the engine reads
 * its servers again. `expectedVersion`: the content the person confirmed.
 */
export async function normalizeProjectMcpFile(
  projectSlug: string,
  expectedVersion?: string,
): Promise<HarnessEngineJsonNormalizeResponse> {
  const filePath = await getProjectMcpFilePath(projectSlug);
  let current: { mtime: string; content: string };
  try {
    current = await readTextGeneration(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { success: true, changed: false, mtime: '', version: '' };
    throw err;
  }
  const version = contentVersion(current.content);
  if (expectedVersion !== undefined && expectedVersion !== version) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', { currentMtime: current.mtime, currentVersion: version });
  }
  if (parseEngineJson(current.content).ok) return { success: true, changed: false, mtime: current.mtime, version };
  // Only takes comments out — no secret can land, so the shared-file gate does not apply.
  const written = await writeProjectFileGuarded(filePath, toEngineJson(current.content), { mtime: current.mtime, version });
  return { success: true, changed: true, ...written };
}

async function getMainAccessor(
  scope: EditableMcpScope,
  projectSlug?: string,
): Promise<MainFile> {
  if (scope === 'user' || scope === 'local') {
    if (scope === 'local' && !projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for local scope');
    }
    // Servers an earlier build left where the engine does not look join the engine's place first.
    await migrateLegacyMcpFiles(scope === 'local' ? projectSlug : undefined);
    return buildEngineSectionAccessor(await engineSectionOf(scope, projectSlug));
  }
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for project scope');
  }
  return buildProjectMcpAccessor(projectSlug);
}

async function getBackupAccessor(
  scope: EditableMcpScope,
  projectSlug?: string,
): Promise<MainFile> {
  if (scope === 'user') {
    const filePath = path.join(getUserHarnessRoot(), 'mcp.disabled.json');
    return buildHarnessRefAccessor(
      { scope: 'user', relativePath: 'mcp.disabled.json' },
      filePath,
    );
  }
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `projectSlug required for ${scope} scope`);
  }
  if (scope === 'local') {
    // A turned-off local server stays on this PC — never in the project folder (RU-10.1.2 #7·#9).
    const relativePath = localBackupRelativePath(projectSlug, 'mcp.disabled.json');
    return buildHarnessRefAccessor(
      { scope: 'user', relativePath },
      localBackupFilePath(projectSlug, 'mcp.disabled.json'),
    );
  }
  const projectRoot = await resolveProjectRoot(projectSlug);
  const filePath = path.join(projectRoot, '.claude', 'mcp.disabled.json');
  return buildHarnessRefAccessor(
    { scope: 'project', projectSlug, relativePath: 'mcp.disabled.json' },
    filePath,
  );
}

/** The accessor of the file a resolved source names — the backup or the main file of its scope. */
async function getSourceAccessor(source: HarnessMcpSourceLocation): Promise<MainFile> {
  const scope = source.scope as EditableMcpScope;
  const backup = await getBackupAccessor(scope, source.projectSlug);
  return path.resolve(source.absoluteFile) === path.resolve(backup.absolutePath)
    ? backup
    : getMainAccessor(scope, source.projectSlug);
}

/**
 * RU-10.1.2 #3·#7: move the servers an earlier build saved where the engine does
 * not look — `~/.claude/.mcp.json` (user scope) and `<projectRoot>/.mcp.local.json`
 * (local scope) — into the engine's places in `~/.claude.json`. A name the engine's
 * place already holds with a different entry stays in the old file and is reported
 * (`malformed`) so the user can settle it; a name it holds with the same entry is just
 * dropped from the old file. The old file goes when nothing is left in it. Writes the
 * engine's place first, so an interruption leaves a duplicate, never a loss.
 */
async function migrateLegacyMcpFiles(
  projectSlug?: string,
  malformed?: HarnessMcpMalformedEntry[],
): Promise<void> {
  await migrateLegacyFile(path.join(getUserHarnessRoot(), '.mcp.json'), 'user', undefined, malformed);
  if (projectSlug) {
    const projectRoot = await resolveProjectRoot(projectSlug);
    await migrateLegacyFile(path.join(projectRoot, '.mcp.local.json'), 'local', projectSlug, malformed);
  }
}

async function migrateLegacyFile(
  legacyPath: string,
  scope: 'user' | 'local',
  projectSlug: string | undefined,
  malformed?: HarnessMcpMalformedEntry[],
): Promise<void> {
  await withFileLock(legacyPath, async () => {
    let legacy: { mtime: string; content: string };
    try {
      legacy = await readTextGeneration(legacyPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const report = (serverName: string, reason: string): void => {
      malformed?.push({ scope, absoluteFile: legacyPath, serverName, ...(projectSlug ? { projectSlug } : {}), reason });
    };
    const doc = parseJsoncDocument(legacy.content);
    const legacyServers = doc.ok ? extractServers(doc.value ?? {}, /*wrapped*/ true) : null;
    if (legacyServers === null) {
      report('*', 'not moved to ~/.claude.json: the old file is not valid JSON');
      return;
    }
    const section = await engineSectionOf(scope, projectSlug);
    const moved: string[] = [];
    for (const [name, config] of Object.entries(legacyServers)) {
      const current = readEngineSection(await readEngineConfig(), section).servers[name];
      if (current === undefined) {
        try {
          await patchEngineConfig([...section, name], config, (cfg) => {
            if (readEngineSection(cfg, section).servers[name] !== undefined) {
              throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'server appeared in ~/.claude.json', { currentMtime: cfg.mtime });
            }
          });
        } catch (err) {
          // The name appeared, or the engine kept writing — left for the next pass.
          if ((err as NodeJS.ErrnoException).code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code) continue;
          throw err;
        }
        moved.push(name);
      } else if (isDeepStrictEqual(current, config)) {
        moved.push(name);
      } else {
        report(name, 'not moved to ~/.claude.json: a different server with this name is already there');
      }
    }
    if (moved.length === 0) return;
    let rest = legacy.content;
    for (const name of moved) rest = applyJsoncPatch(rest, [{ path: ['mcpServers', name], value: undefined }]);
    const restDoc = parseJsoncDocument(rest);
    const restValue = restDoc.ok ? restDoc.value : undefined;
    const empty = restValue === undefined || (
      typeof restValue === 'object' && restValue !== null && !Array.isArray(restValue)
      && Object.entries(restValue as Record<string, unknown>).every(([k, v]) =>
        k === 'mcpServers' && v && typeof v === 'object' && Object.keys(v as object).length === 0)
    );
    // Only if the old file is still what was read — a write since then keeps it as it is now.
    const now = await readTextGeneration(legacyPath).catch(() => null);
    if (!now || now.content !== legacy.content) return;
    if (empty) await fs.rm(legacyPath, { force: true });
    else await fs.writeFile(legacyPath, rest, 'utf-8');
    log.info(`moved ${moved.length} MCP server(s) from ${legacyPath} to ~/.claude.json (${section.join('.')})`);
  });
}

/**
 * The server fields the panel's form owns — a form save replaces these and keeps the rest (#6).
 * `enabled` is not one: the form has no switch for it, so it changes only when a request carries it.
 */
const FORM_FIELDS = ['type', 'command', 'args', 'url', 'headers', 'env'] as const;

/** An absent value, an empty list and an empty object say the same thing to the engine. */
function isEmptyFormValue(value: unknown): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  return !!value && typeof value === 'object' && Object.keys(value).length === 0;
}

/** Whether the entry's field and the form's field mean the same to the engine. */
function sameFormMeaning(field: (typeof FORM_FIELDS)[number], written: unknown, sent: unknown): boolean {
  if (field === 'type') return (written ?? 'stdio') === (sent ?? 'stdio');
  if (field === 'args' || field === 'headers' || field === 'env') {
    if (isEmptyFormValue(written) && isEmptyFormValue(sent)) return true;
  }
  return isDeepStrictEqual(written, sent);
}

/**
 * A form field whose meaning the save does not change stays as the user wrote it — a
 * spelled-out default (`"type":"stdio"`, `"args":[]`) is not dropped, an omitted one is
 * not added (RU-10.1.2 v2 #30).
 */
function mergeFormConfig(entry: unknown, config: HarnessMcpServerConfig): HarnessMcpServerConfig {
  const existing = entry && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
  const next: Record<string, unknown> = existing ? { ...existing } : {};
  for (const field of FORM_FIELDS) {
    if (existing && sameFormMeaning(field, existing[field], config[field])) continue;
    if (config[field] !== undefined) next[field] = config[field];
    else delete next[field];
  }
  if (config.enabled !== undefined) next.enabled = config.enabled;
  return next as HarnessMcpServerConfig;
}

class HarnessMcpService {
  // ---- public surface ----------------------------------------------------

  async listCards(currentProjectSlug?: string): Promise<HarnessMcpListResponse> {
    const sources = new Map<string, HarnessMcpSource[]>();
    const malformed: HarnessMcpMalformedEntry[] = [];
    const engineSkipped: HarnessEngineSkippedFile[] = [];

    // Servers an earlier build saved where the engine does not look move to its places first.
    let projectResolved = false;
    if (currentProjectSlug) {
      try {
        await resolveProjectRoot(currentProjectSlug);
        projectResolved = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== HARNESS_ERRORS.HARNESS_ROOT_MISSING.code) throw err;
      }
    }
    const engineConfig = await readEngineConfig().catch((err: NodeJS.ErrnoException) => {
      if (err.code !== HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) throw err;
      malformed.push({ scope: 'user', absoluteFile: getEngineConfigPath(), serverName: '*', reason: 'failed to parse JSON' });
      return null;
    }).then(async (cfg) => {
      // An unreadable engine file takes nothing in; the old files stay until it reads again.
      if (!cfg) return null;
      try {
        await migrateLegacyMcpFiles(projectResolved ? currentProjectSlug : undefined, malformed);
      } catch (err) {
        // A section that is not an object of servers is reported by the enumeration below.
        if ((err as NodeJS.ErrnoException).code !== HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) throw err;
      }
      return readEngineConfig();
    });

    if (currentProjectSlug) {
      try {
        await this.enumerateProjectMcps(currentProjectSlug, sources, malformed, engineSkipped);
        if (engineConfig) await this.enumerateLocalMcps(currentProjectSlug, engineConfig, sources, malformed);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== HARNESS_ERRORS.HARNESS_ROOT_MISSING.code) {
          throw err;
        }
      }
    }

    await this.enumerateUserMcps(engineConfig, sources, malformed);
    const pluginFileEnabled = await this.enumeratePluginMcps(sources, malformed, currentProjectSlug);

    const cards: HarnessMcpCard[] = [];
    for (const [name, entries] of sources) {
      entries.sort((a, b) => SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope]);
      // AC4.e lock: a project / local entry holding a secret (RU-11.3 v2 #21).
      for (const e of entries) {
        if ((e.scope === 'project' || e.scope === 'local') && detectSecretsInConfig(e.config).matched) e.hasSecret = true;
      }
      // Active source = first non-backup; if every source is backup-only, fall
      // back to the first entry so the card still renders (disabled).
      const active = entries.find((e) => !e.disabledByBackup) ?? entries[0];
      // A plugin's servers run only while the plugin is on (RU-10.1.2 #10).
      const enabled = computeEnabled(active)
        && (active.scope !== 'plugin' || pluginFileEnabled.get(active.absoluteFile) !== false);
      cards.push({
        name,
        activeType: resolveType(active.config),
        enabled,
        sources: entries,
        activeScope: active.scope,
      });
    }
    cards.sort((a, b) => a.name.localeCompare(b.name));

    return {
      cards,
      malformed,
      userFileKind: USER_FILE_KIND,
      disableStrategy: DISABLE_STRATEGY,
      engineSkipped,
      ...(DISABLE_STRATEGY === 'backup' ? await localBackupNotOwnedField(currentProjectSlug) : {}),
    };
  }

  async readServer(
    source: HarnessMcpSourceLocation,
    name: string,
  ): Promise<HarnessMcpReadResponse> {
    const { config, raw, mtime, version } = await readServerEntry(source, name);
    return {
      source,
      config,
      raw,
      mtime,
      version,
      disabledByBackup: source.absoluteFile.endsWith('mcp.disabled.json'),
    };
  }

  async updateServer(
    source: HarnessMcpSourceLocation,
    name: string,
    body: HarnessMcpUpdateRequest,
  ): Promise<HarnessMcpUpdateResponse> {
    if (source.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope MCP servers are read-only');
    }
    if (source.scope !== 'project' && source.scope !== 'user' && source.scope !== 'local') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'unsupported source scope for update');
    }

    if (body.enabled !== undefined) {
      return this.toggleEnabled(source, name, body.enabled, body.expectedMtime, body.expectedVersion);
    }

    // The file the entry lives in — the backup for a turned-off server (#8).
    const accessor = await getSourceAccessor(source);
    let nextValue: HarnessMcpServerConfig;
    if (body.raw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.raw);
      } catch (cause) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
          `raw payload is not valid JSON: ${(cause as Error).message}`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'raw payload must be an object');
      }
      nextValue = parsed as HarnessMcpServerConfig;
    } else if (body.config !== undefined) {
      validateConfigShape(body.config);
      // The form edits its own fields; the entry's other fields (`timeout`,
      // `oauth`, `headersHelper`, …) stay (RU-10.1.2 #6).
      nextValue = mergeFormConfig((await accessor.read()).servers[name], body.config);
    } else {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'one of config / raw / enabled is required',
      );
    }

    const result = await accessor.patch(name, nextValue, body.expectedMtime, body.expectedVersion);
    return { success: true, mtime: result.mtime, version: result.version };
  }

  async copyServer(req: HarnessMcpCopyRequest): Promise<HarnessMcpCopyResponse> {
    if (
      req.sourceScope === req.targetScope
      && req.sourceName === req.targetName
      && req.sourceProjectSlug === req.targetProjectSlug
    ) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_MCP_NAME_CONFLICT.code,
        'same-scope copy must use a different targetName',
      );
    }

    const sourceLocation = await resolveSourceLocation({
      scope: req.sourceScope,
      name: req.sourceName,
      projectSlug: req.sourceProjectSlug,
      pluginKey: req.sourcePluginKey,
      fileKind: req.sourceFileKind,
    });

    let sourceConfig: HarnessMcpServerConfig;
    {
      const entry = await readServerEntry(sourceLocation, req.sourceName);
      sourceConfig = entry.config;
    }

    const secrets = detectSecretsInConfig(sourceConfig);
    if (secrets.matched && req.acknowledgedSecret !== true) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
        'secrets detected — client must show the secret-confirmation modal',
        { cause: 'secret-not-acknowledged', details: { paths: secrets.paths } },
      );
    }

    const accessor = await getMainAccessor(req.targetScope, req.targetProjectSlug);
    const existing = await accessor.read();
    const conflicts = Object.prototype.hasOwnProperty.call(existing.servers, req.targetName);

    if (conflicts) {
      switch (req.onConflict) {
        case 'skip':
          return { success: true, finalName: req.targetName, skipped: true };
        case 'overwrite':
          break;
        case 'rename':
          throwMapped(
            HARNESS_ERRORS.HARNESS_MCP_NAME_CONFLICT.code,
            `target name already in use: ${req.targetName}`,
          );
      }
    }

    // Guarded by the target as read above — mtime and the version of its text (RU-15.1 v2 #3).
    await accessor.patch(
      req.targetName,
      sourceConfig,
      existing.mtime || undefined,
      existing.mtime ? existing.version : undefined,
    );

    const warnings: string[] = [];
    if (req.sourceScope === 'plugin' && containsPluginRootToken(sourceConfig)) {
      warnings.push('plugin-root-reference');
    }

    return {
      success: true,
      finalName: req.targetName,
      skipped: false,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async deleteServer(
    source: HarnessMcpSourceLocation,
    name: string,
    body: HarnessMcpDeleteRequest,
  ): Promise<{ success: true }> {
    if (source.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope MCP servers are read-only');
    }
    // Delete from the file the entry lives in — the backup for a turned-off
    // server; a name the file does not hold is not a success (#8).
    const accessor = await getSourceAccessor(source);
    if (!Object.prototype.hasOwnProperty.call((await accessor.read()).servers, name)) {
      throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `server not found: ${name}`);
    }
    await accessor.patch(name, undefined, body.expectedMtime, body.expectedVersion);
    return { success: true };
  }

  /**
   * Story 30.7 (Task A.1): a project-scope MCP save moved to this project's
   * local scope — "Move to local" of the SecretOnShared dialog. RU-10.1.2 #7:
   * the local scope is the one the engine reads, `projects[<projectRoot>].mcpServers`
   * of `~/.claude.json` (it used to be `<projectRoot>/.mcp.local.json`, which
   * neither the engine nor the panel read). That file is private to this PC, so
   * no `.gitignore` is involved. The entry is saved whole; the shared `.mcp.json`
   * entry of the same name stays, and the engine runs the local one (local wins).
   * `expectedMtime` / `expectedVersion` guard the local scope as last read
   * (`version` = that section's content).
   */
  async writeLocalSibling(input: {
    projectSlug: string;
    name: string;
    config: HarnessMcpServerConfig;
    expectedMtime?: string;
    /** The local scope's content version as read (RU-15.1 v2 #3) — checked before `expectedMtime`. */
    expectedVersion?: string;
  }): Promise<{ success: true; mtime: string; version: string; siblingRelativePath: string }> {
    if (!input.projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for sibling save');
    }
    const local = await getMainAccessor('local', input.projectSlug);
    const written = await local.patch(input.name, input.config, input.expectedMtime, input.expectedVersion);
    return {
      success: true,
      mtime: written.mtime,
      version: written.version,
      siblingRelativePath: '~/.claude.json',
    };
  }

  // ---- enumeration -------------------------------------------------------

  private async enumerateProjectMcps(
    projectSlug: string,
    sources: Map<string, HarnessMcpSource[]>,
    malformed: HarnessMcpMalformedEntry[],
    engineSkipped: HarnessEngineSkippedFile[],
  ): Promise<void> {
    const filePath = await getProjectMcpFilePath(projectSlug);
    await readMcpFile({
      absoluteFile: filePath,
      scope: 'project',
      projectSlug,
      sourceFileKind: 'mcp.json',
      form: 'wrapped',
      engine: { target: 'project-mcp', skipped: engineSkipped },
      sources,
      malformed,
    });

    if (DISABLE_STRATEGY === 'backup') {
      const projectRoot = await resolveProjectRoot(projectSlug);
      await readMcpFile({
        absoluteFile: path.join(projectRoot, '.claude', 'mcp.disabled.json'),
        scope: 'project',
        projectSlug,
        sourceFileKind: 'mcp.json',
        form: 'wrapped',
        disabledByBackup: true,
        sources,
        malformed,
      });
    }
  }

  /** This project's local-scope servers in `~/.claude.json`, and their local-only backup (#7). */
  private async enumerateLocalMcps(
    projectSlug: string,
    engineConfig: EngineConfigRead,
    sources: Map<string, HarnessMcpSource[]>,
    malformed: HarnessMcpMalformedEntry[],
  ): Promise<void> {
    addEngineSection({
      cfg: engineConfig,
      section: await engineSectionOf('local', projectSlug),
      scope: 'local',
      projectSlug,
      sources,
      malformed,
    });
    const relativePath = localBackupRelativePath(projectSlug, 'mcp.disabled.json');
    // A turned-off local folder not known to be this project's lists none of its servers
    // (RU-10.1.2 v2 verify16 new-A) — `listCards` names its owner record.
    if (DISABLE_STRATEGY === 'backup' && !(await localBackupWithheld({ scope: 'user', relativePath }))) {
      await readMcpFile({
        absoluteFile: localBackupFilePath(projectSlug, 'mcp.disabled.json'),
        scope: 'local',
        projectSlug,
        sourceFileKind: 'mcp.json',
        form: 'wrapped',
        disabledByBackup: true,
        sources,
        malformed,
      });
    }
  }

  private async enumerateUserMcps(
    engineConfig: EngineConfigRead | null,
    sources: Map<string, HarnessMcpSource[]>,
    malformed: HarnessMcpMalformedEntry[],
  ): Promise<void> {
    if (engineConfig) {
      addEngineSection({ cfg: engineConfig, section: ['mcpServers'], scope: 'user', sources, malformed });
    }

    if (DISABLE_STRATEGY === 'backup') {
      await readMcpFile({
        absoluteFile: path.join(getUserHarnessRoot(), 'mcp.disabled.json'),
        scope: 'user',
        sourceFileKind: 'mcp.json',
        form: 'wrapped',
        disabledByBackup: true,
        sources,
        malformed,
      });
    }
  }

  private async enumeratePluginMcps(
    sources: Map<string, HarnessMcpSource[]>,
    malformed: HarnessMcpMalformedEntry[],
    currentProjectSlug?: string,
  ): Promise<Map<string, boolean>> {
    const fileEnabled = new Map<string, boolean>();
    let installed: InstalledPluginsFile = {};
    try {
      const res = await harnessService.read({
        scope: 'user',
        relativePath: 'plugins/installed_plugins.json',
      });
      const trimmed = (res.content ?? '').trim();
      if (trimmed) {
        try {
          installed = JSON.parse(trimmed) as InstalledPluginsFile;
        } catch {
          return fileEnabled;
        }
      }
    } catch (err) {
      if (isFileNotFound(err)) return fileEnabled;
      throw err;
    }

    // Whether the install that owns each plugin file is on — the plugin panel's rule (#10).
    const pluginEnabled = await harnessPluginService.enabledResolver(currentProjectSlug);
    // One install per plugin key — the one this project loads (RU-10.1.2 v2 #28).
    for (const [pluginKey, entry] of await loadedPluginInstalls(installed.plugins, currentProjectSlug)) {
      const enabled = pluginEnabled(pluginKey, entry);
      const installRoot = path.resolve(entry.installPath);
      const guardedAbs = (abs: string): boolean => {
        const resolved = path.resolve(abs);
        return resolved === installRoot || resolved.startsWith(installRoot + path.sep);
      };

      const markEnabled = (file: string): void => {
        fileEnabled.set(file, enabled || fileEnabled.get(file) === true);
      };
      // Plugin .mcp.json — flat or under an `mcpServers` wrapper, as the engine reads it (#20).
      const pluginMcp = path.join(entry.installPath, '.mcp.json');
      if (guardedAbs(pluginMcp)) {
        markEnabled(pluginMcp);
        await readMcpFile({
          absoluteFile: pluginMcp,
          scope: 'plugin',
          pluginKey,
          sourceFileKind: 'mcp.json',
          form: 'plugin-file',
          engine: {},
          sources,
          malformed,
        });
      }
      // Plugin manifest's mcpServers field — servers, a servers file, or an array of those.
      const pluginManifest = path.join(entry.installPath, '.claude-plugin', 'plugin.json');
      if (guardedAbs(pluginManifest)) {
        markEnabled(pluginManifest);
        const files = await readPluginManifestMcps({
          manifestFile: pluginManifest,
          installRoot,
          pluginKey,
          sources,
          malformed,
        });
        files.forEach(markEnabled);
      }
    }
    return fileEnabled;
  }

  // ---- toggle helpers ---------------------------------------------------

  private async toggleEnabled(
    source: HarnessMcpSourceLocation,
    name: string,
    enabled: boolean,
    expectedMtime?: string,
    expectedVersion?: string,
  ): Promise<HarnessMcpUpdateResponse> {
    const editableScope = source.scope as EditableMcpScope;
    const main = await getMainAccessor(editableScope, source.projectSlug);

    if (DISABLE_STRATEGY === 'flag') {
      // Spike A 경로 1 — write `enabled: true|false` directly. enabled=true
      // deletes the key (default) so the file stays clean when re-enabling.
      const current = await main.read();
      const cfg = current.servers[name];
      if (!cfg) {
        throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `entry not in main: ${name}`);
      }
      const next: HarnessMcpServerConfig = { ...cfg };
      if (enabled) delete next.enabled;
      else next.enabled = false;
      // Guarded by the text `next` was built on unless the caller names its own (RU-15.1 v2 #3).
      const result = await main.patch(name, next, expectedMtime ?? current.mtime, expectedVersion ?? current.version);
      return { success: true, mtime: result.mtime, version: result.version };
    }

    // Spike A 경로 2 — backup file move (default).
    // Either way the local backup is written: refused before the main file is touched (verify32).
    if (editableScope === 'local' && source.projectSlug) {
      await assertLocalBackupWritable({ scope: 'user', relativePath: localBackupRelativePath(source.projectSlug, 'mcp.disabled.json') });
    }
    const backup = await getBackupAccessor(editableScope, source.projectSlug);

    if (enabled) {
      // backup → main: read entry from backup, set on main, delete from backup.
      // `expectedMtime` is the card's own source — the backup file the
      // turned-off entry lives in (RU-10.1.2 #2: it used to be compared with
      // the main file, so turning a server back on was always STALE). The main
      // file is read fresh and written against that read.
      const backupCurrent = await backup.read();
      // RU-15.1 v2 #3: the card's version names the backup's content too.
      assertUnchanged(backupCurrent, expectedMtime, expectedVersion);
      const cfg = backupCurrent.servers[name];
      if (!cfg) {
        throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `entry not in backup: ${name}`);
      }
      const mainCurrent = await main.read();
      if (Object.prototype.hasOwnProperty.call(mainCurrent.servers, name)) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_MCP_NAME_CONFLICT.code,
          `cannot enable: ${name} already exists in main file`,
        );
      }
      const mainWrite = await main.patch(name, cfg, mainCurrent.mtime, mainCurrent.version);
      try {
        await backup.patch(name, undefined, backupCurrent.mtime, backupCurrent.version);
      } catch (err) {
        // Inverse: remove the entry we just added to main so the user is not
        // left with a stale duplicate.
        await main
          .patch(name, undefined, mainWrite.mtime, mainWrite.version)
          .catch((rollbackErr) => {
            log.warn(
              `enable rollback failed for ${name}: ${(rollbackErr as Error).message}`,
            );
          });
        throw err;
      }
      return { success: true, mtime: mainWrite.mtime, version: mainWrite.version };
    }

    // main → backup
    const mainCurrent = await main.read();
    const cfg = mainCurrent.servers[name];
    if (!cfg) {
      throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `entry not in main: ${name}`);
    }
    const backupCurrent = await backup.read();
    const backupWrite = await backup.patch(
      name,
      cfg,
      backupCurrent.mtime || undefined,
      backupCurrent.mtime ? backupCurrent.version : undefined,
    );
    try {
      // Guarded by the text `cfg` was read from unless the caller names its own (RU-15.1 v2 #3).
      const mainWrite = await main.patch(name, undefined, expectedMtime ?? mainCurrent.mtime, expectedVersion ?? mainCurrent.version);
      return { success: true, mtime: mainWrite.mtime, version: mainWrite.version };
    } catch (err) {
      await backup
        .patch(name, undefined, backupWrite.mtime, backupWrite.version)
        .catch((rollbackErr) => {
          log.warn(
            `disable rollback failed for ${name}: ${(rollbackErr as Error).message}`,
          );
        });
      throw err;
    }
  }
}

// ---- shared file-IO helpers (module scope) ---------------------------------

interface ReadFileArgs {
  absoluteFile: string;
  scope: HarnessMcpSourceScope;
  pluginKey?: string;
  projectSlug?: string;
  sourceFileKind: HarnessMcpSourceFileKind;
  /**
   * `wrapped` — the servers sit under `mcpServers`; `plugin-file` — a plugin MCP file,
   * which the engine reads wrapped or flat (RU-10.1.2 v2 #20).
   */
  form: 'wrapped' | 'plugin-file';
  /**
   * A file the engine reads (RU-10.1.2 v2 #18) — read as strict JSON. One it
   * skips (comments / trailing commas) gives no servers: it is reported in
   * `skipped` when Hammoc can rewrite it (`target`), else as malformed. A
   * turned-off server's backup is Hammoc's own file and reads as JSONC.
   */
  engine?: { target?: 'project-mcp'; skipped?: HarnessEngineSkippedFile[] };
  disabledByBackup?: boolean;
  sources: Map<string, HarnessMcpSource[]>;
  malformed: HarnessMcpMalformedEntry[];
}

/** The malformed reason of a plugin file the engine skips. */
const ENGINE_SKIPS_REASON = 'the engine skips this file: comments or trailing commas are not JSON';

/** The cards' sources of one scope's section of `~/.claude.json` (user or local). */
function addEngineSection(args: {
  cfg: EngineConfigRead;
  section: string[];
  scope: 'user' | 'local';
  projectSlug?: string;
  sources: Map<string, HarnessMcpSource[]>;
  malformed: HarnessMcpMalformedEntry[];
}): void {
  const absoluteFile = getEngineConfigPath();
  const raw = valueAt(args.cfg.value, args.section);
  const servers = serversOfSection(raw);
  const where = { scope: args.scope, absoluteFile, ...(args.projectSlug ? { projectSlug: args.projectSlug } : {}) };
  if (servers === null) {
    args.malformed.push({ ...where, serverName: '*', reason: `${args.section.join('.')} is not an object` });
    return;
  }
  // The section's own version, as the accessor reads it — the guard of a write to it.
  const version = sectionVersion(raw);
  for (const [name, config] of Object.entries(servers)) {
    const source: HarnessMcpSource = {
      ...where,
      sourceFileKind: USER_FILE_KIND,
      config,
      mtime: args.cfg.mtime,
      version,
      disabledByBackup: false,
    };
    const list = args.sources.get(name);
    if (list) list.push(source);
    else args.sources.set(name, [source]);
  }
  for (const [name, value] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      args.malformed.push({ ...where, serverName: name, reason: 'server entry is not an object' });
    }
  }
}

interface ParsedMcpFile {
  /** null = the text is not JSONC (or, read the engine's way, not JSON). */
  parsed: unknown;
  /** Read the engine's way: the text is JSONC the engine skips. */
  engineSkipped?: boolean;
  mtime: string;
  version: string;
}

/**
 * A file's parsed text with the mtime and version of the one generation read, so a
 * card's `mtime` and `version` match (RU-15.1 v2 #3). null when the file is missing,
 * not a regular file, unreadable or empty — a missing file is normal.
 */
async function readParsedFile(absoluteFile: string, engine = false): Promise<ParsedMcpFile | null> {
  let stat;
  try {
    stat = await fs.stat(absoluteFile);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let text: string;
  let mtime: string;
  try {
    ({ content: text, mtime } = await readTextGeneration(absoluteFile));
  } catch {
    return null;
  }
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!engine) return { parsed: safeParseJsonc(trimmed), mtime, version: contentVersion(text) };
  const doc = parseEngineJson(text);
  return doc.ok
    ? { parsed: doc.value, mtime, version: contentVersion(text) }
    : { parsed: null, engineSkipped: doc.engineSkipped, mtime, version: contentVersion(text) };
}

type FileSourceArgs = Omit<ReadFileArgs, 'form' | 'engine'>;

function pushFileMalformed(args: FileSourceArgs, serverName: string, reason: string): void {
  args.malformed.push({
    scope: args.scope,
    absoluteFile: args.absoluteFile,
    pluginKey: args.pluginKey,
    projectSlug: args.projectSlug,
    serverName,
    reason,
  });
}

/** Add the servers one file holds to the cards' sources. */
function addFileServers(
  args: FileSourceArgs,
  servers: Record<string, HarnessMcpServerConfig>,
  file: ParsedMcpFile,
): void {
  for (const [name, config] of Object.entries(servers)) {
    const source: HarnessMcpSource = {
      scope: args.scope,
      absoluteFile: args.absoluteFile,
      pluginKey: args.pluginKey,
      projectSlug: args.projectSlug,
      sourceFileKind: args.sourceFileKind,
      config,
      mtime: file.mtime,
      version: file.version,
      disabledByBackup: args.disabledByBackup === true,
    };
    const list = args.sources.get(name);
    if (list) list.push(source);
    else args.sources.set(name, [source]);
  }
}

async function readMcpFile(args: ReadFileArgs): Promise<void> {
  const file = await readParsedFile(args.absoluteFile, args.engine !== undefined);
  if (!file) return;
  if (file.engineSkipped) {
    const target = args.engine?.target;
    if (target && args.engine?.skipped) {
      args.engine.skipped.push({
        target,
        ...(args.projectSlug ? { projectSlug: args.projectSlug } : {}),
        absoluteFile: args.absoluteFile,
        mtime: file.mtime,
        version: file.version,
      });
    } else {
      pushFileMalformed(args, '*', ENGINE_SKIPS_REASON);
    }
    return;
  }
  if (file.parsed === null) {
    pushFileMalformed(args, '*', 'failed to parse JSON');
    return;
  }
  const servers = args.form === 'wrapped' ? extractServers(file.parsed, true) : pluginMcpFileServers(file.parsed);
  if (!servers) {
    pushFileMalformed(
      args,
      '*',
      args.form === 'wrapped' ? 'mcpServers field missing or invalid' : 'expected an object of server entries',
    );
    return;
  }
  addFileServers(args, servers, file);
}

/**
 * The servers of a plugin manifest's `mcpServers` field (RU-10.1.2 v2 #20 new-A) —
 * an object of servers, a servers file inside the plugin, or an array of those, as
 * the engine reads it. A manifest's own servers are sourced to the manifest, a
 * named file's to that file (kind `plugin.json` both, so an entry read resolves
 * through the manifest again). Returns the named files read, besides the manifest.
 */
async function readPluginManifestMcps(args: {
  manifestFile: string;
  installRoot: string;
  pluginKey?: string;
  sources: Map<string, HarnessMcpSource[]>;
  malformed: HarnessMcpMalformedEntry[];
}): Promise<string[]> {
  const base = { scope: 'plugin' as const, pluginKey: args.pluginKey, sourceFileKind: 'plugin.json' as const, sources: args.sources, malformed: args.malformed };
  const manifestArgs: FileSourceArgs = { ...base, absoluteFile: args.manifestFile };
  // The manifest and the server files it names are read the engine's way (RU-10.1.2 v2 #18).
  const manifest = await readParsedFile(args.manifestFile, true);
  if (!manifest) return [];
  if (manifest.parsed === null) {
    pushFileMalformed(manifestArgs, '*', manifest.engineSkipped ? ENGINE_SKIPS_REASON : 'failed to parse JSON');
    return [];
  }
  const parsed = manifest.parsed;
  const parts = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? pluginManifestMcpParts((parsed as Record<string, unknown>).mcpServers, args.installRoot)
    : null;
  if (!parts) {
    pushFileMalformed(manifestArgs, '*', 'mcpServers field missing or invalid');
    return [];
  }
  // The plugin's own `.mcp.json` is read on its own — a manifest naming it adds nothing.
  const pluginMcp = path.resolve(args.installRoot, '.mcp.json');
  const files: string[] = [];
  for (const part of parts) {
    if (part.kind === 'inline') {
      addFileServers(manifestArgs, part.servers, manifest);
      continue;
    }
    if (part.absoluteFile === pluginMcp || files.includes(part.absoluteFile)) continue;
    const fileArgs: FileSourceArgs = { ...base, absoluteFile: part.absoluteFile };
    const file = await readParsedFile(part.absoluteFile, true);
    if (!file) continue;
    if (file.parsed === null) {
      pushFileMalformed(fileArgs, '*', file.engineSkipped ? ENGINE_SKIPS_REASON : 'failed to parse JSON');
      continue;
    }
    const servers = pluginMcpFileServers(file.parsed);
    if (!servers) {
      pushFileMalformed(fileArgs, '*', 'expected an object of server entries');
      continue;
    }
    addFileServers(fileArgs, servers, file);
    files.push(part.absoluteFile);
  }
  return files;
}

interface ReadEntryResult {
  config: HarnessMcpServerConfig;
  raw: string;
  mtime: string;
  /** Content version of the file text the entry was read from (RU-15.1 v2 #3). */
  version: string;
}

async function readServerEntry(
  source: HarnessMcpSourceLocation,
  name: string,
): Promise<ReadEntryResult> {
  if (source.sourceFileKind === 'claude.json' && (source.scope === 'user' || source.scope === 'local')) {
    const { servers, mtime, version } = readEngineSection(
      await readEngineConfig(),
      await engineSectionOf(source.scope, source.projectSlug),
    );
    const config = servers[name];
    if (!config) throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `server not found: ${name}`);
    return { config, raw: JSON.stringify(config, null, 2), mtime, version };
  }
  if (source.scope === 'plugin' && source.sourceFileKind === 'plugin.json') {
    // A manifest's servers may sit in a file it names — resolve them the way the list does.
    const sources = new Map<string, HarnessMcpSource[]>();
    const malformed: HarnessMcpMalformedEntry[] = [];
    await readPluginManifestMcps({
      manifestFile: source.absoluteFile,
      installRoot: path.dirname(path.dirname(source.absoluteFile)),
      pluginKey: source.pluginKey,
      sources,
      malformed,
    });
    const found = sources.get(name)?.[0];
    if (!found) {
      if (malformed.some((m) => m.serverName === '*' && m.reason === ENGINE_SKIPS_REASON)) {
        throwEngineSkipped(path.basename(source.absoluteFile));
      }
      if (malformed.some((m) => m.serverName === '*' && m.reason === 'failed to parse JSON')) {
        throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'failed to parse MCP file');
      }
      throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `server not found: ${name}`);
    }
    return { config: found.config, raw: JSON.stringify(found.config, null, 2), mtime: found.mtime, version: found.version! };
  }
  let stat;
  try {
    stat = await fs.stat(source.absoluteFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `MCP file not found: ${source.absoluteFile}`);
    }
    throw err;
  }
  if (!stat.isFile()) {
    throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, 'MCP source is not a regular file');
  }
  // mtime and text of one generation (RU-15.1 v2 #3).
  const generation = await readTextGeneration(source.absoluteFile).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `MCP file not found: ${source.absoluteFile}`);
    }
    throw err;
  });
  const text = generation.content;
  // A turned-off server's backup is Hammoc's own JSONC file; every other MCP file is read the engine's way (#18).
  const doc = path.basename(source.absoluteFile) === 'mcp.disabled.json' ? null : parseEngineJson(text);
  if (doc && !doc.ok && doc.engineSkipped) throwEngineSkipped(path.basename(source.absoluteFile));
  const parsed = doc ? (doc.ok ? doc.value : null) : safeParseJsonc(text);
  if (parsed === null) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'failed to parse MCP file');
  }
  // A plugin .mcp.json is read wrapped or flat, as the engine does (#20); every other file is wrapped.
  const servers = source.scope === 'plugin' ? pluginMcpFileServers(parsed) : extractServers(parsed, true);
  if (!servers || !servers[name]) {
    throwMapped(HARNESS_ERRORS.HARNESS_MCP_NOT_FOUND.code, `server not found: ${name}`);
  }
  const config = servers[name];
  const raw = JSON.stringify(config, null, 2);
  return { config, raw, mtime: generation.mtime, version: contentVersion(text) };
}

function extractServers(
  parsed: unknown,
  wrapped: boolean,
): Record<string, HarnessMcpServerConfig> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  let servers: unknown;
  if (wrapped) {
    servers = obj.mcpServers;
    if (servers === undefined) return {};
  } else {
    servers = obj;
  }
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
  const result: Record<string, HarnessMcpServerConfig> = {};
  for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    result[name] = value as HarnessMcpServerConfig;
  }
  return result;
}

/** The JSONC parse of the files only Hammoc reads — the backups (RU-10.1.2 #11). null = not JSONC. */
function safeParseJsonc(text: string): unknown {
  const parsed = parseJsoncDocument(text);
  return parsed.ok ? parsed.value : null;
}

interface ResolveSourceArgs {
  scope: HarnessMcpSourceScope;
  name: string;
  projectSlug?: string;
  pluginKey?: string;
  fileKind?: HarnessMcpSourceFileKind;
}

export async function resolveSourceLocation(
  input: ResolveSourceArgs,
): Promise<HarnessMcpSourceLocation> {
  if (input.scope === 'project' || input.scope === 'user' || input.scope === 'local') {
    if (input.scope !== 'user' && !input.projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `projectSlug required for scope=${input.scope}`);
    }
    const scope = input.scope;
    const projectSlug = scope !== 'user' ? input.projectSlug : undefined;
    const location = (absoluteFile: string, sourceFileKind: HarnessMcpSourceFileKind): HarnessMcpSourceLocation => ({
      scope,
      absoluteFile,
      ...(projectSlug ? { projectSlug } : {}),
      sourceFileKind,
    });
    const main = await getMainAccessor(scope, projectSlug);
    // A turned-off server lives in the scope's backup file — resolve it there,
    // so opening, editing, copying and deleting it reach the entry its card
    // shows (RU-10.1.2 #8). A name the main file holds is the main entry.
    if (DISABLE_STRATEGY === 'backup' && !Object.prototype.hasOwnProperty.call((await main.read()).servers, input.name)) {
      const backup = await getBackupAccessor(scope, projectSlug);
      if (Object.prototype.hasOwnProperty.call((await backup.read()).servers, input.name)) {
        return location(backup.absolutePath, 'mcp.json');
      }
    }
    return location(main.absolutePath, scope === 'project' ? 'mcp.json' : USER_FILE_KIND);
  }
  // plugin
  if (!input.pluginKey) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'pluginKey required for scope=plugin');
  }
  const installPath = await readPluginInstallPath(input.pluginKey, input.projectSlug);
  if (!installPath) {
    throwMapped(HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code, `plugin not installed: ${input.pluginKey}`);
  }
  const fileKind = input.fileKind ?? 'mcp.json';
  const fileName = fileKind === 'plugin.json' ? path.join('.claude-plugin', 'plugin.json') : '.mcp.json';
  const absoluteFile = path.join(installPath, fileName);
  // Containment guard for dev-installed (out-of-tree) plugins.
  const root = path.resolve(installPath);
  const abs = path.resolve(absoluteFile);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'plugin file escapes installPath');
  }
  return {
    scope: 'plugin',
    absoluteFile,
    pluginKey: input.pluginKey,
    sourceFileKind: fileKind,
  };
}

/**
 * The install path of plugin `pluginKey` that project `projectSlug` loads — the install the
 * MCP list read its servers from, so a server opened or copied is the one shown (verify19 신규-B).
 */
async function readPluginInstallPath(pluginKey: string, projectSlug: string | undefined): Promise<string | undefined> {
  try {
    const res = await harnessService.read({
      scope: 'user',
      relativePath: 'plugins/installed_plugins.json',
    });
    const trimmed = (res.content ?? '').trim();
    if (!trimmed) return undefined;
    const parsed = JSON.parse(trimmed) as InstalledPluginsFile;
    return (await loadedPluginInstallFor(parsed.plugins?.[pluginKey], projectSlug))?.installPath;
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw err;
  }
}

function computeEnabled(source: HarnessMcpSource): boolean {
  if (DISABLE_STRATEGY === 'flag') {
    return source.config.enabled !== false;
  }
  return !source.disabledByBackup;
}

function validateConfigShape(config: HarnessMcpServerConfig): void {
  const type = resolveType(config);
  if (type === 'stdio') {
    if (!config.command || typeof config.command !== 'string') {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'command is required for stdio');
    }
  } else {
    if (!config.url || typeof config.url !== 'string') {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, `url is required for ${type}`);
    }
    // The engine sends headers on http and sse servers (RU-11.1.2 #7).
    if (type !== 'http' && type !== 'sse' && config.headers && Object.keys(config.headers).length > 0) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'headers only allowed for http and sse');
    }
  }
}

export const harnessMcpService = new HarnessMcpService();
export const SPIKE_RESULTS = {
  disableStrategy: DISABLE_STRATEGY,
  userFileKind: USER_FILE_KIND,
};
