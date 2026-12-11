/**
 * Chat Store - Zustand store for real-time chat state
 * [Source: Story 4.2 - Task 1, Story 4.5 - Task 1, Story 4.6 - Task 2, Story 4.8 - Task 1]
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import type { PermissionMode, Attachment, ChatUsage, ProjectSettings, ProjectSettingsApiResponse, SubscriptionRateLimit, CodexRateLimitSnapshot, ApiHealthStatus, ThinkingEffort, EngineProvider, CodexSandboxPolicy, CodexApprovalPolicy, CodexSessionSettings, ImageRef, EngineNotice, CodexWriterLockInfo, CodexWriterLockResend } from '@hammoc/shared';
import { getEffectiveContextLimit, COMPACT_COMMAND_ECHO, DEFAULT_CODEX_SANDBOX_POLICY,DEFAULT_CODEX_APPROVAL_POLICY, DEFAULT_PERMISSION_MODE, REPRESENTATIVE_PERMISSION_SETTINGS } from '@hammoc/shared';
import type { UserPreferences } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { useMessageStore } from './messageStore';
import { useChainStore } from './chainStore';
import { usePreferencesStore } from './preferencesStore';
import { debugLog, debugLogger } from '../utils/debugLogger';
// Story 47.5: shared with useStreaming's stop watchdog / reconnect give-up — ONE conversion, three
// call sites. Lives in utils because a store importing the hook would be a cycle.
import { salvageSegmentsToMessages } from '../utils/salvageSegments';
import i18n from '../i18n';
import type { ProjectMention } from '../utils/projectMentions';

/** Delay before showing "waiting" UI (ms) — both sender and passive viewers */
const STREAMING_UI_DELAY_MS = 1000;

// Story 27.3: Branch switch debounce timer — module-level to avoid circular import with useMessageTree
let branchSwitchTimer: ReturnType<typeof setTimeout> | null = null;
export function cancelBranchSwitchTimer() {
  if (branchSwitchTimer) {
    clearTimeout(branchSwitchTimer);
    branchSwitchTimer = null;
  }
}
export function scheduleBranchSwitchEmit(fn: () => void, ms: number) {
  cancelBranchSwitchTimer();
  branchSwitchTimer = setTimeout(() => {
    branchSwitchTimer = null;
    fn();
  }, ms);
}

/** Track the delay timeout so we can cancel if response arrives early */
let streamingDelayTimeoutId: ReturnType<typeof setTimeout> | null = null;

/** Buffer for permission requests that arrive before their tool:call segment */
const pendingPermissionBuffer = new Map<string, string>();

/** Buffer for tool input updates that arrive before their tool:call segment */
const pendingInputBuffer = new Map<string, Record<string, unknown>>();

/** RU-01.2.1 v2 #56: the affordances that step the permission cycle one mode at a time. */
const PERMISSION_CYCLE_ORIGINS = new Set(['button-click', 'button-arrow-forward', 'button-arrow-back', 'shift-tab']);


/** Streaming tool call state */
export interface StreamingToolCall {
  id: string;
  name: string;
  input?: Record<string, unknown>;
  output?: string;
  /** Pictures the tool produced (URL refs — see shared ToolResult.images).
   *  Some tools answer with an image rather than text; `output` alone can only
   *  describe one. */
  images?: ImageRef[];
  startedAt?: number;
  duration?: number;
  /** Story 37.11 (AC4): true when this is a CLI grid screen-scrape (empty input until reload). */
  provisional?: boolean;
}

/** Interactive choice option */
export interface InteractiveChoice {
  label: string;
  description?: string;
  /** AskUserQuestion's per-option preview (mockup, code, table) — multi-line, shown monospaced. */
  preview?: string;
  value: string;
}

/** Individual question in AskUserQuestion (supports up to 4 questions) */
export interface InteractiveQuestion {
  question: string;
  header: string;
  choices: InteractiveChoice[];
  multiSelect?: boolean;
  /**
   * Whether this question can take a free-text ("Other/직접 입력") answer. CLI-engine questions
   * scrape it from the terminal modal (the "Type something" row exists on some modals and not on
   * others — e.g. the resume confirm menu is fixed-options-only); an explicit `false` hides the
   * card's Other button. SDK-mode questions never carry the field (undefined) and always support
   * custom answers, so only `=== false` disables it.
   */
  hasCustomOption?: boolean;
}

/** Interactive segment status */
export type InteractiveStatus = 'waiting' | 'sending' | 'responded' | 'error';

/** Result error data (persisted across completeStreaming) */
export interface ResultErrorData {
  subtype: string;
  errors?: string[];
  totalCostUSD?: number;
  numTurns?: number;
  result: string;
  /** RU-08 v2 #19: a Codex writer lock refused the send — the card offers quit-and-resend */
  codexWriterLock?: CodexWriterLockInfo;
}

/** Stage of a context compaction on screen (see ChatState.compactionPhase). */
export type CompactionPhase = 'running' | 'done';

/**
 * Streaming segment - discriminated union for text, tool, thinking, system, and interactive segments
 *
 * Story 37.11 (AC4): `provisional` on text/thinking/tool marks a CLI grid SCREEN-SCRAPE (the live
 * estimate) vs the file-parsed authoritative copy. The renderer dims a provisional card and shows a
 * color-independent `live` text badge; the turn-end authoritative reload clears the whole streaming
 * segment list, so the distinction disappears on completion. Unset everywhere else (SDK mode never
 * sets it; CLI file-drain / reload leave it unset).
 */
export type StreamingSegment =
  | { type: 'text'; content: string; provisional?: boolean; messageId?: string; createdAt?: string }
  | { type: 'thinking'; content: string; provisional?: boolean; messageId?: string }
  | { type: 'system'; subtype: 'compact' | 'info' | 'abort'; message: string }
  | { type: 'tool'; toolCall: StreamingToolCall; status: 'pending' | 'completed' | 'error'; permissionId?: string; permissionStatus?: 'waiting' | 'approved' | 'denied'; provisional?: boolean }
  | {
      type: 'interactive';
      id: string;
      interactionType: 'permission' | 'question';
      toolCall?: StreamingToolCall;
      choices: InteractiveChoice[];
      questions?: InteractiveQuestion[];
      multiSelect?: boolean;
      /** A runner launch approval that picks the run level (Auto / Bypass). */
      runLevelChoice?: boolean;
      status: InteractiveStatus;
      response?: string | string[] | Record<string, string | string[]>;
      /** A permission card's outcome once answered — kept apart from `response` (display
       *  text) so it reads the same in any language. Unset when this client only knows the
       *  card was answered (settled on reconnect), not how. */
      approved?: boolean;
      errorMessage?: string;
    }
  // Mid-turn steered user message — injected into the RUNNING turn, so it renders
  // at its injection point inside the streaming area (the turn-end authoritative
  // reload then re-derives ordering from the transcript).
  // Story BS-32: `steerId` matches the server's steer:dropped; `dropped` marks
  // a steer the turn dropped unexecuted (dimmed + labelled until the reload).
  | { type: 'user'; content: string; timestamp?: string; steerId?: string; dropped?: boolean }
  // `status` is open-ended (Story 47.4) — see TaskNotificationData in shared.
  | { type: 'task_notification'; taskId: string; status: string; outputFile?: string; summary?: string; toolUseId?: string }
  | { type: 'tool_summary'; summary: string; precedingToolUseIds: string[] }
  // Engine status line — API retry, refusal fallback (see EngineNotice)
  | { type: 'notice'; notice: EngineNotice }
  | { type: 'result_error'; subtype: string; errors?: string[]; totalCostUSD?: number; numTurns?: number; result: string; codexWriterLock?: CodexWriterLockInfo };

/** Type guard for text segments */
export function isTextSegment(seg: StreamingSegment): seg is Extract<StreamingSegment, { type: 'text' }> {
  return seg.type === 'text';
}

/** Type guard for thinking segments */
export function isThinkingSegment(seg: StreamingSegment): seg is Extract<StreamingSegment, { type: 'thinking' }> {
  return seg.type === 'thinking';
}

/** Type guard for tool segments */
export function isToolSegment(seg: StreamingSegment): seg is Extract<StreamingSegment, { type: 'tool' }> {
  return seg.type === 'tool';
}

/** Type guard for system segments */
export function isSystemSegment(
  seg: StreamingSegment
): seg is { type: 'system'; subtype: 'compact' | 'info' | 'abort'; message: string } {
  return seg.type === 'system';
}

/** Type guard for steered-user-message segments */
export function isUserSegment(
  seg: StreamingSegment
): seg is Extract<StreamingSegment, { type: 'user' }> {
  return seg.type === 'user';
}

/** Type guard for interactive segments */
export function isInteractiveSegment(
  seg: StreamingSegment
): seg is StreamingSegment & { type: 'interactive' } {
  return seg.type === 'interactive';
}

/** Type guard for task notification segments */
export function isTaskNotificationSegment(
  seg: StreamingSegment
): seg is StreamingSegment & { type: 'task_notification' } {
  return seg.type === 'task_notification';
}

/** Type guard for tool summary segments */
export function isNoticeSegment(seg: StreamingSegment): seg is Extract<StreamingSegment, { type: 'notice' }> {
  return seg.type === 'notice';
}

/** Append an engine notice — an API retry right after another one updates that line instead. */
export function appendEngineNotice(segments: StreamingSegment[], notice: EngineNotice): StreamingSegment[] {
  const last = segments[segments.length - 1];
  if (notice.kind === 'api_retry' && last?.type === 'notice' && last.notice.kind === 'api_retry') {
    const folded: EngineNotice = { ...notice, errors: [...last.notice.errors, ...notice.errors] };
    return [...segments.slice(0, -1), { type: 'notice', notice: folded }];
  }
  return [...segments, { type: 'notice', notice }];
}

export function isToolSummarySegment(
  seg: StreamingSegment
): seg is StreamingSegment & { type: 'tool_summary' } {
  return seg.type === 'tool_summary';
}

/** Type guard for result error segments */
export function isResultErrorSegment(
  seg: StreamingSegment
): seg is StreamingSegment & { type: 'result_error' } {
  return seg.type === 'result_error';
}

/** The project settings the chat screen keeps: the stored file plus the server-read engine default. */
type StoredProjectSettings = ProjectSettings & Pick<ProjectSettingsApiResponse, 'engineDefaultModel'>;

