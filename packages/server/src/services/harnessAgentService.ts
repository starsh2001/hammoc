/**
 * Story 28.6: Harness sub-agent service.
 *
 * Combines three sources of `.claude/agents/*.md` files into a single flat
 * card list (flat-only — no recursive subdirectory walk):
 *   - <projectRoot>/.claude/agents/   (project scope)
 *   - ~/.claude/agents/               (user scope)
 *   - <pluginInstallPath>/agents/     (plugin scope, read-only)
 *
 * Each .md file has YAML frontmatter with 4 required fields
 * (name/description/model/color) + 1 optional 3-state `tools` field. Body is
 * the markdown system prompt. Round-trip via `applyYamlFrontmatterPatch`
 * (eemeli yaml — preserves comments / key order / blank lines).
 *
 * Differences from 28.5 (commands):
 *   - flat-only scan (no subdirectory walk)
 *   - the engine's agent-name rule (RU-10.1.1 verify26 new-A); `model`/`color` optional (#19)
 *   - tools 3-state model (omitted vs empty vs populated) round-trip
 *   - file stem === frontmatter.name (no slash-name conversion)
 *   - no chat slash palette dedup
 *   - no BMad mirror heuristic (`.claude/agents/` has no BMad presence)
 */

import path from 'path';
import fs from 'fs/promises';
import yaml from 'yaml';
import {
  HARNESS_ERRORS,
  type HarnessAgentCard,
  type HarnessAgentCopyRequest,
  type HarnessAgentCopyResponse,
  type HarnessAgentCreateRequest,
  type HarnessAgentCreateResponse,
  type HarnessAgentDeleteRequest,
  type HarnessAgentDeleteResponse,
  type HarnessAgentFrontmatter,
  type HarnessAgentListResponse,
  type HarnessAgentMalformedEntry,
  type HarnessAgentReadResponse,
  type HarnessAgentSourceLocation,
  type HarnessAgentSourceScope,
  type HarnessAgentToolsState,
  type HarnessAgentUpdateRequest,
  type HarnessAgentUpdateResponse,
  type HarnessInstalledPluginEntry,
  type HarnessPathRef,
} from '@hammoc/shared';
import { harnessService, assertReadVersion } from './harnessService.js';
import { loadedPluginInstallFor, loadedPluginInstalls } from '../utils/pluginLoadedInstall.js';
import { contentVersion, isStaleWrite, readTextGeneration } from '../utils/contentVersion.js';
import { withoutBom } from '../utils/textEncoding.js';
import { assertProjectPathOnDisk, getUserHarnessRoot, listedEntryTarget, resolveProjectRoot } from '../utils/harnessPaths.js';
import { detectSecretsInText as detectSecretsInTextCanonical } from '../utils/secretHeuristic.js';
import { assertNoSecretOnShared } from '../utils/assertNoSecretOnShared.js';
import { isEngineAgentName } from '../utils/harnessRequestSchemas.js';
import {
  applyYamlFrontmatterPatch,
  replaceSecretsWithEnvRefsInMarkdown,
  splitFrontmatterAndBody,
  withoutUnchangedFormKeys,
} from './utils/applyYamlFrontmatterPatch.js';

const SCOPE_PRIORITY: Record<HarnessAgentSourceScope, number> = {
  project: 0,
  user: 1,
  plugin: 2,
};

/** An absent (`undefined`/`null`) or non-empty string frontmatter value — `model`, `color` (#19). */
function isOptionalName(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.length > 0);
}

const AGENTS_DIR = 'agents';

// Story 30.1 (Task 1.2): SECRET_PATTERNS / ENV_REF_RE moved to
// `utils/secretHeuristic.ts`. The wrapper below adapts the canonical entry
// point to this service's existing `{ matched, lines }` shape.
const PLUGIN_ROOT_RE = /\$\{CLAUDE_PLUGIN_ROOT\}/;
const EXAMPLE_BLOCK_RE = /<example[\s>][\s\S]*?<\/example>/i;

/**
 * The longest file name (`<name>.md`, UTF-8 bytes) a new agent may take — the per-name limit
 * of Linux and macOS file systems, which also fits NTFS. Project agents travel through git,
 * so a file made here must fit every checkout (RU-10.1.1 verify26 new-A).
 */
const MAX_AGENT_FILE_NAME_BYTES = 255;

// eslint-disable-next-line no-control-regex
const RESERVED_CHARS_RE = /[\\/<>:"|?*\x00-\x1F]/;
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
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * Throws HARNESS_PARSE_ERROR with detail when name is not one the engine takes, or not a
 * safe file stem (OS-reserved characters, trailing dot/space, `..`).
 */
function validateAgentName(name: string): void {
  if (!name || typeof name !== 'string') {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'name is required', {
      detail: 'invalid-name-pattern',
    });
  }
  if (!isEngineAgentName(name)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'name pattern invalid', {
      detail: 'invalid-name-pattern',
    });
  }
  if (RESERVED_CHARS_RE.test(name)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'OS-reserved characters not allowed', {
      detail: 'invalid-name-pattern',
    });
  }
  if (TRAILING_DOT_OR_SPACE_RE.test(name)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'name cannot end with space or dot', {
      detail: 'invalid-name-pattern',
    });
  }
  if (name.includes('..')) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'path traversal denied');
  }
}

