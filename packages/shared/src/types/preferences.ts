/**
 * User Preferences Types
 * Server-side persistent settings (replaces localStorage)
 */

import type { PermissionMode, ThinkingEffort, EngineMode } from './sdk.js';
import type { LintRuleId } from './harness.js';
import type { ObservabilityTokenizer } from './observability.js';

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
  theme?: 'light' | 'dark' | 'system';
  layoutMode?: 'narrow' | 'wide';
  diffLayout?: 'side-by-side' | 'inline';
  // How the agent should address the user (injected into system prompt).
  // Empty or absent → no specific address, and the agent must not guess.
  displayName?: string;
  // Set to true when the onboarding wizard completes. AuthGuard checks this flag
  // to decide whether to redirect to /onboarding.
  onboardingComplete?: boolean;
  permissionMode?: PermissionMode | 'latest';
  /** Stores the actual last-used mode when permissionMode is 'latest' */
  lastPermissionMode?: PermissionMode;
  // Conversation engine (Epic 33). 'sdk' (default) | 'cli'. Fallback = DEFAULT_ENGINE_MODE.
  // Precedence: per-project override > this global > default (computeEffectiveEngineMode).
  engineMode?: EngineMode;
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
  // Story 38.5 — SDK engine process residency. When the persistent SDK stream stays
  // alive across turns, these bound the resource footprint (server-side process
  // lifecycle, NOT traffic shaping). SDK engine only.
  //  · sdkIdleTimeoutMs — close a resident engine after this long with no turn
  //    activity; the next send resumes it from JSONL (no state loss). Default
  //    600000 (10 min). Floored to 10s when >0; 0 disables the idle sweep.
  sdkIdleTimeoutMs?: number;
  //  · sdkMaxResidentEngines — max concurrent resident SDK engines; a new session
  //    over the cap evicts the least-recently-active (LRU). Default 8, clamped to a
  //    64 ceiling; 0 disables the cap.
  sdkMaxResidentEngines?: number;
  commandFavorites?: Array<string | CommandFavoriteEntry>;
  starFavorites?: Record<string, string[]>; // agentId → commands
  defaultModel?: string; // model ID (e.g. 'sonnet', 'claude-opus-4-6') or '' for CLI default
  // Expose credit-only (Mythos-class: Fable/Mythos) models in model pickers.
  // These bill to Anthropic usage credits at the model level rather than the
  // subscription pool, so they stay hidden unless explicitly allowed here.
  // Default OFF. Pickers tag them with a "Credit" badge when shown.
  allowCreditOnlyModels?: boolean;
  chatTimeoutMs?: number; // chat response timeout, default 300000 (5 min)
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
  // Permission sync policy across browsers
  permissionSyncPolicy?: PermissionSyncPolicy;
  // Quick panel settings
  panelDefaultOpen?: boolean;       // Auto-open panel on desktop (default: true)
  panelDefaultSide?: 'left' | 'right' | 'last'; // Default panel side (default: 'right')
  // Allowed read paths outside project root (absolute paths only)
  // Default: [~/.claude] — set broader paths (e.g. home dir) to expand access
  allowedReadPaths?: string[];
  // Auto-approve CLI safety checks in Bypass mode (default: false)
  // When enabled, safety check prompts from the CLI are auto-approved without user confirmation
  autoApproveSafetyChecks?: boolean;
  // What to do when EnterPlanMode runs while the permission button is Bypass (CLI mode).
  //  - 'override' (default): force CLI back to Bypass so no permission prompts appear.
  //  - 'sync': let CLI stay in Plan and sync the Hammoc button to Plan.
  planModeBypassBehavior?: 'override' | 'sync';
  // File checkpointing (enables rewind/restore of file changes)
  enableChatCheckpointing?: boolean;   // default: true (browser chat sessions)
  enableQueueCheckpointing?: boolean;  // default: false (queue runner — can increase JSONL size)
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
}

/** Controls when permission mode changes are broadcast to other browsers viewing the same session */
export type PermissionSyncPolicy = 'streaming' | 'always';

/** Default values for global settings */
export const DEFAULT_PREFERENCES: Required<Pick<UserPreferences, 'theme' | 'defaultModel' | 'permissionMode' | 'chatTimeoutMs' | 'fileExplorerViewMode' | 'showThinkingBlocks' | 'autoCompactEnabled' | 'sdkIdleTimeoutMs' | 'sdkMaxResidentEngines'>> = {
  theme: 'dark',
  defaultModel: '',
  permissionMode: 'default',
  chatTimeoutMs: 300000,
  fileExplorerViewMode: 'grid',
  showThinkingBlocks: true,
  autoCompactEnabled: true,
  // Story 38.5 — resident SDK engine bounds (see UserPreferences docs above).
  sdkIdleTimeoutMs: 600000,
  sdkMaxResidentEngines: 8,
};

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
  notifyQueueStart?: boolean;
  notifyQueueComplete?: boolean;
  notifyQueueError?: boolean;
  notifyQueueInputRequired?: boolean;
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
  notifyQueueStart: boolean;
  notifyQueueComplete: boolean;
  notifyQueueError: boolean;
  notifyQueueInputRequired: boolean;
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
  notifyQueueStart?: boolean;
  notifyQueueComplete?: boolean;
  notifyQueueError?: boolean;
  notifyQueueInputRequired?: boolean;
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
