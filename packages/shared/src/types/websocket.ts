/**
 * WebSocket Types for Socket.io communication
 * Story 1.4: WebSocket Server Setup
 * Story 1.6: Session Management - Added session events
 */

import type { StreamChunk, ToolCall, Message, PermissionRequest, PermissionMode, ChatUsage, ThinkingEffort, SubscriptionRateLimit, ApiHealthStatus, AccountInfo, EngineProvider, CodexSandboxPolicy, CodexApprovalPolicy, CodexSessionSettings } from './sdk.js';
import type { ToolResult, CompactMetadata, TaskNotificationData, EngineNotice } from './streaming.js';
import type { ImageAttachment, ImageRef } from './message.js';
import type { TerminalCreateRequest, TerminalListRequest, TerminalListResponse, TerminalInputEvent, TerminalResizeEvent, TerminalAckEvent, TerminalCreatedResponse, TerminalOutputEvent, TerminalExitEvent, TerminalErrorEvent, TerminalAccessInfo } from './terminal.js';
import type { DashboardStatusChangeEvent } from './dashboard.js';
import type { RepresentativeSummary } from './project.js';
import type { HistoryMessage } from './history.js';
import type { MessagesDiff } from '../utils/messagesDiff.js';

/** BS-46: why a failed turn's message did not go to the other engine. */
export type EngineFallbackSkipReason = 'tools-ran' | 'unavailable' | 'start-failed';

/**
 * BS-46: what the engine fallback did with a failed turn. `moved` = the message
 * went to `toSessionId` on `toProvider` (a new conversation, or the one an
 * earlier failure of the same session already went to); `skipped` = it did not.
 */
export interface EngineFallbackEvent {
  /** The session whose turn failed */
  sessionId: string;
  projectSlug: string;
  outcome: 'moved' | 'skipped';
  fromProvider: EngineProvider;
  toProvider: EngineProvider;
  /** limit = a usage/rate limit; error = another engine failure */
  reason: 'limit' | 'error';
  toSessionId?: string;
  skipReason?: EngineFallbackSkipReason;
}
import type { HistoryPrefixSummary } from '../utils/historyWindow.js';
import type { SnippetItem } from './command.js';
import type { HarnessScope, HarnessExternalChangeEvent } from './harness.js';
import type { UserPreferences } from './preferences.js';
import type { ProjectSettingsApiResponse, ProjectRelocationProgressEvent, ProjectRelocatedEvent, ProjectRelocationFailedEvent, ProjectListChangeEvent } from './project.js';
import type {
  AccountSwitchedEvent,
  AccountRemovedEvent,
  AccountDriftEvent,
  ClaudeLoginErrorReason,
  CodexLoginErrorReason,
} from './accounts.js';
import type { CodexRateLimitSnapshot, CodexStatusResponse } from './cli.js';
import type { BackupRunState, BackupSetupInputState } from './backup.js';
import type { RunnerInterjectionCause, RunnerRunLevel } from './scriptRunner.js';
import type { DiskSpaceStatus } from './diskSpace.js';
import type { SafeRestartStatus } from './safeRestart.js';
import type { PromptScheduleRecurrence } from './promptSchedule.js';

// ===== Prompt Chain =====

/**
 * Story 24.1: Prompt chain item for server-side chain state management
 */
export interface PromptChainItem {
  id: string;
  content: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  createdAt: number;
  retryCount?: number;
  /** How many attachments the item sends with its text (absent = none). The attachments
   * themselves stay on the server (RU-03.3 v2 #27·#28). */
  attachmentCount?: number;
}

/**
 * RU-01.2.1 v2 #53 (owner answer Q48 ⓑ): a conversation's chain stopped because the turn
 * before its waiting items failed — they wait until a person continues (`chain:resume`), sends
 * the failed item again (`chain:retry`, which puts it first) or removes every waiting item.
 */
export interface PromptChainHalt {
  /** 'item' = a queued item failed for good (or went to the other engine's conversation);
   * 'turn' = a turn sent directly (a person's send, a tool's send) failed. */
  cause: 'item' | 'turn';
  /** The failed item a person can send again — absent when there is none to send. */
  failedItemId?: string;
}

// ===== Connection Status =====

/**
 * WebSocket connection status
 */
export type ConnectionStatus = 'connected' | 'disconnected' | 'reconnecting';

// ===== Human confirmation cards (Story 64.2) =====

/**
 * What a person confirms on a card — one call, one target, one action.
 *  · runner-resume (64.2): resume a run an AI may not resume itself.
 *  · tool-call (64.3): a graded tool call only a Bypass conversation may make.
 *  · run-level (64.3): a launch that reached its tool with no run level picked.
 *    64.5: a tool-call card also asks for a reservation on another project's conversation.
 */
export type HumanConfirmationAction = 'runner-resume' | 'tool-call' | 'run-level';

/**
 * A card's life: `open` until a person answers, `settling` while an approval runs (shown,
 * not answerable, not a pending decision), then one end state, once:
 * approved (done) · denied · already-handled (someone handled the target first) ·
 * gone (the target was deleted or ended) · failed (the action was refused — `outcome.reason`) ·
 * replaced (a newer request for the same target took its place).
 */
export type HumanConfirmationStatus =
  | 'open'
  | 'settling'
  | 'approved'
  | 'denied'
  | 'already-handled'
  | 'gone'
  | 'failed'
  | 'replaced';

/** Story 64.3: why a resume card was raised — one card per run, one or more reasons. */
export type RunnerResumeReason =
  /** A message sent into its conversation stopped it (64.2). */
  | { kind: 'interjection' }
  /**
   * It was launched wider than the asking conversation and goes on at its recorded level —
   * `own` (this run's, when wider) and / or `root` (its tree's root's, after it ends, when wider).
   */
  | { kind: 'wide-ceiling'; own?: PermissionMode; root?: PermissionMode }
  /** It predates recorded levels — it goes on as it was started. */
  | { kind: 'no-ceiling' };

/** A runner-resume card's body (Story 64.2): the run, as it stood. */
export interface RunnerResumeConfirmationContent {
  /** The run's project (may differ from the requesting conversation's). */
  projectSlug: string;
  instanceId: string;
  /** The run's display name. */
  runName: string;
  /** Story 64.3: why the card was raised. */
  reasons: RunnerResumeReason[];
  /** What stopped it, with titles — absent when no message holds it, or unknown. */
  cause?: RunnerInterjectionCause;
  /** The requesting conversation's title — absent when unknown. */
  callerTitle?: string;
  /** The AI sent edited code to resume on (read it through the card's source route). */
  edited: boolean;
}

/** Story 64.3: one input item of the call a card would run, as the card shows it. */
export interface ConfirmationInputItem {
  name: string;
  /** The value (a string as is, anything else as JSON) — absent when folded. */
  value?: string;
  /** Too long to carry here: its length. The requesting conversation's card reads it over REST. */
  foldedChars?: number;
  /** Parts that look like a secret were hidden (the read tools' masking). */
  masked?: true;
}

/** Story 64.3: a Codex approval × sandbox pair. */
export interface ConfirmationCodexPolicy {
  approvalPolicy: CodexApprovalPolicy;
  sandboxPolicy: CodexSandboxPolicy;
}

/** Story 64.3: what a tool-call card's call applies (epic decision 5). */
export type ToolCallConfirmationEffect =
  /** R3: a permission mode, from the effective value now to the new one. */
  | { kind: 'permission-mode'; current: PermissionMode; next: PermissionMode }
  /** R3: a Codex approval × sandbox pair, now → new. */
  | { kind: 'codex-policy'; current: ConfirmationCodexPolicy; next: ConfirmationCodexPolicy }
  /** R3: a value no rule can rank (permission rules, switches) — whether it widens cannot be told. */
  | { kind: 'opaque' }
  /** R4: what runs unasked from the next conversation on, or a guard that blocks tools. */
  | { kind: 'code-surface' }
  /** R5 + Bypass, a file rewind: hard to undo, the files may include permission / code surfaces. */
  | { kind: 'rewind' }
  /** R5 + Bypass: deletes a guard or a code surface. */
  | { kind: 'delete-surface' }
  /** ISSUE-170 — R2: an ordinary change (asked only because of where it acts, see `narrow-sandbox`). */
  | { kind: 'change' }
  /** ISSUE-170 — R5 without Bypass: an ordinary deletion. */
  | { kind: 'delete' }
  /** Story 64.4 — R5, a working-tree change (delete / move / rename / revert files) while other work runs there. */
  | { kind: 'worktree' }
  /**
   * Story 64.5 — a prompt reservation on another project's conversation: when it fires
   * (epoch ms, the server's timezone), the rule, the mode it is recorded with (the calling
   * conversation's, clamped), the target's mode now, and whether a run holds the target now.
   */
  | {
      kind: 'schedule';
      nextFireAt: number;
      timezone: string;
      recurrence: PromptScheduleRecurrence;
      mode: PermissionMode;
      targetMode: PermissionMode;
      runnerHeld?: true;
    };