/** A name a new agent file may take — `<name>.md` fits every file system's name limit. */
function assertNewAgentFileName(name: string): void {
  if (Buffer.byteLength(`${name}.md`, 'utf8') > MAX_AGENT_FILE_NAME_BYTES) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'name too long for a file name', {
      detail: 'invalid-name-pattern',
    });
  }
}

/**
 * The agent in `dir` whose file name differs from `<name>.md` only by letter case, when
 * `<name>.md` itself is not there (RU-10.1.1 verify26 new-A). A case-insensitive file system
 * (Windows, macOS) opens that other file for `<name>.md`; a case-sensitive one would hold
 * both, and they collide in any checkout of the shared folder on the other kind.
 */
async function caseVariantOf(dir: string, name: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  const file = `${name}.md`;
  if (entries.includes(file)) return null;
  const folded = file.toLowerCase();
  const other = entries.find((entry) => entry.toLowerCase() === folded);
  return other === undefined ? null : other.slice(0, -'.md'.length);
}

// ---------------------------------------------------------------------------
// Token / secret helpers
// ---------------------------------------------------------------------------

function detectExampleBlock(body: string): boolean {
  return EXAMPLE_BLOCK_RE.test(body);
}

function detectSecretsInText(text: string): { matched: boolean; lines: number[] } {
  const { matched, lines } = detectSecretsInTextCanonical(text);
  return { matched, lines };
}

// ---------------------------------------------------------------------------
// Frontmatter parse + 3-state tools detection
// ---------------------------------------------------------------------------

interface ParsedFrontmatter {
  frontmatter: HarnessAgentFrontmatter;
  toolsState: HarnessAgentToolsState;
}

interface FrontmatterValidationFailure {
  malformed: true;
  reason: HarnessAgentMalformedEntry['reason'];
  detail?: string;
}

type FrontmatterParseResult = ParsedFrontmatter | FrontmatterValidationFailure;

/** The tool list a comma-separated `tools` string names. */
function commaSeparatedTools(text: string): string[] {
  return text
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function parseAgentFrontmatter(raw: string | null, fileStem: string): FrontmatterParseResult {
  if (raw === null) {
    return { malformed: true, reason: 'invalid-frontmatter', detail: 'missing frontmatter' };
  }
  let parsed: unknown;
  try {
    parsed = yaml.parse(raw);
  } catch (cause) {
    return {
      malformed: true,
      reason: 'invalid-frontmatter',
      detail: (cause as Error).message,
    };
  }
  if (parsed === null || parsed === undefined) {
    return { malformed: true, reason: 'invalid-frontmatter', detail: 'empty frontmatter' };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      malformed: true,
      reason: 'invalid-frontmatter',
      detail: 'frontmatter must be a mapping',
    };
  }
  const obj = parsed as Record<string, unknown>;
  // name
  if (typeof obj.name !== 'string' || obj.name.length === 0) {
    return { malformed: true, reason: 'invalid-frontmatter', detail: 'name required' };
  }
  if (!isEngineAgentName(obj.name)) {
    return { malformed: true, reason: 'invalid-name-pattern', detail: obj.name };
  }
  if (obj.name !== fileStem) {
    return {
      malformed: true,
      reason: 'name-mismatch',
      detail: `frontmatter.name=${obj.name} fileStem=${fileStem}`,
    };
  }
  // description
  if (typeof obj.description !== 'string' || obj.description.length === 0) {
    return { malformed: true, reason: 'invalid-frontmatter', detail: 'description required' };
  }
  // model / color — what the engine takes (RU-10.1.1 verify6 #19): `model` is
  // optional (the default sub-agent model) and any alias or full model ID;
  // `color` is optional and not read by the engine. Only a non-string is malformed.
  if (!isOptionalName(obj.model)) {
    return { malformed: true, reason: 'invalid-model', detail: String(obj.model) };
  }
  if (!isOptionalName(obj.color)) {
    return { malformed: true, reason: 'invalid-color', detail: String(obj.color) };
  }
  // tools (3-state). Claude Code accepts "Comma-separated string or YAML
  // list" for the tools field — normalize the string form to the array
  // representation used everywhere downstream (cards, lint, editor).
  let tools: string[] | undefined;
  let toolsState: HarnessAgentToolsState;
  if (!('tools' in obj)) {
    tools = undefined;
    toolsState = 'omitted';
  } else if (typeof obj.tools === 'string') {
    const entries = commaSeparatedTools(obj.tools);
    tools = entries;
    toolsState = entries.length === 0 ? 'empty' : 'populated';
  } else if (Array.isArray(obj.tools)) {
    if (obj.tools.length === 0) {
      tools = [];
      toolsState = 'empty';
    } else {
      const allStrings = obj.tools.every((t) => typeof t === 'string' && t.length > 0);
      if (!allStrings) {
        return {
          malformed: true,
          reason: 'invalid-frontmatter',
          detail: 'tools entries must be strings',
        };
      }
      tools = obj.tools as string[];
      toolsState = 'populated';
    }
  } else {
    return {
      malformed: true,
      reason: 'invalid-frontmatter',
      detail: 'tools must be a comma-separated string or array if present',
    };
  }
  const frontmatter: HarnessAgentFrontmatter = {
    name: obj.name,
    description: obj.description,
    ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
    ...(typeof obj.color === 'string' ? { color: obj.color } : {}),
    ...(tools !== undefined ? { tools } : {}),
  };
  return { frontmatter, toolsState };
}

