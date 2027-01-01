/**
 * Project Service
 * Scans ~/.claude/projects/ directory for project list
 * [Source: Story 3.1 - Task 2]
 * [Extended: Story 3.6 - Task 2: Project creation service]
 */

import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { existsSync, type Dirent, type Stats } from 'fs';
import { fileURLToPath } from 'url';
import type {
  PromptHistoryData,
  PromptChainItem,
  ImageAttachment,
  ProjectInfo,
  ProjectSettings,
  UpdateProjectSettingsRequest,
  ProjectSettingsApiResponse,
  CreateProjectRequest,
  CreateProjectResponse,
  ValidatePathResponse,
  PermissionMode,
  EngineMode,
  EngineProvider,
  CodexApprovalPolicy,
  CodexSandboxPolicy,
  ThinkingEffort,
  UserPreferences,
  Methodology,
  MethodologyBundle,
  MethodologyTransitionEntry,
  MethodologyTransitionPreview,
  TransitionMethodologyResponse,
  ProtectedProjectSettingsKey,
  ProjectSettingsExternalChanges,
  SessionPermissionExternalChangeResponse,
} from '@hammoc/shared';
import {
  PROTECTED_PROJECT_SETTINGS_KEYS,
  DEFAULT_ENGINE_PROVIDER,
  resolveEngineMode,
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOX_POLICIES,
  DEFAULT_CODEX_APPROVAL_POLICY,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_CODEX_SANDBOX_POLICY,
  CODEX_MAX_AGENT_THREADS_RANGE,
  resolveCodexPolicyDefault,
  appendMarkdownSections,
  createFenceState,
  advanceFenceState,
  resolveHammocToolSelection,
  normalizeHammocToolSelection,
  matchHammocToolPreset,
  validateBoardCardOrder,
} from '@hammoc/shared';
import { clampCodexPolicy, clampPermissionMode, PERMISSION_MODE_VALUES } from '../utils/mcpToolPolicy.js';
import { preferencesService } from './preferencesService.js';
import {
  detectMethodology,
  detectMethodologies,
  scanMethodologyMarkers,
  methodologyMarkersStamp,
  resolveMethodology,
  getMethodologyBundleDir,
  getMethodologyOwnedPaths,
  isMethodologyOwnedPath,
  METHODOLOGY_DETECTION_REGISTRY,
} from './methodologyRegistry.js';
import { localBackupDir, resolveMethodologyArchivePath, resolveMethodologyArchiveRoot } from '../utils/harnessPaths.js';
import { claudeConfigDir } from '../utils/claudeConfigDir.js';
import { markSlugRecordOwner, removeSlugRecords, settleSlugRecord, slugRecordHold, slugRecordHolder, slugRecordJudgmentStamp } from '../utils/slugRecordAside.js';
import { withFileLock } from '../utils/fileWriteQueue.js';
import { inReadScope, markNotReusable, watchReusable, withReadScope } from '../utils/readScope.js';
import { readSessionsIndexJson, readSessionsIndexWithStamp } from '../utils/sessionsIndexCache.js';
import { stampSettled } from '../utils/fileStamp.js';
import { markRequestStage, timeRequestStage } from '../utils/requestTiming.js';
import { claudeEnginePath, encodeClaudeProjectSlug, legacyClaudeProjectSlugs, longSpelledPath, projectSlugKey } from '../utils/claudeProjectSlug.js';
import { hammocToolCatalog } from '../utils/hammocToolBundles.js';
import { isRepresentativeResidenceSlug } from '../utils/representativeResidence.js';
import { createLogger } from '../utils/logger.js';
import { ensureProjectHammocDir } from '../utils/projectHammocDir.js';
import { mkdirStepwise } from '../utils/mkdirStepwise.js';
import { invalidPathError, pathRejectionFields } from '../utils/pathRejection.js';
import { compareBundleVersionsDesc } from '../utils/bundledMethodology.js';
import { resolveEngineDefaultModel } from '../utils/engineDefaultModel.js';
import { comparablePath, realPathEscapes, samePath } from '../utils/pathContainment.js';
import { hammocSelfProtectedRoots, isUserHomeFolder, protectedRootWithin } from '../utils/hammocSelfRoots.js';
import { relocationGate } from './projectRelocationGate.js';
import { dropLegacySlugAlias, setLegacySlugAliases, setLegacySlugScan } from '../utils/legacySlugAliases.js';
import { SessionService } from './sessionService.js';
import {
  guardedBaselineService,
  judgeSessionPermissions,
  externalChangeStaleError,
  judgeSettings,
  overwrittenInFile,
  pickProtectedSettings,
  pickSessionPermissions,
  sameValue,
  type SessionPermissionsRecord,
  type SettingsRecord,
} from './guardedBaselineService.js';

const log = createLogger('projectService');

/** Story 63.2: the unread-details sidecar next to unread-sessions.json (backed up with it). */
export const UNREAD_DETAILS_FILE = 'unread-details.json';

/** Which dashboard action each button-started conversation was started for (backed up). */
export const SESSION_ORIGINS_FILE = 'session-origins.json';
/** The newest records kept — older ones say nothing the dashboard still shows. */
export const SESSION_ORIGINS_MAX = 200;
/** How long a replaced conversation id still forwards a late origin record (SR-B v2 #10). */
const SESSION_ID_REPLACEMENT_TTL_MS = 60 * 60_000;

/** A failed chain item as kept in ~/.hammoc/chain-failures/: its public fields plus the
 * attachments it was to send, so sending it again sends it whole (RU-03.3 v2 #28), and the
 * screen language an engine-fallback item was to tell its engine (RU-10.2.2 v2 verify18
 * 신규-A). A record written before either has no such field and sends without it. */
export interface ChainFailureRecord extends PromptChainItem {
  images?: ImageAttachment[];
  humanLanguage?: string;
}

/** A conversation's saved draft before and after a writer-lock resend took its text out ('' = none). */
export interface ResentDraftChange {
  before: string;
  after: string;
}

export interface SessionOriginRecord {
  /** The dashboard action id (`methodologyDashboardActions`). */
  origin: string;
  /** The target's round when it started (repeating steps only); absent on older records. */
  round?: string;
  /** ISO 8601. */
  startedAt: string;
}

/**
 * Story 63.2: how a conversation's last unseen turn ended — written where the
 * turn end puts its unread mark. `source` is who held the conversation at
 * that moment: nobody / a one-step conversation run ⇒ 'conversation', a
 * machine query ⇒ 'machine', any other run ⇒ 'run'.
 */
export interface UnreadDetail {
  /** Epoch ms. */
  endedAt: number;
  outcome: 'success' | 'error' | 'timeout' | 'aborted' | 'unknown';
  errorSummary?: string;
  source: 'conversation' | 'run' | 'machine';
}

/**
 * Story 63.2: told the project after every write to its unread marks or their
 * details — at the write itself, so no clearing path (session delete cleanup
 * included) can skip it. Unregistered by default; fired after the write and
 * isolated (setCheckpointStateNotifier precedent).
 */
let unreadChangeListener: ((projectSlug: string) => void) | undefined;

export function setUnreadChangeListener(listener: ((projectSlug: string) => void) | undefined): void {
  unreadChangeListener = listener;
}

/** A transition refused while an unfinished move holds the project's records (`RELOCATION_UNFINISHED`). */
function relocationUnfinishedError(originalPath: string): NodeJS.ErrnoException {
  const err = new Error(`an unfinished project move holds the methodology archive of ${originalPath} — finish its undo from the banner on the project list first`) as NodeJS.ErrnoException;
  err.code = 'RELOCATION_UNFINISHED';
  return err;
}

/** The longest file-delete reason a person is shown — the full error goes to the server log. */
const FILE_DELETE_REASON_MAX = 120;

/** `text` cut to `max` characters by dropping its middle — a path keeps its root and its file name. */
function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
}

/**
 * Why a project folder was left (RU-09.1.1 v2 #87): the error code and the failed item's path
 * inside the folder — not the file-system error's text, which repeats the full path of the item
 * and on a deep tree runs to thousands of characters. Without a code and a path, its text, clipped.
 */
function fileDeleteReason(err: unknown, folder: string): string {
  const e = err as NodeJS.ErrnoException | undefined;
  if (typeof e?.code === 'string' && typeof e.path === 'string') {
    const rel = path.relative(folder, e.path);
    const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    const where = rel === '' ? '' : outside ? e.path : rel;
    return where ? `${e.code}: ${clipMiddle(where, FILE_DELETE_REASON_MAX - e.code.length - 2)}` : e.code;
  }
  return clipMiddle(err instanceof Error ? err.message : String(err), FILE_DELETE_REASON_MAX);
}

function notifyUnreadChange(projectSlug: string): void {
  try {
    unreadChangeListener?.(projectSlug);
  } catch {
    // Observation-side fault — the write already completed.
  }
}

/**
 * Replace a `.hammoc` state file whole (temp file + rename): a reader never sees it half
 * written, and an interrupted write leaves the previous content — the strict readers below
 * would otherwise fail on a torn file until a person repairs it (RU-09.1.1 v2 #4·#10). The
 * temp name is unique per write, so two writers never share one (#12).
 */
async function writeFileAtomic(target: string, content: string): Promise<void> {
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, content, 'utf-8');
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => { /* never written */ });
    throw err;
  }
}

/** Error code: the settings file exists but cannot be read or parsed — a save would erase it. */
export const PROJECT_SETTINGS_UNREADABLE = 'PROJECT_SETTINGS_UNREADABLE';

/** Error code: a full delete refused — the project folder holds Hammoc's own (`protectedPath` on the error). */
export const PROJECT_SELF_PROTECTED = 'PROJECT_SELF_PROTECTED';

/**
 * How many transcripts to open when recovering a project's path from its
 * session files. Enough to see past a run of empty or aborted transcripts,
 * small enough that a long-lived project directory stays cheap to scan.
 */
const CWD_PROBE_LIMIT = 20;

/**
 * How many file-system looks a project-list read runs at once (Story 66.3): a list checks
 * thousands of stamps, and one by one they took three times as long (12k transcripts measured
 * on NTFS: 540–690 ms one by one, 160–200 ms 32 at a time).
 */
const STAT_CONCURRENCY = 32;

/** `fn` over `items`, at most `limit` running at once; the results in the items' order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ── project-list entries reused while the disk is as they were made of (Story 66.3) ──

/** A stamp of something that is not there. */
const ABSENT = 'absent';

