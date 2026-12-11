/**
 * Story 28.4: Harness Hook service.
 *
 * Combines three sources of hook definitions into a single 9-event card list:
 *   - <projectRoot>/.claude/settings.json     (hooks field)
 *   - ~/.claude/settings.json                 (hooks field)
 *   - <pluginInstallPath>/hooks/hooks.json    (hooks field, read-only)
 *
 * and the project's `.claude/settings.local.json` (local scope — this PC only;
 * the engine runs those hooks too, RU-10.1.2 #9).
 *
 * Disable-toggle mechanism follows Story 28.3 backup-file pattern (path 2):
 *   - <projectRoot>/.claude/hooks.disabled.json (project scope)
 *   - ~/.claude/hooks.disabled.json             (user scope)
 *   - ~/.claude/local-disabled/<slug>/hooks.disabled.json (local scope — kept on
 *     this PC, never in the project folder, so a secret cannot reach a shared file)
 *
 * `prompt`-type hook GA status is cached as `promptTypeSupport` on every list
 * response — the spike result toggles a single constant here without touching
 * the rest of the service. Default is `'unsupported'` (per the static evidence
 * dossier — 5/5 official plugin bundles use `command` only).
 */

import path from 'path';
import fs from 'fs/promises';
import {
  HARNESS_ERRORS,
  HARNESS_HOOK_EVENTS,
  type HarnessHookCard,
  type HarnessHookConfig,
  type HarnessHookCopyRequest,
  type HarnessHookCopyResponse,
  type HarnessHookCreateRequest,
  type HarnessHookCreateResponse,
  type HarnessHookDeleteRequest,
  type HarnessHookEvent,
  type HarnessHookListResponse,
  type HarnessHookMalformedEntry,
  type HarnessHookReadResponse,
  type HarnessHookSourceLocation,
  type HarnessHookSourceScope,
  type HarnessHookUpdateRequest,
  type HarnessHookUpdateResponse,
  type HarnessInstalledPluginEntry,
  type HarnessEngineSkippedFile,
  type HarnessPathRef,
} from '@hammoc/shared';
import { harnessService } from './harnessService.js';
import { loadedPluginInstallFor, loadedPluginInstalls } from '../utils/pluginLoadedInstall.js';
import { engineSettingsTargetOf, engineSkippedOf, isNotAFile, parseEngineJson, skippedSettingsFile, throwEngineSkipped } from '../utils/engineJson.js';
import { harnessPluginService } from './harnessPluginService.js';
import { assertLocalBackupWritable, getUserHarnessRoot, localBackupFilePath, localBackupNotOwnedField, localBackupRelativePath, localBackupWithheld, resolveHarnessPath, resolveProjectRoot } from '../utils/harnessPaths.js';
import { applyJsoncPatch, parseJsoncDocument } from '../utils/structuredEditor.js';
import { createLogger } from '../utils/logger.js';
import { detectSecretsInText as detectSecretsInTextCanonical, detectSecretsInValue } from '../utils/secretHeuristic.js';
import { assertNoSecretOnShared } from '../utils/assertNoSecretOnShared.js';
import { contentVersion, readTextGeneration } from '../utils/contentVersion.js';

const log = createLogger('harnessHookService');

/**
 * Spike result cache — flip to `'supported'` once the prompt-type hook spike
 * confirms Claude Code actually executes prompt-type entries. Default
 * `'unsupported'` matches the static evidence (5/5 official bundles use
 * command-type only).
 */
const PROMPT_TYPE_SUPPORT: 'supported' | 'unsupported' | 'unknown' = 'unsupported';

const SCOPE_PRIORITY: Record<HarnessHookSourceScope, number> = {
  local: 0,
  project: 1,
  user: 2,
  plugin: 3,
};

/** The scopes a hook card can be edited in. */
type EditableHookScope = 'project' | 'user' | 'local';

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

function isStaleWrite(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code;
}

/** What a STALE_WRITE says is on disk now — mtime, and the content version when known. */
function staleCurrentOf(err: unknown): { currentMtime: string; currentVersion?: string } {
  const e = err as { currentMtime?: string; currentVersion?: string };
  return {
    currentMtime: e.currentMtime ?? '',
    ...(e.currentVersion !== undefined ? { currentVersion: e.currentVersion } : {}),
  };
}

// ---------------------------------------------------------------------------
// Secret detection — Story 30.1 (Task 1.2) routed through
// `utils/secretHeuristic.ts` (canonical patterns shared with the agent /
// command / mcp services). The hook-specific shape (one matched-path string
// per scanned field) is preserved so the existing modal wiring needs no
// change.
// ---------------------------------------------------------------------------

export interface DetectSecretsResult {
  matched: boolean;
  paths: string[];
}

export function detectSecretsInHook(config: HarnessHookConfig): DetectSecretsResult {
  const paths: string[] = [];
  const fields: Array<['command' | 'prompt', string | undefined]> = [
    ['command', config.command],
    ['prompt', config.prompt],
  ];
  for (const [name, value] of fields) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (detectSecretsInTextCanonical(value).matched) {
      paths.push(name);
    }
  }
  return { matched: paths.length > 0, paths };
}

const PLUGIN_ROOT_TOKEN = '${CLAUDE_PLUGIN_ROOT}';

function containsPluginRootToken(config: HarnessHookConfig): boolean {
  return (
    (typeof config.command === 'string' && config.command.includes(PLUGIN_ROOT_TOKEN)) ||
    (typeof config.prompt === 'string' && config.prompt.includes(PLUGIN_ROOT_TOKEN))
  );
}

// ---------------------------------------------------------------------------
// File access helpers
// ---------------------------------------------------------------------------

/**
 * One hook entry at its position in the file (RU-10.1.2 #4·#5): `entry` is the
 * object as written — every field, including the ones the panel does not edit
 * (`async`, `onFailure`, `if`, `shell`, …) — and `config` is the panel's view of
 * it, `null` when the panel cannot show it (an `http` / `agent` hook, a
 * non-object). Slots keep the file's indices, so a card's coordinates are the
 * file's JSON path and moving / copying a hook writes `entry` whole.
 */
interface HookSlot {
  entry: unknown;
  config: HarnessHookConfig | null;
}

/** A matcher group at its file position. A group the panel cannot read keeps its slot with no hooks. */
interface MatcherGroup {
  matcher?: string;
  hooks: HookSlot[];
}

/** A group as written to disk. */
interface WrittenGroup {
  matcher?: string;
  hooks: unknown[];
}

interface HooksFileShape {
  hooks?: Partial<Record<HarnessHookEvent, unknown[]>>;
  // ...other settings.json fields are passed through by jsonc-parser.
}

interface ParsedFile {
  groups: Record<HarnessHookEvent, MatcherGroup[]>;
  mtime: string;
  /**
   * Content version of `rawText` — the whole text of the same read as `mtime`
   * (RU-15.1 v2 #3). '' for an absent file.
   */
  version: string;
  rawText: string;
  /** Absent file → present:false, mtime:'', version:''. */
  present: boolean;
}

/** What a caller last read of one file — either half may be absent (no guard on that half). */
interface ExpectedGeneration {
  expectedMtime?: string;
  expectedVersion?: string;
}

/**
 * STALE_WRITE unless `file` is still the generation the caller read: same mtime
 * and, when the caller names it, same content (RU-15.1 v2 #3 — a write that kept
 * the mtime on a coarse-mtime volume is caught by the version).
 */
function assertSameGeneration(
  file: ParsedFile,
  expected: ExpectedGeneration,
  staleFile: 'main' | 'backup',
  message: string,
): void {
  const mtimeMoved = expected.expectedMtime !== undefined && expected.expectedMtime !== file.mtime;
  const contentMoved = expected.expectedVersion !== undefined && expected.expectedVersion !== file.version;
  if (mtimeMoved || contentMoved) {
    throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, message, {
      currentMtime: file.mtime,
      ...(file.present ? { currentVersion: file.version } : {}),
      staleFile,
    });
  }
}

/** The settings parse every harness reader shares (RU-10.1.2 #11). null = not JSONC. */
function safeParseJsonc(text: string): unknown {
  const parsed = parseJsoncDocument(text);
  return parsed.ok ? parsed.value : null;
}

