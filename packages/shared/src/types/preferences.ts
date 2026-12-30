/**
 * User Preferences Types
 * Server-side persistent settings (replaces localStorage)
 */

import type {
  PermissionMode,
  ThinkingEffort,
  EngineMode,
  EngineProvider,
  CodexApprovalPolicy,
  CodexSandboxPolicy,
  CodexPolicyDefault,
} from './sdk.js';
import type { LintRuleId } from './harness.js';
import type { ObservabilityTokenizer } from './observability.js';
import type { HammocToolSelection } from '../constants/hammocToolBundles.js';
import { CHAIN_MAX_ITEMS, CHAIN_MAX_ITEMS_MIN, CHAIN_MAX_ITEMS_MAX } from '../constants/chain.js';
import { DISK_SPACE_GB_MAX } from '../constants/diskSpace.js';
import { CODEX_MAX_AGENT_THREADS_RANGE } from './project.js';

/** Supported i18n languages (Epic 22) */
export const SUPPORTED_LANGUAGES = ['en', 'ko', 'zh-CN', 'ja', 'es', 'pt'] as const;
export type SupportedLanguage = typeof SUPPORTED_LANGUAGES[number];

/**
 * Global user preferences stored at ~/.hammoc/preferences.json
 */
/** Favorite command entry with optional scope info */
export interface CommandFavoriteEntry {
  command: string;
  scope?: 'project' | 'global'; // undefined defaults to 'project'
}

/**
 * Global user preferences stored at ~/.hammoc/preferences.json
 */