/**
 * Story 64.4: why a tool-call card was raised. `needs-bypass` — only a Bypass conversation may
 * make the change (64.3); `in-progress` — other work runs in the project it changes.
 * Story 64.5: `other-project-session` — a reservation on another project's conversation.
 * ISSUE-170: `narrow-sandbox` — a Codex conversation without the full-access sandbox changes
 * something that belongs to no project.
 */
export type ToolCallConfirmationReason = 'needs-bypass' | 'in-progress' | 'other-project-session' | 'narrow-sandbox';

/** Story 64.4: the work running in the project a tool-call card's change acts on (the caller and the call's own target conversation left out). */
export interface ToolCallConfirmationBusy {
  sessions: Array<{ projectSlug: string; sessionId: string; title?: string }>;
  runs: Array<{ projectSlug: string; instanceId: string; name: string }>;
  /** Left out past each list's cap. */
  moreSessions: number;
  moreRuns: number;
}

/** A place in Hammoc's screen where a person makes a change a tool makes (RU-03.2.2 v2 #13 — the card's key for its name). */
export type HammocScreenPlace =
  | 'account'
  | 'codex-account'
  | 'backup'
  | 'rewind-button'
  | 'harness'
  | 'harness-code'
  | 'tool-bundles'
  | 'snippets'
  | 'project-settings'
  | 'methodology-install'
  | 'grovespec-upgrade'
  | 'weavedoc-upgrade'
  | 'relocation-backup'
  | 'project-archives'
  | 'codex-image-cleanup'
  | 'settings-file'
  | 'schedules'
  | 'permission-mode-selector'
  | 'global-settings'
  | 'global-permissions'
  | 'cli-path'
  | 'notifications';

/** Story 64.3: a tool-call card's body — a call only a Bypass conversation may make, as it would run. */
export interface ToolCallConfirmationContent {
  toolName: string;
  /** The tool's title (English, as declared). */
  toolTitle: string;
  /** Absent = a tool with no grade (Story 64.5 — the Epic 40 schedule tool). R2 only on a `narrow-sandbox` card. */
  grade?: 'R2' | 'R3' | 'R4' | 'R5';
  /** Where it acts: no project (a global setting), projects (slugs), conversations. */
  global: boolean;
  projectSlugs: string[];
  sessions: Array<{ sessionId: string; title?: string }>;
  effect: ToolCallConfirmationEffect;
  /** The calling conversation's permission as text (e.g. `default`, `auto × workspace-write`) — what an older client shows. */
  callerCeiling: string;
  /** RU-05.1 v2 #18: a Codex caller's approval × sandbox, which the card names by the input row's chip names. */
  callerCodex?: ConfirmationCodexPolicy;
  /** The request as sent, item by item. */
  items: ConfirmationInputItem[];
  /** Where in Hammoc's screen a person makes the same change — the card names it in the viewer's language (RU-03.2.2 v2 #13). */
  screen?: HammocScreenPlace;
  /** The same place in English (what an AI's refusal names) — shown when the viewer has no name for `screen`. */
  screenHint?: string;
  callerTitle?: string;
  /** Story 64.4: why it was raised — absent = `['needs-bypass']` (a 64.3 card). */
  reasons?: ToolCallConfirmationReason[];
  /** Story 64.4: the work that runs where it acts (`in-progress` cards). */
  busy?: ToolCallConfirmationBusy;
  /** Story 64.4: the change is refused while a script run is live there (a project delete) — stop it first. */
  runsBlock?: true;
}

/** Story 64.3: what a run-level card's launch starts. */
export type RunLevelConfirmationLaunch =
  | { kind: 'script'; scriptName: string }
  | { kind: 'ad-hoc'; label?: string }
  | { kind: 'conversation'; messageHead: string }
  | { kind: 'board'; itemId: string; action: string }
  | { kind: 'fork'; sessionId: string; title?: string }
  | { kind: 'methodology'; action: string };

/** Story 64.3: a run-level card's body — a launch waiting for a person to pick Auto or Bypass. */
export interface RunLevelConfirmationContent {
  toolName: string;
  launch: RunLevelConfirmationLaunch;
  /** The project it starts in. */
  projectSlug: string;
  /** The calling conversation's mode — not a run level, so a run would wait at every approval. */
  callerMode: PermissionMode;
  items: ConfirmationInputItem[];
  callerTitle?: string;
}

/** What an ended card shows. */
export interface HumanConfirmationOutcome {
  /** failed: the refusal's reason, as the runner screen's resume would show it. */
  reason?: string;
  /** approved: the members below the resume left stopped (their display names). */
  skippedHeld?: string[];
  /** Story 64.3 — approved call: its result's note, uncut (English, as the tool says it — RU-05.1 v2 #9). */
  summary?: string;
  /** Story 64.3 — approved launch: the level the person picked and the run it started. */
  runLevel?: RunnerRunLevel;
  instanceId?: string;
  projectSlug?: string;
}

interface HumanConfirmationCardBase {
  id: string;
  /** The conversation whose tool call raised it — where it shows, and the only one it answers to. */
  callerSessionId: string;
  callerProjectSlug: string;
  /** Epoch ms. */
  createdAt: number;
  status: HumanConfirmationStatus;
  /** The target changed since the card was drawn; it was redrawn and asks again. */
  reasked?: true;
  /** Epoch ms — ended cards only. */
  settledAt?: number;
  outcome?: HumanConfirmationOutcome;
}

/** One human confirmation card (Story 64.2) — server memory only, gone on restart. */
export type HumanConfirmationCard =
  | (HumanConfirmationCardBase & { action: 'runner-resume'; content: RunnerResumeConfirmationContent })
  | (HumanConfirmationCardBase & { action: 'tool-call'; content: ToolCallConfirmationContent })
  | (HumanConfirmationCardBase & { action: 'run-level'; content: RunLevelConfirmationContent });

/** Story 64.3: a card's body by its action. */
export type HumanConfirmationContentOf<A extends HumanConfirmationAction> = Extract<HumanConfirmationCard, { action: A }>['content'];

/** A conversation's cards (`confirmation:cards`, GET /api/confirmations/:sessionId) — open and recent ended, oldest first. */
export interface HumanConfirmationState {
  sessionId: string;
  cards: HumanConfirmationCard[];
}

// ===== Decision gathering (Story 60.4) =====

interface PendingDecisionBase {
  projectSlug: string;
  sessionId: string;
  requestId: string;
  /** The tool the card is about. */
  toolName: string;
  /** When the card started waiting (ms). */
  requestedAt: number;
  /** The conversation's label, whitespace-folded and cut to 120 chars. */
  firstPrompt?: string;
  /** The conversation is held by a script runner. */
  runnerOwned?: boolean;
}

/**
 * Story 60.4: one approval or question card waiting for a person's answer, with
 * the card body it was raised with — the server's single "what awaits a person"
 * list (`listPendingInteractions`) as the decisions panel receives it.
 */
export interface PendingInteractionDecision extends PendingDecisionBase {
  interactionType: 'permission' | 'question';
  /** The engine of the stream that raised the card. */
  provider: EngineProvider;
  /** The `permission:request` payload the card was raised with (never truncated). */
  request: PermissionRequest;
  /**
   * The assistant's message right above the card in the conversation — usually what the
   * card asks about: the turn's last text block before it. Absent when the turn wrote none.
   * The decisions list cuts it to 4000 chars (`precedingMessageTruncated`).
   */
  precedingMessage?: string;
  precedingMessageTruncated?: true;
}

/** Story 64.2: an open human confirmation card (`requestId` = card id, `sessionId` = the requesting conversation). */
export interface PendingConfirmationDecision extends PendingDecisionBase {
  interactionType: 'confirmation';
  card: HumanConfirmationCard;
}

