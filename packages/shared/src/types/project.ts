/**
 * Project Types
 * Types for project list API
 * [Source: Story 3.1 - Task 1]
 * [Extended: Story 3.6 - Task 1: New Project Creation types]
 * [Extended: Story 10.3 - Task 1: Project settings overrides]
 */

import type { PermissionMode, EngineMode, EngineProvider, CodexApprovalPolicy, CodexSandboxPolicy, ThinkingEffort } from './sdk.js';
import type { BoardConfig } from './board.js';
import type { RunnerInterjectionCause } from './scriptRunner.js';
import type { HammocToolSelection, HammocToolBundleId, ResolvedHammocTools } from '../constants/hammocToolBundles.js';

/**
 * Development methodology detected for (or manually assigned to) a project.
 *
 * First-class discriminator (Epic 43) that replaces the single `isBmadProject`
 * boolean: a project follows at most one methodology at a time, or `'none'`.
 *
 * Extensible — a consumer epic adds a new methodology by appending one value
 * here and one row to the server-side detection registry
 * (`methodologyRegistry.ts`). No other change is required to carry the enum
 * through scanning, settings, and the wire.
 */
export type Methodology = 'bmad' | 'grovespec' | 'weavedoc' | 'none';

/**
 * Project information returned by the API
 */
export interface ProjectInfo {
  /** Original project path (e.g., /Users/user/my-project) */
  originalPath: string;
  /** Project hash/slug (folder name in ~/.claude/projects/) */
  projectSlug: string;
  /** Number of sessions in this project */
  sessionCount: number;
  /** ISO 8601 formatted last modified date */
  lastModified: string;
  /** First-class methodology discriminator (Epic 43) — detected from disk markers or a manual override */
  methodology: Methodology;
  /**
   * @deprecated Derived from `methodology === 'bmad'`. Retained as a materialized
   * field for backward compatibility with existing consumers; removed gradually in Epic 43.
   */
  isBmadProject: boolean;
  /**
   * Every methodology marker found on disk (Story 48.3), so a project carrying
   * more than one can say so instead of silently showing only the winner.
   *
   * - Carried ONLY when 2 or more markers exist. Absence means "nothing
   *   unusual" (a single marker, or none) — the same restraint `detectedMethodology`
   *   uses for `'none'`, and what keeps every consumer's check a single
   *   truthiness test and every existing mock/fixture valid unedited.
   * - Order is registry registration order = detection precedence, so `[0]` is
   *   what disk detection considers active.
   * - Sourced from disk markers, so it can diverge from `methodology`, which
   *   applies override precedence (a manual override wins over detection).
   *
   * The install and transition responses re-enumerate AFTER the files move, so a
   * consumer may refresh its view from the response alone.
   */
  detectedMethodologies?: Methodology[];
  /**
   * Methodologies whose marker directory could not be checked — the check
   * failed for a reason other than "absent" (permission, I/O). Carried only
   * when `methodology` resolved to `'none'`, so "no methodology" is never shown
   * (nor an install offered) for a project whose methodology folder is merely
   * unreadable (RU-04.1 #35). Absence means every marker was readable.
   */
  unreadableMethodologyMarkers?: Methodology[];
  /** Whether this project is hidden (from .hammoc/settings.json) */
  hidden?: boolean;
  /** Whether this project is pinned to the top of the list (from .hammoc/settings.json) */
  pinned?: boolean;
  /**
   * Story 60.1: set only on the representative agent's residence
   * (`~/.hammoc/representative`). The residence stays in the project scan so
   * every slug lookup keeps working; the surfaces that LIST projects for the
   * user (project list, dashboard, hammoc_project_list, pickers) drop it.
   */
  isRepresentativeResidence?: true;
  /**
   * RU-09.1.1 v2 #90 — GET /api/projects only: the names this project's records went by before
   * Hammoc named folders like the engine (1.9.0's POSIX name without the leading `-`, a long
   * path's full name, a link spelling's), when no other project goes by them. An address or a
   * bookmark under one of them is this project's. A 1.9.0 screen still holding one finds the
   * project by a hidden copy listed under that name; a screen that knows this field drops
   * every item whose slug another item lists here.
   */
  legacySlugs?: string[];
}

/**
 * Response for POST /api/representative/open (Story 60.1).
 * Opening creates the residence on first use; later opens only look it up.
 */
export interface RepresentativeOpenResponse {
  projectSlug: string;
  projectPath: string;
  /** Most recently active representative conversation (pins ignored, empty sessions skipped), or null. */
  latestSessionId: string | null;
  /** True when this call registered the residence. */
  created: boolean;
}

/**
 * The representative row's one-line summary (Story 60.5) — GET
 * /api/representative/summary and the `representative:summary` event. Counted
 * from memory with hammoc_overview's classification; no model call.
 * Story 63.2: `representative:summary` doubles as the change signal of the
 * Hami news list — a screen showing the list re-reads it on that event.
 */
export interface RepresentativeSummary {
  /** Approval / question cards waiting for a person, every project. */
  decisions: number;
  /** Run trees still executing + conversations with a turn in progress that no run holds. */
  inProgress: number;
  /** Story 63.2: every unread Hami news item, the ones the list cap left out included
   * (= the list's `items.length + omitted`). */
  unread: number;
  /** The `hamiReply` items among `unread` — the project list's Hami card badges them
   * apart from the other notifications. Absent from older servers. */
  hamiReplies?: number;
  /** The conversations of `inProgress` (a turn in progress, no run holding it) split by
   * project — keyed by the server's slug comparison key (lower-cased on a Windows server).
   * The screens pick Hami's share to show it working; the server judges no residence
   * here (Epic 66 decision 14). Absent from older servers. */
  conversationsByProject?: Record<string, number>;
  /** BS-47: `decisions` split by project (projects with none are absent). */
  decisionsByProject?: Record<string, number>;
  /** RU-03.2.2 v2 #16: `decisions` split by conversation — `sessionId` → its project and
   * count. Always present from a server that counts it (`{}` when none wait), so a screen
   * can tell "none" from an older server that sends no split. A screen leaves the cards of
   * the conversation it is showing out of its new-news bubble. */
  decisionsBySession?: Record<string, { projectSlug: string; count: number }>;
  /** 2026-10-21: what Hami's runs page lists (`GET /api/runner/runs`) — run
   * trees executing, and the stops a person resumes split into pauses and
   * errors. Absent from a server that does not count them. */
  runs?: { running: number; paused: number; errors: number };
  /** The item with the latest event among the three groups; absent when all are 0. */
  latest?: {
    kind: 'decision' | 'inProgress' | 'unread';
    projectSlug: string;
    /** Run display name, or the conversation's first prompt (folded, cut to 120 chars). */
    title?: string;
    /** Event time, epoch ms. */
    at: number;
  };
}