export interface UserPreferences {
  // Theme bundle (Epic 56) = `theme` (mode) + two preset slots (themePreset*).
  // Device-local (localStorage) unless themeSyncEnabled; sync covers the whole
  // bundle as one unit — never the mode alone or the presets alone.
  theme?: 'light' | 'dark' | 'system';
  // Cross-device sync of the theme bundle. Fail-closed: absence means OFF,
  // deliberately NOT in DEFAULT_PREFERENCES (the `defaultProvider` precedent).
  themeSyncEnabled?: boolean;
  // Theme bundle: preset id per mode slot (THEME_PRESETS; unknown → mode default).
  themePresetLight?: string;
  themePresetDark?: string;
  layoutMode?: 'narrow' | 'wide';
  diffLayout?: 'side-by-side' | 'inline';
  // How the agent should address the user (injected into system prompt).
  // Empty or absent → no specific address, and the agent must not guess.
  displayName?: string;
  // The representative's name on screen and in its own context (BS-45).
  // Read through resolveAssistantName — absent/blank → DEFAULT_ASSISTANT_NAME.
  assistantName?: string;
  // The assistant (Hami) as a whole (BS-47): off hides its entry points and stops
  // the residence from being created. Read through resolveAssistantEnabled — absent → on.
  assistantEnabled?: boolean;
  // Story BS-49: a security block met while opening something (HTML preview isolation,
  // a network share, an external image) offers a warning dialog that opens that one
  // thing. On unless set to `false` (owner 2026-12-23: block by default, let the warning
  // open it); `false` → blocked with no dialog. The server reads it before opening
  // anything. Not settable through the Hammoc MCP settings tools.
  securityOverrideEnabled?: boolean;
  // Story 63.5: which kinds of Hami news pop a bubble (or, on a screen without Hami's
  // button, a small toast). Absent, or a kind left out → on. Types only here — the
  // screen reads it, the server stores and checks it.
  hamiBubbles?: Partial<Record<HamiBubbleKind, boolean>>;
  // Hammoc built-in tool bundles every project without its own `hammocToolsOverride` uses
  // (Story 61.2). Read through resolveHammocToolSelection — absent or malformed → standard.
  hammocToolsDefault?: HammocToolSelection;
  // Set to true when the onboarding wizard completes. Write-only marker today:
  // nothing consumes it (AuthGuard redirects on isPasswordConfigured alone;
  // wizard re-entry is judged live from engine/project state).
  onboardingComplete?: boolean;
  permissionMode?: PermissionMode | 'latest';
  /** Stores the actual last-used mode when permissionMode is 'latest' */
  lastPermissionMode?: PermissionMode;
  // Conversation engine (Epic 33). 'sdk' (default) | 'cli'. Fallback = DEFAULT_ENGINE_MODE.
  // Precedence: per-project override > this global > default (computeEffectiveEngineMode).
  engineMode?: EngineMode;
  // Default engine PROVIDER for new sessions (Story 44.2). Two-axis vocabulary
  // warning (sdk.ts EngineProvider vocabulary lock): `engineMode` above is the
  // Claude-only TRANSMISSION axis (sdk/cli); THIS field is the provider-IDENTITY
  // axis ('claude' | 'codex') — which engine a new session is born on. Never mix.
  // Precedence: project `providerOverride` > this global > 'claude'
  // (computeEffectiveProvider). Deliberately absent from DEFAULT_PREFERENCES —
  // absence means "fall through the chain" (no '' sentinel; union type).
  defaultProvider?: EngineProvider;
  // ── Codex runtime defaults for NEW codex sessions (Story 44.3) ──
  // Five axes: model · reasoning effort · service tier (BS-31) · approval policy
  // · sandbox policy.
  // Precedence per axis: explicit session pick > project `codex*Override` >
  // this global > pinned/absent floor (computeEffectiveCodexDefaults).
  // Absence = "fall through the chain" — never store '' as a sentinel (the
  // Claude modelOverride '' trap must not replicate here; same discipline as
  // `defaultProvider` above). All five are deliberately absent from
  // DEFAULT_PREFERENCES for the same reason.
  //  · model/effort/service tier: OPEN vocabulary (BS-13 — sdk.ts `codexEffort`;
  //    BS-31 — sdk.ts `codexServiceTier`): values come
  //    from the live `/api/codex-models` catalog, never a hardcoded enum. The
  //    chain floor is ABSENCE (= Codex config default; no pinned constant exists).
  //  · approval/sandbox: CLOSED vocabulary (sdk.ts CODEX_APPROVAL_POLICIES /
  //    CODEX_SANDBOX_POLICIES const arrays) PLUS the `'latest'` sentinel — the
  //    mirror of `permissionMode: 'latest'` above. 'latest' means "whatever I
  //    last picked in chat", read from the lastCodex* fields below and unwrapped
  //    by `resolveCodexPolicyDefault` before any membership check. Without it
  //    the policy axes had no memory at all: every session entry recomputed the
  //    chain and silently discarded the value the user had just cycled to.
  //    The chain floor is the pinned DEFAULT_CODEX_APPROVAL_POLICY /
  //    DEFAULT_CODEX_SANDBOX_POLICY.
  codexDefaultModel?: string;
  codexDefaultEffort?: string;
  codexDefaultServiceTier?: string;
  codexDefaultApprovalPolicy?: CodexPolicyDefault<CodexApprovalPolicy>;
  codexDefaultSandboxPolicy?: CodexPolicyDefault<CodexSandboxPolicy>;
  /** Codex concurrent sub-agent limit applied to EVERY codex turn (not a
   *  new-session default — it rides the app-server spawn as
   *  `-c agents.max_concurrent_threads_per_session=N`). Integer in
   *  CODEX_MAX_AGENT_THREADS_RANGE; absence = Codex config / built-in default.
   *  Precedence: project `codexMaxAgentThreadsOverride` > this. */
  codexMaxAgentThreads?: number;
  /** true = Codex asks without waiting (request_user_input_async — it keeps working
   *  and the answer arrives as the user's next message). Absent / false = questions
   *  wait for their answer, as a Claude question does (the blocking request_user_input,
   *  enabled on every codex turn). Global only. */
  codexAsyncQuestions?: boolean;
  /** Last policy the user picked in chat — the 'latest' restore source. Written
   *  on EVERY explicit pick (not only while 'latest' is selected) so switching
   *  to 'latest' later restores the truly most recent choice, exactly like
   *  `lastPermissionMode`. */
  lastCodexApprovalPolicy?: CodexApprovalPolicy;
  lastCodexSandboxPolicy?: CodexSandboxPolicy;
  // Codex counterpart of Claude's `customSystemPrompt` (below) — the user-editable
  // area appended to the fixed Codex identity sections (Story 44.6). Engine-separated
  // by design: NO automatic sharing between the two fields (an explicit copy action
  // in the editor is the only bridge). Global single value (no project override —
  // symmetric with customSystemPrompt). Absence = unset; never store '' as a sentinel
  // (same discipline as the codexDefault* axes above). Delivered per NEW thread via
  // `thread/start {developerInstructions}` — creation-time immutable upstream, so
  // edits apply from the next new session (run14 [observed]).
  codexCustomInstructions?: string;
  // CLI engine mode sub-settings (Epic 33.2). Stored globally; consumed by the CLI
  // engine only when CLI mode is the effective engine (Story 33.3).
  cliShowThinkingSummaries?: boolean;   // surface claude thinking summaries (default ON)
  cliShowGenerationProgress?: boolean;  // show the "↓ N tokens · Ns" indicator (default ON)
  // Auto-pick for claude's resume confirm menu (shown when resuming a large/old session:
  // "Resume from summary" vs "Resume full session as-is"). 'ask' (default) routes the menu to
  // the interactive card so the user chooses; 'summary'/'full' auto-selects that option via the
  // menu keys so the turn never blocks. CLI mode only. (Story 37.6 follow-up.)
  cliResumeChoice?: 'ask' | 'summary' | 'full';
  cliBinaryPath?: string;               // manual claude binary path override ('' = auto-detect)
  // Mirror the raw claude TUI screen (ANSI) in a read-only panel during CLI-mode chats.
  // Default feature (default ON when unset, opt-out — Story 37.7 promoted it from a
  // diagnostic opt-in): shows claude's actual screen, and lets you watch what the
  // windowless PTY is doing when a turn stalls. CLI mode only; the engine emits the raw
  // frames only when this is ON. Storing `false` opts out. (Type/key unchanged — only the
  // unset interpretation flipped OFF→ON, so no stored-value migration is needed.)
  cliPtyMirror?: boolean;
  // Story 37.8: how often (ms) the CLI mirror is refreshed with the current screen. The server
  // serializes claude's screen and pushes it on a trailing throttle of this interval — lower =
  // smoother / more bandwidth, higher = calmer. Only consumed when the mirror (cliPtyMirror) is
  // ON; the engine clamps via its default. Default 200 when unset. CLI mode only.
  cliMirrorThrottleMs?: number;
  // Soft CLI "screen-stall" watchdog (ms). During an active CLI turn the reconstructed screen
  // (spinner glyph + ticking elapsed clock) changes ~1×/second while claude is healthy, so a long
  // flat-line of NO screen change is a reliable "claude froze" signal — unlike the removed inactivity
  // timeout, which watched JSONL activity that legitimately pauses during thinking. When the screen
  // shows no content change for this long (and a modal isn't awaiting input), the server emits a
  // SOFT `cli:screen-stall` signal so the UI can surface a "looks stuck — Stop?" affordance. It does
  // NOT auto-abort (the user decides). 0 disables it; unset = 20000. Clamped to 5s–10min. CLI mode
  // only, and only while the mirror is on (the screen-frame source). (Screen-stall watchdog.)
  cliScreenStallMs?: number;
  // Delay (ms) before the Stop button appears on the background-wait card. When the main
  // response ends but background tasks are still pending, a card shows elapsed time; after
  // this delay the Stop button materializes. Default 60000 (1 min). 0 = immediate.
  backgroundStopDelayMs?: number;
  // Background-wait card: minutes of NO background sign-of-life before the card escalates
  // to a stale warning ("작업이 멈췄을 수 있음" + stop affordance). Mirrors the server
  // watchdog's rolling-window semantics — any observed activity resets the meter (the
  // server re-emits the waiting state on stream activity; the client anchors to the last
  // receipt). Default 10, clamped 1–120 by the card.
  backgroundStaleNoticeMinutes?: number;
  // Ledger-hold inactivity watchdog (minutes): how long a turn stays held open for
  // background work that shows NO sign of life before the server ends the turn and lets
  // the poller net / next-send JSONL resume recover stragglers. Rolling window — any
  // stream yield re-arms it, so long HEALTHY work is unaffected regardless of total
  // duration. Default 120 (matches the poller net's cap), clamped 5–240 server-side.
  // SDK engine only (the CLI engine has its own screen-stall watchdog).
  backgroundWatchdogMinutes?: number;
  // Story 38.5 — SDK engine process residency. When the persistent SDK stream stays
  // alive across turns, these bound the resource footprint (server-side process
  // lifecycle, NOT traffic shaping). SDK engine only.
  //  · sdkIdleTimeoutMs — close a resident engine after this long with no turn
  //    activity AND no browser viewing the session (the idle clock only runs while
  //    the session is off-screen everywhere — a session someone has open is never
  //    idle, however long it sits; the clock starts when the last viewer leaves).
  //    The next send resumes it from JSONL (no state loss). Default 900000 (15 min).
  //    Floored to 10s when >0; 0 disables the idle sweep.
  sdkIdleTimeoutMs?: number;
  //  · sdkMaxResidentEngines — max concurrent resident SDK engines; a new session
  //    over the cap evicts the least-recently-active (LRU). Default 8, clamped to a
  //    64 ceiling; 0 disables the cap.
  sdkMaxResidentEngines?: number;
  //  · backgroundProcessSurvival — what happens to a session's still-running
  //    background processes (run_in_background shells and what they spawned) when
  //    its engine is torn down (idle retirement, LRU eviction, watchdog expiry,
  //    server shutdown). Default true: the processes are left running, Hammoc keeps
  //    listing them in the background-task bar by re-checking the OS process table
  //    (the engine's own "no completion record" verdict on resume is not trusted
  //    over a process that is demonstrably still there), and per-task stop keeps
  //    working from a process tree captured at teardown. With processes to hand
  //    over, the engine itself is ended by a hard kill on every platform — its exit
  //    work (closing records, SessionEnd hooks) does not run, which is what keeps it
  //    from stopping them (RU-01.1.1 v2 #14). false: the whole engine process tree
  //    is killed with the engine — the Claude Desktop behavior. SDK engine only.
  backgroundProcessSurvival?: boolean;
  commandFavorites?: Array<string | CommandFavoriteEntry>;
  starFavorites?: Record<string, string[]>; // agentId → commands
  defaultModel?: string; // model ID (e.g. 'sonnet', 'claude-opus-4-6') or '' for CLI default
  // Expose credit-only (Mythos-class: Fable/Mythos) models in model pickers.
  // These bill to Anthropic usage credits at the model level rather than the
  // subscription pool, so they stay hidden unless explicitly allowed here.
  // Default OFF. Pickers tag them with a "Credit" badge when shown.
  allowCreditOnlyModels?: boolean;
  chatTimeoutMs?: number; // chat response timeout, default 300000 (5 min)
  // Prompt-chain item cap (Epic 24). User-configurable; read ONLY through
  // resolveChainMaxItems (clamps to [CHAIN_MAX_ITEMS_MIN, CHAIN_MAX_ITEMS_MAX],
  // non-numeric/absent → CHAIN_MAX_ITEMS default) so a hand-edited
  // preferences.json can never disable or corrupt the cap.
  chainMaxItems?: number;
  markdownDefaultMode?: 'edit' | 'preview'; // default editor mode for markdown files
  fileExplorerViewMode?: 'list' | 'grid'; // default file explorer view mode
  telegram?: TelegramSettings;
  webPush?: WebPushSettings;
  // Advanced settings
  customSystemPrompt?: string;      // user-editable additions appended after fixed system prompt sections
  _systemPromptMigrated?: boolean;  // set by migration when legacy prompt needed manual review
  _systemPromptMigrationDone?: boolean; // persistent marker: migration ran to completion, do not re-run
  maxThinkingTokens?: number;       // SDK maxThinkingTokens
  maxTurns?: number;                // SDK maxTurns (conversation turn limit)
  maxBudgetUsd?: number;            // SDK maxBudgetUsd (cost limit per query)
  defaultEffort?: ThinkingEffort;   // SDK effort (thinking effort level)
  // Controls SDK `thinking.display` for adaptive-thinking models (Opus 4.7+, Opus 4.6, Sonnet 4.6).
  // true  → `display: 'summarized'` — thinking summary streams to the UI (Hammoc renders ThinkingBlock)
  // false → `display: 'omitted'` — thinking is skipped from the stream, faster time-to-first-text
  // Opus 4.7 API default is 'omitted'; Hammoc defaults this to true so ThinkingBlock stays visible.
  showThinkingBlocks?: boolean;
  // Card entrance animation: streaming message/tool cards fade + slide up as they appear
  // (a per-card "bubble in" effect) instead of popping in all at once. Applies to BOTH
  // engines, streaming segments only (not history/reload). Default ON; toggle in Advanced.
  cardEntranceAnimation?: boolean;
  // Auto-compaction master switch — applies to BOTH engines. When the context window fills,
  // Claude Code auto-compacts the conversation (summarizes older turns) so it can keep going.
  // Default ON. Turning it OFF disables auto-compaction everywhere: the SDK query gets
  // `settings.autoCompactEnabled: false`, the CLI spawn gets the same key in its `--settings`
  // blob (the shared bundled engine honors it, default true), and Hammoc's own overflow-triggered
  // /compact recovery is skipped. Toggle in Advanced settings.
  autoCompactEnabled?: boolean;
  // i18n settings (Epic 22)
  language?: SupportedLanguage;     // User's preferred language
  /** @deprecated Cross-browser broadcast is now unconditional. Kept only so
   *  `resolveSessionPermissionMemory` can migrate a stored 'streaming' value
   *  (whose observable effect was "no per-session restore on join") to
   *  sessionPermissionMemory=false. Never write this field anymore. */
  permissionSyncPolicy?: PermissionSyncPolicy;
  // Per-session permission memory: when ON (default), a session re-entered in
  // the UI restores the permission mode it last used (server-side ledger in
  // .hammoc/session-permissions.json); sessions without a saved mode fall back
  // to project override → global default. When OFF the ledger is never read
  // (still written) and every entry resolves project → global. Read via
  // resolveSessionPermissionMemory — never directly (legacy migration).
  sessionPermissionMemory?: boolean;
  // Quick panel settings
  panelDefaultOpen?: boolean;       // Auto-open panel on desktop (default: true)
  panelDefaultSide?: 'left' | 'right' | 'last'; // Default panel side (default: 'right')
  // Auto-approve CLI safety checks in Bypass mode (default: false)
  // When enabled, safety check prompts from the CLI are auto-approved without user confirmation
  autoApproveSafetyChecks?: boolean;
  // What to do when EnterPlanMode runs while the permission button is Bypass (CLI mode).
  //  - 'override' (default): force CLI back to Bypass so no permission prompts appear.
  //  - 'sync': let CLI stay in Plan and sync the Hammoc button to Plan.
  planModeBypassBehavior?: 'override' | 'sync';
  // File checkpointing (enables rewind/restore of file changes)
  enableChatCheckpointing?: boolean;   // default: true (browser chat sessions)
  // Story 30.2 — per-rule on/off toggles for the static harness lint.
  // Keys absent from disk fall back to LINT_RULE_DEFAULTS (mcp/command-not-on-path
  // is opt-in OFF; the other six rules default ON).
  harnessLintRules?: Partial<Record<LintRuleId, boolean>>;
  // Story 31.3 — observability server-side approximation tokenizer (AC-B4).
  // Global preference; the panel toggle writes here. Absent → 'size/4'.
  // Per spike #1 only 'size/4' is currently selectable.
  observabilityTokenizer?: ObservabilityTokenizer;
  // Story BS-6 — debug/diagnostics toggles, surfaced only when HAMMOC_DEBUG=1.
  // All optional; absence means "use the original env var as fallback" (backward compatible).
  // Session-start options (CLI traces) take effect on the NEXT CLI session; runtime
  // options (log levels, test endpoints) take effect immediately on the origin device.
  debugCliTrace?: boolean;          // ↔ HAMMOC_CLI_DEBUG — per-turn decision JSONL
  debugPtyDump?: boolean;           // ↔ HAMMOC_CLI_PTY_DUMP — raw PTY frame capture
  debugToolTrace?: boolean;         // ↔ HAMMOC_CLI_TOOL_TRACE — tool-completion parser trace
  debugServerLogLevel?: 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'VERBOSE'; // ↔ LOG_LEVEL (runtime)
  debugClientLogLevel?: 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'VERBOSE'; // ↔ VITE_LOG_LEVEL (runtime)
  debugTestEndpoints?: boolean;     // ↔ ENABLE_TEST_ENDPOINTS — /api/debug/* routes
  // Story 50.3 — auto-resume work killed by a usage limit at the limit's reset time.
  // Fail-closed: ABSENCE MEANS OFF, and the key is deliberately NOT in
  // DEFAULT_PREFERENCES (the `defaultProvider` "deliberately absent" precedent) —
  // only an explicit stored `true` arms the trigger. Turning it ON means: when a
  // turn dies on a usage limit, Hammoc books a one-shot reservation and BUDGET
  // CONSUMPTION RESUMES right after the reset WITHOUT any user action (the 50.4
  // settings copy must state exactly this property). Claude-provider turns only.
  limitAutoResumeEnabled?: boolean;
  // Transient-error auto-retry (529 Overloaded family): its OWN opt-in, separate
  // from limitAutoResumeEnabled — a 529 is a server-side outage, not the user's
  // usage limit, so consenting to one must not consent to the other. Same
  // fail-closed rule: absence means OFF, deliberately NOT in DEFAULT_PREFERENCES.
  // ON = a turn killed by a transient server error books a flat now+5min retry
  // (Claude only; same reservation ledger, visibility and cancel as the limit
  // auto-resume — the two triggers share everything except the consent switch).
  transientAutoRetryEnabled?: boolean;
  // Cap on CONSECUTIVE transient retries per target (a completed turn resets the
  // streak). ≥1 = cap; absent/0 = unlimited (the default). Only read while
  // transientAutoRetryEnabled is true.
  transientAutoRetryLimit?: number;
  // What a run becomes when a PERSON starts it from a conversation a script
  // run holds — their turn there called the runner spawn (2026-10-09 owner
  // decision):
  //  - 'child' (default — absent means this): a child of the run holding the
  //    conversation — it stops with that run, draws from its call budget, and
  //    that run waits for it before it finishes.
  //  - 'separate': an independent run, as if started from an ordinary
  //    conversation — it survives stopping the run and spends its own budget.
  // The run's OWN turns always start children: a script's agent never leaves
  // its run's limits. Read at each spawn.
  runnerUserSpawn?: 'child' | 'separate';
  // Disk-space thresholds in GB (2026-10-11 — constants/diskSpace.ts). Below
  // `diskSpaceWarnGb` (absent = 2) every browser shows a warning banner and
  // push/Telegram send one (on the error-notification toggle); below
  // `diskSpaceCriticalGb` (absent = 0.5) a script run holds its next turn
  // until space comes back. 0 turns that one off. Clamped at the read site
  // (resolveDiskSpaceThresholds); a change applies at once.
  diskSpaceWarnGb?: number;
  diskSpaceCriticalGb?: number;
  // Text files larger than this many MB (absent = LARGE_FILE_THRESHOLD_MB_DEFAULT)
  // open only after the editor asks; 0 = never ask, always open. The file is
  // never cut either way. Read by the file read API on every read.
  largeFileThresholdMb?: number;
}