function emptyEventMap(): Record<HarnessHookEvent, MatcherGroup[]> {
  const out: Partial<Record<HarnessHookEvent, MatcherGroup[]>> = {};
  for (const event of HARNESS_HOOK_EVENTS) out[event] = [];
  return out as Record<HarnessHookEvent, MatcherGroup[]>;
}

/** The panel's fields of a hook entry, or null when the panel cannot show it. */
function viewOfEntry(h: unknown): HarnessHookConfig | null {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  const item = h as Record<string, unknown>;
  const t = item.type;
  if (t !== 'command' && t !== 'prompt') return null;
  const config: HarnessHookConfig = { type: t };
  if (typeof item.command === 'string') config.command = item.command;
  if (typeof item.prompt === 'string') config.prompt = item.prompt;
  if (typeof item.timeout === 'number' && Number.isFinite(item.timeout)) {
    config.timeout = item.timeout;
  }
  return config;
}

/** The hook fields the panel's form owns — a form save replaces these and keeps the rest (#5). */
const FORM_FIELDS = ['type', 'command', 'prompt', 'timeout'] as const;

function mergeFormConfig(entry: unknown, config: HarnessHookConfig): Record<string, unknown> {
  const next: Record<string, unknown> =
    entry && typeof entry === 'object' && !Array.isArray(entry) ? { ...(entry as Record<string, unknown>) } : {};
  for (const field of FORM_FIELDS) {
    if (config[field] !== undefined) next[field] = config[field];
    else delete next[field];
  }
  return next;
}