// ---------------------------------------------------------------------------
// Roots / containment
// ---------------------------------------------------------------------------

function userAgentsRoot(): string {
  return path.join(getUserHarnessRoot(), AGENTS_DIR);
}

async function projectAgentsRoot(projectSlug: string): Promise<{ root: string; projectRoot: string }> {
  const projectRoot = await resolveProjectRoot(projectSlug);
  const root = path.join(projectRoot, '.claude', AGENTS_DIR);
  // An agents folder that is a link out of the project is not read (#10).
  await assertProjectPathOnDisk(root, projectRoot);
  return { root, projectRoot };
}

function pluginAgentsRoots(installPath: string): string[] {
  return [path.join(installPath, AGENTS_DIR)];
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
 * Read a plugin's manifest `agents` field (when present). Returns relative
 * posix paths — Claude Code accepts a single string or an array, and each
 * entry may name a file or a directory of agent files.
 */
async function readPluginManifestAgents(installPath: string): Promise<string[] | null> {
  const manifestPath = path.join(installPath, '.claude-plugin', 'plugin.json');
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf-8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const field = (parsed as { agents?: unknown }).agents;
  const agents = typeof field === 'string' ? [field] : field;
  if (!Array.isArray(agents)) return null;
  const out: string[] = [];
  for (const entry of agents) {
    if (typeof entry === 'string' && entry.length > 0) out.push(entry);
  }
  return out;
}

/**
 * Every agent file a plugin ships (RU-10.1.1 #14). Claude Code loads the
 * default `agents/` folder AND the manifest's `agents` paths ("custom paths
 * supplement default directories"); a manifest path naming a directory
 * contributes its `.md` files. A listed path that does not exist is kept so
 * the reader reports it as malformed. Paths escaping `installPath` are dropped.
 */
async function listPluginAgentFiles(installPath: string): Promise<string[]> {
  const installRoot = path.resolve(installPath);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (abs: string): void => {
    if (!withinRoot(abs, installRoot) || seen.has(abs)) return;
    seen.add(abs);
    out.push(abs);
  };
  for (const root of pluginAgentsRoots(installPath)) {
    if (!withinRoot(root, installRoot)) continue;
    for (const abs of await listFlatMdFiles(root, installRoot)) add(abs);
  }
  const manifestPaths = (await readPluginManifestAgents(installPath)) ?? [];
  for (const relPosix of manifestPaths) {
    const abs = path.resolve(installPath, relPosix.split('/').join(path.sep));
    if (!withinRoot(abs, installRoot)) continue;
    const stat = await fs.stat(abs).catch(() => null);
    if (stat?.isDirectory()) {
      for (const file of await listFlatMdFiles(abs, installRoot)) add(file);
    } else {
      add(abs);
    }
  }
  return out;
}

/**
 * Flat-only scan — list .md files directly under `root` (no recursion). A file
 * link is listed when it leads to a file (RU-10.1.1 verify6 #16) — inside
 * `within` (a project or plugin root) when one is given, per the #10 policy.
 */
async function listFlatMdFiles(root: string, within?: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const bound = within === undefined ? undefined : await fs.realpath(within).catch(() => path.resolve(within));
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.md')) continue;
    const abs = path.join(root, entry.name);
    if (entry.isFile()) {
      out.push(abs);
    } else if (entry.isSymbolicLink() && (await listedEntryTarget(abs, bound))?.isFile) {
      out.push(abs);
    }
  }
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
  frontmatter: HarnessAgentFrontmatter;
  body: string;
  toolsState: HarnessAgentToolsState;
}

interface MalformedFile {
  malformed: true;
  reason: HarnessAgentMalformedEntry['reason'];
  detail?: string;
}

/** mtime + text of an existing agent file; a file gone since the stat is AGENT_NOT_FOUND. */
async function readAgentGeneration(absolute: string): Promise<{ mtime: string; content: string }> {
  try {
    return await readTextGeneration(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throwMapped(HARNESS_ERRORS.HARNESS_AGENT_NOT_FOUND.code, 'agent not found');
    }
    throw err;
  }
}

async function readAndParseAgent(
  absolute: string,
): Promise<ReadFileResult | MalformedFile> {
  let stat: import('fs').Stats;
  try {
    stat = await fs.stat(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { malformed: true, reason: 'invalid-frontmatter', detail: 'file not found' };
    }
    throw err;
  }
  if (!stat.isFile()) {
    return { malformed: true, reason: 'invalid-frontmatter', detail: 'not a regular file' };
  }
  // mtime and text of one generation, so `mtime` + `version` name what `raw` is.
  let raw: string;
  let mtime: string;
  try {
    ({ mtime, content: raw } = await readTextGeneration(absolute));
  } catch {
    return { malformed: true, reason: 'invalid-frontmatter', detail: 'failed to read' };
  }
  const fileStem = path.basename(absolute, '.md');
  const { frontmatterRaw, body } = splitFrontmatterAndBody(raw);
  const parsed = parseAgentFrontmatter(frontmatterRaw, fileStem);
  if ('malformed' in parsed) {
    return parsed;
  }
  return {
    raw,
    mtime,
    version: contentVersion(raw),
    frontmatter: parsed.frontmatter,
    body,
    toolsState: parsed.toolsState,
  };
}