interface ChatState {
  /** Whether Claude is currently generating a response */
  isStreaming: boolean;
  /** Current streaming session ID */
  streamingSessionId: string | null;
  /** Current streaming message ID */
  streamingMessageId: string | null;
  /** Ordered streaming segments (text/tool interleaved) */
  streamingSegments: StreamingSegment[];
  /** When streaming started */
  streamingStartedAt: Date | null;
  /** Which engine is running the current turn (sent by the server at session init / buffer-replay). */
  streamingEngineMode: 'sdk' | 'cli' | null;
  /**
   * Whose turn is streaming, as the server said when the turn opened (user:message) or when
   * this screen joined it (stream:status): true = the script runner's, false = a person's,
   * undefined = not said (this tab's own send before the server echoes it, an older server).
   * Cleared with the streaming state at turn end (RU-15.2 v2 verify24 신규-A).
   */
  streamingRunnerTurn?: boolean;
  /**
   * RU-01.2.1 v2 verify53 (#58): the latest turn opened here runs on a model picked for the
   * conversation (its own pick, else the recorded one) — said by the server when the turn
   * opened (user:message `modelPicked`) or when this screen joined it (stream:status: the join
   * names the live turn's pick). Its reports then do not name "Default" once the person has
   * set the selector back to Default. Kept past the turn end: a report can trail it, and every
   * later turn re-says it before its own reports.
   */
  streamingTurnModelPicked?: boolean;
  /**
   * Story 32.7: transient CLI-engine generation progress ("↓ N tokens · Ns" parsed
   * from the claude TUI spinner). Live-only — never persisted to messages or the
   * replay buffer; cleared when streaming starts/completes/aborts. null when no
   * progress signal is active (SDK mode never sets it).
   */
  generationProgress: { tokens: number; elapsedSeconds: number; thinking?: boolean } | null;
  /**
   * Story 36.2: CLI pre-generation phase (boot/inject window). Live-only, cleared
   * alongside generationProgress; null when no phase is active (SDK mode never sets it).
   */
  cliPhase: 'launching' | 'submitting' | 'waiting' | null;
  /**
   * Soft CLI screen-stall flag — true while the server reports the reconstructed CLI screen has
   * shown no change for the configured window (looks frozen). Advisory only; the UI offers a Stop.
   * Cleared alongside cliPhase. (CLI mode only; SDK never sets it.)
   */
  cliScreenStalled: boolean;
  /** True while the main response ended but background tasks are still pending. */
  backgroundWaiting: boolean;
  backgroundWaitingSince: number | null;
  backgroundPendingCount: number;
  /**
   * When the last background sign-of-life was observed (epoch ms). The server
   * re-emits the waiting state (throttled ~10s) on every stream yield while the
   * card is up, so each receipt refreshes this; silence leaves it untouched and
   * the card's stale meter grows. Anchors the "N분째 무소식" escalation.
   */
  backgroundLastActivityTs: number | null;
  /** Current permission mode for Agent SDK */
  permissionMode: PermissionMode;
  /** Current context usage data from last SDK response */
  contextUsage: ChatUsage | null;
  /** Subscription rate limit from OAuth polling (null for non-subscription users) */
  subscriptionRateLimit: SubscriptionRateLimit | null;
  /** When (this browser's clock, epoch ms) the server last read `subscriptionRateLimit` from the
   *  usage API — from the value's `checkedAgoMs` at arrival; null with no value. Drives the
   *  "last checked" line and the stale judgment (RU-06.2 v2 #26). */
  subscriptionRateLimitCheckedAt: number | null;
  /** Epoch ms until which the usage API refuses queries (Retry-After window), or null.
   *  Lets the account section explain WHY usage is empty instead of an indefinite "checking". */
  usageThrottledUntil: number | null;
  /** When (this browser's clock) the current `usageThrottledUntil` was learned — only a value
   *  read AFTER it proves probing works again and lifts the stand-down. */
  usageThrottleNotedAt: number | null;
  /** Codex usage snapshot (Story 44.5) — last live observation (turn push or REST read);
   *  null = no data yet or cleared on a codex availability transition. */
  codexRateLimit: CodexRateLimitSnapshot | null;
  /** When `codexRateLimit` arrived (epoch ms) — Codex values are live reads, so arrival is
   *  when they were checked; null with no value. */
  codexRateLimitReceivedAt: number | null;
  /** Clear-generation counter for codexRateLimit: bumped by clearCodexRateLimit
   *  (codex:status-changed). A REST fill captured before a clear carries the stale
   *  generation and is dropped — the client-side mirror of Claude's server-side
   *  in-flight generation guard (Codex live reads have no server layer to do this). */
  codexRateLimitGeneration: number;
  /** Last result error (persisted after completeStreaming clears segments) */
  lastResultError: ResultErrorData | null;
  /** Story BS-32 — ids of the steers THIS tab sent during the running turn
   *  (and of the question cards it answered — RU-08 v2 #9). */
  ownSteerIds: string[];
  /** Story BS-32 — steers the running turn dropped unexecuted (turn-end card source).
   *  RU-08 v2 #9: `kind: 'answer'` — a Codex question answer the turn ended without delivering. */
  droppedSteers: Array<{ id: string; content: string; restored: boolean; kind?: 'answer' }>;
  /** Story BS-32 — one-shot text for the input box; ChatInput applies and consumes it.
   *  Story 63.4: a fill can carry the `@` project picks that go with its text.
   *  `refused`: the text of a send the server refused before it reached the conversation —
   *  the input box puts that send's attachments back with it (RU-01.2.1 v2 verify2 #34). */
  inputRestore: { text: string; seq: number; replace?: boolean; mentions?: ProjectMention[]; refused?: string } | null;
  /** The latest resend of a refused send by the Codex writer-lock card (RU-01.2.1 v2 verify38
   *  #52), with the text that went. The server tells every viewer of the conversation
   *  (verify39): an input box holding that text unchanged takes it — and the attachments
   *  the refusal returned with it — back. A new object per resend. verify40: delivered
   *  again when the conversation is opened while the resend is kept, and with `back` when
   *  the resend was refused again — the input box handles each `id` (and its `back`) once
   *  per tab. */
  refusedInputResent: CodexWriterLockResend | null;
  /** Selected model for next message */
  selectedModel: string;
  /**
   * True once `selectedModel` is pinned to THIS session — by an explicit user
   * pick (setSelectedModel) or by the session-record restore on join. Drives
   * the `modelExplicit` send flag (the server records only flagged picks on the
   * session record) and guards the join restore from stomping a fresher pick.
   * Cleared on session switch (resetSelectedModel). The claude mirror of
   * `codexControlTouches`, split per-axis because model and effort are picked
   * independently.
   */
  modelTouched: boolean;
  /** Selected thinking effort for next message */
  selectedEffort: ThinkingEffort | undefined;
  /** Same session-pin marker as `modelTouched`, for `selectedEffort` /
   *  the `effortExplicit` send flag. */
  effortTouched: boolean;
  /**
   * True once `permissionMode` is pinned to THIS conversation — a pick in this
   * view (setPermissionMode), the join answer's remembered / live-engine mode,
   * or another viewer's change broadcast. False while the mode is still the
   * default-chain resolution (resetPermissionMode): only then may a late
   * project-settings or preferences arrival re-resolve it. Cleared on
   * conversation switch.
   */
  permissionTouched: boolean;
  /** Actual model reported by SDK (from session init) */
  activeModel: string | null;
  /** Global thinking blocks expanded state (all blocks share this) */
  thinkingExpanded: boolean;
  /**
   * Where a context compaction stands on this screen — 'running' (compacting now),
   * 'done' (finished, the reply is being rebuilt) or null (none). The indicator's
   * words follow it, so it is a stage the engine announced, not a guess
   * (RU-03.2.1 v2 verify45 신규-A).
   */
  compactionPhase: CompactionPhase | null;
  /** Whether this session was taken over by another browser (locks UI until refresh) */
  isSessionLocked: boolean;
  /** Ticks at every turn boundary on this screen — a completion, an abort, and a local
   *  send (a new turn). The turn-scoped timers in useStreaming read it as turn identity. */
  streamCompleteCount: number;
  /** Project-level settings for override application — the settings response, so it also carries
   *  the engine default the server read (RU-03.3 v2 verify14 #33) */
  projectSettings: StoredProjectSettings | null;
  /** The project `projectSettings` was read for (RU-03.2.1 v2 #44) — the chat page drops
   *  another project's values when it opens a conversation of a different project. */
  projectSettingsSlug: string | null;
  /** API health status from server polling */
  apiHealth: ApiHealthStatus | null;
  /** Whether a rewind operation is in progress */
  isRewinding: boolean;
  /** Last dryRun result for rewind confirmation dialog */
  lastDryRunResult: {
    filesChanged?: string[];
    insertions?: number;
    deletions?: number;
  } | null;
  /** Story 25.9: Whether a summarize operation is in progress */
  isSummarizing: boolean;
  /** Story 25.9: UUID of the message being summarized */
  summarizingMessageUuid: string | null;
  /** UUID of the message currently being edited (inline edit form open) */
  editingMessageUuid: string | null;
  /**
   * Story 57.4: the open edit form's text, kept here (not in the form) so a bubble
   * that scrolls out of the virtualized list and back gets its draft back.
   * null = the form has not reported a draft yet (it starts from the message text).
   */
  editingDraft: string | null;
  /** Story 57.4: the open edit was seeded by a summary (Story 25.9 hint shown). */
  editingIsSummary: boolean;
  /** Story 57.4: the edit form should take focus when it mounts — once, on open. */
  editingNeedsFocus: boolean;
  /** Story 25.11: forked session ID from session:forked event (triggers navigation) */
  forkedSessionId: string | null;
  /**
   * Story 41.4: the server-minted session id when it differs from the page's
   * session (codex birth: the Hammoc sessionId IS the codex threadId, so the
   * client-preallocated UUID is replaced at init). ChatPage navigates
   * (replace) to it — otherwise a refresh of the stale unborn URL finds no
   * record. Claude engines always honor the preallocated id (SDK sessionId /
   * CLI --session-id), so this never fires for them.
   */
  rekeyedSessionId: string | null;
  /** Story 27.3: Whether the user is in branch viewer (read-only) mode */
  isBranchViewerMode: boolean;
  /** Story 27.3: Accumulated branch selections for multi-level navigation */
  viewerBranchSelections: Record<string, number>;
  /**
   * Epic 41 (Story 41.4): the open session's engine identity. Resolution
   * precedence (SM decision 6): live join/replay payloads (stream:history /
   * stream:buffer-replay / session:created|resumed) > session-list cache >
   * 'claude' default. Reset to 'claude' on session switch; the EngineSelector
   * overrides it pre-birth on an unborn session. NEVER derived from engineMode
   * (two-axis vocabulary — a codex stream still carries the Claude transmission
   * preference in engineMode).
   */
  currentSessionProvider: EngineProvider;
  /**
   * Whether `currentSessionProvider` rests on evidence rather than on the
   * post-reset default. False from a session switch until something with
   * authority speaks — the list cache, a join/replay payload, the unborn seed,
   * or a user click.
   *
   * The default is 'claude', so an unresolved codex session reads as claude
   * until its history payload lands. That payload is exactly what a connection
   * flap delays, and surfaces that key off the provider would then state a
   * guess as fact (the Claude usage windows on a codex session, at 0%).
   * Provider-specific surfaces that cannot be neutral should render nothing
   * while this is false on a born session.
   */
  providerResolved: boolean;
  /**
   * Story 44.2: why the unborn-session seed fell back from the CONFIGURED
   * default provider to an available one (AC3 — no silent fallback). Rendered
   * by EngineSelector as a one-line notice; null when no fallback happened.
   * Cleared on session switch (resetCodexSessionState) and by a user touch.
   */
  providerSeedNotice: {
    configured: EngineProvider;
    reason: 'codex-not-installed' | 'codex-not-authenticated' | 'claude-not-connected';
  } | null;
  /**
   * Story 44.2: true once the USER explicitly picked a provider for the unborn
   * session (EngineSelector click / explicit `engine` URL param). The seed
   * effect never overwrites a touched selection — structural guarantee that
   * seeding cannot clobber a human choice (SM Decision 2).
   */
  providerSelectionTouched: boolean;
  /**
   * Codex-native input control state (Story 41.4) — session-scoped like
   * selectedModel, seeded from the shared pinned defaults, reset on session
   * switch, and restored from the session's last runtime settings on join.
   */
  /** Selected Codex model ('' = Codex config default ⇒ omit from payload) */
  selectedCodexModel: string;
  /**
   * Selected Codex reasoning-effort level ('' = config default ⇒ omit from
   * payload, BS-13). Open catalog vocabulary — never Claude's ThinkingEffort.
   */
  selectedCodexEffort: string;
  /**
   * Selected Codex service tier — catalog id, e.g. `priority` = "Fast" ('' =
   * 기본 = the Codex config tier ⇒ omit from payload, BS-31). Open vocabulary.
   */
  selectedCodexServiceTier: string;
  codexSandboxPolicy: CodexSandboxPolicy;
  codexApprovalPolicy: CodexApprovalPolicy;
  /** User selections in this view, including explicit clears back to defaults.
   *  Per axis: the defaults-chain seed (44.3) and the runtime restore both skip
   *  exactly the axes a person picked and fill the rest (RU-03.2.1 v2 #37 — a
   *  single "any axis touched" flag used to make the seed drop all five). */
  codexControlTouches: Partial<Record<keyof CodexSessionSettings, true>>;
  /** Join identified a born Codex session, including legacy entries without a snapshot. */
  codexSettingsRestored: boolean;
  /**
   * BS-47: the project's settings decide every send's model, effort and permission
   * (the input bar offers no pickers). Set by the page for the representative's
   * conversations; per-session picks and restored values are not sent.
   */
  runSettingsPinned: boolean;
}

interface SendMessageOptions {
  /** Project working directory path */
  workingDirectory: string;
  /** Session ID for resuming existing session */
  sessionId?: string;
  /** Whether to resume an existing session */
  resume?: boolean;
  /** Image attachments */
  attachments?: Attachment[];
  /** Assistant UUID to branch from (Story 25.7) */
  resumeSessionAt?: string;
  /** User message UUID for file rewind (Story 25.7) */
  rewindToMessageUuid?: string;
  /** Expected total branch count after this edit */
  expectedBranchTotal?: number;
  /** Fork to a new session from the branch point (Story 25.11) */
  forkSession?: boolean;
}

