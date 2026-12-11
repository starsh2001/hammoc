/**
 * Story BS-27: Harness output style service.
 *
 * Lists the output styles the engine can run and lets the panel pick one by
 * patching the single `outputStyle` key of one of three settings files:
 *   local   → <project>/.claude/settings.local.json   (CLI `/output-style` default)
 *   project → <project>/.claude/settings.json
 *   user    → ~/.claude/settings.json
 *
 * Two inputs are joined:
 *   - the engine's initialize response (`available_output_styles`,
 *     `output_style`), fetched with a prompt-less bootstrap query run exactly
 *     like a chat session (cwd = project, same settingSources). It is the
 *     single source of truth for style names — built-in names are never
 *     hard-coded here;
 *   - a scan of the style files (user / project / plugin `output-styles/`),
 *     which supplies what the engine does not report: description, source,
 *     `keep-coding-instructions`, `force-for-plugin`, and styles of disabled
 *     plugins.
 *
 * Measured on SDK 0.3.286 (Task 1): plugin styles are namespaced
 * `<plugin>:<name>`; a project file shadows a user file of the same name;
 * `output_style` echoes the resolved settings value as-is and reflects
 * neither force-for-plugin nor an unknown value — both are derived from the
 * file scan below.
 */

import path from 'path';
import fs from 'fs/promises';
import yaml from 'yaml';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  HARNESS_ERRORS,
  HARNESS_OUTPUT_STYLE_DEFAULT,
  HARNESS_OUTPUT_STYLE_TARGETS,
  type HarnessInstalledPluginEntry,
  type HarnessOutputStyleApplyRequest,
  type HarnessOutputStyleApplyResponse,
  type HarnessOutputStyleCard,
  type HarnessOutputStyleListResponse,
  type HarnessOutputStyleSettingsEntry,
  type HarnessOutputStyleTarget,
  type HarnessEngineSkippedFile,
  type HarnessPathRef,
} from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { harnessPluginService } from './harnessPluginService.js';
import { loadedPluginInstall } from '../utils/pluginLoadedInstall.js';
import { projectService } from './projectService.js';
import { resolveBundledBinaryPath } from '../utils/bundledBinaryModelSupport.js';
import { getUserHarnessRoot, resolveHarnessPath } from '../utils/harnessPaths.js';
import { applyJsoncPatch } from '../utils/structuredEditor.js';
import { isNotAFile, parseEngineJson, skippedSettingsFile, throwEngineSkipped } from '../utils/engineJson.js';
import { detectSecretsInText } from '../utils/secretHeuristic.js';
import { assertNoSecretOnShared } from '../utils/assertNoSecretOnShared.js';
import { splitFrontmatterAndBody } from './utils/applyYamlFrontmatterPatch.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('harnessOutputStyleService');

const STYLES_DIR = 'output-styles';
const ENGINE_LOOKUP_TIMEOUT_MS = 10 * 1000;

const SETTINGS_FILE: Record<HarnessOutputStyleTarget, string> = {
  local: 'settings.local.json',
  project: 'settings.json',
  user: 'settings.json',
};

interface InstalledPluginsFile {
  plugins?: Record<string, HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry>;
}

type EngineResult = HarnessOutputStyleListResponse['engine'];

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

function isFileNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code;
}

function withinRoot(absolute: string, root: string): boolean {
  const resolved = path.resolve(absolute);
  const resolvedRoot = path.resolve(root);
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 'true';
}

function settingsRef(target: HarnessOutputStyleTarget, projectSlug: string): HarnessPathRef {
  return target === 'user'
    ? { scope: 'user', relativePath: SETTINGS_FILE.user }
    : { scope: 'project', projectSlug, relativePath: SETTINGS_FILE[target] };
}

/** Flat-only scan — `.md` files directly under `root`. Missing dir → []. */
async function listFlatMdFiles(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
    .map((e) => path.join(root, e.name))
    .sort();
}

interface ParsedStyleFile {
  name: string;
  description?: string;
  keepCodingInstructions: boolean;
  forceForPlugin: boolean;
  parseFailed: boolean;
}

/**
 * Same naming rule as Claude Code: frontmatter `name`, else the file stem.
 * Unparseable frontmatter keeps the file-stem name with no fields.
 */