function makeCard(
  scope: HarnessAgentSourceScope,
  fileAbs: string,
  frontmatter: HarnessAgentFrontmatter,
  body: string,
  mtime: string,
  version: string,
  toolsState: HarnessAgentToolsState,
  extra: { projectSlug?: string; pluginKey?: string },
): HarnessAgentCard {
  const fileStem = path.basename(fileAbs, '.md');
  return {
    scope,
    absoluteFile: fileAbs,
    pluginKey: extra.pluginKey,
    projectSlug: extra.projectSlug,
    name: fileStem,
    description: frontmatter.description,
    model: frontmatter.model,
    color: frontmatter.color,
    toolsState,
    tools: toolsState === 'populated' ? (frontmatter.tools ?? []) : [],
    hasExampleBlock: detectExampleBlock(body),
    mtime,
    version,
  };
}

interface EnumerateResult {
  cards: HarnessAgentCard[];
  malformed: HarnessAgentMalformedEntry[];
}

async function enumerateAgentsInDirectory(
  scope: HarnessAgentSourceScope,
  rootAbs: string,
  extra: { projectSlug?: string; pluginKey?: string },
  within?: string,
): Promise<EnumerateResult> {
  const files = await listFlatMdFiles(rootAbs, within);
  const reads = files.map(async (abs) => {
    const result = await readAndParseAgent(abs);
    if ('malformed' in result) {
      return {
        kind: 'malformed' as const,
        entry: { abs, reason: result.reason, detail: result.detail },
      };
    }
    return {
      kind: 'card' as const,
      card: makeCard(
        scope,
        abs,
        result.frontmatter,
        '',
        result.mtime,
        result.version,
        result.toolsState,
        extra,
      ),
      body: result.body,
      // AC4.e lock: a project agent holding a secret (RU-11.3 v2 #21).
      hasSecret: scope === 'project' && detectSecretsInText(result.raw).matched,
    };
  });
  const settled = await Promise.all(reads);
  const cards: HarnessAgentCard[] = [];
  const malformed: HarnessAgentMalformedEntry[] = [];
  for (const r of settled) {
    if (r.kind === 'card') {
      // Re-derive hasExampleBlock from body (we passed empty body to makeCard above
      // to avoid double-walking the body). Simpler: just reconstruct here.
      const reconstructed: HarnessAgentCard = {
        ...r.card,
        hasExampleBlock: detectExampleBlock(r.body),
        ...(r.hasSecret ? { hasSecret: true } : {}),
      };
      cards.push(reconstructed);
    } else {
      malformed.push({
        scope,
        absoluteFile: r.entry.abs,
        pluginKey: extra.pluginKey,
        projectSlug: extra.projectSlug,
        reason: r.entry.reason,
        detail: r.entry.detail,
      });
    }
  }
  return { cards, malformed };
}

async function enumeratePluginAgents(currentProjectSlug?: string): Promise<EnumerateResult> {
  const installed = await readInstalledPlugins();
  const tasks: Array<Promise<EnumerateResult>> = [];
  // One install per plugin key — the one this project loads (RU-10.1.2 v2 #28).
  for (const [pluginKey, entry] of await loadedPluginInstalls(installed.plugins, currentProjectSlug)) {
    tasks.push(
      (async () => {
        const cards: HarnessAgentCard[] = [];
        const malformed: HarnessAgentMalformedEntry[] = [];
        for (const abs of await listPluginAgentFiles(entry.installPath)) {
          const parsed = await readAndParseAgent(abs);
          if ('malformed' in parsed) {
            malformed.push({
              scope: 'plugin',
              absoluteFile: abs,
              pluginKey,
              reason: parsed.reason,
              detail: parsed.detail,
            });
            continue;
          }
          cards.push(
            makeCard(
              'plugin',
              abs,
              parsed.frontmatter,
              parsed.body,
              parsed.mtime,
              parsed.version,
              parsed.toolsState,
              // The project whose loaded install this card came from — opening or copying it
              // finds the agent again in that install (verify19 신규-B).
              { pluginKey, projectSlug: currentProjectSlug },
            ),
          );
        }
        return { cards, malformed };
      })(),
    );
  }
  const settled = await Promise.all(tasks);
  const cards: HarnessAgentCard[] = [];
  const malformed: HarnessAgentMalformedEntry[] = [];
  for (const part of settled) {
    cards.push(...part.cards);
    malformed.push(...part.malformed);
  }
  return { cards, malformed };
}

// ---------------------------------------------------------------------------
// Source resolution
// ---------------------------------------------------------------------------

async function resolveAgentRoot(
  scope: HarnessAgentSourceScope,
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
    return projectAgentsRoot(projectSlug);
  }
  if (scope === 'user') {
    return { root: userAgentsRoot() };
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
  return {
    root: path.join(first.installPath, AGENTS_DIR),
    pluginInstallRoot: path.resolve(first.installPath),
  };
}