/** Story 63.2: how a news conversation's last turn ended (`unknown` = not recorded). */
export type RepresentativeNewsOutcome = 'success' | 'error' | 'timeout' | 'aborted' | 'unknown';

/**
 * Story 63.2: one Hami news item — something a person has not seen yet.
 *   · conversation — a conversation turn that ended while no screen viewed it;
 *   · hamiReply    — the same, in the representative's residence;
 *   · runEnded     — a completed / aborted root run;
 *   · runStopped   — a paused / error-paused run (members too).
 */
export interface RepresentativeNewsItem {
  /** Stable id — the read request names it. */
  id: string;
  kind: 'conversation' | 'hamiReply' | 'runEnded' | 'runStopped';
  projectSlug: string;
  /** Conversation: session name → first prompt. Run: its display name. */
  title?: string;
  /** Run items: the project's folder name — the name a screen shows when its project
   * list does not have the project. Absent when the root does not resolve, and from
   * older servers (RU-03.2.2 v2 #29). */
  projectName?: string;
  /** Item time, epoch ms (turn end / run end / stop) — the read request echoes it. */
  at: number;
  /** Conversation items. */
  sessionId?: string;
  outcome?: RepresentativeNewsOutcome;
  /** Run items. */
  instanceId?: string;
  state?: string;
  /** runStopped: why it stopped (the run's `stateReason`) — the screens tell a stop
   * someone meant from an error stop by it (RU-03.2.2 v2 #21). Absent from older servers. */
  stateReason?: string;
}

/** Story 63.2: GET /api/representative/news. */
export interface RepresentativeNewsList {
  /** Errors and stops first, then the rest; newest first inside each group. */
  items: RepresentativeNewsItem[];
  /** Items the cap left out (still unread). */
  omitted: number;
  /** The server time the list was computed at (epoch ms) — "mark all read" sends it as `upTo`. */
  asOf: number;
}

/** Story 63.2: GET /api/representative/news/preview?id=… — never marks anything read. */
export interface RepresentativeNewsPreview {
  id: string;
  /** The last answer, the error card's text, the run's final value or stop reason. */
  text?: string;
  /** The run's last log line (run items). */
  lastLog?: string;
  /** A stopped run an interjection holds (RU-05.2 v2 #22) — as its runner row says it
   * (`RunnerInstanceRow.interjectionHeld`). */
  interjectionHeld?: true;
  /** What holds it, titles filled — present only with `interjectionHeld` and when known. */
  interjection?: RunnerInterjectionCause;
  /** True when `text` was cut at the preview cap. */
  truncated: boolean;
}

/** Story 63.2: POST /api/representative/news/read — the items as the screen saw them, or all up to a list's `asOf`. */
export type RepresentativeNewsReadRequest =
  | { items: Array<{ id: string; at: number }> }
  | { all: true; upTo: number };

/** Story 63.2: which items were marked read and which were refused (newer than seen, or gone). */
export interface RepresentativeNewsReadResponse {
  read: string[];
  refused: string[];
}

/** Story 63.5: POST /api/representative/conversations — a person hands Hami a new job from the side tab. */
export interface RepresentativeStartConversationRequest {
  /** What the person wrote (with the `@` reference line when chips were picked). */
  content: string;
}

/** Story 63.5: the new Hami conversation, started in the background (no screen joins it). */
export interface RepresentativeStartConversationResponse {
  projectSlug: string;
  sessionId: string;
  /** True when this request registered the residence. */
  created: boolean;
}

/**
 * BS-47: the representative's one permission choice, common to both engines.
 * Stored as each engine's own project-settings override, in its own vocabulary
 * (Epic 41 — never mixed): Claude's permission mode, Codex's approval × sandbox.
 */
export type RepresentativePermission = 'auto' | 'bypass';

export const REPRESENTATIVE_PERMISSION_SETTINGS: Record<
  RepresentativePermission,
  Required<Pick<ProjectSettings, 'permissionModeOverride' | 'codexApprovalPolicyOverride' | 'codexSandboxPolicyOverride'>>