export type PendingDecision = PendingInteractionDecision | PendingConfirmationDecision;

/** Story 60.4: `decisions:list` payload — oldest wait first, capped; `omitted` = the overflow. */
export interface DecisionListEvent {
  items: PendingDecision[];
  omitted: number;
}

/** Story 60.4: `decisions:respond` payload — an answer aimed at a named conversation's card. */
export interface DecisionRespondRequest {
  sessionId: string;
  requestId: string;
  approved: boolean;
  /** 'confirmation' (Story 64.2): a human confirmation card — `requestId` is the card id. */
  interactionType: 'permission' | 'question' | 'confirmation';
  response?: string | string[] | Record<string, string | string[]>;
}

/**
 * `decisions:respond` acknowledgement, sent once the server has handled the answer
 * (RU-03.2.2 v2 #1·#2). `open`: the card still waits for a person — the answer was not
 * taken (a run-level approval naming no level) or the card asks again (re-asked).
 * `taken` (RU-03.2.2 v2 verify7 신규-A): whether this answer was the one the card took —
 * false when the card was already closed (answered elsewhere first, or gone with its turn)
 * and the answer was dropped. Absent (an older server) reads as taken.
 */
export interface DecisionRespondAck {
  open: boolean;
  taken?: boolean;
}

/**
 * Story 63.1: one socket's screen state (`presence:report`).
 * - sessionId / projectSlug: the conversation the chat screen shows, null off the chat screen
 * - foreground: `document.visibilityState === 'visible'`
 * - active: a person's input on that screen within the last few minutes
 */
export interface PresenceReport {
  sessionId: string | null;
  projectSlug: string | null;
  foreground: boolean;
  active: boolean;
}

/**
 * Story 66.1: how a screen resume went (`connection:resume-report`).
 * - verified: the round-trip check was answered — the connection was kept
 * - verify-timeout: no answer within the check's limit — reconnected
 * - verify-dropped: the connection dropped during the check — reconnected at once
 * - already-down: the connection was down when the screen came back — reconnected
 * - login-held: an in-app login was in flight and the check got no answer — not torn down
 */
export type ResumeOutcome = 'verified' | 'verify-timeout' | 'verify-dropped' | 'already-down' | 'login-held';

/**
 * Story 66.1: one screen resume's outcome, sent once its handling has finished (the check
 * answered, or the reconnect and the open conversation's re-join done). Durations only, in
 * milliseconds, measured from the moment the screen came back — never absolute times. A
 * value is null when that step did not happen (no check ran, no reconnect, no open
 * conversation).
 */
export interface ResumeReport {
  outcome: ResumeOutcome;
  /** What brought the screen back. */
  trigger: 'visibilitychange' | 'pageshow' | 'online';
  /** How long the screen was hidden (null without a hide — `online`, a BFCache restore). */
  hiddenMs: number | null;
  /** The round-trip check's answer time. */
  verifyMs: number | null;
  /** Resume → the new connection's `connect`. */
  connectMs: number | null;
  /** Resume → the open conversation's re-join answer (`stream:status`). */
  resyncMs: number | null;
  /** Connection attempts this resume started (forced and the library's retries). */
  attempts: number;
  /** Whether the resume watchdog abandoned a hung attempt. */
  watchdog: boolean;
  /** The transport the resume ended on (null when no connection). */
  transport: 'websocket' | 'polling' | null;
}

// ===== Client to Server Events =====

/**
 * Events emitted from client to server
 */