/** `ino:size:mtimeMs` — what a later look compares. */
function stampText(st: { ino: number; size: number; mtimeMs: number }): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}`;
}

/**
 * The stamp of a stat taken after `lookedAt` (`Date.now()` before it). Null when it cannot stand
 * for its file: the stat does not report the numbers (never a real file system's), or the file
 * changed too recently to trust ({@link stampSettled}) — nothing made of it is reused.
 */
function stampOfStat(st: { ino?: unknown; size?: unknown; mtimeMs?: unknown } | null | undefined, lookedAt: number): string | null {
  if (!st || typeof st.ino !== 'number' || typeof st.size !== 'number' || typeof st.mtimeMs !== 'number') return null;
  return stampSettled(st.mtimeMs, lookedAt) ? stampText({ ino: st.ino, size: st.size, mtimeMs: st.mtimeMs }) : null;
}

/** `fs.stat(p)` with its stamp (null: not to be trusted), or null when the stat fails. */
async function statWithStamp(p: string): Promise<{ st: Stats; stamp: string | null } | null> {
  try {
    const lookedAt = Date.now();
    const st = await fs.stat(p);
    return { st, stamp: stampOfStat(st, lookedAt) };
  } catch {
    return null;
  }
}

/** The stamp of `p` now: {@link ABSENT} when nothing is there, null when it cannot be told. */
async function lookAt(p: string): Promise<string | null> {
  try {
    const lookedAt = Date.now();
    return stampOfStat(await fs.stat(p), lookedAt);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? ABSENT : null;
  }
}

/**
 * What the making of one slug folder's entry looked at, each before it was read — the stamp
 * table of Story 66.3 (SM decision 1). A later read that finds every stamp unchanged gets what
 * a fresh making would give, without making it.
 */
interface ProjectStamps {
  /** The slug folder — a transcript added or removed, the index replaced by a rename. */
  folder: string;
  /** `sessions-index.json` ({@link ABSENT} when there is none). */
  index: string;
  /** Each transcript the making looked at: an append moves neither the folder nor the index. */
  transcripts: Array<readonly [name: string, stamp: string]>;
  /** The project's own side, once its path was found. */
  project?: ProjectSideStamps;
}

/** Stamped just before the making reads the project's settings — what only that part depends on. */
interface ProjectSideStamps {
  /**
   * The move journals and the slug records' generation ({@link slugRecordJudgmentStamp}) — what
   * the guarded settings judgment and the record holds go by. A folder found to be no project
   * never got this far and does not depend on them.
   */
  judgment: string;
  /** The project folder (the entry's original path). */
  path: string;
  /** The project folder: whether it is there (the list leaves out a gone one), its top-level entries. */
  root: string;
  /** The methodology markers' states, when the folder is there — a marker may be a link. */
  markers?: string;
  /** `<project>/.hammoc/settings.json`, when the folder is there. */
  settings?: string;
  /** The guarded baseline folder (`guardedBaselineService.dirFor`) and its stamp: every record write there renames inside it. */
  guardedDir: string;
  guarded: string;
}

/**
 * One making's looks: the stamps it collects (`blind` once one could not be taken), and the
 * slug folder's names and transcript stats, each taken once and shared by every use in it.
 */
interface BuildRecord {
  index?: string;
  transcripts: Map<string, string>;
  project?: ProjectSideStamps;
  blind: boolean;
  /** The slug folder's names (null: they could not be read). */
  names?: Promise<string[] | null>;
  /** Each transcript's modification time (null: its stat failed). */
  mtimes: Map<string, Promise<number | null>>;
}

function newBuildRecord(): BuildRecord {
  return { transcripts: new Map(), blind: false, mtimes: new Map() };
}

/** A slug folder's entry as it was made (frozen), and what the making looked at. `info` null = not a project. */
interface RememberedProject {
  info: Readonly<ProjectInfo> | null;
  stamps: ProjectStamps;
}

function noteStamp(record: BuildRecord, stamp: string | null): string {
  if (stamp === null) record.blind = true;
  return stamp ?? '';
}

/** The guarded baseline folder of a project path, or null when none can be named for it. */
function guardedDirOf(projectPath: string): string | null {
  try {
    return guardedBaselineService.dirFor(projectPath);
  } catch {
    return null;
  }
}

/** A copy of a remembered entry for one read — never the remembered object itself. */
function handOut(info: Readonly<ProjectInfo>, projectSlug: string): ProjectInfo {
  const out: ProjectInfo = { ...info, projectSlug };
  if (info.detectedMethodologies) out.detectedMethodologies = [...info.detectedMethodologies];
  if (info.unreadableMethodologyMarkers) out.unreadableMethodologyMarkers = [...info.unreadableMethodologyMarkers];
  // Worked out at every read: the residence setting moves it without touching the folder.
  if (isRepresentativeResidenceSlug(projectSlug)) out.isRepresentativeResidence = true;
  return out;
}

/** The entry as kept: without what every read works out again, frozen. */
function keepable(info: ProjectInfo): Readonly<ProjectInfo> {
  const { isRepresentativeResidence: _residence, ...kept } = info;
  if (kept.detectedMethodologies) Object.freeze(kept.detectedMethodologies);
  if (kept.unreadableMethodologyMarkers) Object.freeze(kept.unreadableMethodologyMarkers);
  return Object.freeze(kept);
}

/**
 * How many rotated `<archive>.bak-<stamp>` snapshots of one methodology archive
 * survive a rotation (owner decision, RU-04.1 #34). The stamp is the rotation's
 * `toISOString()` with `:` and `.` made filename-safe.
 */
const ROTATED_ARCHIVE_RETENTION = 3;
const ROTATED_ARCHIVE_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

// Resolve the server package root for locating bundled resources
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
// Root that holds the per-methodology bundle folders (Story 43.4). NOTE:
// `resources/` also contains non-methodology dirs (`internals`, `manual`), so
// installable methodologies are enumerated by walking the registry — never by
// readdir-ing this root (that would mis-classify those siblings as methodologies).
const METHODOLOGY_RESOURCES_ROOT = path.join(SERVER_PACKAGE_ROOT, 'resources');

/**
 * Pure resolver for the effective conversation engine mode (Epic 33 SSoT).
 *
 * A project override wins over the global preference, which wins over the default.
 *
 * Extracted from the inline expression so both the settings API response
 * (`_buildEffectiveResponse`) and the engine-side resolver (`getEffectiveEngineMode`)
 * consume one expression and can never drift — the precedence logic has a single home.
 *
 * ISSUE-132: the precedence itself now lives in shared `resolveEngineMode`, which
 * also reads a resolved `'cli'` back as `'sdk'` while the CLI transmission mode is
 * blocked. Stored `engineMode`/`engineModeOverride` values are left untouched on
 * disk (revivable); only the READ is coerced, and the client derives its own
 * "is this CLI?" answer from the same function so the two sides cannot disagree.
 */
function computeEffectiveEngineMode(
  override: EngineMode | undefined,
  globalEngineMode: EngineMode | undefined,
): EngineMode {
  return resolveEngineMode(override, globalEngineMode);
}

/**
 * Pure resolver for the effective default engine PROVIDER for new sessions
 * (Story 44.2 SSoT).
 *
 * A project override wins over the global preference, which wins over the
 * default ('claude', back-compat).
 *
 * Same "single home" discipline as `computeEffectiveEngineMode`: the settings
 * API response (`_buildEffectiveResponse`) and every creation-path consumer
 * (`getEffectiveProvider` — unbound chat sends incl. MCP spawns, harness
 * onboarding, prompt-schedule new sessions) share this one expression so the
 * precedence can never drift. The dashboard loop cards read the same value via
 * the settings API and bake it into the generated source (BS-38).
 */
function computeEffectiveProvider(
  override: EngineProvider | undefined,
  globalProvider: EngineProvider | undefined,
): EngineProvider {
  return override ?? globalProvider ?? DEFAULT_ENGINE_PROVIDER;
}

/** BS-46: Claude effort for new Claude sessions — project override, else the global default, else absent (engine default). */
function effectiveClaudeEffort(
  projectSettings: ProjectSettings,
  globalPrefs: UserPreferences,
): ThinkingEffort | undefined {
  return projectSettings.effortOverride ?? globalPrefs.defaultEffort;
}

/** BS-46: Claude model/effort a server-started Claude turn uses — what a new conversation in the project would send. */
export interface EffectiveClaudeDefaults {
  /** Absent = the engine's own default model (no non-empty project override nor global default) */
  model?: string;
  effort?: ThinkingEffort;
}

/** Resolved codex runtime defaults (Story 44.3 + BS-31) — model/effort/serviceTier stay ABSENT when unset ("Codex config default" is never reified as ''). */
export interface EffectiveCodexDefaults {
  model?: string;
  effort?: string;
  serviceTier?: string;
  approvalPolicy: CodexApprovalPolicy;
  sandboxPolicy: CodexSandboxPolicy;
}

/** What a project delete removed (Story 61.4 — the MCP delete tool reports it). */
export interface DeleteProjectOutcome {
  /** The conversation-record folder under ~/.claude/projects that was removed. */
  sessionDataDir: string;
  /** Whether the project folder itself was asked to go. */
  deleteFilesRequested: boolean;
  /** The project folder, when it was resolved. */
  projectPath?: string;
  /** The project folder was removed. */
  projectFilesDeleted: boolean;
  /** Why a requested folder delete did not happen (unresolved path, rm failure). */
  projectFilesError?: string;
  /** No methodology archive remains (removed, or there was none) — only tried after the folder itself went. */
  methodologyArchiveRemoved: boolean;
}

/**
 * Open-vocabulary chain link (codex model / effort / service tier): first NON-EMPTY string wins.
 * '' is defensively treated as absent — the API boundary already rejects '' on
 * these axes, but hand-edited settings.json / preferences.json must degrade to
 * "fall through", never to "send '' upstream".
 */
function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

/**
 * Closed-vocabulary chain link (codex approval / sandbox policy): first value
 * that is a MEMBER of the const-array vocabulary wins. Membership defense per
 * link — a hand-edited JSON value outside the vocabulary makes THAT link absent
 * (falls through to the next link / pinned floor) instead of hard-erroring the
 * app server (the 44.2 "graceful degradation at both ends" principle, made
 * explicit for closed-vocabulary axes).
 */
function firstValidMember<T extends string>(
  vocabulary: readonly T[],
  fallback: T,
  ...values: Array<T | undefined>
): T {
  for (const v of values) {
    if (v !== undefined && vocabulary.includes(v)) return v;
  }
  return fallback;
}

/**
 * Pure resolver for the effective Codex runtime defaults for new codex
 * sessions (Story 44.3 SSoT) — five axes in one bundle: model · reasoning
 * effort · service tier (BS-31) · approval policy · sandbox policy.
 *
 * Same "single home" discipline as `computeEffectiveEngineMode` /
 * `computeEffectiveProvider`: the settings API response
 * (`_buildEffectiveResponse`) and every engine-side consumer
 * (`getEffectiveCodexDefaults` — client session seed via API, queue codex
 * segments, MCP spawn) share this one expression so the precedence can never
 * drift. Per-axis chain: project override > global preference > floor, where
 * the floor is the pinned shared constant for the policy axes and ABSENCE
 * (= Codex config default) for model/effort/service tier.
 *
 * The two policy axes additionally accept a `'latest'` global preference
 * (Claude `resolvePermissionMode` mirror) meaning "whatever the user last
 * picked in chat"; `resolveCodexPolicyDefault` unwraps it so the rest of the
 * chain keeps dealing in runtime policies only.
 */
function computeEffectiveCodexDefaults(
  projectSettings: ProjectSettings,
  globalPrefs: UserPreferences,
): EffectiveCodexDefaults {
  const result: EffectiveCodexDefaults = {
    approvalPolicy: firstValidMember(
      CODEX_APPROVAL_POLICIES,
      DEFAULT_CODEX_APPROVAL_POLICY,
      projectSettings.codexApprovalPolicyOverride,
      // 'latest' is unwrapped to the remembered pick BEFORE the membership
      // filter — the sentinel is not a runtime policy, so letting it reach
      // firstValidMember would silently read as "absent" and drop to the floor.
      resolveCodexPolicyDefault(globalPrefs.codexDefaultApprovalPolicy, globalPrefs.lastCodexApprovalPolicy),
    ),
    sandboxPolicy: firstValidMember(
      CODEX_SANDBOX_POLICIES,
      DEFAULT_CODEX_SANDBOX_POLICY,
      projectSettings.codexSandboxPolicyOverride,
      resolveCodexPolicyDefault(globalPrefs.codexDefaultSandboxPolicy, globalPrefs.lastCodexSandboxPolicy),
    ),
  };
  const model = firstNonEmpty(projectSettings.codexModelOverride, globalPrefs.codexDefaultModel);
  if (model !== undefined) result.model = model;
  const effort = firstNonEmpty(projectSettings.codexEffortOverride, globalPrefs.codexDefaultEffort);
  if (effort !== undefined) result.effort = effort;
  const serviceTier = firstNonEmpty(projectSettings.codexServiceTierOverride, globalPrefs.codexDefaultServiceTier);
  if (serviceTier !== undefined) result.serviceTier = serviceTier;
  return result;
}

/**
 * The global link of the permission-mode chain: the `'latest'` sentinel expanded to the
 * remembered `lastPermissionMode`, absence → DEFAULT_PERMISSION_MODE. `resolvePermissionMode`
 * below and the MCP global-settings tool (Story 61.9) read the global default through it.
 */
export function resolveGlobalPermissionMode(globalPrefs: UserPreferences): PermissionMode {
  if (globalPrefs.permissionMode === 'latest') return globalPrefs.lastPermissionMode ?? DEFAULT_PERMISSION_MODE;
  return globalPrefs.permissionMode ?? DEFAULT_PERMISSION_MODE;
}

/** The global Codex approval × sandbox defaults as a new Codex session gets them with no project override. */
export function resolveGlobalCodexPolicy(globalPrefs: UserPreferences): Pick<EffectiveCodexDefaults, 'approvalPolicy' | 'sandboxPolicy'> {
  const { approvalPolicy, sandboxPolicy } = computeEffectiveCodexDefaults({}, globalPrefs);
  return { approvalPolicy, sandboxPolicy };
}

/** A judged read of a project's settings file (Story 62.2). */
export interface GuardedSettingsView {
  settings: ProjectSettings;
  externalChanges?: ProjectSettingsExternalChanges;
  /** RU-09.1.1 v2 #7: the guarded record cannot be read or is broken — the protected fields are narrowed. */
  guardedRecordUnreadable?: true;
  /** RU-09.1.1 v2 #71: with `guardedRecordUnreadable` — not used because an unfinished move holds it. */
  guardedRecordHeldByMove?: true;
}

/** A judged read of a project's per-conversation permission memory (Story 62.2). */
interface GuardedSessionPermissionsView {
  permissions: Record<string, string>;
  /** `null` = no usable record (none made yet, or unreadable — then `recordUnreadable`). */
  record: SessionPermissionsRecord | null;
  /** RU-09.1.1 v2 #7: the record cannot be read or is broken — the modes are narrowed. */
  recordUnreadable?: true;
  /** RU-09.1.1 v2 #71: with `recordUnreadable` — not used because an unfinished move holds it. */
  recordHeldByMove?: true;
}

/** The narrower of two permission modes; two that neither contains (dontAsk against an auto-approving mode) meet at Ask. */
export function narrowerPermissionMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  if (clampPermissionMode(a, b).ok) return b;
  if (clampPermissionMode(b, a).ok) return a;
  return 'default';
}

function isPermissionModeValue(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODE_VALUES as readonly string[]).includes(value);
}

/**
 * RU-09.1.1 v2 #7 (owner decision 2026-10-27): the protected fields to use while the guarded
 * record cannot be read or is broken — the accepted values are unknown, so each field takes the
 * narrower of the file's value and the global one (Epic 62 hard constraint 1 wins over "nothing
 * accepted = the global default" here). A field the file does not set, or sets to a value of no
 * known kind, follows the global setting as it would anyway. Engine fallback has no global
 * setting (off), so it is off; the Hammoc tools keep only the bundles both sides turn on.
 */
export function narrowProtectedSettings(
  fileProtected: Partial<Record<ProtectedProjectSettingsKey, unknown>>,
  globalPrefs: UserPreferences,
): Partial<Record<ProtectedProjectSettingsKey, unknown>> {
  const out: Partial<Record<ProtectedProjectSettingsKey, unknown>> = {};
  const mode = fileProtected.permissionModeOverride;
  if (isPermissionModeValue(mode)) out.permissionModeOverride = narrowerPermissionMode(mode, resolveGlobalPermissionMode(globalPrefs));
  const global = resolveGlobalCodexPolicy(globalPrefs);
  const approval = fileProtected.codexApprovalPolicyOverride as CodexApprovalPolicy;
  if (CODEX_APPROVAL_POLICIES.includes(approval)) {
    out.codexApprovalPolicyOverride = clampCodexPolicy({ ...global, approvalPolicy: approval }, global).approvalPolicy;
  }
  const sandbox = fileProtected.codexSandboxPolicyOverride as CodexSandboxPolicy;
  if (CODEX_SANDBOX_POLICIES.includes(sandbox)) {
    out.codexSandboxPolicyOverride = clampCodexPolicy({ ...global, sandboxPolicy: sandbox }, global).sandboxPolicy;
  }
  if (normalizeHammocToolSelection(fileProtected.hammocToolsOverride)) {
    const file = resolveHammocToolSelection(fileProtected.hammocToolsOverride, undefined);
    const fallback = resolveHammocToolSelection(undefined, globalPrefs.hammocToolsDefault);
    const bundles = file.bundles.filter((id) => fallback.bundles.includes(id));
    const allowIrreversible = file.allowIrreversible && fallback.allowIrreversible;
    const preset = matchHammocToolPreset(bundles, allowIrreversible);
    out.hammocToolsOverride = preset === 'custom' ? { preset, bundles, allowIrreversible } : { preset };
  }
  return out;
}

/**
 * What a permission judgment of a project's settings compares against (RU-05.3 v2 #1·#4·#5):
 * the project's own values (absent = it follows the global setting) and the effective ones.
 * The names are ProjectSettingsApiResponse's, which carries all six.
 */
export interface ProjectPermissionValues {
  permissionModeOverride?: ProjectSettings['permissionModeOverride'];
  codexApprovalPolicyOverride?: ProjectSettings['codexApprovalPolicyOverride'];
  codexSandboxPolicyOverride?: ProjectSettings['codexSandboxPolicyOverride'];
  effectivePermissionMode: PermissionMode;
  effectiveCodexApprovalPolicy: EffectiveCodexDefaults['approvalPolicy'];
  effectiveCodexSandboxPolicy: EffectiveCodexDefaults['sandboxPolicy'];
}

/** Project override > the global default (`resolvePermissionMode`'s chain). */
function effectiveProjectPermissionMode(projectSettings: ProjectSettings, globalPrefs: UserPreferences): PermissionMode {
  return projectSettings.permissionModeOverride || resolveGlobalPermissionMode(globalPrefs);
}

export function projectPermissionValuesOf(projectSettings: ProjectSettings, globalPrefs: UserPreferences): ProjectPermissionValues {
  const { approvalPolicy, sandboxPolicy } = computeEffectiveCodexDefaults(projectSettings, globalPrefs);
  return {
    ...(projectSettings.permissionModeOverride ? { permissionModeOverride: projectSettings.permissionModeOverride } : {}),
    ...(projectSettings.codexApprovalPolicyOverride !== undefined ? { codexApprovalPolicyOverride: projectSettings.codexApprovalPolicyOverride } : {}),
    ...(projectSettings.codexSandboxPolicyOverride !== undefined ? { codexSandboxPolicyOverride: projectSettings.codexSandboxPolicyOverride } : {}),
    effectivePermissionMode: effectiveProjectPermissionMode(projectSettings, globalPrefs),
    effectiveCodexApprovalPolicy: approvalPolicy,
    effectiveCodexSandboxPolicy: sandboxPolicy,
  };
}

export function sameProjectPermissionValues(a: ProjectPermissionValues, b: ProjectPermissionValues): boolean {
  const key = (v: ProjectPermissionValues) =>
    JSON.stringify([
      v.permissionModeOverride || null,
      v.codexApprovalPolicyOverride ?? null,
      v.codexSandboxPolicyOverride ?? null,
      v.effectivePermissionMode,
      v.effectiveCodexApprovalPolicy,
      v.effectiveCodexSandboxPolicy,
    ]);
  return key(a) === key(b);
}

/** A save bound to permission values that moved since they were judged (RU-05.3 v2 #5). */
export const PERMISSION_CHANGED_MEANWHILE = 'PERMISSION_CHANGED_MEANWHILE';

/**
 * Codex concurrent sub-agent limit: project override > global preference >
 * ABSENT (= Codex config / built-in default). Unlike the five new-session
 * defaults above, this is a runtime limit the engine applies to every turn.
 * Each link must be an integer inside CODEX_MAX_AGENT_THREADS_RANGE — a
 * hand-edited out-of-range value falls through instead of reaching codex.
 */
function computeEffectiveCodexMaxAgentThreads(
  projectSettings: ProjectSettings,
  globalPrefs: UserPreferences,
): number | undefined {
  for (const v of [projectSettings.codexMaxAgentThreadsOverride, globalPrefs.codexMaxAgentThreads]) {
    if (
      Number.isInteger(v) &&
      (v as number) >= CODEX_MAX_AGENT_THREADS_RANGE.min &&
      (v as number) <= CODEX_MAX_AGENT_THREADS_RANGE.max
    ) {
      return v;
    }
  }
  return undefined;
}

/**
 * Validate path for security (path traversal prevention)
 * Cross-platform compatible (Windows, macOS, Linux)
 * [Source: Story 3.6 - Task 2]
 */
function isValidPathFormat(inputPath: string): boolean {
  // Normalize path first for cross-platform compatibility
  const normalizedPath = path.normalize(inputPath);

  // Reject relative paths (works for both Windows and Unix)
  if (!path.isAbsolute(normalizedPath)) {
    return false;
  }

  // Reject path traversal sequences (check both normalized and original)
  // Windows: ..\, Unix: ../
  if (inputPath.includes('..') || normalizedPath.includes('..')) {
    return false;
  }

  // Reject null bytes (security)
  if (inputPath.includes('\0')) {
    return false;
  }

  // Additional Windows-specific checks
  // Reject reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
  if (process.platform === 'win32') {
    const basename = path.basename(normalizedPath).toUpperCase();
    const reservedNames = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
    if (reservedNames.test(basename)) {
      return false;
    }
  }

  return true;
}

/**
 * Structure of sessions-index.json file managed by Claude Code
 * Note: This structure is based on analysis of Claude Code's internal format
 * and may change with Claude Code updates
 *
 * Claude Code uses two possible formats:
 * 1. Legacy format: { originalPath: "...", entries: [...] }
 * 2. Current format (v1): { version: 1, entries: [{ projectPath: "...", ... }] }
 */
interface SessionsIndexEntry {
  sessionId: string;
  firstPrompt?: string;
  summary?: string;
  messageCount?: number;
  created?: string;
  modified?: string;
  // Current Claude Code format fields
  projectPath?: string;
  fullPath?: string;
  fileMtime?: number;
  gitBranch?: string;
  isSidechain?: boolean;
}

interface SessionsIndexFile {
  // Legacy format
  originalPath?: string;
  // Current format (v1)
  version?: number;
  // Both formats have entries
  entries?: SessionsIndexEntry[];
}

/** The index Hammoc makes for a project folder the CLI has not written one for. */
function newSessionsIndex(originalPath: string): SessionsIndexFile & Record<string, unknown> {
  return {
    originalPath,
    entries: [],
    _generatedBy: 'hammoc',
    _warning: 'This project was created without Claude CLI and may not be fully compatible',
  };
}

/** The old names of the listed projects (RU-09.1.1 v2 #90), by slug key. */
interface LegacyNameTable {
  /** An old name → the current slug of the one listed project it names. */
  aliases: Map<string, string>;
  /** A listed project's current slug → its old names (`all`), and those a 1.9.0 screen may still hold (`kept`). */
  byProject: Map<string, { all: string[]; kept: string[] }>;
}

/**
 * The names the listed projects' records went by before Hammoc named folders like the engine
 * (#90): each path's computed old names ({@link legacyClaudeProjectSlugs} — 1.9.0's, a long path's
 * full one, a link spelling's), and, as evidence a screen may still hold one, the name of a hidden
 * twin folder of the same path and the old name of a finished engine-name rename that ended at the
 * project's (a link spelling the path computed now no longer gives — #41). An old name stands for a
 * project only when ① it is no listed project's current name, ② exactly one listed project has it,
 * and ③ no folder under it names another path (the 1.9.0 name of `/-x/y` is the current name of
 * `/x/y`: a gone `/x/y`'s folder keeps the name from `/-x/y`).
 */
async function legacyNameTable(
  listed: ProjectInfo[],
  hiddenTwins: ProjectInfo[],
  folders: Array<{ projectSlug: string; originalPath: string }>,
  pathKey: (p: string) => string,
): Promise<LegacyNameTable> {
  const renames = await relocationGate.engineRenames().catch(() => []);
  const current = new Set(listed.map((p) => projectSlugKey(p.projectSlug)));
  const folderPaths = new Map(folders.map((f) => [projectSlugKey(f.projectSlug), pathKey(f.originalPath)]));
  const claims = new Map<string, { name: string; owners: Set<ProjectInfo>; kept: boolean }>();
  for (const p of listed) {
    const own = pathKey(p.originalPath);
    const slugKey = projectSlugKey(p.projectSlug);
    const kept = [
      ...hiddenTwins.filter((t) => pathKey(t.originalPath) === own).map((t) => t.projectSlug),
      ...renames.filter((r) => projectSlugKey(r.to) === slugKey).map((r) => r.from),
    ];
    const keptKeys = new Set(kept.map(projectSlugKey));
    for (const name of [...kept, ...legacyClaudeProjectSlugs(p.originalPath)]) {
      const key = projectSlugKey(name);
      if (current.has(key)) continue;
      const namesPath = folderPaths.get(key);
      if (namesPath !== undefined && namesPath !== own) continue;
      const claim = claims.get(key) ?? { name, owners: new Set<ProjectInfo>(), kept: false };
      claim.owners.add(p);
      claim.kept ||= keptKeys.has(key);
      claims.set(key, claim);
    }
  }
  const table: LegacyNameTable = { aliases: new Map(), byProject: new Map() };
  for (const [key, { name, owners, kept }] of claims) {
    if (owners.size !== 1) continue;
    const [owner] = owners;
    const ownerKey = projectSlugKey(owner.projectSlug);
    table.aliases.set(key, owner.projectSlug);
    const names = table.byProject.get(ownerKey) ?? { all: [], kept: [] };
    names.all.push(name);
    if (kept) names.kept.push(name);
    table.byProject.set(ownerKey, names);
  }
  return table;
}

/**
 * ProjectService - Scans and lists Claude Code projects
 */
class ProjectService {
  /** The old names of the listed projects as the last scan found them; null before the first (#90). */
  private legacyNames: LegacyNameTable | null = null;

  /**
   * Each slug folder's entry as last made, with what the making looked at (Story 66.3), by the
   * slug as asked. Memory only — a restart makes every entry afresh.
   */
  private readonly remembered = new Map<string, RememberedProject>();

  /** The list read running now: the next one waits for it to end, then looks at the disk itself (Story 66.3). */
  private listing: Promise<unknown> = Promise.resolve();

  /**
   * Get the Claude projects directory path
   * @returns Path to `<config dir>/projects/` — the engine's config folder (CLAUDE_CONFIG_DIR,
   *   else ~/.claude), where it writes conversation records (RU-09.1.2 v2 #55)
   */
  getClaudeProjectsDir(): string {
    return path.join(claudeConfigDir(), 'projects');
  }

  /**
   * Scan the projects directory and return project list
   * @param activeProjectSlugs Projects with a running stream. Their last activity is
   *   "now" — on-disk timestamps only advance at turn end, so without this override a
   *   mid-turn fetch would rank a streaming project by its previous turn.
   * @returns Array of ProjectInfo sorted by lastModified (descending)
   *
   * Story 66.3 — reused entries. Each slug folder's entry is kept with the stamps of what its
   * making looked at (`ProjectStamps`: the slug folder, the index, every transcript it stat'd,
   * the project folder, its methodology markers and settings file, the guarded baseline folder,
   * the move journals and the slug records' generation), each taken BEFORE it was read. A read
   * takes the stamps again and reuses the entry only when every one is unchanged — the disk is
   * then what the making read, so the reuse gives what a fresh making would ("reused = made
   * afresh"; a write landing during a making leaves an older stamp, and the next read makes it
   * again). Judged by the disk alone, not by events, so a write by the CLI or another tool is
   * seen like Hammoc's own. Made afresh, as before: a changed stamp, a making that met an
   * error or something unreadable, a folder or path being relocated. Worked out at every read:
   * whether the path is there, the Hami residence mark, a streaming project's "now", the twin
   * hiding, the engine-name adoption request and the old-name table. A reused project skips its
   * guarded settings judgment — every input of it is in the stamps, and with the same inputs it
   * writes nothing (the settle is remembered, the judgment gives the same value, an adopted
   * baseline is there); a changed input changes a stamp, so the first read after it judges and
   * writes as before.
   *
   * One list read at a time: a read waits for the one running to end — failed or not — then
   * checks the stamps itself; it never takes the earlier read's list, so a write made while
   * that one ran is seen. A screen opening (the list and the card states at once) so makes each
   * project once, and nothing when nothing changed. A list read asked for inside a read (one
   * scan nested in another) joins it instead of waiting for itself.
   */
  async scanProjects(activeProjectSlugs?: ReadonlySet<string>): Promise<ProjectInfo[]> {
    if (inReadScope()) return this.readProjectList(activeProjectSlugs);
    const waitStarted = performance.now();
    const turn = this.listing.then(async () => {
      markRequestStage('scan.wait', performance.now() - waitStarted);
      // One look at the move journals, each path's spelling and each record hold for the whole
      // read: each project's record checks would otherwise re-read every journal (~1,200 checks per list).
      return withReadScope(() => this.readProjectList(activeProjectSlugs));
    });
    this.listing = turn.catch(() => undefined);
    return turn;
  }

  private async readProjectList(activeProjectSlugs?: ReadonlySet<string>): Promise<ProjectInfo[]> {
    const projectsDir = this.getClaudeProjectsDir();

    // Check if directory exists (AC 6: return empty array if not)
    try {
      await fs.access(projectsDir);
    } catch {
      return [];
    }

    // Read all entries in the projects directory
    let entries: string[];
    try {
      entries = await timeRequestStage('scan.list', () => fs.readdir(projectsDir));
    } catch (error) {
      // Permission denied or other error
      if ((error as NodeJS.ErrnoException).code === 'EACCES') {
        const err = new Error('디렉토리 접근 권한이 없습니다.');
        (err as NodeJS.ErrnoException).code = 'PERMISSION_DENIED';
        throw err;
      }
      throw error;
    }

    // Filter to only directories and process each
    const projects: ProjectInfo[] = [];
    /** Every folder's records and the path they name, listed or not — rule ③ of {@link legacyNameTable}. */
    const folders: Array<{ projectSlug: string; originalPath: string }> = [];

    // Every entry's stat (is it a folder — the slug folder's stamp, too), then the stamps of every
    // remembered entry whose folder and judgment are unchanged, all looked at at once.
    const checkStarted = performance.now();
    const folderLooks = await mapLimited(entries, STAT_CONCURRENCY, (entry) => statWithStamp(path.join(projectsDir, entry)));
    const isFolder = (i: number) => folderLooks[i]?.st?.isDirectory() === true;
    const candidates: Array<{ entry: string; remembered: RememberedProject }> = [];
    for (const [i, entry] of entries.entries()) {
      const remembered = this.remembered.get(entry);
      const folder = isFolder(i) ? folderLooks[i]!.stamp : null;
      if (remembered && folder !== null && (await this.mayReuse(entry, remembered, folder))) candidates.push({ entry, remembered });
    }
    const unchanged = await this.stillAsMade(candidates.map((c) => ({ dir: path.join(projectsDir, c.entry), stamps: c.remembered.stamps })));
    const kept = new Map(candidates.filter((_, i) => unchanged[i]).map((c) => [c.entry, c.remembered]));
    markRequestStage('scan.check', performance.now() - checkStarted, candidates.length);

    let built = 0;
    const buildStarted = performance.now();
    for (const [i, entry] of entries.entries()) {
      if (!isFolder(i)) continue;

      let remembered = kept.get(entry);
      // A making earlier in this read that changed a slug record (a settle) changed what every
      // project was checked against: the rest are made afresh, in the list's order, as before.
      const side = remembered?.stamps.project;
      if (side && side.judgment !== (await slugRecordJudgmentStamp())) remembered = undefined;
      if (!remembered) {
        built++;
        remembered = await this.makeEntry(path.join(projectsDir, entry), entry, folderLooks[i]!.stamp);
      }
      if (!remembered.info) continue;
      const projectInfo = handOut(remembered.info, entry);
      folders.push({ projectSlug: projectInfo.projectSlug, originalPath: projectInfo.originalPath });
      // Filter out projects whose originalPath no longer exists. A project folder this read found
      // there (its stamp) is; any other is asked as before.
      const root = remembered.stamps.project?.root;
      const pathExists = (root && root !== ABSENT) || (await this.checkPathExists(projectInfo.originalPath));
      if (pathExists) {
        projects.push(projectInfo);
      }
    }
    markRequestStage('scan.build', performance.now() - buildStarted, built);
    // A folder gone from the list takes its entry along (another spelling of a listed name keeps its own).
    const listedKeys = new Set(entries.filter((_, i) => isFolder(i)).map(projectSlugKey));
    for (const slug of this.remembered.keys()) {
      if (!listedKeys.has(projectSlugKey(slug))) this.remembered.delete(slug);
    }
    const namesStarted = performance.now();

    // Hide stale twins: a pre-1.9.1 encoder bug stripped the leading hyphen from
    // POSIX slugs, splitting one project across two directories (Hammoc-created
    // `home-me-app` next to the CLI's `-home-me-app`). When a directory matching
    // the current (correct) encoding exists for the same original path, drop the
    // mismatched twin so the list doesn't show two cards for one project.
    // Non-destructive — files on disk are left untouched.
    const pathKey = (p: string) =>
      process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
    const isCanonical = (p: ProjectInfo) =>
      projectSlugKey(p.projectSlug) === projectSlugKey(encodeClaudeProjectSlug(p.originalPath));
    // Judged once per project: the encoder reads the file system (links are followed).
    const canonical = new Set(projects.filter(isCanonical));
    const canonicalPaths = new Set([...canonical].map((p) => pathKey(p.originalPath)));
    const deduped = projects.filter(
      (p) => canonical.has(p) || !canonicalPaths.has(pathKey(p.originalPath)),
    );
    // A folder still under a name Hammoc wrote before it named folders like the engine (#38 · #41):
    // its records are brought to the engine's name in the background.
    const legacyNamed = (p: ProjectInfo) =>
      !canonical.has(p) && legacyClaudeProjectSlugs(p.originalPath).some((n) => projectSlugKey(n) === projectSlugKey(p.projectSlug));
    if (projects.some(legacyNamed)) relocationGate.requestEngineSlugAdoption();
    // The names a screen or bookmark from before may still address a project by (#90).
    this.legacyNames = await legacyNameTable(deduped, projects.filter((p) => !deduped.includes(p)), folders, pathKey);
    setLegacySlugAliases(this.legacyNames.aliases);
    markRequestStage('scan.names', performance.now() - namesStarted);

    // Streaming projects' last activity is "now" — override before sorting so the
    // displayed timestamp and the sort position stay consistent. Membership is
    // key-folded: a live stream's slug can differ from the registered slug in
    // drive-letter casing on Windows.
    if (activeProjectSlugs && activeProjectSlugs.size > 0) {
      const nowIso = new Date().toISOString();
      const activeKeys = new Set([...activeProjectSlugs].map(projectSlugKey));
      for (const project of deduped) {
        if (activeKeys.has(projectSlugKey(project.projectSlug))) {
          project.lastModified = nowIso;
        }
      }
    }

    // Sort by lastModified descending (AC 5)
    deduped.sort((a, b) => {
      const dateA = new Date(a.lastModified).getTime();
      const dateB = new Date(b.lastModified).getTime();
      return dateB - dateA;
    });

    return deduped;
  }

  /**
   * Whether a remembered entry may be checked at all: its slug folder and — for a project — the
   * slug-record judgment unchanged, and neither its slug nor its path being relocated (each step
   * of a move changes what a making sees — made afresh then, as before, and not remembered).
   */
  private async mayReuse(slug: string, remembered: RememberedProject, folder: string): Promise<boolean> {
    const side = remembered.stamps.project;
    return (
      remembered.stamps.folder === folder &&
      !relocationGate.blocksProject(slug, remembered.info?.originalPath) &&
      (!side || side.judgment === (await slugRecordJudgmentStamp()))
    );
  }

  /**
   * Per remembered entry, whether every other stamp it was made with is still what the disk
   * shows — all of them looked at together, {@link STAT_CONCURRENCY} at a time. Under a project
   * folder that was not there, nothing was stamped and nothing is looked at.
   */
  private async stillAsMade(items: ReadonlyArray<{ dir: string; stamps: ProjectStamps }>): Promise<boolean[]> {
    const same = items.map(() => true);
    const looks: Array<{ item: number; was: string; now: () => Promise<string | null> }> = [];
    items.forEach(({ dir, stamps }, item) => {
      looks.push({ item, was: stamps.index, now: () => lookAt(path.join(dir, 'sessions-index.json')) });
      for (const [name, was] of stamps.transcripts) looks.push({ item, was, now: () => lookAt(path.join(dir, name)) });
      const side = stamps.project;
      if (!side) return;
      // The baseline folder a making would use now — the path's spelling on disk names it (the
      // twin hiding works the same spelling out in this read anyway).
      if (guardedDirOf(side.path) !== side.guardedDir) {
        same[item] = false;
        return;
      }
      looks.push({ item, was: side.root, now: () => lookAt(side.path) });
      looks.push({ item, was: side.guarded, now: () => lookAt(side.guardedDir) });
      if (side.markers !== undefined) looks.push({ item, was: side.markers, now: () => methodologyMarkersStamp(side.path) });
      if (side.settings !== undefined) looks.push({ item, was: side.settings, now: () => lookAt(path.join(side.path, '.hammoc', 'settings.json')) });
    });
    const now = await mapLimited(looks, STAT_CONCURRENCY, (look) => (same[look.item] ? look.now() : Promise.resolve(null)));
    looks.forEach((look, i) => {
      if (now[i] !== look.was) same[look.item] = false;
    });
    return same;
  }

  /**
   * One slug folder's entry, made afresh — the index branch, else the transcript branch, as
   * before — with the stamps of what the making looked at, each taken before what it covers was
   * read. Remembered for the next read only when every stamp could be taken, nothing on the way
   * met an error or something unreadable (`markNotReusable`), and neither the slug nor the path
   * is being relocated; otherwise what was remembered goes.
   */
  private async makeEntry(projectDir: string, projectSlug: string, folder: string | null): Promise<RememberedProject> {
    const record = newBuildRecord();
    const { value: info, reusable } = await watchReusable(async () =>
      (await this.parseSessionsIndex(projectDir, projectSlug, record)) ??
      (await this.buildProjectFromDirectory(projectDir, projectSlug, record)),
    );
    const made: RememberedProject = {
      info: info ? keepable(info) : null,
      stamps: {
        folder: folder ?? '',
        index: record.index ?? '',
        transcripts: [...record.transcripts],
        ...(record.project && { project: record.project }),
      },
    };
    const kept =
      reusable &&
      folder !== null &&
      !record.blind &&
      record.index !== undefined &&
      !relocationGate.blocksProject(projectSlug, info?.originalPath);
    if (kept) this.remembered.set(projectSlug, made);
    else this.remembered.delete(projectSlug);
    return made;
  }

  /**
   * The project side's stamps (SM decision 1), taken before the making reads its settings, the
   * guarded baseline and the markers: the move journals and the slug records' generation, the
   * project folder, the guarded baseline folder and — the folder being there — the markers'
   * states and the settings file.
   */
  private async lookAtProjectSide(originalPath: string, record: BuildRecord): Promise<void> {
    const guardedDir = guardedDirOf(originalPath);
    if (guardedDir === null) {
      // A path no baseline folder can be named for: nothing to stamp it by — made every read.
      record.blind = true;
      return;
    }
    const judgment = noteStamp(record, await slugRecordJudgmentStamp());
    const [root, guarded] = await Promise.all([lookAt(originalPath), lookAt(guardedDir)]);
    const side: ProjectSideStamps = { judgment, path: originalPath, root: noteStamp(record, root), guardedDir, guarded: noteStamp(record, guarded) };
    if (root !== null && root !== ABSENT) {
      const [markers, settings] = await Promise.all([
        methodologyMarkersStamp(originalPath),
        lookAt(path.join(originalPath, '.hammoc', 'settings.json')),
      ]);
      side.markers = noteStamp(record, markers);
      side.settings = noteStamp(record, settings);
    }
    record.project = side;
  }

  /** The slug folder's names, read once per making; null when they cannot be read (the making is then not kept). */
  private async folderNames(projectDir: string, record: BuildRecord): Promise<string[] | null> {
    record.names ??= (async () => {
      try {
        return (await fs.readdir(projectDir)) as string[];
      } catch {
        return null;
      }
    })();
    const names = await record.names;
    if (names === null) markNotReusable();
    return names;
  }

  /**
   * Each named transcript's modification time, its stat taken once per making and shared by
   * every use — the recency order of the path probe, the unindexed count and times, the
   * transcript branch's count and times (Story 66.3: the list took two stats of each) — and
   * kept as its stamp. Null where the stat failed (the making is then not kept).
   */
  private transcriptMtimes(projectDir: string, names: readonly string[], record: BuildRecord): Promise<Array<number | null>> {
    return mapLimited(names, STAT_CONCURRENCY, (name) => {
      let mtime = record.mtimes.get(name);
      if (!mtime) {
        mtime = (async () => {
          try {
            const lookedAt = Date.now();
            const st = await fs.stat(path.join(projectDir, name));
            const ms = st.mtime.getTime();
            record.transcripts.set(name, noteStamp(record, stampOfStat(st, lookedAt)));
            return ms;
          } catch {
            markNotReusable();
            return null;
          }
        })();
        record.mtimes.set(name, mtime);
      }
      return mtime;
    });
  }

  /**
   * The project list as the screens get it (GET /api/projects — #90): each project carries the old
   * names a screen may still address it by (`legacySlugs`, a new screen moves such an address to
   * the current one), and each old name a 1.9.0 screen may still hold — the hidden twin's, a
   * finished engine-name rename's — comes again as a hidden copy of its project under that name:
   * a 1.9.0 screen, which finds a project by the address's slug alone, finds it, and keeps the copy
   * out of its list as it does any hidden project. Only here: every other reader of the scan sees
   * each project once, by its current name.
   */
  withLegacyNames(projects: ProjectInfo[]): ProjectInfo[] {
    const table = this.legacyNames;
    if (!table) return projects;
    const copies: ProjectInfo[] = [];
    const listed = projects.map((p) => {
      const names = table.byProject.get(projectSlugKey(p.projectSlug));
      if (!names) return p;
      for (const name of names.kept) copies.push({ ...p, projectSlug: name, hidden: true });
      return { ...p, legacySlugs: names.all };
    });
    return [...listed, ...copies];
  }

  /**
   * Parse sessions-index.json file from a project directory
   * @param projectPath Full path to the project directory in ~/.claude/projects/
   * @param projectSlug The folder name (hash/slug)
   * @param record The making's looks (Story 66.3) — the stamps the list keeps the result by
   * @returns ProjectInfo or null if parsing fails
   */
  async parseSessionsIndex(
    projectPath: string,
    projectSlug: string,
    record: BuildRecord = newBuildRecord(),
  ): Promise<ProjectInfo | null> {
    const indexPath = path.join(projectPath, 'sessions-index.json');

    try {
      // The parsed index is reused while the file is unchanged (frozen — read only here).
      const read = await readSessionsIndexWithStamp(indexPath);
      // The cache's stamp is a trusted one (taken and judged before the read), or null.
      record.index = noteStamp(record, read.stamp && stampText(read.stamp));
      const index = read.value as SessionsIndexFile;

      const entries = index.entries || [];

      const originalPath = await this.resolveOriginalPathFromIndex(projectPath, indexPath, index, record);

      if (!originalPath) {
        // Don't throw error, just skip - this might be a corrupted or empty project
        return null;
      }

      // Count sessions from index entries + unindexed .jsonl files
      const indexedSessionIds = new Set(entries.map((e) => e.sessionId));
      let sessionCount = entries.length;

      // Collect modification timestamps from index entries
      const modifiedTimestamps = entries
        .filter((e) => e.modified)
        .map((e) => new Date(e.modified!).getTime());

      // Scan for .jsonl files not in index (Hammoc sessions, SDK not yet synced)
      // and collect their mtimes for lastModified calculation. A stat that fails ends the
      // count there, the failed file counted — as the one-by-one loop this was did.
      const files = await this.folderNames(projectPath, record);
      if (files) {
        const unindexed = files.filter((f) => f.endsWith('.jsonl') && !indexedSessionIds.has(f.replace('.jsonl', '')));
        for (const mtime of await this.transcriptMtimes(projectPath, unindexed, record)) {
          sessionCount++;
          if (mtime === null) break;
          modifiedTimestamps.push(mtime);
        }
      }

      // Calculate lastModified
      let lastModified: string;
      if (modifiedTimestamps.length > 0) {
        lastModified = new Date(Math.max(...modifiedTimestamps)).toISOString();
      } else {
        // Fallback to index file mtime
        const stat = await fs.stat(indexPath);
        lastModified = stat.mtime.toISOString();
      }

      // The project side is stamped before its settings, baseline and markers are read.
      await this.lookAtProjectSide(originalPath, record);
      // Read project settings first so a methodologyOverride can inform resolution
      const settings = await this.readProjectSettings(originalPath);

      // Resolve methodology (override → disk detection → 'none'); isBmadProject is
      // a materialized derivation (Epic 43) — the wire contract stays stable.
      const methodology = await resolveMethodology(originalPath, settings);
      const isBmadProject = methodology === 'bmad';

      // Coexisting markers are surfaced, not silently narrowed to the winner
      // (Story 48.3). Carried only when abnormal (2+), so absence keeps meaning
      // "nothing unusual". Enumerated separately from resolveMethodology on
      // purpose: folding the two into one pass would duplicate the override
      // precedence rules and break methodology resolution's single source.
      const markers = await scanMethodologyMarkers(originalPath);
      const detectedMethodologies = markers.found;

      return {
        originalPath,
        projectSlug,
        sessionCount,
        lastModified,
        methodology,
        isBmadProject,
        ...(detectedMethodologies.length >= 2 && { detectedMethodologies }),
        ...(methodology === 'none' &&
          markers.unreadable.length > 0 && { unreadableMethodologyMarkers: markers.unreadable }),
        ...(settings.hidden !== undefined && { hidden: settings.hidden }),
        ...(settings.pinned !== undefined && { pinned: settings.pinned }),
        ...(isRepresentativeResidenceSlug(projectSlug) && { isRepresentativeResidence: true as const }),
      };
    } catch (error) {
      // Re-throw specific errors
      if ((error as NodeJS.ErrnoException).code === 'INVALID_SESSION_INDEX') {
        throw error;
      }

      // File doesn't exist or is invalid JSON - skip this project. No index is a stamp of its
      // own (the transcript branch follows); anything else met on the way is not kept.
      if (record.index === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') record.index = ABSENT;
      else markNotReusable();
      return null;
    }
  }

  /**
   * Resolve originalPath from an already-parsed sessions index, falling back to
   * cwd extraction from .jsonl transcripts (with best-effort index backfill).
   * Returns null when no path can be determined.
   */
  private async resolveOriginalPathFromIndex(
    projectPath: string,
    indexPath: string,
    index: SessionsIndexFile,
    record: BuildRecord = newBuildRecord(),
  ): Promise<string | null> {
    const entries = index.entries || [];

    // Determine originalPath from either format:
    // 1. Legacy format: index.originalPath at root level
    // 2. Current format (v1): entries[0].projectPath from first entry
    let originalPath: string | undefined = index.originalPath;

    if (!originalPath && entries.length > 0) {
      // Try to get projectPath from the first entry (current Claude Code format)
      originalPath = entries[0].projectPath;
    }

    // If still no originalPath, try extracting cwd from .jsonl session files
    // (Hammoc-created sessions may lack projectPath in index entries)
    if (!originalPath || typeof originalPath !== 'string') {
      originalPath = await this.extractCwdFromSessionFiles(projectPath, record) ?? undefined;
      if (originalPath && entries.length > 0) await this.backfillIndexProjectPath(projectPath, indexPath, originalPath);
    }

    return originalPath && typeof originalPath === 'string' ? originalPath : null;
  }

  /**
   * Write projectPath into the index entries so future lookups skip the transcript fallback.
   * Best-effort, and a write like any other index write (RU-09.1.1 v2 #22): under the index
   * lock — re-read there, so a record written under the lock meanwhile is kept — and never
   * into a project that is being relocated (BS-35 AC10).
   */
  private async backfillIndexProjectPath(projectDir: string, indexPath: string, originalPath: string): Promise<void> {
    const slug = path.basename(projectDir);
    if (relocationGate.blocksProject(slug, originalPath)) return;
    try {
      await SessionService.runUnderIndexLock(slug, async () => {
        if (relocationGate.blocksProject(slug, originalPath)) return;
        const index = JSON.parse(await fs.readFile(indexPath, 'utf-8')) as SessionsIndexFile;
        const entries = index.entries || [];
        if (index.originalPath || entries.length === 0 || entries[0].projectPath) return;
        for (const e of entries) { if (!e.projectPath) e.projectPath = originalPath; }
        await writeFileAtomic(indexPath, JSON.stringify(index, null, 2));
      });
    } catch {
      // Best-effort backfill — the next lookup retries (a list making that met this is not kept).
      markNotReusable();
    }
  }

  /**
   * Read project settings from <originalPath>/.hammoc/settings.json — the values Hammoc
   * uses. Returns default values if file doesn't exist.
   *
   * Story 62.2: the protected fields (PROTECTED_PROJECT_SETTINGS_KEYS) hold the last
   * ACCEPTED values — a hand edit of one of them waits for a person (see
   * guardedBaselineService) and is not returned here. Every other field is the file's.
   * Every consumer reads through here, so all of them are covered at once.
   */
  async readProjectSettings(originalPath: string): Promise<ProjectSettings> {
    return (await this.readGuardedProjectSettings(originalPath)).settings;
  }

  /**
   * The settings file as written, unjudged; `{}` when there is none (or it is blank). A file
   * that cannot be read or is not a JSON object throws PROJECT_SETTINGS_UNREADABLE — never
   * `{}`, which a save would write back over every field it holds (RU-09.1.1 v2 #10).
   */
  private async readRawProjectSettings(originalPath: string): Promise<ProjectSettings> {
    const settingsPath = path.join(originalPath, '.hammoc', 'settings.json');
    const unreadable = (cause: unknown): NodeJS.ErrnoException => {
      const err: NodeJS.ErrnoException = new Error(`the project settings file cannot be read: ${settingsPath} (${cause instanceof Error ? cause.message : String(cause)})`);
      err.code = PROJECT_SETTINGS_UNREADABLE;
      return err;
    };
    let content: string;
    try {
      content = await fs.readFile(settingsPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw unreadable(err);
    }
    if (!content || content.trim() === '') return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw unreadable(err);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw unreadable('not a JSON object');
    return parsed as ProjectSettings;
  }

  /** readRawProjectSettings for a reader: `null` = the file is there but unreadable (logged). */
  private async readRawProjectSettingsOrNull(originalPath: string): Promise<ProjectSettings | null> {
    try {
      return await this.readRawProjectSettings(originalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== PROJECT_SETTINGS_UNREADABLE) throw err;
      log.warn(String((err as Error).message));
      markNotReusable();
      return null;
    }
  }

  /**
   * An unreadable settings file is not judged — judging it as `{}` would record every
   * protected field as removed. The accepted protected values stand; nothing else is read.
   */
  private async acceptedSettingsOnly(originalPath: string): Promise<GuardedSettingsView> {
    if (!(await guardedBaselineService.ensure(originalPath))) return { settings: {} };
    const stored = await guardedBaselineService.read(originalPath, 'settings');
    // Neither the file nor the record can be read: no project value to narrow — the global ones.
    if (!stored) return this.unguardedSettingsView(originalPath, {});
    return { settings: ProjectService.withAcceptedFields({}, stored.accepted) };
  }

  /**
   * RU-09.1.1 v2 #7: the guarded record cannot be read or is broken — the file's other fields
   * as written, its protected ones narrowed against the global values, and no waiting change
   * listed (an answer to one could not be recorded). The screens say the project runs narrower.
   */
  private async unguardedSettingsView(originalPath: string, raw: ProjectSettings): Promise<GuardedSettingsView> {
    // Narrowed against the global values, which no stamp covers: a list making that came here is not kept.
    markNotReusable();
    const narrowed = narrowProtectedSettings(pickProtectedSettings(raw), await preferencesService.getEffectivePreferences());
    return {
      settings: ProjectService.withAcceptedFields(raw, narrowed),
      guardedRecordUnreadable: true,
      // #71: an unfinished move holding it is undone or settled — not restored from a backup.
      ...((await guardedBaselineService.heldByMove(originalPath)) ? { guardedRecordHeldByMove: true as const } : {}),
    };
  }

  /** The file's fields with the protected ones replaced by the accepted values. */
  private static withAcceptedFields(
    raw: ProjectSettings,
    accepted: Partial<Record<ProtectedProjectSettingsKey, unknown>>,
  ): ProjectSettings {
    const out: Record<string, unknown> = { ...raw };
    for (const key of PROTECTED_PROJECT_SETTINGS_KEYS) {
      if (accepted[key] === undefined) delete out[key];
      else out[key] = accepted[key];
    }
    return out as ProjectSettings;
  }

  private static externalChangesOf(record: SettingsRecord): ProjectSettingsExternalChanges | undefined {
    const entries = Object.entries(record.pending).filter(([, waiting]) => waiting);
    if (entries.length === 0) return undefined;
    // What the screen shows: the value and when it was seen — not the record's own bookkeeping.
    return Object.fromEntries(
      entries.map(([key, waiting]) => [key, { value: waiting!.value, detectedAt: waiting!.detectedAt }]),
    ) as ProjectSettingsExternalChanges;
  }

  /**
   * Story 62.2: judge the file against the guarded baseline. A mismatch is re-judged under
   * the settings write lock before its waiting change is recorded, so a save in flight
   * (file written, record not yet) is never mistaken for a hand edit.
   */
  async readGuardedProjectSettings(originalPath: string): Promise<GuardedSettingsView> {
    // One read (Story 66.3): the record holds and path spellings its steps ask again and again
    // are judged once — inside a project-list read, that read's.
    return withReadScope(() => this.judgeProjectSettings(originalPath));
  }

  private async judgeProjectSettings(originalPath: string): Promise<GuardedSettingsView> {
    const raw = await this.readRawProjectSettingsOrNull(originalPath);
    if (raw === null) return this.acceptedSettingsOnly(originalPath);
    // No baseline could be made (no folder yet): the file as it is — what adoption would accept.
    if (!(await guardedBaselineService.ensure(originalPath))) return { settings: raw };
    const stored = await guardedBaselineService.read(originalPath, 'settings');
    // Unreadable or broken record: narrower values for this read, and nothing written back.
    if (!stored) return this.unguardedSettingsView(originalPath, raw);
    const first = judgeSettings(pickProtectedSettings(raw), stored, new Date().toISOString());
    if (!first.changed) {
      return {
        settings: ProjectService.withAcceptedFields(raw, first.effective),
        externalChanges: ProjectService.externalChangesOf(first.record),
      };
    }
    return this.withKeyedLock(this.projectSettingsWriteLocks, originalPath, async () => {
      const lockedRaw = await this.readRawProjectSettingsOrNull(originalPath);
      if (lockedRaw === null) return this.acceptedSettingsOnly(originalPath);
      const lockedStored = await guardedBaselineService.read(originalPath, 'settings');
      if (!lockedStored) return this.unguardedSettingsView(originalPath, lockedRaw);
      const judged = judgeSettings(pickProtectedSettings(lockedRaw), lockedStored, new Date().toISOString());
      if (judged.changed) {
        try {
          await guardedBaselineService.write(originalPath, 'settings', judged.record);
          log.warn(`[GUARD] settings changed outside Hammoc — the accepted values stay in use: path=${originalPath}, fields=${Object.keys(judged.record.pending).join(',')}`);
        } catch (err) {
          // The accepted values still stand; only the notice is not kept this time.
          log.warn(`[GUARD] could not record the waiting settings change for ${originalPath}: ${String(err)}`);
          markNotReusable();
        }
      }
      return {
        settings: ProjectService.withAcceptedFields(lockedRaw, judged.effective),
        externalChanges: ProjectService.externalChangesOf(judged.record),
      };
    });
  }

  /**
   * Write project settings to <originalPath>/.hammoc/settings.json
   * Creates .hammoc directory if it doesn't exist
   * Supports null values to delete overrides (null = remove field, undefined = no change)
   *
   * Story 62.2 (Epic 62 decision 5 ⑴): a protected field changed in the file outside Hammoc
   * is not carried into the save — the write starts from the ACCEPTED protected values, puts
   * its own change on top and records the result as accepted. The overwritten hand edit
   * stays in the baseline as a waiting change, so the screen can still ask about it. No save
   * accepts a waiting change; only the screen's answer does
   * (resolveProjectSettingsExternalChange). Unprotected fields carry over from the file.
   */
  async writeProjectSettings(
    originalPath: string,
    settings: UpdateProjectSettingsRequest,
    expectPermissionValues?: ProjectPermissionValues,
  ): Promise<void> {
    // Serialized per path: this is a read-merge-overwrite, so two concurrent
    // writers (a settings PATCH racing a transition's override-clear, two
    // devices patching at once) would otherwise merge against stale snapshots —
    // losing the other's field or resurrecting a just-cleared
    // methodologyOverride. Inside the lock the re-read always sees the previous
    // writer's result.
    return this.withKeyedLock(this.projectSettingsWriteLocks, originalPath, async () => {
      if (!expectPermissionValues) return this.writeProjectSettingsLocked(originalPath, settings);
      // RU-05.3 v2 #5: a change judged against permission values is saved only while they still
      // hold — the project's own under this lock, the inherited global ones with no global save
      // landing until this one is written.
      return preferencesService.withStablePreferences((globalPrefs) =>
        this.writeProjectSettingsLocked(originalPath, settings, (current, recordUnreadable) => {
          // RU-09.1.1 v2 #7: while the guarded record cannot be read, the values were judged on
          // the narrowed view (getProjectPermissionValues) — held to the same view here, not the file's.
          const judged = recordUnreadable
            ? ProjectService.withAcceptedFields(current, narrowProtectedSettings(pickProtectedSettings(current), globalPrefs))
            : current;
          if (!sameProjectPermissionValues(projectPermissionValuesOf(judged, globalPrefs), expectPermissionValues)) {
            const err: NodeJS.ErrnoException = new Error('the permission values changed after the change was judged');
            err.code = PERMISSION_CHANGED_MEANWHILE;
            throw err;
          }
        }),
      );
    });
  }

  /**
   * RU-09.1.1 v2 #7: defaults for fields judged never written, saved only when the save's own
   * read under the lock still agrees — the guarded record readable (else the values would reach
   * the file only and wait as a change made outside Hammoc) and every field still absent from
   * the accepted values. Otherwise nothing is written and false comes back. `onlyAbsent` false
   * (a residence's initial settings, verify5) drops the second condition, never the first.
   */
  async fillProjectSettings(originalPath: string, defaults: UpdateProjectSettingsRequest, onlyAbsent = true): Promise<boolean> {
    const notFilled = new Error('the fill no longer holds');
    return this.withKeyedLock(this.projectSettingsWriteLocks, originalPath, async () => {
      try {
        await this.writeProjectSettingsLocked(originalPath, defaults, (current, recordUnreadable) => {
          if (recordUnreadable || (onlyAbsent && Object.keys(defaults).some((key) => current[key as keyof ProjectSettings] !== undefined))) {
            throw notFilled;
          }
        });
        return true;
      } catch (err) {
        if (err === notFilled) return false;
        throw err;
      }
    });
  }

  /**
   * writeProjectSettings's body, under its lock; `check` sees the values the patch merges into
   * (a throw saves nothing) and whether the guarded record could not be read (readers narrow then).
   */
  private async writeProjectSettingsLocked(
    originalPath: string,
    settings: UpdateProjectSettingsRequest,
    check?: (current: ProjectSettings, recordUnreadable: boolean) => void,
  ): Promise<void> {
    {
      const hammocDir = await ensureProjectHammocDir(originalPath);
      const settingsPath = path.join(hammocDir, 'settings.json');

      const existing = await this.readRawProjectSettings(originalPath);
      let record: SettingsRecord | null = null;
      let merged: ProjectSettings = { ...existing };
      const baselined = await guardedBaselineService.ensure(originalPath);
      const stored = baselined ? await guardedBaselineService.read(originalPath, 'settings') : null;
      // No usable baseline: merge onto the file as before; the next readable judgment shows
      // anything that differs from the accepted values as waiting — never as accepted.
      if (stored) {
        const judged = judgeSettings(pickProtectedSettings(existing), stored, new Date().toISOString());
        record = judged.record;
        merged = ProjectService.withAcceptedFields(existing, judged.effective);
      }
      check?.(merged, baselined && !stored);

      // Apply updates: null = delete override, undefined = no change, value = set
      for (const [key, value] of Object.entries(settings)) {
        if (value === null) {
          delete (merged as Record<string, unknown>)[key];
        } else if (key === 'boardCardOrder' && value !== undefined) {
          // Merged per column: the board saves only the column that was dragged,
          // so another device's arrangement of the other columns survives (an
          // empty list clears one column, null the whole map).
          const current = merged.boardCardOrder;
          const base = current && validateBoardCardOrder(current).length === 0 ? current : {};
          merged.boardCardOrder = { ...base, ...(value as Record<string, string[]>) };
        } else if (value !== undefined) {
          (merged as Record<string, unknown>)[key] = value;
        }
      }

      await writeFileAtomic(settingsPath, JSON.stringify(merged, null, 2));
      if (record) {
        const accepted = pickProtectedSettings(merged);
        const pending = { ...record.pending };
        for (const key of Object.keys(pending) as ProtectedProjectSettingsKey[]) {
          const waiting = pending[key];
          if (!waiting) continue;
          // A waiting change equal to what is now accepted has nothing left to ask; any other
          // was just written over with the accepted value (RU-09.1.1 v2 #89).
          if (sameValue(waiting.value, accepted[key] ?? null)) delete pending[key];
          else pending[key] = overwrittenInFile(waiting);
        }
        await guardedBaselineService.write(originalPath, 'settings', { version: 1, accepted, pending });
      }
    }
  }

  /**
   * Story 62.2: a person's answer, on the screen that shows the values, to protected fields
   * changed outside Hammoc. accept = the waiting value becomes the accepted one (written
   * back to the file too, in case a Hammoc save overwrote it there); discard = the file goes
   * back to the accepted value. Only the named fields — the rest keep waiting, and
   * unprotected fields stay as the file has them. `expected` is what the screen showed per
   * field; when a field no longer waits with that value, nothing is answered
   * (EXTERNAL_CHANGE_STALE) and the screen shows the new one.
   */
  async resolveProjectSettingsExternalChange(
    projectSlug: string,
    action: 'accept' | 'discard',
    keys: readonly ProtectedProjectSettingsKey[],
    expected: Partial<Record<ProtectedProjectSettingsKey, unknown>>,
  ): Promise<ProjectSettingsApiResponse> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }
    // Record what the file holds right now, so a value rewritten since the screen showed it
    // is seen below and refused rather than answered unseen.
    await this.readGuardedProjectSettings(originalPath);
    await this.withKeyedLock(this.projectSettingsWriteLocks, originalPath, async () => {
      if (!(await guardedBaselineService.ensure(originalPath))) return;
      const raw = await this.readRawProjectSettings(originalPath);
      const stored = await guardedBaselineService.read(originalPath, 'settings');
      if (!stored) throw new Error('the guarded settings record could not be read');
      // Judged again here: a value written since the judgment above waits as its own change,
      // so the answer below can only be about the value the screen showed (RU-09.1.1 v2 #9).
      const judged = judgeSettings(pickProtectedSettings(raw), stored, new Date().toISOString());
      const record = judged.record;
      if (judged.changed) await guardedBaselineService.write(originalPath, 'settings', record);
      for (const key of keys) {
        const waiting = record.pending[key];
        if (!waiting || !(key in expected) || !sameValue(waiting.value, expected[key])) {
          throw externalChangeStaleError();
        }
      }
      const accepted = { ...record.accepted };
      const pending = { ...record.pending };
      const file: Record<string, unknown> = { ...raw };
      for (const key of keys) {
        const waiting = pending[key];
        if (!waiting) continue;
        if (action === 'accept') {
          if (waiting.value === null) delete accepted[key];
          else accepted[key] = waiting.value;
        }
        if (accepted[key] === undefined) delete file[key];
        else file[key] = accepted[key];
        delete pending[key];
      }
      const hammocDir = await ensureProjectHammocDir(originalPath);
      await writeFileAtomic(path.join(hammocDir, 'settings.json'), JSON.stringify(file, null, 2));
      await guardedBaselineService.write(originalPath, 'settings', { version: 1, accepted, pending });
      log.info(`[GUARD] a person ${action === 'accept' ? 'accepted' : 'discarded'} the settings change: path=${originalPath}, fields=${keys.join(',')}`);
    });
    return this._buildEffectiveResponse(originalPath);
  }

  private projectSettingsWriteLocks = new Map<string, Promise<void>>();

  /**
   * Internal helper: builds ProjectSettingsApiResponse from an already-resolved originalPath.
   * Used by both getProjectSettingsWithEffective() and updateProjectSettings() to avoid
   * redundant parseSessionsIndex() calls.
   */
  private async _buildEffectiveResponse(originalPath: string): Promise<ProjectSettingsApiResponse> {
    const { settings: projectSettings, externalChanges, guardedRecordUnreadable, guardedRecordHeldByMove } = await this.readGuardedProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();

    const _overrides: string[] = [];
    if (projectSettings.modelOverride !== undefined) _overrides.push('modelOverride');
    if (projectSettings.effortOverride !== undefined) _overrides.push('effortOverride');
    if (projectSettings.permissionModeOverride !== undefined) _overrides.push('permissionModeOverride');
    if (projectSettings.engineModeOverride !== undefined) _overrides.push('engineModeOverride');
    if (projectSettings.providerOverride !== undefined) _overrides.push('providerOverride');
    if (projectSettings.codexModelOverride !== undefined) _overrides.push('codexModelOverride');
    if (projectSettings.codexEffortOverride !== undefined) _overrides.push('codexEffortOverride');
    if (projectSettings.codexServiceTierOverride !== undefined) _overrides.push('codexServiceTierOverride');
    if (projectSettings.codexApprovalPolicyOverride !== undefined) _overrides.push('codexApprovalPolicyOverride');
    if (projectSettings.codexSandboxPolicyOverride !== undefined) _overrides.push('codexSandboxPolicyOverride');
    if (projectSettings.codexMaxAgentThreadsOverride !== undefined) _overrides.push('codexMaxAgentThreadsOverride');
    if (projectSettings.methodologyOverride !== undefined) _overrides.push('methodologyOverride');
    if (projectSettings.hammocToolsOverride !== undefined) _overrides.push('hammocToolsOverride');

    const engineDefaultModel = resolveEngineDefaultModel(originalPath);
    const codexDefaults = computeEffectiveCodexDefaults(projectSettings, globalPrefs);
    const codexMaxAgentThreads = computeEffectiveCodexMaxAgentThreads(projectSettings, globalPrefs);

    return {
      ...projectSettings,
      effectiveModel: projectSettings.modelOverride ?? globalPrefs.defaultModel ?? '',
      // RU-03.3 v2 verify14 #33: what the engine runs a turn at when the chain above is empty and
      // no model is sent — rides only when the engine's environment or settings name one (absence =
      // the pinned engine's own default, which the screen floors to).
      ...(engineDefaultModel ? { engineDefaultModel } : {}),
      // BS-46: rides only when the chain resolved a value (absence = engine default).
      ...(effectiveClaudeEffort(projectSettings, globalPrefs) ? { effectiveEffort: effectiveClaudeEffort(projectSettings, globalPrefs) } : {}),
      effectivePermissionMode: this.resolvePermissionMode(projectSettings, globalPrefs),
      effectiveEngineMode: computeEffectiveEngineMode(
        projectSettings.engineModeOverride,
        globalPrefs.engineMode,
      ),
      effectiveProvider: computeEffectiveProvider(
        projectSettings.providerOverride,
        globalPrefs.defaultProvider,
      ),
      // Story 44.3: model/effort (+ BS-31 service tier) ride only when the chain
      // resolved a value — absence propagates as absence (never '').
      ...(codexDefaults.model !== undefined ? { effectiveCodexModel: codexDefaults.model } : {}),
      ...(codexDefaults.effort !== undefined ? { effectiveCodexEffort: codexDefaults.effort } : {}),
      ...(codexDefaults.serviceTier !== undefined ? { effectiveCodexServiceTier: codexDefaults.serviceTier } : {}),
      effectiveCodexApprovalPolicy: codexDefaults.approvalPolicy,
      effectiveCodexSandboxPolicy: codexDefaults.sandboxPolicy,
      ...(codexMaxAgentThreads !== undefined ? { effectiveCodexMaxAgentThreads: codexMaxAgentThreads } : {}),
      effectiveMethodology: await resolveMethodology(originalPath, projectSettings),
      // Story 61.2: the same resolver + catalog the MCP server's bundle boundary uses.
      effectiveHammocTools: resolveHammocToolSelection(projectSettings.hammocToolsOverride, globalPrefs.hammocToolsDefault),
      hammocToolCatalog: hammocToolCatalog(),
      _overrides,
      // Story 62.2: the hand edits waiting for a person — the screen asks about these.
      ...(externalChanges ? { externalChanges } : {}),
      ...(guardedRecordUnreadable ? { guardedRecordUnreadable } : {}),
      ...(guardedRecordHeldByMove ? { guardedRecordHeldByMove } : {}),
    };
  }

  /**
   * Resolve the effective conversation engine mode for a project (Epic 33, Story 33.3).
   *
   * Engine-side counterpart to `_buildEffectiveResponse`'s `effectiveEngineMode`: both
   * run through `computeEffectiveEngineMode`, so the override precedence has one source
   * of truth. The three conversation call sites (main chat, rewind, queue) call this to
   * decide which engine the factory instantiates.
   *
   * `originalPath` is the project's real filesystem path — the same value the factory
   * receives as `workingDirectory`.
   */
  async getEffectiveEngineMode(originalPath: string): Promise<EngineMode> {
    const projectSettings = await this.readProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();
    return computeEffectiveEngineMode(projectSettings.engineModeOverride, globalPrefs.engineMode);
  }

  /**
   * Resolve the effective default engine PROVIDER for new sessions in a project
   * (Story 44.2).
   *
   * Engine-side counterpart to `_buildEffectiveResponse`'s `effectiveProvider`
   * — both run through `computeEffectiveProvider`, so the chain (project
   * override > global `defaultProvider` > 'claude') has one source of truth.
   * Consumed by the creation paths that need a default when the caller did not
   * specify a provider: unbound chat sends (incl. MCP non-fork spawns), harness
   * onboarding and prompt-schedule new sessions. Explicit specification
   * (payload provider, `api.session({ engine })`) always wins upstream of this call.
   */
  async getEffectiveProvider(originalPath: string): Promise<EngineProvider> {
    const projectSettings = await this.readProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();
    return computeEffectiveProvider(projectSettings.providerOverride, globalPrefs.defaultProvider);
  }

  /**
   * Resolve the effective permission mode for NEW sessions in a project.
   *
   * Engine-side counterpart to `_buildEffectiveResponse`'s `effectivePermissionMode`
   * — both run through `resolvePermissionMode`, so the chain (project override >
   * global `permissionMode`, with the 'latest' sentinel expanded via
   * `lastPermissionMode` > 'default') has one source of truth. Consumed by the
   * chat-send path when the caller did NOT specify a mode: the overview / board
   * "run" launchers create a session via `startSessionWithPrompt` without a chat
   * input, so no permission mode rides the payload. Without this the engine
   * constructor hard-defaults to 'default' (Ask), silently overriding a user whose
   * global default is Bypass. An explicit client-sent mode always wins upstream.
   */
  async getEffectivePermissionMode(originalPath: string): Promise<PermissionMode> {
    const projectSettings = await this.readProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();
    const resolved = this.resolvePermissionMode(projectSettings, globalPrefs);
    log.info(
      `[PERM-TRACE] effective-mode: path=${originalPath}, override=${projectSettings.permissionModeOverride ?? 'none'}, global=${globalPrefs.permissionMode ?? 'unset'}, last=${globalPrefs.lastPermissionMode ?? 'unset'}, resolved=${resolved}`,
    );
    return resolved;
  }

  /**
   * Shared resolution for the effective permission mode: project override > global
   * `permissionMode` (the 'latest' sentinel expanded to `lastPermissionMode`) >
   * 'default'. Pure over its inputs — both `getEffectivePermissionMode` and the
   * settings API's `effectivePermissionMode` call it, so the server-created engine
   * and the client's button seed agree.
   */
  private resolvePermissionMode(
    projectSettings: ProjectSettings,
    globalPrefs: UserPreferences,
  ): PermissionMode {
    return effectiveProjectPermissionMode(projectSettings, globalPrefs);
  }

  /**
   * Resolve the effective Codex runtime defaults for a project (Story 44.3).
   *
   * Engine-side counterpart to `_buildEffectiveResponse`'s `effectiveCodex*`
   * fields — both run through `computeEffectiveCodexDefaults`, so the five-axis
   * chain (project override > global codexDefault* > pinned/absent floor) has
   * one source of truth. Consumed by the codex creation/injection paths that
   * need defaults when the caller did not specify values: queue codex segments
   * (buildChatOptions) and MCP non-fork codex spawn. Explicit specification
   * (`@model`, payload fields) always wins upstream of this call.
   *
   * `originalPath` is the project's real filesystem path — same contract as
   * `getEffectiveProvider`.
   */
  async getEffectiveCodexDefaults(originalPath: string): Promise<EffectiveCodexDefaults> {
    const projectSettings = await this.readProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();
    return computeEffectiveCodexDefaults(projectSettings, globalPrefs);
  }

  /**
   * BS-46: the Claude counterpart for server-started turns (engine fallback;
   * Story 63.5 Hami's side-tab conversations) — the model and effort the chat
   * client would send for a new conversation here (`modelOverride || defaultModel`
   * — an empty override, the "engine default" pick, falls to the global default
   * as the client's chain and the Codex chain's firstNonEmpty do;
   * `effortOverride ?? defaultEffort`).
   */
  async getEffectiveClaudeDefaults(originalPath: string): Promise<EffectiveClaudeDefaults> {
    const projectSettings = await this.readProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();
    const model = projectSettings.modelOverride || globalPrefs.defaultModel;
    const effort = effectiveClaudeEffort(projectSettings, globalPrefs);
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  /**
   * Resolve the Codex concurrent sub-agent limit for a working directory —
   * consumed by CodexChatEngine at every app-server spawn. `originalPath` is
   * the project's real filesystem path (same contract as getEffectiveCodexDefaults).
   */
  async getEffectiveCodexMaxAgentThreads(originalPath: string): Promise<number | undefined> {
    const projectSettings = await this.readProjectSettings(originalPath);
    const globalPrefs = await preferencesService.getEffectivePreferences();
    return computeEffectiveCodexMaxAgentThreads(projectSettings, globalPrefs);
  }

  /**
   * Returns project settings merged with global preferences.
   * Calculates effective values and identifies which fields are overridden.
   */
  async getProjectSettingsWithEffective(projectSlug: string): Promise<ProjectSettingsApiResponse> {
    // RU-09.1.1 v2 #11: the list's resolution (index, else the transcripts' cwd).
    return this._buildEffectiveResponse(await this.requireProjectPath(projectSlug));
  }

  /**
   * Update settings for a project identified by its slug
   * @returns Updated ProjectSettingsApiResponse with effective values
   */
  async updateProjectSettings(
    projectSlug: string,
    settings: UpdateProjectSettingsRequest,
    opts: { expectPermissionValues?: ProjectPermissionValues } = {},
  ): Promise<ProjectSettingsApiResponse> {
    // RU-09.1.1 v2 #11: the list's resolution (index, else the transcripts' cwd).
    const originalPath = await this.requireProjectPath(projectSlug);
    await this.writeProjectSettings(originalPath, settings, opts.expectPermissionValues);
    return this._buildEffectiveResponse(originalPath);
  }

  /**
   * The values a permission judgment of this project's settings compares against
   * (ProjectPermissionValues). The global setting is read strictly: a transient read failure
   * throws instead of answering the defaults, which would judge against values that are not
   * stored (RU-05.3 v2 #1).
   */
  async getProjectPermissionValues(projectSlug: string): Promise<ProjectPermissionValues> {
    // RU-09.1.1 v2 #11: the list's resolution (index, else the transcripts' cwd).
    const { settings } = await this.readGuardedProjectSettings(await this.requireProjectPath(projectSlug));
    return projectPermissionValuesOf(settings, await preferencesService.readPreferencesStrict());
  }

  /**
   * Read session names from <originalPath>/.hammoc/session-names.json
   * Returns empty object if file doesn't exist
   */
  async readSessionNames(originalPath: string): Promise<Record<string, string>> {
    const namesPath = path.join(originalPath, '.hammoc', 'session-names.json');
    try {
      const content = await fs.readFile(namesPath, 'utf-8');
      return JSON.parse(content) as Record<string, string>;
    } catch (err) {
      // Only return empty for missing file; rethrow other errors to prevent data loss
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
  }

  /**
   * Write session names to <originalPath>/.hammoc/session-names.json
   */
  private async writeSessionNames(originalPath: string, names: Record<string, string>): Promise<void> {
    const hammocDir = await ensureProjectHammocDir(originalPath);
    await writeFileAtomic(path.join(hammocDir, 'session-names.json'), JSON.stringify(names, null, 2));
  }

  /**
   * Per-project-folder FIFO locks of the read-modify-write session meta files (RU-09.1.1 v2
   * #12): two devices, or the screen and the MCP tidy tools, naming or pinning different
   * conversations at once would otherwise both write from one snapshot. Keyed by the folder
   * as the file system compares it.
   */
  private sessionNameLocks = new Map<string, Promise<void>>();
  private pinnedSessionLocks = new Map<string, Promise<void>>();
  private sessionOriginLocks = new Map<string, Promise<void>>();

  /**
   * Read pinned session IDs from <originalPath>/.hammoc/pinned-sessions.json
   * Returns empty array if file doesn't exist (session-names.json pattern)
   */
  async readPinnedSessions(originalPath: string): Promise<string[]> {
    const pinnedPath = path.join(originalPath, '.hammoc', 'pinned-sessions.json');
    try {
      const content = await fs.readFile(pinnedPath, 'utf-8');
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch (err) {
      // Only return empty for missing file; rethrow other errors to prevent data loss
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /**
   * Write pinned session IDs to <originalPath>/.hammoc/pinned-sessions.json
   */
  private async writePinnedSessions(originalPath: string, sessionIds: string[]): Promise<void> {
    const hammocDir = await ensureProjectHammocDir(originalPath);
    await writeFileAtomic(path.join(hammocDir, 'pinned-sessions.json'), JSON.stringify(sessionIds, null, 2));
  }

  /**
   * Pin or unpin a session for a project identified by slug
   */
  async updateSessionPin(projectSlug: string, sessionId: string, pinned: boolean): Promise<boolean> {
    const originalPath = await this.requireProjectPath(projectSlug);
    await this.withKeyedLock(this.pinnedSessionLocks, comparablePath(originalPath), async () => {
      const ids = await this.readPinnedSessions(originalPath);
      const next = pinned
        ? (ids.includes(sessionId) ? ids : [...ids, sessionId])
        : ids.filter((id) => id !== sessionId);
      await this.writePinnedSessions(originalPath, next);
    });
    return pinned;
  }

  /**
   * Read pinned session IDs for a project identified by slug
   */
  async readPinnedSessionsBySlug(projectSlug: string): Promise<string[]> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) return [];
    return this.readPinnedSessions(originalPath);
  }

  /**
   * Read unread session IDs from <originalPath>/.hammoc/unread-sessions.json
   * Returns empty array if file doesn't exist (pinned-sessions.json pattern)
   */
  async readUnreadSessions(originalPath: string): Promise<string[]> {
    const unreadPath = path.join(originalPath, '.hammoc', 'unread-sessions.json');
    try {
      const content = await fs.readFile(unreadPath, 'utf-8');
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch (err) {
      // Only return empty for missing file; rethrow other errors to prevent data loss
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /**
   * Write unread session IDs to <originalPath>/.hammoc/unread-sessions.json
   */
  private async writeUnreadSessions(originalPath: string, sessionIds: string[]): Promise<void> {
    const hammocDir = await ensureProjectHammocDir(originalPath);
    await writeFileAtomic(path.join(hammocDir, 'unread-sessions.json'), JSON.stringify(sessionIds, null, 2));
  }

  /**
   * Read unread session IDs for a project identified by slug
   */
  async readUnreadSessionsBySlug(projectSlug: string): Promise<string[]> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) return [];
    return this.readUnreadSessions(originalPath);
  }

  /**
   * Read which dashboard action each button-started conversation was started for
   * (<originalPath>/.hammoc/session-origins.json). Missing / broken ⇒ empty — a
   * lost record only hides the dashboard's "already started" note.
   */
  async readSessionOrigins(originalPath: string): Promise<Record<string, SessionOriginRecord>> {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(originalPath, '.hammoc', SESSION_ORIGINS_FILE), 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, SessionOriginRecord> = {};
      for (const [id, r] of Object.entries(parsed as Record<string, unknown>)) {
        const record = r as Partial<SessionOriginRecord> | null;
        if (record && typeof record.origin === 'string' && typeof record.startedAt === 'string') {
          out[id] = {
            origin: record.origin,
            ...(typeof record.round === 'string' && { round: record.round }),
            startedAt: record.startedAt,
          };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  async readSessionOriginsBySlug(projectSlug: string): Promise<Record<string, SessionOriginRecord>> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) return {};
    return this.readSessionOrigins(originalPath);
  }

  /**
   * Record the dashboard action a button started a conversation for, with the
   * round of its target when the step repeats under one id. Only the newest
   * SESSION_ORIGINS_MAX records are kept (atomic tmp + rename write).
   */
  async recordSessionOrigin(projectSlug: string, sessionId: string, origin: string, round?: string): Promise<void> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }
    await this.withKeyedLock(this.sessionOriginLocks, comparablePath(originalPath), async () => {
      const records = await this.readSessionOrigins(originalPath);
      // A record for an id the engine already replaced goes to the replacing id (SR-B v2 #10).
      records[this.currentSessionId(sessionId)] = { origin, ...(round !== undefined && { round }), startedAt: new Date().toISOString() };
      const kept = Object.entries(records)
        .sort(([, a], [, b]) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, SESSION_ORIGINS_MAX);
      await this.writeSessionOrigins(originalPath, Object.fromEntries(kept));
    });
  }

  /**
   * Stop tracking a conversation for the dashboard (the person's "stop
   * tracking" on its note) — its button starts new work again. Unknown id ⇒ no-op.
   */
  async forgetSessionOrigin(projectSlug: string, sessionId: string): Promise<void> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }
    await this.withKeyedLock(this.sessionOriginLocks, comparablePath(originalPath), async () => {
      const records = await this.readSessionOrigins(originalPath);
      if (!(sessionId in records)) return;
      delete records[sessionId];
      await this.writeSessionOrigins(originalPath, records);
    });
  }

  /**
   * SR-B v2 #10: the engine replaced a conversation's id — a Codex thread id confirming the
   * provisional id the client started it under. Its dashboard record moves with it: the list
   * drops a record whose id no longer names a conversation, so a Codex conversation a button
   * started read as gone and the same button started the work again. The replacement is also
   * kept in memory for a while, so a record request still on its way under the old id lands on
   * the new one. Unknown project ⇒ only the memory half. Never throws.
   */
  async moveSessionOrigin(projectSlug: string | undefined, fromId: string, toId: string): Promise<void> {
    const now = Date.now();
    for (const [id, r] of this.sessionIdReplacements) if (now - r.at >= SESSION_ID_REPLACEMENT_TTL_MS) this.sessionIdReplacements.delete(id);
    this.sessionIdReplacements.set(fromId, { to: toId, at: now });
    if (!projectSlug) return;
    try {
      const originalPath = await this.resolveProjectPath(projectSlug);
      if (!originalPath) return;
      await this.withKeyedLock(this.sessionOriginLocks, comparablePath(originalPath), async () => {
        const records = await this.readSessionOrigins(originalPath);
        const record = records[fromId];
        if (!record) return;
        delete records[fromId];
        records[toId] = record;
        await this.writeSessionOrigins(originalPath, records);
      });
    } catch (err) {
      log.warn(`session origin of ${fromId} could not move to ${toId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Conversation id → the id that replaced it (moveSessionOrigin), memory only. */
  private readonly sessionIdReplacements = new Map<string, { to: string; at: number }>();

  /** The id a conversation goes by now — following replacements (moveSessionOrigin). */
  private currentSessionId(sessionId: string): string {
    let id = sessionId;
    const seen = new Set<string>();
    for (let next = this.sessionIdReplacements.get(id); next && !seen.has(id); next = this.sessionIdReplacements.get(id)) {
      seen.add(id);
      id = next.to;
    }
    return id;
  }

  /** Atomic write (tmp + rename) of the session-origins record. */
  private async writeSessionOrigins(originalPath: string, records: Record<string, SessionOriginRecord>): Promise<void> {
    const hammocDir = await ensureProjectHammocDir(originalPath);
    await writeFileAtomic(path.join(hammocDir, SESSION_ORIGINS_FILE), JSON.stringify(records, null, 2));
  }

  // Per-path mutex for unread-sessions.json read-modify-write — concurrent turn
  // ends (queue runner), a session:join clear and a mark-all-read can race on
  // the same file. The queued promise only ever resolves, so a failing operation
  // cannot poison the chain for the next waiter.
  private unreadSessionLocks = new Map<string, Promise<void>>();

  private async withUnreadLock<T>(originalPath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.unreadSessionLocks.get(originalPath) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => { release = res; });
    this.unreadSessionLocks.set(originalPath, next);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      // Clean up lock entry if no other operation has queued behind this one
      if (this.unreadSessionLocks.get(originalPath) === next) {
        this.unreadSessionLocks.delete(originalPath);
      }
    }
  }

  /**
   * Story 63.2: read the unread-details sidecar (<originalPath>/.hammoc/unread-details.json)
   * — per session, how its last unseen turn ended. Missing / broken ⇒ empty
   * (a lost sidecar only drops news items; the unread marks stay intact).
   */
  async readUnreadDetails(originalPath: string): Promise<Record<string, UnreadDetail>> {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(originalPath, '.hammoc', UNREAD_DETAILS_FILE), 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, UnreadDetail> = {};
      for (const [id, d] of Object.entries(parsed as Record<string, unknown>)) {
        const detail = d as Partial<UnreadDetail> | null;
        if (detail && typeof detail.endedAt === 'number' && typeof detail.outcome === 'string' && typeof detail.source === 'string') {
          out[id] = detail as UnreadDetail;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  /** Story 63.2: atomic sidecar write (tmp + rename). */
  private async writeUnreadDetails(originalPath: string, details: Record<string, UnreadDetail>): Promise<void> {
    const hammocDir = await ensureProjectHammocDir(originalPath);
    await writeFileAtomic(path.join(hammocDir, UNREAD_DETAILS_FILE), JSON.stringify(details, null, 2));
  }

  /**
   * Mark or clear a session's unread state. Returns true when the stored state
   * actually changed (callers only broadcast on a real transition).
   * Unresolvable project ⇒ no-op false — this runs on hot websocket paths where
   * throwing would take down unrelated turn-end handling.
   *
   * Story 63.2: marking with `detail` also writes that turn end into the
   * details sidecar in the same lock — even when the mark was already there
   * (a new turn end overwrites it) — and drops the details of sessions no
   * longer marked. Every change to either file is announced to the unread
   * change listener, whatever path made it.
   *
   * RU-05.2 v2 #3: a clear with `endedNotAfter` (the turn-end time the reader
   * saw) leaves a mark whose recorded turn end is newer in place — checked in
   * the same lock as the write, so a turn that ended after the reader looked
   * stays unread (Epic 63 hard constraint 3).
   */
  async setSessionUnread(
    projectSlug: string,
    sessionId: string,
    unread: boolean,
    detail?: UnreadDetail,
    opts?: { endedNotAfter?: number },
  ): Promise<boolean> {
    // Queued by slug at the CALL, before the path lookup: two lookups need not finish in the
    // order they started, and a later "read" must not land before an earlier "unread"
    // (RU-09.1.1 v2 #25). The path lock inside still joins every slug spelling of one folder.
    const result = await this.withKeyedLock(this.unreadSlugLocks, projectSlugKey(projectSlug), async () => {
      const originalPath = await this.resolveProjectPath(projectSlug);
      if (!originalPath) return null;
      return this.setSessionUnreadLocked(originalPath, sessionId, unread, detail, opts);
    });
    if (!result) return false;
    if (result.touched) notifyUnreadChange(projectSlug);
    return result.changed;
  }

  private unreadSlugLocks = new Map<string, Promise<void>>();

  private async setSessionUnreadLocked(
    originalPath: string,
    sessionId: string,
    unread: boolean,
    detail: UnreadDetail | undefined,
    opts: { endedNotAfter?: number } | undefined,
  ): Promise<{ changed: boolean; touched: boolean }> {
    return this.withUnreadLock(originalPath, async () => {
      const ids = await this.readUnreadSessions(originalPath);
      let changed = ids.includes(sessionId) !== unread;
      if (changed && !unread && opts?.endedNotAfter !== undefined) {
        const endedAt = (await this.readUnreadDetails(originalPath))[sessionId]?.endedAt;
        if (typeof endedAt === 'number' && endedAt > opts.endedNotAfter) changed = false;
      }
      const next = !changed ? ids : unread ? [...ids, sessionId] : ids.filter((id) => id !== sessionId);
      if (changed) await this.writeUnreadSessions(originalPath, next);
      if (unread && detail) {
        const marked = new Set(next);
        const details: Record<string, UnreadDetail> = {};
        for (const [id, d] of Object.entries(await this.readUnreadDetails(originalPath))) {
          if (marked.has(id)) details[id] = d;
        }
        details[sessionId] = detail;
        await this.writeUnreadDetails(originalPath, details);
        return { changed, touched: true };
      }
      return { changed, touched: changed };
    });
  }

  /**
   * Clear every unread mark for a project at once. Returns the session IDs that
   * were actually cleared so callers can broadcast per-session state.
   */
  async clearAllUnreadSessions(projectSlug: string): Promise<string[]> {
    // Same call-order queue as setSessionUnread (RU-09.1.1 v2 #25).
    const cleared = await this.withKeyedLock(this.unreadSlugLocks, projectSlugKey(projectSlug), async () => {
      const originalPath = await this.resolveProjectPath(projectSlug);
      if (!originalPath) return [];
      return this.withUnreadLock(originalPath, async () => {
        const ids = await this.readUnreadSessions(originalPath);
        if (ids.length === 0) return [];
        await this.writeUnreadSessions(originalPath, []);
        return ids;
      });
    });
    if (cleared.length > 0) notifyUnreadChange(projectSlug);
    return cleared;
  }

  /**
   * RU-05.2 v2 #18: the unread marks (and details) of a deleted project's conversations, in a
   * folder the delete left in place (unregister only, or a folder delete that failed) — kept,
   * the same folder registered again would show them as news of conversations that no longer
   * exist (a session delete clears its mark the same way). Called once the record folder is
   * gone, when the slug resolves to nothing, so the folder is given; the slug's queue is joined
   * first, so a write queued before this lands before it and one queued after finds no project.
   */
  async forgetDeletedSessionsUnread(projectSlug: string, originalPath: string, sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    const gone = new Set(sessionIds);
    const touched = await this.withKeyedLock(this.unreadSlugLocks, projectSlugKey(projectSlug), () =>
      this.withUnreadLock(originalPath, async () => {
        const ids = await this.readUnreadSessions(originalPath);
        const details = await this.readUnreadDetails(originalPath);
        const keptIds = ids.filter((id) => !gone.has(id));
        const keptDetails = Object.fromEntries(Object.entries(details).filter(([id]) => !gone.has(id)));
        let wrote = false;
        if (keptIds.length !== ids.length) {
          await this.writeUnreadSessions(originalPath, keptIds);
          wrote = true;
        }
        if (Object.keys(keptDetails).length !== Object.keys(details).length) {
          await this.writeUnreadDetails(originalPath, keptDetails);
          wrote = true;
        }
        return wrote;
      }),
    );
    if (touched) notifyUnreadChange(projectSlug);
  }

  // Per-path mutex for session-permissions.json read-modify-write
  private sessionPermissionLocks = new Map<string, Promise<void>>();

  /**
   * Read per-session permission modes from <originalPath>/.hammoc/session-permissions.json
   * Returns empty object if file doesn't exist
   *
   * Story 62.2: each conversation's entry is its last ACCEPTED mode — an entry changed in the
   * file outside Hammoc waits for a person (guardedBaselineService) and reads as the
   * accepted one (or as nothing remembered). Judged per conversation, so one conversation's
   * hand edit never hides or overwrites another's.
   */
  async readSessionPermissions(originalPath: string): Promise<Record<string, string>> {
    return (await this.readGuardedSessionPermissions(originalPath)).permissions;
  }

  /** The file as written, unjudged. ENOENT = empty; a parse error throws (no data loss). */
  private async readRawSessionPermissions(originalPath: string): Promise<Record<string, string>> {
    const filePath = path.join(originalPath, '.hammoc', 'session-permissions.json');
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(content) as Record<string, string>;
    } catch (err: unknown) {
      // Only treat missing file as empty; re-throw parse/other errors to prevent data loss
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
  }

  /** The file's entries with every judged conversation replaced by its accepted mode. */
  private static withAcceptedSessions(
    raw: Record<string, string>,
    record: SessionPermissionsRecord,
  ): Record<string, string> {
    const out: Record<string, string> = { ...raw };
    for (const id of new Set([...Object.keys(record.pending), ...Object.keys(record.accepted)])) {
      if (record.accepted[id] === undefined) delete out[id];
      else out[id] = record.accepted[id];
    }
    // An entry that is neither accepted nor waiting matches by construction — keep as is.
    return out;
  }

  /**
   * RU-09.1.1 v2 #7: the record of the accepted modes cannot be read or is broken — each
   * conversation remembered in the file gets the narrower of its mode and the project default
   * (what a conversation with nothing remembered gets), and nothing is written back.
   */
  private async unguardedSessionPermissions(
    originalPath: string,
    raw: Record<string, string>,
  ): Promise<GuardedSessionPermissionsView> {
    const permissions: Record<string, string> = {};
    const entries = Object.entries(pickSessionPermissions(raw)).filter(([, mode]) => isPermissionModeValue(mode));
    if (entries.length > 0) {
      const projectMode = await this.getEffectivePermissionMode(originalPath);
      for (const [id, mode] of entries) permissions[id] = narrowerPermissionMode(mode as PermissionMode, projectMode);
    }
    return {
      permissions,
      record: null,
      recordUnreadable: true,
      // #71: an unfinished move holding it is undone or settled — not restored from a backup.
      ...((await guardedBaselineService.heldByMove(originalPath)) ? { recordHeldByMove: true as const } : {}),
    };
  }

  private async readGuardedSessionPermissions(originalPath: string): Promise<GuardedSessionPermissionsView> {
    const raw = await this.readRawSessionPermissions(originalPath);
    if (!(await guardedBaselineService.ensure(originalPath))) return { permissions: raw, record: null };
    const stored = await guardedBaselineService.read(originalPath, 'session-permissions');
    // Unreadable or broken record: narrower modes for this read, and nothing written back.
    if (!stored) return this.unguardedSessionPermissions(originalPath, raw);
    const first = judgeSessionPermissions(pickSessionPermissions(raw), stored, new Date().toISOString());
    if (!first.changed) {
      return { permissions: ProjectService.withAcceptedSessions(raw, first.record), record: first.record };
    }
    return this.withSessionPermissionLock(originalPath, async () => {
      const lockedRaw = await this.readRawSessionPermissions(originalPath);
      const lockedStored = await guardedBaselineService.read(originalPath, 'session-permissions');
      if (!lockedStored) return this.unguardedSessionPermissions(originalPath, lockedRaw);
      const judged = judgeSessionPermissions(pickSessionPermissions(lockedRaw), lockedStored, new Date().toISOString());
      if (judged.changed) {
        try {
          await guardedBaselineService.write(originalPath, 'session-permissions', judged.record);
          log.warn(`[GUARD] session permission memory changed outside Hammoc — the accepted modes stay in use: path=${originalPath}, sessions=${Object.keys(judged.record.pending).join(',')}`);
        } catch (err) {
          log.warn(`[GUARD] could not record the waiting session permission change for ${originalPath}: ${String(err)}`);
        }
      }
      return { permissions: ProjectService.withAcceptedSessions(lockedRaw, judged.record), record: judged.record };
    });
  }

  /**
   * Story 62.2: one conversation's remembered mode and its waiting hand edit — what the
   * conversation's permission picker shows.
   */
  async getSessionPermissionExternalChange(
    projectSlug: string,
    sessionId: string,
  ): Promise<SessionPermissionExternalChangeResponse> {
    const originalPath = await this.requireProjectPath(projectSlug);
    const { permissions, record, recordUnreadable, recordHeldByMove } = await this.readGuardedSessionPermissions(originalPath);
    const mode = permissions[sessionId] as PermissionMode | undefined;
    const waiting = record?.pending[sessionId];
    return {
      ...(mode ? { mode } : {}),
      pending: waiting ? { value: waiting.value as PermissionMode | null, detectedAt: waiting.detectedAt } : null,
      ...(recordUnreadable ? { recordUnreadable } : {}),
      ...(recordHeldByMove ? { recordHeldByMove } : {}),
    };
  }

  /**
   * Story 62.2: a person's answer, on the conversation's permission picker, to its
   * remembered mode changed outside Hammoc. accept = the waiting mode becomes the remembered
   * one; discard = the file goes back to the accepted mode. Other conversations untouched.
   * `expected` is the waiting mode the screen showed; a different one is refused
   * (EXTERNAL_CHANGE_STALE).
   */
  async resolveSessionPermissionExternalChange(
    projectSlug: string,
    sessionId: string,
    action: 'accept' | 'discard',
    expected: PermissionMode | null,
  ): Promise<SessionPermissionExternalChangeResponse> {
    const originalPath = await this.requireProjectPath(projectSlug);
    await this.readGuardedSessionPermissions(originalPath);
    await this.withSessionPermissionLock(originalPath, async () => {
      if (!(await guardedBaselineService.ensure(originalPath))) return;
      const raw = await this.readRawSessionPermissions(originalPath);
      const stored = await guardedBaselineService.read(originalPath, 'session-permissions');
      if (!stored) throw new Error('the guarded session-permissions record could not be read');
      // Judged again under the lock, like the settings answer (RU-09.1.1 v2 #9).
      const judged = judgeSessionPermissions(pickSessionPermissions(raw), stored, new Date().toISOString());
      const record = judged.record;
      if (judged.changed) await guardedBaselineService.write(originalPath, 'session-permissions', record);
      const waiting = record.pending[sessionId];
      if (!waiting || !sameValue(waiting.value, expected)) throw externalChangeStaleError();
      const accepted = { ...record.accepted };
      const pending = { ...record.pending };
      if (action === 'accept') {
        if (waiting.value === null) delete accepted[sessionId];
        else accepted[sessionId] = waiting.value;
      }
      delete pending[sessionId];
      const file = { ...raw };
      if (accepted[sessionId] === undefined) delete file[sessionId];
      else file[sessionId] = accepted[sessionId];
      await this.writeSessionPermissions(originalPath, file);
      await guardedBaselineService.write(originalPath, 'session-permissions', { version: 1, accepted, pending });
      log.info(`[GUARD] a person ${action === 'accept' ? 'accepted' : 'discarded'} the session permission change: path=${originalPath}, session=${sessionId}`);
    });
    return this.getSessionPermissionExternalChange(projectSlug, sessionId);
  }

  private async requireProjectPath(projectSlug: string): Promise<string> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }
    return originalPath;
  }

  /**
   * Write per-session permission modes to <originalPath>/.hammoc/session-permissions.json
   */
  private async writeSessionPermissions(originalPath: string, permissions: Record<string, string>): Promise<void> {
    const hammocDir = await ensureProjectHammocDir(originalPath);
    await writeFileAtomic(path.join(hammocDir, 'session-permissions.json'), JSON.stringify(permissions, null, 2));
  }

  /**
   * Update per-session permission mode for a specific session.
   * Uses per-path mutex to prevent read-modify-write races.
   *
   * Story 62.2 (Epic 62 decision 5 ⑴): every save — turn end, a person's pick — writes the
   * ACCEPTED entries of the other conversations back, not their hand edits, and records its
   * own mode as accepted. An overwritten hand edit stays waiting in the baseline.
   */
  async updateSessionPermission(originalPath: string, sessionId: string, mode: string): Promise<void> {
    await this.withSessionPermissionLock(originalPath, async () => {
      const raw = await this.readRawSessionPermissions(originalPath);
      const stored = (await guardedBaselineService.ensure(originalPath))
        ? await guardedBaselineService.read(originalPath, 'session-permissions')
        : null;
      if (!stored) {
        // No usable baseline: write as before; a later readable judgment shows any entry off
        // its accepted mode as waiting — never as accepted.
        await this.writeSessionPermissions(originalPath, { ...raw, [sessionId]: mode });
        return;
      }
      const judged = judgeSessionPermissions(pickSessionPermissions(raw), stored, new Date().toISOString());
      const permissions = ProjectService.withAcceptedSessions(raw, judged.record);
      permissions[sessionId] = mode;
      await this.writeSessionPermissions(originalPath, permissions);
      const accepted = { ...judged.record.accepted, [sessionId]: mode };
      // Every waiting entry was just written over with its accepted mode (RU-09.1.1 v2 #89).
      const pending = Object.fromEntries(
        Object.entries(judged.record.pending).map(([id, waiting]) => [id, overwrittenInFile(waiting)]),
      );
      if (pending[sessionId]?.value === mode) delete pending[sessionId];
      await guardedBaselineService.write(originalPath, 'session-permissions', { version: 1, accepted, pending });
    });
  }

  /** Per-path mutex for session-permissions.json; a failed holder never blocks the next. */
  private async withSessionPermissionLock<T>(originalPath: string, fn: () => Promise<T>): Promise<T> {
    // Shield chain from previous failures, then run current operation
    const prev = this.sessionPermissionLocks.get(originalPath) ?? Promise.resolve();
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const next = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    const shielded = next.catch(() => { /* shield chain */ });
    this.sessionPermissionLocks.set(originalPath, shielded);
    try {
      await prev.catch(() => { /* ignore previous failures */ });
      const result = await fn();
      resolve();
      return result;
    } catch (err) {
      reject(err);
      throw err;
    } finally {
      // Clean up lock entry if no other operation has queued behind this one
      if (this.sessionPermissionLocks.get(originalPath) === shielded) {
        this.sessionPermissionLocks.delete(originalPath);
      }
    }
  }

  /**
   * Update a session name for a project identified by slug
   * @param name null to remove the name
   */
  async updateSessionName(
    projectSlug: string,
    sessionId: string,
    name: string | null,
  ): Promise<string | null> {
    return this.updateSessionNameByPath(await this.requireProjectPath(projectSlug), sessionId, name);
  }

  /**
   * Resolve a project slug to its original filesystem path.
   * Returns null if the project does not exist.
   *
   * Lightweight on purpose: reads only sessions-index.json (with the cwd
   * fallback) — no directory scan, per-file stat, settings read, or
   * methodology detection. Callers that need only the path must not pay
   * the full parseSessionsIndex cost.
   */
  async resolveProjectPath(projectSlug: string): Promise<string | null> {
    const projectDir = path.join(this.getClaudeProjectsDir(), projectSlug);
    const indexPath = path.join(projectDir, 'sessions-index.json');
    let index: SessionsIndexFile | null = null;
    try {
      const parsed = await readSessionsIndexJson(indexPath);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) index = parsed as SessionsIndexFile;
    } catch {
      // Index missing or invalid — the transcripts below
    }
    if (index) return this.resolveOriginalPathFromIndex(projectDir, indexPath, index);
    // A project with transcripts but no usable index (the CLI never writes one) is in the
    // list through the same fallback, so it resolves here too (RU-09.1.1 v2 #11).
    return this.extractCwdFromSessionFiles(projectDir);
  }

  /**
   * Update a session name using a known original path directly,
   * bypassing parseSessionsIndex to avoid file contention with the SDK.
   */
  async updateSessionNameByPath(
    originalPath: string,
    sessionId: string,
    name: string | null,
  ): Promise<string | null> {
    await this.withKeyedLock(this.sessionNameLocks, comparablePath(originalPath), async () => {
      const names = await this.readSessionNames(originalPath);
      if (name) {
        names[sessionId] = name;
      } else {
        delete names[sessionId];
      }
      await this.writeSessionNames(originalPath, names);
    });
    return name;
  }

  /**
   * RU-09.1.2 v2 #30: deleted sessions leave nothing in the project's `.hammoc` records —
   * name, pin, dashboard origin, remembered permission mode (with its guarded baseline
   * entry, so the next judgment does not read the removal as an outside change), unread
   * detail and prompt history / draft. Each record is rewritten under its own lock and only
   * when it holds one of the ids. Best-effort per record: one that cannot be read or written
   * is logged and the rest still go. Unknown project ⇒ no-op.
   */
  async forgetSessionRecords(projectSlug: string, sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) return;
    const ids = new Set(sessionIds);
    const has = (record: object) => [...ids].some((id) => Object.prototype.hasOwnProperty.call(record, id));
    const without = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).filter(([id]) => !ids.has(id)));
    const attempt = async (what: string, op: () => Promise<void>) => {
      try {
        await op();
      } catch (err) {
        log.warn(`could not forget the ${what} of deleted sessions in ${originalPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    const key = comparablePath(originalPath);

    await attempt('names', () => this.withKeyedLock(this.sessionNameLocks, key, async () => {
      const names = await this.readSessionNames(originalPath);
      if (has(names)) await this.writeSessionNames(originalPath, without(names));
    }));
    await attempt('pins', () => this.withKeyedLock(this.pinnedSessionLocks, key, async () => {
      const pinned = await this.readPinnedSessions(originalPath);
      if (pinned.some((id) => ids.has(id))) await this.writePinnedSessions(originalPath, pinned.filter((id) => !ids.has(id)));
    }));
    await attempt('dashboard origins', () => this.withKeyedLock(this.sessionOriginLocks, key, async () => {
      const origins = await this.readSessionOrigins(originalPath);
      if (has(origins)) await this.writeSessionOrigins(originalPath, without(origins));
    }));
    await attempt('permission modes', () => this.withSessionPermissionLock(originalPath, async () => {
      const raw = await this.readRawSessionPermissions(originalPath);
      if (has(raw)) await this.writeSessionPermissions(originalPath, without(raw));
      const stored = (await guardedBaselineService.ensure(originalPath))
        ? await guardedBaselineService.read(originalPath, 'session-permissions')
        : null;
      if (stored && (has(stored.accepted) || has(stored.pending))) {
        await guardedBaselineService.write(originalPath, 'session-permissions', {
          version: 1,
          accepted: without(stored.accepted),
          pending: without(stored.pending),
        });
      }
    }));
    await attempt('unread details', () => this.withUnreadLock(originalPath, async () => {
      const details = await this.readUnreadDetails(originalPath);
      if (has(details)) await this.writeUnreadDetails(originalPath, without(details));
    }));
    for (const id of ids) {
      await attempt(`prompt history (${id})`, async () => {
        await fs.unlink(this.resolvePromptHistoryPath(originalPath, id)).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        });
      });
    }
  }

  /**
   * Read session names for a project identified by slug
   */
  async readSessionNamesBySlug(projectSlug: string): Promise<Record<string, string>> {
    const originalPath = await this.resolveProjectPath(projectSlug);
    if (!originalPath) return {};
    return this.readSessionNames(originalPath);
  }

  /**
   * Read prompt history for a session within a project
   */
  /**
   * Validate a sessionId and resolve the prompt-history file path it names,
   * confined to `<project>/.hammoc/prompt-history/`. The id arrives as a URL
   * path parameter (already decoded by Express), so without this guard
   * `..%2F..%2F...` reads/writes arbitrary `.json` files OUTSIDE the project
   * — the chain-failures sibling already guards this way; prompt-history
   * lacked it.
   */
  private resolvePromptHistoryPath(originalPath: string, sessionId: string): string {
    // Conservative charset: covers UUIDs and engine thread ids, excludes every
    // path construct (separators, dots-only names, drive colons).
    // `_new` is the project-wide draft slot before the first session is born.
    if (sessionId !== '_new' && (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) || sessionId.includes('..'))) {
      throw Object.assign(new Error(`Invalid sessionId format: ${sessionId}`), { code: 'INVALID_SESSION_ID' });
    }
    const dir = path.join(originalPath, '.hammoc', 'prompt-history');
    const filePath = path.resolve(dir, `${sessionId}.json`);
    if (!filePath.startsWith(path.resolve(dir) + path.sep)) {
      throw new Error(`Path traversal detected for sessionId: ${sessionId}`);
    }
    return filePath;
  }

  async readPromptHistory(originalPath: string, sessionId: string): Promise<PromptHistoryData> {
    try {
      const historyPath = this.resolvePromptHistoryPath(originalPath, sessionId);
      const content = await fs.readFile(historyPath, 'utf-8');
      return JSON.parse(content) as PromptHistoryData;
    } catch (error) {
      // A sidecar does not exist until the first draft/history save. Corrupt
      // records and filesystem failures are real errors, not empty histories.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { history: [] };
      throw error;
    }
  }

  /**
   * Write prompt history for a session within a project
   */
  async writePromptHistory(originalPath: string, sessionId: string, data: PromptHistoryData): Promise<void> {
    const historyPath = this.resolvePromptHistoryPath(originalPath, sessionId);
    await ensureProjectHammocDir(originalPath);
    await fs.mkdir(path.dirname(historyPath), { recursive: true });
    await fs.writeFile(historyPath, JSON.stringify(data, null, 2), 'utf-8');
  }

  /**
   * Read prompt history for a session identified by project slug
   */
  async readPromptHistoryBySlug(projectSlug: string, sessionId: string): Promise<PromptHistoryData> {
    const originalPath = await this.resolvePromptHistoryProjectPath(projectSlug);
    return this.readPromptHistory(originalPath, sessionId);
  }

  /**
   * Write prompt history for a session identified by project slug
   */
  async writePromptHistoryBySlug(projectSlug: string, sessionId: string, data: PromptHistoryData): Promise<void> {
    const originalPath = await this.resolvePromptHistoryProjectPath(projectSlug);
    const file = this.resolvePromptHistoryPath(originalPath, sessionId);
    await this.withKeyedLock(this.promptHistoryLocks, comparablePath(file), () => this.writePromptHistory(originalPath, sessionId, data));
  }

  /**
   * RU-01.2.1 v2 verify41 #52: the writer-lock card sent `content` again. A refusal put it
   * back in an input box, and that box saved it as the conversation's draft — a box opened
   * later without this tab's copy (a reload, a reopened browser, another device) is filled
   * from it, after the resend's notice is gone. The draft is matched the way a box takes
   * its copy back: the whole draft, or after a blank line below what was typed before.
   * A changed copy is the person's and stays. Under the same lock as a box's save, so
   * neither write is lost to the other. Returns the draft before and after, when it was
   * changed — for a refusal of the resend to put it back.
   */
  async takeResentFromDraftBySlug(projectSlug: string, sessionId: string, content: string): Promise<ResentDraftChange | null> {
    const whole = content.trim();
    if (!whole) return null;
    const tail = content.trimEnd();
    return this.editPromptHistoryDraft(projectSlug, sessionId, (draft) => {
      if (draft === whole) return '';
      if (draft.endsWith(`\n\n${tail}`)) return draft.slice(0, draft.length - tail.length - 2).trim();
      return null;
    });
  }

  /**
   * The resend whose text `takeResentFromDraftBySlug` took out was refused before it
   * reached the conversation: the draft gets it back — unless it changed since (a box's
   * save, which then holds what the person has).
   */
  async putBackResentDraftBySlug(projectSlug: string, sessionId: string, change: ResentDraftChange): Promise<void> {
    await this.editPromptHistoryDraft(projectSlug, sessionId, (draft) => (draft === change.after ? change.before : null));
  }

  /** Rewrite a conversation's saved draft (`edit` returns null to leave it) under the save lock. */
  private async editPromptHistoryDraft(
    projectSlug: string,
    sessionId: string,
    edit: (draft: string) => string | null,
  ): Promise<ResentDraftChange | null> {
    const originalPath = await this.resolvePromptHistoryProjectPath(projectSlug);
    const file = this.resolvePromptHistoryPath(originalPath, sessionId);
    return this.withKeyedLock(this.promptHistoryLocks, comparablePath(file), async () => {
      const data = await this.readPromptHistory(originalPath, sessionId);
      const before = data.draft ?? '';
      const after = edit(before);
      if (after === null || after === before) return null;
      const kept: PromptHistoryData = { ...data };
      if (after) kept.draft = after;
      else delete kept.draft;
      await this.writePromptHistory(originalPath, sessionId, kept);
      return { before, after };
    });
  }

  private promptHistoryLocks = new Map<string, Promise<void>>();

  /** Draft sidecars need the registered project path, never a born session. */
  private async resolvePromptHistoryProjectPath(projectSlug: string): Promise<string> {
    const projectDir = path.join(this.getClaudeProjectsDir(), projectSlug);
    const indexPath = path.join(projectDir, 'sessions-index.json');
    try {
      const index = (await readSessionsIndexJson(indexPath)) as SessionsIndexFile;
      const originalPath = await this.resolveOriginalPathFromIndex(projectDir, indexPath, index);
      if (originalPath) return originalPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    throw Object.assign(new Error('Project not found'), { code: 'PROJECT_NOT_FOUND' });
  }

  /** Validate sessionId and resolve safe file path within chain-failures directory */
  private resolveChainFailurePath(sessionId: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
      throw new Error(`Invalid sessionId format: ${sessionId}`);
    }
    const dir = path.join(os.homedir(), '.hammoc', 'chain-failures');
    const filePath = path.resolve(dir, `${sessionId}.json`);
    if (!filePath.startsWith(path.resolve(dir))) {
      throw new Error(`Path traversal detected for sessionId: ${sessionId}`);
    }
    return filePath;
  }

  /**
   * Read chain failure records for a session from ~/.hammoc/chain-failures/
   */
  async readChainFailures(sessionId: string): Promise<ChainFailureRecord[]> {
    try {
      const filePath = this.resolveChainFailurePath(sessionId);
      const content = await fs.readFile(filePath, 'utf-8');
      const data = JSON.parse(content);
      if (!data || !Array.isArray(data.failures)) {
        throw new Error(`Invalid chain-failures format for session ${sessionId}`);
      }
      return data.failures as ChainFailureRecord[];
    } catch (err: unknown) {
      // File not found is expected (no failures recorded yet)
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return [];
      }
      // Propagate corruption / permission errors so callers can handle them
      throw err;
    }
  }

  /**
   * Write chain failure records for a session to ~/.hammoc/chain-failures/
   */
  async writeChainFailures(sessionId: string, failures: ChainFailureRecord[]): Promise<void> {
    const filePath = this.resolveChainFailurePath(sessionId);
    const dir = path.dirname(filePath);
    if (failures.length === 0) {
      try {
        await fs.unlink(filePath);
      } catch (err: unknown) {
        // File not found is expected; rethrow other errors (permissions, etc.)
        if (err && typeof err === 'object' && 'code' in err && err.code !== 'ENOENT') {
          throw err;
        }
      }
      return;
    }
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(filePath, JSON.stringify({ failures }, null, 2), 'utf-8');
  }

  /**
   * Extract originalPath (cwd) from a .jsonl session file's first few lines.
   * Used as fallback when sessions-index.json doesn't exist (e.g., VS Code extension projects).
   * Only reads the first 4KB to avoid loading large conversation logs.
   */
  private async extractCwdFromSessionFiles(projectDir: string, record: BuildRecord = newBuildRecord()): Promise<string | null> {
    try {
      const files = await this.folderNames(projectDir, record);
      if (files === null) return null;
      const jsonlFiles = files.filter((f) => f.endsWith('.jsonl'));
      if (jsonlFiles.length === 0) return null;

      // Probe several transcripts, not just the first one the directory happens
      // to list. A transcript can carry no cwd at all — an aborted session, or a
      // file whose contents did not survive a restore — and stopping at the
      // first such file drops the entire project from the list even when an
      // intact transcript sits right beside it. Newest first, since the most
      // recent session is the likeliest to be complete; capped so a directory
      // holding hundreds of transcripts stays cheap to scan. A file whose stat
      // fails sorts last rather than aborting the ordering — an unreadable
      // transcript costs that one candidate, not the whole project.
      const mtimes = await this.transcriptMtimes(projectDir, jsonlFiles, record);
      const ordered = jsonlFiles
        .map((name, i) => ({ name, mtime: mtimes[i] ?? -1 }))
        .sort((a, b) => b.mtime - a.mtime)
        .map((e) => e.name);

      for (const name of ordered.slice(0, CWD_PROBE_LIMIT)) {
        let handle;
        try {
          handle = await fs.open(path.join(projectDir, name), 'r');
        } catch {
          markNotReusable();
          continue;
        }
        try {
          const buffer = Buffer.alloc(4096);
          const { bytesRead } = await handle.read(buffer, 0, 4096, 0);
          const chunk = buffer.toString('utf-8', 0, bytesRead);
          const lines = chunk.split('\n');

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const entry = JSON.parse(line);
              if (entry.cwd && typeof entry.cwd === 'string') {
                return entry.cwd;
              }
            } catch {
              continue; // incomplete JSON line at buffer boundary
            }
          }
        } finally {
          await handle.close();
        }
      }
    } catch {
      // Failed to read directory or file
      markNotReusable();
    }
    return null;
  }

  /**
   * Build ProjectInfo from a project directory without sessions-index.json.
   * Scans .jsonl files for session count, timestamps, and originalPath.
   */
  private async buildProjectFromDirectory(
    projectDir: string,
    projectSlug: string,
    record: BuildRecord = newBuildRecord(),
  ): Promise<ProjectInfo | null> {
    const originalPath = await this.extractCwdFromSessionFiles(projectDir, record);
    if (!originalPath) return null;

    let sessionCount = 0;
    const mtimes: number[] = [];

    // The same stats the path probe ordered by. A stat that fails ends the count there, the
    // failed file counted — as the one-by-one loop this was did.
    const files = await this.folderNames(projectDir, record);
    if (files) {
      const transcripts = files.filter((f) => f.endsWith('.jsonl'));
      for (const mtime of await this.transcriptMtimes(projectDir, transcripts, record)) {
        sessionCount++;
        if (mtime === null) break;
        mtimes.push(mtime);
      }
    }

    let lastModified: string;
    if (mtimes.length > 0) {
      lastModified = new Date(Math.max(...mtimes)).toISOString();
    } else {
      const stat = await fs.stat(projectDir);
      lastModified = stat.mtime.toISOString();
    }

    // The project side is stamped before its settings, baseline and markers are read.
    await this.lookAtProjectSide(originalPath, record);
    // Read settings first so a methodologyOverride can inform resolution;
    // isBmadProject is derived from methodology (Epic 43).
    const settings = await this.readProjectSettings(originalPath);
    const methodology = await resolveMethodology(originalPath, settings);
    const isBmadProject = methodology === 'bmad';
    // Same coexistence surfacing as the sessions-index path above (Story 48.3).
    // Both builders must carry it — a project discovered through this fallback
    // would otherwise never warn, however many markers it has.
    const markers = await scanMethodologyMarkers(originalPath);
    const detectedMethodologies = markers.found;

    return {
      originalPath,
      projectSlug,
      sessionCount,
      lastModified,
      methodology,
      isBmadProject,
      ...(detectedMethodologies.length >= 2 && { detectedMethodologies }),
      ...(methodology === 'none' &&
        markers.unreadable.length > 0 && { unreadableMethodologyMarkers: markers.unreadable }),
      ...(settings.hidden !== undefined && { hidden: settings.hidden }),
      ...(settings.pinned !== undefined && { pinned: settings.pinned }),
      ...(isRepresentativeResidenceSlug(projectSlug) && { isRepresentativeResidence: true as const }),
    };
  }

  /**
   * Resolve a project slug to its ProjectInfo, with the same JSONL-based
   * fallback the list scan and resolveOriginalPath use when
   * sessions-index.json is absent. The Epic 43 install/preview/transition
   * surfaces resolve through here so a project that is visible in the list
   * (fallback-discovered) can also be installed into / transitioned — not 404.
   * Public since the MCP project/session surface: its explicit-projectSlug
   * resolver must accept every project the list shows, for the same reason.
   */
  async resolveProjectInfo(projectSlug: string): Promise<ProjectInfo | null> {
    const { info } = await this.entryFor(projectSlug);
    return info ? handOut(info, projectSlug) : null;
  }

  /**
   * One slug folder's entry for a lookup of one project (Story 66.3): the one the list or an
   * earlier lookup remembered while every stamp it was made with holds, else made afresh — the
   * same making and memory as the list's, in one read scope of its own (or the read it is in).
   * A slug that is not a folder is made as before and nothing is remembered for it.
   */
  private entryFor(projectSlug: string): Promise<RememberedProject> {
    return withReadScope(async () => {
      const projectDir = path.join(this.getClaudeProjectsDir(), projectSlug);
      const look = await statWithStamp(projectDir);
      const folder = look?.st?.isDirectory() === true ? look.stamp : null;
      const remembered = this.remembered.get(projectSlug);
      if (
        remembered &&
        folder !== null &&
        (await this.mayReuse(projectSlug, remembered, folder)) &&
        (await this.stillAsMade([{ dir: projectDir, stamps: remembered.stamps }]))[0]
      ) {
        return remembered;
      }
      return this.makeEntry(projectDir, projectSlug, folder);
    });
  }

  /**
   * Canonical casing of a project slug = the projects-root DIRECTORY entry
   * name (RU-05 #10, 2nd verify). Neither a session's binding slug (encoded
   * from the client-sent working directory) nor a re-encoding of the
   * project's originalPath is that name — on Windows the directory was named
   * by whichever CLI cwd casing created it first, independently of both.
   * The directory name is what the project list serves and what the hub UI's
   * project room subscribes under, so it is the one normalization source.
   * Returns null when no matching directory exists (unregistered slug).
   */
  async canonicalProjectSlug(projectSlug: string): Promise<string | null> {
    try {
      const entries = await fs.readdir(this.getClaudeProjectsDir(), { withFileTypes: true });
      const key = projectSlugKey(projectSlug);
      const hit = entries.find((e) => e.isDirectory() && projectSlugKey(e.name) === key);
      return hit ? hit.name : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve a project slug to its originalPath.
   * Tries sessions-index.json first, falls back to JSONL-based discovery.
   * @throws Error with code 'PROJECT_NOT_FOUND' if project cannot be resolved
   */
  async resolveOriginalPath(projectSlug: string): Promise<string> {
    const { info } = await this.entryFor(projectSlug);
    if (!info) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }
    return info.originalPath;
  }

  /**
   * Check if a path exists on the filesystem
   * @param targetPath Path to check
   * @returns true if path exists
   */
  async checkPathExists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check if a project follows the BMad methodology.
   *
   * Derived from the unified resolution path (`resolveMethodology` = manual
   * override > disk detection) so BMad identification can never diverge from
   * what the project list / settings / methodology-status report. The system
   * prompt BMad section, the queue's BMad gate, and the prompt preview all sit
   * on this — a methodologyOverride must flip them together with the UI, not
   * leave the prompt on disk-only truth. Name and signature are preserved for
   * the existing callers.
   * @param originalPath The original project path from sessions-index.json
   * @returns true if the project's effective methodology is 'bmad'
   */
  async checkBmadProject(originalPath: string): Promise<boolean> {
    const settings = await this.readProjectSettings(originalPath);
    return (await resolveMethodology(originalPath, settings)) === 'bmad';
  }

  /**
   * Validate a directory path
   * [Source: Story 3.6 - Task 2]
   * [Extended: Story 48.2 - carries the directory's already-applied methodology]
   * @param inputPath Path to validate
   * @returns Validation result
   */
  async validatePath(inputPath: string): Promise<ValidatePathResponse> {
    // Security check
    if (!isValidPathFormat(inputPath)) {
      return {
        valid: false,
        exists: false,
        isProject: false,
        ...pathRejectionFields('INVALID_PATH_FORMAT'),
      };
    }

    // Check if path exists
    try {
      const stat = await fs.stat(inputPath);
      if (!stat.isDirectory()) {
        return {
          valid: false,
          exists: true,
          isProject: false,
          ...pathRejectionFields('PATH_IS_FILE'),
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Path doesn't exist yet - valid for project creation (will be created)
        // No detection here: there is no disk to inspect, and this is the most
        // common new-project path. The slug check below applies all the same — a
        // new folder can still encode to another project's record folder (RU-09.1.1 v2 #5).
        const collision = await this.findSlugCollision(inputPath);
        if (collision) {
          return {
            valid: false,
            exists: false,
            isProject: false,
            ...pathRejectionFields('PATH_SLUG_COLLISION', { path: collision.originalPath, slug: collision.slug }),
          };
        }
        return {
          valid: true,
          exists: false,
          isProject: false,
        };
      }
      throw error;
    }

    // The directory is real: detect once here and carry it on every branch that
    // passes validation (Story 48.2). Disk markers only — see
    // `detectMethodology` vs `resolveMethodology`: this answers "what is
    // physically installed?", not "what did someone manually declare?".
    // `'none'` is not carried, so absence means "nothing detected".
    //
    // Enumerated in full (Story 48.3) and the singular field derived from `[0]`:
    // both come from ONE pass over the directory, so the two can never disagree.
    // The plural field rides along only when the markers coexist abnormally.
    const detectedAll = await detectMethodologies(inputPath);
    const detected = detectedAll[0];
    const detectedField = {
      ...(detected !== undefined && { detectedMethodology: detected }),
      ...(detectedAll.length >= 2 && { detectedMethodologies: detectedAll }),
      // The home takes no methodology (RU-04.1 v2 verify13 new-A) — carried so the new
      // project dialog can pick None and say why. Same rule the install refusal uses.
      ...((await isUserHomeFolder(inputPath)) && { isHomeDirectory: true as const }),
    };

    // Check if already a project
    const existingProject = await this.findProjectByPath(inputPath);
    if (existingProject) {
      // Carried here too, so the server contract stays uniform (the field's
      // presence never depends on which branch answered). Whether to SHOW it is
      // the client's call — the dialog drops the compliance UI entirely for an
      // already-registered project, where creation is disabled anyway.
      return {
        valid: true,
        exists: true,
        isProject: true,
        projectSlug: existingProject.projectSlug,
        ...detectedField,
      };
    }

    // Slug collision check: does another project's path encode to the same slug?
    // e.g. "C:\Users\me\my-app" and "C:\Users-me-my\app" both encode to "C-Users-me-my-app".
    // Without this check the two would silently share one ~/.claude/projects/ directory
    // and corrupt each other's session list.
    const collision = await this.findSlugCollision(inputPath);
    if (collision) {
      // Deliberately WITHOUT the detection: this branch is `valid: false`, and
      // the rule is "only a real directory that passed validation carries it".
      return {
        valid: false,
        exists: true,
        isProject: false,
        ...pathRejectionFields('PATH_SLUG_COLLISION', { path: collision.originalPath, slug: collision.slug }),
      };
    }

    return {
      valid: true,
      exists: true,
      isProject: false,
      ...detectedField,
    };
  }

  /**
   * Detect whether `inputPath` would encode to a slug already used by a different project.
   * Returns the conflicting project's info or null if no collision.
   */
  private async findSlugCollision(
    inputPath: string,
  ): Promise<{ slug: string; originalPath: string } | null> {
    const slug = encodeClaudeProjectSlug(inputPath);
    // The folder that slug names (Windows keeps the first spelling's casing), and its owner as
    // every other lookup reads it — the index's root path or entry projectPath, and with no
    // index the transcripts' cwd. The CLI writes no index, so a root-field-only check missed
    // exactly its projects (RU-09.1.1 v2 #5).
    const dirName = (await this.canonicalProjectSlug(slug)) ?? slug;
    const existingPath = await this.resolveProjectPath(dirName);
    if (!existingPath || samePath(existingPath, inputPath)) return null;
    if (await this.isGoneSpellingOf(existingPath, inputPath)) return null;
    return { slug: dirName, originalPath: existingPath };
  }

  /**
   * Whether `recordedPath` — the path the folder at `inputPath`'s slug records — is a spelling of
   * `inputPath`'s folder that is gone (RU-09.1.1 v2 verify75 new-A): it no longer exists, and
   * Hammoc's own records at the slug name `inputPath`'s folder as their owner. A project registered
   * through a link whose link was removed is that; its folder is `inputPath`'s, not another
   * project's. A recorded path that is merely gone (an unplugged drive) is no proof: another path
   * of the slug does not take that folder (#5).
   */
  private async isGoneSpellingOf(recordedPath: string, inputPath: string): Promise<boolean> {
    return !(await this.checkPathExists(recordedPath)) && (await guardedBaselineService.namesOwner(inputPath));
  }

  /**
   * The gone spelling of `projectPath`'s folder that the folder at its slug records — the path
   * registering `projectPath` writes over (`isGoneSpellingOf`) — or null.
   */
  private async goneSpellingAtSlug(projectPath: string): Promise<string | null> {
    const recordedPath = await this.resolveProjectPath(encodeClaudeProjectSlug(projectPath));
    if (!recordedPath || samePath(recordedPath, projectPath)) return null;
    return (await this.isGoneSpellingOf(recordedPath, projectPath)) ? recordedPath : null;
  }

  /**
   * Find project by original path
   * [Source: Story 3.6 - Task 2]
   * @param originalPath Original project path
   * @returns ProjectInfo or null
   */
  async findProjectByPath(originalPath: string): Promise<ProjectInfo | null> {
    const projects = await this.scanProjects();
    // Normalize both paths for comparison (handle case sensitivity on Windows)
    const normalizedInput = path.normalize(originalPath);
    const inputSlug = projectSlugKey(encodeClaudeProjectSlug(originalPath));
    const inputEnginePath = claudeEnginePath(originalPath);
    return (
      projects.find((p) => {
        const normalizedProject = path.normalize(p.originalPath);
        // Case-insensitive comparison on Windows, case-sensitive on Unix
        if (process.platform === 'win32') {
          return normalizedProject.toLowerCase() === normalizedInput.toLowerCase();
        }
        return normalizedProject === normalizedInput;
      })
      // A link's spelling of a project's folder is that project (#41).
      ?? projects.find((p) => projectSlugKey(p.projectSlug) === inputSlug && samePath(claudeEnginePath(p.originalPath), inputEnginePath))
      ?? null
    );
  }

  /**
   * Create a new project
   * [Source: Story 3.6 - Task 2]
   *
   * Detection guard (Story 48.2): if the target directory already carries a
   * methodology marker, the bundle install is SKIPPED regardless of which
   * methodology the request asked for — the directory keeps what it already
   * has, and the project is still registered. The skip is not a failure, so it
   * sets no error code; what ended up applied is answered by the response's
   * `project.methodology`, and the request/disk mismatch is logged server-side.
   *
   * @param request Create project request
   * @returns Created project info
   */
  async createProject(request: CreateProjectRequest): Promise<CreateProjectResponse> {
    const { path: requestedPath, methodology, methodologyVersion, setupBmad, bmadVersion } = request;
    // Registered as an 8.3 short name, the engine's folder and Hammoc's would part (verify22 new-B).
    const projectPath = typeof requestedPath === 'string' ? longSpelledPath(requestedPath) : requestedPath;

    // Story BS-35 (AC10): a project at (or inside) a folder that is being relocated would
    // plant a Claude project folder the move is renaming, or move along with it.
    if (typeof projectPath === 'string' && relocationGate.blocksPath(projectPath)) {
      const error = new Error('The path belongs to a project that is being relocated.');
      (error as NodeJS.ErrnoException).code = 'PROJECT_RELOCATING';
      throw error;
    }

    // Validate path first
    const validation = await this.validatePath(projectPath);
    if (!validation.valid) {
      throw invalidPathError(validation.errorCode ?? 'INVALID_PATH_FORMAT', validation.errorParams);
    }

    // Check if already exists
    if (validation.isProject && validation.projectSlug) {
      const existingProject = await this.findProjectByPath(projectPath);
      if (existingProject) {
        return {
          project: existingProject,
          isExisting: true,
        };
      }
    }

    // Create the project directory if it doesn't exist, then make sure the folder can hold a
    // subfolder before it is registered (RU-09.1.1 v2 #26 · new-A). Both go through bounded
    // mkdirs: a recursive mkdir on a path procfs refuses (`/proc/<new name>`) never settles,
    // and an existing procfs folder (`/proc/1`) would pass validation and then hang every
    // later recursive mkdir under it — the methodology copy under its lock included. The
    // probe makes `.hammoc`, the folder the first write creates anyway. A permission refusal
    // keeps the old behaviour (a read-only folder still registers; its writes fail fast) —
    // only a folder that cannot hold a subfolder at all is refused.
    try {
      if (!validation.exists) await mkdirStepwise(projectPath);
      await ensureProjectHammocDir(projectPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (validation.exists && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) {
        log.warn(`Project folder is not writable (${code}) — registering it anyway: ${projectPath}`);
      } else {
        throw invalidPathError('PATH_NOT_CREATABLE', { code: code ?? 'unknown' });
      }
    }
    // A folder made just now never held a project that kept files here: what an earlier
    // project at this path left outside it (baseline, methodology archive, turned-off local
    // items — kept by an unregister-only delete) is not carried on (RU-09.1.1 v2 verify20).
    //
    // Whether the folder at the slug records a gone spelling of this folder is decided before
    // that: the proof is those records' owner, which setting them aside marks superseded — asked
    // after, the index kept the gone spelling, the card stayed off the list and the registration
    // ended in an error (RU-09.1.1 v2 verify76 new-A).
    const goneSpelling = await this.goneSpellingAtSlug(projectPath);
    if (!validation.exists) await guardedBaselineService.supersedeRecords(projectPath);

    // Initialize Claude project (creates sessions-index.json)
    const createdSlug = await this.initializeClaudeProject(projectPath, goneSpelling);

    // Install a methodology if requested (graceful: project creation succeeds
    // even if the install fails). Precedence (Story 43.4): an explicit
    // `methodology` wins — `'none'` means install nothing, any other value
    // installs it — otherwise fall back to the legacy `setupBmad` boolean, which
    // installs BMad only when it is explicitly `true`. A request that names neither
    // installs nothing: with four methodologies (BMad · GroveSpec · WeaveDoc · none)
    // silence is no choice, and an API or Hami caller that left the field out got
    // BMad written into a folder nobody asked about (Story 65.7 Q50 — RU-09.1.1 v2 #83).
    // A lone legacy `bmadVersion` names a version, not an install.
    const resolvedMethodology: Methodology =
      methodology !== undefined ? methodology : setupBmad === true ? 'bmad' : 'none';

    // The DTO carries a stable CODE, not a message: this partial failure rides
    // a 201 success response, so it never passes the controller's error-path
    // req.t mapping — the controller translates the code into the localized
    // `bmadSetupError` string at the boundary (a service-baked message would
    // reach every locale in Korean). Unknown/raw fs failures are normalized to
    // METHODOLOGY_SETUP_FAILED so no internals (absolute paths) leak either.
    let bmadSetupErrorCode: CreateProjectResponse['bmadSetupErrorCode'];
    if (resolvedMethodology !== 'none') {
      try {
        // Same per-project mutex as installMethodologyForProject / transition
        // (Epic 43 review 4R): the moment sessions-index.json exists (above),
        // the slug is addressable, so a setup-methodology or transition request
        // could otherwise race this bundle copy and see half-copied state.
        await this.withMethodologyMutationLock(createdSlug, async () => {
          // Detection guard (Story 48.2): a directory that already follows a
          // methodology keeps it — never install on top of an existing marker,
          // not even the same methodology (no redundant re-copy).
          //
          // Detected HERE, inside the lock, rather than reusing the
          // `validatePath` result above: that check ran before the directory
          // (and the addressable slug) even existed, so a setup-methodology or
          // transition arriving in between would make it stale. Same rule
          // `installMethodologyForProjectUnlocked` follows for its
          // ALREADY_INSTALLED guard.
          //
          // Ordered BEFORE version resolution on purpose: once we have decided
          // to skip, there is no reason to look up a version, and a detected
          // methodology with no bundle on disk would otherwise raise
          // NO_METHODOLOGY_VERSION and dress an intentional skip as a failure.
          const existing = await detectMethodology(projectPath);
          if (existing !== 'none') {
            log.warn(
              `Methodology install skipped — directory already follows a methodology. ` +
                `requested=${resolvedMethodology} detected=${existing} path=${projectPath}`,
            );
            return;
          }

          const version =
            methodologyVersion ||
            bmadVersion ||
            (await this.getMethodologyVersions(resolvedMethodology))[0];
          if (!version) {
            const e = new Error('사용 가능한 방법론 버전이 없습니다.');
            (e as NodeJS.ErrnoException).code = 'NO_METHODOLOGY_VERSION';
            throw e;
          }
          await this.installMethodology(projectPath, resolvedMethodology, version);
        });
      } catch (err) {
        // A home-folder refusal keeps its own code (RU-04.1 v2 verify13 new-A): the project
        // is registered, nothing was copied, and the reason is not a failure to retry.
        const code = (err as NodeJS.ErrnoException).code;
        bmadSetupErrorCode =
          code === 'NO_METHODOLOGY_VERSION' || code === 'METHODOLOGY_HOME_REFUSED'
            ? code
            : 'METHODOLOGY_SETUP_FAILED';
      }
    }

    // Scan to get the created project info
    const project = await this.findProjectByPath(projectPath);
    if (!project) {
      throw new Error('프로젝트 생성 후 조회에 실패했습니다.');
    }

    return {
      project,
      isExisting: false,
      ...(bmadSetupErrorCode && { bmadSetupErrorCode }),
    };
  }

  /**
   * Initialize a Claude project directory
   * Creates the necessary structure in ~/.claude/projects/
   * [Source: Story 3.6 - Task 2]
   *
   * Strategy:
   * 1. Check if project already exists with this path
   * 2. Otherwise: use the same path-encoding as Claude Code
   *
   * No CLI is run here (RU-09.1.1 v2 #1): `claude --version` never created the project
   * folder, and run with the new folder as its working directory it blocked the server for
   * up to 5 s — and on Windows ran a `claude.cmd` the folder itself held, on registration.
   *
   * @param projectPath Original project path
   * @param goneSpelling The gone spelling the slug's folder records (`goneSpellingAtSlug`), when
   *   the caller decided it before changing the records that prove it; asked here when omitted
   * @returns Project slug (path-encoded or existing)
   */
  async initializeClaudeProject(projectPath: string, goneSpelling?: string | null): Promise<string> {
    // Strategy 1: Check if project already exists with this path
    const existingProject = await this.findProjectByPath(projectPath);
    if (existingProject) {
      return existingProject.projectSlug;
    }

    // Strategy 2: use the same path-encoding as Claude Code.
    // This must match the SDK's encoding exactly, otherwise the Hammoc-created directory will
    // diverge from where the SDK writes JSONL files, causing sessions-index.json to never update.
    const projectSlug = encodeClaudeProjectSlug(projectPath);

    const claudeProjectDir = path.join(this.getClaudeProjectsDir(), projectSlug);

    // Create directory if not exists
    await fs.mkdir(claudeProjectDir, { recursive: true });

    // Create sessions-index.json
    const sessionsIndexPath = path.join(claudeProjectDir, 'sessions-index.json');

    const recordedPath = goneSpelling === undefined ? await this.goneSpellingAtSlug(projectPath) : goneSpelling;
    if (recordedPath) {
      // The folder records a spelling of this folder that is gone — a link it was registered
      // through, since removed — so the project is off the list until it records this path
      // (verify75 new-A). What the engine's config keeps under that spelling comes along first,
      // as for the long spelling (verify72 new-C).
      const { moveEngineProjectEntry } = await import('../utils/engineConfigFile.js');
      await moveEngineProjectEntry(recordedPath, projectPath);
      await this.writeIndexOriginalPath(projectSlug, projectPath, () => true);
    } else if (!existsSync(sessionsIndexPath)) {
      await fs.writeFile(sessionsIndexPath, JSON.stringify(newSessionsIndex(projectPath), null, 2));
    } else {
      // An index that names no path keeps the project off the list — registering it again brings
      // it back (verify22 new-C).
      await this.writeIndexOriginalPath(projectSlug, projectPath, (index) => !index.originalPath && !index.entries?.[0]?.projectPath);
    }

    // Note: Claude Code stores session JSONL files directly in the project folder,
    // not in a sessions subdirectory, so we don't create one here.

    // A current name wins over an old one (#90): no longer another project's old name.
    dropLegacySlugAlias(projectSlug);
    return projectSlug;
  }

  /**
   * A project folder whose records give its path by 8.3 short names records the long spelling:
   * cards and turns take the path from here, and started at the short one the engine would write
   * under the short name again (verify22 new-B). For a folder just brought to the engine's name.
   * What the engine's config keeps under the short spelling goes first: once the index reads long
   * nothing asks again, while a failure before it comes back with the next folder the engine
   * writes under the short name (verify72 new-C).
   */
  async registerLongSpelling(projectSlug: string, moveEngineEntry: (from: string, to: string) => Promise<void>): Promise<void> {
    const registered = await this.resolveProjectPath(projectSlug);
    if (!registered) return;
    const long = longSpelledPath(registered);
    if (long === registered) return;
    await moveEngineEntry(registered, long);
    await this.writeIndexOriginalPath(projectSlug, long, () => true);
  }

  /** Sets the path in a folder's index when `replaces` says so, making the index if it has none; one it cannot read is left. */
  private async writeIndexOriginalPath(projectSlug: string, originalPath: string, replaces: (index: SessionsIndexFile) => boolean): Promise<void> {
    const indexPath = path.join(this.getClaudeProjectsDir(), projectSlug, 'sessions-index.json');
    await SessionService.runUnderIndexLock(projectSlug, async () => {
      let index: SessionsIndexFile | null = null;
      try {
        index = JSON.parse(await fs.readFile(indexPath, 'utf-8')) as SessionsIndexFile;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
      }
      if (index === null) index = newSessionsIndex(originalPath);
      else if (typeof index !== 'object' || Array.isArray(index) || !replaces(index)) return;
      await writeFileAtomic(indexPath, JSON.stringify({ ...index, originalPath }, null, 2));
    });
  }

  /**
   * List installable bundle versions for a methodology from bundled resources
   * (Story 43.4). Resolves the methodology's bundle directory via the registry
   * (`resources/<bundleDir>/`), then returns its version subdirectories ordered
   * latest-first. Ordering is numeric-aware rather than semver-only: version
   * directory names are arbitrary strings, and date-based names like
   * `2026-08-08.37` have shipped before (Story 48.1; WeaveDoc until its 0.6.6
   * semver unification). Returns `[]` for `'none'`, an unregistered methodology,
   * or a methodology whose bundle directory is absent/unreadable.
   * @param methodology Methodology to enumerate versions for
   * @returns Array of version strings sorted descending (latest first)
   */
  async getMethodologyVersions(methodology: Methodology): Promise<string[]> {
    const bundleDir = getMethodologyBundleDir(methodology);
    if (!bundleDir) return [];
    const resourcesDir = path.join(METHODOLOGY_RESOURCES_ROOT, bundleDir);
    try {
      const entries = await fs.readdir(resourcesDir);
      const versions: string[] = [];
      for (const entry of entries) {
        // Per-entry guard: one unreadable entry must not abort the whole
        // enumeration (an empty list here reads as "methodology not
        // installable" and fails installs/transitions with NO_METHODOLOGY_VERSION).
        try {
          const stat = await fs.stat(path.join(resourcesDir, entry));
          if (stat.isDirectory()) {
            versions.push(entry);
          }
        } catch {
          // Skip entries that can't be stat'd.
        }
      }
      // Sort latest-first, numeric-aware so date-based versions order correctly
      versions.sort(compareBundleVersionsDesc);
      return versions;
    } catch {
      return [];
    }
  }

  /**
   * @deprecated Use getMethodologyVersions('bmad'). Thin alias kept so existing
   * BMad callers/tests stay green (Story 43.4).
   * @returns Array of BMad version strings sorted descending (latest first)
   */
  async getBmadVersions(): Promise<string[]> {
    return this.getMethodologyVersions('bmad');
  }

  /**
   * List every installable methodology — those with at least one real bundle
   * version on disk (Story 43.4). Walks the detection registry (NOT a readdir of
   * `resources/`, which also holds non-methodology dirs like `internals`/`manual`)
   * and includes a methodology only when it has ≥1 version. Data source for the
   * New Project / card install pickers; extends automatically when a consumer
   * epic drops `resources/<bundleDir>/<version>/` — no code change here.
   */
  async listInstallableMethodologies(): Promise<MethodologyBundle[]> {
    const bundles: MethodologyBundle[] = [];
    for (const { methodology } of METHODOLOGY_DETECTION_REGISTRY) {
      const versions = await this.getMethodologyVersions(methodology);
      if (versions.length > 0) {
        bundles.push({ methodology, versions });
      }
    }
    return bundles;
  }

  /**
   * Install a methodology into a project by copying its bundle template
   * (Story 43.4). Resolves the methodology's bundle directory via the registry,
   * validates that `resources/<bundleDir>/<version>/` exists, then recursively
   * copies it into the project. The copy is uniform — the bundle's own internal
   * layout decides where files land (bmad → `.bmad-core` + `.claude/commands`,
   * a skill-based methodology → `.claude/skills/<m>-*` + its config dirs).
   * @param projectPath Project directory path
   * @param methodology Methodology to install
   * @param version Bundle version to install
   */
  async installMethodology(
    projectPath: string,
    methodology: Methodology,
    version: string
  ): Promise<void> {
    // The copy lands under the project root on the premise that the root is the project's
    // own. At the user's home that root is the engines' user scope: the bundle's commands and
    // skills would reach every project of both engines (RU-04.1 v2 verify13 new-A, owner
    // answer Q13 ⓐ). Refused here, before anything is copied — create, install and a
    // transition's fresh install all come through this one copy.
    await this.refuseMethodologyAtHome(projectPath);
    const bundleDir = getMethodologyBundleDir(methodology);
    if (!bundleDir) {
      const err = new Error(`설치할 수 없는 방법론입니다: ${methodology}`);
      (err as NodeJS.ErrnoException).code = 'METHODOLOGY_SETUP_FAILED';
      throw err;
    }
    // Validate by MEMBERSHIP in the enumerated bundle versions, not by a bare
    // fs.access on the joined path: `version` comes from the request body, and a
    // path-traversal value (`..`, `../../src`, an absolute path) would otherwise
    // resolve outside the bundle root and recursively copy an arbitrary readable
    // directory into the project. Every other request-path input on this file has
    // a containment guard — this is the version's.
    const versions = await this.getMethodologyVersions(methodology);
    if (!versions.includes(version)) {
      const err = new Error(`방법론 버전 ${version}을 찾을 수 없습니다.`);
      (err as NodeJS.ErrnoException).code = 'METHODOLOGY_SETUP_FAILED';
      throw err;
    }
    const templateDir = path.join(METHODOLOGY_RESOURCES_ROOT, bundleDir, version);

    // Recursively copy template to project (bundle layout decides landing sites)
    await this.copyDirRecursive(templateDir, projectPath);
  }

  /**
   * Throws METHODOLOGY_HOME_REFUSED when `projectPath` is the user's home (`isUserHomeFolder`).
   * Only new writes are refused: a methodology already there is left as it is, and switching
   * it to 'none' (archiving it away) stays possible.
   */
  private async refuseMethodologyAtHome(projectPath: string): Promise<void> {
    if (!(await isUserHomeFolder(projectPath))) return;
    const err = new Error(
      'A methodology is not installed in the home folder — its commands and skills would apply to every project.',
    );
    (err as NodeJS.ErrnoException).code = 'METHODOLOGY_HOME_REFUSED';
    throw err;
  }

  /**
   * @deprecated Use installMethodology(projectPath, 'bmad', version). Thin alias
   * kept so existing BMad callers/tests stay green (Story 43.4).
   * @param projectPath Project directory path
   * @param version BMad method version to install
   */
  async setupBmadCore(projectPath: string, version: string): Promise<void> {
    return this.installMethodology(projectPath, 'bmad', version);
  }

  /**
   * Install a methodology into an existing project by slug (Story 43.4) —
   * generalization of setupBmadForProject.
   *
   * Single-active guard (hard constraint 1): refuses if the project already
   * carries ANY methodology unless `force`. Detection is methodology-agnostic
   * (`detectMethodology`), and this generalized primitive throws the general
   * code `ALREADY_INSTALLED` — it deliberately does NOT know the legacy
   * `ALREADY_BMAD`; the bmad @deprecated alias below translates it for the
   * /setup-bmad path so the new /setup-methodology path only handles the general
   * code (no legacy leak).
   *
   * @param slug Project slug (folder name in ~/.claude/projects/)
   * @param methodology Methodology to install
   * @param version Version to install (defaults to the methodology's latest)
   * @param force Install even if a methodology is already present
   * @returns Updated ProjectInfo, the methodology, and the installed version
   */
  async installMethodologyForProject(
    slug: string,
    methodology: Methodology,
    version?: string,
    force?: boolean
  ): Promise<{ project: ProjectInfo; methodology: Methodology; installedVersion: string }> {
    // Same per-project mutex as transitionMethodology: an install racing a
    // transition (or another install) must see the other's finished disk state,
    // so its ALREADY_INSTALLED / detection guards stay truthful.
    return this.withMethodologyMutationLock(slug, () =>
      this.installMethodologyForProjectUnlocked(slug, methodology, version, force),
    );
  }

  private async installMethodologyForProjectUnlocked(
    slug: string,
    methodology: Methodology,
    version?: string,
    force?: boolean
  ): Promise<{ project: ProjectInfo; methodology: Methodology; installedVersion: string }> {
    const info = await this.resolveProjectInfo(slug);
    if (!info) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }

    const existing = await detectMethodology(info.originalPath);
    if (existing !== 'none' && !force) {
      const err = new Error('이미 방법론이 설치된 프로젝트입니다.');
      (err as NodeJS.ErrnoException).code = 'ALREADY_INSTALLED';
      throw err;
    }

    // Membership check mirrors the transition fail-fast: an explicit version
    // that is not a real bundle surfaces as NO_METHODOLOGY_VERSION (user input
    // problem), not as a generic setup failure from the copy primitive.
    const available = await this.getMethodologyVersions(methodology);
    const resolvedVersion = version ?? available[0];
    if (!resolvedVersion || !available.includes(resolvedVersion)) {
      const err = new Error('사용 가능한 방법론 버전이 없습니다.');
      (err as NodeJS.ErrnoException).code = 'NO_METHODOLOGY_VERSION';
      throw err;
    }

    // A GroveSpec or WeaveDoc runtime is code, and the copy never overwrites a file: a
    // forced install of another version over an installed one would leave a runtime made
    // of two versions. Refused before anything is copied (each has its own upgrade —
    // BS-52, BS-54); the installed version itself may still fill in files that went missing.
    const runtimeMarker = methodology === 'grovespec' ? '.grovespec' : methodology === 'weavedoc' ? '.weavedoc' : null;
    if (runtimeMarker !== null) {
      const installed = await this.installedRuntimeVersion(info.originalPath, runtimeMarker);
      if (installed !== null && installed !== resolvedVersion) {
        const name = methodology === 'grovespec' ? 'GroveSpec' : 'WeaveDoc';
        const err = new Error(`${name} ${installed} is installed in this project; ${resolvedVersion} is not installed over it.`);
        (err as NodeJS.ErrnoException).code = 'METHODOLOGY_VERSION_CONFLICT';
        throw err;
      }
    }

    await this.installMethodology(info.originalPath, methodology, resolvedVersion);

    // Clear a stale methodologyOverride so disk detection reports what was just
    // installed — same rule (and same write-gate: never create a settings file
    // as a side effect) as transitionMethodology step (4). Without this, a
    // forced-'none' override would win over the fresh marker on the next scan
    // and flip the card badge right back (install/transition asymmetry).
    const settings = await this.readProjectSettings(info.originalPath);
    if (settings.methodologyOverride !== undefined) {
      await this.writeProjectSettings(info.originalPath, { methodologyOverride: null });
    }

    // Re-detect AFTER the copy (mirrors transition step 4.5): with `force`, a
    // HIGHER-precedence marker already on disk outranks the just-installed
    // methodology, so stamping the requested value into the DTO would flip-flop
    // against the next scan. `methodology` still echoes what was installed;
    // `project.methodology` carries disk truth — 43.1 invariant keeps the
    // materialized isBmadProject derived from the same value.
    //
    // Enumerated, not just detected (Story 48.3): `info` was read BEFORE the copy
    // and is spread wholesale below, so every marker-derived field it carries is
    // stale here. `detectedMethodologies` is therefore assigned UNCONDITIONALLY —
    // a conditional spread would let the pre-install array survive when the fresh
    // count no longer warrants one. `undefined` is dropped by JSON serialization,
    // so the wire still reads "absent = nothing unusual".
    const finalScan = await scanMethodologyMarkers(info.originalPath);
    const finalAll = finalScan.found;
    const finalMethodology = finalAll[0] ?? 'none';
    return {
      project: {
        ...info,
        methodology: finalMethodology,
        isBmadProject: finalMethodology === 'bmad',
        detectedMethodologies: finalAll.length >= 2 ? finalAll : undefined,
        // Re-derived for the same staleness reason (RU-04.1 #35).
        unreadableMethodologyMarkers:
          finalMethodology === 'none' && finalScan.unreadable.length > 0 ? finalScan.unreadable : undefined,
      },
      methodology,
      installedVersion: resolvedVersion,
    };
  }

  /**
   * The runtime version a project carries (`<marker>/VERSION` — GroveSpec, WeaveDoc), null
   * when none is installed. A file that is there but cannot be read is not "none".
   */
  private async installedRuntimeVersion(projectPath: string, marker: '.grovespec' | '.weavedoc'): Promise<string | null> {
    try {
      return (await fs.readFile(path.join(projectPath, marker, 'VERSION'), 'utf-8')).trim();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? null : '(unreadable)';
    }
  }

  /**
   * @deprecated Use installMethodologyForProject(slug, 'bmad', version, force).
   * Thin alias kept so the existing /setup-bmad controller/tests stay unedited
   * (Story 43.4). Translates the generalized `ALREADY_INSTALLED` back to the
   * legacy `ALREADY_BMAD` so the controller's ALREADY_BMAD→409 mapping still
   * catches the alias path — legacy code translation is isolated here.
   * @param projectSlug Project slug (folder name in ~/.claude/projects/)
   * @param version BMad version to install (defaults to latest)
   * @param force Force setup even if project already has .bmad-core
   * @returns Object with updated ProjectInfo and installed version
   */
  async setupBmadForProject(
    projectSlug: string,
    version?: string,
    force?: boolean
  ): Promise<{ project: ProjectInfo; installedVersion: string }> {
    try {
      const r = await this.installMethodologyForProject(projectSlug, 'bmad', version, force);
      return { project: r.project, installedVersion: r.installedVersion };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ALREADY_INSTALLED') {
        (e as NodeJS.ErrnoException).code = 'ALREADY_BMAD';
      }
      // Pre-epic wire contract (Epic 43 review 4R): this alias reported a
      // missing/unknown version as NO_BMAD_VERSION; the generalized primitive
      // throws NO_METHODOLOGY_VERSION. Translate it back so the legacy
      // controller's NO_BMAD_VERSION mapping stays reachable instead of the
      // error degrading to the generic BMAD_SETUP_ERROR.
      if ((e as NodeJS.ErrnoException).code === 'NO_METHODOLOGY_VERSION') {
        (e as NodeJS.ErrnoException).code = 'NO_BMAD_VERSION';
      }
      throw e;
    }
  }

  /**
   * Delete a project's session data from ~/.claude/projects/
   * Optionally also deletes the actual project files on disk.
   * @param projectSlug Project slug (folder name in ~/.claude/projects/)
   * @param deleteFiles If true, also delete the project directory on disk
   * @param options.beforeRemove runs once the delete is going ahead, right before the first
   *   removal — the caller closes the project's engines there (RU-09.1.1 v2 #30)
   * @returns what was removed (Story 61.4), or null when there was no such project
   */
  async deleteProject(
    projectSlug: string,
    deleteFiles = false,
    options: { beforeRemove?: () => Promise<void> } = {},
  ): Promise<DeleteProjectOutcome | null> {
    if (!projectSlug || projectSlug.includes('..') || projectSlug.includes('/') || projectSlug.includes('\\')) {
      return null;
    }
    // Same per-project mutex as install/transition: a delete racing a transition
    // could otherwise interleave with the archive moves — the transition's mkdir
    // would recreate archive dirs after the delete-time archive removal below,
    // leaving a ghost archive for a project that no longer exists.
    return this.withMethodologyMutationLock(projectSlug, () =>
      this.deleteProjectUnlocked(projectSlug, deleteFiles, options.beforeRemove),
    );
  }

  private async deleteProjectUnlocked(
    projectSlug: string,
    deleteFiles: boolean,
    beforeRemove?: () => Promise<void>,
  ): Promise<DeleteProjectOutcome | null> {
    const projectDir = path.join(this.getClaudeProjectsDir(), projectSlug);

    // Resolve originalPath before deleting session data (needed for file
    // deletion) through the SAME resolution the list/install/transition
    // surfaces use (sessions-index.json with its JSONL fallback): a
    // fallback-discovered project (absent/corrupt index) can be transitioned —
    // so its full delete must be able to find the files (and thus the archive
    // coupling below stays truthful) through the same path. Looked up for a list-only delete
    // too: the slug-named records it keeps are marked as this path's (below).
    let originalPath: string | undefined;
    try {
      originalPath = (await this.resolveProjectInfo(projectSlug))?.originalPath;
    } catch {
      // Can't resolve originalPath — skip file deletion
    }

    try {
      const stat = await fs.stat(projectDir);
      if (!stat.isDirectory()) {
        return null;
      }
    } catch {
      return null;
    }

    // A folder that holds Hammoc itself or its data (a project at the home folder holds
    // ~/.claude, ~/.hammoc, ~/.codex) is not deleted — and so neither is anything else, the
    // relocation's rule (BS-35 AC6, RU-09.1.1 v2 #6). Checked before the first removal.
    if (deleteFiles && originalPath) {
      const held = await protectedRootWithin(originalPath, hammocSelfProtectedRoots());
      if (held) {
        const err = new Error(`the project folder ${originalPath} holds ${held}, which Hammoc runs from or keeps data in`) as NodeJS.ErrnoException & { protectedPath?: string };
        err.code = PROJECT_SELF_PROTECTED;
        err.protectedPath = held;
        throw err;
      }
    }

    // An engine of this project that is still running writes its conversation record as it
    // exits, so it must be gone before the record folder is: one closed later would recreate
    // the folder, and the project would come back to the list (RU-09.1.1 v2 #30).
    await beforeRemove?.();

    // Delete session data — under the session index lock, in line with every sessions-index.json
    // write of this project (the turn-end index writes the stopped turns fire without awaiting,
    // the list's backfill, the codex records, the path backfill): one already queued lands before
    // the folder goes, one fired later runs after it and finds no transcript to index. Removed
    // outside the lock, an index temp file landing while the folder is being emptied failed the
    // delete with ENOTEMPTY (EBUSY on Windows) and left the project (RU-09.1.1 v2 #84).
    await SessionService.runUnderIndexLock(projectSlug, () => fs.rm(projectDir, { recursive: true, force: true }));

    // Delete project files on disk if requested
    let projectFilesDeleted = false;
    let projectFilesError: string | undefined;
    if (deleteFiles && !originalPath) projectFilesError = 'the project folder could not be resolved';
    if (deleteFiles && originalPath) {
      try {
        await fs.rm(originalPath, { recursive: true, force: true });
        projectFilesDeleted = true;
      } catch (err) {
        // Session data already deleted, log but don't fail — the full error for the log, a short
        // reason for the person (RU-09.1.1 v2 #87).
        log.warn(`Failed to delete project files at: ${originalPath}: ${err instanceof Error ? err.message : String(err)}`);
        projectFilesError = fileDeleteReason(err, originalPath);
      }
    }

    // A FULL delete also removes the project's methodology archive
    // (~/.hammoc/methodology-archive/<slug>). The slug is path-derived, so a new
    // project created later at the same path would inherit the deleted project's
    // archive as "restorable" and a transition could resurrect its files — and
    // "delete the files too" should not keep ghost copies outside the project.
    // Gated on the file deletion actually HAPPENING, not on the request alone:
    // after a transition the archive can hold the SOLE copy of the outgoing
    // methodology, so destroying it while the project files survived
    // (unresolvable originalPath, rm failure/lock) would lose that only copy
    // while the project itself lives on. In that case the archive is kept —
    // same rule as an unregister-only delete (deleteFiles=false): files on
    // disk → restore continuity preserved.
    //
    // An archive that is kept stays at the slug marked as this project's path: another path of
    // the same slug (`…/my_app` · `…/my-app`) sets it aside as soon as Hammoc first sees that
    // path, instead of restoring this project's files, and the same path takes it back —
    // restore continuity stays (RU-09.1.1 v2 verify18 #33 · verify20 new-A). Left at the slug, a
    // move of the same path registered again — or of the unregistered folder, with
    // agent-repo-move — carries it to the new slug (verify19 new-A). An archive whose project
    // path is unknown is left unmarked, for the next path that uses the slug.
    const archiveRoot = resolveMethodologyArchiveRoot(projectSlug);
    let methodologyArchiveRemoved = false;
    if (deleteFiles && projectFilesDeleted) {
      try {
        // Another path's archive at the slug is not this delete's to remove; this path's kept
        // anywhere else under the archive root goes too.
        if (originalPath) await removeSlugRecords(archiveRoot, originalPath);
        methodologyArchiveRemoved = true;
      } catch (err) {
        log.warn(
          `Failed to remove methodology archive for deleted project "${projectSlug}": ${String(err)}`,
        );
      }
    } else if (originalPath) {
      await markSlugRecordOwner(archiveRoot, originalPath).catch((err) => {
        log.warn(`Failed to mark the methodology archive of "${projectSlug}" as its path's: ${String(err)}`);
      });
    }

    // Story 62.2: the guarded baseline (~/.hammoc/guarded/<slug>) goes with the files, on the
    // same gate — files that survive keep it, so re-registering the same path keeps the
    // protection (a fresh adoption there would accept whatever the files then hold).
    if (deleteFiles && projectFilesDeleted && originalPath) {
      try {
        await guardedBaselineService.remove(originalPath);
      } catch (err) {
        log.warn(`Failed to remove the guarded baseline for deleted project "${projectSlug}": ${String(err)}`);
      }
    }

    // The turned-off local hooks and MCP servers (~/.claude/local-disabled/<slug>) go with the
    // files, on the same gate: the slug is path-derived, so a project created later at the
    // same path would otherwise inherit them (RU-10.1.2 v2 verify4 new-A). Kept ones are marked
    // as this path's like the archive, and settled the same way (RU-09.1.1 v2 verify18 #33 ·
    // verify19 new-A · verify20 new-A).
    const localBackups = localBackupDir(projectSlug);
    if (deleteFiles && projectFilesDeleted) {
      try {
        if (originalPath) await removeSlugRecords(localBackups, originalPath);
      } catch (err) {
        log.warn(`Failed to remove the local backups for deleted project "${projectSlug}": ${String(err)}`);
      }
    } else if (originalPath) {
      await markSlugRecordOwner(localBackups, originalPath).catch((err) => {
        log.warn(`Failed to mark the local backups of "${projectSlug}" as its path's: ${String(err)}`);
      });
    }

    return {
      sessionDataDir: projectDir,
      deleteFilesRequested: deleteFiles,
      ...(originalPath ? { projectPath: originalPath } : {}),
      projectFilesDeleted,
      ...(projectFilesError ? { projectFilesError } : {}),
      methodologyArchiveRemoved,
    };
  }

  /**
   * Recursively copy directory contents from source to destination
   * Preserves directory structure. Does not overwrite existing files.
   *
   * Every directory written into must resolve (links followed) inside `root` —
   * a project whose `.claude` is a symbolic link or junction to elsewhere would
   * otherwise receive the bundle OUTSIDE the project, where the archive move
   * later refuses to follow and cannot take it back. Such a copy is refused
   * (METHODOLOGY_SETUP_FAILED) rather than written through the link. An
   * existing destination entry of any kind — a dangling link included — is
   * never written over.
   * @param src Source directory path
   * @param dest Destination directory path
   * @param root The tree the copy must stay inside (defaults to `dest`)
   */
  private async copyDirRecursive(src: string, dest: string, root: string = dest): Promise<void> {
    // Bounded (RU-09.1.1 v2 new-A): this runs under the methodology lock, and a recursive
    // mkdir under a project folder that cannot hold children never settles.
    await mkdirStepwise(dest);
    if (await realPathEscapes(dest, root)) {
      const err = new Error(`${dest} resolves outside ${root} (symbolic link) — refusing to write through it`);
      (err as NodeJS.ErrnoException).code = 'METHODOLOGY_SETUP_FAILED';
      throw err;
    }
    const entries = await fs.readdir(src, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        await this.copyDirRecursive(srcPath, destPath, root);
      } else {
        // Do not overwrite existing entries (lstat: a dangling link counts as one)
        const occupied = await fs.lstat(destPath).then(() => true, () => false);
        if (!occupied) {
          await fs.copyFile(srcPath, destPath);
        }
      }
    }
  }

  // ==========================================================================
  // Story 43.5: methodology transition + archive (isolation).
  //
  // A transition MOVES the outgoing methodology's files out of the project into
  // ~/.hammoc/methodology-archive/{slug}/{m}/ (isolation, NOT deletion) so that
  // detectMethodology automatically reports the new state — no override sync
  // needed (stale overrides are cleared to null). The archive is preserved, so a
  // re-transition restores byte-for-byte (AC5). Bringing a methodology back =
  // restore from archive if present, else a fresh 43.4 install. All new surface —
  // no existing 43.1–43.4 symbol is edited.
  // ==========================================================================

  /**
   * Move one file or directory from src to dest (Story 43.5).
   *
   * Fast path is `fs.rename` (atomic, same volume). When the archive sits on a
   * DIFFERENT volume than the project, rename throws `EXDEV`; the fallback copies
   * (reusing `copyDirRecursive` for dirs, `copyFile` for files) then removes the
   * source, so the move still completes cross-volume. The destination parent is
   * created first. Callers guarantee dest does not already exist (archive is fresh;
   * restore skips existing dests), so no overwrite handling is needed here.
   */
  private async moveEntry(srcAbs: string, destAbs: string): Promise<void> {
    await fs.mkdir(path.dirname(destAbs), { recursive: true });
    try {
      await fs.rename(srcAbs, destAbs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      // Cross-device fallback: copy then remove the source. A source that is
      // itself a symbolic link / junction moves AS A LINK, exactly as rename
      // would move it — following it would copy the foreign tree it points at
      // into the archive.
      const own = await fs.lstat(srcAbs);
      if (own.isSymbolicLink()) {
        const target = await fs.readlink(srcAbs);
        const isDir = await fs.stat(srcAbs).then((s) => s.isDirectory(), () => false);
        await fs.symlink(target, destAbs, isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
        await fs.unlink(srcAbs);
        return;
      }
      const stat = own;
      try {
        if (stat.isDirectory()) {
          await this.copyDirRecursive(srcAbs, destAbs);
        } else {
          await fs.copyFile(srcAbs, destAbs);
        }
      } catch (copyErr) {
        // A partial cross-volume copy must not linger at dest: in the archive it
        // would read as real content and make a later restore skip the fresh
        // install. The source is untouched at this point (copy only reads it),
        // so removing dest loses nothing.
        await fs.rm(destAbs, { recursive: true, force: true }).catch(() => {});
        throw copyErr;
      }
      await fs.rm(srcAbs, { recursive: true, force: true });
    }
  }

  /**
   * Archive the given project-relative paths out of the project (Story 43.5).
   *
   * Each `rel` is moved from `<originalPath>/<rel>` to
   * `<methodologyArchiveDir>/<rel>`. Containment guard: a `rel` that resolves
   * outside `originalPath` is rejected (defense in depth — archivePaths originate
   * from the server-built preview, so this should never fire). Non-existent paths
   * are skipped (idempotent). Paths are deduplicated and processed ANCESTOR-FIRST
   * (fewest segments first): when a request names both a directory and one of its
   * descendants, the ancestor's move carries the descendant along and the
   * descendant is then skipped as absent — descendant-first would instead try to
   * rename the ancestor onto an archive dir the descendant's move already
   * created, and fail mid-move. Returns the list of paths actually moved.
   * @throws code ARCHIVE_MOVE_FAILED on a containment violation or move failure.
   */
  async archivePathsForMethodology(
    originalPath: string,
    projectSlug: string,
    methodology: Methodology,
    relativePaths: string[],
  ): Promise<string[]> {
    const { methodologyArchiveDir } = await resolveMethodologyArchivePath(projectSlug, methodology);
    const projectRoot = path.resolve(originalPath);
    const orderedPaths = Array.from(new Set(relativePaths)).sort(
      (a, b) => a.split(/[/\\]/).length - b.split(/[/\\]/).length,
    );
    // Containment guard runs over the WHOLE batch before any side effect: a rel
    // must resolve STRICTLY beneath the project root — the root itself ('' / '.')
    // is rejected too, because "archive the entire project directory" is never a
    // legitimate move (the picker only ever emits top-level names and nested
    // owned paths). Validating up front keeps a rejected request side-effect
    // free; interleaving it with the moves (or the rotation below) would let a
    // bad batch displace the existing archive before failing.
    // `rootPrefix` tolerates a root that already ends with a separator (drive /
    // UNC-share roots resolve to e.g. `D:\`) — naive `+ path.sep` would double
    // it and fail-closed every path for such a project.
    const rootPrefix = projectRoot.endsWith(path.sep) ? projectRoot : projectRoot + path.sep;
    const realRoot = await fs.realpath(projectRoot);
    const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    const resolved: Array<{ rel: string; srcAbs: string }> = [];
    for (const rel of orderedPaths) {
      const srcAbs = path.resolve(originalPath, rel);
      if (!srcAbs.startsWith(rootPrefix)) {
        const err = new Error(`archive path escapes project root: ${rel}`);
        (err as NodeJS.ErrnoException).code = 'ARCHIVE_MOVE_FAILED';
        throw err;
      }
      // The lexical check above cannot see a symlinked INTERMEDIATE directory
      // (path.resolve never touches the filesystem) — re-verify the real parent
      // so a link pointing outside the project cannot smuggle foreign entries
      // into the archive. Only existing sources matter (absent ones are skipped).
      if (existsSync(srcAbs)) {
        const realParent = await fs.realpath(path.dirname(srcAbs));
        if (realParent !== realRoot && !realParent.startsWith(realRootPrefix)) {
          const err = new Error(`archive path escapes project root (symlink): ${rel}`);
          (err as NodeJS.ErrnoException).code = 'ARCHIVE_MOVE_FAILED';
          throw err;
        }
      }
      resolved.push({ rel, srcAbs });
    }
    // A previous archive can collide with the incoming moves (switch → fresh
    // install → switch again: the archive already holds `.bmad-core`), which
    // would hard-fail the rename and permanently block re-archiving. On a real
    // collision, rotate the WHOLE previous archive aside as a timestamped
    // sibling (preserved — the newest few survive, see pruneRotatedArchives) so the canonical dir always holds the
    // LATEST archived snapshot, the one a restore should bring back. Rotation is
    // collision-gated: a partial re-run whose paths merely merge into the
    // existing archive (self-heal) must NOT displace it.
    const collides = resolved.some(
      ({ rel, srcAbs }) => existsSync(srcAbs) && existsSync(path.join(methodologyArchiveDir, rel)),
    );
    let rotatedBakDir: string | null = null;
    if (collides) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      try {
        rotatedBakDir = `${methodologyArchiveDir}.bak-${stamp}`;
        await fs.rename(methodologyArchiveDir, rotatedBakDir);
      } catch (err) {
        const wrapped = new Error(`failed to rotate previous archive: ${(err as Error).message}`);
        (wrapped as NodeJS.ErrnoException).code = 'ARCHIVE_MOVE_FAILED';
        throw wrapped;
      }
    }
    const moved: Array<{ rel: string; srcAbs: string; destAbs: string }> = [];
    for (const { rel, srcAbs } of resolved) {
      if (!existsSync(srcAbs)) continue; // idempotent — nothing to move
      const destAbs = path.join(methodologyArchiveDir, rel);
      try {
        await this.moveEntry(srcAbs, destAbs);
      } catch (err) {
        // Best-effort rollback (reverse order) so a mid-batch failure — e.g. a
        // Windows lock on a later entry — leaves the project WHOLE instead of
        // half-archived. Without it the detection marker may already be gone,
        // re-detection reports 'none', and the regular transition flow can never
        // re-archive the leftovers. Rollback failures are logged, the original
        // error still surfaces.
        for (const m of [...moved].reverse()) {
          try {
            await this.moveEntry(m.destAbs, m.srcAbs);
          } catch (rollbackErr) {
            log.warn(
              `archive rollback failed for "${m.rel}" (project ${projectSlug}): ${String(rollbackErr)}`,
            );
          }
        }
        // The rollback restored the PROJECT, but the archive side can be left
        // wrong two ways (Epic 43 review 4R): (a) the moves' mkdir scaffolding
        // (empty parent dirs) survives and would read as archive content;
        // (b) when a collision rotated the previous snapshot aside, the
        // canonical dir must return to that snapshot — otherwise the latest
        // restorable archive is stranded at a .bak name the restore flow never
        // reads. Prune the scaffolding, then un-rotate if the canonical dir is
        // clear; a rollback failure that left real content blocks the rename
        // (both dirs stay on disk, warned — data loss 0 either way).
        await this.pruneEmptyDirTree(methodologyArchiveDir);
        if (rotatedBakDir) {
          if (!existsSync(methodologyArchiveDir)) {
            try {
              await fs.rename(rotatedBakDir, methodologyArchiveDir);
            } catch (unrotateErr) {
              log.warn(
                `failed to un-rotate previous archive back to "${methodologyArchiveDir}": ${String(unrotateErr)}`,
              );
            }
          } else {
            log.warn(
              `previous archive remains rotated aside at "${rotatedBakDir}" (canonical dir not empty after rollback)`,
            );
          }
        }
        const wrapped = new Error(`failed to archive ${rel}: ${(err as Error).message}`);
        (wrapped as NodeJS.ErrnoException).code = 'ARCHIVE_MOVE_FAILED';
        throw wrapped;
      }
      moved.push({ rel, srcAbs, destAbs });
    }
    // Only once the batch has landed: a rolled-back batch un-rotates, and the
    // snapshots it would have pruned are still the ones a restore falls back to.
    if (rotatedBakDir) await this.pruneRotatedArchives(methodologyArchiveDir);
    return moved.map((m) => m.rel);
  }

  /**
   * Keep the newest {@link ROTATED_ARCHIVE_RETENTION} rotated snapshots of one
   * methodology archive and delete the older ones. Only real directories whose
   * name is exactly `<archive>.bak-<rotation stamp>` are candidates — a link
   * with that name is neither followed nor removed, and nothing else in the
   * archive root is touched. The stamp is an ISO time, so name order is age
   * order. A failure here is logged, never thrown: the archive itself succeeded.
   */
  private async pruneRotatedArchives(methodologyArchiveDir: string): Promise<void> {
    const parent = path.dirname(methodologyArchiveDir);
    const prefix = `${path.basename(methodologyArchiveDir)}.bak-`;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(parent, { withFileTypes: true });
    } catch (err) {
      log.warn(`failed to list rotated archives in "${parent}": ${String(err)}`);
      return;
    }
    const stale = entries
      .filter(
        (e) =>
          e.isDirectory() &&
          e.name.startsWith(prefix) &&
          ROTATED_ARCHIVE_STAMP.test(e.name.slice(prefix.length)),
      )
      .map((e) => e.name)
      .sort()
      .reverse()
      .slice(ROTATED_ARCHIVE_RETENTION);
    for (const name of stale) {
      try {
        await fs.rm(path.join(parent, name), { recursive: true, force: true });
      } catch (err) {
        log.warn(`failed to remove old rotated archive "${path.join(parent, name)}": ${String(err)}`);
      }
    }
  }

  /**
   * Remove `dir` when it consists solely of (nested) EMPTY directories, pruning
   * bottom-up. Any subtree containing a file survives untouched (the non-recursive
   * rmdir refuses non-empty dirs); a missing dir is a no-op. Used to clear the
   * mkdir scaffolding a rolled-back archive batch leaves behind, which would
   * otherwise read as archive content.
   */
  private async pruneEmptyDirTree(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await this.pruneEmptyDirTree(path.join(dir, entry.name));
      }
    }
    await fs.rmdir(dir).catch(() => {
      /* non-empty (real content) or already gone — leave it. */
    });
  }

  /**
   * True when `dir` (recursively) contains at least one non-directory entry.
   * Empty scaffolding — nested empty dirs, e.g. parents left by a rolled-back
   * archive batch — is NOT content: treating it as restorable made a transition
   * "restore" nothing and skip the fresh install it actually needed.
   */
  private async dirHasFileContent(dir: string): Promise<boolean> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return false;
    for (const entry of entries) {
      if (!entry.isDirectory()) return true;
      if (await this.dirHasFileContent(path.join(dir, entry.name))) return true;
    }
    return false;
  }

  /**
   * Restore a methodology's archived files back into the project (Story 43.5).
   *
   * Structurally SYMMETRIC with archive: the archive tree is walked to the LEAF and
   * every file is moved back to its mirror `<originalPath>/<relpath>`, creating
   * parent dirs as needed. A collision is resolved at FILE granularity (the user's
   * current file wins, the archived copy is kept), NOT at the top-level directory —
   * so a nested owned path such as bmad's `.claude/commands/BMad` is restored even
   * though the project keeps its own shared `.claude/` ancestor. Emptied archive
   * subtrees are pruned on the way back up. Returns `true` when the archive held
   * at least one real FILE (restore attempted), `false` when there was nothing to
   * restore — absent dir OR empty-scaffolding-only — so the caller falls back to
   * a fresh 43.4 install.
   */
  async restoreMethodologyFromArchive(
    originalPath: string,
    projectSlug: string,
    methodology: Methodology,
  ): Promise<boolean> {
    const { methodologyArchiveDir } = await resolveMethodologyArchivePath(projectSlug, methodology);
    // FILE-content check, not a bare readdir: an archive holding only empty
    // scaffolding dirs (left by a rolled-back batch) has nothing to restore —
    // returning true for it would make the transition skip the fresh install
    // and land the project with NO methodology files at all.
    if (!(await this.dirHasFileContent(methodologyArchiveDir))) return false;

    const emptied = await this.restoreArchiveSubtree(
      methodologyArchiveDir,
      originalPath,
      methodology,
    );
    // Remove the archive dir when nothing was skipped (per-file collisions may remain).
    if (emptied) {
      await fs.rmdir(methodologyArchiveDir).catch(() => {
        /* ENOTEMPTY/ENOENT — a skipped entry remains; leave it in place. */
      });
    }
    return true;
  }

  /**
   * Recursively move every file under `archiveDir` back to its mirror under
   * `projectDir` (Story 43.5, ARCH-001 fix). An entry whose destination does NOT
   * exist is moved whole (file or subtree, atomic rename). When a destination
   * DIRECTORY already exists the walk DESCENDS and merges per file; a colliding
   * FILE is left in the archive with a warning (data loss 0 — user file wins).
   * Emptied archive subdirectories are removed on the way back up.
   * @returns true when `archiveDir` is empty after the walk (safe for the caller to rmdir).
   */
  private async restoreArchiveSubtree(
    archiveDir: string,
    projectDir: string,
    methodology: Methodology,
  ): Promise<boolean> {
    const entries = await fs.readdir(archiveDir, { withFileTypes: true });
    let emptied = true;
    for (const entry of entries) {
      const srcAbs = path.join(archiveDir, entry.name);
      const destAbs = path.join(projectDir, entry.name);
      if (!existsSync(destAbs)) {
        // No collision — move the whole entry (file or subtree) back atomically.
        await this.moveEntry(srcAbs, destAbs);
        continue;
      }
      // Descend-and-merge applies only when BOTH sides are directories. A TYPE
      // collision (archived dir vs a user FILE of the same name, or vice versa)
      // resolves like a file collision — the user's entry wins, the archived
      // subtree is kept — instead of descending into a non-directory and dying
      // mid-restore on mkdir/ENOTDIR.
      // lstat: a symbolic link / junction in the project is the user's entry,
      // never a directory to descend into — following it would restore the
      // archive's files outside the project.
      const destIsDirectory = await fs
        .lstat(destAbs)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (entry.isDirectory() && destIsDirectory) {
        // Shared ancestor kept in the project — descend and merge per file.
        const childEmptied = await this.restoreArchiveSubtree(srcAbs, destAbs, methodology);
        if (childEmptied) {
          await fs.rmdir(srcAbs).catch(() => {
            /* residual entry remains — leave the archive subdir in place. */
          });
        } else {
          emptied = false;
        }
      } else {
        // File or type collision — the user's current entry wins; keep the archived copy.
        log.warn(
          `Skipping restore of "${entry.name}" into "${projectDir}" for methodology "${methodology}" — destination exists (kept archived, user entry wins)`,
        );
        emptied = false;
      }
    }
    return emptied;
  }

  /**
   * Whether a methodology currently has archived FILES for this project
   * (Story 43.5) — the transition preview's `targetInArchive` flag. `'none'` and
   * unregistered methodologies are never archived (returns false without
   * throwing). Empty scaffolding dirs do not count — this must agree with
   * `restoreMethodologyFromArchive`'s decision, or the transition pre-resolves
   * no install version and then restores nothing. With `originalPath`, the archive counts only
   * when the slug holds this path's — Hammoc settled it when it first saw the path, so another
   * path's has been set aside and this path's own is back (RU-09.1.1 v2 verify20 new-A).
   */
  async isMethodologyArchived(projectSlug: string, methodology: Methodology, originalPath?: string): Promise<boolean> {
    try {
      const { archiveRoot, methodologyArchiveDir } = await resolveMethodologyArchivePath(projectSlug, methodology);
      if (originalPath && (await slugRecordHolder(archiveRoot, originalPath)) !== 'mine') return false;
      return await this.dirHasFileContent(methodologyArchiveDir);
    } catch {
      return false;
    }
  }

  /**
   * Make the archive at the slug this project's before a transition uses it — the settle the
   * project's first read did, again (`settleSlugRecord`). Run under the methodology lock. An
   * archive whose owner record cannot be read is neither restored, nor set aside, nor written
   * into: the transition is refused before any file moves, until the record is restored or
   * repaired (RU-09.1.1 v2 verify20 — one rule for the three slug-named records).
   */
  private async claimMethodologyArchive(projectSlug: string, originalPath: string): Promise<void> {
    const archiveRoot = resolveMethodologyArchiveRoot(projectSlug);
    // While an unfinished move holds the archive no transition runs — on the moving project's
    // side too: it would archive into, or restore from, the folder at its own slug instead of the
    // one the journal keeps, and the files would be lost or left behind when the undo finishes
    // (RU-09.1.1 v2 verify32, owner answer 28 ⓑ). Finishing the undo lifts it.
    if (await slugRecordHold(archiveRoot, originalPath)) throw relocationUnfinishedError(originalPath);
    let outcome: Awaited<ReturnType<typeof settleSlugRecord>>;
    try {
      outcome = await settleSlugRecord(archiveRoot, originalPath);
    } catch (err) {
      log.warn(`could not settle the methodology archive of ${originalPath}: ${String(err)}`);
      return;
    }
    if (outcome === 'reclaimed') log.info(`the methodology archive of ${originalPath} kept elsewhere is back`);
    if (outcome === 'unknown') {
      throw new Error(`the owner record of the methodology archive ${archiveRoot} cannot be read — restore or repair ${path.join(archiveRoot, 'owner.json')} before a transition`);
    }
    // A hold that began since (the check above) — the same refusal (RU-09.1.1 v2 #34 · verify29).
    if (outcome === 'held') throw relocationUnfinishedError(originalPath);
  }

  /**
   * List a directory's immediate entries (name + isDirectory) for the transition
   * picker (Story 43.5). Inlined rather than reusing fileSystemService.listDirectory
   * to keep projectService free of the file-watcher import chain (that chain pulls
   * the engine/chat modules, which the fs-mocked projectService tests do not stub).
   * Unreadable entries (e.g. broken symlinks) are skipped.
   */
  private async listTopLevelEntries(dir: string): Promise<{ name: string; isDirectory: boolean }[]> {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const out: { name: string; isDirectory: boolean }[] = [];
    for (const name of names) {
      try {
        const stat = await fs.stat(path.join(dir, name));
        out.push({ name, isDirectory: stat.isDirectory() });
      } catch {
        // Skip entries that can't be stat'd.
      }
    }
    return out;
  }

  /**
   * Build the file-picker preview for a methodology transition (Story 43.5).
   *
   * Entries = the project's top-level entries MERGED with the active methodology's
   * owned paths that exist (e.g. the nested `.claude/commands/BMad` subtree, which
   * a top-level listing would not surface on its own). Each entry's
   * `methodologyOwned` drives the default action (owned → archive, shared → keep);
   * shared trees (`docs/`, `.git/`, `node_modules/`, `.hammoc/`) are never owned so
   * they default to keep automatically.
   *
   * Guards mirror transitionMethodology and are OVERRIDE-AWARE (Epic 43 review
   * 4R): the dialog derives its target choices from the EFFECTIVE methodology
   * (manual override > disk, what the badge shows), so a guard comparing the
   * target against disk-active alone dead-ended every project whose override
   * diverges from disk (43.1 AC4 manual assignment) with a 400. "Nothing to do"
   * (NO_ACTIVE_METHODOLOGY) now requires none across target AND disk AND
   * effective; a target is "already current" (INVALID_TRANSITION_TARGET) only
   * when it equals BOTH disk and effective — when the two disagree, the
   * transition is meaningful (it re-aligns disk and clears the override). The
   * archive mechanics stay DISK-driven regardless: entries/ownership classify
   * against what is physically present. Preview accepts `'none'` as a target so
   * the "switch to None" flow can show its picker, and accepts active === 'none'
   * so the round-trip return leg (restore/fresh-install into a none project) can
   * show its restore-vs-install hint — entries then all default to keep since
   * 'none' owns nothing.
   */
  async buildTransitionPreview(
    projectSlug: string,
    targetMethodology: Methodology,
  ): Promise<MethodologyTransitionPreview> {
    const info = await this.resolveProjectInfo(projectSlug);
    if (!info) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }

    const active = await detectMethodology(info.originalPath);
    const effective = await resolveMethodology(
      info.originalPath,
      await this.readProjectSettings(info.originalPath),
    );
    if (active === 'none' && effective === 'none' && targetMethodology === 'none') {
      const err = new Error('전환할 활성 방법론이 없습니다.');
      (err as NodeJS.ErrnoException).code = 'NO_ACTIVE_METHODOLOGY';
      throw err;
    }
    if (
      (targetMethodology === active && targetMethodology === effective) ||
      (targetMethodology !== 'none' && !getMethodologyBundleDir(targetMethodology))
    ) {
      const err = new Error('전환 대상 방법론이 올바르지 않습니다.');
      (err as NodeJS.ErrnoException).code = 'INVALID_TRANSITION_TARGET';
      throw err;
    }
    // Same home-folder refusal as the transition (1.4), so the picker is not offered for a
    // switch the transition will refuse.
    if (targetMethodology !== 'none') await this.refuseMethodologyAtHome(info.originalPath);

    const ownedPaths = getMethodologyOwnedPaths(active);
    const listing = await this.listTopLevelEntries(info.originalPath);

    const entries: MethodologyTransitionEntry[] = [];
    const seen = new Set<string>();
    for (const e of listing) {
      seen.add(e.name);
      const owned = isMethodologyOwnedPath(e.name, ownedPaths);
      entries.push({
        relativePath: e.name,
        isDirectory: e.isDirectory,
        methodologyOwned: owned,
        defaultAction: owned ? 'archive' : 'keep',
      });
    }
    // Merge nested owned paths a top-level listing didn't surface (e.g.
    // `.claude/commands/BMad`). A GLOB owned path (`.claude/skills/<m>-*`,
    // skill-based methodologies) is expanded against the disk into concrete
    // entries: the archive primitive only ever moves concrete picker paths, so
    // an unexpanded glob would keep the skill subtrees out of the picker and
    // strand them in the project after a transition (AC3 — active methodology's
    // skills only). Registry convention: only the LAST segment carries the
    // wildcard, so the parent is a literal directory to enumerate.
    for (const p of ownedPaths) {
      if (p.includes('*')) {
        const norm = p.replace(/\\/g, '/');
        const lastSlash = norm.lastIndexOf('/');
        const parentRel = lastSlash === -1 ? '' : norm.slice(0, lastSlash);
        if (parentRel.includes('*')) continue; // out of convention — classification only
        const names = await fs
          .readdir(path.join(info.originalPath, parentRel))
          .catch(() => [] as string[]);
        for (const name of names) {
          const rel = parentRel ? `${parentRel}/${name}` : name;
          if (!isMethodologyOwnedPath(rel, [norm])) continue;
          if (seen.has(rel)) continue;
          seen.add(rel);
          const stat = await fs.stat(path.join(info.originalPath, rel)).catch(() => null);
          if (!stat) continue;
          entries.push({
            relativePath: rel,
            isDirectory: stat.isDirectory(),
            methodologyOwned: true,
            defaultAction: 'archive',
          });
        }
        continue;
      }
      if (seen.has(p)) continue;
      const abs = path.join(info.originalPath, p);
      if (!existsSync(abs)) continue;
      // TOCTOU guard: the entry can vanish between existsSync and stat (e.g. a
      // concurrent cleanup) — skip it instead of failing the whole preview.
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat) continue;
      entries.push({
        relativePath: p,
        isDirectory: stat.isDirectory(),
        methodologyOwned: true,
        defaultAction: 'archive',
      });
    }

    const targetInArchive =
      targetMethodology !== 'none'
        ? await this.isMethodologyArchived(projectSlug, targetMethodology, info.originalPath)
        : false;

    return { activeMethodology: active, targetMethodology, entries, targetInArchive };
  }

  /**
   * Transition a project from its active methodology to another (Story 43.5).
   *
   * Order: (1) resolve + guard (target must differ and be 'none' or registered;
   * a none→none call is the only "nothing to do" rejection) → (1.5) for a fresh
   * install, resolve the bundle version BEFORE touching any file (fail fast — a
   * failed transition must never strand the project without its outgoing
   * methodology) → (2) archive the outgoing files out of the project (skipped
   * when from is 'none' — nothing is owned) → (3) unless target is 'none',
   * restore it from archive if present, else fresh 43.4 install → (4) clear the
   * stale methodologyOverride (disk detection is now the single truth) →
   * (5) update the CLAUDE.md / AGENTS.md managed section (secondary) → (6) return the
   * coherent DTO.
   *
   * from === 'none' is a VALID starting point: it is the return leg of the
   * bmad→none→bmad round trip (AC5 reversibility) — the target is restored from
   * its archive when one exists, else fresh-installed. Distinct from
   * installMethodologyForProject (43.4): that is the plain "install into an
   * empty project" path (ALREADY_INSTALLED single-active gate, no archive
   * awareness); THIS is the archive-aware switch flow. Do not merge them.
   *
   * Graceful boundary (AC5): archive runs before install, so if a fresh install
   * still fails post-archive (racy bundle removal) the archived files are
   * PRESERVED and a re-transition restores them — no data loss.
   *
   * Serialized per project (withMethodologyMutationLock): two concurrent
   * transitions would otherwise interleave archive moves with the collision
   * rotation. Under the lock the loser re-runs its guards against the winner's
   * disk state and is rejected cleanly (target === from → 400).
   */
  async transitionMethodology(
    projectSlug: string,
    targetMethodology: Methodology,
    version: string | undefined,
    archivePaths: string[],
  ): Promise<TransitionMethodologyResponse> {
    return this.withMethodologyMutationLock(projectSlug, () =>
      this.transitionMethodologyUnlocked(projectSlug, targetMethodology, version, archivePaths),
    );
  }

  /**
   * Per-project mutex for methodology mutations (install / transition). The
   * gate promise resolves in `finally` (never rejects), so a failing operation
   * cannot poison the next waiter's `await`.
   */
  private methodologyMutationLocks = new Map<string, Promise<void>>();

  private async withMethodologyMutationLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    return this.withKeyedLock(this.methodologyMutationLocks, slug, fn);
  }

  /**
   * Story BS-35 (AC11): take a project's methodology mutation lock from outside and keep
   * it until the returned release is called — the relocation waits here for an install or
   * transition already running to finish, then holds the lock for the whole move. New
   * requests are refused earlier by the relocation's write block, so nothing queues
   * behind it for long.
   */
  async holdMethodologyMutationLock(slug: string): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    void this.withMethodologyMutationLock(slug, async () => {
      acquired();
      await held;
    });
    await ready;
    return release;
  }

  /**
   * Generic keyed FIFO mutex: queues `fn` behind the key's previous holder.
   * The gate resolves in `finally` (never rejects), so a failing operation
   * cannot poison the next waiter; the Map entry is removed when the finishing
   * gate is still the latest (no leak under contention).
   */
  private async withKeyedLock<T>(
    locks: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    locks.set(key, gate);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (locks.get(key) === gate) {
        locks.delete(key);
      }
    }
  }

  private async transitionMethodologyUnlocked(
    projectSlug: string,
    targetMethodology: Methodology,
    version: string | undefined,
    archivePaths: string[],
  ): Promise<TransitionMethodologyResponse> {
    const info = await this.resolveProjectInfo(projectSlug);
    if (!info) {
      const err = new Error('프로젝트를 찾을 수 없습니다.');
      (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
      throw err;
    }
    await this.claimMethodologyArchive(projectSlug, info.originalPath);

    // Guards are override-aware and MUST mirror buildTransitionPreview (Epic 43
    // review 4R — see its doc comment): `from` (disk) drives the archive
    // mechanics, `effective` (override > disk, what the badge shows) joins the
    // guards so an override-divergent project is not dead-ended with a 400. When
    // they disagree, the transition's job includes re-aligning disk with the
    // user's pick and clearing the override (step 4).
    const from = await detectMethodology(info.originalPath);
    const effective = await resolveMethodology(
      info.originalPath,
      await this.readProjectSettings(info.originalPath),
    );
    if (from === 'none' && effective === 'none' && targetMethodology === 'none') {
      // Nothing to archive AND nothing to bring in (not even an override to drop).
      const err = new Error('전환할 활성 방법론이 없습니다.');
      (err as NodeJS.ErrnoException).code = 'NO_ACTIVE_METHODOLOGY';
      throw err;
    }
    if (
      (targetMethodology === from && targetMethodology === effective) ||
      (targetMethodology !== 'none' && !getMethodologyBundleDir(targetMethodology))
    ) {
      const err = new Error('전환 대상 방법론이 올바르지 않습니다.');
      (err as NodeJS.ErrnoException).code = 'INVALID_TRANSITION_TARGET';
      throw err;
    }
    // (1.4) A project at the user's home takes no methodology (RU-04.1 v2 verify13 new-A) —
    // refused BEFORE any file moves: refused later, at the install, the outgoing methodology
    // would already be archived and the project stranded at 'none'; and the archive restore
    // below writes without going through the bundle copy. 'none' stays open: it is how a
    // methodology already at the home is taken away. Mirrored by buildTransitionPreview.
    if (targetMethodology !== 'none') await this.refuseMethodologyAtHome(info.originalPath);

    // (1.5) Fail fast: when the target will need a FRESH install (no archive to
    // restore), resolve its bundle version now — a missing version must surface
    // as NO_METHODOLOGY_VERSION before any file is moved, so the project is left
    // untouched instead of stranded at 'none' with its methodology archived.
    // (Version guard replicated from installMethodologyForProject; we do NOT
    // reuse that function — its ALREADY_INSTALLED gate is for plain installs.)
    let pendingInstallVersion: string | null = null;
    if (
      targetMethodology !== 'none' &&
      !(await this.isMethodologyArchived(projectSlug, targetMethodology))
    ) {
      // Membership check, not just truthiness: an EXPLICIT version that is not a
      // real bundle (typo / traversal attempt) must also fail here, before any
      // file moves — otherwise it would only surface inside installMethodology
      // AFTER the outgoing methodology was already archived.
      const available = await this.getMethodologyVersions(targetMethodology);
      const resolvedVersion = version ?? available[0];
      if (!resolvedVersion || !available.includes(resolvedVersion)) {
        const err = new Error('사용 가능한 방법론 버전이 없습니다.');
        (err as NodeJS.ErrnoException).code = 'NO_METHODOLOGY_VERSION';
        throw err;
      }
      pendingInstallVersion = resolvedVersion;
    }

    // (2) Isolate the outgoing methodology's files out of the project. Skipped
    // when from is 'none' — nothing is methodology-owned and 'none' has no
    // archive directory of its own.
    const archivedPaths =
      from === 'none'
        ? []
        : await this.archivePathsForMethodology(
            info.originalPath,
            projectSlug,
            from,
            archivePaths,
          );

    // (3) Bring the target in (unless archiving to 'none'): restore from archive
    // if present, else fresh 43.4 install.
    let restoredFromArchive = false;
    let installedVersion: string | null = null;
    if (targetMethodology !== 'none') {
      restoredFromArchive = await this.restoreMethodologyFromArchive(
        info.originalPath,
        projectSlug,
        targetMethodology,
      );
      if (!restoredFromArchive) {
        // Normally pre-resolved at (1.5); re-resolve only for the pathological
        // race where the archive emptied between the pre-check and the restore.
        const resolvedVersion =
          pendingInstallVersion ||
          version ||
          (await this.getMethodologyVersions(targetMethodology))[0];
        if (!resolvedVersion) {
          const err = new Error('사용 가능한 방법론 버전이 없습니다.');
          (err as NodeJS.ErrnoException).code = 'NO_METHODOLOGY_VERSION';
          throw err;
        }
        await this.installMethodology(info.originalPath, targetMethodology, resolvedVersion);
        installedVersion = resolvedVersion;
      }
    }

    // (4) Clear any stale override — disk detection is now the single truth.
    // Write-gated: a project WITHOUT an override must not gain a `.hammoc/`
    // settings file as a transition side effect.
    const settings = await this.readProjectSettings(info.originalPath);
    if (settings.methodologyOverride !== undefined) {
      await this.writeProjectSettings(info.originalPath, { methodologyOverride: null });
    }

    // (4.5) Re-detect AFTER the moves: disk truth, not the requested target. The
    // two normally coincide, but the picker lets the user KEEP the outgoing
    // marker (AC1 free adjustment) — detection precedence then still reports the
    // old methodology, and claiming the target here would flip-flop the UI on the
    // next scan and stamp a false claim into CLAUDE.md.
    //
    // Enumerated, not just detected (Story 48.3): `info` was read BEFORE the
    // moves and is spread wholesale below, so a pre-transition marker list would
    // ride out with it — and this is precisely the operation the user ran TO
    // clear that warning. Assigned UNCONDITIONALLY for that reason: a conditional
    // spread would leave the stale array in place exactly when the count dropped
    // back to one. `undefined` is dropped by JSON serialization, so the wire
    // still reads "absent = nothing unusual".
    const finalScan = await scanMethodologyMarkers(info.originalPath);
    const finalAll = finalScan.found;
    const finalMethodology = finalAll[0] ?? 'none';

    // (5) Secondary: reflect the EFFECTIVE methodology in the managed section of
    // CLAUDE.md (and AGENTS.md, the file Codex reads, when it carries one).
    await this.updateMethodologyClaudeMdSection(info.originalPath, finalMethodology);

    // (6) Coherent DTO — methodology (disk truth), its materialized isBmadProject,
    // and the marker list all come from the SAME post-transition enumeration;
    // from/to echo the requested operation.
    return {
      project: {
        ...info,
        methodology: finalMethodology,
        isBmadProject: finalMethodology === 'bmad',
        detectedMethodologies: finalAll.length >= 2 ? finalAll : undefined,
        // Re-derived for the same staleness reason (RU-04.1 #35).
        unreadableMethodologyMarkers:
          finalMethodology === 'none' && finalScan.unreadable.length > 0 ? finalScan.unreadable : undefined,
      },
      fromMethodology: from,
      toMethodology: targetMethodology,
      archivedPaths,
      restoredFromArchive,
      installedVersion,
    };
  }

  /**
   * Reflect the active methodology in the project CLAUDE.md's managed
   * `## Methodology` section (Story 43.5 — SECONDARY to the physical archive).
   *
   * Replaces (or, for `'none'`, removes) only that one H2 section; the file's
   * preamble (H1 title / intro) and every other section are preserved verbatim.
   * Does NOT create CLAUDE.md when absent (non-invasive — the physical archive is
   * the primary single-active guarantee). Idempotent: re-running with the same
   * methodology yields identical content.
   *
   * AGENTS.md (what Codex reads) gets the same treatment, but only when it
   * already carries the managed section — Hammoc never adds one there, it only
   * keeps an existing one from going stale (ISSUE-158).
   */
  async updateMethodologyClaudeMdSection(
    originalPath: string,
    methodology: Methodology,
  ): Promise<void> {
    await this.updateMethodologySectionInFile(path.resolve(originalPath, 'CLAUDE.md'), methodology, false);
    await this.updateMethodologySectionInFile(path.resolve(originalPath, 'AGENTS.md'), methodology, true);
  }

  /**
   * Read-modify-write under the per-file queue the CLAUDE.md panel and the MCP CLAUDE.md
   * tools save through (SR-C v2 #16): a save landing between this read and write would
   * otherwise be written away with the old text, neither side seeing an error.
   */
  private updateMethodologySectionInFile(
    filePath: string,
    methodology: Methodology,
    onlyIfManaged: boolean,
  ): Promise<void> {
    return withFileLock(filePath, () => this.updateMethodologySectionLocked(filePath, methodology, onlyIfManaged));
  }

  private async updateMethodologySectionLocked(
    filePath: string,
    methodology: Methodology,
    onlyIfManaged: boolean,
  ): Promise<void> {
    if (!existsSync(filePath)) return; // never create — secondary/non-invasive
    const raw = await fs.readFile(filePath, 'utf-8');
    // A UTF-8 BOM survives fs.readFile as U+FEFF and would glue itself to the
    // first line — a managed section sitting on line 1 then no longer matches
    // the heading pattern and a duplicate section accumulates on every switch.
    // Process without the BOM, re-prepend it on write (byte-shape preserved).
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
    const body = bom ? raw.slice(1) : raw;
    const withoutManaged = this.stripManagedMethodologySection(body);
    // The strip only LF-normalizes when it finds nothing — an unchanged result
    // means the file carries no managed section.
    if (onlyIfManaged && withoutManaged === body.replace(/\r\n/g, '\n')) return;
    const next =
      bom +
      (methodology === 'none'
        ? appendMarkdownSections(withoutManaged, [])
        : appendMarkdownSections(this.closeTrailingFence(withoutManaged), [
            { heading: '## Methodology', body: this.buildMethodologyClaudeMdBody(methodology) },
          ]));
    // Compare against the LF-normalized original: when nothing logically changed
    // (e.g. removing an absent section from a CRLF file), leave the file — and its
    // line endings — untouched instead of rewriting it LF-normalized.
    if (next !== raw.replace(/\r\n/g, '\n')) {
      await fs.writeFile(filePath, next, 'utf-8');
    }
  }

  /**
   * Remove the managed `## Methodology` H2 section from CLAUDE.md content,
   * preserving the preamble and all other sections verbatim (Story 43.5).
   * Fence-aware (a `## Methodology` inside a code fence is not a heading), matching
   * splitMarkdownByH2's boundary rules. Output is LF-normalized.
   */
  private stripManagedMethodologySection(raw: string): string {
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const out: string[] = [];
    // Shared fence tracker (advanceFenceState): open-run length is remembered
    // and a close requires the same char with >= that length, so a ``` line
    // inside a ```` block cannot desync the state — a desync HERE deletes user
    // content (the skip would swallow lines to EOF).
    const fence = createFenceState();
    let skipping = false;
    // Lines dropped since a fence opened INSIDE the managed region. The body
    // Hammoc writes has no fence, so such a block is user content; if it never
    // closes, nothing after it can end the skip and the drop would run to EOF —
    // deleting every user section below, with no backup. Those lines come back.
    let heldSinceOpen: string[] | null = null;
    for (const line of lines) {
      const wasOpen = fence.char !== null;
      if (advanceFenceState(fence, line)) {
        if (!skipping) out.push(line);
        else heldSinceOpen = wasOpen ? null : [line];
        continue;
      }
      if (skipping && heldSinceOpen !== null) {
        heldSinceOpen.push(line);
        continue;
      }
      // CommonMark allows up to 3 leading spaces before an ATX heading — both
      // patterns tolerate them, or an indented user heading right after the
      // managed section would fail to terminate the skip and be swallowed.
      if (fence.char === null && /^ {0,3}#{1,6}\s+\S/.test(line)) {
        if (/^ {0,3}##\s+Methodology\s*$/.test(line)) {
          skipping = true; // drop this managed section (heading + body)
          continue;
        }
        // ANY other heading (H1..H6) ends the managed region. The managed body
        // Hammoc writes is a single heading-less paragraph, so a following
        // heading of any level is user content — ending only on H2 would
        // silently swallow a user's `# Appendix` / `### Note` added after the
        // managed section (which always sits at EOF).
        skipping = false;
        out.push(line);
        continue;
      }
      if (!skipping) out.push(line);
    }
    if (heldSinceOpen !== null) out.push(...heldSinceOpen);
    return out.join('\n');
  }

  /**
   * The managed section is appended at EOF. A document that ends inside an
   * unclosed fence (the user's own, or one #31's strip handed back) would take
   * the appended heading as code — the next switch's strip could not find it
   * and a new section would pile up on every switch. Close that fence first;
   * render-neutral, since an unclosed fence already runs to the end.
   */
  private closeTrailingFence(content: string): string {
    const fence = createFenceState();
    for (const line of content.split('\n')) advanceFenceState(fence, line);
    if (fence.char === null) return content;
    const sep = content.endsWith('\n') ? '' : '\n';
    return `${content}${sep}${fence.char.repeat(fence.len)}\n`;
  }

  /** Static, brand-free body for the managed CLAUDE.md `## Methodology` section (Story 43.5). */
  private buildMethodologyClaudeMdBody(methodology: Methodology): string {
    return (
      `This project follows the \`${methodology}\` development methodology. ` +
      `Its methodology-specific files live in the project and are switched via Hammoc ` +
      `(inactive methodologies are archived under ~/.hammoc/methodology-archive). ` +
      `This section is managed by Hammoc — edits here are replaced on a methodology switch.`
    );
  }
}

// Singleton export - consistent with authService pattern
export const projectService = new ProjectService();
// A request for a project's old name before any list was read scans once (#90).
setLegacySlugScan(() => projectService.scanProjects());
