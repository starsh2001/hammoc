/**
 * Story 28.5: Harness slash-command service.
 *
 * Combines three sources of `.claude/commands/**\/*.md` files into a single tree:
 *   - <projectRoot>/.claude/commands/   (project scope)
 *   - ~/.claude/commands/               (user scope)
 *   - <pluginInstallPath>/commands/     (plugin scope, read-only)
 *
 * Each leaf .md file becomes one card. Frontmatter is YAML (round-trip via
 * `yaml`(eemeli) — see `applyYamlFrontmatterPatch`); body is plain markdown.
 * Path enumeration runs in parallel both across scopes and across files within
 * each scope (Risk #4 mitigation — Promise.all, no serial for-await).
 */

import path from 'path';
import fs from 'fs/promises';
import yaml from 'yaml';
import {
  HARNESS_ERRORS,
  type HarnessCommandCard,
  type HarnessCommandCopyRequest,
  type HarnessCommandCopyResponse,
  type HarnessCommandCreateRequest,
  type HarnessCommandCreateResponse,
  type HarnessCommandDeleteRequest,
  type HarnessCommandDirectoryCopyRequest,
  type HarnessCommandDirectoryCopyResponse,
  type HarnessCommandFrontmatter,
  type HarnessCommandListResponse,
  type HarnessCommandMalformedEntry,
  type HarnessCommandReadResponse,
  type HarnessCommandSourceLocation,
  type HarnessCommandSourceScope,
  type HarnessCommandTokens,
  type HarnessCommandUpdateRequest,
  type HarnessCommandUpdateResponse,
  type HarnessInstalledPluginEntry,
  type HarnessPathRef,
} from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { commandSlashName } from '../utils/commandSlashName.js';
import { harnessPluginService } from './harnessPluginService.js';
import { loadedPluginInstallFor, loadedPluginInstalls } from '../utils/pluginLoadedInstall.js';
import { contentVersion, isStaleWrite, readTextGeneration } from '../utils/contentVersion.js';
import { withoutBom } from '../utils/textEncoding.js';
import { assertProjectPathOnDisk, getUserHarnessRoot, listedEntryTarget, resolveProjectRoot } from '../utils/harnessPaths.js';
import { detectSecretsInText as detectSecretsInTextCanonical } from '../utils/secretHeuristic.js';
import { assertNoSecretOnShared } from '../utils/assertNoSecretOnShared.js';
import {
  applyYamlFrontmatterPatch,
  frontmatterFieldText,
  replaceSecretsWithEnvRefsInMarkdown,
  splitFrontmatterAndBody,
  withoutUnchangedFormKeys,
} from './utils/applyYamlFrontmatterPatch.js';

const SCOPE_PRIORITY: Record<HarnessCommandSourceScope, number> = {
  project: 0,
  user: 1,
  plugin: 2,
};

const COMMANDS_DIR = 'commands';
const MAX_WALK_DEPTH = 32;

// Story 30.1 (Task 1.2): SECRET_PATTERNS / ENV_REF_RE moved to
// `utils/secretHeuristic.ts`. The wrappers below adapt the canonical entry
// point to this service's existing `{ matched, lines }` shape.