interface ChatActions {
  /** Set streaming state */
  setStreaming: (streaming: boolean) => void;
  /** Send message via WebSocket */
  sendMessage: (content: string, options: SendMessageOptions) => void;
  /** Start streaming a new message */
  startStreaming: (sessionId: string, messageId: string) => void;
  /** Append content to the current streaming text segment. Story 37.11: `provisional` marks a CLI grid screen-scrape (dimmed + live-badged). */
  appendStreamingContent: (content: string, provisional?: boolean, messageId?: string) => void;
  /** Append content to the current streaming thinking segment. Story 37.11: `provisional` per above.
   *  `messageId` = block-stable chunk id — deltas of one thinking block re-attach to their segment by id. */
  addStreamingThinking: (content: string, provisional?: boolean, messageId?: string) => void;
  /** Add a streaming tool call segment */
  addStreamingToolCall: (toolCall: StreamingToolCall) => void;
  /** Update a streaming tool call's input. Set buffer=true to queue the update if the segment doesn't exist yet. */
  updateStreamingToolCallInput: (toolCallId: string, input: Record<string, unknown>, buffer?: boolean) => void;
  /** Update a streaming tool call result and status. Story 37.11: `provisional` keeps the card live-badged (grid flip).
   *  `images` carries pictures the tool produced (URL refs) for tools that answer with one. */
  updateStreamingToolCall: (toolCallId: string, result: string, isError?: boolean, provisional?: boolean, images?: ImageRef[]) => void;
  /** Complete streaming: convert segments to HistoryMessages and clear state */
  completeStreaming: () => void;
  /** Abort streaming and clear state */
  abortStreaming: () => void;
  /** Abort response: user-initiated abort with server notification and message preservation */
  abortResponse: () => void;
  /** Set permission mode. `origin` tags the initiating affordance for PERM-TRACE diagnostics. */
  setPermissionMode: (mode: PermissionMode, origin?: string) => void;
  /** Update context usage from server */
  setContextUsage: (usage: ChatUsage) => void;
  /** Reset context usage (on session change) */
  resetContextUsage: () => void;
  /** Update subscription rate limit from polling (null = unknown, e.g. right after an account switch) */
  setSubscriptionRateLimit: (rateLimit: SubscriptionRateLimit | null) => void;
  /** Update the usage-API throttle window (from /account/usage responses) */
  setUsageThrottledUntil: (until: number | null) => void;
  /** Set the codex usage snapshot (Story 44.5). Pass `generation` from a REST fill
   *  (captured before the fetch) so a fill that raced a clear is dropped; WS turn
   *  pushes omit it (inherently live at emission). */
  setCodexRateLimit: (snapshot: CodexRateLimitSnapshot, generation?: number) => void;
  /** Clear codex usage + bump the generation (codex:status-changed transitions). */
  clearCodexRateLimit: () => void;
  /** Update API health status from server */
  setApiHealth: (health: ApiHealthStatus) => void;
  /** Clear leftover streaming segments (on session switch) */
  clearStreamingSegments: (forGeneration?: number) => void;
  /** Update streaming sessionId without resetting segments (for late sessionId arrival) */
  updateStreamingSessionId: (sessionId: string) => void;
  /** Add a system segment (e.g., context compaction notification, info messages) */
  /** Mid-turn steered user message — appended at the live stream position. */
  addUserSegment: (content: string, timestamp?: string, steerId?: string) => void;
  /** Story BS-32 — remember a steer id this tab is about to send. */
  registerOwnSteer: (steerId: string) => void;
  /**
   * Story BS-32 — the server dropped these steers unexecuted: dim their bubbles,
   * keep them for the turn-end card, and — for this tab's own, once each — queue
   * their text for the input box. Idempotent per id (a reconnect replay repeats it).
   */
  applyDroppedSteers: (steers: Array<{ id: string; content: string; kind?: 'answer' }>) => void;
  /** Story 59.2 — this tab's message never reached the conversation (its
   * interjection record failed, or the server refused it before its turn): queue its
   * text for the input box. `refused`: the message itself came back, so its
   * attachments go back too. */
  restoreInput: (text: string, opts?: { refused?: boolean }) => void;
  /** BS-47: put this text in the input in place of what is there (a suggestion was picked — nothing is sent). */
  fillInput: (text: string, mentions?: ProjectMention[]) => void;
  /** RU-01.2.1 v2 verify38 #52 — the card resent the refused send `content`: an input box holding its returned copy gives it back. */
  noteRefusedInputResent: (resend: CodexWriterLockResend) => void;
  /** Story BS-32 — the input box applied the restore request with this seq. */
  consumeInputRestore: (seq: number) => void;
  addSystemSegment: (message: string, subtype?: 'compact' | 'info' | 'abort') => void;
  /** Add an interactive segment (permission request or AskUserQuestion) */
  addInteractiveSegment: (segment: {
    id: string;
    interactionType: 'permission' | 'question';
    toolCall?: StreamingToolCall;
    choices: InteractiveChoice[];
    questions?: InteractiveQuestion[];
    multiSelect?: boolean;
    runLevelChoice?: boolean;
  }) => void;
  /** Respond to an interactive segment (update status + emit via WebSocket) */
  respondToInteractive: (
    segmentId: string,
    response: { approved: boolean; value?: string | string[] | Record<string, string | string[]> }
  ) => void;
  /** Set permission request on a tool segment */
  setToolPermission: (toolCallId: string, permissionId: string) => void;
  /** Respond to a tool permission (approve/deny) and emit via WebSocket */
  respondToolPermission: (toolCallId: string, approved: boolean) => void;
  /** Update a tool call's elapsed time from tool_progress event */
  updateToolProgress: (toolUseId: string, elapsedTimeSeconds: number) => void;
  /** Add a task notification segment */
  addTaskNotification: (data: { taskId: string; status: string; outputFile?: string; summary?: string; toolUseId?: string }) => void;
  /** Add a tool summary segment */
  addToolSummary: (summary: string, precedingToolUseIds: string[]) => void;
  addEngineNotice: (notice: EngineNotice) => void;
  /** Add a result error segment and persist it */
  addResultError: (data: ResultErrorData) => void;
  /** Start optimistic streaming delay (for passive viewers receiving user:message) */
  startStreamingDelay: (sessionId: string) => void;
  /** Restore streaming state for background stream reconnection */
  restoreStreaming: (sessionId: string) => void;
  /** Set model for next message */
  setSelectedModel: (model: string) => void;
  /** Reset selected model to user's default preference */
  resetSelectedModel: () => void;
  /** Set thinking effort for next message */
  setSelectedEffort: (effort: ThinkingEffort | undefined) => void;
  /** Reset selected effort to user's default preference */
  resetSelectedEffort: () => void;
  /** Reset permission mode to user's default preference. `trigger` tags the caller for PERM-TRACE diagnostics. */
  resetPermissionMode: (trigger?: string) => void;
  /** Set active model reported by SDK — a turn's report of the model it ran. Not taken while
   *  the selector is set back to Default here and that turn ran on a pick (#58). */
  setActiveModel: (model: string | null) => void;
  /** Toggle all thinking blocks expanded/collapsed */
  toggleThinkingExpanded: () => void;
  /** Set project settings for override application — with the project they were read for */
  setProjectSettings: (settings: StoredProjectSettings | null, projectSlug: string | null) => void;
  /** BS-47: sends take their run settings from the project settings (see runSettingsPinned) */
  setRunSettingsPinned: (pinned: boolean) => void;
  /** Emit session:rewind-files event to server */
  rewindFiles: (sessionId: string, workingDirectory: string, messageUuid: string, dryRun?: boolean) => void;
  /** Set isRewinding state */
  setIsRewinding: (isRewinding: boolean) => void;
  /** Story 32.7: set/clear the transient CLI generation-progress signal (null clears) */
  setGenerationProgress: (progress: { tokens: number; elapsedSeconds: number; thinking?: boolean } | null) => void;
  /** Story 36.2: set/clear the CLI pre-generation phase (null = phase done / hand off to progress) */
  setCliPhase: (phase: 'launching' | 'submitting' | 'waiting' | null) => void;
  /** Set/clear the soft CLI screen-stall flag (from the cli:screen-stall signal). */
  setCliScreenStalled: (stalled: boolean) => void;
  /**
   * Set/clear the background-waiting state (main response done, background tasks pending).
   * `waitingElapsedMs` is the server's measure of how long this wait has run; when present
   * it fixes the start (a follow-up that lowered and re-raised the card does not restart it).
   */
  setBackgroundWaiting: (waiting: boolean, pendingCount: number, waitingElapsedMs?: number) => void;
  /** Set last dryRun result for confirmation dialog */
  setLastDryRunResult: (result: ChatState['lastDryRunResult']) => void;
  /** Clear last dryRun result (dialog close/cancel) */
  clearLastDryRunResult: () => void;
  /** Story 25.9: Set summarizing state */
  setSummarizing: (isSummarizing: boolean, messageUuid?: string | null) => void;
  /** Open (uuid) or close (null) the inline edit form; either way the draft starts over */
  setEditingMessageUuid: (uuid: string | null) => void;
  /** Story 57.4: the edit form's current text */
  setEditingDraft: (draft: string) => void;
  /** Story 57.4: the edit form took focus — later remounts must not steal it again */
  consumeEditingFocus: () => void;
  /**
   * Story 25.9 → 57.4: a summary arrived — open the target's edit form seeded with it.
   * Handled here instead of in the target bubble, which may not be mounted.
   */
  openSummaryEdit: (messageId: string, summary: string) => void;
  /** Story 25.11: set forked session ID (triggers navigation) */
  setForkedSessionId: (id: string) => void;
  /** Story 25.11: clear forked session ID */
  clearForkedSessionId: () => void;
  /** Story 41.4: clear the rekeyed session id (after navigation) */
  clearRekeyedSessionId: () => void;
  /** Story 27.3: Enter branch viewer mode */
  enterBranchViewer: () => void;
  /** Story 27.3: Exit branch viewer mode. Pass { skipEmit: true } only where the
   *  screen reloads anyway (session switch, stream start). A named option, not a
   *  positional flag: the function is wired straight into click handlers, and a
   *  click event passed as a positional flag read as "skip" (RU-03.2.1 v2 #35). */
  exitBranchViewer: (opts?: { skipEmit?: boolean }) => void;
  /** Story 27.3: Accumulate branch selection for multi-level navigation */
  updateViewerSelection: (selectionKey: string, newIndex: number) => void;
  /** Story 41.4: set the open session's engine identity (join payloads / list cache / EngineSelector).
   *  Story 44.2: USER-path setter — also marks providerSelectionTouched so the seed never overrides it. */
  setCurrentSessionProvider: (provider: EngineProvider) => void;
  /**
   * Story 44.2: SEED-path setter for the unborn session — applies the
   * default-provider chain result WITHOUT marking the selection as touched
   * (so a later user click still wins, and the seed itself can never be
   * mistaken for a human choice). `notice` carries the AC3 fallback reason
   * (null = configured provider was available, no fallback).
   */
  seedSessionProvider: (provider: EngineProvider, notice?: ChatState['providerSeedNotice']) => void;
  /**
   * PAYLOAD path: the engine identity carried by a join / replay / created /
   * resumed payload. Records the value whatever it is — a payload saying
   * 'claude' is evidence too, and only by taking it can a genuine claude
   * session be told apart from one merely sitting at the default.
   *
   * Does NOT mark `providerSelectionTouched`: that flag answers "did a human
   * or the session's own identity decide this", which the 44.2 seed logic
   * reads, and widening it here would change that answer.
   */
  resolveSessionProvider: (provider: EngineProvider) => void;
  /** Story 41.4: Codex control setters (session-scoped, effective from the next send). Each marks its own axis in `codexControlTouches` (44.3, RU-03.2.1 v2 #37). */
  setSelectedCodexModel: (model: string) => void;
  /** BS-13: reasoning-effort level setter ('' = back to config default) */
  setSelectedCodexEffort: (effort: string) => void;
  /** BS-31: service-tier setter ('' = back to the Codex config tier) */
  setSelectedCodexServiceTier: (serviceTier: string) => void;
  setCodexSandboxPolicy: (policy: CodexSandboxPolicy) => void;
  setCodexApprovalPolicy: (policy: CodexApprovalPolicy) => void;
  /**
   * Story 44.3 SEED path: apply the codex defaults chain to the session
   * controls WITHOUT marking them touched — a later user pick always wins, and
   * an axis the user already picked keeps that pick (per axis, like the restore).
   * Values arrive pre-resolved ('' = keep config default for model/effort/service tier).
   */
  seedCodexDefaults: (values: {
    model: string;
    effort: string;
    serviceTier: string;
    approvalPolicy: CodexApprovalPolicy;
    sandboxPolicy: CodexSandboxPolicy;
  }) => void;
  /** Restore runtime settings without overwriting controls the user changed in this view. */
  restoreCodexSessionSettings: (values: Partial<CodexSessionSettings>) => void;
  /** Story 41.4: reset provider + codex controls to defaults (on session switch) */
  resetCodexSessionState: () => void;
}

type ChatStore = ChatState & ChatActions;

/**
 * BS-46: the Claude effort a send carries and the input shows — a pick made in
 * this session wins; otherwise the project's `effortOverride`, then the global
 * default the store was seeded with (the model chain's shape).
 */
export function effectiveClaudeEffort(
  s: Pick<ChatState, 'selectedEffort' | 'effortTouched' | 'projectSettings'>,
): ThinkingEffort | undefined {
  return s.effortTouched ? s.selectedEffort : (s.projectSettings?.effortOverride ?? s.selectedEffort);
}

/**
 * RU-01.2.1 v2 #58: the axes the person set back to "Default" in this conversation. They
 * ride the send (and a queued item) so the server drops the conversation's recorded pick
 * for them instead of running on it — "no model" alone is also what a turn the server
 * opens on its own sends. An axis never touched here says nothing: the join reply may
 * still restore a recorded pick into it.
 */