/** @deprecated See UserPreferences.permissionSyncPolicy — retained for legacy migration only. */
export type PermissionSyncPolicy = 'streaming' | 'always';

/**
 * Resolve the effective per-session permission memory switch.
 * Explicit sessionPermissionMemory wins; otherwise a legacy stored
 * permissionSyncPolicy of 'streaming' (which suppressed the join-time ledger
 * restore) maps to OFF, and everything else defaults to ON.
 */
export function resolveSessionPermissionMemory(
  prefs: Pick<UserPreferences, 'sessionPermissionMemory' | 'permissionSyncPolicy'>,
): boolean {
  if (typeof prefs.sessionPermissionMemory === 'boolean') return prefs.sessionPermissionMemory;
  return prefs.permissionSyncPolicy !== 'streaming';
}

/**
 * Built-in Claude permission mode — the floor of the effective-mode chain
 * (project override > global setting > this). 2026-10-02: `auto` (classifier
 * mode), Claude Code's own starting mode. On a model without auto support
 * (e.g. Haiku 4.5) the engine itself starts in Manual (`default`) — measured
 * by scripts/probe-auto-mode-model.mjs.
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

/** Default values for global settings */
export const DEFAULT_PREFERENCES: Required<Pick<UserPreferences, 'theme' | 'defaultModel' | 'permissionMode' | 'chatTimeoutMs' | 'chainMaxItems' | 'fileExplorerViewMode' | 'showThinkingBlocks' | 'autoCompactEnabled' | 'sdkIdleTimeoutMs' | 'sdkMaxResidentEngines' | 'backgroundProcessSurvival' | 'backgroundStaleNoticeMinutes' | 'backgroundWatchdogMinutes'>> = {
  theme: 'dark',
  defaultModel: '',
  permissionMode: DEFAULT_PERMISSION_MODE,
  chatTimeoutMs: 300000,
  chainMaxItems: CHAIN_MAX_ITEMS,
  fileExplorerViewMode: 'grid',
  showThinkingBlocks: true,
  autoCompactEnabled: true,
  // Story 38.5 — resident SDK engine bounds (see UserPreferences docs above).
  sdkIdleTimeoutMs: 900000,
  sdkMaxResidentEngines: 8,
  backgroundProcessSurvival: true,
  // Background-wait card stale warning + ledger-hold watchdog (see docs above).
  backgroundStaleNoticeMinutes: 10,
  backgroundWatchdogMinutes: 120,
};