> = {
  auto: { permissionModeOverride: 'auto', codexApprovalPolicyOverride: 'auto', codexSandboxPolicyOverride: 'workspace-write' },
  bypass: { permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access' },
};

/** Bypass only when every engine holds the Bypass pair; anything else reads as Auto. */
export function resolveRepresentativePermission(
  settings: Pick<ProjectSettings, 'permissionModeOverride' | 'codexApprovalPolicyOverride' | 'codexSandboxPolicyOverride'>,
): RepresentativePermission {
  const bypass = REPRESENTATIVE_PERMISSION_SETTINGS.bypass;
  return settings.permissionModeOverride === bypass.permissionModeOverride
    && settings.codexApprovalPolicyOverride === bypass.codexApprovalPolicyOverride
    && settings.codexSandboxPolicyOverride === bypass.codexSandboxPolicyOverride
    ? 'bypass'
    : 'auto';
}

/**
 * Project-level settings stored in <project>/.hammoc/settings.json
 */
/** Dashboard loop runner iteration cap when the project sets none (every methodology). */
export const DEFAULT_METHODOLOGY_LOOP_MAX = 100;
/** Accepted bounds (inclusive) for every `*LoopMax` project setting. */
export const METHODOLOGY_LOOP_MAX_RANGE = { min: 1, max: 1000 } as const;
/** The per-methodology loop cap settings — one key per methodology with a loop card. */
export const METHODOLOGY_LOOP_MAX_KEYS = ['bmadLoopMax', 'grovespecLoopMax'] as const;
export type MethodologyLoopMaxKey = (typeof METHODOLOGY_LOOP_MAX_KEYS)[number];
/**
 * Accepted bounds (inclusive) for the Codex concurrent sub-agent limit — the
 * global `codexMaxAgentThreads` preference and the project
 * `codexMaxAgentThreadsOverride`. Passed to codex as
 * `agents.max_concurrent_threads_per_session` (the orchestrating agent is not counted).
 */
export const CODEX_MAX_AGENT_THREADS_RANGE = { min: 1, max: 16 } as const;

export interface ProjectSettings {
  hidden?: boolean;
  /** Pinned to the top of the project list */
  pinned?: boolean;
  /** undefined = use global, '' = CLI default, 'model-id' = specific model */
  modelOverride?: string;
  /** Claude thinking effort for new Claude sessions (BS-46). undefined = use global defaultEffort */
  effortOverride?: ThinkingEffort;
  /**
   * BS-46: when a person's turn fails for a limit or an engine error before any
   * tool ran, send the same message to a new conversation on the other engine.
   * undefined = off.
   */
  engineFallback?: boolean;
  /** undefined = use global */
  permissionModeOverride?: PermissionMode;
  /** undefined = use the global engine preference (Epic 33) */
  engineModeOverride?: EngineMode;
  /** Default engine provider for NEW sessions in this project (Story 44.2). undefined = use global */
  providerOverride?: EngineProvider;
  // ── Codex runtime default overrides (Story 44.3 + BS-31) — all five: undefined = use
  // global. There is NO '' sentinel on these axes (unlike modelOverride's
  // Claude-only "'' = CLI default"): absence is the only "unset" state, and the
  // API boundary rejects '' with 400 (SM Decision 7 — a project cannot force
  // "config default" over a set global; clear the global instead).
  /** Codex model for new codex sessions. undefined = use global */
  codexModelOverride?: string;
  /** Codex reasoning effort (open vocabulary, BS-13). undefined = use global */
  codexEffortOverride?: string;
  /** Codex service tier (open catalog vocabulary, BS-31). undefined = use global */
  codexServiceTierOverride?: string;
  /** Codex approval policy. undefined = use global */
  codexApprovalPolicyOverride?: CodexApprovalPolicy;
  /** Codex sandbox policy. undefined = use global */
  codexSandboxPolicyOverride?: CodexSandboxPolicy;
  /** Codex concurrent sub-agent limit (integer in CODEX_MAX_AGENT_THREADS_RANGE). undefined = use global */
  codexMaxAgentThreadsOverride?: number;
  /** Manual methodology assignment (Epic 43). undefined = use disk detection; wins over detection when set. */
  methodologyOverride?: Methodology;
  /** Iteration cap of the BMad dashboard loop runner. undefined = DEFAULT_METHODOLOGY_LOOP_MAX. */
  bmadLoopMax?: number;
  /**
   * Iteration cap of the GroveSpec dashboard loop runner — one value for both
   * the ask and the auto run. undefined = DEFAULT_METHODOLOGY_LOOP_MAX.
   */
  grovespecLoopMax?: number;
  /** Custom board column configuration */
  boardConfig?: BoardConfig;
  /** Manual card arrangement per column (columnId → ordered item ids, top→bottom). Used by the board's custom sort mode. */
  boardCardOrder?: Record<string, string[]>;
  /** The overview's harness onboarding banner was dismissed for this project (Story BS-29). undefined = not dismissed */
  harnessOnboardingDismissed?: boolean;
  /**
   * Signature of the pending Codex hook set when the overview's Codex hook
   * approval notice was hidden (Story BS-40). The notice returns once the
   * pending set differs. undefined = never hidden
   */
  codexHookNoticeDismissed?: string;
  /**
   * Hammoc built-in tool bundles for this project's sessions (Story 61.2). undefined = use the
   * global `hammocToolsDefault` (then `standard`). A malformed value falls through the same way.
   */
  hammocToolsOverride?: HammocToolSelection;
}

/**
 * Story 62.2: the project-settings fields that can widen permission or run code (Epic 62
 * decision 1). A hand edit to one of these — any write that did not go through Hammoc's own
 * save — is not used until a person accepts it on the screen that shows the value; until then
 * the last accepted value stands. Every other field is used as written.
 */
export const PROTECTED_PROJECT_SETTINGS_KEYS = [
  'permissionModeOverride',
  'codexApprovalPolicyOverride',
  'codexSandboxPolicyOverride',
  'engineFallback',
  'hammocToolsOverride',
] as const;
export type ProtectedProjectSettingsKey = (typeof PROTECTED_PROJECT_SETTINGS_KEYS)[number];

/** One field's change made outside Hammoc, waiting for a person (Story 62.2). */
export interface ExternalSettingChange<T> {
  /** The value found in the file; `null` = the field was removed there. */
  value: T | null;
  /** ISO 8601 — when Hammoc first saw it. */
  detectedAt: string;
}

/** Story 62.2: per protected field, the change waiting for a person. */
export type ProjectSettingsExternalChanges = {
  [K in ProtectedProjectSettingsKey]?: ExternalSettingChange<NonNullable<ProjectSettings[K]>>;
};

/** POST /api/projects/:projectSlug/settings/external-change (Story 62.2). */
export interface ProjectSettingsExternalChangeRequest {
  /** accept = the file's value becomes the setting; discard = the file goes back to the setting. */
  action: 'accept' | 'discard';
  /** The fields this screen shows — the others keep waiting. */
  keys: ProtectedProjectSettingsKey[];
  /**
   * Per field in `keys`, the waiting value the screen showed (`null` = shown as removed).
   * The answer is refused (409) when the file changed again since — a person accepts only
   * what they saw.
   */
  expected: Partial<Record<ProtectedProjectSettingsKey, unknown>>;
}

/**
 * GET / POST /api/projects/:projectSlug/sessions/:sessionId/permission-external-change
 * (Story 62.2): the conversation's remembered permission mode and the hand edit waiting for
 * a person, if any.
 */
export interface SessionPermissionExternalChangeResponse {
  /** The remembered mode in use (absent = nothing remembered). */
  mode?: PermissionMode;
  pending: ExternalSettingChange<PermissionMode> | null;
  /**
   * RU-09.1.1 v2 #7: the record of the accepted modes cannot be read or is broken — `mode` is the
   * narrower of the file's and the project default, and nothing is listed as waiting.
   */
  recordUnreadable?: true;
  /**
   * RU-09.1.1 v2 #71: with the flag above — the record is not used because an unfinished move
   * of the project holds it (undone or settled from the project list, not restored from a backup).
   */
  recordHeldByMove?: true;
}

/** POST /api/projects/:projectSlug/sessions/:sessionId/permission-external-change body (Story 62.2). */
export interface SessionPermissionExternalChangeRequest {
  action: 'accept' | 'discard';
  /** The waiting mode the screen showed (`null` = shown as removed); a different one is refused (409). */
  expected: PermissionMode | null;
}

/**
 * Request for PATCH /api/projects/:projectSlug/settings
 * null = clear override (use global), undefined = no change
 */
export interface UpdateProjectSettingsRequest {
  hidden?: boolean;
  pinned?: boolean;
  modelOverride?: string | null;
  /** null = clear override (use global). One of THINKING_EFFORTS, else 400 (BS-46). */
  effortOverride?: ThinkingEffort | null;
  /** null = clear (off). Anything but boolean/null is rejected 400 (BS-46). */
  engineFallback?: boolean | null;
  permissionModeOverride?: PermissionMode | null;
  /** null = clear override (use global) */
  engineModeOverride?: EngineMode | null;
  /** null = clear override (use global default provider) */
  providerOverride?: EngineProvider | null;
  /** null = clear override (use global). '' is rejected 400 (Story 44.3 — absence is the only "unset"). */
  codexModelOverride?: string | null;
  /** null = clear override (use global). '' is rejected 400 (Story 44.3). */
  codexEffortOverride?: string | null;
  /** null = clear override (use global). '' is rejected 400 (BS-31, same as codexEffortOverride). */
  codexServiceTierOverride?: string | null;
  /** null = clear override (use global) */
  codexApprovalPolicyOverride?: CodexApprovalPolicy | null;
  /** null = clear override (use global) */
  codexSandboxPolicyOverride?: CodexSandboxPolicy | null;
  /** null = clear override (use global). An integer in CODEX_MAX_AGENT_THREADS_RANGE, else 400. */
  codexMaxAgentThreadsOverride?: number | null;
  /** null = clear override (use disk detection) */
  methodologyOverride?: Methodology | null;
  /** null = back to DEFAULT_METHODOLOGY_LOOP_MAX. An integer in METHODOLOGY_LOOP_MAX_RANGE, else 400. */
  bmadLoopMax?: number | null;
  /** null = back to DEFAULT_METHODOLOGY_LOOP_MAX. An integer in METHODOLOGY_LOOP_MAX_RANGE, else 400. */
  grovespecLoopMax?: number | null;
  /** null = reset to default board config */
  boardConfig?: BoardConfig | null;
  /** null = clear the saved custom card arrangement */
  boardCardOrder?: Record<string, string[]> | null;
  /** null = clear (banner shows again). Anything but boolean/null is rejected 400. */
  harnessOnboardingDismissed?: boolean | null;
  /** null = clear (notice shows again). A string of at most 128 chars, else 400. */
  codexHookNoticeDismissed?: string | null;
  /** null = clear (use the global default). Not one of the four selection shapes → 400 (Story 61.2). */
  hammocToolsOverride?: HammocToolSelection | null;
}

/**
 * Response for GET /api/projects/:projectSlug/settings
 * Includes effective values after merging with global preferences
 */
export interface ProjectSettingsApiResponse extends ProjectSettings {
  /** Effective model after merging with global preferences */
  effectiveModel: string;
  /**
   * The model the Claude engine runs a turn at when no model is sent (`effectiveModel` is ''):
   * named by the engine's environment or settings (`ANTHROPIC_MODEL` → settings `model` →
   * `ANTHROPIC_DEFAULT_MODEL`). ABSENT = the pinned engine's own default (RU-03.3 v2 verify14 #33).
   */
  engineDefaultModel?: string;
  /** Effective Claude effort: effortOverride ?? global defaultEffort ?? ABSENT (= engine default) (BS-46) */
  effectiveEffort?: ThinkingEffort;
  /** Effective permission mode after merging with global preferences */
  effectivePermissionMode: PermissionMode;
  /** Effective engine mode after merging project override with the global preference (Epic 33) */
  effectiveEngineMode: EngineMode;
  /** Effective default provider for new sessions: providerOverride ?? global defaultProvider ?? 'claude' (Story 44.2) */
  effectiveProvider: EngineProvider;
  /**
   * Effective codex model: codexModelOverride ?? global codexDefaultModel ?? ABSENT
   * (Story 44.3). Absence means "Codex config default" — it is never reified as ''.
   */
  effectiveCodexModel?: string;
  /** Effective codex reasoning effort — same chain/absence semantics as effectiveCodexModel (Story 44.3). */
  effectiveCodexEffort?: string;
  /** Effective codex service tier — same chain/absence semantics as effectiveCodexModel (BS-31). */
  effectiveCodexServiceTier?: string;
  /** Effective codex approval policy: override ?? global ?? DEFAULT_CODEX_APPROVAL_POLICY (Story 44.3). */
  effectiveCodexApprovalPolicy: CodexApprovalPolicy;
  /** Effective codex sandbox policy: override ?? global ?? DEFAULT_CODEX_SANDBOX_POLICY (Story 44.3). */
  effectiveCodexSandboxPolicy: CodexSandboxPolicy;
  /** Effective codex sub-agent limit: override ?? global codexMaxAgentThreads ?? ABSENT (= Codex config / built-in default). */
  effectiveCodexMaxAgentThreads?: number;
  /** Effective methodology after applying override precedence: override ?? disk detection ?? 'none' (Epic 43) */
  effectiveMethodology: Methodology;
  /** Effective Hammoc tool bundles: hammocToolsOverride → global hammocToolsDefault → standard (Story 61.2). */
  effectiveHammocTools: ResolvedHammocTools;
  /** Tool counts per bundle, from the server ledger and grade roster (Story 61.2). */
  hammocToolCatalog: HammocToolCatalog;
  /** Which fields have project-level overrides (for UI indicator) */
  _overrides: string[];
  /**
   * Story 62.2: protected fields changed in the file outside Hammoc and not yet accepted.
   * The fields above already hold the last accepted values. Absent = nothing waiting.
   */
  externalChanges?: ProjectSettingsExternalChanges;
  /**
   * RU-09.1.1 v2 #7: the record of the accepted protected values (`~/.hammoc/guarded`) cannot be
   * read or is broken. The protected fields above are then the narrower of the file's value and
   * the global one, and no change is listed as waiting. Absent = the record is fine.
   */
  guardedRecordUnreadable?: true;
  /**
   * RU-09.1.1 v2 #71: with the flag above — the record is not used because an unfinished move
   * of the project holds it (undone or settled from the project list, not restored from a backup).
   */
  guardedRecordHeldByMove?: true;
}

/** Story 61.2: how many Hammoc tools each bundle holds — the card's tool counts. */
export interface HammocToolCatalog {
  bundles: Record<HammocToolBundleId, { toolCount: number; irreversibleCount: number }>;
  totalTools: number;
}

/**
 * Response for GET /api/projects
 */
export interface ProjectListResponse {
  projects: ProjectInfo[];
}

/**
 * Project error codes and messages
 */
export const PROJECT_ERRORS = {
  SCAN_ERROR: {
    code: 'PROJECT_SCAN_ERROR',
    message: '프로젝트 목록을 가져오는 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  DIR_NOT_FOUND: {
    code: 'PROJECTS_DIR_NOT_FOUND',
    message: 'Claude projects 디렉토리가 없습니다.',
    httpStatus: 200, // Return empty array (AC 6)
  },
  PERMISSION_DENIED: {
    code: 'PERMISSION_DENIED',
    message: '디렉토리 접근 권한이 없습니다.',
    httpStatus: 500,
  },
  INVALID_SESSION_INDEX: {
    code: 'INVALID_SESSION_INDEX',
    message: 'sessions-index.json 파일 형식이 올바르지 않습니다.',
    httpStatus: 500,
  },
  // Story 3.6 - Project Creation Error Codes
  PATH_NOT_FOUND: {
    code: 'PATH_NOT_FOUND',
    message: '지정한 경로가 존재하지 않습니다.',
    httpStatus: 400,
  },
  PATH_NOT_DIRECTORY: {
    code: 'PATH_NOT_DIRECTORY',
    message: '지정한 경로가 디렉토리가 아닙니다.',
    httpStatus: 400,
  },
  INVALID_PATH_FORMAT: {
    code: 'INVALID_PATH_FORMAT',
    message: '경로 형식이 올바르지 않습니다.',
    httpStatus: 400,
  },
  BMAD_SETUP_FAILED: {
    code: 'BMAD_SETUP_FAILED',
    message: 'BMad 설정 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  ALREADY_BMAD: {
    code: 'ALREADY_BMAD',
    message: '이미 BMad가 설정된 프로젝트입니다. 재설정하려면 force 옵션을 사용하세요.',
    httpStatus: 409,
  },
  // Story 43.4 - methodology-agnostic install error codes. Static fallback
  // messages only; the user-facing text goes out via req.t('project.error.*')
  // (server i18n) — do not add runtime interpolation to these constants.
  METHODOLOGY_SETUP_FAILED: {
    code: 'METHODOLOGY_SETUP_FAILED',
    message: '방법론 설치 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  NO_METHODOLOGY_VERSION: {
    code: 'NO_METHODOLOGY_VERSION',
    message: '사용 가능한 방법론 버전이 없습니다.',
    httpStatus: 500,
  },
  ALREADY_INSTALLED: {
    code: 'ALREADY_INSTALLED',
    message: '이미 방법론이 설치된 프로젝트입니다. 재설치하려면 force 옵션을 사용하세요.',
    httpStatus: 409,
  },
  // A forced GroveSpec install over another installed GroveSpec version (the copy
  // never overwrites, so the runtime would be made of two versions).
  METHODOLOGY_VERSION_CONFLICT: {
    code: 'METHODOLOGY_VERSION_CONFLICT',
    message: '다른 버전의 GroveSpec이 이미 설치되어 있어 그 위에 설치하지 않았습니다.',
    httpStatus: 409,
  },
  PROJECT_ALREADY_EXISTS: {
    code: 'PROJECT_ALREADY_EXISTS',
    message: '이미 등록된 프로젝트입니다.',
    httpStatus: 409,
  },
  // Story 43.5 - methodology transition + archive error codes. Same shape as the
  // 43.4 install codes: static Korean fallback only, no runtime interpolation —
  // the user-facing text goes out via req.t('project.error.*') (server i18n),
  // and methodology-name interpolation lives in the client (methodologyPresentation).
  METHODOLOGY_TRANSITION_FAILED: {
    code: 'METHODOLOGY_TRANSITION_FAILED',
    message: '방법론 전환 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  ARCHIVE_MOVE_FAILED: {
    code: 'ARCHIVE_MOVE_FAILED',
    message: '방법론 파일을 격리(archive)하는 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  INVALID_TRANSITION_TARGET: {
    code: 'INVALID_TRANSITION_TARGET',
    message: '전환 대상 방법론이 올바르지 않습니다.',
    httpStatus: 400,
  },
  NO_ACTIVE_METHODOLOGY: {
    code: 'NO_ACTIVE_METHODOLOGY',
    message: '전환할 활성 방법론이 없습니다.',
    httpStatus: 400,
  },
} as const;

/**
 * Request for POST /api/projects
 * [Source: Story 3.6 - Task 1]
 * [Extended: Story 43.4 - methodology-agnostic install]
 */
export interface CreateProjectRequest {
  /** Absolute path to the project directory */
  path: string;
  /**
   * Methodology to install into the new project (Epic 43, Story 43.4) — the
   * general path that supersedes the BMad-only `setupBmad` boolean.
   *
   * Precedence in `createProject`: when defined it wins — `'none'` means
   * "install nothing" (explicit picker choice), any other value installs that
   * methodology. When `undefined`, the service falls back to the legacy
   * `setupBmad` boolean; with that unset too nothing is installed (Story 65.7
   * Q50 — silence never picks a methodology).
   */
  methodology?: Methodology;
  /** Methodology bundle version to install (e.g., "4.44.3"). Defaults to the latest available for the chosen methodology. */
  methodologyVersion?: string;
  /**
   * @deprecated Use `methodology`. When `methodology` is unset the service falls
   * back to `setupBmad === true ? 'bmad' : 'none'` — only an explicit `true`
   * installs BMad; leaving both fields out installs nothing (Story 65.7 Q50).
   */
  setupBmad?: boolean;
  /** @deprecated Use `methodologyVersion`. BMad method version to install (e.g., "4.44.3"). */
  bmadVersion?: string;
}

/**
 * @deprecated Use MethodologyBundlesResponse (Story 43.4). Kept for the legacy
 * GET /api/projects/bmad-versions alias.
 * Response for GET /api/projects/bmad-versions
 */
export interface BmadVersionsResponse {
  /** Available BMad method versions, sorted descending (latest first) */
  versions: string[];
}

/**
 * A methodology paired with the bundle versions installable for it
 * (Epic 43, Story 43.4). The picker's data source — only methodologies with at
 * least one real bundle on the server appear here.
 */
export interface MethodologyBundle {
  methodology: Methodology;
  /** Available bundle versions, sorted descending (latest first). */
  versions: string[];
}

/**
 * Response for GET /api/projects/methodology-bundles (Epic 43, Story 43.4).
 * Lists every installable methodology (those with a bundle present on disk).
 */
export interface MethodologyBundlesResponse {
  bundles: MethodologyBundle[];
}

/**
 * @deprecated Use SetupMethodologyRequest (Story 43.4). Kept for the legacy
 * POST /api/projects/:projectSlug/setup-bmad alias.
 * Request for POST /api/projects/:projectSlug/setup-bmad
 * [Source: Story 9.1 - Task 1]
 */
export interface SetupBmadRequest {
  /** BMad method version to install (e.g., "4.44.3"). Defaults to latest. */
  bmadVersion?: string;
  /** Force setup even if project already has .bmad-core (default: false) */
  force?: boolean;
}

/**
 * @deprecated Use SetupMethodologyResponse (Story 43.4). Kept for the legacy
 * setup-bmad alias — for the bmad case `project.isBmadProject` is still true.
 * Response for POST /api/projects/:projectSlug/setup-bmad
 * [Source: Story 9.1 - Task 1]
 */
export interface SetupBmadResponse {
  /** Updated project info with isBmadProject = true */
  project: ProjectInfo;
  /** BMad version that was installed */
  installedVersion: string;
}

/**
 * Request for POST /api/projects/:projectSlug/setup-methodology (Epic 43, Story 43.4).
 * Generalizes SetupBmadRequest to any installable methodology.
 */
export interface SetupMethodologyRequest {
  /** Methodology to install into the existing project. */
  methodology: Methodology;
  /** Bundle version to install. Defaults to the latest for the methodology. */
  version?: string;
  /** Force install even if the project already has an active methodology (default: false). */
  force?: boolean;
}

/**
 * Response for POST /api/projects/:projectSlug/setup-methodology (Epic 43, Story 43.4).
 */
export interface SetupMethodologyResponse {
  /** Updated project info; its `methodology` reflects the just-installed one. */
  project: ProjectInfo;
  /** The methodology that was installed. */
  methodology: Methodology;
  /** The bundle version that was installed. */
  installedVersion: string;
}

/**
 * One row the methodology-transition file picker renders (Epic 43, Story 43.5).
 *
 * Entries are the project's top-level directory entries PLUS any methodology-owned
 * paths flagged explicitly — NOT a full recursive tree (the move unit is a path the
 * user selects). `methodologyOwned` drives the default: owned paths default to
 * `archive` (move out), shared docs default to `keep` (stay in the project). The
 * user freely overrides; the final archive set is whatever the user unchecks.
 */
export interface MethodologyTransitionEntry {
  /** Project-relative path (e.g. `.bmad-core`, `docs`). */
  relativePath: string;
  isDirectory: boolean;
  /** True when the active methodology owns this path (marker dir / slash-command subtree). */
  methodologyOwned: boolean;
  /** Suggested default: owned → 'archive', shared → 'keep'. User may override. */
  defaultAction: 'archive' | 'keep';
}

/**
 * Response for GET /api/projects/:projectSlug/methodology-transition/preview
 * (Epic 43, Story 43.5). The picker's data source.
 */
export interface MethodologyTransitionPreview {
  /** The currently active (from) methodology detected on disk. */
  activeMethodology: Methodology;
  /** The methodology being switched to. */
  targetMethodology: Methodology;
  /** Top-level + explicitly-flagged methodology-owned entries for the picker. */
  entries: MethodologyTransitionEntry[];
  /** True when the target methodology already has archived files to restore. */
  targetInArchive: boolean;
}

/**
 * Request for POST /api/projects/:projectSlug/transition-methodology
 * (Epic 43, Story 43.5).
 */
export interface TransitionMethodologyRequest {
  /** Methodology to switch to. `'none'` means archive-only (isolate the active methodology). */
  targetMethodology: Methodology;
  /** Bundle version to install when the target is not in archive (new init). Defaults to latest. */
  version?: string;
  /** Relative paths the user UNCHECKED (= to archive out of the project). */
  archivePaths: string[];
}

/**
 * Response for POST /api/projects/:projectSlug/transition-methodology
 * (Epic 43, Story 43.5).
 */
export interface TransitionMethodologyResponse {
  /** Updated project info; its `methodology` carries the POST-transition DISK truth (normally the target, but the picker lets the user keep the outgoing marker). */
  project: ProjectInfo;
  /** The methodology that was active ON DISK before the transition. */
  fromMethodology: Methodology;
  /** The methodology the transition was ASKED to switch to — read `project.methodology` for what detection now reports. */
  toMethodology: Methodology;
  /** Relative paths actually moved to the archive. */
  archivedPaths: string[];
  /** True when the target was restored from a prior archive (vs. freshly installed). */
  restoredFromArchive: boolean;
  /** Version installed on fresh init; `null` on restore or when target is `'none'`. */
  installedVersion: string | null;
}

/**
 * Response for POST /api/projects
 * [Source: Story 3.6 - Task 1]
 */
export interface CreateProjectResponse {
  /** Created or existing project info */
  project: ProjectInfo;
  /** True if project already existed */
  isExisting: boolean;
  /**
   * Localized message when the project was created but the methodology install
   * failed (partial success). Filled by the CONTROLLER from
   * `bmadSetupErrorCode` via req.t — the service layer is locale-less and must
   * not bake user-facing strings into the DTO. Field name kept for wire compat.
   */
  bmadSetupError?: string;
  /**
   * Stable code for the create-time methodology install failure. Set by the
   * service; the controller translates it into `bmadSetupError`. Rides a
   * success (200/201) response, so it never passes the error-path handlers.
   */
  bmadSetupErrorCode?: 'NO_METHODOLOGY_VERSION' | 'METHODOLOGY_SETUP_FAILED' | 'METHODOLOGY_HOME_REFUSED';
}

/**
 * Request for POST /api/projects/validate-path
 * [Source: Story 3.6 - Task 1]
 */
export interface ValidatePathRequest {
  /** Path to validate */
  path: string;
}

/**
 * Response for DELETE /api/projects/:projectSlug
 */
export interface DeleteProjectResponse {
  /** Whether deletion was successful */
  success: boolean;
  /**
   * Set when the project files were asked to go and were not (all) removed: the project is
   * gone from the list, but its folder is left — possibly partly emptied (RU-09.1.1 v2 #28).
   * `path` is absent when the folder could not be resolved (nothing was deleted then).
   */
  projectFilesLeft?: { path?: string; error: string };
}

/**
 * Why a path was refused for a new project (RU-09.1.1 v2 #79) — each reason is answered in its
 * own words (the REST screen in the request's language, the MCP tools in English), never as one
 * "invalid format".
 * - INVALID_PATH_FORMAT — not a normalized absolute path
 * - PATH_IS_FILE — the path is a file
 * - PATH_SLUG_COLLISION — encodes to another project's record folder (`errorParams`: `path`, `slug`)
 * - PATH_NOT_CREATABLE — registration could not make the folder (`errorParams`: `code`, the errno)
 */
export type ValidatePathErrorCode = 'INVALID_PATH_FORMAT' | 'PATH_IS_FILE' | 'PATH_SLUG_COLLISION' | 'PATH_NOT_CREATABLE';

/**
 * Response for POST /api/projects/validate-path
 * [Source: Story 3.6 - Task 1]
 */
export interface ValidatePathResponse {
  /** Whether path is valid (exists and is directory) */
  valid: boolean;
  /** Whether directory exists */
  exists: boolean;
  /** Whether path is already a Claude project */
  isProject: boolean;
  /** Project slug if isProject is true */
  projectSlug?: string;
  /** Error message if not valid */
  error?: string;
  /** Why the path is not valid (RU-09.1.1 v2 #79) — set whenever `error` is. */
  errorCode?: ValidatePathErrorCode;
  /** The values the reason's sentence names (see {@link ValidatePathErrorCode}). */
  errorParams?: Record<string, string>;
  /**
   * Methodology already applied to the directory (Story 48.2), so a newly added
   * path keeps following it instead of being overwritten by the picker default.
   *
   * - Carried ONLY when the path is a real directory that passed validation.
   *   Non-existent paths (the common create-a-new-project case) have no disk to
   *   detect, and the failed branches return an error instead.
   * - `'none'` is NEVER carried — absence means "nothing detected". Absence and
   *   `'none'` therefore drive identical behavior, which keeps existing mocks
   *   and fixtures valid without edits.
   * - Sourced from disk markers (`detectMethodology`), NOT from a manual
   *   `methodologyOverride`. The override belongs to a registered project;
   *   this field answers "what is physically installed here?".
   */
  detectedMethodology?: Methodology;
  /**
   * Every methodology marker found in the directory (Story 48.3) — same contract
   * as `ProjectInfo.detectedMethodologies`.
   *
   * - Carried ONLY when 2 or more markers exist; absence means "nothing unusual"
   *   (single marker, or none). Same restraint as the singular field's `'none'`
   *   rule, and the reason existing mocks and fixtures stay valid unedited.
   * - Order is registry registration order = detection precedence.
   * - Relationship to the singular field above: `detectedMethodology` is always
   *   `[0]` of this array — both come from ONE enumeration of the directory, so
   *   they can never disagree.
   */
  detectedMethodologies?: Methodology[];
  /**
   * The directory is the user's home itself (RU-04.1 v2 verify13 new-A): the server refuses
   * a methodology there (`METHODOLOGY_HOME_REFUSED`), because the home's `.claude/commands`,
   * `.claude/skills` and `.agents/skills` are the engines' user scope — read by every project.
   * Carried only as `true`, on the same real-directory branches as the detection above;
   * absence means "not the home".
   */
  isHomeDirectory?: true;
}

// ── Story BS-35: project relocation (bundled agent-repo-move) ──

/** Where a relocation change lands — the tool's providers plus the folder move itself. */
export type RelocationProvider = 'repo' | 'claude' | 'codex' | 'hammoc' | 'project' | 'git';

export type RelocationNoteLevel = 'info' | 'warn' | 'error';

/**
 * One plan note as the tool reported it. `code` is the tool's machine-readable code
 * (the client localizes the ones it knows); `message` is the tool's English original,
 * shown as-is for codes the client does not know.
 */
export interface RelocationNote {
  code: string;
  level: RelocationNoteLevel;
  provider: string;
  message: string;
  path?: string;
}

/** Per-tool change count of a plan. */
export interface RelocationProviderSummary {
  provider: RelocationProvider;
  /** Files (or index rows) the move touches. */
  files: number;
  /** Path replacements inside them. */
  replacements: number;
  /** The tool's one-line summary (English). */
  summary?: string;
}

/** Why Hammoc refuses to move the project right now. Each carries its own remedy on screen. */
export type RelocationBlockerReason =
  | 'active-turns'
  | 'chain-items'
  | 'terminals'
  | 'runner-instances'
  | 'background-tasks'
  | 'backup-running'
  | 'relocation-running'
  | 'unfinished-relocation'
  | 'disk-space'
  | 'tool-blocked';

export interface RelocationBlocker {
  reason: RelocationBlockerReason;
  count?: number;
  /** `tool-blocked`: the tool's note code and original message. */
  code?: string;
  message?: string;
  /** `disk-space`: what the undo backup needs vs. what the home volume has. */
  requiredBytes?: number;
  availableBytes?: number;
  /** `unfinished-relocation`: the journal to undo first. */
  journalId?: string;
}

/** The preview of a move (POST /api/projects/:slug/relocate/plan). Nothing is changed by it. */
export interface RelocationPlanView {
  fromPath: string;
  toPath: string;
  fromSlug: string;
  toSlug: string;
  /** A Claude project folder already exists for the new path; the histories are merged. */
  merge: boolean;
  /** Only the letter case changes (case-insensitive file systems). */
  caseOnly: boolean;
  providers: RelocationProviderSummary[];
  notes: RelocationNote[];
  blockers: RelocationBlocker[];
  /** Expected size of the undo backup. */
  backupBytes: number;
  canApply: boolean;
  /** The only thing left is a session written in the last minutes outside Hammoc — confirm to proceed. */
  needsConfirmation: boolean;
  /** Idle resident engines of this project that applying will shut down. */
  residentEngines: number;
  /** True when "keep background processes" is off, so those engines' processes end with them. */
  residentEnginesEndBackgroundWork: boolean;
}

export interface RelocationPlanRequest {
  to: string;
}

export interface RelocationApplyRequest {
  to: string;
  confirmRecentWrites?: boolean;
}

/**
 * Why a plan / apply / undo request was refused before anything moved.
 * - `invalid-path`: the destination breaks a path rule (`details.code`)
 * - `self-protected`: the project folder holds Hammoc's own server or data (`details.path`)
 * - `blocked`: Hammoc-side blockers (`details.blockers`)
 * - `confirmation-required`: a recent outside session write needs confirming
 * - `plan-failed`: the tool could not plan the move (`details.code`, `details.message`)
 * - `not-found`: unknown project or journal
 * - `not-undoable`: the journal has nothing left to undo, or its backup was deleted
 */
export type RelocationRejection =
  | 'invalid-path'
  | 'self-protected'
  | 'blocked'
  | 'confirmation-required'
  | 'plan-failed'
  | 'not-found'
  | 'not-undoable';

export interface RelocationRejectionDetails {
  code?: string;
  message?: string;
  path?: string;
  blockers?: RelocationBlocker[];
}

export interface RelocationPlanResponse {
  plan?: RelocationPlanView;
  rejected?: RelocationRejection;
  details?: RelocationRejectionDetails;
}

/** Apply / undo answer — sent after the pre-checks, before the move itself runs. */
export interface RelocationStartResponse {
  started: boolean;
  relocationId?: string;
  rejected?: RelocationRejection;
  details?: RelocationRejectionDetails;
}

export type RelocationJournalStatus = 'in-progress' | 'done' | 'rolled-back' | 'rollback-incomplete' | 'undo-incomplete';

/** One journaled move (GET /api/relocations). */
export interface RelocationRecord {
  journalId: string;
  fromPath: string;
  toPath: string;
  fromSlug?: string;
  toSlug?: string;
  /**
   * Unfinished moves only (`state=unfinished`): every name the move holds — old and new slug of
   * its own project and of the projects it took along inside — that is still a project (its
   * record folder is there, a card or not), spelled as the list spells it. Deleting a project
   * closes the move only when no name other than the deleted project's is in this (RU-09.1.1 v2
   * verify89 new-D); the server judges it, so the delete dialog says what the close will do
   * (verify90 new-E).
   */
  listedSlugs?: string[];
  status: RelocationJournalStatus;
  /** The applying process died part-way. */
  interrupted: boolean;
  /** Its undo would run — false too for a finished move Hammoc never undoes (`notUndoableReason`). */
  undoable: boolean;
  /**
   * A finished move whose backup is kept but whose undo Hammoc always refuses (RU-09.1.1 v2 #76):
   * `records-only` — it only brought the records to a folder already there; `engine-name-rename`
   * — it only renamed a path's records to the folder name the engine uses.
   */
  notUndoableReason?: RelocationNotUndoableReason;
  startedAt: string | null;
  finishedAt: string | null;
  backupBytes: number;
  backupForgotten: boolean;
  /**
   * An unfinished move whose backup is gone can never be undone: Hammoc brings its records to
   * where the project folder is — the Claude and Codex histories through the tool's records-only
   * move — and lets it go. Set on such a move while it is still held: why it is not settled yet
   * (RU-09.1.1 v2 #35 · verify36).
   */
  settleProblem?: RelocationSettleProblem;
}

export type RelocationNotUndoableReason = 'records-only' | 'engine-name-rename';

/**
 * Why a held move whose backup is gone is not settled yet.
 * - `settling`: being settled now (or about to be)
 * - `unknown`: its journal does not tell where the project folder or a record is
 * - `source-exists`: a folder stands at the side the records come from (`path`) — the
 *   records-only move needs it gone
 * - `record-in-the-way`: another conversation-history folder stands where the project's must
 *   go (`path`) — not merged or moved aside
 * - `busy`: the project's work, a backup or another relocation is running — retried after it
 * - `plan-failed`: the tool could not plan the records-only move (`code`, `message`)
 * - `apply-failed`: the records-only move failed and was rolled back (`code`, `message`) —
 *   retried when Hammoc starts again
 * - `apply-incomplete`: the records-only move failed and its rollback did not finish
 *   (`code`, `message`) — that move is held itself (`journalId`); its undo settles this
 *   one again (RU-09.1.1 v2 #73)
 */
export interface RelocationSettleProblem {
  reason: 'settling' | 'unknown' | 'source-exists' | 'record-in-the-way' | 'busy' | 'plan-failed' | 'apply-failed' | 'apply-incomplete';
  path?: string;
  code?: string;
  message?: string;
  /** `apply-incomplete`: the held records-only move. */
  journalId?: string;
}

export interface RelocationListResponse {
  relocations: RelocationRecord[];
}

export interface RelocationForgetResponse {
  journalId: string;
  freedBytes: number;
}

export type RelocationKind = 'apply' | 'undo';

export interface RelocationWarning {
  code: string;
  path?: string;
  message: string;
  /** How many files one note stands for (an undo's "kept" notes, told once — RU-09.1.1 v2 #66). */
  count?: number;
}

/** `project:relocation-progress` — one step of a running move. */
export interface ProjectRelocationProgressEvent {
  relocationId: string;
  kind: RelocationKind;
  projectSlug: string;
  step: number;
  total: number;
  /**
   * The tool's step label (English, the tool's log line — its separators fixed to backslashes). Not for the
   * screen: it words the step by `provider` and `stepKind` in the user's language (RU-09.1.1 v2 #68).
   */
  label: string;
  /** The step's provider (repo / claude / codex / hammoc / project / git). */
  provider?: string;
  /**
   * RU-09.1.1 v2 #68: what the step does — a move's op kind (move-dir / rename / rewrite /
   * rewrite-whole / remove / sqlite / exec), an undo's step type (move / rename / replace / sqlite /
   * remove / exec).
   */
  stepKind?: string;
  /** A single long step without progress of its own (cross-volume copy). */
  longStep?: boolean;
}

/** `project:relocated` — the move (or its undo) finished and Hammoc reloaded its state. */
export interface ProjectRelocatedEvent {
  relocationId: string;
  kind: RelocationKind;
  fromSlug: string;
  toSlug: string;
  fromPath: string;
  toPath: string;
  journalId: string;
  backupBytes: number;
  warnings: RelocationWarning[];
  /**
   * SR-C v2 #7: the registered projects inside the moved folder, which moved along and
   * changed slug too — a screen on one of them follows it the way it follows the parent.
   */
  nested?: Array<{ fromSlug: string; toSlug: string; fromPath: string; toPath: string }>;
}

/**
 * `project:list-change` (RU-09.1.1 v2 #29) — a project was created (a new registration, not
 * an existing path answered again) or deleted. Sent after the change finished.
 */
export interface ProjectListChangeEvent {
  projectSlug: string;
  change: 'created' | 'deleted';
}

/** `project:relocation-failed` — the move failed; the tool rolled back (fully, unless `rollbackIncomplete`). */
export interface ProjectRelocationFailedEvent {
  relocationId: string;
  kind: RelocationKind;
  projectSlug: string;
  code: string;
  message: string;
  journalId?: string;
  rollbackIncomplete: boolean;
}

/** One finished relocation run, as its socket event announced it. */
export type RelocationFinishedEvent =
  | { type: 'relocated'; event: ProjectRelocatedEvent }
  | { type: 'failed'; event: ProjectRelocationFailedEvent };

/**
 * GET /api/relocations/events — the runs that finished after `after` (SR-D v2 #15): a browser
 * that was offline when `project:relocated` / `project:relocation-failed` went out catches up on
 * reconnect. Positions count finishes since the server started; `epoch` names that start, so a
 * cursor from before a restart reads from the beginning. Only recent runs are kept.
 */
export interface RelocationEventsResponse {
  epoch: string;
  /** The position of the newest finish — the next cursor. */
  latest: number;
  /** Oldest first. */
  events: RelocationFinishedEvent[];
}