export function claudeDefaultPicks(
  s: Pick<ChatState, 'selectedModel' | 'modelTouched' | 'selectedEffort' | 'effortTouched'>,
): { model: { modelDefault?: true }; effort: { effortDefault?: true } } {
  return {
    model: s.modelTouched && !s.selectedModel ? { modelDefault: true } : {},
    effort: s.effortTouched && !s.selectedEffort ? { effortDefault: true } : {},
  };
}

/**
 * The Codex mirror of claudeDefaultPicks (RU-08 v2 verify48 신규-A): an axis the person set
 * back to "Default (Codex config)" here rides the send as modelDefault / effortDefault — the
 * server then leaves it empty (the engine re-asserts the config default, the record pick is
 * cleared). A Codex send with no model is otherwise a turn that says nothing about it, which
 * the server runs on the conversation's recorded pick, as for a turn it opens itself.
 */
export function codexDefaultPicks(
  s: Pick<ChatState, 'selectedCodexModel' | 'selectedCodexEffort' | 'codexControlTouches'>,
): { modelDefault?: true; effortDefault?: true } {
  return {
    ...(s.codexControlTouches.model && !s.selectedCodexModel ? { modelDefault: true as const } : {}),
    ...(s.codexControlTouches.effort && !s.selectedCodexEffort ? { effortDefault: true as const } : {}),
  };
}

/** A pinned Codex send (BS-47): an axis the project leaves at Default says so, as
 * codexDefaultPicks does for a person's Default — the server would otherwise run the turn on
 * the conversation's recorded pick. */
export function pinnedCodexDefaultPicks(run: { model?: string; codexEffort?: string }): { modelDefault?: true; effortDefault?: true } {
  return {
    ...(run.model ? {} : { modelDefault: true as const }),
    ...(run.codexEffort ? {} : { effortDefault: true as const }),
  };
}

/**
 * BS-47: the run settings a send carries when the project pins them — each axis
 * from the project setting, then the global default (the seed chains' shape),
 * never from this conversation's picks or restored values. Permission falls back
 * to Auto, the representative's default. Each engine in its own vocabulary.
 */