/**
 * Resolve the effective prompt-chain item cap. The stored preference is
 * clamped to [CHAIN_MAX_ITEMS_MIN, CHAIN_MAX_ITEMS_MAX]; anything non-numeric
 * (absent key, hand-edited garbage) falls back to the CHAIN_MAX_ITEMS default.
 * Every enforcement/gating site (server chain:add + pushChainItems, MCP cap
 * error, client input) must go through this — never read chainMaxItems raw.
 */
export function resolveChainMaxItems(prefs: Pick<UserPreferences, 'chainMaxItems'>): number {
  const v = prefs.chainMaxItems;
  if (typeof v !== 'number' || !Number.isFinite(v)) return CHAIN_MAX_ITEMS;
  return Math.min(CHAIN_MAX_ITEMS_MAX, Math.max(CHAIN_MAX_ITEMS_MIN, Math.floor(v)));
}

/**
 * The accepted range of the three Claude turn limits — the one place the
 * numbers live (the settings boxes, the preferences PATCH, the MCP settings
 * tools and the turn assembly all read it). Outside it a value means the
 * opposite of what was asked: the SDK drops `maxTurns: 0` (no limit at all),
 * and `maxThinkingTokens: 0` turns thinking off.
 */
export const CLAUDE_TURN_LIMITS = {
  maxThinkingTokens: { min: 1024, max: 128_000, integer: true },
  maxTurns: { min: 1, max: 100, integer: true },
  maxBudgetUsd: { min: 0.01, max: 100, integer: false },
} as const;