export interface ClientToServerEvents {
  'chat:send': (data: {
    content: string;
    workingDirectory: string;
    sessionId?: string;
    resume?: boolean;
    permissionMode?: PermissionMode;
    model?: string;
    /**
     * Claude sessions only: `model` above carries the USER's explicit
     * in-session pick (not the project/global default chain the client resolves
     * into the same field). The server records such a pick on the session
     * record (`SessionIndexEntry.claudeModel`) for selector re-seed on
     * re-entry. Absent ⇒ default-chain resolution — never recorded.
     */
    modelExplicit?: boolean;
    /**
     * Both engines (RU-01.2.1 v2 #58; Codex: RU-08 v2 verify48 신규-A): the person
     * picked "Default" for the model in this conversation — `model`, if present, is
     * only the client's default-chain resolution (Claude). The server skips the
     * conversation's recorded pick for this turn and deletes it
     * (`SessionIndexEntry.claudeModel` / `codexModel`), so the conversation follows
     * the default chain (Codex: the config default) and reopens at Default. Absent (an
     * untouched selector, a turn the server opens itself, an older client) ⇒ the
     * recorded pick, if any, still applies.
     */
    modelDefault?: boolean;
    images?: ImageAttachment[];
    effort?: ThinkingEffort;
    /**
     * Claude sessions only: `effort` above is the USER's explicit in-session
     * pick rather than the global default-effort seed. Same record/re-seed
     * rule as `modelExplicit` (`SessionIndexEntry.claudeEffort`).
     */
    effortExplicit?: boolean;
    /** `modelDefault`'s rule for the level — Claude `effort` (#58), Codex `codexEffort`. */
    effortDefault?: boolean;
    resumeSessionAt?: string;
    forkSession?: boolean;
    rewindToMessageUuid?: string;
    expectedBranchTotal?: number;
    /**
     * Epic 41 (Story 41.3): engine provider for a NEW session (unspecified ⇒
     * 'claude'). Resume ignores/validates this — the session record's
     * discriminator is the single routing source; a mismatch is rejected.
     */
    provider?: EngineProvider;
    /**
     * Epic 41 (Story 41.4): Codex sessions only — Codex-native policy axes for
     * this send. Absent ⇒ pinned defaults (`workspace-write` × `untrusted`).
     * Claude sessions ignore both (byte-identical fall-through).
     */
    codexSandboxPolicy?: CodexSandboxPolicy;
    codexApprovalPolicy?: CodexApprovalPolicy;
    /**
     * BS-13: Codex sessions only — explicit reasoning-effort level for this
     * send (open catalog vocabulary, e.g. `low`/`xhigh`/`ultra`). Absent ⇒
     * config-default behavior. Claude sessions ignore it (separate from the
     * Claude-only `effort: ThinkingEffort` axis above).
     */
    codexEffort?: string;
    /**
     * BS-31: Codex sessions only — service-tier catalog id for this send
     * (e.g. `priority`). Absent ⇒ the Codex config tier. Claude ignores it.
     */
    codexServiceTier?: string;
  }) => void;
  /**
   * RU-08 v2 #19: end the process holding the conversation's Codex writer lock
   * (only `pid`, which the person confirmed — nothing is ended when another
   * process holds it now) and, once the lock is free, send the refused message again.
   */
  'codex:writer-lock:retry': (
    data: { sessionId: string; pid: number },
    ack: (result: CodexWriterLockRetryResult) => void,
  ) => void;
  'chat:abort': () => void;
  'permission:respond': (data: {
    requestId: string;
    approved: boolean;
    interactionType: 'permission' | 'question';
    response?: string | string[] | Record<string, string | string[]>;
  }) => void;
  /**
   * `origin` is a diagnostics-only tag naming WHICH affordance initiated the change
   * (button-click / shift-tab / plan-exit / settings / …). The server logs it so a later
   * "why did this session's mode change?" question is answerable from the server log alone —
   * client-side debug logs only persist in dev mode, so the origin would otherwise be lost on
   * a production install. Never used for routing or authorization.
   *
   * `cycleStep` (RU-01.2.1 v2 #56): this change is one step of the chip / Shift+Tab cycle, so
   * it may be a mode the person is only passing through. The server lands such a step at once
   * only when it narrows the conversation's running mode on the approval axis; otherwise it
   * settles briefly and lands only if no later change arrived. Absent (plan approval, settings,
   * older clients) ⇒ applied at once, as before.
   */
  'permission:mode-change': (data: { mode: PermissionMode; projectSlug?: string; origin?: string; cycleStep?: boolean }) => void;
  /** opts.forceReplay (history watchdog retry): bypass the same-socket join
   *  dedup and re-deliver history/status — the client is explicitly saying it
   *  never received the transcript. */
  'session:join': (sessionId: string, projectSlug?: string, opts?: { forceReplay?: boolean }) => void;
  'session:leave': (sessionId: string) => void;
  // Story 63.1: what this socket's screen shows and whether a person is at it —
  // sent on (re)connect and on every change. The server's "someone is viewing
  // this conversation" judgement (unread marks, conversation notifications)
  // reads only these reports, never session-room membership.
  'presence:report': (report: PresenceReport) => void;
  // Story 66.1: the screen-resume round-trip check — the server only answers (ack), at once.
  'connection:probe': (ack: () => void) => void;
  // Story 66.1: one screen resume's outcome — the server logs it as one INFO line.
  'connection:resume-report': (report: ResumeReport) => void;
  // Story 57.2: a turn-end diff did not match the client's canonical baseline —
  // re-send the session's canonical (as stream:history with an edition) to THIS
  // socket only. Ignored unless the socket is in that session's room.
  'stream:resync': (sessionId: string) => void;
  // Story 57.3: the page of canonical history before the client's window. Answered
  // (stream:history-prefix, to THIS socket only) from the edition this socket last
  // received; anything else gets the stale form.
  'stream:load-prefix': (data: StreamLoadPrefixRequest) => void;
  // Story 37.8: CLI mirror collapse/expand + remount restore. The mirror panel emits this
  // (no payload) whenever it (re)mounts; the server resolves the socket's current session
  // and pushes a one-time cli:screen-frame from the screen cache (cache miss / SDK → no-op).
  // A control channel separate from the cli:screen-frame display event, so collapse/expand —
  // which does NOT re-fire session:join — can still pull the current screen.
  'cli:request-screen-frame': () => void;
  'cli:debug-log': (data: { ts: string; ev: string; d?: Record<string, unknown> }) => void;
  'project:join': (projectSlug: string) => void;
  'project:leave': (projectSlug: string) => void;
  // Story 17.1: Terminal PTY events
  'terminal:create': (data: TerminalCreateRequest) => void;
  'terminal:input': (data: TerminalInputEvent) => void;
  'terminal:resize': (data: TerminalResizeEvent) => void;
  'terminal:ack': (data: TerminalAckEvent) => void;
  'terminal:close': (data: { terminalId: string }) => void;
  'terminal:list': (data: TerminalListRequest) => void;
  'terminal:access:request': () => void;
  // Story 20.1: Dashboard subscription events
  'dashboard:subscribe': () => void;
  'dashboard:unsubscribe': () => void;
  // Story 60.4: decision gathering — join/leave the `decisions` room (a join is
  // answered with the current list) and answer a named conversation's card.
  'decisions:subscribe': () => void;
  'decisions:unsubscribe': () => void;
  'decisions:respond': (data: DecisionRespondRequest, ack?: (result: DecisionRespondAck) => void) => void;
  // Mid-turn steering: inject a user message into the currently running turn
  // (engine folds it in at its next generation boundary) — a script runner's
  // turn included (Story 59.2: the message lands at once and the run stops
  // after that step). Server answers a miss with steer:unavailable; the
  // client re-routes the text as a chain item.
  // steerId (Story BS-32): client-minted uuid — echoed on user:steered,
  // steer:unavailable and steer:dropped so replies identify the original input.
  'chat:steer': (data: { sessionId: string; content: string; steerId?: string }) => void;
  // Story 24.1: Prompt chain events
  // modelExplicit/effortExplicit (+ modelDefault/effortDefault, RU-01.2.1 v2 #58): same
  // claude pick markers as chat:send —
  // a chained turn is often the ONLY send that carries a mid-stream pick, so the
  // record rule must ride the chain item too.
  // images: the message's attachments, sent with the item's turn like chat:send's
  // (RU-03.2.1 v2 #1 — they used to be dropped). provider: the engine picked for an
  // UNBORN conversation, as chat:send carries it on the first send (RU-03.2.1 v2 #5);
  // a born conversation's record decides, so it is omitted then.
  // ack (optional — RU-03.2.1 v2 verify48 #47): answered after the room's chain:update that
  // holds a queued item, or after a refusal; `queued` says which.
  'chain:add': (data: { sessionId: string; content: string; workingDirectory: string; permissionMode?: PermissionMode; model?: string; modelExplicit?: boolean; modelDefault?: boolean; effort?: ThinkingEffort; effortExplicit?: boolean; effortDefault?: boolean; codexSandboxPolicy?: CodexSandboxPolicy; codexApprovalPolicy?: CodexApprovalPolicy; codexEffort?: string; codexServiceTier?: string; images?: ImageAttachment[]; provider?: EngineProvider }, ack?: (result: { queued: boolean }) => void) => void;
  'chain:remove': (data: { sessionId: string; id: string }) => void;
  // RU-03.3 v2 #28: send a failed item again — its own text and attachments (the server's
  // failure record keeps them), queued as a new waiting item with the execution context
  // given here (chain:add's fields minus content / images).
  'chain:retry': (data: { sessionId: string; id: string; workingDirectory: string; permissionMode?: PermissionMode; model?: string; modelExplicit?: boolean; modelDefault?: boolean; effort?: ThinkingEffort; effortExplicit?: boolean; effortDefault?: boolean; codexSandboxPolicy?: CodexSandboxPolicy; codexApprovalPolicy?: CodexApprovalPolicy; codexEffort?: string; codexServiceTier?: string; provider?: EngineProvider }) => void;
  'chain:clear': (data: { sessionId: string }) => void;
  'chain:reorder': (data: { sessionId: string; ids: string[] }) => void;
  // RU-01.2.1 v2 #53: a person continues a chain a failure stopped (PromptChainHalt) — its
  // waiting items go on; the failed item stays a failure.
  'chain:resume': (data: { sessionId: string }) => void;
  // Story 25.8: Standalone file rewind
  'session:rewind-files': (data: {
    sessionId: string;
    workingDirectory: string;
    messageUuid: string;
    dryRun?: boolean;
  }) => void;
  // Story 25.9: Summarize & continue
  'session:generate-summary': (data: {
    sessionId: string;
    messageUuid: string;
  }) => void;
  'session:cancel-summary': (data: {
    sessionId: string;
  }) => void;
  // Story 27.3: Branch viewer mode — switch branch via custom selections
  // Story 57.3: `windowStart` = the client's current window start, so the reply's
  // window still holds the message the user pressed.
  'messages:switch-branch': (data: { sessionId: string; branchSelections: Record<string, number>; windowStart?: number }) => void;
  // ISSUE-54: Snippet autocomplete — request available snippets list
  'snippets:list': (data: { workingDirectory: string }) => void;
  // Editor open-file watch: the server watches a file only while an editor has it
  // open (`path` = project-relative, as the editor holds it) and answers changes
  // with 'file:external-change'. Re-sent after a reconnect — a new socket has no rooms.
  'file:watch': (data: { projectSlug: string; path: string }) => void;
  'file:unwatch': (data: { projectSlug: string; path: string }) => void;
  // Story 28.0.5: Harness workbench external-change subscription (Epic 28)
  'harness:subscribe': (data: { scope: HarnessScope; projectSlug?: string }) => void;
  'harness:unsubscribe': (data: { scope: HarnessScope; projectSlug?: string }) => void;
  // Story BS-7: Claude Code in-app login (interactive /login over a disposable PTY).
  // auth:start spawns the login PTY + drives boot → /login; select-method injects the chosen
  // option (1/2/3); submit-code writes the pasted auth code; logout deletes the credentials file.
  // cancel ends this connection's login PTY (the user left the login screen) instead of leaving
  // it to its timeout. logout answers its ack with the outcome. The ack is required here because
  // this client always sends one (and bounds it with socket.timeout, whose typing only decorates
  // a required ack); the server still tolerates an older client sending none — it hears of a
  // failure on auth:error instead.
  'auth:start': () => void;
  'auth:select-method': (data: { method: 1 | 2 | 3 }) => void;
  'auth:submit-code': (data: { code: string }) => void;
  'auth:cancel': () => void;
  'auth:logout': (ack: (result: { ok: boolean }) => void) => void;
  // RU-06.1 v2 #20: "try again" on the account-not-saved notice — capture the credential that
  // notice is about afresh (with a new round of owner lookups; verify5 new-2: never another
  // credential that became live since); the outcome arrives on account:capture-settled.
  'account:capture-retry': () => void;
  // Story 41.6: Codex (ChatGPT account) in-app login — device-authorization flow.
  // start spawns `codex login --device-auth` (server relays url + user code back);
  // logout runs `codex logout` (the CLI's sanctioned inverse). No code-submit event:
  // the user types the code on OpenAI's page, never into Hammoc.
  'codex-auth:start': () => void;
  // RU-08 v2 #49: the user left every Codex login screen mid-login — end the connection's login
  // child now (the auth:cancel twin), so its 5-minute timeout error never lands on a later screen.
  'codex-auth:cancel': () => void;
  'codex-auth:logout': () => void;
}