async function resolveAbsoluteFile(
  scope: HarnessAgentSourceScope,
  name: string,
  projectSlug?: string,
  pluginKey?: string,
  /**
   * An agent whose name differs only by letter case: not this agent (`'not-found'` — never
   * opened, edited or deleted in its place), or a name the new agent may not take (`'conflict'`).
   */
  onCaseVariant: 'not-found' | 'conflict' = 'not-found',
): Promise<{ abs: string; root: string; pluginInstallRoot?: string }> {
  validateAgentName(name);
  // For plugins where the manifest may specify a non-flat path, we need to
  // prefer the manifest mapping over the default flat layout.
  if (scope === 'plugin' && pluginKey) {
    const installed = await readInstalledPlugins();
    // The install the list read its cards from — the one this project loads (verify19 신규-B).
    const first = await loadedPluginInstallFor(installed.plugins?.[pluginKey], projectSlug);
    if (!first) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code,
        `plugin not installed: ${pluginKey}`,
      );
    }
    const installRoot = path.resolve(first.installPath);
    // Same file set the listing shows (default folder + manifest paths).
    const files = await listPluginAgentFiles(first.installPath);
    const match = files.find((abs) => path.basename(abs, '.md') === name);
    if (match) {
      return { abs: match, root: path.dirname(match), pluginInstallRoot: installRoot };
    }
    const fallbackRoot = path.join(first.installPath, AGENTS_DIR);
    const abs = path.resolve(fallbackRoot, `${name}.md`);
    if (!withinRoot(abs, installRoot)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'plugin file escapes installPath');
    }
    return { abs, root: fallbackRoot, pluginInstallRoot: installRoot };
  }
  const { root, projectRoot } = await resolveAgentRoot(scope, projectSlug);
  const abs = path.resolve(root, `${name}.md`);
  if (!withinRoot(abs, root)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'path escapes agents root');
  }
  if (projectRoot) await assertProjectPathOnDisk(abs, projectRoot);
  const variant = await caseVariantOf(root, name);
  if (variant !== null) {
    if (onCaseVariant === 'conflict') {
      throwMapped(
        HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code,
        `agent name differs only in letter case from existing agent: ${variant}`,
        { details: { existingName: variant } },
      );
    }
    throwMapped(HARNESS_ERRORS.HARNESS_AGENT_NOT_FOUND.code, 'agent not found');
  }
  return { abs, root };
}

function makeSourceLocation(
  scope: HarnessAgentSourceScope,
  abs: string,
  name: string,
  projectSlug?: string,
  pluginKey?: string,
): HarnessAgentSourceLocation {
  return {
    scope,
    absoluteFile: abs,
    pluginKey,
    projectSlug,
    name,
  };
}

// ---------------------------------------------------------------------------
// Frontmatter serialization with 3-state tools handling
// ---------------------------------------------------------------------------

interface SerializeOptions {
  frontmatter: HarnessAgentFrontmatter;
  toolsState?: HarnessAgentToolsState;
}

/**
 * Custom YAML round-trip that preserves comments / key order / blank lines for
 * untouched keys, and explicitly handles the tools 3-state model:
 *   - state A (omitted) → delete tools key
 *   - state B (empty)   → write tools: []
 *   - state C (populated) → write tools: [...]
 * A call that carries neither `frontmatter.tools` nor `toolsState` leaves the
 * existing tools key as it is (RU-10.1.1 #13) — "not sent" is not "lift the
 * restriction"; widening an agent's tools takes an explicit `toolsState`.
 */
function serializeAgentFrontmatter(prevRaw: string, opts: SerializeOptions): string {
  const { frontmatter, toolsState } = opts;

  // Resolve effective tools state ('keep' = leave the tools key untouched).
  let effectiveToolsState: HarnessAgentToolsState | 'keep';
  if (Array.isArray(frontmatter.tools) && frontmatter.tools.length > 0) {
    effectiveToolsState = 'populated';
  } else if (toolsState !== undefined) {
    effectiveToolsState = toolsState;
  } else if (Array.isArray(frontmatter.tools) && frontmatter.tools.length === 0) {
    effectiveToolsState = 'empty';
  } else {
    effectiveToolsState = 'keep';
  }

  // `undefined` deletes the key (an absent `model`/`color` stays absent — #19).
  const patch: Record<string, unknown> = {
    name: frontmatter.name,
    description: frontmatter.description,
    model: frontmatter.model,
    color: frontmatter.color,
  };
  if (effectiveToolsState === 'omitted') {
    patch.tools = undefined;
  } else if (effectiveToolsState === 'empty') {
    patch.tools = [];
  } else if (effectiveToolsState === 'populated') {
    patch.tools = frontmatter.tools ?? [];
  }
  // A field sent back as the read showed it keeps its text — a comma-separated
  // `tools` string read as a list stays the string it was (verify7 new-17b),
  // an empty `model:` stays (verify22 new-A). 'keep': no tools intent in this
  // call — the key stays exactly as it was.
  const read = parseAgentFrontmatter(splitFrontmatterAndBody(prevRaw).frontmatterRaw, frontmatter.name);
  const shown = 'malformed' in read ? undefined : read.frontmatter;
  return applyYamlFrontmatterPatch(prevRaw, withoutUnchangedFormKeys(patch, shown));
}

/**
 * The editor's save — `raw` alone, or `frontmatter` and/or `body` together: one screen
 * of edits is one write under one generation check (RU-11.1.1 v2 verify6 new-E).
 */
type AgentEdit = Pick<HarnessAgentUpdateRequest, 'frontmatter' | 'toolsState' | 'body' | 'raw'>;