export type ClaudeTurnLimitKey = keyof typeof CLAUDE_TURN_LIMITS;

/** Whether a value is a usable `key` limit (a finite number in range, whole where required). */
export function isValidClaudeTurnLimit(key: ClaudeTurnLimitKey, value: unknown): value is number {
  const { min, max, integer } = CLAUDE_TURN_LIMITS[key];
  return typeof value === 'number' && Number.isFinite(value)
    && value >= min && value <= max
    && (!integer || Number.isInteger(value));
}

/**
 * The accepted range of a numeric preference: `min` … `max` (no `max` = no
 * upper bound), whole numbers only where `integer`, plus an `off` value
 * outside the range that means "this bound is disabled".
 */
/** Large text file prompt threshold (UserPreferences.largeFileThresholdMb): default and ceiling, in MB. */
export const LARGE_FILE_THRESHOLD_MB_DEFAULT = 5;
export const LARGE_FILE_THRESHOLD_MB_MAX = 1024;

export interface NumericPreferenceRange {
  min: number;
  max?: number;
  integer: boolean;
  off?: number;
}

export type NumericPreferenceKey =
  | 'backgroundWatchdogMinutes'
  | 'backgroundStaleNoticeMinutes'
  | 'sdkIdleTimeoutMs'
  | 'sdkMaxResidentEngines'
  | 'chatTimeoutMs'
  | 'chainMaxItems'
  | 'diskSpaceWarnGb'
  | 'diskSpaceCriticalGb'
  | 'largeFileThresholdMb'
  | 'transientAutoRetryLimit'
  | 'codexMaxAgentThreads';