// (Account switch/remove are driven over REST — see /api/accounts. The server
// only BROADCASTS the resulting account:switched / account:removed events below
// so other connected tabs stay in sync; clients do not emit them.)

// ===== Server to Client Events =====

/** The error card a turn ends on — `result:error`'s payload, and `stream:status`'s
 *  `lastResultError` (the card the session's latest turn ended on). */
export interface ResultErrorCard {
  subtype: string;
  errors?: string[];
  totalCostUSD?: number;
  numTurns?: number;
  result: string;
  /** RU-08 v2 #19: the turn was refused by a Codex thread writer lock */
  codexWriterLock?: CodexWriterLockInfo;
}

/**
 * RU-08 v2 #19 — who holds a Codex conversation's writer lock. Codex keeps one
 * writer per thread across every program sharing the Codex home
 * (`<CODEX_HOME>/thread-writer-locks/<threadId>.lock`, an OS file lock); a
 * resume while another program holds it fails. `hammoc` = a process of this
 * server; `other` = a process that is not recognized as one of the named programs.
 */
export type CodexWriterLockHolderKind = 'codex-app' | 'vscode' | 'terminal' | 'other' | 'hammoc';

export interface CodexWriterLockHolder {
  kind: CodexWriterLockHolderKind;
  pid: number;
}

/** What a writer-lock error card knows: the holder (null = not found) and the upstream text. */
export interface CodexWriterLockInfo {
  sessionId: string;
  holder: CodexWriterLockHolder | null;
  /** The send is kept on the server and can be sent again (`codex:writer-lock:retry`). */
  canResend: boolean;
  /** A quit-and-resend just ran and the lock came back (the program took it again). */
  reacquired?: boolean;
  /** The upstream error text — kept folded on the card for diagnostics. */
  detail: string;
}

/**
 * RU-01.2.1 v2 verify39/40 #52: the writer-lock card's quit-and-resend sent the refused
 * message (`content`, as it was typed) again — one `id` per resend. `back`: that resend was
 * refused before it reached the conversation, and its text went back to the tab that
 * pressed the button (verify40 신규-A). The server keeps the latest per conversation for as
 * long as the refused send stays resendable, and hands it to a tab that opens the
 * conversation (a box drawn again, a reconnect) — not only to the boxes on screen then.
 */
export interface CodexWriterLockResend {
  sessionId: string;
  id: string;
  content: string;
  back?: true;
}

/** `codex:writer-lock:retry` answer. On `ok` the kept send goes out again. */
export type CodexWriterLockRetryResult =
  | { ok: true }
  | {
    ok: false;
    /** expired = no kept send (sent already, replaced, or the server restarted);
     *  changed = another process holds the lock now (nothing was ended);
     *  not-allowed = the holder is this server or unknown; kill-failed = ending it failed;
     *  still-held = it was ended but the lock stayed; reacquired = the lock came back;
     *  busy = a retry for this conversation is already running. */
    reason: 'expired' | 'changed' | 'not-allowed' | 'kill-failed' | 'still-held' | 'reacquired' | 'busy';
    holder?: CodexWriterLockHolder | null;
  };

/**
 * Events emitted from server to client
 */