export function pinnedRunSettings(
  provider: EngineProvider,
  ps: ProjectSettings | null,
  prefs: UserPreferences,
): {
  permissionMode?: PermissionMode;
  model?: string;
  effort?: ThinkingEffort;
  codexEffort?: string;
  codexServiceTier?: string;
  codexApprovalPolicy?: CodexApprovalPolicy;
  codexSandboxPolicy?: CodexSandboxPolicy;
} {
  const auto = REPRESENTATIVE_PERMISSION_SETTINGS.auto;
  if (provider === 'codex') {
    const model = ps?.codexModelOverride || prefs.codexDefaultModel;
    const codexEffort = ps?.codexEffortOverride || prefs.codexDefaultEffort;
    const codexServiceTier = ps?.codexServiceTierOverride || prefs.codexDefaultServiceTier;
    return {
      ...(model ? { model } : {}),
      ...(codexEffort ? { codexEffort } : {}),
      ...(codexServiceTier ? { codexServiceTier } : {}),
      codexApprovalPolicy: ps?.codexApprovalPolicyOverride ?? auto.codexApprovalPolicyOverride,
      codexSandboxPolicy: ps?.codexSandboxPolicyOverride ?? auto.codexSandboxPolicyOverride,
    };
  }
  const model = ps?.modelOverride || prefs.defaultModel;
  const effort = ps?.effortOverride ?? prefs.defaultEffort;
  return {
    permissionMode: ps?.permissionModeOverride ?? auto.permissionModeOverride,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/**
 * Whether a sent text is a real compaction command — the one judgment the sender
 * and every receiver (live echo, mid-turn replay) share (RU-03.1 v2 verify29 신규-A).
 * The engine compacts on the bare `/compact` echo; on codex only an existing thread
 * (a new session's '/compact' is plain text to the model). `existingConversation`
 * is the send's `resume` on the sending side, and "the conversation already has
 * messages" on a receiving side — the same rule the chat screen uses to set `resume`.
 * A real compaction command's echo is not drawn as a user bubble: the history view
 * hides it behind the compact boundary it lands after (`isHiddenCompactEcho`).
 */
export function isCompactionCommand(content: string, provider: EngineProvider, existingConversation: boolean): boolean {
  return content.trim() === COMPACT_COMMAND_ECHO && (provider !== 'codex' || existingConversation);
}

export const useChatStore = create<ChatStore>((set, get) => ({
  // State
  isStreaming: false,
  streamingSessionId: null,
  streamingMessageId: null,
  streamingSegments: [],
  streamingStartedAt: null,
  streamingEngineMode: null,
  streamingRunnerTurn: undefined,
  generationProgress: null,
  cliPhase: null,
  cliScreenStalled: false,
  backgroundWaiting: false,
  backgroundWaitingSince: null,
  backgroundLastActivityTs: null,
  backgroundPendingCount: 0,
  lastResultError: null,
  ownSteerIds: [],
  droppedSteers: [],
  inputRestore: null,
  refusedInputResent: null,
  selectedModel: '',
  modelTouched: false,
  effortTouched: false,
  permissionTouched: false,
  // Seed from cached preferences so a fresh chatStore (page reload, first mount) immediately
  // reflects the user's saved default. Without this, selectedEffort starts as undefined and
  // the model selector falls back to the SDK default (e.g. XHigh on Opus 4.7+) until something
  // explicitly calls resetSelectedEffort. preferencesStore.init() also re-syncs after the
  // server fetch completes — see usePreferencesStore.init.
  selectedEffort: usePreferencesStore.getState().preferences.defaultEffort,
  activeModel: null,
  thinkingExpanded: false,
  compactionPhase: null,
  isSessionLocked: false,
  streamCompleteCount: 0,
  projectSettings: null,
  projectSettingsSlug: null,
  permissionMode: (() => {
    const prefs = usePreferencesStore.getState().preferences;
    if (prefs.permissionMode === 'latest') return prefs.lastPermissionMode ?? DEFAULT_PERMISSION_MODE;
    return prefs.permissionMode ?? DEFAULT_PERMISSION_MODE;
  })(),
  contextUsage: null,
  subscriptionRateLimit: null,
  subscriptionRateLimitCheckedAt: null,
  usageThrottledUntil: null,
  usageThrottleNotedAt: null,
  codexRateLimit: null,
  codexRateLimitReceivedAt: null,
  codexRateLimitGeneration: 0,
  apiHealth: null,
  isRewinding: false,
  lastDryRunResult: null,
  isSummarizing: false,
  summarizingMessageUuid: null,
  editingMessageUuid: null,
  editingDraft: null,
  editingIsSummary: false,
  editingNeedsFocus: false,
  forkedSessionId: null,
  rekeyedSessionId: null,
  isBranchViewerMode: false,
  viewerBranchSelections: {},
  currentSessionProvider: 'claude',
  providerResolved: false,
  providerSeedNotice: null,
  providerSelectionTouched: false,
  selectedCodexModel: '',
  selectedCodexEffort: '',
  selectedCodexServiceTier: '',
  codexSandboxPolicy: DEFAULT_CODEX_SANDBOX_POLICY,
  codexApprovalPolicy: DEFAULT_CODEX_APPROVAL_POLICY,
  codexControlTouches: {},
  codexSettingsRestored: false,
  runSettingsPinned: false,

  // Actions
  setStreaming: (streaming: boolean) => set({ isStreaming: streaming }),

  sendMessage: (content: string, options: SendMessageOptions) => {
    const socket = getSocket();
    const { workingDirectory, sessionId, resume, attachments, resumeSessionAt, rewindToMessageUuid, expectedBranchTotal, forkSession } = options;

    const msgState = useMessageStore.getState();
    debugLog.state('sendMessage', {
      content: content.slice(0, 50),
      sessionId,
      resume,
      currentMsgCount: msgState.messages.length,
      currentMsgTypes: msgState.messages.map(m => m.type),
      segmentCount: get().streamingSegments.length,
    });

    // Clear any existing delay timeout
    if (streamingDelayTimeoutId) {
      clearTimeout(streamingDelayTimeoutId);
      streamingDelayTimeoutId = null;
    }

    // Clear stale segments from previous response.
    // Story 47.5 (AC3): when the previous turn was REPLACED, these segments are its only on-screen
    // copy — the server skips the confirmed broadcast for a replaced stream (isStreamReplaced), so
    // wiping them here made the previous answer vanish the moment the next message was sent. The
    // server's skip is CORRECT and stays untouched: it exists so a stale turn's data cannot
    // overwrite the new stream's client state. The content is already in the server buffer and the
    // session JSONL, so this is a DISPLAY-layer patch only — "fix it by making the server emit
    // anyway" would reopen exactly the overwrite the skip prevents.
    // Normal completion is unaffected: completeStreaming already emptied the segments, so this
    // branch does not run and addMessages is never called.
    // Frame buffer: the hook's flushChunkQueue is an effect-local closure and is NOT reachable from
    // the store — deliberately not wired through (a layer-crossing mechanism costs more than what it
    // would save). The previous turn already ended or was stopped, so its rAF flushed long ago; the
    // only case that can hold text is "tab hidden → rAF paused → send right after returning", and
    // returning resumes the rAF, which flushes. The residue is at most one frame.
    // ISSUE-122: only segments of THIS conversation's stream are its previous turn — ones no
    // stream of it owns (left by another conversation) are dropped, never recorded here.
    if (get().streamingSegments.length > 0) {
      const owner = get().streamingSessionId;
      if (owner === 'pending' || (!!owner && owner === sessionId)) {
        const salvaged = salvageSegmentsToMessages(get().streamingSegments, get().streamingMessageId, Date.now());
        if (salvaged.length > 0) {
          debugLog.state('sendMessage salvage: preserving replaced turn before clearing segments', { count: salvaged.length });
          useMessageStore.getState().addMessages(salvaged);
        }
      }
      set({ streamingSegments: [] });
    }
    // Set isStreaming true immediately (disables input), but delay the visual "waiting" UI.
    // If server responds (session:created/resumed) before the delay, startStreaming cancels it.
    // For /compact command, the compaction is running from the send. An automatic
    // compaction is announced by the engine's own signals (start / boundary).
    // (On a codex session the engine compacts only an existing thread — a new
    // session's '/compact' is plain text to the model.)
    // lastResultError must clear HERE (the send moment), not only in startStreaming:
    // the active sender skips startStreaming when the waiting-UI timer seeds
    // streamingSessionId before session:created/resumed arrives (always the case for
    // codex — per-turn spawn+handshake exceeds the 1s delay), so a stale error card
    // from a previous turn would reappear at the bottom after every completed turn.
    const isCompactCommand = isCompactionCommand(content, get().currentSessionProvider, !!options.resume);
    // A send opens a new turn even on top of a stopped one still on screen (stop → send):
    // tick the turn counter so that turn's timers do not take this one for it.
    set({ isStreaming: true, compactionPhase: isCompactCommand ? 'running' : null, lastResultError: null, streamCompleteCount: get().streamCompleteCount + 1 });

    // Show "waiting" UI after delay (optimistic — before server confirms)
    streamingDelayTimeoutId = setTimeout(() => {
      const state = get();
      if (state.isStreaming && state.streamingSegments.length === 0 && !state.streamingSessionId) {
        set({
          streamingSessionId: sessionId ?? 'pending',
          streamingMessageId: 'pending',
          streamingSegments: [],
          streamingStartedAt: new Date(),
        });
      }
      streamingDelayTimeoutId = null;
    }, STREAMING_UI_DELAY_MS);

    // ── Story 41.4: Codex payload branch. A codex session sends the
    // Codex-native axes and NOTHING from the Claude vocabulary: no
    // permissionMode, no effort, and NEVER the Claude model fallback chain
    // (selectedModel → project modelOverride → preferences default — sending
    // 'opus' to codex is a live upstream rejection). `images` is SHARED
    // vocabulary since BS-14 (image support measured GO; the server stores
    // them and hands the engine file paths). `provider` rides ONLY the unborn
    // first send; on resume the server record is the single routing source
    // (a mismatch is rejected).
    // BS-47: a pinned project's settings replace every per-session pick below.
    const pinned = get().runSettingsPinned
      ? pinnedRunSettings(get().currentSessionProvider, get().projectSettings, usePreferencesStore.getState().preferences)
      : null;

    if (get().currentSessionProvider === 'codex') {
      if (pinned) {
        socket.emit('chat:send', {
          content,
          workingDirectory,
          sessionId,
          resume,
          ...(resume ? {} : { provider: 'codex' as const }),
          ...pinned,
          ...pinnedCodexDefaultPicks(pinned),
          images: attachments?.map(a => ({ mimeType: a.mimeType, data: a.data, name: a.name })),
          ...(forkSession ? { forkSession: true } : {}),
        });
        return;
      }
      socket.emit('chat:send', {
        content,
        workingDirectory,
        sessionId,
        resume,
        ...(resume ? {} : { provider: 'codex' as const }),
        ...(get().selectedCodexModel ? { model: get().selectedCodexModel } : {}),
        ...codexDefaultPicks(get()),
        // BS-13: explicit reasoning level only — unset/toggled-off ⇒ omitted
        // (config-default behavior, byte-identical payload to pre-BS-13).
        ...(get().selectedCodexEffort ? { codexEffort: get().selectedCodexEffort } : {}),
        // BS-31: explicit service tier only — 기본 ⇒ omitted (config tier).
        ...(get().selectedCodexServiceTier ? { codexServiceTier: get().selectedCodexServiceTier } : {}),
        // BS-14: same wire shape as the Claude payload (strip File objects);
        // PDFs never reach here — client accept list + server validation.
        images: attachments?.map(a => ({
          mimeType: a.mimeType,
          data: a.data,
          name: a.name,
        })),
        // Story 41.5: HEAD fork rides the codex payload (the only branch-family
        // field codex supports — resumeSessionAt/rewind stay client-gated off).
        ...(forkSession ? { forkSession: true } : {}),
        codexSandboxPolicy: get().codexSandboxPolicy,
        codexApprovalPolicy: get().codexApprovalPolicy,
      });
      return;
    }

    // The mode the selector shows is the mode the turn runs with — WYSIWYG.
    // The project permissionModeOverride is a session-START default only
    // (applied by resetPermissionMode); it must never silently beat an explicit
    // in-session pick at send time.
    const projectSettings = get().projectSettings;
    const effectivePermissionMode = get().permissionMode;

    // Pre-check (Story 37.14): when auto-compact is OFF, block sending past the model's usable context so
    // the user explicitly /compacts or switches models. When auto-compact is ON, DON'T block here — let the
    // message through so claude's own auto-compact (CLI) / the server's overflow recovery (SDK: auto /compact
    // + retry) runs, honoring the setting's promise to "keep the session going instead of stalling".
    // Previously this fired REGARDLESS of the setting, so an overflowing turn was killed here and nothing
    // ever got the chance to compact (the user saw only the warning, with no message sent to the server).
    // A /compact (with or without instructions) is the recovery this check points the user to —
    // it must never be the message the check blocks.
    const contextUsage = get().contextUsage;
    const autoCompactEnabled = usePreferencesStore.getState().preferences.autoCompactEnabled ?? true;
    const isCompactRequest = /^\/compact(\s|$)/.test(content.trim());
    if (contextUsage && resume && !autoCompactEnabled && !isCompactRequest) {
      const maxCtx = contextUsage.contextWindow;
      if (maxCtx > 0) {
        const currentTokens = contextUsage.inputTokens + contextUsage.cacheCreationInputTokens + contextUsage.cacheReadInputTokens;
        const effectiveLimit = getEffectiveContextLimit(maxCtx);
        if (currentTokens > effectiveLimit) {
          const currentK = Math.round(currentTokens / 1000);
          const maxK = Math.round(effectiveLimit / 1000);
          toast.error(
            i18n.t('chat:contextOverflow', {
              current: `${currentK}K`,
              max: `${maxK}K`,
              defaultValue: `Context (${currentK}K tokens) exceeds model limit (${maxK}K). Run /compact or switch to a larger model.`,
            }),
          );
          set({ isStreaming: false, compactionPhase: null, streamingRunnerTurn: undefined });
          if (streamingDelayTimeoutId) {
            clearTimeout(streamingDelayTimeoutId);
            streamingDelayTimeoutId = null;
          }
          return;
        }
      }
    }

    // Emit chat:send event to server
    socket.emit('chat:send', {
      content,
      workingDirectory,
      sessionId,
      resume,
      // Story 44.2: the unborn first send always carries an EXPLICIT provider
      // (symmetric with the codex branch above). With a configurable default
      // chain, an implicit send would let the server constant misroute a user
      // who explicitly picked Claude while their default is Codex — explicit
      // is the only way the server can tell "picked" from "defaulted" (SM
      // Decision 1). Resume stays bare: the session record is the single
      // routing source.
      ...(resume ? {} : { provider: 'claude' as const }),
      ...(pinned ? pinned : {
        permissionMode: effectivePermissionMode,
        ...(() => {
          const globalDefault = usePreferencesStore.getState().preferences.defaultModel || '';
          const effectiveDefault = projectSettings?.modelOverride ?? globalDefault;
          const model = get().selectedModel || effectiveDefault;
          // modelExplicit: only a session-pinned pick (user pick or record
          // restore) is flagged for the server's session record — a default-chain
          // resolution rides the same `model` field but is never recorded.
          const explicit = !!get().selectedModel && get().modelTouched;
          return {
            ...(model ? { model, ...(explicit ? { modelExplicit: true } : {}) } : {}),
            ...claudeDefaultPicks(get()).model,
          };
        })(),
        ...(effectiveClaudeEffort(get()) ? { effort: effectiveClaudeEffort(get()), ...(get().effortTouched ? { effortExplicit: true } : {}) } : {}),
        ...claudeDefaultPicks(get()).effort,
      }),
      // Convert Attachment[] to ImageAttachment[] (strip File objects for serialization)
      images: attachments?.map(a => ({
        mimeType: a.mimeType,
        data: a.data,
        name: a.name,
      })),
      ...(resumeSessionAt ? { resumeSessionAt } : {}),
      ...(forkSession ? { forkSession: true } : {}),
      ...(rewindToMessageUuid ? { rewindToMessageUuid } : {}),
      ...(expectedBranchTotal ? { expectedBranchTotal } : {}),
    });
  },

  startStreaming: (sessionId: string, messageId: string) => {
    debugLog.state('startStreaming', {
      sessionId,
      messageId,
      hadDelayTimeout: !!streamingDelayTimeoutId,
      msgCount: useMessageStore.getState().messages.length,
    });
    // Cancel delay timeout if response arrived early
    if (streamingDelayTimeoutId) {
      clearTimeout(streamingDelayTimeoutId);
      streamingDelayTimeoutId = null;
    }

    // Dismiss session-locked toast if it was showing (from another-client takeover)
    if (get().isSessionLocked) {
      toast.dismiss('session-locked');
    }

    set({
      isStreaming: true,
      isSessionLocked: false,
      streamingSessionId: sessionId,
      streamingMessageId: messageId,
      streamingSegments: [],
      streamingStartedAt: new Date(),
      generationProgress: null,
      cliPhase: null,
      cliScreenStalled: false,
      backgroundWaiting: false,
      backgroundWaitingSince: null,
      backgroundLastActivityTs: null,
      backgroundPendingCount: 0,
      lastResultError: null,
    });
  },

  appendStreamingContent: (content: string, provisional?: boolean, messageId?: string) => {
    // Ignore empty strings to prevent unnecessary empty segments
    if (!content) return;

    const segments = get().streamingSegments;

    // Story 37.11 (progressive finalize): `provisional` is TRI-STATE — `true` = a live screen-scraped
    // chunk (grow + live badge), `false` = the FILE-parsed CANONICAL for this block has arrived → REPLACE
    // the oldest still-provisional text segment (swap the live literal for the canonical markdown and drop
    // the badge — the user's "정본으로 교체"), `undefined` = a fresh authoritative block (grid never caught
    // it) → append as before. The server only sends `false` when the kind-sequence confirms this canonical
    // lines up with that provisional, so a mis-binding can't swap the wrong block (the reload backstops).
    if (provisional === false) {
      const idx = segments.findIndex((s) => s.type === 'text' && (s as { provisional?: boolean }).provisional === true);
      if (idx >= 0) {
        let sectionStart = 0;
        for (let i = idx - 1; i >= 0; i--) {
          const s = segments[i];
          if ((s.type === 'text' || s.type === 'thinking') && !(s as { provisional?: boolean }).provisional) { sectionStart = i + 1; break; }
        }
        // Defense-in-depth for the same split the append path now prevents: should a provisional text block
        // ever still arrive as MULTIPLE segments (same messageId), absorb the siblings here so one canonical
        // replaces the whole block and none is left orphaned. With the append-side repair this is a no-op,
        // but it keeps the FIFO 1:1 even if a future emit path reintroduces a split.
        const finalizedMsgId = (segments[idx] as { messageId?: string }).messageId;
        const finalizedCreatedAt = (segments[idx] as { createdAt?: string }).createdAt;
        const updated = segments
          .map((s, i) => (i === idx ? { type: 'text' as const, content, ...(finalizedCreatedAt ? { createdAt: finalizedCreatedAt } : {}) } : s))
          .filter((s, i) => {
            if (i >= sectionStart && i < idx && s.type === 'tool' && (s as { provisional?: boolean }).provisional === true) return false;
            if (i !== idx && s.type === 'text' && (s as { provisional?: boolean }).provisional === true
              && finalizedMsgId !== undefined && (s as { messageId?: string }).messageId === finalizedMsgId) return false;
            return true;
          });
        debugLog.cliLog('seg-text-finalize', { idx, len: content.length });
        set({ streamingSegments: updated });
        return;
      }
    }

    // Split repair (Story 37.11, extended to SDK streaming): a text block arrives in several chunks
    // (CLI screen-scrape growth / SDK token deltas). The server tags every chunk of ONE logical block
    // with the SAME messageId (a fresh id is minted only for a genuinely new block), so same messageId
    // ⇒ same block. If a tool / thinking card is emitted BETWEEN two chunks of that block — routine
    // since background subagents stream their tool activity while the main chain is mid-sentence —
    // the last segment is no longer text and the naive "append only to the last segment" rule would
    // START A NEW SEGMENT, splitting one block into two cards. (For CLI it also breaks the 1:1 count
    // the canonical FIFO finalize relies on, orphaning the trailing provisional card.) Fix: for a chunk
    // carrying a messageId, append to the EXISTING segment with that id wherever it sits, not only when
    // it is the very last segment. The provisional flag must match so a late CLI provisional chunk can
    // never grow an already-finalized card. Id-less streams keep the contiguous-last-segment rule.
    let appendIdx = -1;
    if (messageId) {
      appendIdx = segments.findIndex(
        (s) => s.type === 'text'
          && ((s as { provisional?: boolean }).provisional === true) === (provisional === true)
          && (s as { messageId?: string }).messageId === messageId,
      );
    }
    if (appendIdx < 0) {
      const lastSegment = segments[segments.length - 1];
      const lastId = lastSegment && (lastSegment as { messageId?: string }).messageId;
      if (lastSegment?.type === 'text' && (!messageId || !lastId || messageId === lastId)) {
        appendIdx = segments.length - 1;
      }
    }

    if (appendIdx >= 0) {
      const target = segments[appendIdx];
      const updated = [...segments];
      updated[appendIdx] = {
        type: 'text',
        content: (target.type === 'text' ? target.content : '') + content,
        ...(provisional ? { provisional: true } : {}),
        ...(messageId ? { messageId } : {}),
        ...(target.type === 'text' && target.createdAt ? { createdAt: target.createdAt } : {}),
      };
      debugLog.cliLog('seg-text-append', { segIdx: appendIdx, addedLen: content.length });
      set({ streamingSegments: updated });
    } else {
      debugLog.cliLog('seg-text-new', { segIdx: segments.length, len: content.length, provisional: !!provisional, messageId });
      set({ streamingSegments: [...segments, { type: 'text', content, ...(provisional ? { provisional: true } : {}), ...(messageId ? { messageId } : {}), createdAt: new Date().toISOString() }] });
    }
  },

  addStreamingThinking: (content: string, provisional?: boolean, messageId?: string) => {
    if (!content) return;

    const segments = get().streamingSegments;

    // Story 37.11 (progressive finalize): `provisional === false` = the canonical thinking for this block
    // arrived → REPLACE the oldest still-provisional thinking segment (drop the live badge). `true` = live
    // grow, `undefined` = fresh authoritative block. See `appendStreamingContent` for the full contract.
    if (provisional === false) {
      const idx = segments.findIndex((s) => s.type === 'thinking' && (s as { provisional?: boolean }).provisional === true);
      if (idx >= 0) {
        let sectionStart = 0;
        for (let i = idx - 1; i >= 0; i--) {
          const s = segments[i];
          if ((s.type === 'text' || s.type === 'thinking') && !(s as { provisional?: boolean }).provisional) { sectionStart = i + 1; break; }
        }
        const updated = segments
          .map((s, i) => (i === idx ? { type: 'thinking' as const, content } : s))
          .filter((s, i) => !(i >= sectionStart && i < idx && s.type === 'tool' && (s as { provisional?: boolean }).provisional === true));
        debugLog.cliLog('seg-thinking-finalize', { idx, len: content.length });
        set({ streamingSegments: updated });
        return;
      }
    }

    // Split repair (same contract as appendStreamingContent): deltas of one thinking block share a
    // block-stable messageId, so a chunk carrying an id re-attaches to ITS block's segment wherever
    // it sits — a tool card interleaved mid-block (background subagent activity) can't split the
    // thinking card. Id-less streams (CLI grow, poller re-broadcast) keep the last-segment rule.
    let appendIdx = -1;
    if (messageId) {
      appendIdx = segments.findIndex(
        (s) => s.type === 'thinking'
          && ((s as { provisional?: boolean }).provisional === true) === (provisional === true)
          && (s as { messageId?: string }).messageId === messageId,
      );
    }
    if (appendIdx < 0) {
      const lastSegment = segments[segments.length - 1];
      const lastId = lastSegment && (lastSegment as { messageId?: string }).messageId;
      if (lastSegment?.type === 'thinking' && (!messageId || !lastId || messageId === lastId)) {
        appendIdx = segments.length - 1;
      }
    }

    if (appendIdx >= 0) {
      const target = segments[appendIdx];
      const updated = [...segments];
      updated[appendIdx] = {
        type: 'thinking',
        content: (target.type === 'thinking' ? target.content : '') + content,
        ...(provisional ? { provisional: true } : {}),
        ...(messageId ? { messageId } : {}),
      };
      debugLog.cliLog('seg-thinking-append', { segIdx: appendIdx, addedLen: content.length });
      set({ streamingSegments: updated });
    } else {
      debugLog.cliLog('seg-thinking-new', { segIdx: segments.length, len: content.length, provisional: !!provisional, messageId });
      set({ streamingSegments: [...segments, { type: 'thinking', content, ...(provisional ? { provisional: true } : {}), ...(messageId ? { messageId } : {}) }] });
    }
  },

  addStreamingToolCall: (toolCall: StreamingToolCall) => {
    // Lifecycle guard: a stream that has already completed must not gain new live cards.
    // CLI mode watches the session JSONL by polling, so a turn's final tool block can be
    // re-emitted a beat AFTER the completion signal (stream:complete-messages →
    // completeStreaming) has already swapped in the authoritative reload and cleared
    // streamingSegments. Such a late tool:call would land in the now-empty live-segment
    // area, which always renders BELOW the message list — an orphan tool card stuck under
    // the last answer until the session is re-entered ("뒤로 갔다 오면 재정렬"). The reload
    // already contains this tool in its correct position, so dropping the late live card is
    // the correct, lossless fix. The reveal helpers run this mutate at execution time, after
    // completeStreaming may have flipped the flag.
    if (!get().isStreaming) return;
    const segments = get().streamingSegments;
    // Story 37.11 (progressive finalize): a NON-provisional tool call FINALIZES the OLDEST still-provisional
    // tool card in place — swap the friendly/name-only screen card for the real name + input and drop the
    // live badge, KEEPING its id (the screen result-flip rode the provisional id). Bound by ORDER per kind
    // (the server sends the Nth canonical tool to finalize the Nth provisional), robust to the screen↔file
    // block-order difference. No provisional tool waiting ⇒ fall through and create it (grid-behind backstop).
    if (!toolCall.provisional) {
      let idx = segments.findIndex((s) => s.type === 'tool' && (s as { provisional?: boolean }).provisional === true && s.toolCall.id === toolCall.id);
      if (idx < 0) idx = segments.findIndex((s) => s.type === 'tool' && (s as { provisional?: boolean }).provisional === true);
      if (idx >= 0) {
        const seg = segments[idx];
        if (seg.type === 'tool') {
          const updated = [...segments];
          updated[idx] = { ...seg, toolCall: { ...seg.toolCall, name: toolCall.name, input: toolCall.input } };
          delete (updated[idx] as { provisional?: boolean }).provisional;
          debugLog.cliLog('seg-tool-finalize', { idx, id: toolCall.id, name: toolCall.name });
          set({ streamingSegments: updated });
        }
        return;
      }
    }
    if (segments.some((seg) => seg.type === 'tool' && seg.toolCall.id === toolCall.id)) {
      debugLog.cliLog('seg-tool-dedup', { id: toolCall.id, name: toolCall.name });
      return;
    }
    // Check if a permission request arrived before this tool segment
    const bufferedPermissionId = pendingPermissionBuffer.get(toolCall.id);
    if (bufferedPermissionId) {
      pendingPermissionBuffer.delete(toolCall.id);
    }
    // Check if a tool input update arrived before this tool segment
    // (e.g. ExitPlanMode's enriched input with 'plan' field from permission:request)
    const bufferedInput = pendingInputBuffer.get(toolCall.id);
    if (bufferedInput) {
      pendingInputBuffer.delete(toolCall.id);
    }
    // Add tool segment with startedAt timestamp (previous text segment is automatically "closed")
    // If a buffered permission exists, attach it immediately
    // If a buffered input exists, merge it (enriched input takes precedence)
    // End the compaction phase — tool call arrival means real response content is flowing
    debugLog.cliLog('seg-tool-new', { segIdx: segments.length, id: toolCall.id, name: toolCall.name, provisional: !!toolCall.provisional });
    set({
      ...(get().compactionPhase !== null && { compactionPhase: null }),
      streamingSegments: [
        ...segments,
        {
          type: 'tool',
          toolCall: { ...toolCall, ...(bufferedInput && { input: bufferedInput }), startedAt: toolCall.startedAt ?? Date.now() },
          status: 'pending',
          ...(bufferedPermissionId && { permissionId: bufferedPermissionId, permissionStatus: 'waiting' as const }),
          ...(toolCall.provisional ? { provisional: true } : {}),
        },
      ],
    });
  },

  updateStreamingToolCallInput: (toolCallId: string, input: Record<string, unknown>, buffer?: boolean) => {
    const segments = get().streamingSegments;
    const found = segments.some(
      (seg) => seg.type === 'tool' && seg.toolCall.id === toolCallId
    );
    if (!found) {
      // Only buffer when explicitly requested (permission:request path).
      // tool:input-update deltas for skipped tools (e.g. AskUserQuestion) should be dropped.
      if (buffer) {
        pendingInputBuffer.set(toolCallId, input);
      }
      return;
    }
    const updated = segments.map((seg) =>
      seg.type === 'tool' && seg.toolCall.id === toolCallId
        ? { ...seg, toolCall: { ...seg.toolCall, input } }
        : seg
    );
    set({ streamingSegments: updated });
  },

  updateStreamingToolCall: (toolCallId: string, result: string, isError?: boolean, provisional?: boolean, images?: ImageRef[]) => {
    const segments = get().streamingSegments;
    const updated = segments.map((seg) => {
      if (seg.type !== 'tool' || seg.toolCall.id !== toolCallId) return seg;
      const duration = seg.toolCall.startedAt ? Date.now() - seg.toolCall.startedAt : undefined;
      return {
        ...seg,
        // A later result without images must not erase pictures an earlier one
        // delivered (the CLI grid flip re-results the same card).
        toolCall: { ...seg.toolCall, output: result, duration, ...(images?.length ? { images } : {}) },
        status: isError ? 'error' as const : 'completed' as const,
        // Story 37.11 (AC4) + 37.20 FIX: a PROVISIONAL grid result (the screen flip) keeps the card
        // live-badged ONLY while it is STILL provisional (not yet finalized) — it must not finalize
        // early. But it must NOT RE-badge a card the canonical onToolUse already finalized (badge
        // dropped at L670): the common server order is canonical-USE BEFORE the screen-flip RESULT, so
        // an unconditional re-apply re-stuck completed tools on the live "잠정" badge. Gate on the card
        // still being provisional. An authoritative result (SDK / file-drain) leaves the flag as-is.
        ...(provisional && (seg as { provisional?: boolean }).provisional === true ? { provisional: true } : {}),
        // Auto-resolve stale permission on reconnect replay: if the tool
        // completed, the permission must have been handled already.
        ...(seg.permissionStatus === 'waiting' && {
          permissionStatus: (isError ? 'denied' : 'approved') as 'denied' | 'approved',
        }),
      };
    });
    set({ streamingSegments: updated });
  },

  completeStreaming: () => {
    const prev = get();
    // Guard: skip if already stopped (e.g. abortResponse ran first)
    if (!prev.isStreaming) return;
    debugLog.state('completeStreaming', {
      sessionId: prev.streamingSessionId,
      messageId: prev.streamingMessageId,
      segmentCount: prev.streamingSegments.length,
      msgCount: useMessageStore.getState().messages.length,
    });
    pendingPermissionBuffer.clear();
    pendingInputBuffer.clear();
    if (streamingDelayTimeoutId) {
      clearTimeout(streamingDelayTimeoutId);
      streamingDelayTimeoutId = null;
    }

    set({
      isStreaming: false,
      compactionPhase: null,
      streamingSessionId: null,
      streamingMessageId: null,
      streamingSegments: [],
      streamingStartedAt: null,
      streamingEngineMode: null,
      streamingRunnerTurn: undefined,
      generationProgress: null,
      cliPhase: null,
      cliScreenStalled: false,
      backgroundWaiting: false,
      backgroundWaitingSince: null,
      backgroundLastActivityTs: null,
      backgroundPendingCount: 0,
      // Story BS-32: turn-scoped — finishTurnEnd has already read them for the card.
      ownSteerIds: [],
      droppedSteers: [],
      streamCompleteCount: get().streamCompleteCount + 1,
    });
  },

  abortStreaming: () => {
    const prev = get();
    debugLog.state('abortStreaming', {
      sessionId: prev.streamingSessionId,
      segmentCount: prev.streamingSegments.length,
      msgCount: useMessageStore.getState().messages.length,
    });
    pendingPermissionBuffer.clear();
    pendingInputBuffer.clear();
    if (streamingDelayTimeoutId) {
      clearTimeout(streamingDelayTimeoutId);
      streamingDelayTimeoutId = null;
    }
    set({
      isStreaming: false,
      compactionPhase: null,
      streamingSessionId: null,
      streamingMessageId: null,
      streamingSegments: [],
      streamingStartedAt: null,
      streamingEngineMode: null,
      streamingRunnerTurn: undefined,
      generationProgress: null,
      cliPhase: null,
      cliScreenStalled: false,
      backgroundWaiting: false,
      backgroundWaitingSince: null,
      backgroundLastActivityTs: null,
      backgroundPendingCount: 0,
      ownSteerIds: [],
      droppedSteers: [],
      streamCompleteCount: get().streamCompleteCount + 1,
    });
  },

  abortResponse: () => {
    const state = get();
    if (!state.isStreaming) return;

    // Notify server to abort SDK request. Server will broadcast
    // stream:detached { reason: 'user-abort' } to ALL sockets,
    // then stream:complete-messages { aborted: true } with confirmed data.
    const socket = getSocket();
    socket.emit('chat:abort');

    // Immediately clear local chain state so UI reflects the stop
    useChainStore.getState().clearChainItems();
  },

  setPermissionMode: (mode: PermissionMode, origin?: string) => {
    const prevMode = get().permissionMode;
    set({ permissionMode: mode, permissionTouched: true });
    // Always persist the actual mode as lastPermissionMode so that switching
    // to 'latest' in the future correctly restores the most recently used mode.
    usePreferencesStore.getState().updatePreference('lastPermissionMode', mode);
    // Notify server unconditionally: it applies the mode to a running engine,
    // persists the session's mode ledger, and broadcasts to other viewers.
    debugLogger.info('PERM-TRACE set', { prev: prevMode, mode, origin });
    const socket = getSocket();
    const projectSlug = useMessageStore.getState().currentProjectSlug ?? undefined;
    // `origin` rides along purely so the server log names the initiating affordance —
    // the client's own trace is not persisted on a production install.
    // RU-01.2.1 v2 #56: the chip and Shift+Tab are a one-button cycle — say so, so the server
    // can keep the modes passed on the way from reaching a running engine.
    const cycleStep = origin !== undefined && PERMISSION_CYCLE_ORIGINS.has(origin);
    socket.emit('permission:mode-change', { mode, projectSlug, origin: origin ?? 'unknown', ...(cycleStep ? { cycleStep: true } : {}) });
  },

  setContextUsage: (usage: ChatUsage) => set({ contextUsage: usage }),

  resetContextUsage: () => set({ contextUsage: null }),

  // A value arriving is not by itself proof that probing works again: while the usage API is
  // throttled the server still hands out its last value (cached, or with `probeFailed`), and
  // the REST fills write the stand-down first and that value right after. Only a value READ
  // after the stand-down was learned shows a probe succeeded since — that one lifts it; an
  // older one leaves it, so the screens can mark the held-over numbers stale (RU-06.2 v2 #26).
  setSubscriptionRateLimit: (rateLimit: SubscriptionRateLimit | null) =>
    set((state) => {
      if (!rateLimit) return { subscriptionRateLimit: null, subscriptionRateLimitCheckedAt: null };
      const checkedAt = Date.now() - Math.max(0, rateLimit.checkedAgoMs ?? 0);
      const probedSinceStandDown =
        state.usageThrottleNotedAt === null || checkedAt > state.usageThrottleNotedAt;
      return {
        subscriptionRateLimit: rateLimit,
        subscriptionRateLimitCheckedAt: checkedAt,
        ...(probedSinceStandDown ? { usageThrottledUntil: null, usageThrottleNotedAt: null } : {}),
      };
    }),

  // Monotonic while a window is active: a declared Retry-After window never lifts early — it
  // expires by clock or extends. Rapid account switching leaves several usage fetches racing,
  // and a late response carrying no throttle info (its probe was discarded as stale, or it was
  // answered before the window opened) must not erase a still-active window — that degraded the
  // honest throttle notice to an indefinite "checking…". Fresh usage data clearing the window
  // is handled by setSubscriptionRateLimit above, not by writing null here.
  setUsageThrottledUntil: (until: number | null) =>
    set((state) => {
      const current = state.usageThrottledUntil;
      if (current !== null && current > Date.now() && (until === null || until < current)) {
        return {};
      }
      return { usageThrottledUntil: until, usageThrottleNotedAt: until === null ? null : Date.now() };
    }),

  // A REST fill passes the generation it captured before fetching; a clear that
  // happened in between bumped the counter, so the late success is dropped instead
  // of repopulating a logged-out (or just-relogged) account's display (Story 44.5).
  setCodexRateLimit: (snapshot: CodexRateLimitSnapshot, generation?: number) =>
    set((state) => {
      if (generation !== undefined && generation !== state.codexRateLimitGeneration) {
        return {};
      }
      return { codexRateLimit: snapshot, codexRateLimitReceivedAt: Date.now() };
    }),

  clearCodexRateLimit: () =>
    set((state) => ({
      codexRateLimit: null,
      codexRateLimitReceivedAt: null,
      codexRateLimitGeneration: state.codexRateLimitGeneration + 1,
    })),

  setApiHealth: (health: ApiHealthStatus) => set({ apiHealth: health }),

  clearStreamingSegments: () => {
    debugLog.state('clearStreamingSegments', {
      clearedSegmentCount: get().streamingSegments.length,
      msgCount: useMessageStore.getState().messages.length,
    });
    pendingPermissionBuffer.clear();
    pendingInputBuffer.clear();
    set({ streamingSegments: [], streamingStartedAt: null, streamingEngineMode: null });
  },

  updateStreamingSessionId: (sessionId: string) => set({ streamingSessionId: sessionId }),

  addUserSegment: (content: string, timestamp?: string, steerId?: string) => {
    if (!content) return;
    const segments = get().streamingSegments;
    set({
      streamingSegments: [...segments, {
        type: 'user',
        content,
        ...(timestamp ? { timestamp } : {}),
        ...(steerId ? { steerId } : {}),
      }],
    });
  },

  registerOwnSteer: (steerId: string) => {
    set({ ownSteerIds: [...get().ownSteerIds, steerId] });
  },

  applyDroppedSteers: (steers) => {
    const { droppedSteers, ownSteerIds, streamingSegments, inputRestore } = get();
    const ids = new Set(steers.map((s) => s.id));
    const own = new Set(ownSteerIds);
    const fresh = steers.filter((s) => !droppedSteers.some((d) => d.id === s.id));
    // Restore once per steer: an id leaves the own list the moment it is restored,
    // so a replayed steer:dropped finds nothing of this tab's left to restore.
    const restoreTexts = fresh.filter((s) => own.has(s.id)).map((s) => s.content);
    set({
      streamingSegments: streamingSegments.map((seg) =>
        seg.type === 'user' && seg.steerId && ids.has(seg.steerId) && !seg.dropped ? { ...seg, dropped: true } : seg),
      droppedSteers: [...droppedSteers, ...fresh.map((s) => ({ ...s, restored: own.has(s.id) }))],
      ownSteerIds: ownSteerIds.filter((id) => !ids.has(id)),
      ...(restoreTexts.length > 0
        ? {
            inputRestore: {
              text: [inputRestore?.text, ...restoreTexts].filter(Boolean).join('\n\n'),
              seq: (inputRestore?.seq ?? 0) + 1,
            },
          }
        : {}),
    });
  },

  restoreInput: (text: string, opts?: { refused?: boolean }) => {
    // A refused message of attachments alone has no text — its attachments still come back (RU-03.3 v2 #31).
    if (!text && !opts?.refused) return;
    const { inputRestore } = get();
    set({
      inputRestore: {
        text: [inputRestore?.text, text].filter(Boolean).join('\n\n'),
        seq: (inputRestore?.seq ?? 0) + 1,
        ...(opts?.refused ? { refused: text } : {}),
      },
    });
  },

  fillInput: (text: string, mentions?: ProjectMention[]) => {
    if (!text) return;
    set({ inputRestore: { text, seq: (get().inputRestore?.seq ?? 0) + 1, replace: true, ...(mentions?.length ? { mentions } : {}) } });
  },

  noteRefusedInputResent: (resend: CodexWriterLockResend) => {
    set({ refusedInputResent: { ...resend } });
  },

  consumeInputRestore: (seq: number) => {
    if (get().inputRestore?.seq === seq) set({ inputRestore: null });
  },

  addSystemSegment: (message: string, subtype: 'compact' | 'info' | 'abort' = 'compact') => {
    const segments = get().streamingSegments;
    // Don't auto-set compactionPhase here — callers (handleCompact) manage it
    // conditionally based on whether real content has already arrived
    set({
      streamingSegments: [...segments, { type: 'system', subtype, message }],
    });
  },

  addInteractiveSegment: (segment) => {
    const segments = get().streamingSegments;
    if (segments.some((seg) => seg.type === 'interactive' && seg.id === segment.id)) {
      debugLog.cliLog('seg-interactive-dedup', { id: segment.id, type: segment.interactionType });
      return;
    }
    debugLog.cliLog('seg-interactive-new', { segIdx: segments.length, id: segment.id, type: segment.interactionType, toolName: segment.toolCall?.name, choiceCount: segment.choices?.length, questionCount: segment.questions?.length });
    set({
      streamingSegments: [
        ...segments,
        {
          type: 'interactive',
          id: segment.id,
          interactionType: segment.interactionType,
          toolCall: segment.toolCall,
          choices: segment.choices,
          questions: segment.questions,
          multiSelect: segment.multiSelect,
          ...(segment.runLevelChoice ? { runLevelChoice: true } : {}),
          status: 'waiting',
        },
      ],
    });
  },

  setToolPermission: (toolCallId: string, permissionId: string) => {
    const segments = get().streamingSegments;
    const idx = segments.findIndex(
      (seg) => seg.type === 'tool' && seg.toolCall.id === toolCallId
    );
    debugLog.state('setToolPermission', {
      toolCallId,
      permissionId,
      foundIdx: idx,
      segmentToolIds: segments
        .filter(s => s.type === 'tool')
        .map(s => (s as { type: 'tool'; toolCall: { id: string } }).toolCall.id),
    });
    if (idx === -1) {
      // Buffer the permission — tool:call segment hasn't arrived yet (race condition)
      pendingPermissionBuffer.set(toolCallId, permissionId);
      return;
    }
    const updated = [...segments];
    const seg = updated[idx];
    if (seg.type === 'tool') {
      updated[idx] = { ...seg, permissionId, permissionStatus: 'waiting' as const };
      set({ streamingSegments: updated });
    }
  },

  respondToolPermission: (toolCallId: string, approved: boolean) => {
    const socket = getSocket();
    const segments = get().streamingSegments;
    const idx = segments.findIndex(
      (seg) => seg.type === 'tool' && seg.toolCall.id === toolCallId
    );
    if (idx === -1) return;
    const seg = segments[idx];
    if (seg.type !== 'tool' || !seg.permissionId) return;

    // Emit permission:respond
    socket.emit('permission:respond', {
      requestId: seg.permissionId,
      approved,
      interactionType: 'permission' as const,
    });

    // Update permission status
    const updated = [...segments];
    updated[idx] = { ...seg, permissionStatus: approved ? 'approved' as const : 'denied' as const };
    set({ streamingSegments: updated });
  },

  respondToInteractive: (segmentId, response) => {
    const socket = getSocket();
    const segments = get().streamingSegments;

    // Find the interactive segment
    const segIndex = segments.findIndex(
      (seg) => seg.type === 'interactive' && seg.id === segmentId
    );
    if (segIndex === -1) return;

    const seg = segments[segIndex];
    if (seg.type !== 'interactive') return;

    // Set to 'sending' state
    const updated = [...segments];
    updated[segIndex] = { ...seg, status: 'sending' as InteractiveStatus };
    set({ streamingSegments: updated });

    // Check WebSocket connection
    if (!socket.connected) {
      const errorSegments = [...get().streamingSegments];
      const errorSeg = errorSegments[segIndex];
      if (errorSeg?.type === 'interactive') {
        errorSegments[segIndex] = {
          ...errorSeg,
          status: 'error' as InteractiveStatus,
          errorMessage: i18n.t('notification:streaming.disconnectedRetry'),
        };
        set({ streamingSegments: errorSegments });
      }
      return;
    }

    // Emit permission:respond
    socket.emit('permission:respond', {
      requestId: segmentId,
      approved: response.approved,
      interactionType: seg.interactionType,
      response: response.value,
    });
    // RU-08 v2 #9: this tab answered the card — if the turn ends without
    // delivering the answer (answer:undelivered), the text comes back to this
    // tab's input, like its own dropped steer.
    get().registerOwnSteer(segmentId);

    // Set to 'responded' state
    const respondedSegments = [...get().streamingSegments];
    const respondedSeg = respondedSegments[segIndex];
    if (respondedSeg?.type === 'interactive') {
      respondedSegments[segIndex] = {
        ...respondedSeg,
        status: 'responded' as InteractiveStatus,
        response: response.value,
        approved: response.approved,
      };
      set({ streamingSegments: respondedSegments });
    }
  },

  updateToolProgress: (toolUseId: string, elapsedTimeSeconds: number) => {
    const segments = get().streamingSegments;
    const updated = segments.map((seg) => {
      if (seg.type !== 'tool' || seg.toolCall.id !== toolUseId) return seg;
      // Sync startedAt so ToolTimer shows correct elapsed time
      const syntheticStartedAt = Date.now() - (elapsedTimeSeconds * 1000);
      return {
        ...seg,
        toolCall: { ...seg.toolCall, startedAt: syntheticStartedAt },
      };
    });
    set({ streamingSegments: updated });
  },

  addTaskNotification: (data) => {
    const segments = get().streamingSegments;
    set({
      streamingSegments: [
        ...segments,
        {
          type: 'task_notification' as const,
          taskId: data.taskId,
          status: data.status,
          outputFile: data.outputFile,
          summary: data.summary,
          toolUseId: data.toolUseId,
        },
      ],
    });
  },

  addToolSummary: (summary: string, precedingToolUseIds: string[]) => {
    const segments = get().streamingSegments;
    set({
      streamingSegments: [
        ...segments,
        { type: 'tool_summary' as const, summary, precedingToolUseIds },
      ],
    });
  },

  addEngineNotice: (notice: EngineNotice) => {
    set({ streamingSegments: appendEngineNotice(get().streamingSegments, notice) });
  },

  startStreamingDelay: (sessionId: string) => {
    // Optimistic streaming delay for passive viewers — mirrors sendMessage's delay.
    // Sets isStreaming immediately (disables input) and shows visual indicator after delay.
    // If startStreaming is called before the delay fires (from session:resumed), it cancels it.
    if (streamingDelayTimeoutId) {
      clearTimeout(streamingDelayTimeoutId);
    }
    set({ isStreaming: true });
    streamingDelayTimeoutId = setTimeout(() => {
      const state = get();
      if (state.isStreaming && state.streamingSegments.length === 0 && !state.streamingSessionId) {
        set({
          streamingSessionId: sessionId ?? 'pending',
          streamingMessageId: 'pending',
          streamingSegments: [],
          streamingStartedAt: new Date(),
        });
      }
      streamingDelayTimeoutId = null;
    }, STREAMING_UI_DELAY_MS);
  },

  restoreStreaming: (sessionId: string) => {
    debugLog.state('DEDUP restoreStreaming called', {
      sessionId,
      prevSessionId: get().streamingSessionId,
      prevIsStreaming: get().isStreaming,
      prevSegmentCount: get().streamingSegments.length,
      msgCount: useMessageStore.getState().messages.length,
      msgTypes: useMessageStore.getState().messages.map(m => m.type),
    });
    debugLog.state('restoreStreaming', {
      sessionId,
      prevSessionId: get().streamingSessionId,
      prevSegmentCount: get().streamingSegments.length,
      msgCount: useMessageStore.getState().messages.length,
    });
    if (streamingDelayTimeoutId) {
      clearTimeout(streamingDelayTimeoutId);
      streamingDelayTimeoutId = null;
    }
    // Dismiss session-locked toast if it was showing
    if (get().isSessionLocked) {
      toast.dismiss('session-locked');
    }
    set({
      isStreaming: true,
      isSessionLocked: false,
      streamingSessionId: sessionId,
      streamingMessageId: 'restoring',
      streamingSegments: [],
      streamingStartedAt: new Date(),
      lastResultError: null,
      // Clear the soft CLI screen-stall flag on restore so a value carried over from before a
      // reconnect / tab-switch can't linger. The server re-sends the CURRENT flag on session:join
      // (only when actually stalled), so a genuine ongoing stall reappears and a resolved one stays gone.
      cliScreenStalled: false,
      backgroundWaiting: false,
      backgroundWaitingSince: null,
      backgroundLastActivityTs: null,
      backgroundPendingCount: 0,
    });
  },

  setSelectedModel: (model: string) => set((s) => ({
    selectedModel: model,
    modelTouched: true,
    // RU-01.2.1 v2 #58: going back to Default from a picked model — the model the last turn
    // reported ran on that pick, not on Default, so it no longer names what Default runs.
    // The next turn's report sets it again; until then the selector shows the default chain.
    ...(model === '' && s.selectedModel ? { activeModel: null } : {}),
  })),

  resetSelectedModel: () => {
    const projectSettings = get().projectSettings;
    const globalDefault = usePreferencesStore.getState().preferences.defaultModel || '';
    const effectiveDefault = projectSettings?.modelOverride ?? globalDefault;
    set({ selectedModel: effectiveDefault, modelTouched: false });
  },

  setSelectedEffort: (effort: ThinkingEffort | undefined) => set({ selectedEffort: effort, effortTouched: true }),

  resetSelectedEffort: () => {
    const defaultEffort = usePreferencesStore.getState().preferences.defaultEffort;
    set({ selectedEffort: defaultEffort, effortTouched: false });
  },

  resetPermissionMode: (trigger?: string) => {
    const prevMode = get().permissionMode;
    const projectSettings = get().projectSettings;
    if (projectSettings?.permissionModeOverride) {
      debugLogger.info('PERM-TRACE reset', { trigger: trigger ?? 'unknown', source: 'project-override', prev: prevMode, mode: projectSettings.permissionModeOverride });
      set({ permissionMode: projectSettings.permissionModeOverride, permissionTouched: false });
      return;
    }
    const prefs = usePreferencesStore.getState().preferences;
    if (prefs.permissionMode === 'latest') {
      // 'latest': keep last-used mode (or fall back to stored lastPermissionMode)
      const last = prefs.lastPermissionMode ?? get().permissionMode;
      debugLogger.info('PERM-TRACE reset', { trigger: trigger ?? 'unknown', source: 'latest', prev: prevMode, mode: last });
      set({ permissionMode: last, permissionTouched: false });
    } else {
      const resolved = prefs.permissionMode ?? DEFAULT_PERMISSION_MODE;
      debugLogger.info('PERM-TRACE reset', { trigger: trigger ?? 'unknown', source: prefs.permissionMode ? 'global-fixed' : 'hard-default', prev: prevMode, mode: resolved });
      set({ permissionMode: resolved, permissionTouched: false });
    }
  },

  setActiveModel: (model: string | null) => set((s) =>
    // RU-01.2.1 v2 verify53 (#58): "Default" is named by what Default turns run. A turn that
    // ran on a pick — e.g. the picked turn still running when the person went back to
    // Default — reports that pick, which is not what the next (Default) send runs.
    (s.modelTouched && s.selectedModel === '' && s.streamingTurnModelPicked === true ? {} : { activeModel: model })),

  toggleThinkingExpanded: () => set((state) => ({ thinkingExpanded: !state.thinkingExpanded })),

  setProjectSettings: (settings: StoredProjectSettings | null, projectSlug: string | null) =>
    set({ projectSettings: settings, projectSettingsSlug: projectSlug }),
  setRunSettingsPinned: (pinned: boolean) => set({ runSettingsPinned: pinned }),

  rewindFiles: (sessionId: string, workingDirectory: string, messageUuid: string, dryRun?: boolean) => {
    // Allow the actual rewind call (dryRun=false) even when isRewinding is
    // still true from the preceding dryRun — the guard only blocks new
    // independent rewind requests, not the confirmation step.
    if (get().isRewinding && dryRun) return;
    set({ isRewinding: true });
    const socket = getSocket();
    socket.emit('session:rewind-files', { sessionId, workingDirectory, messageUuid, dryRun });
  },

  setIsRewinding: (isRewinding: boolean) => set({ isRewinding }),

  setGenerationProgress: (progress) => set({ generationProgress: progress }),

  setCliPhase: (phase) => set({ cliPhase: phase }),

  setCliScreenStalled: (stalled) => set({ cliScreenStalled: stalled }),

  setBackgroundWaiting: (waiting, pendingCount, waitingElapsedMs) => set({
    backgroundWaiting: waiting,
    // RU-03.1 v2 #32: only the server knows when the wait began. Without its measure
    // (an older server), fall back to "since the card last came up".
    backgroundWaitingSince: !waiting
      ? null
      : waitingElapsedMs !== undefined
        ? Date.now() - waitingElapsedMs
        : (get().backgroundWaitingSince ?? Date.now()),
    // Every waiting:true receipt IS a sign of life (the server throttles emits
    // to real stream activity) — refresh the stale-meter anchor.
    backgroundLastActivityTs: waiting ? Date.now() : null,
    backgroundPendingCount: pendingCount,
  }),

  setLastDryRunResult: (result: ChatState['lastDryRunResult']) => set({ lastDryRunResult: result }),

  clearLastDryRunResult: () => set({ lastDryRunResult: null }),

  // Story 25.9: Summarize actions
  setSummarizing: (isSummarizing: boolean, messageUuid?: string | null) =>
    set({ isSummarizing, summarizingMessageUuid: messageUuid ?? null }),
  setEditingMessageUuid: (uuid: string | null) =>
    set({ editingMessageUuid: uuid, editingDraft: null, editingIsSummary: false, editingNeedsFocus: uuid !== null }),
  setEditingDraft: (draft: string) => set({ editingDraft: draft }),
  consumeEditingFocus: () => set({ editingNeedsFocus: false }),
  openSummaryEdit: (messageId: string, summary: string) =>
    set({ editingMessageUuid: messageId, editingDraft: summary, editingIsSummary: true, editingNeedsFocus: true }),
  setForkedSessionId: (id: string) => set({ forkedSessionId: id }),
  clearForkedSessionId: () => set({ forkedSessionId: null }),

  clearRekeyedSessionId: () => set({ rekeyedSessionId: null }),

  enterBranchViewer: () => {
    const { isStreaming, compactionPhase } = get();
    if (isStreaming || compactionPhase !== null) return;
    set({ isBranchViewerMode: true, viewerBranchSelections: {} });
  },
  exitBranchViewer: (opts) => {
    set({ isBranchViewerMode: false, viewerBranchSelections: {} });
    cancelBranchSwitchTimer();
    if (opts?.skipEmit !== true) {
      const socket = getSocket();
      const { currentSessionId: sessionId, windowStart } = useMessageStore.getState();
      if (socket && sessionId) {
        // Story 57.3: the reply's window reaches back to what this list already holds.
        socket.emit('messages:switch-branch', { sessionId, branchSelections: {}, windowStart });
      }
    }
  },
  updateViewerSelection: (selectionKey: string, newIndex: number) => {
    set((state) => ({
      viewerBranchSelections: { ...state.viewerBranchSelections, [selectionKey]: newIndex },
    }));
  },

  // USER/authority path (EngineSelector click, join payloads, list cache): marks the
  // selection as touched so the 44.2 seed can never override it. Any authority strong
  // enough to call this outranks the seed by definition (a born session's identity, a
  // human click) — the flag doubles as "identity locked". Also clears a pending
  // fallback notice: it describes a seed decision that no longer stands.
  setCurrentSessionProvider: (provider: EngineProvider) =>
    set({ currentSessionProvider: provider, providerResolved: true, providerSelectionTouched: true, providerSeedNotice: null }),

  // SEED path (Story 44.2): default-provider chain result for an unborn session.
  // Never marks touched — a later user click always wins over the seed.
  seedSessionProvider: (provider, notice) =>
    set({ currentSessionProvider: provider, providerResolved: true, providerSeedNotice: notice ?? null }),

  // PAYLOAD path: evidence from the session's own record, whichever provider it
  // names. Resolves without claiming a human decided it.
  resolveSessionProvider: (provider) =>
    set({ currentSessionProvider: provider, providerResolved: true, ...(provider === 'codex' ? { codexSettingsRestored: true } : {}) }),

  // USER path (41.4 setters): every explicit control touch locks THAT AXIS
  // against the 44.3 defaults seed (touched mirror of providerSelectionTouched).
  setSelectedCodexModel: (model: string) => set({ selectedCodexModel: model, codexControlTouches: { ...get().codexControlTouches, model: true } }),

  setSelectedCodexEffort: (effort: string) => set({ selectedCodexEffort: effort, codexControlTouches: { ...get().codexControlTouches, effort: true } }),

  setSelectedCodexServiceTier: (serviceTier: string) => set({ selectedCodexServiceTier: serviceTier, codexControlTouches: { ...get().codexControlTouches, serviceTier: true } }),

  // The two policy axes also PERSIST the pick as the 'latest' restore source.
  // Written unconditionally (not only while 'latest' is the configured default)
  // so that turning 'latest' on later restores the truly most recent choice —
  // the same discipline as setPermissionMode/lastPermissionMode.
  setCodexSandboxPolicy: (policy: CodexSandboxPolicy) => {
    set({ codexSandboxPolicy: policy, codexControlTouches: { ...get().codexControlTouches, sandboxPolicy: true } });
    usePreferencesStore.getState().updatePreference('lastCodexSandboxPolicy', policy);
  },

  setCodexApprovalPolicy: (policy: CodexApprovalPolicy) => {
    set({ codexApprovalPolicy: policy, codexControlTouches: { ...get().codexControlTouches, approvalPolicy: true } });
    usePreferencesStore.getState().updatePreference('lastCodexApprovalPolicy', policy);
  },

  // SEED path (Story 44.3): chain-resolved defaults land without touching —
  // the pinned initial values below stay the synchronous floor; this layers
  // the async chain result on top once per session.
  seedCodexDefaults: (values) => {
    // Per axis, same rule as restoreCodexSessionSettings: an axis the person
    // picked before the chain arrived keeps that pick; the others get the chain
    // (RU-03.2.1 v2 #37 — one early pick used to drop the whole seed, so the
    // first turn ran on the Codex config defaults instead of the chain).
    const touched = get().codexControlTouches;
    set({
      ...(!touched.model ? { selectedCodexModel: values.model } : {}),
      ...(!touched.effort ? { selectedCodexEffort: values.effort } : {}),
      ...(!touched.serviceTier ? { selectedCodexServiceTier: values.serviceTier } : {}),
      ...(!touched.approvalPolicy ? { codexApprovalPolicy: values.approvalPolicy } : {}),
      ...(!touched.sandboxPolicy ? { codexSandboxPolicy: values.sandboxPolicy } : {}),
    });
  },

  restoreCodexSessionSettings: (values) => {
    const touched = get().codexControlTouches;
    set({
      codexSettingsRestored: true,
      ...(values.model !== undefined && !touched.model ? { selectedCodexModel: values.model } : {}),
      ...(values.effort !== undefined && !touched.effort ? { selectedCodexEffort: values.effort } : {}),
      ...(values.serviceTier !== undefined && !touched.serviceTier ? { selectedCodexServiceTier: values.serviceTier } : {}),
      ...(values.approvalPolicy !== undefined && !touched.approvalPolicy ? { codexApprovalPolicy: values.approvalPolicy } : {}),
      ...(values.sandboxPolicy !== undefined && !touched.sandboxPolicy ? { codexSandboxPolicy: values.sandboxPolicy } : {}),
      ...(values.model ? { activeModel: values.model } : {}),
    });
  },

  resetCodexSessionState: () =>
    set({
      currentSessionProvider: 'claude',
      providerResolved: false,
      providerSeedNotice: null,
      providerSelectionTouched: false,
      selectedCodexModel: '',
      selectedCodexEffort: '',
      selectedCodexServiceTier: '',
      codexSandboxPolicy: DEFAULT_CODEX_SANDBOX_POLICY,
      codexApprovalPolicy: DEFAULT_CODEX_APPROVAL_POLICY,
      codexControlTouches: {},
      codexSettingsRestored: false,
      activeModel: null,
    }),

  addResultError: (data: ResultErrorData) => {
    const segments = get().streamingSegments;
    set({
      lastResultError: data,
      streamingSegments: [
        ...segments,
        {
          type: 'result_error' as const,
          subtype: data.subtype,
          errors: data.errors,
          totalCostUSD: data.totalCostUSD,
          numTurns: data.numTurns,
          result: data.result,
          ...(data.codexWriterLock ? { codexWriterLock: data.codexWriterLock } : {}),
        },
      ],
    });
  },
}));