/**
 * RU-13.1 v2 verify16 new-A: the range of every numeric preference the server
 * reads (besides the Claude turn limits above) — the one place these numbers
 * live. The preferences PATCH refuses a value outside it, and the readers on
 * both sides go through the resolvers below, so the settings screen shows the
 * value the server actually runs with even for a stored value the PATCH never
 * checked (an older save, a restored backup, a hand edit, CHAT_TIMEOUT_MS).
 */
export const NUMERIC_PREFERENCE_RANGES: Readonly<Record<NumericPreferenceKey, NumericPreferenceRange>> = {
  backgroundWatchdogMinutes: { min: 5, max: 240, integer: true },
  backgroundStaleNoticeMinutes: { min: 1, max: 120, integer: true },
  // 0 turns the idle sweep off; anything shorter than 10 s would churn engines.
  sdkIdleTimeoutMs: { min: 10_000, integer: true, off: 0 },
  // 0 turns the count cap off; 64 is the memory guard.
  sdkMaxResidentEngines: { min: 0, max: 64, integer: true },
  chatTimeoutMs: { min: 5_000, max: 1_800_000, integer: true },
  chainMaxItems: { min: CHAIN_MAX_ITEMS_MIN, max: CHAIN_MAX_ITEMS_MAX, integer: true },
  diskSpaceWarnGb: { min: 0, max: DISK_SPACE_GB_MAX, integer: false },
  diskSpaceCriticalGb: { min: 0, max: DISK_SPACE_GB_MAX, integer: false },
  // 0 = never ask. The ceiling is about what a browser tab can hold as one text.
  largeFileThresholdMb: { min: 0, max: LARGE_FILE_THRESHOLD_MB_MAX, integer: false },
  // 0 = unlimited.
  transientAutoRetryLimit: { min: 0, integer: true },
  codexMaxAgentThreads: { min: CODEX_MAX_AGENT_THREADS_RANGE.min, max: CODEX_MAX_AGENT_THREADS_RANGE.max, integer: true },
};