export interface ServerToClientEvents {
  'message:chunk': (data: StreamChunk) => void;
  'message:complete': (data: Message) => void;
  'tool:call': (data: ToolCall) => void;
  'tool:input-update': (data: { toolCallId: string; input: Record<string, unknown> }) => void;
  'tool:result': (data: { toolCallId: string; result: ToolResult; provisional?: boolean }) => void;
  'permission:request': (data: PermissionRequest) => void;
  // restoreContent/restoreSource (Story 59.2, INTERJECTION_UNRECORDED): the
  // refused text goes back to the sender's input box; 'send' also retracts the
  // sender's pending turn state, 'chain' leaves a running turn alone.
  // turnUnaffected (RU-03.1 v2 #1): the error refuses a request other than the
  // turn (chain item, rewind, branch switch) or is a non-fatal turn warning —
  // the client shows it and leaves the turn's state alone.
  // codexWriterLock (RU-08 v2 #19): the turn was refused by a Codex thread writer lock.
  'error': (data: { code: string; message: string; restoreContent?: string; restoreSource?: 'send' | 'chain'; turnUnaffected?: boolean; codexWriterLock?: CodexWriterLockInfo }) => void;
  // Epic 41 (Story 41.4): `provider` rides the birth/resume events so a LIVE
  // viewer learns the session's engine identity without a list fetch (absent ⇒
  // 'claude'). It is the client's refresh-safe provider source alongside the
  // session:join replay payloads below.
  // provisionalSessionId (RU-03.1 v2 #21): the provisional key the birth moved the
  // stream off (a Codex thread id replacing the preallocated UUID); absent when the
  // id did not change. A page sitting on that key rekeys to the real id.
  'session:created': (data: { sessionId: string; provisionalSessionId?: string; model?: string; provider?: EngineProvider; codexSettings?: CodexSessionSettings }) => void;
  'session:resumed': (data: { sessionId: string; provisionalSessionId?: string; model?: string; provider?: EngineProvider; codexSettings?: CodexSessionSettings }) => void;
  'session:forked': (data: { sessionId: string; originalSessionId: string; model?: string; provider?: EngineProvider; codexSettings?: CodexSessionSettings }) => void;
  'context:usage': (data: ChatUsage) => void;
  'assistant:usage': (data: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number }) => void;
  'context:estimate': (data: { estimatedTokens: number; contextWindow: number }) => void;
  // sessionId (RU-03.1 v2 #18): the conversation the chunk belongs to — a screen
  // that just left it drops the chunk.
  'thinking:chunk': (data: { content: string; provisional?: boolean; messageId?: string; sessionId?: string }) => void;
  'system:compact': (data: CompactMetadata) => void;
  'tool:progress': (data: { toolUseId: string; elapsedTimeSeconds: number; toolName: string }) => void;
  // Story 32.7: CLI-engine generation progress — transient "↓ N tokens · Ns" signal
  // parsed from the claude TUI spinner (live-only; skipped on buffer replay). Story 37.11:
  // `thinking?` flags the THINKING phase (spinner reads "· [still ]thinking …") so the client
  // labels the indicator "Thinking…" — additive optional, absent = generic generation (shape unchanged).
  'generation:progress': (data: { tokens: number; elapsedSeconds: number; thinking?: boolean }) => void;
  // Story 36.2: CLI-engine pre-generation phase (boot/inject window). Transient,
  // live-only (skipped on buffer replay); a null phase hands off to generation:progress.
  'cli:phase': (data: { phase: 'launching' | 'submitting' | 'waiting' | null }) => void;
  // CLI-engine full-screen mirror frame (Story 37.8). The server-side @xterm/headless
  // emulator's CURRENT screen, serialized to a string WITH ANSI/color via the serialize
  // addon, pushed on a ~100ms trailing throttle. Each frame is SELF-CONTAINED (a complete
  // screen, not an in-place delta), so the read-only mirror restores fully on collapse/
  // expand, late-join, and refresh by simply reset()+write(frame). Transient, live-only
  // (skipped on buffer replay). Gated on CLI mode + the cliPtyMirror preference (default
  // ON, opt-out). Also pushed once to a joining socket on session:join (cache hit) and in
  // response to cli:request-screen-frame. Replaces the old cli:pty-raw delta + cli:screen-
  // snapshot grid pair (unified — one self-contained frame covers live + restore).
  'cli:screen-frame': (data: { sessionId: string; frame: string }) => void;
  // Soft CLI screen-stall signal (cliScreenStallMs watchdog). `stalled:true` when the reconstructed
  // screen showed no content change for the configured window during an active CLI turn (and no modal
  // awaited input); `stalled:false` when it moves again or the turn ends. Advisory only — the client
  // surfaces a "looks stuck — Stop?" affordance; the server never auto-aborts. Transient, live-only.
  'cli:screen-stall': (data: { sessionId: string; stalled: boolean }) => void;
  // Background-wait state. Emitted when the main assistant response ended but background
  // tasks are still pending. waiting:true enters the wait, waiting:false when all tasks
  // complete. pendingCount tracks how many background tasks remain. waitingElapsedMs
  // (waiting:true only; absent from older servers) is how long this wait has run, measured
  // by the server — an elapsed amount, not a timestamp, so a client clock that differs from
  // the server's still shows the right time.
  'background:waiting': (data: { sessionId: string; waiting: boolean; pendingCount: number; waitingElapsedMs?: number }) => void;
  'system:task-notification': (data: TaskNotificationData) => void;
  'tool:summary': (data: { summary: string; precedingToolUseIds: string[] }) => void;
  'system:notice': (data: EngineNotice) => void;
  // sessionId: the conversation the card belongs to (absent while the server
  // does not know it yet), so a screen that just moved to another conversation
  // can drop a late card from the one it left.
  'result:error': (data: ResultErrorCard & { sessionId?: string }) => void;
  // historyLoadFailed: the join could not parse the session transcript (I/O / parse
  // error — NOT a missing file), so the delivered state is unknown rather than empty.
  // The client must show a retryable load-error state, never the new-session view.
  // lastResultError (inactive only): the session's latest turn ended on this error card —
  // the transcript does not hold these cards, so a viewer who left (or was never there)
  // gets it here. Absent once the next turn starts.
  // claudeModel / claudeEffort (active only, Claude streams): the conversation's explicit
  // model / effort pick — same re-seed as stream:history's pair, for the running and
  // just-ended join branches, which send no stream:history selection.
  // runnerOwner (session:join answers only): the conversation's runner owner when the join
  // answered, null = unowned — the screen reads ownership from here rather than from its
  // session-list window (RU-03.2.1 v2 verify23 #29). Absent = not reported (other senders).
  // runnerTurn (active only): the open turn is the script runner's — the same mark the turn
  // carries from its first moment (RU-15.2 v2 verify24 신규-A). Absent = not reported.
  // historyPending (session:join answers only, Story 66.4): no stream:history came ahead of
  // this status — the read that brings it (or its failure: stream:history with
  // historyLoadFailed) is under way, and session:history-progress reports it. A join answer
  // with neither a history ahead of it nor this flag breaks the server's rule.
  'stream:status': (data: { active: boolean; sessionId: string; permissionMode?: PermissionMode; historyLoadFailed?: boolean; historyPending?: boolean; codexSettings?: CodexSessionSettings; provider?: EngineProvider; lastResultError?: ResultErrorCard; claudeModel?: string; claudeEffort?: ThinkingEffort; runnerOwner?: { instanceId: string; displayName?: string } | null; runnerTurn?: boolean }) => void;
  /**
   * Story 66.4: a history read this socket waits for moved on — `bytesRead` (Claude: transcript
   * plus on-disk copy bytes; Codex: rollout bytes) grew since the last notice. Sent at most every
   * 2 seconds and only while the read advances; it stops when the read stalls or ends. The chat
   * screen restarts its history watchdog on each one.
   */
  'session:history-progress': (data: { sessionId: string; bytesRead: number }) => void;
  'stream:detached': (data: { sessionId: string; reason: string }) => void;
  'permission:already-resolved': (data: { requestId: string }) => void;
  /** cancelled: closed without a person's answer (a stop, or the turn ending while it waited) — SR-A v2 #14. */
  'permission:resolved': (data: { requestId: string; approved: boolean; interactionType: 'permission' | 'question'; response?: string | string[] | Record<string, string | string[]>; cancelled?: boolean }) => void;
  'session:stream-change': (data: { sessionId: string; active: boolean; projectSlug?: string | null }) => void;
  'session:waiting-change': (data: { sessionId: string; waiting: boolean; projectSlug: string }) => void;
  /** BS-46: a failed turn's message went (or could not go) to the other engine — to the failed session's room. */
  'session:engine-fallback': (data: EngineFallbackEvent) => void;
  /**
   * RU-01.2.1 v2 verify39 #52: the writer-lock card's quit-and-resend sent the refused
   * message (`content`, as it was typed) again — to the conversation's room, so every
   * input box holding the copy the refusal returned takes it back, on any tab or device.
   * verify40: also to a tab that opens the conversation while the resend is kept, and once
   * more with `back` when the resend is refused again (to the boxes that took it back).
   */
  'codex:writer-lock:resent': (data: CodexWriterLockResend) => void;
  'session:question-change': (data: { sessionId: string; hasPendingQuestion: boolean; projectSlug: string }) => void;
  /** RU-09.1.2 v2 #46: the session's running turn started / stopped waiting for a person's answer (any card) — to the project room. */
  'session:awaiting-change': (data: { sessionId: string; awaitingAnswer: boolean; projectSlug: string }) => void;
  // Unread mark (blue dot): set when a turn ends while no screen is viewing the
  // conversation (presence:report — shown, foreground, active), cleared when a
  // screen starts viewing it. Scoped to the project room.
  'session:unread-change': (data: { sessionId: string; unread: boolean; projectSlug: string }) => void;
  // SR-D v2 #14: a session of the project was pinned/unpinned, renamed or deleted — the
  // list on every screen of the project re-reads (the order, the names and the rows
  // change; nothing in the payload to patch in place). Scoped to the project room.
  'session:list-change': (data: { projectSlug: string }) => void;
  // Story 53.2: runner-ownership change for a session (single source = the
  // shared ownership ledger). owner:null = released. Scoped to the project
  // room; reconnect recovery is the REST session-list refetch (runnerOwner).
  'session:ownership-change': (data: { sessionId: string; projectSlug: string; owner: { instanceId: string; displayName?: string } | null }) => void;
  // Story 54.3: the project's script-runner instance list changed (a state
  // transition, a creation, a deletion or a restore-failure lock release) —
  // the hub refetches the list; the payload names the project only.
  'runner:instances-change': (data: { projectSlug: string }) => void;
  // One instance made progress without changing state (an execution-tree
  // node, a log line, a new execution position) — throttled per instance on
  // the server; the open detail / the list's latest-log line refetch on it.
  'runner:instance-progress': (data: { projectSlug: string; instanceId: string }) => void;
  // Forced viewer disconnect ("disconnect other devices"): sent directly to each
  // kicked socket, which must navigate away from the session view — the server
  // has already detached it from the room and will not resend history.
  'session:kicked': (data: { sessionId: string }) => void;
  // RU-09.1.2 v2 verify21 신규-A (#47): the conversation was deleted — sent to each socket
  // on it (then detached as for session:kicked), and in answer to a join of a conversation
  // deleted during this server's life. The screen leaves for the session list.
  'session:deleted': (data: { sessionId: string }) => void;
  // runnerTurn: the turn this message opens is the script runner's, not a person's — fixed
  // when the turn opened, so a screen knows whose turn it is the moment it starts (RU-15.2 v2
  // verify24 신규-A). Absent = an older server that did not say.
  // modelPicked (Claude turns only, RU-01.2.1 v2 verify53): the turn runs on a model picked for
  // the conversation (its own explicit pick, else the recorded one), not on the default chain —
  // a screen set back to "Default" does not take its reported model as Default's name.
  'user:message': (data: { content: string; sessionId: string; timestamp?: string; images?: ImageRef[]; runnerTurn?: boolean; modelPicked?: boolean }) => void;
  // Mid-turn steered user message — rendered INSIDE the streaming area at the
  // injection point (unlike user:message, which opens a turn above it).
  'user:steered': (data: { content: string; sessionId: string; timestamp?: string; steerId?: string }) => void;
  // Story BS-32: steers the turn dropped unexecuted (a stop closed the engine
  // before it took them off its queue). Stream-buffered, sent before the
  // turn-end messages; the sending tab restores the text into its input.
  'steer:dropped': (data: { sessionId: string; steers: Array<{ id: string; content: string }> }) => void;
  // RU-08 v2 #9: Codex question answers the turn ended without delivering (it
  // was interrupted or failed before they could be sent on). Stream-buffered,
  // sent before the turn-end messages; `id` is the question card's request id —
  // the tab that answered restores the text into its input, every viewer gets
  // the turn-end card.
  'answer:undelivered': (data: { sessionId: string; answers: Array<{ id: string; content: string }> }) => void;
  // A chat:steer that could not reach a running turn — the client re-routes the
  // same text through the chain (next-turn) path. 'interjection-unrecorded'
  // (Story 59.2): the steer into a script run's conversation could not record
  // the interjection — nothing was handed on and the text goes back to the
  // sender's input box instead of being re-routed.
  'steer:unavailable': (data: { sessionId: string; reason: string; steerId?: string }) => void;
  // Story 49.2: backup runner progress. This goes to EVERY socket rather
  // than a project room — a backup is a machine-wide operation with no project to scope it to.
  // Every socket has already passed cookie-session auth at connect time, so "all sockets" is
  // exactly "all authenticated browsers" (same reasoning as `rateLimit:update` below).
  'backup:progress': (data: BackupRunState) => void;
  // Story BS-39: a secret-input card for one chat session appeared or went away. Sent to
  // that session's room — every viewer of the conversation sees the same card.
  'backup:setup-input': (data: BackupSetupInputState) => void;
  // Story 64.2: one conversation's human confirmation cards changed (opened, settling,
  // ended, redrawn). Sent to that session's room; a reconnect re-reads them over REST.
  'confirmation:cards': (data: HumanConfirmationState) => void;
  // Disk-space monitor (2026-10-11): the volumes below the warning threshold
  // changed. Every socket, like backup:progress — a disk is machine-wide.
  // The payload is the whole status; a reconnect refetches it over REST.
  'disk:space-change': (data: DiskSpaceStatus) => void;
  // Story BS-53: the safe-restart plan changed (started, progressed, ended) — every tab.
  'server:safe-restart': (data: SafeRestartStatus) => void;
  'rateLimit:update': (data: SubscriptionRateLimit) => void;
  // Usage-API Retry-After stand-down window (epoch ms). Pushed the moment the server learns of
  // one — the update event above only carries successes, so without this a client parked on the
  // settings page could not tell "throttled until T" apart from plain "no data yet".
  'rateLimit:throttled': (data: { throttledUntil: number }) => void;
  // sessionId: the conversation whose mode changed (absent while a turn's id is
  // not known yet) — a screen showing another conversation ignores it.
  'permission:mode-change': (data: { mode: PermissionMode; sessionId?: string }) => void;
  'apiHealth:update': (data: ApiHealthStatus) => void;
  // Story 17.1: Terminal PTY events
  'terminal:created': (data: TerminalCreatedResponse) => void;
  'terminal:data': (data: TerminalOutputEvent) => void;
  'terminal:exit': (data: TerminalExitEvent) => void;
  'terminal:error': (data: TerminalErrorEvent) => void;
  'terminal:list': (data: TerminalListResponse) => void;
  // Story 17.5: Terminal security — access info sent on connection
  'terminal:access': (data: TerminalAccessInfo) => void;
  // Story 20.1: Dashboard status change event
  'dashboard:status-change': (data: DashboardStatusChangeEvent) => void;
  // Story 60.4: the full pending-decision list (on subscribe, then debounced on every change)
  'decisions:list': (data: DecisionListEvent) => void;
  // Story 60.5: the representative row summary (`dashboard` room, debounced on every change)
  'representative:summary': (data: RepresentativeSummary) => void;
  // Story 24.1: Prompt chain update
  // halt: the chain stopped on a failure (RU-01.2.1 v2 #53) — absent = it runs.
  'chain:update': (data: { sessionId: string; items: PromptChainItem[]; halt?: PromptChainHalt }) => void;
  // Story 27.1: Session history — deliver buffer messages on session:join
  // Epic 41 (Story 41.4): `provider` = the session's engine identity from the
  // server record (absent ⇒ 'claude'). The single refresh-safe source on a
  // deep-link join — the session-list cache is not guaranteed populated.
  // `codexModel` = the session record's last explicitly-selected Codex model
  // (codex only) — re-seeds the model selector on re-entry so the first send
  // doesn't fall back to a config default the account may reject.
  // `codexEffort` (BS-13) = the last explicitly-selected reasoning level,
  // same explicit-only rule and re-seed path as `codexModel`.
  // `codexServiceTier` (BS-31) = the tier the LAST turn was sent with (last-turn
  // rule, not explicit-only — a tier-less turn clears it), same re-seed path.
  // `claudeModel`/`claudeEffort` = the claude mirror of that pair — the session
  // record's last explicitly-selected Claude model / thinking effort, re-seeding
  // the selector on re-entry so an explicit pick survives refresh/session switch
  // instead of silently reverting to the default chain.
  // Story 57.2: `edition` = the canonical edition number when `messages` is the
  // session buffer's canonical. Story 57.3: the branch-switch reply (not the buffer)
  // carries its own fresh edition, and a socket that declared HISTORY_WINDOW_AUTH_KEY
  // gets only the window (`windowStart` + `prefix`).
  'stream:history': (data: StreamHistoryPayload) => void;
  // Story 57.3: reply to stream:load-prefix (this socket only).
  'stream:history-prefix': (data: StreamHistoryPrefixPayload) => void;
  // Story 27.1: Confirmed messages after streaming completion (JSONL re-parsed)
  // Story 57.2: full form to every socket, or — to a socket that declared
  // MESSAGES_DIFF_AUTH_KEY and holds the previous edition — the diff form.
  'stream:complete-messages': (data: StreamCompleteMessagesPayload) => void;
  // Buffer replay: send entire buffer as a single batch for fast session join.
  // Epic 41 (Story 41.4): `provider` added ALONGSIDE `engineMode` — on a codex
  // stream `engineMode` still carries the Claude transmission preference and
  // MUST NOT be used for codex detection (two-axis vocabulary, 41.3 QA finding).
  // Provider 'codex' wins over any engineMode-driven CLI rendering.
  /**
   * turnOpen: the stream is still running — a `message:complete` among the events is not the
   * turn's confirmed end (a background hold expired mid-turn and the turn went on waiting), so
   * its answer is not in the history yet (SR-A v2 #6).
   */
  'stream:buffer-replay': (data: { sessionId: string; events: Array<{ event: string; data: unknown }>; turnOpen?: boolean; engineMode?: 'sdk' | 'cli'; provider?: EngineProvider; codexSettings?: CodexSessionSettings }) => void;
  // ISSUE-54: Snippet autocomplete — return available snippets. `workingDirectory`
  // echoes the request's, so a late reply for the previous project is not taken
  // as the current one's (RU-03.3 v2 #11).
  'snippets:list': (data: { snippets: SnippetItem[]; workingDirectory: string }) => void;
  // Story 25.8: Standalone file rewind result
  'session:rewind-result': (data: {
    success: boolean;
    dryRun: boolean;
    error?: string;
    filesChanged?: string[];
    insertions?: number;
    deletions?: number;
    /** Real rewind only: tracked files left as they were for link safety (RU-01.2.1 v2 #37). */
    skippedLinks?: number;
    /**
     * Real rewind with `skippedLinks` only: the paths still differing from the message right
     * after it — the files NOT put back. `skippedLinks` also counts unchanged tracked files with
     * a link at their path, so it alone cannot say whether any file was restored (RU-03.1 v2
     * verify9 신규-A). Absent when that check failed (an older server never sends it).
     */
    stillChanged?: string[];
  }) => void;
  // Story 25.9: Summarize result
  'session:summary-result': (data: {
    requestId?: string;
    messageUuid: string;
    summary?: string;
    error?: string;
  }) => void;
  // File watcher: external modification/deletion of a file an editor has open
  // (sent only to the sockets that asked for it with 'file:watch')
  'file:external-change': (data: {
    projectSlug: string;
    /** The path exactly as the 'file:watch' request spelled it (project-relative) */
    path: string;
    /** 'modified' — file content/metadata changed on disk; 'deleted' — file removed */
    type: 'modified' | 'deleted';
    /** New mtime (ISO 8601); absent for 'deleted' */
    mtime?: string;
  }) => void;
  // Story 28.0.5: Harness workbench external-change (Epic 28)
  // Emits for user-scope (~/.claude) or project-scope (.claude) subtree mutations.
  // Intentionally a separate channel from 'file:external-change' so the editor
  // and file-explorer panels do not over-react to harness edits.
  'harness:external-change': (data: HarnessExternalChangeEvent) => void;
  // Settings multi-device sync: broadcast persisted settings changes to OTHER
  // connected browsers so their open settings screens reflect the change live.
  // The originating browser is excluded server-side (via a socket-id header) so
  // it never receives its own echo. `preferences:changed` carries the full
  // merged global preferences; `project:settings-changed` is keyed by
  // projectSlug and the client ignores payloads for projects it isn't viewing.
  'preferences:changed': (data: { preferences: UserPreferences }) => void;
  'project:settings-changed': (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => void;
  // Story BS-35: project relocation — broadcast to every client (a move changes the
  // project list and the address of anyone viewing the project).
  'project:relocation-progress': (data: ProjectRelocationProgressEvent) => void;
  'project:relocated': (data: ProjectRelocatedEvent) => void;
  'project:relocation-failed': (data: ProjectRelocationFailedEvent) => void;
  // RU-09.1.1 v2 #29: a project was created or deleted (REST, MCP, the residence's first
  // creation) — broadcast to every client, the origin included: the project list, the
  // dashboard totals and the `@` project picks re-read the set, and a screen under a
  // deleted project's address leaves it.
  'project:list-change': (data: ProjectListChangeEvent) => void;
  // Story BS-7: Claude Code in-app login flow state (server → client).
  // method-prompt: the login-method menu is on screen → client presents the 3 options.
  // url: the OAuth authorize URL was captured → client renders it as a tappable link.
  // code-prompt: the "Paste code here" prompt is ready → client shows the code input.
  // complete: credentials were written → fresh account info (or null if the post-auth fetch failed).
  // error: login failed / timed out → short reason for a client toast + retry affordance.
  'auth:method-prompt': () => void;
  'auth:url': (data: { url: string }) => void;
  'auth:code-prompt': () => void;
  'auth:complete': (data: { account: AccountInfo | null }) => void;
  // `reason` says which failure it was, so the client can show its own translated guidance;
  // `message` stays the server's English diagnostic (detail). Absent reason = older server or a
  // failure with no specific guidance.
  'auth:error': (data: { message: string; reason?: ClaudeLoginErrorReason }) => void;
  // Story BS-8: multi-account cross-tab sync. switched/removed carry email + tier only
  // (never tokens, AC15) so every connected client refreshes its account list/active marker.
  // A completed in-app login is announced as a switch too: it made a credential active.
  'account:switched': (data: AccountSwitchedEvent) => void;
  'account:removed': (data: AccountRemovedEvent) => void;
  // Logout broadcast — payload-free. Every tab clears its active-account display + list.
  'account:logged-out': () => void;
  // RU-06.1 v2 verify17 new-B: the account info cache, which held no account, was filled because
  // the engine wrote its login identity later (no switch, login or user refresh). Payload-free —
  // every tab re-reads the account info only.
  'account:info-updated': () => void;
  // Story BS-18: the ledger's active slot disagrees with the credential actually on disk and
  // the correction could not be persisted. `null` is the RESOLVED signal — "no event" cannot
  // be one, so a tab that already shows the banner would keep it forever without this.
  'account:drift': (data: AccountDriftEvent | null) => void;
  // RU-06.1 v2 #20: a login whose owner lookup failed is not stored under a guessed key — the
  // server asks again in the background. This tells every tab how that ended: saved (an
  // account:switched follows for the list) or given up (the login stays; the account list
  // lacks it until a retry succeeds). verify5 new-2: a give-up names why — `unverified`
  // (still the live login, a retry may save it) or `gone` (no longer the live login, so
  // only a new login can save it; no retry). Absent = `unverified` (older servers).
  'account:capture-settled': (data: { saved: boolean; reason?: 'unverified' | 'gone' }) => void;
  // Story 41.6: Codex device-auth login flow state (server → client).
  // url: verification URL + one-time user code captured → client renders both.
  // complete: login detected (exit-0 or credential change) → fresh full status payload.
  // error: login/logout failed → short reason for a client toast + retry affordance.
  'codex-auth:url': (data: { url: string; userCode: string }) => void;
  'codex-auth:complete': (data: { status: CodexStatusResponse }) => void;
  // `reason` as on auth:error (absent for logout failures and older servers).
  'codex-auth:error': (data: { message: string; reason?: CodexLoginErrorReason }) => void;
  // Availability push (payload-free): fired on server-observed login/logout completions;
  // every useCodexStatus consumer refetches without a page refresh.
  'codex:status-changed': () => void;
  // Story 44.5: Codex usage push — the `rateLimit:update` mirror for the codex
  // engine. Pass-through broadcast of a turn's `account/rateLimits/updated`
  // notification (server stores nothing; no connect-time replay — Codex has no
  // background refresher, unlike Claude's 2-minute poller, so a replayed
  // snapshot could be unboundedly stale). REST GET /api/codex-usage is the
  // on-demand live-read companion.
  'codexRateLimit:update': (data: CodexRateLimitSnapshot) => void;
  // Story 44.4: Claude availability push (payload-free) — the codex mirror.
  // Fired on the four availability transitions (in-app login complete, logout,
  // account switch, API-key save); every useCliStatus consumer refetches.
  // Separate from the account:* identity channel by design (SM Decision 3).
  'claude:status-changed': () => void;
}