const POSITIONAL_ARG_RE = /\$([1-9]\d*)\b/;
const ARGUMENTS_ALL_RE = /\$ARGUMENTS\b/;
const FILE_REF_RE = /(?:^|\s)@([\w./-]+)/;
const BASH_EXEC_RE = /!`[^`]+`/;
const PLUGIN_ROOT_RE = /\$\{CLAUDE_PLUGIN_ROOT\}/;
const BMAD_MARKER_RE = /<!--\s*Powered\s+by\s+BMAD™?\s+Core\s*-->/i;

// eslint-disable-next-line no-control-regex -- OS-reserved control chars are intentional here
const RESERVED_CHARS_RE = /[\\<>:"|?*\x00-\x1F]/;
const TRAILING_DOT_OR_SPACE_RE = /[. ]$/;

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

interface InstalledPluginsFile {
  plugins?: Record<string, HarnessInstalledPluginEntry[] | HarnessInstalledPluginEntry>;
}

// ---------------------------------------------------------------------------
// Path / slash-name conversion
// ---------------------------------------------------------------------------

/**
 * `.md` relative path under commands root → `/A:B:foo` slash name; a plugin's
 * command gets its plugin name in front (`/<plugin>:foo`), the spelling the
 * engine and the chat palette use (RU-10.1.1 v2 verify20 신규-A).
 */
function deriveSlashName(relPathPosix: string, pluginKey?: string): string {
  return commandSlashName(relPathPosix, pluginKey);
}

function toPosixRelative(rel: string): string {
  return rel.replace(/\\/g, '/');
}

/**
 * Validate a relative path under the commands root: forward slashes allowed,
 * OS reserved chars / trailing space-or-dot / `..` traversal rejected,
 * `.md` extension required.
 */
function validateRelativePath(relPosix: string): void {
  if (!relPosix.endsWith('.md')) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      'relativePath must end in .md',
    );
  }
  if (relPosix.includes('..')) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'path traversal denied');
  }
  for (const segment of relPosix.split('/')) {
    if (segment.length === 0) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'empty path segment not allowed',
      );
    }
    if (RESERVED_CHARS_RE.test(segment)) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'OS-reserved characters not allowed in path segments',
      );
    }
    if (TRAILING_DOT_OR_SPACE_RE.test(segment)) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'path segments cannot end with space or dot',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Token / secret / parse helpers
// ---------------------------------------------------------------------------

function analyzeTokens(body: string): HarnessCommandTokens {
  return {
    usesPositionalArgs: POSITIONAL_ARG_RE.test(body),
    usesArgumentsAll: ARGUMENTS_ALL_RE.test(body),
    usesFileRefs: FILE_REF_RE.test(body),
    usesBashExec: BASH_EXEC_RE.test(body),
    usesPluginRoot: PLUGIN_ROOT_RE.test(body),
  };
}

/** Detect the BMad mirror marker within the first 10 lines of the body. */
function detectBmadMirror(body: string): boolean {
  const head = body.split(/\r?\n/).slice(0, 10).join('\n');
  return BMAD_MARKER_RE.test(head);
}

function detectSecretsInText(text: string): { matched: boolean; lines: number[] } {
  const { matched, lines } = detectSecretsInTextCanonical(text);
  return { matched, lines };
}

function detectSecretsInRaw(raw: string): { matched: boolean; lines: number[] } {
  return detectSecretsInText(raw);
}

function parseFrontmatterYaml(raw: string | null): HarnessCommandFrontmatter {
  if (raw === null || raw.trim().length === 0) return {};
  let parsed: unknown;
  let doc: ReturnType<typeof yaml.parseDocument>;
  try {
    doc = yaml.parseDocument(raw);
    if (doc.errors.length > 0) throw doc.errors[0];
    parsed = doc.toJS();
  } catch (cause) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      `failed to parse frontmatter: ${(cause as Error).message}`,
    );
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      'frontmatter must be a YAML mapping',
    );
  }
  const obj = parsed as Record<string, unknown>;
  // Values that are not strings (`argument-hint: [message]`, `description: 42`)
  // show as written, not as blank fields a Form save deletes (verify22 new-A).
  const text = (key: string): string | undefined => frontmatterFieldText(doc, raw, key);
  const out: HarnessCommandFrontmatter = {};
  const description = text('description');
  if (description !== undefined) out.description = description;
  const argumentHint = text('argument-hint');
  if (argumentHint !== undefined) out['argument-hint'] = argumentHint;
  // A YAML list reads as the comma-joined text the Form shows (verify6 new-19b).
  const listedTools = allowedToolsList(obj['allowed-tools']);
  const allowedTools = listedTools ? listedTools.join(', ') : text('allowed-tools');
  if (allowedTools) out['allowed-tools'] = allowedTools;
  // Any model name the engine takes — alias or full model ID (verify6 new-19b).
  const model = text('model');
  if (model) out.model = model;
  return out;
}

/** `allowed-tools` written as a YAML list of strings, or null. */
function allowedToolsList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((t) => typeof t === 'string') ? (value as string[]) : null;
}

/**
 * The key patch a Form save makes of `sourceText`: a field sent back as the
 * read showed it keeps its text — an `allowed-tools` list shown joined stays
 * the list it was (verify6 new-19b), `argument-hint: [message]` stays as
 * written (verify22 new-A).
 */
function formPatchFor(sourceText: string, fm: HarnessCommandFrontmatter): Record<string, unknown> {
  let shown: HarnessCommandFrontmatter | undefined;
  try {
    shown = parseFrontmatterYaml(splitFrontmatterAndBody(sourceText).frontmatterRaw);
  } catch {
    shown = undefined;
  }
  return withoutUnchangedFormKeys(frontmatterToPatchObject(fm), shown);
}

function frontmatterToPatchObject(
  fm: HarnessCommandFrontmatter,
): Record<string, unknown> {
  return {
    description: fm.description,
    'argument-hint': fm['argument-hint'],
    'allowed-tools': fm['allowed-tools'],
    model: fm.model,
  };
}

/**
 * The editor's save — `raw` alone, or `frontmatter` and/or `body` together: one screen
 * of edits is one write under one generation check (RU-11.1.1 v2 verify6 new-E).
 */
type CommandEdit = Pick<HarnessCommandUpdateRequest, 'frontmatter' | 'body' | 'raw'>;

/**
 * The file text an edit makes of `sourceText` (the text on disk), checked the
 * way the list reads it: a frontmatter that does not parse as a YAML mapping
 * is `HARNESS_PARSE_ERROR`, not a write that drops the command from the list
 * (RU-10.1.1 verify6 #15 — raw saves, and a body saved into a file with no
 * frontmatter, become the whole file).
 */
function composeCommandEdit(sourceText: string, edit: CommandEdit): string {
  const text = composeCommandText(sourceText, edit);
  parseFrontmatterYaml(splitFrontmatterAndBody(text).frontmatterRaw);
  return text;
}

function composeCommandText(sourceText: string, edit: CommandEdit): string {
  // raw — replace the entire file (frontmatter + body in one pass).
  if (edit.raw !== undefined) return edit.raw;
  let text = sourceText;
  if (edit.frontmatter !== undefined) {
    text = applyYamlFrontmatterPatch(text, formPatchFor(text, edit.frontmatter));
  }
  if (edit.body !== undefined) {
    // Replace just the markdown portion. Keep frontmatter byte-for-byte; with
    // no frontmatter the body is the whole file (`head` is empty).
    text = `${splitFrontmatterAndBody(text).head}${edit.body}`;
  }
  return text;
}

function assertEdit(edit: CommandEdit): void {
  const hasRaw = edit.raw !== undefined;
  const hasParts = edit.frontmatter !== undefined || edit.body !== undefined;
  if (hasRaw === hasParts) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      'either raw alone, or frontmatter and/or body, is required',
    );
  }
}

// ---------------------------------------------------------------------------
// Roots / containment
// ---------------------------------------------------------------------------

function userCommandsRoot(): string {
  return path.join(getUserHarnessRoot(), COMMANDS_DIR);
}

async function projectCommandsRoot(projectSlug: string): Promise<{ root: string; projectRoot: string }> {
  const projectRoot = await resolveProjectRoot(projectSlug);
  const root = path.join(projectRoot, '.claude', COMMANDS_DIR);
  // A commands folder that is a link out of the project is not read (#10).
  await assertProjectPathOnDisk(root, projectRoot);
  return { root, projectRoot };
}

function pluginCommandsRoots(installPath: string): string[] {
  return [path.join(installPath, COMMANDS_DIR)];
}

function withinRoot(absolute: string, root: string): boolean {
  const resolved = path.resolve(absolute);
  const resolvedRoot = path.resolve(root);
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

async function readInstalledPlugins(): Promise<InstalledPluginsFile> {
  try {
    const res = await harnessService.read({
      scope: 'user',
      relativePath: 'plugins/installed_plugins.json',
    });
    const trimmed = (res.content ?? '').trim();
    if (!trimmed) return {};
    try {
      return JSON.parse(trimmed) as InstalledPluginsFile;
    } catch {
      return {};
    }
  } catch (err) {
    if (isFileNotFound(err)) return {};
    throw err;
  }
}

/**
 * `.md` files under `root`, links followed (RU-10.1.1 verify6 #16 — the #10
 * owner decision lets a listing reach what a read may). `within` (a project or
 * plugin root) keeps a link whose real location leaves it out of the list.
 * A folder link back to an ancestor of the walk ends; one to any other folder
 * (a sibling under another name) is walked like a file link is listed — the
 * real folder and the link both list (RU-10.1.1 verify7 new-16b).
 */
async function walkMdFiles(root: string, within?: string): Promise<string[]> {
  const bound = within === undefined ? undefined : await fs.realpath(within).catch(() => path.resolve(within));
  const out: string[] = [];
  const ancestors = new Set<string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) return;
    const target = await listedEntryTarget(dir, bound);
    if (!target?.isDirectory || ancestors.has(target.key)) return;
    ancestors.add(target.key);
    try {
      await walkEntries(dir, depth);
    } finally {
      ancestors.delete(target.key);
    }
  };
  const walkEntries = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, depth + 1);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.md')) out.push(abs);
      } else if (entry.isSymbolicLink()) {
        const linked = await listedEntryTarget(abs, bound);
        if (linked?.isDirectory) await walk(abs, depth + 1);
        else if (linked?.isFile && entry.name.endsWith('.md')) out.push(abs);
      }
    }
  };
  await walk(root, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Card construction (file → card)
// ---------------------------------------------------------------------------

interface ReadFileResult {
  raw: string;
  mtime: string;
  /** Content version of `raw` (RU-15.1 v2 #3). */
  version: string;
  frontmatter: HarnessCommandFrontmatter;
  body: string;
}

/** mtime + text of an existing command file; a file gone since the stat is COMMAND_NOT_FOUND. */
async function readCommandGeneration(absolute: string): Promise<{ mtime: string; content: string }> {
  try {
    return await readTextGeneration(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throwMapped(HARNESS_ERRORS.HARNESS_COMMAND_NOT_FOUND.code, 'command not found');
    }
    throw err;
  }
}

async function readMdFile(absolute: string): Promise<ReadFileResult | { malformed: string }> {
  let stat: import('fs').Stats;
  try {
    stat = await fs.stat(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { malformed: 'file not found' };
    }
    throw err;
  }
  if (!stat.isFile()) {
    return { malformed: 'not a regular file' };
  }
  // mtime and text of one generation, so `mtime` + `version` name what `raw` is.
  let raw: string;
  let mtime: string;
  try {
    ({ mtime, content: raw } = await readTextGeneration(absolute));
  } catch {
    return { malformed: 'failed to read' };
  }
  const { frontmatterRaw, body } = splitFrontmatterAndBody(raw);
  let frontmatter: HarnessCommandFrontmatter;
  try {
    frontmatter = parseFrontmatterYaml(frontmatterRaw);
  } catch (err) {
    return { malformed: (err as Error).message };
  }
  return { raw, mtime, version: contentVersion(raw), frontmatter, body };
}

function makeCard(
  scope: HarnessCommandSourceScope,
  rootAbs: string,
  fileAbs: string,
  frontmatter: HarnessCommandFrontmatter,
  body: string,
  mtime: string,
  version: string,
  extra: { projectSlug?: string; pluginKey?: string },
): HarnessCommandCard {
  const relativePath = toPosixRelative(path.relative(rootAbs, fileAbs));
  return {
    scope,
    absoluteFile: fileAbs,
    pluginKey: extra.pluginKey,
    projectSlug: extra.projectSlug,
    relativePath,
    slashName: deriveSlashName(relativePath, scope === 'plugin' ? extra.pluginKey : undefined),
    frontmatter,
    tokens: analyzeTokens(body),
    mtime,
    version,
    isBmadMirror: detectBmadMirror(body),
  };
}

async function enumerateScopeCommands(
  scope: HarnessCommandSourceScope,
  rootAbs: string,
  extra: { projectSlug?: string; pluginKey?: string },
  within?: string,
): Promise<{ cards: HarnessCommandCard[]; malformed: HarnessCommandMalformedEntry[] }> {
  const files = await walkMdFiles(rootAbs, within);
  const reads = files.map(async (abs) => {
    const result = await readMdFile(abs);
    if ('malformed' in result) {
      return { kind: 'malformed' as const, entry: { abs, reason: result.malformed } };
    }
    const card = makeCard(scope, rootAbs, abs, result.frontmatter, result.body, result.mtime, result.version, extra);
    // AC4.e lock: a project command holding a secret (RU-11.3 v2 #21).
    if (scope === 'project' && detectSecretsInRaw(result.raw).matched) card.hasSecret = true;
    return { kind: 'card' as const, card };
  });
  const settled = await Promise.all(reads);
  const cards: HarnessCommandCard[] = [];
  const malformed: HarnessCommandMalformedEntry[] = [];
  for (const r of settled) {
    if (r.kind === 'card') cards.push(r.card);
    else malformed.push({
      scope,
      absoluteFile: r.entry.abs,
      pluginKey: extra.pluginKey,
      projectSlug: extra.projectSlug,
      reason: r.entry.reason,
    });
  }
  return { cards, malformed };
}

async function enumeratePluginCommands(currentProjectSlug?: string): Promise<{
  cards: HarnessCommandCard[];
  malformed: HarnessCommandMalformedEntry[];
}> {
  const installed = await readInstalledPlugins();
  const tasks: Array<Promise<{ cards: HarnessCommandCard[]; malformed: HarnessCommandMalformedEntry[] }>> = [];
  // One install per plugin key — the one this project loads (RU-10.1.2 v2 #28).
  for (const [pluginKey, entry] of await loadedPluginInstalls(installed.plugins, currentProjectSlug)) {
    for (const root of pluginCommandsRoots(entry.installPath)) {
      tasks.push(
        (async () => {
          // Path containment: every walked file must remain under installPath.
          try {
            const stat = await fs.stat(root);
            if (!stat.isDirectory()) return { cards: [], malformed: [] };
          } catch {
            return { cards: [], malformed: [] };
          }
          const installRoot = path.resolve(entry.installPath);
          if (!withinRoot(root, installRoot)) {
            return { cards: [], malformed: [] };
          }
          // Each card names the project whose loaded install it came from — opening or copying
          // it finds the command again in that install (verify19 신규-B).
          const out = await enumerateScopeCommands('plugin', root, { pluginKey, projectSlug: currentProjectSlug }, installRoot);
          // Filter any walked file that escaped containment (defensive).
          out.cards = out.cards.filter((c) => withinRoot(c.absoluteFile, installRoot));
          return out;
        })(),
      );
    }
  }
  const settled = await Promise.all(tasks);
  const cards: HarnessCommandCard[] = [];
  const malformed: HarnessCommandMalformedEntry[] = [];
  for (const part of settled) {
    cards.push(...part.cards);
    malformed.push(...part.malformed);
  }
  return { cards, malformed };
}

// ---------------------------------------------------------------------------
// Source resolution
// ---------------------------------------------------------------------------

async function resolveCommandsRoot(
  scope: HarnessCommandSourceScope,
  projectSlug?: string,
  pluginKey?: string,
): Promise<{ root: string; pluginInstallRoot?: string; projectRoot?: string }> {
  if (scope === 'project') {
    if (!projectSlug) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_ROOT_MISSING.code,
        'projectSlug required for scope=project',
      );
    }
    return projectCommandsRoot(projectSlug);
  }
  if (scope === 'user') {
    return { root: userCommandsRoot() };
  }
  if (!pluginKey) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'pluginKey required for scope=plugin');
  }
  const installed = await readInstalledPlugins();
  // The install the list read its cards from — the one this project loads (verify19 신규-B).
  const first = await loadedPluginInstallFor(installed.plugins?.[pluginKey], projectSlug);
  if (!first) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code,
      `plugin not installed: ${pluginKey}`,
    );
  }
  return { root: path.join(first.installPath, COMMANDS_DIR), pluginInstallRoot: path.resolve(first.installPath) };
}

async function resolveAbsoluteFile(
  scope: HarnessCommandSourceScope,
  relPosix: string,
  projectSlug?: string,
  pluginKey?: string,
): Promise<{ abs: string; root: string; pluginInstallRoot?: string }> {
  validateRelativePath(relPosix);
  const { root, pluginInstallRoot, projectRoot } = await resolveCommandsRoot(scope, projectSlug, pluginKey);
  const native = relPosix.split('/').join(path.sep);
  const abs = path.resolve(root, native);
  if (!withinRoot(abs, root)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'path escapes commands root');
  }
  if (projectRoot) await assertProjectPathOnDisk(abs, projectRoot);
  if (pluginInstallRoot && !withinRoot(abs, pluginInstallRoot)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'plugin file escapes installPath');
  }
  return { abs, root, pluginInstallRoot };
}

function makeSourceLocation(
  scope: HarnessCommandSourceScope,
  abs: string,
  relPosix: string,
  projectSlug?: string,
  pluginKey?: string,
): HarnessCommandSourceLocation {
  return {
    scope,
    absoluteFile: abs,
    pluginKey,
    projectSlug,
    relativePath: relPosix,
    slashName: deriveSlashName(relPosix, scope === 'plugin' ? pluginKey : undefined),
  };
}

// ---------------------------------------------------------------------------
// Build the chat slash-palette dedup set (same logic as commandService.scanAgents/scanTasks)
// ---------------------------------------------------------------------------

interface BmadCoreScan {
  slashPrefix: string;
  agentIds: Set<string>;
  taskNames: Set<string>;
}

async function scanBmadCoreSlashNames(projectSlug: string): Promise<BmadCoreScan | null> {
  let projectRoot: string;
  try {
    projectRoot = await resolveProjectRoot(projectSlug);
  } catch (err) {
    // An unresolved project has no BMad commands — the list still renders (RU-10.1.2 v2 #19).
    if ((err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_ROOT_MISSING.code) return null;
    throw err;
  }
  const bmadRoot = path.join(projectRoot, '.bmad-core');
  try {
    const stat = await fs.stat(bmadRoot);
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }
  let slashPrefix = 'BMad';
  try {
    const cfg = await fs.readFile(path.join(bmadRoot, 'core-config.yaml'), 'utf-8');
    const parsed = yaml.parse(cfg) as { slashPrefix?: string } | null;
    if (parsed && typeof parsed.slashPrefix === 'string' && parsed.slashPrefix.length > 0) {
      slashPrefix = parsed.slashPrefix;
    }
  } catch {
    // default 'BMad'
  }
  const agentIds = new Set<string>();
  try {
    const files = await fs.readdir(path.join(bmadRoot, 'agents'));
    for (const f of files) {
      if (!f.endsWith('.md')) continue;
      // Use file basename as agent id fallback — commandService uses YAML
      // parse, but for de-dup we only need the slash-name string match. The
      // BMad mirror file name is `<id>.md` so the basename equals the id.
      agentIds.add(f.replace(/\.md$/, ''));
    }
  } catch {
    // no agents dir
  }
  const taskNames = new Set<string>();
  try {
    const files = await fs.readdir(path.join(bmadRoot, 'tasks'));
    for (const f of files) {
      if (f.endsWith('.md')) taskNames.add(f.replace(/\.md$/, ''));
    }
  } catch {
    // no tasks dir
  }
  return { slashPrefix, agentIds, taskNames };
}

function bmadPaletteSlashNames(scan: BmadCoreScan): Set<string> {
  const out = new Set<string>();
  for (const id of scan.agentIds) out.add(`/${scan.slashPrefix}:agents:${id}`);
  for (const name of scan.taskNames) out.add(`/${scan.slashPrefix}:tasks:${name}`);
  return out;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

class HarnessCommandService {
  async listCards(currentProjectSlug?: string): Promise<HarnessCommandListResponse> {
    const projectTask: Promise<{
      cards: HarnessCommandCard[];
      malformed: HarnessCommandMalformedEntry[];
    }> = currentProjectSlug
      ? (async () => {
          try {
            const { root, projectRoot } = await projectCommandsRoot(currentProjectSlug);
            return enumerateScopeCommands('project', root, { projectSlug: currentProjectSlug }, projectRoot);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            // A commands folder linked out of the project is not listed (#10).
            if (code === HARNESS_ERRORS.HARNESS_ROOT_MISSING.code || code === HARNESS_ERRORS.HARNESS_PATH_DENIED.code) {
              return { cards: [], malformed: [] };
            }
            throw err;
          }
        })()
      : Promise.resolve({ cards: [], malformed: [] });

    const userTask = enumerateScopeCommands('user', userCommandsRoot(), {});
    const pluginTask = enumeratePluginCommands(currentProjectSlug);
    const bmadTask = currentProjectSlug ? scanBmadCoreSlashNames(currentProjectSlug) : Promise.resolve(null);
    const enabledTask = harnessPluginService.enabledResolver(currentProjectSlug);

    const [projectPart, userPart, pluginPart, bmadScan, pluginEnabled] = await Promise.all([
      projectTask,
      userTask,
      pluginTask,
      bmadTask,
      enabledTask,
    ]);

    const cards = [...projectPart.cards, ...userPart.cards, ...pluginPart.cards];
    const malformed = [...projectPart.malformed, ...userPart.malformed, ...pluginPart.malformed];

    cards.sort((a, b) => {
      const sd = SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
      if (sd !== 0) return sd;
      return a.relativePath.localeCompare(b.relativePath);
    });

    // De-dup count vs BMad palette
    const bmadSlashes = bmadScan ? bmadPaletteSlashNames(bmadScan) : new Set<string>();
    const seen = new Set<string>();
    let paletteVisibleCount = 0;
    for (const c of cards) {
      // A plugin that is off has no commands in the palette (verify6 #18) — its cards still list.
      if (c.scope === 'plugin' && c.pluginKey && !pluginEnabled(c.pluginKey)) continue;
      if (bmadSlashes.has(c.slashName)) continue;
      if (seen.has(c.slashName)) continue;
      seen.add(c.slashName);
      paletteVisibleCount += 1;
    }

    return { cards, malformed, paletteVisibleCount };
  }

  async readCommand(loc: HarnessCommandSourceLocation): Promise<HarnessCommandReadResponse> {
    const result = await readMdFile(loc.absoluteFile);
    if ('malformed' in result) {
      throwMapped(HARNESS_ERRORS.HARNESS_COMMAND_NOT_FOUND.code, result.malformed);
    }
    // The editor gets the text without the file's UTF-8 BOM (the save puts it
    // back) — `body` too when there is no frontmatter, as it is then the file.
    // `version` stays the file's (RU-10.1.1 v2 #22).
    const body = result.body === result.raw ? withoutBom(result.body) : result.body;
    return {
      source: loc,
      frontmatter: result.frontmatter,
      body,
      raw: withoutBom(result.raw),
      mtime: result.mtime,
      version: result.version,
      isBmadMirror: detectBmadMirror(body),
    };
  }

  async createCommand(req: HarnessCommandCreateRequest): Promise<HarnessCommandCreateResponse> {
    const relPosix = toPosixRelative(req.relativePath);
    const { abs } = await resolveAbsoluteFile(req.scope, relPosix, req.projectSlug);

    // Refuse if the target exists.
    try {
      await fs.stat(abs);
      throwMapped(
        HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code,
        `command already exists at ${relPosix}`,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code) {
        throw err;
      }
      // ENOENT — proceed.
    }

    // Build initial body. Frontmatter only emitted when at least one field is set.
    const fm = req.frontmatter ?? {};
    const body = req.body ?? '';
    const initial = applyYamlFrontmatterPatch(body, frontmatterToPatchObject(fm));

    // Ensure parent directory exists (recursive) — ~/.claude/commands/ may not
    // exist yet on a fresh disk per AC1(a) "global directory empty / create on
    // first card".
    await fs.mkdir(path.dirname(abs), { recursive: true });

    // Story 30.1 (AC4.b) applies to creation too (RU-10.1.1 #4): a new
    // git-tracked command must not start out with a plaintext secret.
    await this.assertNoSecretOnSharedCommand(req.scope, req.projectSlug, relPosix, initial);

    // Use harnessService.write so the existing watcher self-write suppression
    // applies. It requires a valid HarnessPathRef → translate from scope.
    // Exclusive create: a file that appeared after the existence check above
    // is not overwritten (RU-10.1.1 #9).
    const ref = await this.buildEditableRef(req.scope, relPosix, req.projectSlug);
    const written = await harnessService.write(ref, { content: initial }, { exclusiveCreate: true });

    return {
      success: true,
      source: makeSourceLocation(req.scope, abs, relPosix, req.projectSlug),
      mtime: written.mtime,
      version: written.version,
    };
  }

  async updateCommand(
    loc: HarnessCommandSourceLocation,
    body: HarnessCommandUpdateRequest,
  ): Promise<HarnessCommandUpdateResponse> {
    if (loc.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope commands are read-only');
    }
    const editableScope = loc.scope as 'project' | 'user';
    assertEdit(body);

    const ref = await this.buildEditableRef(editableScope, loc.relativePath, loc.projectSlug);
    const current = await harnessService.readForEdit(ref);
    const sourceText = current.content;
    if (body.expectedMtime !== undefined && body.expectedMtime !== current.mtime) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
        currentMtime: current.mtime,
        currentVersion: current.version,
      });
    }
    // The content version also catches a same-mtime external write (RU-15.1 v2 #3).
    assertReadVersion(current, body.expectedVersion);

    const nextText = composeCommandEdit(sourceText, body);

    // Story 30.1 (AC4.b): block writes to git-tracked command files when
    // a plaintext secret is detected (matches the existing copy-flow
    // detection scope — full-text scan).
    await this.assertNoSecretOnSharedCommand(editableScope, loc.projectSlug, loc.relativePath, nextText);

    // Guarded by the version of the text the edit was built on (RU-15.1 v2 #3).
    const written = await harnessService.write(ref, {
      content: nextText,
      expectedMtime: current.mtime,
      expectedVersion: current.version,
    });

    const { body: nextBody } = splitFrontmatterAndBody(nextText);
    return {
      success: true,
      mtime: written.mtime,
      version: written.version,
      slashName: deriveSlashName(loc.relativePath),
      tokens: analyzeTokens(nextBody),
    };
  }

  /**
   * Story 30.7 (Task B.2): rewrite every detected secret in the file —
   * frontmatter and body, the text the share-scope guard scans — as an
   * `${ENV_REF}` placeholder using Story 30.5's `applyPolicyToText` rule
   * (single source of truth shared with the bundle exporter); lines without a
   * secret keep their bytes (RU-10.1.1 verify24 new-A: only the body was
   * rewritten, so a frontmatter secret came back as the same block). The save
   * still flows through `harnessService.write`, so the canonical share-scope /
   * stale-mtime / watcher-suppression guards remain unchanged — the only
   * difference from `updateCommand` is the substitution and the secret guard
   * re-checking the rewritten text.
   *
   * RU-11.3 v2 #3: `edit` is the save the share-scope guard refused — the text
   * substituted is the one that save would have written, so the edit is kept
   * (the file on disk holds neither the edit nor its secret).
   */
  async replaceSecretWithEnvRef(input: {
    scope: 'project' | 'user';
    projectSlug?: string;
    relativePath: string;
    expectedMtime?: string;
    /** Content version last read (RU-15.1 v2 #3). */
    expectedVersion?: string;
    edit?: CommandEdit;
  }): Promise<{ success: true; mtime: string; version: string; replacedCount: number; slashName: string }> {
    if (input.edit) assertEdit(input.edit);
    const ref = await this.buildEditableRef(input.scope, input.relativePath, input.projectSlug);
    const current = await harnessService.readForEdit(ref);
    const sourceText = input.edit ? composeCommandEdit(current.content, input.edit) : current.content;
    if (input.expectedMtime !== undefined && input.expectedMtime !== current.mtime) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
        currentMtime: current.mtime,
        currentVersion: current.version,
      });
    }
    // The content version also catches a same-mtime external write (RU-15.1 v2 #3).
    assertReadVersion(current, input.expectedVersion);
    const slashName = deriveSlashName(input.relativePath);
    const policyResult = replaceSecretsWithEnvRefsInMarkdown(sourceText, { domain: 'command', cardName: slashName });
    const nextText = policyResult.text;
    // Re-check the rewritten text against the share-scope guard so a secret
    // the frontmatter could not take a reference for safely still triggers
    // the hard block instead of a silent overwrite.
    if (input.scope === 'project' && input.projectSlug) {
      const secrets = detectSecretsInTextCanonical(nextText);
      await assertNoSecretOnShared({
        scope: 'project',
        projectSlug: input.projectSlug,
        relativePath: `.claude/commands/${input.relativePath}`,
        secretDetected: secrets.matched,
        detectedAt: { lines: secrets.lines },
      });
    }
    const written = await harnessService.write(ref, {
      content: nextText,
      expectedMtime: current.mtime,
      expectedVersion: current.version,
    });
    return {
      success: true,
      mtime: written.mtime,
      version: written.version,
      replacedCount: policyResult.replacedCount,
      slashName,
    };
  }

  async copyCommand(req: HarnessCommandCopyRequest): Promise<HarnessCommandCopyResponse> {
    const sourceRel = toPosixRelative(req.sourceRelativePath);
    const sourceResolved = await resolveAbsoluteFile(
      req.sourceScope,
      sourceRel,
      req.sourceProjectSlug,
      req.sourcePluginKey,
    );
    const sourceFile = await readMdFile(sourceResolved.abs);
    if ('malformed' in sourceFile) {
      throwMapped(HARNESS_ERRORS.HARNESS_COMMAND_NOT_FOUND.code, 'source command not found');
    }

    const secrets = detectSecretsInRaw(sourceFile.raw);
    if (secrets.matched && req.acknowledgedSecret !== true) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
        'client must show the secret modal and echo acknowledgedSecret',
        {
          cause: 'secret-not-acknowledged',
          details: { secretLines: secrets.lines },
        },
      );
    }

    const targetRel = toPosixRelative(req.targetRelativePath ?? sourceRel);
    const { abs: targetAbs } = await resolveAbsoluteFile(
      req.targetScope,
      targetRel,
      req.targetProjectSlug,
    );

    let exists = false;
    try {
      const stat = await fs.stat(targetAbs);
      if (stat.isFile()) exists = true;
    } catch {
      // missing
    }

    if (exists) {
      if (req.onConflict === 'skip') {
        return {
          success: true,
          target: makeSourceLocation(req.targetScope, targetAbs, targetRel, req.targetProjectSlug),
          skipped: true,
          ...(this.collectCopyWarnings(req, sourceFile.raw)),
        };
      }
      if (req.onConflict === 'rename') {
        // `targetRel` already IS the rename path, so reaching here means the
        // new name is taken too (or none was given) — surface the conflict so
        // the client re-prompts instead of overwriting (#2).
        throwMapped(
          HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code,
          req.targetRelativePath === undefined
            ? 'rename requires targetRelativePath'
            : `rename target already exists: ${targetRel}`,
        );
      }
      // overwrite → fall through
    }

    // The client acknowledgement above only covers personal files — a
    // git-tracked target is hard-blocked like an edit is (#4, Story 30.1 AC4.b).
    await this.assertNoSecretOnSharedCommand(req.targetScope, req.targetProjectSlug, targetRel, sourceFile.raw);

    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
    const targetRef = await this.buildEditableRef(req.targetScope, targetRel, req.targetProjectSlug);
    await harnessService.write(targetRef, { content: sourceFile.raw });

    return {
      success: true,
      target: makeSourceLocation(req.targetScope, targetAbs, targetRel, req.targetProjectSlug),
      skipped: false,
      ...(this.collectCopyWarnings(req, sourceFile.raw)),
    };
  }

  async copyDirectory(
    req: HarnessCommandDirectoryCopyRequest,
  ): Promise<HarnessCommandDirectoryCopyResponse> {
    const sourceDirPosix = toPosixRelative(req.sourceDirectoryPath).replace(/\/+$/, '');
    if (sourceDirPosix.length === 0) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'sourceDirectoryPath cannot be empty',
      );
    }
    const { root: sourceRoot, projectRoot: sourceProjectRoot, pluginInstallRoot: sourcePluginRoot } = await resolveCommandsRoot(
      req.sourceScope,
      req.sourceProjectSlug,
      req.sourcePluginKey,
    );
    const sourceDirAbs = path.resolve(
      sourceRoot,
      sourceDirPosix.split('/').join(path.sep),
    );
    if (!withinRoot(sourceDirAbs, sourceRoot)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'source path escapes commands root');
    }
    if (sourceProjectRoot) await assertProjectPathOnDisk(sourceDirAbs, sourceProjectRoot);
    const stat = await fs.stat(sourceDirAbs).catch(() => null);
    if (!stat?.isDirectory()) {
      throwMapped(HARNESS_ERRORS.HARNESS_COMMAND_NOT_FOUND.code, 'source directory not found');
    }
    const files = await walkMdFiles(sourceDirAbs, sourceProjectRoot ?? sourcePluginRoot);
    if (files.length === 0) {
      return { success: true, copied: [], skipped: [] };
    }

    const targetDirPosix = toPosixRelative(req.targetDirectoryPath ?? sourceDirPosix).replace(/\/+$/, '');
    const { root: targetRoot, projectRoot: targetProjectRoot } = await resolveCommandsRoot(
      req.targetScope,
      req.targetProjectSlug,
    );

    // Read all source files first (for secret aggregation + body access).
    const fileResults = await Promise.all(
      files.map(async (abs) => {
        const result = await readMdFile(abs);
        return { abs, result };
      }),
    );
    let aggregateSecret = false;
    for (const f of fileResults) {
      if ('malformed' in f.result) continue;
      const sec = detectSecretsInRaw(f.result.raw);
      if (sec.matched) {
        aggregateSecret = true;
        break;
      }
    }
    if (aggregateSecret && req.acknowledgedSecret !== true) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
        'client must show the secret modal and echo acknowledgedSecret',
        { cause: 'secret-not-acknowledged' },
      );
    }

    // Build (sourceFileAbs → targetRel) mapping.
    const mappings = files.map((srcAbs) => {
      const relWithinSourceDir = toPosixRelative(path.relative(sourceDirAbs, srcAbs));
      const targetRel = `${targetDirPosix}/${relWithinSourceDir}`;
      const native = targetRel.split('/').join(path.sep);
      const targetAbs = path.resolve(targetRoot, native);
      return { srcAbs, sourceRelInDir: relWithinSourceDir, targetRel, targetAbs };
    });

    const conflicts: string[] = [];
    for (const m of mappings) {
      if (!withinRoot(m.targetAbs, targetRoot)) {
        throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'target path escapes commands root');
      }
      if (targetProjectRoot) await assertProjectPathOnDisk(m.targetAbs, targetProjectRoot);
      try {
        await fs.stat(m.targetAbs);
        conflicts.push(m.targetRel);
      } catch {
        // missing — no conflict
      }
    }

    if (conflicts.length > 0 && req.onConflict === 'per-file') {
      const choices = req.perFileChoices ?? {};
      const missing = conflicts.filter((c) => !choices[c]);
      if (missing.length > 0) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code,
          'per-file decisions required',
          { details: { conflicts: missing } },
        );
      }
    }

    const copied: HarnessCommandSourceLocation[] = [];
    const skipped: string[] = [];
    let warnPluginRoot = false;

    // Plan every write before touching disk, so a bad rename or a blocked
    // secret fails the batch instead of leaving it half-copied.
    const plan: Array<{ writeAbs: string; writeRel: string; raw: string }> = [];
    // Every path the batch writes to, keyed by its resolved location (case
    // folded where the filesystem folds it) — a rename must not land on one.
    const destKey = (abs: string): string =>
      process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs;
    const claimed = new Set<string>();
    for (const m of mappings) {
      const fileEntry = fileResults.find((f) => f.abs === m.srcAbs)?.result;
      if (fileEntry && !('malformed' in fileEntry)) claimed.add(destKey(m.targetAbs));
    }

    for (const m of mappings) {
      const fileEntry = fileResults.find((f) => f.abs === m.srcAbs)?.result;
      if (!fileEntry || 'malformed' in fileEntry) {
        skipped.push(m.targetRel);
        continue;
      }

      const conflict = conflicts.includes(m.targetRel);
      let writeAbs = m.targetAbs;
      let writeRel = m.targetRel;
      if (conflict) {
        const decision =
          req.onConflict === 'overwrite-all'
            ? 'overwrite'
            : req.onConflict === 'skip-all'
              ? 'skip'
              : (req.perFileChoices?.[m.targetRel] ?? 'skip');
        if (decision === 'skip') {
          skipped.push(m.targetRel);
          continue;
        }
        if (decision === 'rename') {
          const renamed = req.perFileRenames?.[m.targetRel];
          if (!renamed) {
            throwMapped(
              HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code,
              `rename target missing for ${m.targetRel}`,
            );
          }
          const renamedPosix = toPosixRelative(renamed);
          validateRelativePath(renamedPosix);
          writeRel = renamedPosix;
          writeAbs = path.resolve(targetRoot, renamedPosix.split('/').join(path.sep));
          if (!withinRoot(writeAbs, targetRoot)) {
            throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'rename escapes commands root');
          }
          if (targetProjectRoot) await assertProjectPathOnDisk(writeAbs, targetProjectRoot);
          // The renamed path must be free — neither an existing file nor a
          // path another file of this batch writes to (#2).
          const renamedExists = await fs.stat(writeAbs).then(() => true, () => false);
          if (renamedExists || claimed.has(destKey(writeAbs))) {
            throwMapped(
              HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code,
              `rename target already in use: ${writeRel}`,
              { details: { conflicts: [m.targetRel] } },
            );
          }
          claimed.add(destKey(writeAbs));
        }
      }

      if (req.sourceScope === 'plugin' && PLUGIN_ROOT_RE.test(fileEntry.raw)) {
        warnPluginRoot = true;
      }

      // Same hard block as single-file copy and edit (#4).
      await this.assertNoSecretOnSharedCommand(req.targetScope, req.targetProjectSlug, writeRel, fileEntry.raw);
      plan.push({ writeAbs, writeRel, raw: fileEntry.raw });
    }

    for (const item of plan) {
      await fs.mkdir(path.dirname(item.writeAbs), { recursive: true });
      const targetRef = await this.buildEditableRef(req.targetScope, item.writeRel, req.targetProjectSlug);
      await harnessService.write(targetRef, { content: item.raw });
      copied.push(makeSourceLocation(req.targetScope, item.writeAbs, item.writeRel, req.targetProjectSlug));
    }

    const warnings: Array<'plugin-root-reference'> = warnPluginRoot ? ['plugin-root-reference'] : [];
    return {
      success: true,
      copied,
      skipped,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async deleteCommand(req: HarnessCommandDeleteRequest): Promise<{ success: true }> {
    // The plugin scope is rejected upstream by the Zod editableScopeSchema, so
    // by the time we get here `req.scope` can only be 'project' | 'user'. No
    // runtime guard is needed.
    const relPosix = toPosixRelative(req.relativePath);
    const { abs, root } = await resolveAbsoluteFile(req.scope, relPosix, req.projectSlug);
    try {
      await fs.stat(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_COMMAND_NOT_FOUND.code, 'command not found');
      }
      throw err;
    }
    if (req.expectedMtime !== undefined || req.expectedVersion !== undefined) {
      // mtime and text of one generation — the version also catches a
      // same-mtime external write (RU-15.1 v2 #3).
      const current = await readCommandGeneration(abs);
      if (isStaleWrite(current, req)) {
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
          currentMtime: current.mtime,
          currentVersion: contentVersion(current.content),
        });
      }
    }
    await fs.unlink(abs);
    // Best-effort prune of empty parent directories up to the commands root.
    let dir = path.dirname(abs);
    while (withinRoot(dir, root) && path.resolve(dir) !== path.resolve(root)) {
      try {
        await fs.rmdir(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
    return { success: true };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private async buildEditableRef(
    scope: 'project' | 'user',
    relPosix: string,
    projectSlug?: string,
  ): Promise<HarnessPathRef> {
    if (scope === 'project') {
      if (!projectSlug) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_ROOT_MISSING.code,
          'projectSlug required for scope=project',
        );
      }
      return {
        scope: 'project',
        projectSlug,
        relativePath: `${COMMANDS_DIR}/${relPosix}`,
      };
    }
    return {
      scope: 'user',
      relativePath: `${COMMANDS_DIR}/${relPosix}`,
    };
  }

  /**
   * Story 30.1 (AC4.b): a plaintext secret may not be written to a git-tracked
   * (`shared`) project command file — on every write path (create, edit,
   * copy, directory copy), whatever the client acknowledged. Full-text scan,
   * like the copy-flow detection.
   */
  private async assertNoSecretOnSharedCommand(
    scope: 'project' | 'user',
    projectSlug: string | undefined,
    relPosix: string,
    content: string,
  ): Promise<void> {
    if (scope !== 'project') return;
    const secrets = detectSecretsInText(content);
    await assertNoSecretOnShared({
      scope: 'project',
      projectSlug,
      relativePath: `.claude/commands/${relPosix}`,
      secretDetected: secrets.matched,
      detectedAt: { lines: secrets.lines },
    });
  }

  private collectCopyWarnings(
    req: HarnessCommandCopyRequest,
    raw: string,
  ): { warnings?: Array<'plugin-root-reference'> } {
    if (req.sourceScope === 'plugin' && PLUGIN_ROOT_RE.test(raw)) {
      return { warnings: ['plugin-root-reference'] };
    }
    return {};
  }
}

// ---------------------------------------------------------------------------
// resolveSourceLocation — used by the controller to validate path/scope tuple
// ---------------------------------------------------------------------------

export async function resolveCommandSourceLocation(input: {
  scope: HarnessCommandSourceScope;
  relativePath: string;
  projectSlug?: string;
  pluginKey?: string;
}): Promise<HarnessCommandSourceLocation> {
  const relPosix = toPosixRelative(input.relativePath);
  const { abs } = await resolveAbsoluteFile(input.scope, relPosix, input.projectSlug, input.pluginKey);
  return makeSourceLocation(input.scope, abs, relPosix, input.projectSlug, input.pluginKey);
}

// Exposed for unit tests + the chat slash-palette integration (Task 12).
export const harnessCommandInternals = {
  analyzeTokens,
  detectBmadMirror,
  detectSecretsInRaw,
  deriveSlashName,
  validateRelativePath,
  walkMdFiles,
};

export const harnessCommandService = new HarnessCommandService();