function assertEdit(edit: AgentEdit): void {
  const hasRaw = edit.raw !== undefined;
  const hasParts = edit.frontmatter !== undefined || edit.body !== undefined;
  if (hasRaw === hasParts) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      'either raw alone, or frontmatter and/or body, is required',
    );
  }
}

/** The file text an edit of agent `name` makes of `sourceText` (the text on disk), validated. */
function composeAgentEdit(name: string, sourceText: string, edit: AgentEdit): string {
  if (edit.raw !== undefined) return composeAgentRaw(name, edit.raw);
  let text = sourceText;
  if (edit.frontmatter !== undefined) {
    // Validate frontmatter required fields.
    const fm = edit.frontmatter;
    if (fm.name !== name) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
        'frontmatter.name cannot be changed via update — use copy + delete',
        { cause: 'name-rename-not-allowed' },
      );
    }
    if (!fm.description || fm.description.length === 0) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'description required', {
        detail: 'description required',
      });
    }
    if (!isOptionalName(fm.model)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'invalid model', {
        detail: 'invalid-model',
      });
    }
    if (!isOptionalName(fm.color)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'invalid color', {
        detail: 'invalid-color',
      });
    }
    text = serializeAgentFrontmatter(text, {
      frontmatter: fm,
      toolsState: edit.toolsState,
    });
  }
  if (edit.body !== undefined) {
    text = `${splitFrontmatterAndBody(text).head}${edit.body}`;
  }
  return text;
}

/** A raw edit of agent `name` — the frontmatter's 4 required fields re-validated. */
function composeAgentRaw(name: string, raw: string): string {
  const { frontmatterRaw } = splitFrontmatterAndBody(raw);
  const parsed = parseAgentFrontmatter(frontmatterRaw, name);
  if ('malformed' in parsed) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, parsed.detail ?? parsed.reason, {
      detail: parsed.reason,
    });
  }
  if (parsed.frontmatter.name !== name) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
      'frontmatter.name cannot be changed via raw edit',
      { cause: 'name-rename-not-allowed' },
    );
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

class HarnessAgentService {
  async listCards(currentProjectSlug?: string): Promise<HarnessAgentListResponse> {
    const projectTask: Promise<EnumerateResult> = currentProjectSlug
      ? (async () => {
          try {
            const { root, projectRoot } = await projectAgentsRoot(currentProjectSlug);
            return enumerateAgentsInDirectory('project', root, {
              projectSlug: currentProjectSlug,
            }, projectRoot);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            // An agents folder linked out of the project is not listed (#10).
            if (
              code === HARNESS_ERRORS.HARNESS_ROOT_MISSING.code
              || code === HARNESS_ERRORS.HARNESS_PATH_DENIED.code
            ) {
              return { cards: [], malformed: [] };
            }
            throw err;
          }
        })()
      : Promise.resolve({ cards: [], malformed: [] });

    const userTask = enumerateAgentsInDirectory('user', userAgentsRoot(), {});
    const pluginTask = enumeratePluginAgents(currentProjectSlug);

    const [projectPart, userPart, pluginPart] = await Promise.all([
      projectTask,
      userTask,
      pluginTask,
    ]);

    const cards = [...projectPart.cards, ...userPart.cards, ...pluginPart.cards];
    const malformed = [
      ...projectPart.malformed,
      ...userPart.malformed,
      ...pluginPart.malformed,
    ];

    cards.sort((a, b) => {
      const sd = SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
      if (sd !== 0) return sd;
      return a.name.localeCompare(b.name);
    });

    return { cards, malformed };
  }

  async readAgent(loc: HarnessAgentSourceLocation): Promise<HarnessAgentReadResponse> {
    const result = await readAndParseAgent(loc.absoluteFile);
    if ('malformed' in result) {
      throwMapped(HARNESS_ERRORS.HARNESS_AGENT_NOT_FOUND.code, 'agent not found or malformed');
    }
    return {
      source: loc,
      frontmatter: result.frontmatter,
      body: result.body,
      // Without the file's UTF-8 BOM — the save puts it back; `version` stays
      // the file's (RU-10.1.1 v2 #22).
      raw: withoutBom(result.raw),
      mtime: result.mtime,
      version: result.version,
      toolsState: result.toolsState,
      hasExampleBlock: detectExampleBlock(result.body),
    };
  }