// ===== Inter-server Events =====

/**
 * Events for server-to-server communication (if needed)
 */
export interface InterServerEvents {
  ping: () => void;
}

// ===== Socket Data =====

/**
 * Data associated with each socket connection
 */
export interface SocketData {
  userId?: string;
  sessionId?: string;
  language?: string;
  /** Story 57.2: the client declared turn-end diff support in the handshake. */
  messagesDiff?: boolean;
  /** Story 57.3: the client declared history-window support in the handshake. */
  historyWindow?: boolean;
}

/** Story 57.2: handshake `auth` key a client sets to 1 to receive turn-end diffs. */
export const MESSAGES_DIFF_AUTH_KEY = 'messagesDiff';

/** Story 57.3: handshake `auth` key a client sets to 1 to receive windowed history. */
export const HISTORY_WINDOW_AUTH_KEY = 'historyWindow';

export interface StreamHistoryPayload {
  sessionId: string;
  /**
   * Story 66.4: an empty array is the server's word that the conversation has no history (a read
   * found none, or the conversation is new) — the chat screen draws the new-session view only on
   * it (or on an id it made itself), never on a status signal alone.
   */
  messages: HistoryMessage[];
  /**
   * Story 66.4: the read a join waited for (stream:status historyPending) failed — the history is
   * unknown, not empty (`messages` is then empty and means nothing). The screen shows its
   * retryable load error; the next join reads again. Only on a running turn's join: the idle
   * join's failure rides its stream:status, as before.
   */
  historyLoadFailed?: boolean;
  /** Story 57.2: canonical edition (buffer canonical; Story 57.3: also the branch-switch reply). */
  edition?: number;
  /** Story 57.3: index of messages[0] in the canonical — absent = 0 = the whole canonical. */
  windowStart?: number;
  /** Story 57.3: summary of the canonical before windowStart (only when windowStart > 0). */
  prefix?: HistoryPrefixSummary;
  provider?: EngineProvider;
  codexModel?: string;
  codexEffort?: string;
  codexServiceTier?: string;
  codexSettings?: CodexSessionSettings;
  claudeModel?: string;
  claudeEffort?: ThinkingEffort;
}

/** Story 57.3: ask for the canonical page before `before` of edition `edition`. */
export interface StreamLoadPrefixRequest {
  sessionId: string;
  edition: number;
  /** The client's window start — the page ends here (exclusive). */
  before: number;
  /** Stretch the page back to this tool's card (task-notification jump). */
  toolUseId?: string;
}

/** Story 57.3: the earlier page, or `stale` when the request no longer matches the server's record. */
export type StreamHistoryPrefixPayload =
  | { sessionId: string; stale?: undefined; edition: number; start: number; messages: HistoryMessage[]; prefix?: HistoryPrefixSummary; targetFound?: boolean }
  | { sessionId: string; stale: true };

/** Story 57.2: the turn-end payload — full canonical or a diff against the previous edition. */
export type StreamCompleteMessagesPayload =
  | { sessionId: string; messages: HistoryMessage[]; edition?: number; diff?: undefined; usage?: ChatUsage; aborted?: boolean }
  | { sessionId: string; diff: MessagesDiff; messages?: undefined; edition?: undefined; usage?: ChatUsage; aborted?: boolean };