async function readStyleFile(absoluteFile: string): Promise<ParsedStyleFile | null> {
  let raw: string;
  try {
    raw = await fs.readFile(absoluteFile, 'utf-8');
  } catch {
    return null;
  }
  const stem = path.basename(absoluteFile, path.extname(absoluteFile));
  const fallback: ParsedStyleFile = {
    name: stem,
    keepCodingInstructions: false,
    forceForPlugin: false,
    parseFailed: false,
  };
  const { frontmatterRaw } = splitFrontmatterAndBody(raw);
  if (frontmatterRaw === null) return fallback;
  let data: unknown;
  try {
    data = yaml.parse(frontmatterRaw);
  } catch {
    return { ...fallback, parseFailed: true };
  }
  if (data === null || data === undefined) return fallback;
  if (typeof data !== 'object' || Array.isArray(data)) return { ...fallback, parseFailed: true };
  const fm = data as Record<string, unknown>;
  const name = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : stem;
  return {
    name,
    description: typeof fm.description === 'string' ? fm.description : undefined,
    keepCodingInstructions: isTruthyFlag(fm['keep-coding-instructions']),
    forceForPlugin: isTruthyFlag(fm['force-for-plugin']),
    parseFailed: false,
  };
}

function makeFileCard(
  source: 'user' | 'project' | 'plugin',
  absoluteFile: string,
  parsed: ParsedStyleFile,
  plugin?: { key: string; name: string; enabled: boolean },
): HarnessOutputStyleCard {
  return {
    name: plugin ? `${plugin.name}:${parsed.name}` : parsed.name,
    source,
    description: parsed.description,
    keepCodingInstructions: parsed.keepCodingInstructions,
    // force-for-plugin is a plugin-only field.
    forceForPlugin: source === 'plugin' && parsed.forceForPlugin,
    ...(plugin ? { pluginKey: plugin.key, pluginName: plugin.name, pluginEnabled: plugin.enabled } : {}),
    absoluteFile,
    parseFailed: parsed.parseFailed,
    shadowed: false,
  };
}

async function cardsFromDirectory(
  source: 'user' | 'project',
  root: string,
): Promise<HarnessOutputStyleCard[]> {
  const cards: HarnessOutputStyleCard[] = [];
  for (const file of await listFlatMdFiles(root)) {
    const parsed = await readStyleFile(file);
    if (parsed) cards.push(makeFileCard(source, file, parsed));
  }
  return cards;
}