  async createAgent(req: HarnessAgentCreateRequest): Promise<HarnessAgentCreateResponse> {
    validateAgentName(req.name);
    if (req.frontmatter.name !== req.name) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'frontmatter.name must equal name',
        { detail: 'name-mismatch' },
      );
    }
    if (!req.frontmatter.description || req.frontmatter.description.length === 0) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'description is required', {
        detail: 'description required',
      });
    }
    if (!isOptionalName(req.frontmatter.model)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'invalid model', {
        detail: 'invalid-model',
      });
    }
    if (!isOptionalName(req.frontmatter.color)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'invalid color', {
        detail: 'invalid-color',
      });
    }

    assertNewAgentFileName(req.name);
    const { abs } = await resolveAbsoluteFile(req.scope, req.name, req.projectSlug, undefined, 'conflict');

    try {
      await fs.stat(abs);
      throwMapped(
        HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code,
        `agent already exists: ${req.name}`,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code) {
        throw err;
      }
      // ENOENT — proceed.
    }

    const body = req.body ?? '';
    const initial = serializeAgentFrontmatter(body, {
      frontmatter: req.frontmatter,
      toolsState: req.toolsState,
    });

    // Story 30.1 (AC4.b) covers creation too (#5).
    await this.assertNoSecretOnSharedAgent(req.scope, req.projectSlug, req.name, initial);

    await fs.mkdir(path.dirname(abs), { recursive: true });

    // Exclusive create: a file that appeared after the existence check above
    // is not overwritten (#9).
    const ref = await this.buildEditableRef(req.scope, req.name, req.projectSlug);
    const written = await harnessService.write(ref, { content: initial }, { exclusiveCreate: true });

    return {
      success: true,
      source: makeSourceLocation(req.scope, abs, req.name, req.projectSlug),
      mtime: written.mtime,
      version: written.version,
    };
  }

  async updateAgent(
    loc: HarnessAgentSourceLocation,
    body: HarnessAgentUpdateRequest,
  ): Promise<HarnessAgentUpdateResponse> {
    if (loc.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope agents are read-only');
    }
    const editableScope = loc.scope as 'project' | 'user';
    assertEdit(body);
    // Never an agent whose name differs only by letter case in its place (verify26 new-A).
    await resolveAbsoluteFile(editableScope, loc.name, loc.projectSlug);

    const ref = await this.buildEditableRef(editableScope, loc.name, loc.projectSlug);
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

    const nextText = composeAgentEdit(loc.name, sourceText, body);

    // Story 30.1 (AC4.b): block writes to git-tracked agent files when the
    // body or frontmatter contains a plaintext secret. The hard block
    // overrides any client-side acknowledgement — server is the last
    // line of defence per AC4.b.
    await this.assertNoSecretOnSharedAgent(editableScope, loc.projectSlug, loc.name, nextText);

    // Guarded by the version of the text the edit was built on (RU-15.1 v2 #3).
    const written = await harnessService.write(ref, {
      content: nextText,
      expectedMtime: current.mtime,
      expectedVersion: current.version,
    });

    const { body: nextBody } = splitFrontmatterAndBody(nextText);
    const finalParsed = parseAgentFrontmatter(
      splitFrontmatterAndBody(nextText).frontmatterRaw,
      loc.name,
    );
    let toolsState: HarnessAgentToolsState = 'omitted';
    if (!('malformed' in finalParsed)) {
      toolsState = finalParsed.toolsState;
    }
    return {
      success: true,
      mtime: written.mtime,
      version: written.version,
      toolsState,
      hasExampleBlock: detectExampleBlock(nextBody),
    };
  }

  /**
   * Story 30.7 (Task B.2): rewrite every detected secret in the agent file —
   * frontmatter and body, the text the share-scope guard scans — as an
   * `${ENV_REF}` placeholder; lines without a secret keep their bytes
   * (RU-10.1.1 verify24 new-A: only the body was rewritten, so a frontmatter
   * secret came back as the same block). The save flows through
   * `harnessService.write`, so the share-scope guard, stale-mtime check,
   * and watcher-suppression remain unchanged — only the body substitution
   * is new.
   *
   * RU-11.3 v2 #3: `edit` is the save the share-scope guard refused — the text
   * substituted is the one that save would have written, so the edit is kept
   * (the file on disk holds neither the edit nor its secret).
   */
  async replaceSecretWithEnvRef(input: {
    scope: 'project' | 'user';
    projectSlug?: string;
    name: string;
    expectedMtime?: string;
    /** Content version last read (RU-15.1 v2 #3). */
    expectedVersion?: string;
    edit?: AgentEdit;
  }): Promise<{ success: true; mtime: string; version: string; replacedCount: number }> {
    if (input.edit) assertEdit(input.edit);
    // Never an agent whose name differs only by letter case in its place (verify26 new-A).
    await resolveAbsoluteFile(input.scope, input.name, input.projectSlug);
    const ref = await this.buildEditableRef(input.scope, input.name, input.projectSlug);
    const current = await harnessService.readForEdit(ref);
    const sourceText = input.edit ? composeAgentEdit(input.name, current.content, input.edit) : current.content;
    if (input.expectedMtime !== undefined && input.expectedMtime !== current.mtime) {
      throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
        currentMtime: current.mtime,
        currentVersion: current.version,
      });
    }
    // The content version also catches a same-mtime external write (RU-15.1 v2 #3).
    assertReadVersion(current, input.expectedVersion);
    const policyResult = replaceSecretsWithEnvRefsInMarkdown(sourceText, { domain: 'agent', cardName: input.name });
    const nextText = policyResult.text;
    // Re-check the rewritten text so a secret the frontmatter could not take a
    // reference for safely still triggers the hard block instead of a silent
    // overwrite.
    if (input.scope === 'project' && input.projectSlug) {
      const secrets = detectSecretsInText(nextText);
      await assertNoSecretOnShared({
        scope: 'project',
        projectSlug: input.projectSlug,
        relativePath: `.claude/agents/${input.name}.md`,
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
    };
  }

  async copyAgent(req: HarnessAgentCopyRequest): Promise<HarnessAgentCopyResponse> {
    validateAgentName(req.sourceName);
    const targetName = req.targetName ?? req.sourceName;
    validateAgentName(targetName);

    const sourceResolved = await resolveAbsoluteFile(
      req.sourceScope,
      req.sourceName,
      req.sourceProjectSlug,
      req.sourcePluginKey,
    );
    const sourceFile = await readAndParseAgent(sourceResolved.abs);
    if ('malformed' in sourceFile) {
      throwMapped(HARNESS_ERRORS.HARNESS_AGENT_NOT_FOUND.code, 'source agent not found');
    }

    const secrets = detectSecretsInText(sourceFile.raw);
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

    assertNewAgentFileName(targetName);
    const { abs: targetAbs } = await resolveAbsoluteFile(
      req.targetScope,
      targetName,
      req.targetProjectSlug,
      undefined,
      'conflict',
    );

    let exists = false;
    try {
      const stat = await fs.stat(targetAbs);
      if (stat.isFile()) exists = true;
    } catch {
      // missing
    }

    const warnings: Array<'plugin-root-reference'> = [];
    if (req.sourceScope === 'plugin' && PLUGIN_ROOT_RE.test(sourceFile.raw)) {
      warnings.push('plugin-root-reference');
    }

    if (exists) {
      if (req.onConflict === 'skip') {
        return {
          success: true,
          target: makeSourceLocation(req.targetScope, targetAbs, targetName, req.targetProjectSlug),
          skipped: true,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      if (req.onConflict === 'rename') {
        // `targetAbs` already IS the rename target, so reaching here means the
        // new name is taken too (or none was given) — re-prompt, never
        // overwrite (#3).
        throwMapped(
          HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code,
          !req.targetName || req.targetName === req.sourceName
            ? 'rename requires distinct targetName'
            : `rename target already exists: ${targetName}`,
        );
      }
      // overwrite → fall through
    }

    // Rewrite only frontmatter.name to match the target file stem (key
    // invariant) on the source's own frontmatter, so every other key
    // (permissionMode, disallowedTools, mcpServers, hooks…), comment and key
    // order survives the copy (#6).
    const rewritten = applyYamlFrontmatterPatch(sourceFile.raw, { name: targetName });

    // The client acknowledgement above only covers personal files — a
    // git-tracked target is hard-blocked like an edit is (#5, Story 30.1 AC4.b).
    await this.assertNoSecretOnSharedAgent(req.targetScope, req.targetProjectSlug, targetName, rewritten);

    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
    const targetRef = await this.buildEditableRef(req.targetScope, targetName, req.targetProjectSlug);
    await harnessService.write(targetRef, { content: rewritten });

    return {
      success: true,
      target: makeSourceLocation(req.targetScope, targetAbs, targetName, req.targetProjectSlug),
      skipped: false,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async deleteAgent(req: HarnessAgentDeleteRequest): Promise<HarnessAgentDeleteResponse> {
    validateAgentName(req.name);
    const { abs } = await resolveAbsoluteFile(req.scope, req.name, req.projectSlug);
    try {
      await fs.stat(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_AGENT_NOT_FOUND.code, 'agent not found');
      }
      throw err;
    }
    if (req.expectedMtime !== undefined || req.expectedVersion !== undefined) {
      // mtime and text of one generation — the version also catches a
      // same-mtime external write (RU-15.1 v2 #3).
      const current = await readAgentGeneration(abs);
      if (isStaleWrite(current, req)) {
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
          currentMtime: current.mtime,
          currentVersion: contentVersion(current.content),
        });
      }
    }
    await fs.unlink(abs);
    return { success: true };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Story 30.1 (AC4.b): a plaintext secret (body or frontmatter) may not be
   * written to a git-tracked (`shared`) project agent file — on every write
   * path (create, edit, copy), whatever the client acknowledged.
   */
  private async assertNoSecretOnSharedAgent(
    scope: 'project' | 'user',
    projectSlug: string | undefined,
    name: string,
    content: string,
  ): Promise<void> {
    if (scope !== 'project') return;
    const secrets = detectSecretsInText(content);
    await assertNoSecretOnShared({
      scope: 'project',
      projectSlug,
      relativePath: `.claude/agents/${name}.md`,
      secretDetected: secrets.matched,
      detectedAt: { lines: secrets.lines },
    });
  }

  private async buildEditableRef(
    scope: 'project' | 'user',
    name: string,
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
        relativePath: `${AGENTS_DIR}/${name}.md`,
      };
    }
    return {
      scope: 'user',
      relativePath: `${AGENTS_DIR}/${name}.md`,
    };
  }
}

// ---------------------------------------------------------------------------
// resolveSourceLocation — used by the controller to validate name/scope tuple
// ---------------------------------------------------------------------------

export async function resolveAgentSourceLocation(input: {
  scope: HarnessAgentSourceScope;
  name: string;
  projectSlug?: string;
  pluginKey?: string;
}): Promise<HarnessAgentSourceLocation> {
  const { abs } = await resolveAbsoluteFile(input.scope, input.name, input.projectSlug, input.pluginKey);
  return makeSourceLocation(input.scope, abs, input.name, input.projectSlug, input.pluginKey);
}

// Exposed for unit tests.
export const harnessAgentInternals = {
  detectExampleBlock,
  detectSecretsInText,
  parseAgentFrontmatter,
  serializeAgentFrontmatter,
  validateAgentName,
};

export const harnessAgentService = new HarnessAgentService();