/** Whether a value is one the `key` preference accepts (a finite number in range, whole where required, or its off value). */
export function isValidNumericPreference(key: NumericPreferenceKey, value: unknown): value is number {
  const { min, max, integer, off } = NUMERIC_PREFERENCE_RANGES[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (off !== undefined && value === off) return true;
  return value >= min && (max === undefined || value <= max) && (!integer || Number.isInteger(value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clampRounded(value: number, key: NumericPreferenceKey): number {
  const { min, max } = NUMERIC_PREFERENCE_RANGES[key];
  return Math.min(max ?? Infinity, Math.max(min, Math.round(value)));
}

/** Ledger-hold watchdog minutes in effect: rounded and clamped to its range; unset/non-numeric = the default. */
export function resolveBackgroundWatchdogMinutes(value: unknown): number {
  return isFiniteNumber(value) ? clampRounded(value, 'backgroundWatchdogMinutes') : DEFAULT_PREFERENCES.backgroundWatchdogMinutes;
}

/** Background-wait stale-warning minutes in effect (the server's "may be stuck" verdict and the wait card read the same). */
export function resolveBackgroundStaleNoticeMinutes(value: unknown): number {
  return isFiniteNumber(value) ? clampRounded(value, 'backgroundStaleNoticeMinutes') : DEFAULT_PREFERENCES.backgroundStaleNoticeMinutes;
}

/** Resident-engine idle timeout in effect (ms): 0 or less = off (0); a shorter positive value is lifted to the floor. */
export function resolveSdkIdleTimeoutMs(value: unknown): number {
  if (!isFiniteNumber(value)) return DEFAULT_PREFERENCES.sdkIdleTimeoutMs;
  return value <= 0 ? 0 : Math.max(value, NUMERIC_PREFERENCE_RANGES.sdkIdleTimeoutMs.min);
}

/** Resident-engine count cap in effect: 0 or less = off (0); above the ceiling = the ceiling. */
export function resolveSdkMaxResidentEngines(value: unknown): number {
  if (!isFiniteNumber(value)) return DEFAULT_PREFERENCES.sdkMaxResidentEngines;
  return value <= 0 ? 0 : Math.min(value, NUMERIC_PREFERENCE_RANGES.sdkMaxResidentEngines.max!);
}

/** Chat inactivity timeout in effect (ms): a value in range as it is; anything else falls back to the default, not to the nearer edge. */
export function resolveChatTimeoutMs(value: unknown): number {
  const { min, max } = NUMERIC_PREFERENCE_RANGES.chatTimeoutMs;
  return isFiniteNumber(value) && value >= min && value <= max! ? value : DEFAULT_PREFERENCES.chatTimeoutMs;
}

/** Large-file prompt threshold in effect (MB): clamped to its range; 0 = never ask; unset/non-numeric = the default. */
export function resolveLargeFileThresholdMb(value: unknown): number {
  if (!isFiniteNumber(value)) return LARGE_FILE_THRESHOLD_MB_DEFAULT;
  return Math.min(LARGE_FILE_THRESHOLD_MB_MAX, Math.max(0, value));
}

/** Consecutive transient-retry cap in effect: a whole number ≥ 1, or null = unlimited (absent, 0, below 1, non-numeric). */
export function resolveTransientAutoRetryLimit(value: unknown): number | null {
  return isFiniteNumber(value) && value >= 1 ? Math.floor(value) : null;
}

/** BS-45: the representative's default name — the same in every language. */
export const DEFAULT_ASSISTANT_NAME = 'Hami';
export const ASSISTANT_NAME_MAX_LENGTH = 12;

/**
 * Resolve the representative's name: whitespace runs (newlines included)
 * folded to one space and trimmed, cut to ASSISTANT_NAME_MAX_LENGTH characters
 * (code points, so a cut never splits a surrogate pair), and the default when
 * absent, blank or not a string. Server and client both read it here.
 */
export function resolveAssistantName(prefs: Pick<UserPreferences, 'assistantName'>): string {
  const v = prefs.assistantName;
  if (typeof v !== 'string') return DEFAULT_ASSISTANT_NAME;
  const name = Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, ASSISTANT_NAME_MAX_LENGTH).join('').trim();
  return name || DEFAULT_ASSISTANT_NAME;
}

/** Story 63.5: the kinds of Hami news a bubble can tell — decisions to make, a conversation that
 * ended, an error or a stop, a run that ended, Hami's reply. */
export type HamiBubbleKind = 'decision' | 'conversationEnded' | 'errorStopped' | 'runEnded' | 'hamiReply';

/** BS-47: is the assistant on? Only an explicit `false` turns it off. */
export function resolveAssistantEnabled(prefs: Pick<UserPreferences, 'assistantEnabled'>): boolean {
  return prefs.assistantEnabled !== false;
}

/**
 * BS-49: how far an HTML preview is let out of its isolation — each level includes the
 * one before. A level above `standard` goes through only while `securityOverrideEnabled`
 * is not `false` (types only here: the server and the screen each read the flag).
 */
export type HtmlPreviewAccess = 'standard' | 'data' | 'outside' | 'secrets' | 'full';

/** API response type — includes server-only metadata */
export interface PreferencesApiResponse extends UserPreferences {
  _overrides?: string[]; // fields overridden by environment variables
}

/** Telegram notification settings stored in preferences */
export interface TelegramSettings {
  botToken?: string;
  chatId?: string;
  enabled?: boolean;
  /** Base URL for access links in notifications (e.g. "http://192.168.1.100:3000") */
  baseUrl?: string;
  notifyPermission?: boolean;
  notifyComplete?: boolean;
  notifyError?: boolean;
  /** Story 49.2: backup round result (success / partial / failure) — sent on this
   *  toggle alone, regardless of whether a browser is connected. */
  notifyBackup?: boolean;
  /** Send notifications even when the session is visible (socket connected) */
  alwaysNotify?: boolean;
}

/** GET /api/preferences/telegram response type */
export interface TelegramSettingsApiResponse {
  maskedBotToken: string;
  chatId: string;
  enabled: boolean;
  baseUrl: string;
  notifyPermission: boolean;
  notifyComplete: boolean;
  notifyError: boolean;
  notifyBackup: boolean;
  alwaysNotify: boolean;
  envOverrides: string[];
  hasBotToken: boolean;
  hasChatId: boolean;
}

/** PATCH /api/preferences/telegram request body */
export interface UpdateTelegramSettingsRequest {
  botToken?: string | null;
  chatId?: string | null;
  enabled?: boolean;
  baseUrl?: string | null;
  notifyPermission?: boolean;
  notifyComplete?: boolean;
  notifyError?: boolean;
  notifyBackup?: boolean;
  alwaysNotify?: boolean;
}

/** Web Push notification settings stored in preferences */
export interface WebPushSettings {
  enabled?: boolean;
}

/** GET /api/preferences/webpush response type */
export interface WebPushSettingsApiResponse {
  enabled: boolean;
  vapidPublicKey: string;
  subscriptionCount: number;
}

/** POST /api/preferences/webpush/subscribe request body */
export interface WebPushSubscribeRequest {
  subscription: {
    endpoint: string;
    keys: {
      p256dh: string;
      auth: string;
    };
  };
  userAgent?: string;
}

/**
 * Per-session prompt history stored at {projectPath}/.hammoc/prompt-history/{sessionId}.json
 */
export interface PromptHistoryData {
  history: string[];
  draft?: string;
}

/** Response from GET /api/preferences/system-prompt */
export interface SystemPromptSectionsResponse {
  sections: {
    common: string;
    sdk: string;
    cli: string;
    bmad: string;
  };
  userArea?: string;
  variables: readonly { name: string; description: string }[];
}

/** Response from GET /api/projects/:slug/system-prompt */
export interface ProjectSystemPromptResponse {
  sections: {
    common: string;
    engineSpecific: string;
    bmad?: string;
  };
  engineType: 'sdk' | 'cli';
  isBmadProject: boolean;
  assembled: string;
  resolved: string;
  variables: readonly { name: string; description: string }[];
}

/**
 * Response from GET /api/preferences/codex-instructions (Story 44.6).
 * Codex counterpart of SystemPromptSectionsResponse — separate type on purpose
 * (engine vocabulary separation): no engineType field, the assembly is fixed
 * per provider and independent of the Claude sdk/cli transmission axis.
 */
export interface CodexInstructionsSectionsResponse {
  sections: {
    identity: string;
    /** Sent after `identity` only while `codexAsyncQuestions` is off. */
    questions: string;
    bmad: string;
  };
  userArea?: string;
  variables: readonly { name: string; description: string }[];
}

/** Response from GET /api/projects/:slug/codex-instructions (Story 44.6) — assembled preview */
export interface CodexInstructionsPreviewResponse {
  isBmadProject: boolean;
  assembled: string;
  resolved: string;
  variables: readonly { name: string; description: string }[];
}