/** Manifest `outputStyles` (string or array; file or directory). null = field absent. */
async function readManifest(installPath: string): Promise<{ name?: string; outputStyles: string[] | null }> {
  try {
    const raw = await fs.readFile(path.join(installPath, '.claude-plugin', 'plugin.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { name?: unknown; outputStyles?: unknown };
    const name = typeof parsed.name === 'string' && parsed.name ? parsed.name : undefined;
    const field = parsed.outputStyles;
    if (typeof field === 'string' && field) return { name, outputStyles: [field] };
    if (Array.isArray(field)) {
      return { name, outputStyles: field.filter((v): v is string => typeof v === 'string' && v.length > 0) };
    }
    return { name, outputStyles: null };
  } catch {
    return { outputStyles: null };
  }
}

async function pluginStyleFiles(installPath: string, manifestPaths: string[] | null): Promise<string[]> {
  const installRoot = path.resolve(installPath);
  // A manifest `outputStyles` field replaces the default `output-styles/` dir.
  const declared = manifestPaths ?? [STYLES_DIR];
  const files: string[] = [];
  for (const rel of declared) {
    const abs = path.resolve(installRoot, rel.split('/').join(path.sep));
    if (!withinRoot(abs, installRoot)) continue;
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      files.push(...await listFlatMdFiles(abs));
    } else if (stat.isFile() && abs.toLowerCase().endsWith('.md')) {
      files.push(abs);
    }
  }
  return files.filter((f) => withinRoot(f, installRoot));
}

class HarnessOutputStyleService {
  /** Single-flight per project path — concurrent list requests share one engine bootstrap. */
  private engineInflight = new Map<string, Promise<EngineResult>>();

  async list(projectSlug: string): Promise<HarnessOutputStyleListResponse> {
    const projectPath = await this.resolveProjectPath(projectSlug);

    const [engine, { settings, engineSkipped }, fileCards] = await Promise.all([
      this.lookupEngine(projectPath),
      this.readAllSettings(projectSlug),
      this.enumerateFileCards(projectSlug, projectPath),
    ]);

    // Engine names no scanned file accounts for → "built-in / other" cards.
    // On engine failure only the default card remains.
    const fileNames = new Set(fileCards.map((c) => c.name));
    const engineNames = engine.ok ? engine.availableOutputStyles : [HARNESS_OUTPUT_STYLE_DEFAULT];
    const builtinCards: HarnessOutputStyleCard[] = [];
    for (const name of engineNames) {
      if (fileNames.has(name) || builtinCards.some((c) => c.name === name)) continue;
      builtinCards.push({ name, source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false });
    }
    if (!builtinCards.some((c) => c.name === HARNESS_OUTPUT_STYLE_DEFAULT)) {
      builtinCards.unshift({
        name: HARNESS_OUTPUT_STYLE_DEFAULT, source: 'builtin', forceForPlugin: false, parseFailed: false, shadowed: false,
      });
    }
    const cards = [...builtinCards, ...fileCards];

    const top = settings.find((s) => s.value !== undefined);
    const configuredValue = engine.ok
      ? engine.outputStyle
      : (top?.value ?? HARNESS_OUTPUT_STYLE_DEFAULT);
    // Only the engine can tell a value is unknown: without it a name no card accounts
    // for may still be a built-in style (built-in names are never hard-coded here), so
    // the settings value stands — `engine.ok: false` says it is unconfirmed (RU-10.1.2 v2 #21).
    const unknownConfigured = engine.ok
      && configuredValue !== HARNESS_OUTPUT_STYLE_DEFAULT
      && !engine.availableOutputStyles.includes(configuredValue);

    const forcedCard = fileCards.find((c) => c.source === 'plugin' && c.forceForPlugin && c.pluginEnabled);
    const forced = forcedCard
      ? { name: forcedCard.name, pluginName: forcedCard.pluginName!, pluginKey: forcedCard.pluginKey! }
      : undefined;
    const effective = forced?.name ?? (unknownConfigured ? HARNESS_OUTPUT_STYLE_DEFAULT : configuredValue);

    return {
      cards,
      settings,
      engine,
      configured: { value: configuredValue, target: top?.target ?? null },
      effective,
      ...(forced ? { forced } : {}),
      unknownConfigured,
      engineSkipped,
    };
  }

  /**
   * Set (or remove, when `style` is null/default) `outputStyle` in one
   * settings file. JSONC round-trip touches only that key; a missing file is
   * created. Optimistic concurrency against the target file's own mtime.
   */
  async apply(req: HarnessOutputStyleApplyRequest, projectSlug: string): Promise<HarnessOutputStyleApplyResponse> {
    if (!HARNESS_OUTPUT_STYLE_TARGETS.includes(req.target)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, `unknown target: ${String(req.target)}`);
    }
    await this.resolveProjectPath(projectSlug);
    const ref = settingsRef(req.target, projectSlug);
    const current = await this.readSettingsFile(ref);

    if (req.expectedMtime !== undefined && req.expectedMtime !== current.mtime) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'settings file changed on disk', {
        currentMtime: current.mtime,
        currentVersion: current.version,
      });
    }
    // The content version also catches a same-mtime external write (RU-15.1 v2 #3).
    assertReadVersion(current, req.expectedVersion);

    if (current.content === null) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'settings file is not readable text');
    }
    // A style applied in a file the engine skips would not take effect (RU-10.1.2 v2 #18).
    const doc = current.exists ? parseEngineJson(current.content) : null;
    if (doc && !doc.ok && doc.engineSkipped) throwEngineSkipped(ref.relativePath ?? 'settings.json');
    const clear = req.style === null || req.style === HARNESS_OUTPUT_STYLE_DEFAULT;
    if (clear && !current.exists) {
      // Nothing to remove — never create a file just to leave it empty.
      return { success: true, target: req.target, mtime: '', version: '' };
    }

    const source = current.exists && current.content.trim() ? current.content : '{}\n';
    const patched = applyJsoncPatch(source, [
      { path: ['outputStyle'], value: clear ? undefined : req.style },
    ]);

    if (ref.scope === 'project' && ref.projectSlug) {
      // Same shared-file guard as every other project settings writer: the
      // key itself is never a secret, but the rest of the file may be.
      const secrets = detectSecretsInText(patched);
      await assertNoSecretOnShared({
        scope: 'project',
        projectSlug: ref.projectSlug,
        relativePath: `.claude/${ref.relativePath}`,
        secretDetected: secrets.matched,
        detectedAt: { lines: secrets.lines },
      });
    }

    if (!current.exists) {
      // `.claude/` itself may not exist yet in a fresh project.
      const { absolutePath } = await resolveHarnessPath(ref);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    }

    // harnessService.write re-checks the mtime and notes the self-write so
    // the watcher swallows our own echo; a file read as missing is created
    // exclusively (RU-10.1.2 #16).
    const written = current.exists
      ? await harnessService.write(ref, { content: patched, expectedMtime: current.mtime, expectedVersion: current.version })
      : await harnessService.write(ref, { content: patched }, { exclusiveCreate: true });
    return { success: true, target: req.target, mtime: written.mtime, version: written.version };
  }

  // ---- internals ---------------------------------------------------------

  private async resolveProjectPath(projectSlug: string): Promise<string> {
    if (!projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug is required');
    }
    try {
      return await projectService.resolveOriginalPath(projectSlug);
    } catch (err) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `unknown project: ${(err as Error).message}`);
    }
  }

  /**
   * The file's full text through the edit read — `content: null` for a binary
   * (e.g. UTF-16) file, never an empty document a write would replace
   * (RU-10.1.2 #17).
   */
  private async readSettingsFile(
    ref: HarnessPathRef,
  ): Promise<{ exists: boolean; content: string | null; mtime: string; version: string }> {
    try {
      const res = await harnessService.readForEdit(ref);
      return { exists: true, content: res.content, mtime: res.mtime, version: res.version };
    } catch (err) {
      if (isFileNotFound(err)) return { exists: false, content: '', mtime: '', version: '' };
      if ((err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) {
        return { exists: true, content: null, mtime: '', version: '' };
      }
      throw err;
    }
  }

  private async readAllSettings(
    projectSlug: string,
  ): Promise<{ settings: HarnessOutputStyleSettingsEntry[]; engineSkipped: HarnessEngineSkippedFile[] }> {
    const engineSkipped: HarnessEngineSkippedFile[] = [];
    const settings = await Promise.all(
      HARNESS_OUTPUT_STYLE_TARGETS.map(async (target) => {
        const ref = settingsRef(target, projectSlug);
        // A folder where the file goes sets nothing, as the engine reads it — "no value",
        // like an unreadable file; applying a style there is still refused (RU-10.1.2 v2 verify25 #33).
        const file = await this.readSettingsFile(ref).catch((err: unknown) => {
          if (isNotAFile(err)) return { exists: true, content: null, mtime: '', version: '' };
          throw err;
        });
        let value: string | undefined;
        // Tolerant read: a malformed or unreadable file shows as "no value"
        // instead of failing the whole panel (the write path still refuses to
        // patch it). Read the engine's way: a file it skips (comments / trailing
        // commas) sets nothing, so it never reads as the file that set the
        // style (RU-10.1.2 v2 #18).
        const doc = file.content === null ? null : parseEngineJson(file.content);
        const skipped = doc !== null && !doc.ok && doc.engineSkipped;
        if (doc?.ok) {
          const parsed = doc.value;
          const raw = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).outputStyle : undefined;
          if (typeof raw === 'string') value = raw;
        }
        if (skipped) engineSkipped.push(await skippedSettingsFile(ref, file));
        return {
          target,
          ...(value !== undefined ? { value } : {}),
          ...(skipped ? { engineSkipped: true } : {}),
          mtime: file.mtime,
          version: file.version,
        };
      }),
    );
    // Listed in the targets' order (local → project → user), not in the reads' finishing order.
    const order = (f: HarnessEngineSkippedFile): number =>
      HARNESS_OUTPUT_STYLE_TARGETS.findIndex((t) => `${t}-settings` === f.target);
    return { settings, engineSkipped: engineSkipped.sort((a, b) => order(a) - order(b)) };
  }

  private async enumerateFileCards(projectSlug: string, projectPath: string): Promise<HarnessOutputStyleCard[]> {
    const [userCards, projectCards, pluginCards] = await Promise.all([
      cardsFromDirectory('user', path.join(getUserHarnessRoot(), STYLES_DIR)),
      cardsFromDirectory('project', path.join(projectPath, '.claude', STYLES_DIR)),
      this.enumeratePluginCards(projectSlug, projectPath),
    ]);
    // Measured: a project file wins over a user file with the same name.
    const projectNames = new Set(projectCards.map((c) => c.name));
    for (const card of userCards) {
      if (projectNames.has(card.name)) card.shadowed = true;
    }
    return [...userCards, ...projectCards, ...pluginCards];
  }

  private async enumeratePluginCards(projectSlug: string, projectPath: string): Promise<HarnessOutputStyleCard[]> {
    let installed: InstalledPluginsFile = {};
    try {
      const res = await harnessService.read({ scope: 'user', relativePath: 'plugins/installed_plugins.json' });
      const trimmed = (res.content ?? '').trim();
      installed = trimmed ? (JSON.parse(trimmed) as InstalledPluginsFile) : {};
    } catch (err) {
      if (isFileNotFound(err) || err instanceof SyntaxError) return [];
      throw err;
    }

    // Enabled state comes from the plugin service — the project/user routing
    // of `enabledPlugins` is not re-implemented here.
    const { cards: pluginCards } = await harnessPluginService.listCards(projectSlug);

    const cards: HarnessOutputStyleCard[] = [];
    for (const [key, value] of Object.entries(installed.plugins ?? {})) {
      // The install this project actually loads — the rule every plugin component list shares (RU-10.1.2 v2 #28).
      const entry = loadedPluginInstall(value, projectPath);
      if (!entry) continue;
      // A project- or local-scope install's card is the one for this project's path (verify19 신규-A).
      const pluginCard = pluginCards.find((c) => c.key === key && c.scope === entry.scope
        && (entry.scope === 'user' || c.projectPath === entry.projectPath));
      const manifest = await readManifest(entry.installPath);
      const pluginName = manifest.name ?? (key.lastIndexOf('@') > 0 ? key.slice(0, key.lastIndexOf('@')) : key);
      for (const file of await pluginStyleFiles(entry.installPath, manifest.outputStyles)) {
        const parsed = await readStyleFile(file);
        if (!parsed) continue;
        cards.push(makeFileCard('plugin', file, parsed, {
          key,
          name: pluginName,
          enabled: pluginCard?.enabled ?? false,
        }));
      }
    }
    return cards;
  }

  private lookupEngine(projectPath: string): Promise<EngineResult> {
    const existing = this.engineInflight.get(projectPath);
    if (existing) return existing;
    const pending = this.bootstrapEngine(projectPath).finally(() => {
      this.engineInflight.delete(projectPath);
    });
    this.engineInflight.set(projectPath, pending);
    return pending;
  }

  /**
   * Prompt-less bootstrap (accountInfoService pattern): open a query whose
   * prompt never yields, read the initialize response, abort. Same cwd and
   * settingSources as a chat session so the answer is what a session in this
   * project would see. Never throws — failure degrades to `{ ok: false }`.
   */
  private async bootstrapEngine(projectPath: string): Promise<EngineResult> {
    // Story 62.2: this bootstrap runs the project's SessionStart hooks — same preparation as a
    // conversation (the context-builder entry on the shared runner).
    await (await import('./contextBuilderService.js')).contextBuilderService.prepareProject(projectPath);
    const controller = new AbortController();
    const pendingPrompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<SDKUserMessage>> {
            return new Promise((_resolve, reject) => {
              controller.signal.addEventListener('abort', () => reject(new Error('bootstrap aborted')));
            });
          },
        };
      },
    };

    let q: ReturnType<typeof query> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      q = query({
        prompt: pendingPrompt,
        options: {
          cwd: projectPath,
          abortController: controller,
          pathToClaudeCodeExecutable: resolveBundledBinaryPath() ?? undefined,
          permissionMode: 'plan',
          settingSources: ['user', 'project', 'local'],
          includePartialMessages: false,
          stderr: () => {},
        },
      });
      const asked = q.initializationResult();
      // Settles after the abort when the timeout wins — keep that rejection handled.
      asked.catch(() => {});
      const init = await Promise.race([
        asked,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('initialize timeout')), ENGINE_LOOKUP_TIMEOUT_MS);
        }),
      ]);
      if (typeof init?.output_style !== 'string' || !Array.isArray(init.available_output_styles)) {
        log.warn(`engine initialize response carried no output style fields for cwd="${projectPath}"`);
        return { ok: false };
      }
      return {
        ok: true,
        outputStyle: init.output_style,
        availableOutputStyles: init.available_output_styles.filter((n): n is string => typeof n === 'string'),
      };
    } catch (err) {
      log.warn(`engine output style lookup failed for cwd="${projectPath}": ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false };
    } finally {
      if (timer) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
      try {
        await q?.return(undefined);
      } catch {
        // ignore
      }
    }
  }
}

export const harnessOutputStyleService = new HarnessOutputStyleService();