/** A raw save's `{ matcher?, hooks: [<one hook>] }` text — the hook is kept as written (#5). */
function parseRawHookPayload(raw: string): { entry: HarnessHookConfig; matcher: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      `raw payload is not valid JSON: ${(cause as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'raw payload must be an object');
  }
  const obj = parsed as { matcher?: unknown; hooks?: unknown };
  if (!Array.isArray(obj.hooks) || obj.hooks.length !== 1) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
      'raw payload must contain a single-hook hooks array',
    );
  }
  const entry = obj.hooks[0] as HarnessHookConfig;
  validateConfigShape(entry);
  return { entry, matcher: obj.matcher };
}

function extractGroups(parsed: unknown): Record<HarnessHookEvent, MatcherGroup[]> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const wrapper = (parsed as HooksFileShape).hooks;
  const result = emptyEventMap();
  if (wrapper === undefined || wrapper === null) return result;
  if (typeof wrapper !== 'object' || Array.isArray(wrapper)) return null;
  for (const event of HARNESS_HOOK_EVENTS) {
    const list = (wrapper as Record<string, unknown>)[event];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      // Single malformed event — keep the rest, drop this one.
      continue;
    }
    const groups: MatcherGroup[] = [];
    for (const raw of list) {
      const group = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { matcher?: unknown; hooks?: unknown })
        : {};
      const hooks: HookSlot[] = Array.isArray(group.hooks)
        ? group.hooks.map((entry) => ({ entry, config: viewOfEntry(entry) }))
        : [];
      const matcher = typeof group.matcher === 'string' ? group.matcher : undefined;
      groups.push({ matcher, hooks });
    }
    result[event] = groups;
  }
  return result;
}

/** The slot at a card's coordinates when the panel can address it (#4). */
function slotAt(file: ParsedFile, event: HarnessHookEvent, groupIndex: number, hookIndex: number): { group: MatcherGroup; slot: HookSlot; config: HarnessHookConfig } | undefined {
  const group = file.groups[event]?.[groupIndex];
  const slot = group?.hooks[hookIndex];
  if (!group || !slot || slot.config === null) return undefined;
  return { group, slot, config: slot.config };
}

async function readHarnessRefFile(ref: HarnessPathRef): Promise<ParsedFile> {
  // The turned-off local items an unfinished move keeps from this project are not its own:
  // none are listed, none can be turned on (RU-09.1.1 v2 verify30).
  if (await localBackupWithheld(ref)) {
    return { groups: emptyEventMap(), mtime: '', version: '', rawText: '', present: false };
  }
  try {
    // The edit read: full text, a binary file refused as HARNESS_PARSE_ERROR —
    // never an empty document that a write would then replace (RU-10.1.2 #17).
    const res = await harnessService.readForEdit(ref);
    const text = res.content;
    // The version of the very text the patch is built on (RU-15.1 v2 #3).
    const version = res.version;
    const trimmed = text.trim();
    if (!trimmed) {
      return { groups: emptyEventMap(), mtime: res.mtime, version, rawText: text, present: true };
    }
    let parsed: unknown;
    if (engineSettingsTargetOf(ref)) {
      // A settings file is read the engine's way: one it skips runs none of its
      // hooks, so it gives no cards and is not edited in place (RU-10.1.2 v2 #18).
      const doc = parseEngineJson(text);
      if (!doc.ok && doc.engineSkipped) {
        throwEngineSkipped(ref.relativePath ?? 'settings.json', await skippedSettingsFile(ref, { mtime: res.mtime, version }));
      }
      parsed = doc.ok ? doc.value : null;
    } else {
      // A `hooks.disabled.json` backup is Hammoc's own file — JSONC.
      parsed = safeParseJsonc(text);
    }
    if (parsed === null) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, `failed to parse ${ref.relativePath}`);
    }
    const groups = extractGroups(parsed);
    return {
      groups: groups ?? emptyEventMap(),
      mtime: res.mtime,
      version,
      rawText: text,
      present: true,
    };
  } catch (err) {
    if (isFileNotFound(err)) {
      return { groups: emptyEventMap(), mtime: '', version: '', rawText: '', present: false };
    }
    throw err;
  }
}

async function readPluginHooksFile(absoluteFile: string): Promise<ParsedFile> {
  const absent: ParsedFile = { groups: emptyEventMap(), mtime: '', version: '', rawText: '', present: false };
  let stat;
  try {
    stat = await fs.stat(absoluteFile);
  } catch {
    return absent;
  }
  if (!stat.isFile()) {
    return absent;
  }
  let generation: { mtime: string; content: string };
  try {
    // mtime and text of one generation (RU-15.1 v2 #3).
    generation = await readTextGeneration(absoluteFile);
  } catch {
    return absent;
  }
  const text = generation.content;
  const mtime = generation.mtime;
  const version = contentVersion(text);
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      groups: emptyEventMap(),
      mtime,
      version,
      rawText: text,
      present: true,
    };
  }
  const parsed = safeParseJsonc(trimmed);
  if (parsed === null) {
    return {
      groups: emptyEventMap(),
      mtime,
      version,
      rawText: text,
      present: false,
    };
  }
  const groups = extractGroups(parsed);
  return {
    groups: groups ?? emptyEventMap(),
    mtime,
    version,
    rawText: text,
    present: true,
  };
}

/**
 * The hook-panel cards a plugin's `hooks/hooks.json` gives — the plugin card's "hooks × N"
 * counts with the panel's own read so the two agree (RU-10.1.2 v2 #25): JSONC like every
 * harness settings read (#11), every hook of every group, and only the kinds the panel shows
 * a card for (an `http` / `agent` hook is not one — B-09-01).
 */
export async function countPluginHookCards(hooksFile: string): Promise<number> {
  const file = await readPluginHooksFile(hooksFile);
  let n = 0;
  for (const event of HARNESS_HOOK_EVENTS) {
    for (const group of file.groups[event]) {
      n += group.hooks.filter((slot) => slot.config !== null).length;
    }
  }
  return n;
}

function buildSettingsRef(scope: EditableHookScope, projectSlug?: string): HarnessPathRef {
  if (scope === 'user') {
    return { scope: 'user', relativePath: 'settings.json' };
  }
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `projectSlug required for ${scope} scope`);
  }
  if (scope === 'local') return buildLocalSettingsRef(projectSlug);
  return { scope: 'project', projectSlug, relativePath: 'settings.json' };
}

/**
 * Story 30.7 (Task A.2): build the local sibling ref for the project-scope
 * settings file — `.claude/settings.local.json`. Caller uses this when
 * routing a `SecretOnSharedDialog → Move to local` action so the hook entry
 * lands in the gitignored sibling instead of the shared `settings.json`.
 */
function buildLocalSettingsRef(projectSlug: string): HarnessPathRef {
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for local sibling');
  }
  return { scope: 'project', projectSlug, relativePath: 'settings.local.json' };
}

function buildBackupRef(scope: EditableHookScope, projectSlug?: string): HarnessPathRef {
  if (scope === 'user') {
    return { scope: 'user', relativePath: 'hooks.disabled.json' };
  }
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, `projectSlug required for ${scope} scope`);
  }
  if (scope === 'local') {
    // A turned-off local hook stays on this PC — the shared hooks.disabled.json would
    // carry the secret a local hook is kept local for (RU-10.1.2 #9).
    return { scope: 'user', relativePath: localBackupRelativePath(projectSlug, 'hooks.disabled.json') };
  }
  return { scope: 'project', projectSlug, relativePath: 'hooks.disabled.json' };
}

/** The absolute path of a project's local-only hook backup. */
function localBackupAbsolutePath(projectSlug: string): string {
  return localBackupFilePath(projectSlug, 'hooks.disabled.json');
}

async function getSettingsAbsolutePath(
  scope: 'project' | 'user',
  projectSlug?: string,
): Promise<string> {
  if (scope === 'user') {
    return path.join(getUserHarnessRoot(), 'settings.json');
  }
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for project scope');
  }
  const projectRoot = await resolveProjectRoot(projectSlug);
  return path.join(projectRoot, '.claude', 'settings.json');
}

async function getBackupAbsolutePath(
  scope: 'project' | 'user',
  projectSlug?: string,
): Promise<string> {
  if (scope === 'user') {
    return path.join(getUserHarnessRoot(), 'hooks.disabled.json');
  }
  if (!projectSlug) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for project scope');
  }
  const projectRoot = await resolveProjectRoot(projectSlug);
  return path.join(projectRoot, '.claude', 'hooks.disabled.json');
}

// ---------------------------------------------------------------------------
// JSONC patch helpers — every read-modify-write sequence flows through these
// so the round-trip preserves comments, key order, and trailing commas. The
// `applyHookPatches` helper bundles a sequence of structured ops into a single
// patchStructured call so empty-group cleanup happens atomically.
// ---------------------------------------------------------------------------

interface PatchTarget {
  ref: HarnessPathRef;
  /** ISO mtime for the STALE_WRITE guard. Empty string ⇒ create the file. */
  expectedMtime: string;
  /**
   * Content version of `source` — the text the patch is built on (RU-15.1 v2 #3).
   * The write is refused when the file no longer holds that text, even at the same
   * mtime. Ignored on create (`expectedMtime` '').
   */
  expectedVersion: string;
  /** Initial source text; pass current.rawText for an existing file or '' for a new one. */
  source: string;
}

/** The patch target of a file as read: its mtime, the version of its text and the text. */
function targetOf(ref: HarnessPathRef, file: ParsedFile): PatchTarget {
  return { ref, expectedMtime: file.mtime, expectedVersion: file.version, source: file.rawText };
}

/** The patch target of a text this service just wrote (rollback): its mtime, version and text. */
function targetOfWritten(ref: HarnessPathRef, written: { mtime: string; version: string; text: string }): PatchTarget {
  return { ref, expectedMtime: written.mtime, expectedVersion: written.version, source: written.text };
}

interface PatchOpInput {
  /** AST path inside the hooks structure — caller does NOT prefix with `'hooks'`. */
  path: (string | number)[];
  /** undefined = delete. */
  value: unknown;
}

function buildHooksPatch(target: PatchTarget, ops: PatchOpInput[]): string {
  // A missing, empty or whitespace-only file starts from the same empty document as every other
  // settings write (`{}\n`); the patcher only re-lays-out the text an edit inserts, so a one-line
  // `{ "hooks": {} }` seed would leave `{ "hooks": {` / `} }` in the created file (RU-10.1.2 v2 #34).
  const sourceText = target.source.trim().length === 0 ? '{}\n' : target.source;
  // Ensure the `hooks` wrapper exists before applying nested patches; jsonc-parser's
  // `modify` does set intermediate objects, but explicitly seeding `hooks: {}` keeps
  // the diff deterministic when the file existed without a hooks field (or was just seeded).
  const seeded = ensureHooksWrapper(sourceText);
  const patchOps = ops.map((op) => ({ path: ['hooks', ...op.path], value: op.value }));
  return applyJsoncPatch(seeded, patchOps);
}

function ensureHooksWrapper(source: string): string {
  const parsed = safeParseJsonc(source);
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, 'hooks')
  ) {
    return source;
  }
  // Insert `hooks: {}` so subsequent ops see a settled wrapper.
  return applyJsoncPatch(source, [{ path: ['hooks'], value: {} }]);
}

/**
 * The ops that take one hook out of a file. The group goes too when the hook was its only
 * entry, and the event key when that group was the event's only one — a removal leaves no
 * empty shell behind (B-09-04; RU-10.1.2 v2 #26). Counts every entry and group as written:
 * one the panel cannot show (#4) keeps its parent.
 */
function removeHookOps(file: ParsedFile, event: HarnessHookEvent, groupIndex: number, hookIndex: number): PatchOpInput[] {
  const groups = file.groups[event];
  if (groups[groupIndex].hooks.length > 1) {
    return [{ path: [event, groupIndex, 'hooks', hookIndex], value: undefined }];
  }
  return removeGroupOps(event, groupIndex, groups.length);
}

/** The op that takes a group out of an event holding `groupCount` groups — the event key when it is the last. */
function removeGroupOps(event: HarnessHookEvent, groupIndex: number, groupCount: number): PatchOpInput[] {
  return [{ path: groupCount > 1 ? [event, groupIndex] : [event], value: undefined }];
}

/**
 * Applies `ops` to the target file and writes it; returns the generation written and its
 * text (a rollback patches that text).
 *
 * Story 30.1 (AC4.b) shared-file gate: only the values the ops land are scanned — the hook
 * entries and matchers this write puts in the file, every string of them (#5 — fields outside
 * the form move too). A secret already elsewhere in the file neither blocks this write nor is
 * this gate's to report (RU-10.1.2 v2 #27 — the lint and share-scope card read the file), and
 * a write that only takes entries out lands nothing, so deleting, turning off or moving a
 * hook out of a file is never blocked (RU-11.3 v2 N3-1). Secret locations are the landed
 * fields' paths in the file (`hooks.Stop.0.hooks.0.command`).
 */
async function writeHookOps(
  target: PatchTarget,
  ops: PatchOpInput[],
): Promise<{ mtime: string; version: string; text: string }> {
  const patched = buildHooksPatch(target, ops);
  // Nor can one be turned off into it — the write is refused before it lands (verify30).
  await assertLocalBackupWritable(target.ref);
  // The harness path-ref carries `relativePath: 'settings.json'` (relative to `.claude/`);
  // the share-scope service expects the project-relative form, so we prefix.
  if (target.ref.scope === 'project' && target.ref.projectSlug) {
    const paths: string[] = [];
    for (const op of ops) {
      if (op.value === undefined) continue;
      paths.push(...detectSecretsInValue(op.value, ['hooks', ...op.path.map(String)]).paths);
    }
    await assertNoSecretOnShared({
      scope: 'project',
      projectSlug: target.ref.projectSlug,
      relativePath: `.claude/${target.ref.relativePath ?? 'settings.json'}`,
      secretDetected: paths.length > 0,
      detectedAt: { paths },
    });
  }

  if (!target.expectedMtime) {
    // A file read as missing may sit in a folder that does not exist yet — a fresh
    // project's `.claude/` or a local-only backup's folder (harnessService.write
    // never mkdirs; RU-10.1.2 v2 #23).
    await fs.mkdir(path.dirname((await resolveHarnessPath(target.ref)).absolutePath), { recursive: true });
  }
  // expectedMtime '' (the file was read as missing) → create it exclusively, so a
  // file another writer made in the meantime is a STALE_WRITE instead of being
  // overwritten (RU-10.1.2 #16).
  // The version guard catches a write that kept the mtime (RU-15.1 v2 #3).
  const written = target.expectedMtime
    ? await harnessService.write(target.ref, {
        content: patched,
        expectedMtime: target.expectedMtime,
        expectedVersion: target.expectedVersion,
      })
    : await harnessService.write(target.ref, { content: patched }, { exclusiveCreate: true });
  return { mtime: written.mtime, version: written.version, text: patched };
}

// ---------------------------------------------------------------------------
// Service class
// ---------------------------------------------------------------------------

class HarnessHookService {
  async listCards(currentProjectSlug?: string): Promise<HarnessHookListResponse> {
    const cardsByEvent: Record<HarnessHookEvent, HarnessHookCard[]> = emptyEventMap() as never;
    for (const e of HARNESS_HOOK_EVENTS) cardsByEvent[e] = [];
    const malformed: HarnessHookMalformedEntry[] = [];
    const engineSkipped: HarnessEngineSkippedFile[] = [];

    if (currentProjectSlug) {
      try {
        await this.enumerateProjectHooks(currentProjectSlug, cardsByEvent, malformed, engineSkipped);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== HARNESS_ERRORS.HARNESS_ROOT_MISSING.code) {
          throw err;
        }
      }
    }

    await this.enumerateUserHooks(cardsByEvent, malformed, engineSkipped);
    await this.enumeratePluginHooks(cardsByEvent, malformed, currentProjectSlug);

    for (const e of HARNESS_HOOK_EVENTS) {
      cardsByEvent[e].sort((a, b) => {
        const sd = SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
        if (sd !== 0) return sd;
        if (a.groupIndex !== b.groupIndex) return a.groupIndex - b.groupIndex;
        return a.hookIndex - b.hookIndex;
      });
      // AC4.e lock: a project / local hook holding a secret (RU-11.3 v2 #21).
      for (const card of cardsByEvent[e]) {
        if ((card.scope === 'project' || card.scope === 'local') && detectSecretsInHook(card.config).matched) {
          card.hasSecret = true;
        }
      }
    }

    const backups = await this.collectBackupGenerations(currentProjectSlug);

    return {
      cardsByEvent,
      malformed,
      promptTypeSupport: PROMPT_TYPE_SUPPORT,
      backupMtimeByScope: backups.mtimes,
      backupVersionByScope: backups.versions,
      engineSkipped,
      ...(await localBackupNotOwnedField(currentProjectSlug)),
    };
  }

  async readHook(loc: HarnessHookSourceLocation): Promise<HarnessHookReadResponse> {
    const file = await readFileForLocation(loc);
    const found = slotAt(file, loc.event, loc.groupIndex, loc.hookIndex);
    if (!found) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code,
        `hook not found at ${loc.event}[${loc.groupIndex}].hooks[${loc.hookIndex}]`,
      );
    }
    const { group, slot, config } = found;
    // The raw editor shows the entry as written, every field included (#5).
    const raw = JSON.stringify(
      group.matcher !== undefined ? { matcher: group.matcher, hooks: [slot.entry] } : { hooks: [slot.entry] },
      null,
      2,
    );
    return {
      source: loc,
      matcher: group.matcher,
      config,
      raw,
      mtime: file.mtime,
      version: file.version,
      disabledByBackup: loc.disabledByBackup,
    };
  }

  async createHook(req: HarnessHookCreateRequest): Promise<HarnessHookCreateResponse> {
    if ((req.config === undefined) === (req.raw === undefined)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'exactly one of config / raw is required');
    }
    const ref = req.disabledByBackup
      ? buildBackupRef(req.scope, req.projectSlug)
      : buildSettingsRef(req.scope, req.projectSlug);
    const file = await readHarnessRefFile(ref);
    if (file.present) {
      assertSameGeneration(file, req, 'main', 'file changed on disk');
    }
    let entry: unknown;
    let matcher = req.matcher;
    if (req.raw !== undefined) {
      const parsedRaw = parseRawHookPayload(req.raw);
      entry = parsedRaw.entry;
      matcher = typeof parsedRaw.matcher === 'string' ? parsedRaw.matcher : undefined;
    } else {
      validateConfigShape(req.config!);
      entry = req.config;
    }
    const newGroup: WrittenGroup = matcher
      ? { matcher, hooks: [entry] }
      : { hooks: [entry] };
    const existing = file.groups[req.event] ?? [];
    const newGroupIndex = existing.length;
    const result = await writeHookOps(targetOf(ref, file), [{ path: [req.event, newGroupIndex], value: newGroup }]);
    return { success: true, mtime: result.mtime, version: result.version, newGroupIndex, newHookIndex: 0 };
  }

  /**
   * Story 30.7 (Task A.2): redirect a project-scope hook save to the
   * `.claude/settings.local.json` sibling. Re-uses the same JSONC patch
   * helpers as the main settings.json path, but targets the local sibling
   * (which is gitignored when the project sets up the `*.local.*` pattern).
   * `writeHookOps` invokes `assertNoSecretOnShared` against the local
   * sibling's relative path — if the project's `.gitignore` excludes the
   * sibling, the verdict is `local` and the write succeeds; otherwise the
   * helper re-throws `HARNESS_SECRET_ON_SHARED` for the client to handle
   * via the gitignore guidance flow (Task D).
   *
   * Append-only semantics: the new hook lands at the end of the existing
   * event's groups array in the sibling file. If the sibling does not yet
   * exist, the patch creates it from the empty document every settings write starts from.
   *
   * The saved hook keeps every field the edited hook has (#5): a form save
   * (`config`) with the edited card's `source` is merged into that card's
   * entry as written, and a raw save (`raw`) writes its hook and matcher as
   * the user typed them. The form save reads that entry under the same rule as
   * a same-file form save: when `expectedMtime` (the card file's mtime as the
   * editor read it) no longer matches, the save stops with STALE_WRITE instead of
   * merging whatever entry now sits at that position.
   */
  async writeLocalSibling(input: {
    projectSlug: string;
    event: HarnessHookEvent;
    matcher?: string;
    config?: HarnessHookConfig;
    /** The card the form save edits — its entry's fields outside the form are kept. */
    source?: HarnessHookSourceLocation;
    /** The card file's mtime as read — checked against `source`'s file before its entry is merged. */
    expectedMtime?: string;
    /** The card file's content version as read (RU-15.1 v2 #3) — checked with `expectedMtime`. */
    expectedVersion?: string;
    /** The raw `{ matcher?, hooks: [<hook>] }` text (replaces `config` and `matcher`). */
    raw?: string;
  }): Promise<{ success: true; mtime: string; version: string; siblingRelativePath: string; newGroupIndex: number; newHookIndex: number }> {
    if (!input.projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for sibling save');
    }
    if (!HARNESS_HOOK_EVENTS.includes(input.event)) {
      throwMapped(HARNESS_ERRORS.HARNESS_HOOK_INVALID_EVENT.code, `unknown event: ${input.event}`);
    }
    if ((input.config === undefined) === (input.raw === undefined)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'exactly one of config / raw is required for sibling save');
    }
    let entry: unknown;
    let matcher = input.matcher;
    if (input.raw !== undefined) {
      const parsedRaw = parseRawHookPayload(input.raw);
      entry = parsedRaw.entry;
      matcher = typeof parsedRaw.matcher === 'string' ? parsedRaw.matcher : undefined;
    } else {
      const config = input.config!;
      validateConfigShape(config);
      if (input.source) {
        const sourceFile = await readFileForLocation(input.source);
        assertSameGeneration(sourceFile, input, 'main', 'file changed on disk');
        const found = slotAt(sourceFile, input.source.event, input.source.groupIndex, input.source.hookIndex);
        if (!found) {
          throwMapped(
            HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code,
            `hook not found at ${input.source.event}[${input.source.groupIndex}].hooks[${input.source.hookIndex}]`,
          );
        }
        entry = mergeFormConfig(found.slot.entry, config);
      } else {
        entry = config;
      }
    }
    const ref = buildLocalSettingsRef(input.projectSlug);
    const file = await readHarnessRefFile(ref);
    const newGroup: WrittenGroup = matcher ? { matcher, hooks: [entry] } : { hooks: [entry] };
    const existing = file.groups[input.event] ?? [];
    const newGroupIndex = existing.length;
    const result = await writeHookOps(targetOf(ref, file), [{ path: [input.event, newGroupIndex], value: newGroup }]);
    return {
      success: true,
      mtime: result.mtime,
      version: result.version,
      siblingRelativePath: '.claude/settings.local.json',
      newGroupIndex,
      newHookIndex: 0,
    };
  }

  /**
   * The workbench's "Move to local" of a shared project hook (RU-11.3 v2 #5): the saved
   * hook goes to this PC's local file and the original leaves the shared one — appending
   * alone left both in the engine's merged hooks, so the hook ran twice. A turned-off hook
   * moves between the backups (project `hooks.disabled.json` → this PC's local backup)
   * and stays off.
   *
   * `source` is the original's position; `expectedMtime` / `expectedVersion` are the
   * generation of its file that position was read from — the removal is by position, so
   * the guard is required. The destination is written first and the original removed
   * second; a failed removal takes the destination's new group back out, so neither file
   * is left changed alone.
   */
  async moveToLocal(input: {
    source: HarnessHookSourceLocation;
    expectedMtime: string;
    expectedVersion?: string;
    /** A form save — merged into the original's entry (its fields outside the form stay). */
    config?: HarnessHookConfig;
    /** The group matcher of a form save. */
    matcher?: string;
    /** A raw save's `{ matcher?, hooks: [<hook>] }` text (replaces `config` and `matcher`). */
    raw?: string;
  }): Promise<{ success: true; mtime: string; version: string; siblingRelativePath: string; newGroupIndex: number; newHookIndex: number }> {
    const { source } = input;
    if (source.scope !== 'project' || !source.projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'only a project hook moves to local');
    }
    if (!input.expectedMtime) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'expectedMtime is required to move a hook');
    }
    if ((input.config === undefined) === (input.raw === undefined)) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'exactly one of config / raw is required to move a hook');
    }
    const projectSlug = source.projectSlug;
    const sourceRef = source.disabledByBackup ? buildBackupRef('project', projectSlug) : buildSettingsRef('project', projectSlug);
    const destRef = source.disabledByBackup ? buildBackupRef('local', projectSlug) : buildLocalSettingsRef(projectSlug);

    const sourceFile = await readHarnessRefFile(sourceRef);
    assertSameGeneration(sourceFile, input, 'main', 'file changed on disk');
    const found = slotAt(sourceFile, source.event, source.groupIndex, source.hookIndex);
    if (!found) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code,
        `hook not found at ${source.event}[${source.groupIndex}].hooks[${source.hookIndex}]`,
      );
    }
    let entry: unknown;
    let matcher = input.matcher;
    if (input.raw !== undefined) {
      const parsedRaw = parseRawHookPayload(input.raw);
      entry = parsedRaw.entry;
      matcher = typeof parsedRaw.matcher === 'string' ? parsedRaw.matcher : undefined;
    } else {
      validateConfigShape(input.config!);
      entry = mergeFormConfig(found.slot.entry, input.config!);
    }

    const destFile = await readHarnessRefFile(destRef);
    const newGroupIndex = (destFile.groups[source.event] ?? []).length;
    const newGroup: WrittenGroup = matcher ? { matcher, hooks: [entry] } : { hooks: [entry] };
    const destWrite = await writeHookOps(targetOf(destRef, destFile), [
      { path: [source.event, newGroupIndex], value: newGroup },
    ]);

    try {
      await writeHookOps(
        targetOf(sourceRef, sourceFile),
        removeHookOps(sourceFile, source.event, source.groupIndex, source.hookIndex),
      );
    } catch (err) {
      await writeHookOps(
        targetOfWritten(destRef, destWrite),
        removeGroupOps(source.event, newGroupIndex, newGroupIndex + 1),
      ).catch(
        (rollbackErr) => {
          log.warn(`move-to-local rollback failed for ${source.event}[${newGroupIndex}]: ${(rollbackErr as Error).message}`);
        },
      );
      throw err;
    }
    return {
      success: true,
      mtime: destWrite.mtime,
      version: destWrite.version,
      siblingRelativePath: source.disabledByBackup ? localBackupRelativePath(projectSlug, 'hooks.disabled.json') : '.claude/settings.local.json',
      newGroupIndex,
      newHookIndex: 0,
    };
  }

  async updateHook(
    loc: HarnessHookSourceLocation,
    body: HarnessHookUpdateRequest,
  ): Promise<HarnessHookUpdateResponse> {
    if (loc.scope === 'plugin') {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin-scope hooks are read-only');
    }
    const editableScope = loc.scope as EditableHookScope;

    const provided = [body.config, body.matcher !== undefined ? 1 : undefined, body.raw, body.enabled].filter(
      (x) => x !== undefined,
    );
    if (provided.length !== 1) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        'exactly one of config / matcher / raw / enabled is required',
      );
    }

    if (body.enabled !== undefined) {
      return this.toggleEnabled(loc, body.enabled, {
        main: { expectedMtime: body.expectedMtime, expectedVersion: body.expectedVersion },
        backup: { expectedMtime: body.expectedBackupMtime, expectedVersion: body.expectedBackupVersion },
      });
    }

    // matcher / config / raw paths all target the same main settings.json file.
    const ref = loc.disabledByBackup
      ? buildBackupRef(editableScope, loc.projectSlug)
      : buildSettingsRef(editableScope, loc.projectSlug);
    const file = await readHarnessRefFile(ref);
    assertSameGeneration(file, body, 'main', 'file changed on disk');
    const groups = file.groups[loc.event] ?? [];
    const found = slotAt(file, loc.event, loc.groupIndex, loc.hookIndex);
    if (!found) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code,
        `hook not found at ${loc.event}[${loc.groupIndex}].hooks[${loc.hookIndex}]`,
      );
    }
    const { group, slot } = found;

    if (body.config !== undefined) {
      validateConfigShape(body.config);
      // The form edits its own fields; the entry's other fields stay (#5).
      const result = await writeHookOps(targetOf(ref, file), [{ path: [loc.event, loc.groupIndex, 'hooks', loc.hookIndex], value: mergeFormConfig(slot.entry, body.config) }]);
      return { success: true, mtime: result.mtime, version: result.version };
    }

    if (body.raw !== undefined) {
      const { entry: nextConfig, matcher: rawMatcher } = parseRawHookPayload(body.raw);
      const ops: PatchOpInput[] = [
        { path: [loc.event, loc.groupIndex, 'hooks', loc.hookIndex], value: nextConfig },
      ];
      if (typeof rawMatcher === 'string') {
        ops.push({ path: [loc.event, loc.groupIndex, 'matcher'], value: rawMatcher });
      } else if (rawMatcher === undefined || rawMatcher === null) {
        ops.push({ path: [loc.event, loc.groupIndex, 'matcher'], value: undefined });
      }
      const result = await writeHookOps(targetOf(ref, file), ops);
      return { success: true, mtime: result.mtime, version: result.version };
    }

    // matcher path
    const newMatcher = body.matcher;
    const splitFromGroup = body.splitFromGroup === true;
    const groupHookCount = group.hooks.length;
    if (splitFromGroup && groupHookCount <= 1) {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'splitFromGroup is a no-op for single-hook groups', {
        cause: 'split-noop',
      });
    }

    if (splitFromGroup) {
      // Extract the hook (as written) into a new group, leaving siblings under the original matcher.
      const extracted = slot.entry;
      const newGroupIndex = groups.length;
      const ops: PatchOpInput[] = [
        // Remove the extracted hook from its original group's hooks[].
        { path: [loc.event, loc.groupIndex, 'hooks', loc.hookIndex], value: undefined },
        // Append the extracted hook as a new single-hook group with the new matcher.
        {
          path: [loc.event, newGroupIndex],
          value:
            newMatcher !== null && newMatcher !== undefined && newMatcher !== ''
              ? { matcher: newMatcher, hooks: [extracted] }
              : { hooks: [extracted] },
        },
      ];
      const result = await writeHookOps(targetOf(ref, file), ops);
      return {
        success: true,
        mtime: result.mtime,
        version: result.version,
        newGroupIndex,
        newHookIndex: 0,
      };
    }

    // Default — update the parent group's matcher field; siblings inherit.
    const ops: PatchOpInput[] = [];
    if (newMatcher === null || newMatcher === '' || newMatcher === undefined) {
      ops.push({ path: [loc.event, loc.groupIndex, 'matcher'], value: undefined });
    } else {
      ops.push({ path: [loc.event, loc.groupIndex, 'matcher'], value: newMatcher });
    }
    const result = await writeHookOps(targetOf(ref, file), ops);
    const response: HarnessHookUpdateResponse = { success: true, mtime: result.mtime, version: result.version };
    if (groupHookCount >= 2) {
      response.affectedSiblings = groupHookCount - 1;
    }
    return response;
  }

  async copyHook(req: HarnessHookCopyRequest): Promise<HarnessHookCopyResponse> {
    const sourceLoc = await this.resolveCopySource(req);
    const sourceFile = await readFileForLocation(sourceLoc);
    const source = slotAt(sourceFile, req.sourceEvent, req.sourceGroupIndex, req.sourceHookIndex);
    if (!source) {
      throwMapped(HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code, 'source hook not found');
    }
    const { group: sourceGroup, config: sourceConfig } = source;
    // The copy writes the entry as written, every field included (#5).
    const sourceEntry = source.slot.entry;

    if (req.acknowledgedWarning !== true) {
      const secrets = detectSecretsInHook(sourceConfig);
      throwMapped(
        HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
        'client must show the type-warning modal and echo acknowledgedWarning',
        {
          cause: 'type-warning-not-acknowledged',
          details: {
            hookType: sourceConfig.type,
            ...(secrets.matched ? { secretPaths: secrets.paths } : {}),
          },
        },
      );
    }

    if (req.targetScope === 'plugin' as never) {
      throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'plugin destinations are forbidden');
    }
    const targetRef = buildSettingsRef(req.targetScope, req.targetProjectSlug);
    const targetFile = await readHarnessRefFile(targetRef);
    const targetGroups = targetFile.groups[req.sourceEvent] ?? [];

    const matcher = sourceGroup.matcher;
    // Conflict = matcher + body equality.
    const conflictIndex = targetGroups.findIndex((g) => {
      if ((g.matcher ?? '') !== (matcher ?? '')) return false;
      if (g.hooks.length !== 1) return false;
      const only = g.hooks[0].config;
      return only !== null && configsEqual(only, sourceConfig);
    });

    if (conflictIndex >= 0) {
      switch (req.onConflict) {
        case 'skip':
          return {
            success: true,
            newGroupIndex: conflictIndex,
            newHookIndex: 0,
            skipped: true,
          };
        case 'overwrite': {
          // Overwrite the existing matcher group's single hook in-place.
          const ops: PatchOpInput[] = [
            { path: [req.sourceEvent, conflictIndex, 'hooks', 0], value: sourceEntry },
          ];
          if (matcher !== undefined) {
            ops.push({ path: [req.sourceEvent, conflictIndex, 'matcher'], value: matcher });
          }
          await writeHookOps(targetOf(targetRef, targetFile), ops);
          const warnings = collectCopyWarnings(req, sourceConfig);
          return {
            success: true,
            newGroupIndex: conflictIndex,
            newHookIndex: 0,
            skipped: false,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        case 'duplicate':
          // Fall through to append a new group below.
          break;
      }
    }

    const newGroupIndex = targetGroups.length;
    const newGroup: WrittenGroup = matcher
      ? { matcher, hooks: [sourceEntry] }
      : { hooks: [sourceEntry] };
    await writeHookOps(targetOf(targetRef, targetFile), [{ path: [req.sourceEvent, newGroupIndex], value: newGroup }]);
    const warnings = collectCopyWarnings(req, sourceConfig);
    return {
      success: true,
      newGroupIndex,
      newHookIndex: 0,
      skipped: false,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async deleteHook(req: HarnessHookDeleteRequest): Promise<{ success: true }> {
    // A turned-off hook lives in the scope's backup file — delete it there (RU-11.1.2 #25).
    const ref = req.disabledByBackup
      ? buildBackupRef(req.scope, req.projectSlug)
      : buildSettingsRef(req.scope, req.projectSlug);
    const file = await readHarnessRefFile(ref);
    assertSameGeneration(file, req, 'main', 'file changed on disk');
    const found = slotAt(file, req.event, req.groupIndex, req.hookIndex);
    if (!found) {
      throwMapped(HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code, 'hook not found');
    }
    // If this removal empties the group (or the event), it goes too.
    await writeHookOps(targetOf(ref, file), removeHookOps(file, req.event, req.groupIndex, req.hookIndex));
    return { success: true };
  }

  /**
   * Whether the project's `.claude/settings.local.json` defines a hook. The engine
   * runs those hooks (a "Move to local" save lands there) though the panel does
   * not list that file, so the onboarding presence check reads it too
   * (RU-10.1.2 #9). Throws HARNESS_PARSE_ERROR for an unreadable file and
   * HARNESS_ENGINE_UNREADABLE for one the engine skips (RU-10.1.2 v2 #18).
   */
  async hasProjectLocalHooks(projectSlug: string): Promise<boolean> {
    const file = await readHarnessRefFile(buildLocalSettingsRef(projectSlug));
    return HARNESS_HOOK_EVENTS.some((event) =>
      file.groups[event].some((group) => group.hooks.some((slot) => slot.config !== null)),
    );
  }

  // ---- enumeration -------------------------------------------------------

  private async enumerateProjectHooks(
    projectSlug: string,
    cards: Record<HarnessHookEvent, HarnessHookCard[]>,
    malformed: HarnessHookMalformedEntry[],
    engineSkipped: HarnessEngineSkippedFile[],
  ): Promise<void> {
    const settingsRef: HarnessPathRef = { scope: 'project', projectSlug, relativePath: 'settings.json' };
    const projectRoot = await resolveProjectRoot(projectSlug);
    const settingsAbs = path.join(projectRoot, '.claude', 'settings.json');
    await this.collectFromHarnessRef('project', settingsRef, settingsAbs, cards, malformed, false, projectSlug, engineSkipped);

    const backupRef: HarnessPathRef = { scope: 'project', projectSlug, relativePath: 'hooks.disabled.json' };
    const backupAbs = path.join(projectRoot, '.claude', 'hooks.disabled.json');
    await this.collectFromHarnessRef('project', backupRef, backupAbs, cards, malformed, true, projectSlug);

    // The local scope — the engine runs `.claude/settings.local.json` hooks too, so
    // the panel lists them to edit, turn off and delete (RU-10.1.2 #9).
    const localAbs = path.join(projectRoot, '.claude', 'settings.local.json');
    await this.collectFromHarnessRef('local', buildLocalSettingsRef(projectSlug), localAbs, cards, malformed, false, projectSlug, engineSkipped);
    // A turned-off local folder not known to be this project's lists none of its hooks
    // (RU-10.1.2 v2 verify16 new-A) — `listCards` names its owner record.
    await this.collectFromHarnessRef(
      'local', buildBackupRef('local', projectSlug), localBackupAbsolutePath(projectSlug), cards, malformed, true, projectSlug,
    );
  }

  private async enumerateUserHooks(
    cards: Record<HarnessHookEvent, HarnessHookCard[]>,
    malformed: HarnessHookMalformedEntry[],
    engineSkipped: HarnessEngineSkippedFile[],
  ): Promise<void> {
    const settingsRef: HarnessPathRef = { scope: 'user', relativePath: 'settings.json' };
    const settingsAbs = path.join(getUserHarnessRoot(), 'settings.json');
    await this.collectFromHarnessRef('user', settingsRef, settingsAbs, cards, malformed, false, undefined, engineSkipped);

    const backupRef: HarnessPathRef = { scope: 'user', relativePath: 'hooks.disabled.json' };
    const backupAbs = path.join(getUserHarnessRoot(), 'hooks.disabled.json');
    await this.collectFromHarnessRef('user', backupRef, backupAbs, cards, malformed, true);
  }

  private async enumeratePluginHooks(
    cards: Record<HarnessHookEvent, HarnessHookCard[]>,
    malformed: HarnessHookMalformedEntry[],
    currentProjectSlug?: string,
  ): Promise<void> {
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
          return;
        }
      }
    } catch (err) {
      if (isFileNotFound(err)) return;
      throw err;
    }

    // A plugin's hooks run only while the plugin is on (`enabledPlugins`) — the
    // plugin panel's rule, not re-implemented here (RU-10.1.2 #10).
    const pluginEnabled = await harnessPluginService.enabledResolver(currentProjectSlug);
    // One install per plugin key — the one this project loads (RU-10.1.2 v2 #28).
    for (const [pluginKey, entry] of await loadedPluginInstalls(installed.plugins, currentProjectSlug)) {
      const enabled = pluginEnabled(pluginKey, entry);
      const installRoot = path.resolve(entry.installPath);
      const hooksFile = path.join(entry.installPath, 'hooks', 'hooks.json');
      const resolved = path.resolve(hooksFile);
      if (resolved !== installRoot && !resolved.startsWith(installRoot + path.sep)) continue;
      const file = await readPluginHooksFile(hooksFile);
      if (!file.present && file.mtime === '') {
        continue;
      }
      if (!file.present && file.rawText.length > 0) {
        malformed.push({
          scope: 'plugin',
          absoluteFile: hooksFile,
          pluginKey,
          reason: 'failed to parse JSON',
        });
        continue;
      }
      for (const event of HARNESS_HOOK_EVENTS) {
        const groups = file.groups[event];
        for (let gi = 0; gi < groups.length; gi += 1) {
          const group = groups[gi];
          for (let hi = 0; hi < group.hooks.length; hi += 1) {
            const config = group.hooks[hi].config;
            if (config === null) continue;
            cards[event].push({
              scope: 'plugin',
              absoluteFile: hooksFile,
              pluginKey,
              // The project whose loaded install this card came from — opening or copying
              // it finds the hook again in that install (verify19 신규-B).
              ...(currentProjectSlug ? { projectSlug: currentProjectSlug } : {}),
              event,
              groupIndex: gi,
              hookIndex: hi,
              disabledByBackup: false,
              matcher: group.matcher,
              // Every entry the group holds, cardless ones too — what a matcher save reaches (RU-11.1.2 #37).
              groupHookCount: group.hooks.length,
              config,
              mtime: file.mtime,
              enabled,
            });
          }
        }
      }
    }
  }

  private async collectFromHarnessRef(
    scope: EditableHookScope,
    ref: HarnessPathRef,
    absoluteFile: string,
    cards: Record<HarnessHookEvent, HarnessHookCard[]>,
    malformed: HarnessHookMalformedEntry[],
    disabledByBackup: boolean,
    projectSlug?: string,
    engineSkipped?: HarnessEngineSkippedFile[],
  ): Promise<void> {
    let file: ParsedFile;
    try {
      file = await readHarnessRefFile(ref);
    } catch (err) {
      // A settings file the engine skips is listed for the person to rewrite — none of its hooks run (#18).
      const skipped = engineSkippedOf(err);
      if (skipped && engineSkipped) {
        engineSkipped.push(skipped);
        return;
      }
      if ((err as NodeJS.ErrnoException)?.code === HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) {
        malformed.push({
          scope,
          absoluteFile,
          projectSlug,
          reason: 'failed to parse JSON',
        });
        return;
      }
      // A folder where the file goes runs no hooks, as the engine reads it — the panel
      // names it and lists the other files' hooks (RU-10.1.2 v2 verify25 #33).
      if (isNotAFile(err)) {
        malformed.push({ scope, absoluteFile, projectSlug, reason: 'not a file', notAFile: true });
        return;
      }
      throw err;
    }
    if (!file.present) return;
    for (const event of HARNESS_HOOK_EVENTS) {
      const groups = file.groups[event];
      for (let gi = 0; gi < groups.length; gi += 1) {
        const group = groups[gi];
        for (let hi = 0; hi < group.hooks.length; hi += 1) {
          const config = group.hooks[hi].config;
          // An entry the panel cannot show keeps its index but gets no card (#4).
          if (config === null) continue;
          cards[event].push({
            scope,
            absoluteFile,
            projectSlug,
            event,
            groupIndex: gi,
            hookIndex: hi,
            disabledByBackup,
            matcher: group.matcher,
            // Every entry the group holds, cardless ones too — what a matcher save reaches (RU-11.1.2 #37).
            groupHookCount: group.hooks.length,
            config,
            mtime: file.mtime,
            version: file.version,
            enabled: !disabledByBackup,
          });
        }
      }
    }
  }

  /**
   * The mtime and content version of each writable scope's `hooks.disabled.json`
   * (RU-15.1 v2 #3 — the version from the same read as the mtime). An absent
   * file leaves its scope out of both maps.
   */
  private async collectBackupGenerations(
    currentProjectSlug?: string,
  ): Promise<{ mtimes: Partial<Record<EditableHookScope, string>>; versions: Partial<Record<EditableHookScope, string>> }> {
    const mtimes: Partial<Record<EditableHookScope, string>> = {};
    const versions: Partial<Record<EditableHookScope, string>> = {};
    const collect = async (scope: EditableHookScope, file: string): Promise<void> => {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return;
      const generation = await readTextGeneration(file);
      mtimes[scope] = generation.mtime;
      versions[scope] = contentVersion(generation.content);
    };
    try {
      await collect('user', path.join(getUserHarnessRoot(), 'hooks.disabled.json'));
    } catch {
      // file absent — leave the user scope undefined
    }
    if (currentProjectSlug) {
      try {
        const projectRoot = await resolveProjectRoot(currentProjectSlug);
        await collect('project', path.join(projectRoot, '.claude', 'hooks.disabled.json'));
      } catch {
        // file absent — leave the project scope undefined
      }
      try {
        if (!(await localBackupWithheld(buildBackupRef('local', currentProjectSlug)))) {
          await collect('local', localBackupAbsolutePath(currentProjectSlug));
        }
      } catch {
        // file absent — leave the local scope undefined
      }
    }
    return { mtimes, versions };
  }

  /**
   * The copy source as the read and edit paths resolve it — the same function, so an off card
   * (`sourceDisabledByBackup`) is read from the backup file its coordinates index (RU-05.4 #7).
   */
  private async resolveCopySource(req: HarnessHookCopyRequest): Promise<HarnessHookSourceLocation> {
    return resolveSourceLocation({
      scope: req.sourceScope,
      event: req.sourceEvent,
      groupIndex: req.sourceGroupIndex,
      hookIndex: req.sourceHookIndex,
      projectSlug: req.sourceProjectSlug,
      pluginKey: req.sourcePluginKey,
      disabledByBackup: req.sourceScope !== 'plugin' && req.sourceDisabledByBackup === true,
    });
  }

  // ---- enabled toggle (AC5) ---------------------------------------------

  /**
   * `expectedMtime` guards the file the hook lives in — the card's own `mtime`,
   * as for every other edit of the card: `settings.json` when turning off,
   * `hooks.disabled.json` when turning a backup-resident hook back on
   * (RU-10.1.2 #1 — it used to be compared with `settings.json` on the way back
   * too, so a turned-off hook could never be turned on again). Appending to the
   * other file needs no caller guard: it is read fresh and written against
   * that read's mtime and content version.
   *
   * RU-15.1 v2 #3: each guard carries the content version beside the mtime
   * (`main` = the card's `mtime` / `version`, `backup` = the scope's
   * `backupMtimeByScope` / `backupVersionByScope`), so a write that kept the
   * mtime is refused too.
   */
  private async toggleEnabled(
    loc: HarnessHookSourceLocation,
    enabled: boolean,
    expected: { main: ExpectedGeneration; backup: ExpectedGeneration },
  ): Promise<HarnessHookUpdateResponse> {
    const editableScope = loc.scope as EditableHookScope;
    const mainRef = buildSettingsRef(editableScope, loc.projectSlug);
    const backupRef = buildBackupRef(editableScope, loc.projectSlug);
    // Either way the backup is written: refused before the settings file is touched (verify32).
    await assertLocalBackupWritable(backupRef);

    if (enabled) {
      // backup → main: source lives in the backup file currently.
      if (!loc.disabledByBackup) {
        throwMapped(
          HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
          'enable can only run against a backup-resident hook',
        );
      }
      const backupFile = await readHarnessRefFile(backupRef);
      // The card's own guard and the backup guard both name the backup file here.
      for (const guard of [expected.main, expected.backup]) {
        assertSameGeneration(backupFile, guard, 'backup', 'backup changed on disk');
      }
      const found = slotAt(backupFile, loc.event, loc.groupIndex, loc.hookIndex);
      if (!found) {
        throwMapped(HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code, 'hook not in backup');
      }
      const { group: backupGroup, slot } = found;
      const matcher = backupGroup.matcher;

      const mainFile = await readHarnessRefFile(mainRef);
      const mainGroups = mainFile.groups[loc.event] ?? [];
      // The entry moves as written, every field included (#5).
      const newGroup: WrittenGroup = matcher
        ? { matcher, hooks: [slot.entry] }
        : { hooks: [slot.entry] };
      const newMainIndex = mainGroups.length;
      const mainWrite = await writeHookOps(targetOf(mainRef, mainFile), [{ path: [loc.event, newMainIndex], value: newGroup }]);

      // Now take the hook out of the backup — its group (and event) too when it was the last.
      try {
        const backupWrite = await writeHookOps(
          targetOf(backupRef, backupFile),
          removeHookOps(backupFile, loc.event, loc.groupIndex, loc.hookIndex),
        );
        return {
          success: true,
          mtime: mainWrite.mtime,
          version: mainWrite.version,
          backupMtime: backupWrite.mtime,
          backupVersion: backupWrite.version,
        };
      } catch (err) {
        // Rollback: drop the group we just appended to main.
        await writeHookOps(
          targetOfWritten(mainRef, mainWrite),
          removeGroupOps(loc.event, newMainIndex, newMainIndex + 1),
        ).catch((rollbackErr) => {
          log.warn(
            `enable rollback failed for ${loc.event}[${loc.groupIndex}]: ${(rollbackErr as Error).message}`,
          );
        });
        if (isStaleWrite(err)) {
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'backup changed on disk', {
            ...staleCurrentOf(err),
            staleFile: 'backup',
          });
        }
        throw err;
      }
    }

    // enabled === false → main → backup move
    if (loc.disabledByBackup) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_FORBIDDEN.code,
        'disable can only run against a main-resident hook',
      );
    }
    const mainFile = await readHarnessRefFile(mainRef);
    assertSameGeneration(mainFile, expected.main, 'main', 'main changed on disk');
    const found = slotAt(mainFile, loc.event, loc.groupIndex, loc.hookIndex);
    if (!found) {
      throwMapped(HARNESS_ERRORS.HARNESS_HOOK_NOT_FOUND.code, 'hook not in main');
    }
    const { group: mainGroup, slot } = found;
    const matcher = mainGroup.matcher;

    const backupFile = await readHarnessRefFile(backupRef);
    if (backupFile.present) {
      assertSameGeneration(backupFile, expected.backup, 'backup', 'backup changed on disk');
    }

    const backupGroups = backupFile.groups[loc.event] ?? [];
    const newBackupIndex = backupGroups.length;
    const newBackupGroup: WrittenGroup = matcher
      ? { matcher, hooks: [slot.entry] }
      : { hooks: [slot.entry] };
    const backupWrite = await writeHookOps(
      targetOf(backupRef, backupFile),
      [{ path: [loc.event, newBackupIndex], value: newBackupGroup }],
    );

    try {
      const mainWrite = await writeHookOps(
        targetOf(mainRef, mainFile),
        removeHookOps(mainFile, loc.event, loc.groupIndex, loc.hookIndex),
      );
      return {
        success: true,
        mtime: mainWrite.mtime,
        version: mainWrite.version,
        backupMtime: backupWrite.mtime,
        backupVersion: backupWrite.version,
      };
    } catch (err) {
      // Rollback: drop the group we just appended to backup.
      await writeHookOps(
        targetOfWritten(backupRef, backupWrite),
        removeGroupOps(loc.event, newBackupIndex, newBackupIndex + 1),
      ).catch((rollbackErr) => {
        log.warn(
          `disable rollback failed for ${loc.event}[${loc.groupIndex}]: ${(rollbackErr as Error).message}`,
        );
      });
      if (isStaleWrite(err)) {
        throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'main changed on disk', {
          ...staleCurrentOf(err),
          staleFile: 'main',
        });
      }
      throw err;
    }
  }
}

// ---- shared helpers --------------------------------------------------------

async function readFileForLocation(loc: HarnessHookSourceLocation): Promise<ParsedFile> {
  if (loc.scope === 'plugin') {
    return readPluginHooksFile(loc.absoluteFile);
  }
  const ref = loc.disabledByBackup
    ? buildBackupRef(loc.scope as EditableHookScope, loc.projectSlug)
    : buildSettingsRef(loc.scope as EditableHookScope, loc.projectSlug);
  return readHarnessRefFile(ref);
}

/**
 * The install path of plugin `pluginKey` that project `projectSlug` loads — the install the
 * hook list read its cards from, so a card opened or copied is the one shown (verify19 신규-B).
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

function configsEqual(a: HarnessHookConfig, b: HarnessHookConfig): boolean {
  return (
    a.type === b.type &&
    (a.command ?? '') === (b.command ?? '') &&
    (a.prompt ?? '') === (b.prompt ?? '') &&
    (a.timeout ?? null) === (b.timeout ?? null)
  );
}

function collectCopyWarnings(
  req: HarnessHookCopyRequest,
  config: HarnessHookConfig,
): Array<'plugin-root-reference'> {
  const warnings: Array<'plugin-root-reference'> = [];
  if (req.sourceScope === 'plugin' && containsPluginRootToken(config)) {
    warnings.push('plugin-root-reference');
  }
  return warnings;
}

function validateConfigShape(config: HarnessHookConfig): void {
  if (config.type !== 'command' && config.type !== 'prompt') {
    throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, `unknown hook type: ${String(config.type)}`);
  }
  if (config.type === 'command') {
    if (!config.command || typeof config.command !== 'string') {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'command is required for type=command');
    }
    if (config.prompt) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'prompt forbidden for type=command');
    }
  } else {
    if (!config.prompt || typeof config.prompt !== 'string') {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'prompt is required for type=prompt');
    }
    if (config.command) {
      throwMapped(HARNESS_ERRORS.HARNESS_PARSE_ERROR.code, 'command forbidden for type=prompt');
    }
  }
}

export async function resolveSourceLocation(input: {
  scope: HarnessHookSourceScope;
  event: HarnessHookEvent;
  groupIndex: number;
  hookIndex: number;
  projectSlug?: string;
  pluginKey?: string;
  disabledByBackup?: boolean;
}): Promise<HarnessHookSourceLocation> {
  const { scope, event, groupIndex, hookIndex } = input;
  if (!HARNESS_HOOK_EVENTS.includes(event)) {
    throwMapped(HARNESS_ERRORS.HARNESS_HOOK_INVALID_EVENT.code, `unknown event: ${event}`);
  }
  if (scope === 'project') {
    if (!input.projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for scope=project');
    }
    const projectRoot = await resolveProjectRoot(input.projectSlug);
    const filePath = input.disabledByBackup
      ? path.join(projectRoot, '.claude', 'hooks.disabled.json')
      : path.join(projectRoot, '.claude', 'settings.json');
    return {
      scope: 'project',
      absoluteFile: filePath,
      projectSlug: input.projectSlug,
      event,
      groupIndex,
      hookIndex,
      disabledByBackup: input.disabledByBackup === true,
    };
  }
  if (scope === 'local') {
    if (!input.projectSlug) {
      throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'projectSlug required for scope=local');
    }
    const projectRoot = await resolveProjectRoot(input.projectSlug);
    return {
      scope: 'local',
      absoluteFile: input.disabledByBackup
        ? localBackupAbsolutePath(input.projectSlug)
        : path.join(projectRoot, '.claude', 'settings.local.json'),
      projectSlug: input.projectSlug,
      event,
      groupIndex,
      hookIndex,
      disabledByBackup: input.disabledByBackup === true,
    };
  }
  if (scope === 'user') {
    const filePath = input.disabledByBackup
      ? path.join(getUserHarnessRoot(), 'hooks.disabled.json')
      : path.join(getUserHarnessRoot(), 'settings.json');
    return {
      scope: 'user',
      absoluteFile: filePath,
      event,
      groupIndex,
      hookIndex,
      disabledByBackup: input.disabledByBackup === true,
    };
  }
  if (!input.pluginKey) {
    throwMapped(HARNESS_ERRORS.HARNESS_ROOT_MISSING.code, 'pluginKey required for scope=plugin');
  }
  const installPath = await readPluginInstallPath(input.pluginKey, input.projectSlug);
  if (!installPath) {
    throwMapped(
      HARNESS_ERRORS.HARNESS_PLUGIN_NOT_FOUND.code,
      `plugin not installed: ${input.pluginKey}`,
    );
  }
  const hooksFile = path.join(installPath, 'hooks', 'hooks.json');
  const installRoot = path.resolve(installPath);
  const abs = path.resolve(hooksFile);
  if (abs !== installRoot && !abs.startsWith(installRoot + path.sep)) {
    throwMapped(HARNESS_ERRORS.HARNESS_PATH_DENIED.code, 'plugin file escapes installPath');
  }
  return {
    scope: 'plugin',
    absoluteFile: hooksFile,
    pluginKey: input.pluginKey,
    ...(input.projectSlug ? { projectSlug: input.projectSlug } : {}),
    event,
    groupIndex,
    hookIndex,
    disabledByBackup: false,
  };
}

export const harnessHookService = new HarnessHookService();
export const SPIKE_RESULTS = {
  promptTypeSupport: PROMPT_TYPE_SUPPORT,
};
