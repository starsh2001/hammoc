/**
 * StreamHandler Service
 * Processes SDK streaming responses and dispatches events via callbacks
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChatResponse, EngineNotice, TaskNotificationData } from '@hammoc/shared';
import { correctContextWindow, isPlaceholderModelId, sanitizeToolResultContent, isFailedTaskToolResult, resolveBackgroundWatchdogMinutes } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';
import { engineRan1MOff, learnEngine1MDisabled } from '../utils/engine1MContext.js';
import { isBackgroundLaunchAck } from '../utils/backgroundTaskTracker.js';
import { parseTaskNotification } from './historyParser.js';
import {
  SDKMessageType,
  ContentBlockType,
  type ParsedSDKMessage,
  type ParsedContentBlock,
  type ParsedInitMessage,
  type ParsedAssistantMessage,
  type ParsedUserMessage,
  type ParsedResultMessage,
  type ParsedSystemMessage,
  type ParsedStreamEventMessage,
  type ParsedToolProgressMessage,
  type ParsedToolUseSummaryMessage,
  type ParsedTextBlock,
  type ParsedToolUseBlock,
  type ParsedToolResultBlock,
  type ParsedThinkingBlock,
  type StreamingState,
  type StreamCallbacks,
  type TrackedToolCall,
  type ToolResult,
  createInitialStreamingState,
} from '@hammoc/shared';

const log = createLogger('streamHandler');

type MainChainUsage = NonNullable<ParsedAssistantMessage['messageUsage']>;

/**
 * Turn-completion source (Story 38.2): the engine's in-flight ledger, surfaced as
 * the Stop hook's `background_tasks[]` snapshot. Kept a server-internal SHAPE so
 * streamHandler stays free of SDK hook types (HookEventBridge implements it).
 */
export interface StopSnapshotSource {
  /**
   * Consume this turn's latest MAIN-thread Stop snapshot (marks it consumed so a
   * later turn cannot reuse it), or `undefined` if none has arrived yet.
   */
  consumeMainStopSnapshot(): { hadInFlight: boolean; backgroundTasks: readonly unknown[] } | undefined;
}

/**
 * Bounded micro-grace (Story 38.2 AC7) for the rare case where the main Stop
 * snapshot has not landed at the instant the result is consumed. The order probe
 * (2026-07-08) showed the main Stop reliably LEADS the result by ~2-5ms, so this
 * is a safety margin against the control-channel/main-stream race flipping — NOT
 * the retired 45s follow-up grace. If Stop still never arrives (engine crash /
 * lost control channel) the turn ends and the poller safety net covers survivors.
 *
 * Relation to the other two turn-boundary waits (Story 47.1 — the forensics of
 * this incident cost hours because that relation was not written down anywhere):
 * this one is a CHANNEL RACE margin measured in milliseconds, while
 * {@link TRACKER_HOLD_GRACE_MS} and the poller's `BG_FOLLOWUP_GRACE_MS` (derived
 * from it) are FOLLOW-UP waits measured in seconds. They are not interchangeable
 * and must not be "unified". Note also that this constant is the source of the
 * `+0.26s turn ended` signature seen in the field: a STALE result finds no Stop
 * snapshot (the current turn's `discardStaleMainStops` moved the cursor), waits
 * out these 250ms, and the crash fallback then ends the turn.
 */
export const STOP_SNAPSHOT_GRACE_MS = 250;

/**
 * Second turn-boundary gate: the ack/task_started-fed pending set the websocket
 * and queue paths own (BackgroundTaskTracker satisfies this shape). The Stop
 * ledger alone has a DETERMINISTIC blind spot (verified in production
 * 2026-07-12, TicaDice 4a315e6a): when the LAST in-flight task completes while a
 * generation is still running, its `<task-notification>` sits QUEUED in the
 * engine's input queue — the task is no longer "running/pending" so
 * `background_tasks[]` is already empty at that generation's Stop, yet the
 * injection (observed +5ms after the Stop) is guaranteed to trigger an
 * auto-resume follow-up. The tracker still holds that task (its resolution
 * signal is the notification itself), so gating on BOTH sources holds the turn
 * through the window.
 */
export interface PendingTaskSource {
  readonly pending: number;
  /**
   * Resolve one tracked task by its tool_use_id (idempotent no-op on a miss).
   * Optional: gate-2 counting works without it. The SDK path resolves through
   * this from the INJECTED notification form only (see emitTaskNotification) —
   * the stream-event form fires at task COMPLETION, which can be mid-generation
   * and long before the injection, and resolving there re-opened the very
   * queued-notification window gate 2 exists to cover (2026-08-27: the event
   * emptied the tracker, the result closed the turn 8ms before the injection,
   * and the follow-up became a detached ghost generation). `taskId` lets a
   * notice that names only the task (a resumed subagent's) find its entry.
   * Exception: on an engine that streams its session state (§35) the window is
   * covered by waiting for `idle`, and the event form resolves (handleSystem).
   */
  trackTaskDone?(toolUseId?: string, taskId?: string): void;
}

/**
 * Third turn-boundary hold reason (Story BS-26): steers — extra user messages
 * pushed onto the live prompt queue mid-turn — the engine has not consumed yet.
 * The evidence is not an engine report but OUR OWN push (chatService plants a
 * uuid on every steer), so unlike gate 2 it applies even when the Stop snapshot
 * never arrives (a /compact result always takes that path).
 *
 * "Consumed" is decided by positive signals only (probe §34): the engine hands
 * the planted id back as `command_lifecycle{command_uuid}`, and its terminal
 * state (`completed` / `cancelled`) arrives BEFORE the turn's result when the
 * steer was absorbed into that turn, or after the steer's OWN follow-up turn
 * otherwise — whose result also carries the id as `user_message_uuid`. A steer
 * still pending at the turn-ending result therefore guarantees a follow-up turn
 * on the shared stream, and ending the turn there leaves it ownerless (ISSUE-146).
 */
export interface SteerSource {
  /** Accepted steers the engine has not consumed yet. */
  readonly pending: number;
  /**
   * Story BS-32: the subset of `pending` the engine has not even TAKEN off its
   * queue yet (no `started`). Only these can still be kept from running — and
   * from the record (probe §34 (d1)/(d2)) — by closing the engine. The three
   * BS-32 members are optional: a source without them behaves as BS-26 did.
   */
  readonly queued?: number;
  /** Mark one steer consumed by its planted id (no-op for any other id). */
  resolve(steerUuid: string): void;
  /**
   * Story BS-32: the engine took this steer off its queue (`started` — absorbed
   * or its own turn, it is in the record from here). No-op for any other id.
   */
  markStarted?(steerUuid: string): void;
  /**
   * Story BS-32: the turn ends with steers never seen taken — record the ones that
   * will not run as dropped (RU-01.1.1 v2 #22: a source that can ask the engine to
   * withdraw them reports only what the engine withdrew).
   */
  dropQueued?(): void;
  /**
   * Close the engine's steer-acceptance window. Called in the SAME synchronous
   * step that decides the turn ends, so "accepted" and "turn over" can never
   * both hold — a later steer is rejected and the caller re-routes it. Idempotent.
   */
  seal(): void;
}

/**
 * Grace bound for a hold justified ONLY by the tracker (Stop ledger empty).
 * Unlike a ledger hold — where the engine itself promises more work — a
 * tracker-only hold waits for a queued notification to inject and its follow-up
 * generation to start streaming. Injection lands within milliseconds of the
 * Stop; the follow-up's first stream event needs an API roundtrip (TTFT, which
 * can stretch on heavy contexts/retries). Each notification sighting re-arms the
 * window; the first main-chain generation activity cancels it (normal hold until
 * the next result takes over). Expiry ends the turn — covers stopped/failed
 * notifications that never produce a follow-up, and tracker entries whose
 * notification never arrives (engine stall → poller net territory).
 *
 * SINGLE SOURCE for the same wait on the poller side (Story 47.1 AC4): the JSONL
 * poller's `BG_FOLLOWUP_GRACE_MS` is IMPORTED from this constant, not copied.
 * Both wait for one physical event — the auto-resume follow-up's first token,
 * i.e. an API roundtrip (TTFT). Changing this value moves both. Do not
 * re-introduce a second literal; that drift (30s here vs 8s there) is what let
 * the poller close a turn while its follow-up was still generating, orphaning
 * the generation that seeds the next stale-result loop.
 */
export const TRACKER_HOLD_GRACE_MS = 30_000;

/**
 * Inactivity bound for a hold justified by the engine's OWN Stop ledger (gate 1
 * reports work still running). Unlike the tracker-only hold, this path used to
 * be UNBOUNDED — the engine promises a live follow-up, so we waited on
 * `iterator.next()` with no deadline. That is correct for a healthy long task
 * (a 20-min suite, a multi-step verifier chain) whose follow-up eventually
 * streams. But a task the engine keeps reporting as "running" that NEVER
 * completes and NEVER streams anything — an orphaned infinite poll loop, a
 * deadlocked child — held the turn open forever (production 2026-07-15,
 * BangShot d49fac52: two auto-backgrounded shell pollers spun on an
 * unsatisfiable condition and pinned the turn for 27+ min until killed by hand).
 *
 * This is a ROLLING inactivity window, not a wall-clock cap: EVERY stream yield
 * (a delta, a task lifecycle event, a sidechain record, an intermediate result)
 * re-arms it, so genuine progress keeps the turn alive regardless of total
 * duration. Only true silence for the whole window trips it — then the turn ends
 * with the held result and the resident engine is evicted (identical machinery
 * to a tracker-hold expiry; the poller safety net + next-send JSONL resume
 * recover a task that merely finished late).
 *
 * Chosen at 120 min (raised from the original 30 on 2026-09-15) — total silence
 * for the whole runtime is the NORMAL shape of a single long background task,
 * not a distress signal: its output goes to files, not the stream (~78s of zero
 * stream messages observed on a healthy hold, 2026-07-02), work is backgrounded
 * PRECISELY when it is expected to outlive the foreground Bash timeout cap
 * (10 min). The original 30 was sized from 13+ min verifier chains, but real
 * silent tasks (long builds, full suites, multi-step agents) kept spending the
 * whole budget and got their turn declared finished mid-flight. A tight window
 * kills the very tasks backgrounding exists for; the only cost of a wide one is
 * how long a truly dead hold lingers before this net reclaims the engine.
 * Overridable per call for deterministic tests.
 *
 * SINGLE SOURCE for both safety nets (Story 47.3 AC3): the crash-net poller's
 * `BG_WAIT_TIMEOUT_MS` is imported FROM here, and every poller call site is
 * handed this session's RESOLVED value (see {@link resolveLedgerHoldInactivityMs})
 * as `timeoutMs`. Before that, "both nets share one bound" was a claim in this
 * comment and two independent literals in the code — and the user preference
 * moved only this one. Do not re-introduce a second literal on the poller side.
 *
 * Sibling event worth knowing about: on the BROWSER paths, when this window trips
 * the engine is evicted and `chatService.close()` hands the engine's surviving
 * process tree to the post-turn background-task view
 * (backgroundTaskService.releaseEngineTree) — NOTHING is killed unless the user
 * turned `backgroundProcessSurvival` off. The expiry reaper that used to run here
 * was removed 2026-09-16: total silence is the normal shape of a long background
 * task, so expiry releases the TURN while the work lives on, visible and stoppable
 * per task in the ISSUE-134 bar. The turn still
 * stops waiting for those tasks' notifications at that moment (Story 47.3 AC2):
 * with the engine gone, no notice can reach this turn either way.
 *
 * (The retired queue runner — Story 55.5 — tripped the same window without
 * closing an engine, so its drop was just "the silence budget is spent";
 * history in §30 of tests/integration/sdk-upstream-issues.md.)
 */
export const LEDGER_HOLD_INACTIVITY_MS = 7_200_000;

/**
 * Resolve the `backgroundWatchdogMinutes` preference into the ledger-hold
 * inactivity bound (ms). Clamped 5–240 min (the shared range the preferences
 * PATCH and the settings screen read too): below 5 the window undercuts even
 * modest healthy silences (foreground Bash itself allows 10); above 4 h the
 * bound stops being a meaningful backstop. Non-finite/unset ⇒ the 120-min default.
 */
export function resolveLedgerHoldInactivityMs(minutes: number | undefined): number {
  return resolveBackgroundWatchdogMinutes(minutes) * 60_000;
}

/**
 * While the amber wait card is up, the client shows a "no sign of life" meter
 * that must reset on REAL activity. The server is the only party that sees all
 * of it (sidechain records, notifications, follow-up generation), so while
 * waiting is active every processed stream message re-emits the waiting state,
 * throttled to this interval. Silence emits nothing — the client's anchor stays
 * put and the meter grows, mirroring the watchdog's rolling window.
 */
export const BACKGROUND_WAITING_REEMIT_MS = 10_000;

/**
 * Upper bound on results discarded as "a previous turn's" before this turn's
 * anchor arrives (Story 47.1, design decision 5: no ending may be "waits
 * forever"). Crossing it abandons attribution FOR THIS TURN and lets the result
 * through, so the worst case degrades to exactly the pre-47.1 behavior instead
 * of a hang.
 *
 * Provenance — measured, not chosen: the 47.1 probe (§29(d)) saw exactly ONE
 * result per injected boot notification, 3/3, and the abandoned-turn backlog
 * (§29(c)) also held one stale result. 8 is that observed maximum with headroom
 * for a previous turn that left several intermediate (background-hold) results
 * behind.
 */
export const MAX_STALE_RESULTS_BEFORE_ANCHOR = 8;

// Intentionally duplicated in chatService.ts for file independence
function extractContextWindow(modelUsage?: { [model: string]: { contextWindow: number } }): number {
  if (!modelUsage) return 0;
  const windows = Object.values(modelUsage).map(m => m.contextWindow);
  return windows.length > 0 ? Math.max(...windows) : 0;
}

/**
 * The model this turn actually ran on, read from the result's per-model usage table.
 * Placeholder keys are skipped: a turn that ended on an engine-authored notice (usage
 * limit, auth failure) tallies it under `<synthetic>`, and taking the first key blindly
 * reported that marker as the active model.
 *
 * Only an unambiguous table names a model: the engine tallies its internal utility
 * calls (title generation etc., typically Haiku) into the same table, and with two
 * real models present the key order says nothing about which one the user's turn ran
 * on — picking the first showed "Haiku" in the selector after such turns. Undefined
 * when no real model or more than one is named — the client then keeps the last known
 * one (or the plain "Default" label) instead of displaying a guess.
 */
function extractUsageModel(modelUsage?: { [model: string]: unknown }): string | undefined {
  if (!modelUsage) return undefined;
  const real = Object.keys(modelUsage).filter((name) => !isPlaceholderModelId(name));
  return real.length === 1 ? real[0] : undefined;
}

/**
 * StreamHandler class for processing SDK streaming messages
 */
export class StreamHandler {
  private state: StreamingState;
  private messageIdCounter: number = 0;
  /** Accumulated partial JSON for each content block index */
  private partialJsonByIndex: Map<number, string> = new Map();
  /** Tool ID for each content block index */
  private toolIdByIndex: Map<number, string> = new Map();
  /** Whether stream_event text deltas have been received (to avoid duplicate text from assistant messages) */
  private receivedStreamTextDelta: boolean = false;
  /** Whether stream_event thinking deltas have been received (to avoid duplicate thinking from assistant messages) */
  private receivedStreamThinkingDelta: boolean = false;

  /**
   * Stable per-text-block chunk id. Every delta of ONE text block must carry the
   * SAME messageId: the client re-attaches a delta to its block's segment by id
   * when another card (e.g. a background subagent's tool activity) lands between
   * two deltas — with a fresh id per delta the split is unrecoverable. The block
   * key is (main-chain API message generation, content block index): indexes
   * restart per API message, so message_start advances the generation.
   */
  private apiMessageGeneration: number = 0;
  private currentTextBlockKey: string | null = null;
  private currentTextBlockMessageId: string | null = null;
  /** Text of the newest main-chain text block — the turn's last message (ChatResponse.lastMessage). */
  private lastTextBlock = '';
  /** Same contract for thinking blocks (kept separate — thinking and text never share a block index). */
  private currentThinkingBlockKey: string | null = null;
  private currentThinkingBlockMessageId: string | null = null;

  /** Throttle tracker: last emit time per tool ID for partial input updates */
  private lastPartialEmitByTool: Map<string, number> = new Map();

  /** Running estimate of context window token consumption (updated from assistant usage + tool results) */
  private estimatedContextTokens = 0;
  /** The current main-chain API call's usage as last emitted — `message_delta` overlays its final counts. */
  private lastMainUsage: MainChainUsage | null = null;
  /** Known context window size from modelUsage (0 until first result arrives) */
  private contextWindowSize = 0;
  /** The model the main chain's latest answer came from — whose window the result reports. */
  private answeredModel: string | undefined;

  /**
   * Turn-boundary source of truth for background work (Story 38.2). When set, a
   * `result` message only ENDS THE TURN if the engine's Stop hook reports nothing
   * in flight (`hadInFlight === false`) — otherwise the stream is held open so the
   * completion notification, the engine's auto-resume follow-up generation, and the
   * further result(s) arrive LIVE (probe-verified on bundled SDK 0.3.191: the
   * generator keeps delivering and ends naturally after the follow-up's final
   * result). Replaces the retired ack-marker `BackgroundTaskTracker.pending` guess.
   */
  private stopSource?: StopSnapshotSource;
  /** AC7 micro-grace bound (overridable for deterministic tests). */
  private stopSnapshotGraceMs: number = STOP_SNAPSHOT_GRACE_MS;

  /**
   * Second turn-boundary gate (see {@link PendingTaskSource}): tracked background
   * tasks not yet resolved by a completion notification. A result only ends the
   * turn when the Stop ledger is empty AND this count is 0 — the tracker covers
   * the queued-notification window the ledger cannot see.
   */
  private pendingSource?: PendingTaskSource;
  /**
   * ISSUE-145: live probe for a PARKED human-input wait (permission approval /
   * plan approval / AskUserQuestion — the caller's canUseTool promise). Waiting
   * on a human is by-design indefinite (Story 35.1); a bounded hold's expiry
   * consults this and DEFERS (re-arms the window) instead of ending the turn —
   * which would settle the parked question as an auto-deny the user never made.
   */
  private humanWaitSource?: () => boolean;
  /** Story BS-26: the third hold reason — see {@link SteerSource}. */
  private steerSource?: SteerSource;
  /**
   * True while the active bounded hold is justified ONLY by unconsumed steers
   * (no ledger, no tracker). Such a hold ends the moment the last steer's
   * consumption signal arrives — it does not wait for another result, because
   * an absorbed steer produces none (its `completed` can trail the result).
   */
  private steerOnlyHold = false;
  /** Whether the steer window was sealed this turn (seal is logged/evaluated once). */
  private steersSealed = false;
  /**
   * The turn ended with a steer still unconsumed (error result, hold expiry,
   * stream death). The live engine would run it as an ownerless turn, so the
   * caller must evict a resident engine — same contract as trackerHoldExpired.
   */
  private _abandonedSteers = false;

  get abandonedSteers(): boolean {
    return this._abandonedSteers;
  }

  /**
   * RU-01.1.1 v2 #16: steers the engine TOOK (`started`) but never answered when a
   * hold's bound expired — the turn ended with the earlier reply, while the taken
   * steer is already in the record. Not a dropped steer (restoring its text would
   * send it twice), not a stop; the caller tells the person with a turn error card.
   */
  private _unansweredTakenSteers = 0;

  get unansweredTakenSteers(): number {
    return this._unansweredTakenSteers;
  }

  /**
   * Story BS-32: whether this turn can match the engine's lifecycle signals to
   * our planted ids — the same carrier arming the steer hold is gated on.
   */
  get steerSignalsArmed(): boolean {
    return this.promptCarrierArmed;
  }

  /**
   * Story BS-32: accepted steers the engine has not taken off its queue, as far
   * as this turn can tell. Fail-open like {@link pendingSteerCount}: an unarmed
   * turn reports 0, so a stop stays the plain interrupt it was before.
   */
  queuedSteerCount(): number {
    return this.steerSource && this.promptCarrierArmed ? this.steerSource.queued ?? 0 : 0;
  }
  /** Tracker-only hold grace bound (overridable for deterministic tests). */
  private trackerHoldGraceMs: number = TRACKER_HOLD_GRACE_MS;
  /** Ledger-hold inactivity bound (overridable for deterministic tests). */
  private ledgerHoldInactivityMs: number = LEDGER_HOLD_INACTIVITY_MS;
  /** Waiting-state re-emit throttle (overridable for deterministic tests). */
  private backgroundWaitingReemitMs: number = BACKGROUND_WAITING_REEMIT_MS;
  /**
   * True between a waiting:true emit and the matching waiting:false — the amber
   * card is up. While set, processMessage re-emits the state (throttled) on
   * every yield so the client's stale meter anchors to real activity.
   */
  private backgroundWaitingActive = false;
  private lastWaitingReemitTs = 0;
  /**
   * RU-03.1 v2 #32: when the CURRENT background wait began (epoch ms), or null.
   * Set by the first result verdict that finds work in flight and kept across a
   * follow-up that only lowers the card while tracked work is still running (a
   * message sent during the wait), so every waiting:true emit can carry how long
   * the wait has really run. Cleared when the wait ends (a verdict with nothing in
   * flight, a stop, an expiry, an API error) and when the last tracked task's own
   * notification opens the follow-up (work it starts is a new wait).
   */
  private backgroundWaitStartTs: number | null = null;
  /** pendingCount of the last waiting:true emit — reused by activity re-emits. */
  private lastEmittedPendingCount = 0;
  /**
   * Deadline (epoch ms) of an active bounded hold, or null (unbounded — the
   * initial turn, before any intermediate result). Carries EITHER hold type;
   * {@link inLedgerHold} disambiguates. Tracker-only hold: set at a
   * ledger-empty/tracker-pending result, extended by each task notification,
   * cancelled by main-chain generation activity. Ledger hold: set at a
   * ledger-in-flight result, re-armed by every stream yield (rolling
   * inactivity). Either expiry ends the turn with the held result.
   */
  private trackerHoldDeadline: number | null = null;
  /**
   * True when the active {@link trackerHoldDeadline} bounds a LEDGER hold (gate 1
   * still reports work) rather than a tracker-only hold. Selects the re-arm rule:
   * a ledger hold re-arms on ANY yield (the loop) and must NOT be cancelled by
   * generation activity (other tasks may still be silent); a tracker-only hold
   * re-arms only on notifications and IS cancelled by generation activity.
   */
  private inLedgerHold: boolean = false;
  /**
   * The engine's own turn-over signal (sdk-upstream-issues §35). Opted into per
   * query (chatService sets CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS), the engine
   * streams `system/session_state_changed`: `running` as a prompt starts, and
   * `idle` only once nothing is left to do — every queued `<task-notification>`
   * processed and no background AGENT still running (measured; a background
   * SHELL does not keep it running, which is why gate 1 still comes first).
   *
   * Armed by seeing one such event (this turn, or earlier on this engine via
   * `sessionStateProven`). While armed, a result whose Stop ledger is
   * affirmatively empty ends the turn at that `idle` — gate 2 is no longer
   * consulted for the boundary. Its resolver never fires on this engine: the
   * injected notice it waits for is not streamed at all (§35), so the tracker
   * held every background turn to the 30s grace and evicted the engine.
   */
  private sessionStateArmed = false;
  /** Set when this turn saw a session-state event; the caller promotes it to engine scope. */
  private _sessionStateSeen = false;
  /**
   * True while the active bounded hold waits for the engine's `idle` (see
   * {@link sessionStateArmed}). Same deadline mechanics as a tracker-only hold:
   * notification sightings re-arm it, main-chain generation activity cancels it
   * (the follow-up's own result re-judges), expiry ends the turn.
   */
  private idleWaitActive = false;
  /**
   * Task-notification dedupe (toolUseId, or taskId fallback): the same
   * completion can surface BOTH as a stream `system/task_notification` event and
   * as the injected `<task-notification>` user message — onTaskNotification must
   * fire once per task (the tracker resolution is idempotent, but UI emits are not).
   * The screen's once-per-task authority is the callback builder's per-stream
   * filter (streamCallbacks.ts — every source passes it, RU-01.1.1 v2 #30); this
   * set keeps the grace re-arm to a task's first sighting.
   */
  private notifiedTaskKeys: Set<string> = new Set();
  /**
   * Set when this turn ended via tracker-hold grace EXPIRY (not a clean result).
   * The expiry path abandons an in-flight `iterator.next()` — on a RESIDENT
   * engine that parked read sits on the SHARED session iterator and would steal
   * the NEXT turn's first message (async-generator next() calls are FIFO), and a
   * late follow-up could still generate invisibly. The caller (websocket
   * residency reconciliation) MUST therefore evict the resident engine when this
   * is set: close() settles the parked read, kills any not-yet-started follow-up
   * (its notification is already in the JSONL — the next resumed turn sees it),
   * and the next send resumes fresh. Non-resident engines are closed by the
   * chatService finally anyway.
   */
  private _trackerHoldExpired = false;

  /** Whether this turn ended via tracker-hold grace expiry (see field docs). */
  get trackerHoldExpired(): boolean {
    return this._trackerHoldExpired;
  }

  /**
   * RU-01.1.1 v2 #13: a stop for THIS turn (Stop button, chain cancel, inactivity
   * timeout — all reach the engine as an interrupt). An engine that has already
   * produced its result has nothing to cut: during a background hold the interrupt
   * yields no message at all (measured: 0 in 4s), so a hold racing only the next
   * message and its deadline sat until the stop's reach deadline promoted it to a
   * hard stop. The hold therefore races this too. Not cleared by reset() — the
   * handler is per turn, and the request belongs to its turn.
   */
  private stopRequested = false;
  private signalStop: () => void = () => {};
  private readonly stopSignal = new Promise<'stopped'>((resolve) => {
    this.signalStop = () => resolve('stopped');
  });

  /**
   * A stop ended a hold with an engine read in flight that could not be handed to
   * the engine's next turn (see processStream's `handOverRead`). That read is
   * abandoned on the shared session iterator exactly as a hold expiry abandons it,
   * so the caller must evict a resident engine — same contract as trackerHoldExpired.
   */
  private _holdStopped = false;

  /** Whether a stop ended this turn's hold with an engine read abandoned (see field docs). */
  get holdStopped(): boolean {
    return this._holdStopped;
  }

  /** Ask this turn to stop (see stopRequested). Idempotent. */
  requestStop(): void {
    if (this.stopRequested) return;
    this.stopRequested = true;
    this.signalStop();
  }

  /**
   * The stream ended WITHOUT a turn-ending result (RU-14 9th pass): a LEDGER
   * hold that expired (the engine itself reported work still running, then
   * streamed nothing for the whole inactivity window), the generator ending
   * mid-hold, or the engine dying mid-turn — its process exits and the stream
   * THROWS (2026-10-09: the flag was set on normal exits only, so a crash read
   * as a finished turn). What the turn leaves behind is then the last
   * INTERMEDIATE result — an interim "working on it in the background" reply
   * whose transcript record ends like a final one. The chat UI's poller picks
   * up the rest; an unattended caller must not take it as the answer.
   *
   * A TRACKER-ONLY grace expiry is NOT this. There the engine's own Stop
   * ledger was empty — nothing running — and the only thing the grace waited
   * for was a queued notification's injection (observed +5ms, bounded at
   * 30s). When none came, the held result IS the engine's final result for
   * the turn; what remained tracked was a notice that cannot arrive (an
   * engine delivering it folded into a tool_result's attachments instead of
   * as a user message — 2026-10-04 `27b0ec59`). Calling that reply interim
   * made the script runner fail a completed call (RU-14 10th pass check).
   */
  private _endedWithoutResult = false;

  get endedWithoutResult(): boolean {
    return this._endedWithoutResult;
  }

  /**
   * Set when the turn ended on a synthetic API-error assistant message
   * (SDKAssistantMessage.error — e.g. 'rate_limit' when the subscription's
   * five-hour window is exhausted). Observed 2026-07-21: the engine records the
   * error notice, never emits a result, and its process dies — a hold would
   * wait on a dead stream (ledger holds tolerated the silence for up to 30
   * minutes of "생각중"). The caller must treat this like a hold expiry and
   * EVICT a resident engine: the errored engine is useless until the limit
   * resets and may already be exiting.
   */
  private _fatalApiError = false;

  /** Whether this turn ended on a synthetic API-error assistant message (see field docs). */
  get fatalApiError(): boolean {
    return this._fatalApiError;
  }

  /**
   * The engine refused to start this turn: its result carried a startup-failure
   * reason (SDK `startup_failure_reason` — e.g. a broken `~/.claude.json`). The
   * engine writes that zeroed result and exits, so like a fatal API error the
   * caller must evict a resident engine — kept, it reads as live and the next
   * send reuses a dead stream (RU-01.2.1 v2 #45).
   */
  private _startupRefused = false;

  /** Whether this turn's result was the engine refusing to start (see field docs). */
  get startupRefused(): boolean {
    return this._startupRefused;
  }

  /**
   * Turn attribution (Story 47.1) — the RESULT-side half of the cursor alignment
   * Story 38.2 built on the Stop side. 38.2 taught a turn not to read a PREVIOUS
   * turn's Stop as its own (`discardStaleMainStops`, called at every turn start);
   * this is the same rule applied to what comes back on the shared stream, which
   * a resident engine reuses across turns.
   *
   * The anchor is ONE VALUE COMPARISON, not a count: chatService plants a fresh
   * uuid on this turn's user message and the engine hands that exact value back
   * on the main stream as `command_lifecycle{state:'started', command_uuid}`,
   * always ahead of this turn's generation (probe §29(a), 5/5 turns, including a
   * brand-new session's first turn). Because the value differs every turn,
   * re-sending the IDENTICAL wording — precisely what a user does when the
   * symptom hits — cannot make a previous turn's leftovers look like this one's.
   *
   * `'started'` and not `'queued'`: the boot-orphan fake result lands BETWEEN the
   * two (probe §29(d), 3/3). Anchoring on `queued` would wave it straight
   * through — same value, wrong state.
   */
  private turnPromptUuid?: string;
  /** Whether this turn's anchor has been seen — nothing before it belongs to us. */
  private turnAnchored = false;
  /**
   * Fail-open arming. Discarding is allowed only once we KNOW this engine round-
   * trips our planted id: either it proved that on an earlier turn (the caller
   * passes `promptCarrierProven`) or we just saw THIS turn's own `queued`. An
   * engine that never emits the carrier therefore keeps today's behavior exactly,
   * rather than withholding a turn whose anchor can never arrive. The two arming
   * routes cover the two ways stale items appear: a resident engine's leftover
   * backlog can only exist on turn 2+ (proven by then), while the boot-orphan
   * fake result arrives after `queued` on the very first turn (probe §29(d)).
   */
  private promptCarrierArmed = false;
  /** Set when this turn saw the carrier; the caller promotes it to engine scope. */
  private _promptCarrierSeen = false;
  /** Diagnostics: how much of a previous turn arrived before this turn's anchor. */
  private discardedBeforeAnchor = 0;
  /** The capped half of that count (see {@link MAX_STALE_RESULTS_BEFORE_ANCHOR}). */
  private discardedResultsBeforeAnchor = 0;

  /**
   * Whether this turn observed the planted-id carrier. The caller ORs it into an
   * engine-scoped flag and passes it back as `promptCarrierProven` next turn.
   */
  get promptCarrierSeen(): boolean {
    return this._promptCarrierSeen;
  }

  /**
   * Whether this turn saw the engine's session-state signal. The caller ORs it
   * into an engine-scoped flag and passes it back as `sessionStateProven`.
   */
  get sessionStateSeen(): boolean {
    return this._sessionStateSeen;
  }

  /**
   * @param is1M Whether the request runs at a 1M context window (Opus auto or an
   *   explicit Sonnet `[1m]` opt-in). Drives the contextWindow meter correction —
   *   the SDK's modelUsage key is always the bare id, so it cannot tell 200K from
   *   1M on its own. Defaults to false so non-1M paths report the real window.
   */
  constructor(private readonly is1M: boolean = false) {
    this.state = createInitialStreamingState();
  }

  /**
   * Unescape a JSON string body in ONE left-to-right pass. Sequential chained
   * `.replace()` calls consume backslashes more than once — a literal `\\n` in
   * the source (backslash + n as DATA) collapsed into a real newline because the
   * `\n` pass ran before the `\\` pass. Each escape must be decoded exactly once.
   * A trailing lone backslash / truncated `\uXX` (partial stream) stays as-is.
   */
  private static unescapeJsonString(raw: string): string {
    return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (whole, esc: string) => {
      switch (esc[0]) {
        case 'n': return '\n';
        case 't': return '\t';
        case 'r': return '\r';
        case 'b': return '\b';
        case 'f': return '\f';
        case '"': return '"';
        case '\\': return '\\';
        case '/': return '/';
        case 'u': return esc.length === 5 ? String.fromCharCode(parseInt(esc.slice(1), 16)) : whole;
        default: return whole; // unknown escape — keep verbatim (preview only)
      }
    });
  }

  /**
   * Index of the first UNESCAPED double quote in `raw`, or -1. Walks backslash
   * pairs so an escaped-backslash-then-quote (source `\\"` = data `\` + CLOSING
   * quote) is detected — a single-character lookbehind cannot distinguish it.
   */
  private static findUnescapedQuote(raw: string): number {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\\') { i++; continue; }
      if (raw[i] === '"') return i;
    }
    return -1;
  }

  /**
   * Extract partial fields from incomplete JSON for streaming preview.
   * Called when JSON.parse fails during input_json_delta accumulation.
   * Extracts file_path and content fields using string matching.
   */
  static extractPartialInput(rawJson: string): Record<string, unknown> | null {
    const result: Record<string, unknown> = {};

    // Extract file_path (should be complete early in the stream)
    const pathMatch = rawJson.match(/"file_path"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (pathMatch) result.file_path = StreamHandler.unescapeJsonString(pathMatch[1]);

    // Extract partial content (may be incomplete — no closing quote)
    const contentStart = rawJson.match(/"content"\s*:\s*"/);
    if (contentStart) {
      const start = contentStart.index! + contentStart[0].length;
      let partial = rawJson.slice(start);
      // Remove trailing quote/brace if JSON happened to close
      if (partial.endsWith('"}')) partial = partial.slice(0, -2);
      else if (partial.endsWith('"')) partial = partial.slice(0, -1);
      result.content = StreamHandler.unescapeJsonString(partial);
    }

    // Extract old_string for Edit tool
    const oldStart = rawJson.match(/"old_string"\s*:\s*"/);
    if (oldStart) {
      const start = oldStart.index! + oldStart[0].length;
      const remaining = rawJson.slice(start);
      const closeIdx = StreamHandler.findUnescapedQuote(remaining);
      if (closeIdx !== -1) {
        result.old_string = StreamHandler.unescapeJsonString(remaining.slice(0, closeIdx));
      }
    }

    // Extract new_string for Edit tool
    const newStart = rawJson.match(/"new_string"\s*:\s*"/);
    if (newStart) {
      const start = newStart.index! + newStart[0].length;
      let partial = rawJson.slice(start);
      if (partial.endsWith('"}')) partial = partial.slice(0, -2);
      else if (partial.endsWith('"')) partial = partial.slice(0, -1);
      result.new_string = StreamHandler.unescapeJsonString(partial);
    }

    return Object.keys(result).length > 0 ? result : null;
  }

  /**
   * Get current streaming state
   */
  getState(): StreamingState {
    return this.state;
  }

  /**
   * Reset the handler state
   */
  reset(): void {
    this.state = createInitialStreamingState();
    this.messageIdCounter = 0;
    this.partialJsonByIndex.clear();
    this.toolIdByIndex.clear();
    this.lastPartialEmitByTool.clear();
    this.receivedStreamTextDelta = false;
    this.receivedStreamThinkingDelta = false;
    this.apiMessageGeneration = 0;
    this.currentTextBlockKey = null;
    this.currentTextBlockMessageId = null;
    this.lastTextBlock = '';
    this.currentThinkingBlockKey = null;
    this.currentThinkingBlockMessageId = null;
    this.estimatedContextTokens = 0;
    this.lastMainUsage = null;
    this.contextWindowSize = 0;
    this.trackerHoldDeadline = null;
    this.inLedgerHold = false;
    this.sessionStateArmed = false;
    this._sessionStateSeen = false;
    this.idleWaitActive = false;
    this.backgroundWaitingActive = false;
    this.lastWaitingReemitTs = 0;
    this.backgroundWaitStartTs = null;
    this.lastEmittedPendingCount = 0;
    this.notifiedTaskKeys.clear();
    this._trackerHoldExpired = false;
    this._holdStopped = false;
    this._fatalApiError = false;
    this._startupRefused = false;
    this._endedWithoutResult = false;
    this.steerOnlyHold = false;
    this.steersSealed = false;
    this._abandonedSteers = false;
    // Turn attribution (Story 47.1) — must be cleared per turn, or a resident
    // engine's second turn would start already-anchored on the first turn's id.
    this.turnPromptUuid = undefined;
    this.turnAnchored = false;
    this.promptCarrierArmed = false;
    this._promptCarrierSeen = false;
    this.discardedBeforeAnchor = 0;
    this.discardedResultsBeforeAnchor = 0;
  }

  /**
   * Generate a unique message ID for stream chunks
   */
  private generateMessageId(): string {
    return `msg-${++this.messageIdCounter}`;
  }

  /**
   * Parse an SDK message into a structured ParsedSDKMessage
   */
  parseMessage(message: SDKMessage): ParsedSDKMessage {
    const type = message.type as string;

    switch (type) {
      case 'init':
        return this.parseInitMessage(message);
      case 'assistant':
        return this.parseAssistantMessage(message);
      case 'user':
        return this.parseUserMessage(message);
      case 'result':
        return this.parseResultMessage(message);
      case 'system':
        return this.parseSystemMessage(message);
      case 'stream_event':
        return this.parseStreamEventMessage(message);
      case 'tool_progress':
        return this.parseToolProgressMessage(message);
      case 'tool_use_summary':
        return this.parseToolUseSummaryMessage(message);
      default:
        // Handle unknown message types gracefully
        return {
          type: SDKMessageType.SYSTEM,
          rawMessage: message,
        } as ParsedSystemMessage;
    }
  }

  /**
   * Parse init message
   */
  private parseInitMessage(message: SDKMessage): ParsedInitMessage {
    const msg = message as unknown as {
      type: 'init';
      session_id: string;
      model?: string;
      cwd?: string;
    };

    return {
      type: SDKMessageType.INIT,
      sessionId: msg.session_id,
      model: msg.model,
      cwd: msg.cwd,
      rawMessage: message,
    };
  }

  /**
   * Parse assistant message with content blocks
   */
  private parseAssistantMessage(message: SDKMessage): ParsedAssistantMessage {
    const msg = message as unknown as {
      type: 'assistant';
      parent_tool_use_id?: string | null;
      uuid?: string;
      /**
       * SDKAssistantMessage.error — present when this frame wraps a FAILED API
       * call (synthetic notice like "You've hit your session limit"), e.g.
       * 'rate_limit' | 'billing_error' | 'overloaded'. No result may follow it.
       */
      error?: string;
      message: {
        content: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: unknown;
        }>;
        usage?: {
          input_tokens: number;
          output_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
    };

    const contentBlocks: ParsedContentBlock[] = [];

    if (msg.message?.content && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        const parsed = this.parseContentBlock(block);
        if (parsed) {
          contentBlocks.push(parsed);
        }
      }
    }

    // Extract usage from assistant message (for context window tracking, not billing)
    // Only main chain messages (parent_tool_use_id === null) represent actual context
    const isSidechain = msg.parent_tool_use_id !== null;
    const answeredBy = (msg.message as { model?: unknown } | undefined)?.model;
    if (!isSidechain && typeof answeredBy === 'string' && !isPlaceholderModelId(answeredBy)) {
      this.answeredModel = answeredBy;
    }
    // An engine-authored message (`/recap`-style command output, usage-limit or auth
    // notice) carries the `<synthetic>` model and an all-zero usage — no API call stands
    // behind it, so it says nothing about the context and must not reach the ring.
    const isEngineAuthored = typeof answeredBy === 'string' && isPlaceholderModelId(answeredBy);
    const messageUsage = !isSidechain && !isEngineAuthored && msg.message?.usage
      ? {
          inputTokens: msg.message.usage.input_tokens,
          outputTokens: msg.message.usage.output_tokens,
          cacheCreationInputTokens: msg.message.usage.cache_creation_input_tokens ?? 0,
          cacheReadInputTokens: msg.message.usage.cache_read_input_tokens ?? 0,
        }
      : undefined;

    return {
      type: SDKMessageType.ASSISTANT,
      contentBlocks,
      messageUsage,
      apiError: msg.error,
      isSidechain,
      uuid: msg.uuid,
      rawMessage: message,
    };
  }

  /**
   * Parse user message with content blocks
   */
  private parseUserMessage(message: SDKMessage): ParsedUserMessage {
    const msg = message as unknown as {
      type: 'user';
      message: {
        content: Array<{
          type: string;
          tool_use_id?: string;
          content?: string;
          is_error?: boolean;
        }>;
      };
    };

    const contentBlocks: ParsedContentBlock[] = [];

    if (msg.message?.content && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        const parsed = this.parseContentBlock(block);
        if (parsed) {
          contentBlocks.push(parsed);
        }
      }
    }

    return {
      type: SDKMessageType.USER,
      contentBlocks,
      rawMessage: message,
    };
  }

  /**
   * Parse result message
   */
  private parseResultMessage(message: SDKMessage): ParsedResultMessage {
    const msg = message as unknown as {
      type: 'result';
      subtype: 'success' | 'error_max_turns' | 'error_during_execution' | 'error_max_budget_usd' | 'error_max_structured_output_retries';
      result: string;
      session_id: string;
      uuid: string;
      is_error: boolean;
      errors?: string[];
      num_turns?: number;
      startup_failure_reason?: string;
      usage?: {
        input_tokens: number;
        output_tokens: number;
        cache_read_input_tokens: number;
        cache_creation_input_tokens: number;
      };
      total_cost_usd?: number;
      modelUsage?: {
        [modelName: string]: {
          contextWindow: number;
          inputTokens: number;
          outputTokens: number;
          cacheReadInputTokens: number;
          cacheCreationInputTokens: number;
          costUSD: number;
          webSearchRequests: number;
        };
      };
    };

    // Sent at 1M, answered below it: the engine has 1M context off (a source Hammoc does not
    // read). The session learns it and the meter keeps the engine's window instead of the
    // 1M floor (RU-01.1.2 v2 verify12 신규-A).
    const ran1MOff = this.is1M && engineRan1MOff(msg.modelUsage, this.answeredModel);
    if (ran1MOff) learnEngine1MDisabled(msg.session_id);

    return {
      type: SDKMessageType.RESULT,
      subtype: msg.subtype,
      result: msg.result ?? '',
      sessionId: msg.session_id,
      uuid: msg.uuid,
      isError: msg.is_error,
      errors: msg.errors,
      totalCostUSD: msg.total_cost_usd,
      numTurns: msg.num_turns,
      ...(msg.startup_failure_reason ? { startupFailureReason: msg.startup_failure_reason } : {}),
      usage: msg.usage
        ? {
            inputTokens: msg.usage.input_tokens,
            outputTokens: msg.usage.output_tokens,
            cacheReadInputTokens: msg.usage.cache_read_input_tokens ?? 0,
            cacheCreationInputTokens: msg.usage.cache_creation_input_tokens ?? 0,
            totalCostUSD: msg.total_cost_usd ?? 0,
            contextWindow: correctContextWindow(extractContextWindow(msg.modelUsage), this.is1M && !ran1MOff),
            model: extractUsageModel(msg.modelUsage),
          }
        : undefined,
      rawMessage: message,
    };
  }

  /**
   * Parse system message (init or compact_boundary)
   */
  private parseSystemMessage(message: SDKMessage): ParsedSystemMessage {
    const msg = message as unknown as {
      type: 'system';
      subtype?: string;
      compact_metadata?: {
        trigger: 'manual' | 'auto';
        pre_tokens: number;
      };
    };

    const parsed: ParsedSystemMessage = {
      type: SDKMessageType.SYSTEM,
      rawMessage: message,
    };

    if (msg.subtype === 'compact_boundary' && msg.compact_metadata) {
      parsed.subtype = 'compact_boundary';
      parsed.compactMetadata = {
        trigger: msg.compact_metadata.trigger,
        preTokens: msg.compact_metadata.pre_tokens,
      };
    }

    if (msg.subtype === 'task_notification') {
      const taskMsg = message as unknown as {
        task_id: string;
        tool_use_id?: string;
        /**
         * Story 47.4 (QA 47.4-TYPE-001): not a closed set. The SDK declares
         * three values on `SDKTaskNotificationMessage.status`, but the same
         * engine writes `killed` in the injected TEXT form, and whether the
         * EVENT form carries it at runtime is unmeasured (§31(c)). This path is
         * deliberately left unfiltered (rule B — unify toward the permissive
         * side), so the annotation must not assert the closed set the story
         * opened everywhere else, least of all about the one surface nobody
         * has observed.
         */
        status?: string;
        output_file?: string;
        summary?: string;
      };
      parsed.subtype = 'task_notification';
      parsed.taskNotification = {
        taskId: taskMsg.task_id ?? '',
        status: taskMsg.status ?? 'completed',
        outputFile: taskMsg.output_file,
        summary: taskMsg.summary,
        toolUseId: taskMsg.tool_use_id,
      };
    }

    const engineNotice = StreamHandler.engineNoticeOf(message);
    if (engineNotice) {
      parsed.subtype = 'engine_notice';
      parsed.engineNotice = engineNotice;
    }

    if (msg.subtype === 'task_started') {
      const taskMsg = message as unknown as {
        task_id: string;
        tool_use_id?: string;
        description?: string;
        task_type?: string;
      };
      parsed.subtype = 'task_started';
      parsed.taskStarted = {
        taskId: taskMsg.task_id ?? '',
        toolUseId: taskMsg.tool_use_id,
        description: taskMsg.description,
        taskType: taskMsg.task_type,
      };
    }

    return parsed;
  }

  /**
   * Parse stream_event message (real-time streaming)
   */
  private parseStreamEventMessage(message: SDKMessage): ParsedStreamEventMessage {
    const msg = message as unknown as {
      type: 'stream_event';
      event: {
        type: string;
        delta?: {
          type: string;
          text?: string;
          partial_json?: string;
        };
        index?: number;
        content_block?: {
          type: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        };
      };
    };

    let textDelta: string | undefined;
    let thinkingDelta: string | undefined;
    let toolUse: { id: string; name: string } | undefined;
    let inputJsonDelta: { index: number; partialJson: string } | undefined;

    // Extract text delta from content_block_delta events
    if (msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'text_delta') {
      textDelta = msg.event.delta.text;
    }

    // Extract thinking delta from content_block_delta events
    if (msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'thinking_delta') {
      thinkingDelta = (msg.event.delta as unknown as { thinking?: string }).thinking;
    }

    // Extract tool_use from content_block_start events
    if (msg.event?.type === 'content_block_start' && msg.event.content_block?.type === 'tool_use') {
      toolUse = {
        id: msg.event.content_block.id ?? '',
        name: msg.event.content_block.name ?? '',
      };
    }

    // Extract input_json_delta for tool input streaming
    if (msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'input_json_delta') {
      inputJsonDelta = {
        index: msg.event.index ?? 0,
        partialJson: msg.event.delta.partial_json ?? '',
      };
    }

    return {
      type: SDKMessageType.STREAM_EVENT,
      eventType: msg.event?.type ?? 'unknown',
      textDelta,
      thinkingDelta,
      toolUse,
      inputJsonDelta,
      rawMessage: message,
    };
  }

  /**
   * Parse tool_progress message
   */
  private parseToolProgressMessage(message: SDKMessage): ParsedToolProgressMessage {
    const msg = message as unknown as {
      type: 'tool_progress';
      tool_use_id: string;
      tool_name: string;
      parent_tool_use_id?: string;
      elapsed_time_seconds: number;
    };

    return {
      type: SDKMessageType.TOOL_PROGRESS,
      toolUseId: msg.tool_use_id,
      toolName: msg.tool_name,
      parentToolUseId: msg.parent_tool_use_id ?? undefined,
      elapsedTimeSeconds: msg.elapsed_time_seconds,
      rawMessage: message,
    };
  }

  /**
   * Parse tool_use_summary message
   */
  private parseToolUseSummaryMessage(message: SDKMessage): ParsedToolUseSummaryMessage {
    const msg = message as unknown as {
      type: 'tool_use_summary';
      summary: string;
      preceding_tool_use_ids: string[];
    };

    return {
      type: SDKMessageType.TOOL_USE_SUMMARY,
      summary: msg.summary ?? '',
      precedingToolUseIds: msg.preceding_tool_use_ids ?? [],
      rawMessage: message,
    };
  }

  /**
   * Parse a content block from assistant or user message
   */
  private parseContentBlock(
    block: Record<string, unknown>
  ): ParsedContentBlock | null {
    const blockType = block.type as string;

    switch (blockType) {
      case 'text':
        return {
          type: ContentBlockType.TEXT,
          text: (block.text as string) ?? '',
        } as ParsedTextBlock;

      case 'tool_use':
        return {
          type: ContentBlockType.TOOL_USE,
          id: (block.id as string) ?? '',
          name: (block.name as string) ?? '',
          input: (block.input as Record<string, unknown>) ?? {},
        } as ParsedToolUseBlock;

      case 'tool_result':
        return {
          type: ContentBlockType.TOOL_RESULT,
          toolUseId: (block.tool_use_id as string) ?? '',
          content: typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c: Record<string, unknown>) => (c.text as string) || '').join('')
              : '',
          isError: (block.is_error as boolean) ?? false,
        } as ParsedToolResultBlock;

      case 'thinking':
        return {
          type: ContentBlockType.THINKING,
          thinking: (block.thinking as string) ?? '',
          signature: (block.signature as string) ?? '',
        } as ParsedThinkingBlock;

      default:
        // Unknown block type - ignore gracefully
        return null;
    }
  }

  /**
   * Process a stream of SDK messages and invoke callbacks
   */
  async processStream(
    generator: AsyncGenerator<SDKMessage, unknown, unknown>,
    callbacks: StreamCallbacks,
    opts?: {
      stopSource?: StopSnapshotSource;
      stopSnapshotGraceMs?: number;
      pendingSource?: PendingTaskSource;
      /** ISSUE-145: parked human-input wait probe — see {@link humanWaitSource}. */
      humanWaitSource?: () => boolean;
      /** Story BS-26: unconsumed steers + the acceptance seal — see {@link SteerSource}. */
      steerSource?: SteerSource;
      trackerHoldGraceMs?: number;
      ledgerHoldInactivityMs?: number;
      backgroundWaitingReemitMs?: number;
      /**
       * This turn's planted prompt id (Story 47.1). Omitted ⇒ attribution is off
       * and the turn behaves exactly as it did before this story.
       */
      turnPromptUuid?: string;
      /** Whether THIS ENGINE has already been seen to round-trip a planted id. */
      promptCarrierProven?: boolean;
      /** Whether THIS ENGINE has already been seen to emit session-state events (§35). */
      sessionStateProven?: boolean;
      /**
       * RU-01.1.1 v2 #13-②: hand the read a stopped hold leaves in flight to the
       * engine's next turn instead of abandoning it. Returns whether the engine took
       * it; absent or false ⇒ the read is abandoned and {@link holdStopped} is set.
       */
      handOverRead?: (read: Promise<IteratorResult<SDKMessage, unknown>>) => boolean;
    },
  ): Promise<ChatResponse> {
    this.reset();
    this.stopSource = opts?.stopSource;
    this.turnPromptUuid = opts?.turnPromptUuid;
    this.promptCarrierArmed = opts?.promptCarrierProven === true;
    this.sessionStateArmed = opts?.sessionStateProven === true;
    if (opts?.stopSnapshotGraceMs !== undefined) this.stopSnapshotGraceMs = opts.stopSnapshotGraceMs;
    this.pendingSource = opts?.pendingSource;
    this.humanWaitSource = opts?.humanWaitSource;
    this.steerSource = opts?.steerSource;
    if (opts?.trackerHoldGraceMs !== undefined) this.trackerHoldGraceMs = opts.trackerHoldGraceMs;
    if (opts?.ledgerHoldInactivityMs !== undefined) this.ledgerHoldInactivityMs = opts.ledgerHoldInactivityMs;
    if (opts?.backgroundWaitingReemitMs !== undefined) this.backgroundWaitingReemitMs = opts.backgroundWaitingReemitMs;

    let finalResponse: ChatResponse = {
      id: '',
      sessionId: '',
      content: '',
      done: false,
      isError: false,
    };
    // Whether a TURN-ENDING result was processed (its onComplete already fired
    // inside handleResult). When the loop exits without one (generator ended
    // mid-hold — e.g. engine death), the post-loop fallback fires onComplete.
    let finalResultSeen = false;
    // Set by a tracker-only grace expiry: the loop exits without a turn-ending
    // result, yet the held one is final (ledger empty, no steer owed).
    let trackerGraceExpiredClean = false;

    const iterator = generator[Symbol.asyncIterator]();
    // The one in-flight iterator read, kept across ISSUE-145 hold deferrals: a
    // deferred expiry must re-race the SAME promise — a second concurrent
    // next() would queue behind it and the abandoned first read would swallow
    // the stream's next message.
    let pendingStep: Promise<IteratorResult<SDKMessage, unknown>> | null = null;
    try {
      for (;;) {
        let step: IteratorResult<SDKMessage, unknown>;
        if (this.trackerHoldDeadline === null) {
          step = await (pendingStep ?? iterator.next());
          pendingStep = null;
        } else {
          // Bounded hold (tracker-only grace OR ledger inactivity). The abandoned
          // next() (on expiry or stop) is unwound by the finally's fire-and-forget
          // iterator.return().
          //
          // RU-01.1.1 v2 #13: a stop ends ANY hold at once with the held result —
          // the engine answers an interrupt during a hold with nothing, so waiting
          // for its next message would leave the stop to the reach deadline's hard
          // stop. A stop that came before the hold started a read ends it without
          // one, so nothing is left parked on the shared iterator.
          let raced: IteratorResult<SDKMessage, unknown> | 'expired' | 'stopped';
          if (this.stopRequested && pendingStep === null) {
            raced = 'stopped';
          } else {
            pendingStep ??= iterator.next();
            raced = await StreamHandler.raceDeadline(pendingStep, this.trackerHoldDeadline, this.stopSignal);
          }
          if (raced === 'stopped') {
            // Same ending as an expiry (below) — the turn closes with the held
            // result through the post-loop fallback, and a ledger hold's held
            // reply stays interim — but now, and as the stop's consequence.
            // RU-01.1.1 v2 #13-②: a read left in flight goes to the engine's next
            // turn, which reads it before starting one of its own — so the engine
            // stays resident. Only once the carrier is armed: what that read brings
            // (this hold's follow-up) is then dropped by the next turn's anchor gate,
            // armed from its first item by the same proof. Otherwise — or with a
            // steer still owed a run, which evicts the engine anyway (sealSteers) —
            // the read is abandoned and the caller evicts a resident engine.
            const handedOver = pendingStep !== null && this.promptCarrierArmed && this.pendingSteerCount() === 0
              && opts?.handOverRead?.(pendingStep) === true;
            this._holdStopped = pendingStep !== null && !handedOver;
            trackerGraceExpiredClean = !this.inLedgerHold && this.pendingSteerCount() === 0;
            log.info(`${this.holdKind()} ended by a stop — ending the turn with the held result${handedOver ? ' (the engine read in flight is handed to the next turn — resident engine stays)' : this._holdStopped ? ' (an engine read was in flight — resident engine will be evicted)' : ''}`);
            this.idleWaitActive = false;
            this.backgroundWaitingActive = false;
            this.backgroundWaitStartTs = null;
            callbacks.onBackgroundState?.({ waiting: false, pendingCount: 0 });
            break;
          }
          if (raced === 'expired') {
            // ISSUE-145: a PARKED human-input wait (permission / plan approval /
            // AskUserQuestion) is by-design indefinite (Story 35.1) — and it is
            // stream silence, so without this check the window always reaches
            // expiry and the turn-end path would settle the parked question as
            // an auto-deny the user never made. Defer: re-arm the window and
            // keep racing the SAME pending read. Once the user answers, the
            // engine streams the tool result and the race resolves normally;
            // a hold that is genuinely dead (wait resolved, still silent)
            // expires on the next un-parked check.
            if (this.humanWaitSource?.()) {
              const bound = this.inLedgerHold ? this.ledgerHoldInactivityMs : this.trackerHoldGraceMs;
              this.trackerHoldDeadline = Date.now() + bound;
              log.info(`${this.holdKind()} expiry deferred — a parked human-input wait is pending (window re-armed for ${bound}ms)`);
              continue;
            }
            // Nothing arrived within the bound. Tracker-only: the queued
            // notification never became a live follow-up (stopped/failed, or an
            // engine stall). Ledger: the engine reports work still running but has
            // streamed NOTHING for the whole inactivity window — a hung /
            // never-completing background task. Either way end the turn with the
            // held result; the post-loop fallback fires onComplete and the poller
            // net covers true survivors. `trackerHoldExpired` tells the caller to
            // EVICT a resident engine: the abandoned iterator.next() above is
            // parked on the shared session iterator and would steal the next
            // turn's first message otherwise.
            this._trackerHoldExpired = true;
            // A tracker-only expiry ends a FINISHED turn (see _endedWithoutResult):
            // the Stop ledger was empty and no steer is owed a run. A ledger
            // expiry (engine still claims running work) stays interim.
            trackerGraceExpiredClean = !this.inLedgerHold && this.pendingSteerCount() === 0;
            // RU-01.1.1 v2 #16: of the steers still owed, the ones the engine already
            // took get no answer from this turn — counted before the seal below moves
            // the untaken ones out as dropped. Only a source that tells taken from
            // queued can say a steer was taken.
            if (this.steerSource?.queued !== undefined) {
              this._unansweredTakenSteers = this.pendingSteerCount() - this.queuedSteerCount();
            }
            const bound = this.inLedgerHold ? this.ledgerHoldInactivityMs : this.trackerHoldGraceMs;
            const kind = this.inLedgerHold ? 'ledger-hold inactivity window' : `${this.holdKind()} grace`;
            log.warn(`${kind} expired (${bound}ms, ${this.pendingSource?.pending ?? 0} task(s) still tracked, ${this.pendingSteerCount()} steer(s) unconsumed) — ending the turn with the held result (resident engine will be evicted)`);
            this.idleWaitActive = false;
            this.backgroundWaitingActive = false;
            this.backgroundWaitStartTs = null;
            callbacks.onBackgroundState?.({ waiting: false, pendingCount: 0 });
            break;
          }
          step = raced;
          pendingStep = null;
          // A yield during a LEDGER hold is liveness — the engine is still driving
          // the background work. Re-arm the rolling inactivity window so only TRUE
          // silence trips it. (A tracker-only hold re-arms on notification
          // sightings and cancels on generation activity instead — see
          // emitTaskNotification / processMessage.)
          if (this.inLedgerHold) {
            this.trackerHoldDeadline = Date.now() + this.ledgerHoldInactivityMs;
          }
        }
        if (step.done) break;

        const parsed = this.parseMessage(step.value);
        // Story BS-26: steer consumption is an engine fact about OUR push — read
        // it ahead of the 47.1 gate so even a dropped leftover still resolves.
        const steerResolved = this.consumeSteerSignal(parsed);
        // Story 47.1: drop what a PREVIOUS turn left on the shared stream, before
        // it reaches any callback AND before the result branch below — a stale
        // result that got as far as resolveInFlight would consume THIS turn's
        // Stop snapshot and push the real result into the crash fallback, which
        // is the very symptom this fixes (design decision 2).
        if (this.discardIfBeforeAnchor(parsed)) {
          // A dropped item is still PROOF THE ENGINE IS ALIVE, and that is all
          // onActivity consumes (the websocket inactivity watchdog, whose job is
          // to catch a silently stalled query — not a display signal). Withholding
          // it would let a pre-anchor window look like a stall and abort a turn
          // that is demonstrably streaming. Everything that renders or resolves
          // state stays behind the gate.
          callbacks.onActivity?.(parsed.type);
          continue;
        }
        this.processMessage(parsed, callbacks);

        // Story BS-26 (AC5): a steer-only hold whose last steer was just consumed
        // ends HERE, with the held result — an absorbed steer produces no further
        // result, so waiting for one would drag every such turn to grace expiry.
        // Only while the grace is still armed: once main-chain generation has
        // started, the steer is running as its own turn and its result decides.
        if (
          steerResolved &&
          parsed.type !== SDKMessageType.RESULT &&
          this.steerOnlyHold &&
          this.trackerHoldDeadline !== null &&
          this.pendingSteerCount() === 0
        ) {
          log.info('steer-hold: the last unconsumed steer was consumed — ending the turn with the held result');
          this.trackerHoldDeadline = null;
          this.steerOnlyHold = false;
          this.sealSteers();
          finalResultSeen = true;
          this.state.isComplete = true;
          callbacks.onComplete?.(finalResponse);
          break;
        }

        // §35: the engine reports it has nothing left to do — the queued
        // notifications are processed and their follow-ups have answered — so
        // the held result is the turn's last. Only an idle that follows a
        // ledger-empty result counts; one during a ledger hold (a background
        // shell does not keep the engine running) is not a turn end.
        if (this.idleWaitActive && StreamHandler.sessionStateOf(parsed) === 'idle') {
          // RU-01.1.1 v2 #22: the idle-wait stays open to steers, and the result's
          // verdict counted them before it began. One accepted since is already on
          // the engine's input, and this idle predates it — the engine runs it as
          // its own turn next. Re-judge: hold for that turn exactly as the result
          // branch's third reason does, instead of sealing it as "not executed".
          const steersSince = this.pendingSteerCount();
          if (steersSince > 0) {
            this.idleWaitActive = false;
            this.steerOnlyHold = true;
            this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
            log.info(`idle-wait: ${steersSince} steer(s) accepted after the result — holding with ${this.trackerHoldGraceMs}ms grace for the follow-up`);
            continue;
          }
          log.debug('idle-wait: the engine reported idle — the held result ends the turn');
          this.idleWaitActive = false;
          this.trackerHoldDeadline = null;
          this.sealSteers();
          finalResultSeen = true;
          this.state.isComplete = true;
          callbacks.onComplete?.(finalResponse);
          break;
        }

        if (parsed.type === SDKMessageType.ASSISTANT) {
          const assistant = parsed as ParsedAssistantMessage;
          // A MAIN-CHAIN synthetic API-error frame (SDKAssistantMessage.error —
          // rate_limit / billing_error / overloaded / …) means this turn's API
          // call FAILED. The engine may never emit a result after it (observed
          // 2026-07-21: session-limit 429 → no result, engine process gone) —
          // so end the turn as an error NOW instead of holding. Holds are
          // pointless here: a failed API call guarantees no follow-up work.
          // Sidechain errors stay non-fatal — the main chain receives them as a
          // tool result and decides for itself.
          if (assistant.apiError && !assistant.isSidechain) {
            const noticeText = assistant.contentBlocks
              .filter((b): b is ParsedTextBlock => b.type === ContentBlockType.TEXT)
              .map((b) => b.text)
              .join('')
              .trim() || `API error: ${assistant.apiError}`;
            log.warn(`synthetic API-error assistant (${assistant.apiError}) — ending the turn as an error: ${noticeText}`);
            this._fatalApiError = true;
            this.trackerHoldDeadline = null;
            this.inLedgerHold = false;
            this.backgroundWaitingActive = false;
            this.backgroundWaitStartTs = null;
            callbacks.onBackgroundState?.({ waiting: false, pendingCount: 0 });
            // Surface the notice as a result-error card (client renders the
            // reset time the engine embeds, e.g. "resets 5pm (Asia/Seoul)").
            callbacks.onResultError?.({
              subtype: `error_api_${assistant.apiError}`,
              result: noticeText,
            });
            finalResponse = {
              id: assistant.uuid ?? '',
              sessionId: this.state.sessionId ?? '',
              content: noticeText,
              lastMessage: noticeText,
              done: true,
              isError: true,
              apiErrorCode: assistant.apiError,
            };
            finalResultSeen = true;
            this.state.isComplete = true;
            this.sealSteers();
            callbacks.onComplete?.(finalResponse);
            break;
          }
        }

        if (parsed.type === SDKMessageType.RESULT) {
          const resultMsg = parsed as ParsedResultMessage;
          // §35: when several notifications are queued at once, the engine runs
          // them as ONE follow-up turn and closes every notice prompt but the last
          // with a model-less result — no Stop behind it, no answer in it. Judging
          // one as a boundary sent it into the crash fallback below and ended the
          // turn while the follow-up was starting (AMS runner, 2026-10-05/06).
          // It is not this turn's end, so the hold in force stays as it is.
          if (StreamHandler.isFoldedNoticeResult(resultMsg)) {
            log.info('model-less task-notification result (notice folded into the next prompt\'s turn) — not a turn boundary, the current hold stands');
            continue;
          }
          // RU-01.2.1 v2 #45: a startup refusal (SDK 0.3.322 writes it for a broken
          // config file and refused org config even without
          // CLAUDE_CODE_STARTUP_FAILURE_RESULTS) has an empty body — the engine's
          // explanation is in `errors` only. Carried on the response so the callers
          // can tell "the engine never started" from an ordinary error result and
          // show the engine's own words, not a placeholder.
          const startupFailure = resultMsg.startupFailureReason
            ? {
              reason: resultMsg.startupFailureReason,
              message: (resultMsg.errors ?? []).join('\n').trim() || resultMsg.result.trim()
                || `Claude Code refused to start (${resultMsg.startupFailureReason})`,
            }
            : undefined;
          if (startupFailure) {
            this._startupRefused = true;
            log.warn(`the engine refused to start (${startupFailure.reason}): ${startupFailure.message.slice(0, 300)}`);
          }
          finalResponse = {
            id: resultMsg.uuid,
            sessionId: resultMsg.sessionId,
            content: this.state.accumulatedText,
            // The turn-end notice quotes lastMessage — a refused start has no text of its own.
            lastMessage: startupFailure ? startupFailure.message : this.lastTextBlock,
            done: true,
            isError: resultMsg.isError,
            usage: resultMsg.usage,
            ...(startupFailure ? { startupFailure } : {}),
          };
          // Dual-gate turn boundary: the engine's Stop-hook ledger (gate 1) AND
          // the queued-notification window it cannot see — a completed task
          // whose notification has not been injected yet guarantees a
          // follow-up. That window is the engine's `idle` signal when armed
          // (§35), else the tracked-task pending set (gate 2).
          const inFlight = await this.resolveInFlight(resultMsg);
          // Third hold reason (Story BS-26): unconsumed steers. Counted AFTER the
          // await above — a steer accepted while the Stop snapshot was awaited is
          // part of this verdict (AC9) — and nothing async separates this count
          // from the seal below, so no steer can slip in between. Independent of
          // gate 1: the evidence is our own push, not the control channel, so a
          // missing snapshot (crash fallback — every /compact) still holds. An
          // error result ends the turn regardless (sealSteers then flags eviction).
          const steersPending = this.pendingSteerCount();
          const steerHolds = !resultMsg.isError && !inFlight.hadInFlight && steersPending > 0;
          this.steerOnlyHold = false;
          this.idleWaitActive = false;
          // Single source for the amber "background:waiting" card + inactivity
          // timer (AC6): derived from the SAME verdict that gates the turn. A
          // steer hold is deliberately absent — to the user the turn simply goes on.
          this.backgroundWaitingActive = inFlight.hadInFlight;
          this.lastEmittedPendingCount = inFlight.pendingCount;
          this.lastWaitingReemitTs = Date.now();
          if (inFlight.hadInFlight) {
            // RU-03.1 v2 #32: the wait's start, not this verdict's. A follow-up that
            // ran while the same work kept going resumes the clock it paused.
            this.backgroundWaitStartTs ??= this.lastWaitingReemitTs;
            callbacks.onBackgroundState?.({
              waiting: true,
              pendingCount: inFlight.pendingCount,
              waitingElapsedMs: this.lastWaitingReemitTs - this.backgroundWaitStartTs,
            });
          } else {
            this.backgroundWaitStartTs = null;
            callbacks.onBackgroundState?.({ waiting: false, pendingCount: inFlight.pendingCount });
          }
          // Exit at the final result rather than waiting for generator close —
          // the SDK generator may not close promptly after it, and waiting
          // for the next generator.next() could hang indefinitely. Fire onComplete
          // HERE (moved out of handleResult) now that the turn-ending decision is
          // async: only the turn-ending result completes; intermediate holds.
          if (!inFlight.hadInFlight && !steerHolds && !inFlight.idleWait) {
            this.inLedgerHold = false;
            finalResultSeen = true;
            this.state.isComplete = true;
            this.sealSteers();
            callbacks.onComplete?.(finalResponse);
            break;
          }
          if (steerHolds) {
            // The engine still holds a message WE pushed and will run it as its
            // own turn on this stream — keep owning the turn so that follow-up
            // streams live through these callbacks. Same bounded shape as the
            // tracker-only hold: grace until main-chain generation starts, then
            // the follow-up's result re-judges all three reasons.
            this.inLedgerHold = false;
            this.steerOnlyHold = true;
            this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
            log.info(`intermediate result: ${steersPending} steer(s) not yet consumed by the engine — holding with ${this.trackerHoldGraceMs}ms grace for the follow-up`);
            continue;
          }
          if (inFlight.idleWait) {
            // §35: nothing in the Stop ledger — whether a follow-up is owed is
            // the engine's call, and it answers with `idle` (normally ~1ms
            // after this result; after the follow-up's result when queued
            // notifications remain). Bounded like a tracker-only hold.
            this.inLedgerHold = false;
            this.idleWaitActive = true;
            this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
            log.debug(`result: Stop ledger empty — holding for the engine's idle signal (${this.trackerHoldGraceMs}ms grace)`);
            continue;
          }
          if (inFlight.trackerOnly) {
            // Ledger empty but tracked tasks unresolved — the queued-notification
            // window. Hold, but grace-bounded (see TRACKER_HOLD_GRACE_MS).
            this.inLedgerHold = false;
            this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
            log.info(`intermediate result: Stop ledger empty but ${inFlight.trackerPending} tracked task(s) unresolved (queued-notification window) — holding with ${this.trackerHoldGraceMs}ms grace`);
          } else {
            // The engine's own ledger promises more work — hold for the live
            // follow-up, but bound it by a ROLLING inactivity window (re-armed on
            // every yield above). Formerly unbounded (Story 38.2); a task the
            // engine keeps reporting as running that never completes and never
            // streams held the turn forever (see LEDGER_HOLD_INACTIVITY_MS).
            this.inLedgerHold = true;
            this.trackerHoldDeadline = Date.now() + this.ledgerHoldInactivityMs;
            log.info(`intermediate result: ${inFlight.pendingCount} background task(s) in flight (Stop hook) — holding with a ${this.ledgerHoldInactivityMs}ms inactivity window (re-armed on any stream activity)`);
          }
          continue;
        }
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.state.error = err;
      callbacks.onError?.(err);
      throw err;
    } finally {
      // Fire-and-forget close. At a yield-suspended generator this unwinds it
      // immediately (same as for-await break did); mid-await (grace abandon)
      // the close queues behind the in-flight next() — awaiting it here could
      // block turn finalization on a hung engine.
      void iterator.return?.(undefined)?.catch(() => {});
      // Story BS-26 (AC8): every other exit — hold expiry, stream ended without
      // a result, a throw — seals here. Synchronous with the loop exit, so the
      // window is shut before the post-loop onComplete and before the caller's
      // background wait / teardown (which can run for minutes) begins.
      this.sealSteers();
      this.cleanup();
      // Every exit says whether a turn-ending result was seen — a THROW too:
      // an engine that dies (its process exits) ends the stream by throwing,
      // not by finishing the generator (2026-10-09, PMS runner). A tracker-only
      // grace expiry is excluded: that held result is final (see _endedWithoutResult).
      this._endedWithoutResult = !finalResultSeen && !trackerGraceExpiredClean;
    }

    // Loop exited without a turn-ending result (the generator ended mid-hold).
    // Complete the turn with the last captured result so callers finalize
    // normally; the JSONL poller safety net (websocket/queue layer) picks up
    // surviving tasks.
    if (!finalResultSeen && finalResponse.done) {
      this.state.isComplete = true;
      callbacks.onComplete?.(finalResponse);
    }

    return finalResponse;
  }

  /**
   * Whether `parsed` belongs to a PREVIOUS turn and must be dropped without
   * reaching a callback (Story 47.1 AC2/AC3).
   *
   * Only GENERATION OUTPUT is droppable. Two kinds survive regardless of which
   * turn owns them (design decision 4 — one rule, two cases: "not ours, but
   * still must not be thrown away"):
   *  - **Tracker resolution signals** (`<task-notification>` user messages and
   *    `system/task_notification`). Swallowing one leaves a phantom pending task
   *    in gate 2 — 47.1 would be manufacturing exactly the ghost 47.3 removes.
   *  - **Session facts** (`system/init` and friends: session id, model, tool
   *    list, compact boundaries, rate-limit notices). These belong to the
   *    SESSION, not to a turn, and structurally arrive before the anchor on a
   *    first turn; dropping them would erase the session id before the turn even
   *    starts and break a plain single-shot turn (AC6).
   *
   * What is dropped is a DISPLAY-layer loss, never a data loss (design decision
   * 6): the previous turn's deltas and result are already in the session JSONL
   * and the server's message buffer, so re-entering or reloading the session
   * shows them. Nothing here touches the data path.
   */
  private discardIfBeforeAnchor(parsed: ParsedSDKMessage): boolean {
    const raw = parsed.rawMessage as
      | { type?: string; state?: string; command_uuid?: string; user_message_uuid?: string }
      | undefined;

    // The carrier itself. `queued` proves this engine speaks the protocol (arming
    // the gate mid-turn, which is safe because on a fresh engine nothing stale can
    // precede it); `started` is the anchor. Both are engine facts — never dropped.
    if (this.turnPromptUuid && raw?.type === 'command_lifecycle' && raw.command_uuid === this.turnPromptUuid) {
      this._promptCarrierSeen = true;
      this.promptCarrierArmed = true;
      if (raw.state === 'started' && !this.turnAnchored) {
        this.turnAnchored = true;
        if (this.discardedBeforeAnchor > 0) {
          log.info(`turn anchor reached — dropped ${this.discardedBeforeAnchor} item(s) from a previous turn (${this.discardedResultsBeforeAnchor} result(s)); they remain in the session JSONL`);
        }
      }
      return false;
    }

    if (!this.turnPromptUuid || !this.promptCarrierArmed || this.turnAnchored) return false;

    switch (parsed.type) {
      case SDKMessageType.ASSISTANT:
      case SDKMessageType.STREAM_EVENT:
      case SDKMessageType.TOOL_PROGRESS:
      case SDKMessageType.TOOL_USE_SUMMARY:
        break;
      case SDKMessageType.USER:
        // Tool results are a previous turn's generation output, but an injected
        // notification rides the same message type — let that one through.
        if (this.carriesTaskNotification(parsed as ParsedUserMessage)) return false;
        break;
      case SDKMessageType.RESULT: {
        const result = parsed as ParsedResultMessage;
        // OURS — proven by the result itself. The planted id rides the result as
        // `user_message_uuid` too (probe §29 (a-3)(viii)), and that is the one
        // piece of attribution material that does NOT depend on the carrier.
        // Without this check a turn whose own `command_lifecycle` never arrives
        // on an engine armed by an EARLIER turn waits for an anchor that can
        // never come and discards its own result; the cap below cannot rescue it
        // because it counts results and such a turn produces exactly one.
        // Anchoring here also lets follow-up generation through if this result
        // holds for background work.
        // Deliberately NOT carrier proof (`_promptCarrierSeen` untouched): arming
        // must keep meaning "this engine emits the carrier", or an engine that
        // only fills the result field would arm every later turn into the same
        // anchor-less wait — the inverse of the hole this closes.
        if (raw?.user_message_uuid === this.turnPromptUuid) {
          this.turnAnchored = true;
          if (this.discardedBeforeAnchor > 0) {
            // Deliberately does NOT claim the dropped items were a previous
            // turn's: with no carrier this turn, some of them were this turn's
            // own deltas. They are in the session JSONL either way.
            log.info(`turn anchor reached at this turn's OWN result (carrier never arrived) — ${this.discardedBeforeAnchor} item(s) ahead of it were dropped (${this.discardedResultsBeforeAnchor} result(s)); they remain in the session JSONL`);
          }
          return false;
        }
        // An error result carries no attribution material at all (SDKResultError
        // has no user_message_uuid) and the fail-safe direction for an error is
        // "end the turn", not "hang" — pass it through, but say so out loud
        // (design decision 3).
        if (result.isError) {
          log.warn('pre-anchor ERROR result passed through to end the turn — an error result carries no attribution material');
          return false;
        }
        if (this.discardedResultsBeforeAnchor >= MAX_STALE_RESULTS_BEFORE_ANCHOR) {
          // Demote to pre-47.1 behavior for the rest of this turn: this result
          // ends it. Never a hang (design decision 5).
          this.turnAnchored = true;
          log.warn(`${this.discardedResultsBeforeAnchor} result(s) arrived without this turn's anchor (cap ${MAX_STALE_RESULTS_BEFORE_ANCHOR}) — abandoning attribution for this turn`);
          return false;
        }
        this.discardedResultsBeforeAnchor++;
        log.info(`pre-anchor result dropped — not this turn's (${this.discardedResultsBeforeAnchor}/${MAX_STALE_RESULTS_BEFORE_ANCHOR})`);
        break;
      }
      default:
        // INIT / SYSTEM — session facts, see the doc comment.
        return false;
    }

    this.discardedBeforeAnchor++;
    return true;
  }

  /**
   * Whether a user message carries an injected task notification (Story 47.1).
   *
   * Story 47.4: this predicate is why the pre-anchor exemption did not actually
   * cover every notification — it shares the parser, and the parser used to
   * reject unknown statuses, so a `killed` notification was swallowed whole in
   * the boot-injection window. That is fixed at the parser, not here.
   *
   * The id requirement stays, on the same ground as handleUser's emit guard:
   * an id-less notification is indistinguishable from pasted lookalike text, and
   * an exemption is exactly what such text would want to buy.
   */
  private carriesTaskNotification(message: ParsedUserMessage): boolean {
    // Any id-bearing notification: a resumed subagent's completion carries a
    // task id but no tool-use-id, and it resolves the tracker just the same.
    return message.contentBlocks.some(
      (block) =>
        block.type === ContentBlockType.TEXT &&
        parseTaskNotification((block as ParsedTextBlock).text) !== null,
    );
  }

  /**
   * Whether background work is still in flight at this result — the turn-boundary
   * verdict. Two gates, both must clear (Story 38.2 + the 2026-07-12 fix):
   *
   * - **Gate 1 — the engine's Stop-hook `background_tasks[]` ledger**: work the
   *   engine reports as running/pending. Consumed per turn; if the snapshot has
   *   not landed yet, wait a bounded micro-grace (AC7). Never arrives → gate open
   *   (crash → poller net).
   * - **Gate 2 — the tracked-task pending set** (task_started / launch acks minus
   *   completion notifications): covers the ledger's deterministic blind spot —
   *   a task that COMPLETED while a generation was running has already left the
   *   ledger, but its `<task-notification>` is still queued and will trigger an
   *   auto-resume follow-up the instant the engine is free (production-verified:
   *   injection +5ms after the Stop). A gate-2-only hold is grace-bounded by the
   *   caller (trackerHoldDeadline) since a stopped/failed notification may never
   *   produce a follow-up.
   *
   * With the engine's session-state signal armed (§35) the ledger-empty answer
   * is `idleWait` instead of gate 2: the engine itself says when the queued
   * notifications are done, so the tracker — whose resolver this engine never
   * feeds — is not consulted. A missing snapshot keeps the crash fallback.
   *
   * Errors always end the turn (`hadInFlight=false`): a failed engine cannot be
   * trusted to deliver task notifications, so holding would only hang (the
   * poller safety net covers any survivors). No sources at all (unit tests
   * without a bridge/tracker) → end the turn, matching pre-38.2 behavior.
   */
  private async resolveInFlight(
    message: ParsedResultMessage,
  ): Promise<{ hadInFlight: boolean; pendingCount: number; trackerOnly: boolean; trackerPending: number; idleWait: boolean }> {
    if (message.isError) {
      return { hadInFlight: false, pendingCount: 0, trackerOnly: false, trackerPending: 0, idleWait: false };
    }
    let snapshotInFlight = false;
    let snapshotCount = 0;
    let snapshotAnswered = false;
    if (this.stopSource) {
      let snap = this.stopSource.consumeMainStopSnapshot();
      if (!snap) {
        const deadline = Date.now() + this.stopSnapshotGraceMs;
        while (!snap && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          snap = this.stopSource.consumeMainStopSnapshot();
        }
        if (!snap) {
          log.warn(`no main Stop snapshot within ${this.stopSnapshotGraceMs}ms of result — ending turn (crash fallback; poller net covers survivors)`);
        }
      }
      snapshotAnswered = snap !== undefined;
      snapshotInFlight = snap?.hadInFlight ?? false;
      snapshotCount = snap?.backgroundTasks.length ?? 0;
    }
    const trackerPending = this.pendingSource?.pending ?? 0;
    const ledgerEmpty = snapshotAnswered && !snapshotInFlight;
    const idleWait = ledgerEmpty && this.sessionStateArmed;
    // Gate 2 applies only when gate 1 AFFIRMATIVELY answered empty: a MISSING
    // snapshot means the control channel is suspect (engine crash), and holding
    // on the tracker would wait for notifications a dead engine cannot deliver.
    // End the turn instead (the pre-fix crash fallback) — the tracker still has
    // its pendings, so the poller net engages and watches the JSONL.
    const trackerHolds = ledgerEmpty && !idleWait && trackerPending > 0;
    const hadInFlight = snapshotInFlight || trackerHolds;
    return {
      hadInFlight,
      pendingCount: hadInFlight ? Math.max(snapshotCount, trackerPending) : snapshotCount,
      trackerOnly: trackerHolds,
      trackerPending,
      idleWait,
    };
  }

  /**
   * Unconsumed steers that may hold this turn (Story BS-26). Fail-open like the
   * 47.1 gate: only an engine known to round-trip our planted ids can ever
   * report a steer consumed, so on any other engine the count is ignored and
   * the turn behaves exactly as it did before this story.
   */
  private pendingSteerCount(): number {
    return this.steerSource && this.promptCarrierArmed ? this.steerSource.pending : 0;
  }

  /**
   * Resolve a steer from a positive consumption signal (probe §34): a terminal
   * `command_lifecycle` state for its planted id, or a result carrying the id
   * as `user_message_uuid` (the steer's own follow-up turn). Ids that are not a
   * pending steer (this turn's own prompt, a previous turn's) are no-ops.
   * Returns whether a signal was seen, for the steer-only hold's early exit.
   */
  private consumeSteerSignal(parsed: ParsedSDKMessage): boolean {
    if (!this.steerSource) return false;
    const raw = parsed.rawMessage as
      | { type?: string; state?: string; command_uuid?: string; user_message_uuid?: string }
      | undefined;
    let id: string | undefined;
    if (raw?.type === 'command_lifecycle' && raw.state === 'started' && raw.command_uuid) {
      // Story BS-32: taken, not consumed — the turn boundary does not move on it.
      this.steerSource.markStarted?.(raw.command_uuid);
      return false;
    }
    if (raw?.type === 'command_lifecycle' && raw.state !== 'queued') {
      id = raw.command_uuid;
    } else if (raw?.type === 'result') {
      id = raw.user_message_uuid;
    }
    if (!id) return false;
    this.steerSource.resolve(id);
    return true;
  }

  /**
   * Close the steer-acceptance window (Story BS-26 AC8) — once per turn. A steer
   * still unconsumed at this point would run as an ownerless turn on the live
   * engine, so flag it for eviction (the caller ORs this into the residency
   * eviction signal). Eviction alone does not take back a steer already on the
   * engine's input — closing it lets the engine absorb what is queued (probe-bs26
   * d4) — so which of them is "dropped" is the source's call (`dropQueued`): one
   * that can ask the engine to withdraw them reports only what it withdrew
   * (RU-01.1.1 v2 #22).
   */
  private sealSteers(): void {
    if (!this.steerSource || this.steersSealed) return;
    this.steersSealed = true;
    const left = this.pendingSteerCount();
    if (left > 0) {
      this._abandonedSteers = true;
      log.warn(`turn ended with ${left} steer(s) not consumed by the engine — the resident engine will be evicted so they cannot run as an ownerless turn`);
      // Story BS-32: of those, the ones the engine never took are reported back
      // as dropped (taken-but-unfinished ones are an ordinary stopped turn).
      this.steerSource.dropQueued?.();
    }
    this.steerSource.seal();
  }

  /** Log label of the active bounded hold. */
  private holdKind(): string {
    if (this.inLedgerHold) return 'ledger-hold';
    if (this.steerOnlyHold) return 'steer-hold';
    return this.idleWaitActive ? 'idle-wait' : 'tracker-hold';
  }

  /** `idle` / `running` / `requires_action` from a session-state event (§35), else undefined. */
  /** The engine's "compaction started" status frame (`system` / `status: compacting`). */
  private static isCompactionStart(parsed: ParsedSDKMessage): boolean {
    if (parsed.type !== SDKMessageType.SYSTEM) return false;
    const raw = parsed.rawMessage as { subtype?: string; status?: unknown } | undefined;
    return raw?.subtype === 'status' && raw.status === 'compacting';
  }

  /** The engine's "retrying the API call" notice (`system` / `api_retry`). */
  private static isApiRetry(parsed: ParsedSDKMessage): boolean {
    if (parsed.type !== SDKMessageType.SYSTEM) return false;
    return (parsed.rawMessage as { subtype?: string } | undefined)?.subtype === 'api_retry';
  }

  /**
   * The start of a main-chain follow-up during a hold: main-chain generation, the
   * automatic compaction it opens with, or an API retry for it. Sidechain records (a
   * still-running subagent's activity) are background life, not a follow-up.
   */
  private static isMainChainFollowUpStart(parsed: ParsedSDKMessage): boolean {
    return (parsed.type === SDKMessageType.ASSISTANT || parsed.type === SDKMessageType.STREAM_EVENT
      || StreamHandler.isCompactionStart(parsed) || StreamHandler.isApiRetry(parsed))
      && !(parsed.rawMessage as { parent_tool_use_id?: string | null }).parent_tool_use_id;
  }

  private static sessionStateOf(parsed: ParsedSDKMessage): string | undefined {
    if (parsed.type !== SDKMessageType.SYSTEM) return undefined;
    const raw = parsed.rawMessage as { subtype?: string; state?: unknown } | undefined;
    return raw?.subtype === 'session_state_changed' && typeof raw.state === 'string' ? raw.state : undefined;
  }

  /**
   * A result closing a task-notification prompt the engine folded into the next
   * prompt's turn (§35, 3/3 probe runs + both field incidents): the engine's own
   * model-less shape (success, no error, zero model round-trips, empty text —
   * the predicate the SDK applies itself) plus the notification origin. The
   * origin is what keeps a `/compact` result — model-less too, but the end of
   * the user's own turn — out of it.
   */
  private static isFoldedNoticeResult(r: ParsedResultMessage): boolean {
    const origin = (r.rawMessage as { origin?: { kind?: unknown } } | undefined)?.origin;
    return (
      r.subtype === 'success' &&
      !r.isError &&
      r.numTurns === 0 &&
      r.result === '' &&
      origin?.kind === 'task-notification'
    );
  }

  /**
   * Race a generator step against a tracker-hold deadline and the turn's stop.
   * Resolves 'expired' when the deadline passes first, 'stopped' when the stop
   * comes first; the pending step promise is abandoned to the caller's teardown
   * (iterator.return queues behind it — the documented "grace abandon" shape in
   * processStream's finally).
   */
  private static raceDeadline<T>(step: Promise<T>, deadline: number, stop: Promise<'stopped'>): Promise<T | 'expired' | 'stopped'> {
    const ms = deadline - Date.now();
    if (ms <= 0) return Promise.resolve('expired');
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), ms);
    });
    return Promise.race([step, expiry, stop]).finally(() => {
      if (timer) clearTimeout(timer);
    }) as Promise<T | 'expired' | 'stopped'>;
  }

  /**
   * Process a single parsed message and invoke appropriate callbacks
   */
  private processMessage(
    message: ParsedSDKMessage,
    callbacks: StreamCallbacks
  ): void {
    // Fire activity callback for every SDK message (timeout reset)
    callbacks.onActivity?.(message.type);

    const followUpStart = StreamHandler.isMainChainFollowUpStart(message);

    // RU-01.1.1 v2 #24: the amber card means "the answer is done, background work
    // keeps the turn open" — so, like the first answer (Story 38.3 ⑤), a follow-up
    // that is writing has no card. Before this, only the next result boundary
    // cleared it: a finished task read "running (1)" through the whole follow-up,
    // its stale meter warned "may be stuck" while the follow-up waited on a person,
    // and the inactivity timer (paused by the card) stayed off. Only the DISPLAY
    // and the timer it drives drop here — the hold itself (ledger window, tracker
    // grace) is untouched, and the follow-up's own result re-judges and raises the
    // card again if work is still running.
    if (this.backgroundWaitingActive && followUpStart) {
      log.info(`${this.holdKind()}: main-chain follow-up started — background wait card cleared until its result re-judges`);
      this.backgroundWaitingActive = false;
      // RU-03.1 v2 #32: lowering the card is display only. While tracked work is
      // still running (the follow-up answers a message sent during the wait) the
      // wait goes on and keeps its start. Once the last tracked task's own
      // notification opened this follow-up, the wait is over: work the follow-up
      // starts is a new wait, counted from its own verdict.
      if ((this.pendingSource?.pending ?? 0) === 0) this.backgroundWaitStartTs = null;
      callbacks.onBackgroundState?.({ waiting: false, pendingCount: 0 });
    }

    // While the amber card is up, every yield IS a sign of background life —
    // re-emit the waiting state (throttled) so the client's stale meter anchors
    // to the last real activity. True silence emits nothing and the meter grows.
    if (
      this.backgroundWaitingActive &&
      Date.now() - this.lastWaitingReemitTs >= this.backgroundWaitingReemitMs
    ) {
      this.lastWaitingReemitTs = Date.now();
      callbacks.onBackgroundState?.({
        waiting: true,
        pendingCount: this.pendingSource?.pending || this.lastEmittedPendingCount,
        waitingElapsedMs: this.lastWaitingReemitTs - (this.backgroundWaitStartTs ?? this.lastWaitingReemitTs),
      });
    }

    // An active tracker-only hold waits for the queued notification's follow-up
    // to START. Main-chain generation activity IS that start — cancel the grace;
    // the follow-up's own result re-evaluates the boundary (normal hold).
    // Sidechain records (a still-running subagent's activity) must not cancel.
    // A LEDGER hold is skipped here: its window is re-armed by the loop on every
    // yield, and cancelling to null would restore the unbounded wait this fix
    // removes (other tasks may still be legitimately silent).
    // An automatic compaction the follow-up opens with is that start too (SR-A v2 #8): the
    // engine is silent while it compacts — for longer than the grace when the context is
    // large — and nothing it yields meanwhile would cancel the grace, so a healthy follow-up
    // was cut off as an expired hold. Once cancelled, the compaction is covered the way any
    // running follow-up is: the inactivity timer, which chatService's compaction keepalive
    // feeds.
    // So is an engine API retry (RU-01.1.1 v2 #16): the engine is calling the API for the
    // follow-up and yields nothing but its `api_retry` notices meanwhile — for longer than
    // the grace once the backoff grows — so a follow-up stuck in retries was ended with the
    // previous answer and its own error result never arrived. The retry stretch is bounded
    // by the inactivity timer, which every retry notice feeds (sdk-upstream-issues §38).
    if (this.trackerHoldDeadline !== null && !this.inLedgerHold && followUpStart) {
      log.info(`${this.holdKind()}: main-chain generation activity detected — grace cancelled, holding until its result`);
      this.trackerHoldDeadline = null;
      // The follow-up is running; its own result re-judges (an idle can only
      // follow a result, so none is owed to the cancelled wait).
      this.idleWaitActive = false;
    }

    switch (message.type) {
      case SDKMessageType.INIT:
        this.handleInit(message, callbacks);
        break;

      case SDKMessageType.ASSISTANT:
        this.handleAssistant(message, callbacks);
        break;

      case SDKMessageType.USER:
        this.handleUser(message, callbacks);
        break;

      case SDKMessageType.RESULT:
        this.handleResult(message, callbacks);
        break;

      case SDKMessageType.SYSTEM:
        this.handleSystem(message as ParsedSystemMessage, callbacks);
        break;

      case SDKMessageType.STREAM_EVENT:
        this.handleStreamEvent(message as ParsedStreamEventMessage, callbacks);
        break;

      case SDKMessageType.TOOL_PROGRESS:
        this.handleToolProgress(message as ParsedToolProgressMessage, callbacks);
        break;

      case SDKMessageType.TOOL_USE_SUMMARY:
        this.handleToolUseSummary(message as ParsedToolUseSummaryMessage, callbacks);
        break;
    }
  }

  /**
   * Handle init message - extract session info
   */
  private handleInit(
    message: ParsedInitMessage,
    callbacks: StreamCallbacks
  ): void {
    this.state.sessionId = message.sessionId;
    this.state.metadata = {
      model: message.model,
      cwd: message.cwd,
    };

    // Reset context window so stale value from a prior session doesn't leak.
    // Stays 0 until the first result message provides the real value from modelUsage.
    this.contextWindowSize = 0;

    callbacks.onSessionInit?.(message.sessionId, this.state.metadata);

    // If there's buffered text from before init, send it now
    if (this.state.accumulatedText && this.receivedStreamTextDelta) {
      callbacks.onTextChunk?.({
        sessionId: message.sessionId,
        messageId: this.generateMessageId(),
        content: this.state.accumulatedText,
        done: false,
      });
    }
  }

  /**
   * Handle assistant message - process text and tool_use blocks
   */
  private handleAssistant(
    message: ParsedAssistantMessage,
    callbacks: StreamCallbacks
  ): void {
    // Fallback: extract session_id from assistant message if not yet set
    const rawSessionId = (message.rawMessage as unknown as { session_id?: string }).session_id;
    if (rawSessionId && !this.state.sessionId) {
      this.state.sessionId = rawSessionId;
      this.state.metadata = this.state.metadata || {};
      callbacks.onSessionInit?.(rawSessionId, this.state.metadata);
    }

    // Sidechain (subagent) assistant messages arrive on the parent stream as COMPLETED
    // records (probe-verified: `assistant [text] parent_tool_use_id=…` lands mid-turn;
    // sidechains never emit stream_event deltas). Their tool_use blocks stay visible as
    // live activity cards, but their TEXT/THINKING must not masquerade as main-chain
    // prose: outside the delta-dedup window (a background agent finishing before the new
    // turn's first main text delta) handleTextBlock would emit subagent text as a main
    // assistant card and pollute accumulatedText.
    const isSidechainMsg = Boolean(
      (message.rawMessage as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id,
    );

    for (const block of message.contentBlocks) {
      if (block.type === ContentBlockType.THINKING) {
        // Skip if stream_event thinking deltas already handled this (avoids double emission)
        if (!isSidechainMsg && !this.receivedStreamThinkingDelta) {
          callbacks.onThinking?.(block.thinking);
        }
      } else if (block.type === ContentBlockType.TEXT) {
        if (!isSidechainMsg) {
          this.handleTextBlock(block, callbacks);
        }
      } else if (block.type === ContentBlockType.TOOL_USE) {
        this.handleToolUseBlock(block, callbacks);
      }
    }

    // Emit assistant message usage for context window tracking (main chain only)
    if (message.messageUsage) {
      this.lastMainUsage = { ...message.messageUsage };
      this.emitMainUsage(this.lastMainUsage, callbacks);
    }
  }

  private emitMainUsage(u: MainChainUsage, callbacks: StreamCallbacks): void {
    callbacks.onAssistantUsage?.({ ...u });
    // Update running estimate: input context + output tokens (output will be part of next turn's input)
    this.estimatedContextTokens = u.inputTokens + u.cacheCreationInputTokens + u.cacheReadInputTokens + u.outputTokens;
  }

  /**
   * Handle text content block
   * Skip if stream_event text deltas already handled this text (avoids double emission)
   */
  private handleTextBlock(
    block: ParsedTextBlock,
    callbacks: StreamCallbacks
  ): void {
    // When stream_event text deltas are active, assistant message text blocks
    // contain the same accumulated text — skip to avoid duplicate output
    if (this.receivedStreamTextDelta) {
      return;
    }

    // Claude Code emits "(no content)" placeholder for thinking-only turns — skip
    if (block.text.trim() === '(no content)') {
      return;
    }
    this.state.accumulatedText += block.text;
    this.lastTextBlock = block.text;

    callbacks.onTextChunk?.({
      sessionId: this.state.sessionId ?? '',
      messageId: this.generateMessageId(),
      content: block.text,
      done: false,
    });
  }

  /**
   * Handle tool_use content block.
   * Skip if stream_event content_block_start already emitted this tool
   * (avoids double emission — same pattern as text/thinking dedup).
   */
  private handleToolUseBlock(
    block: ParsedToolUseBlock,
    callbacks: StreamCallbacks
  ): void {
    // If content_block_start already registered this tool, update input but skip re-emit
    if (this.state.pendingToolCalls.has(block.id)) {
      const existing = this.state.pendingToolCalls.get(block.id)!;
      // Assistant message block may carry the full input (content_block_start had empty {})
      if (block.input && Object.keys(block.input).length > 0) {
        existing.input = block.input;
        callbacks.onToolInputUpdate?.(block.id, block.input);
      }
      return;
    }

    const toolCall: TrackedToolCall = {
      id: block.id,
      name: block.name,
      input: block.input,
      status: 'pending',
    };

    this.state.pendingToolCalls.set(block.id, toolCall);
    // Pass a snapshot to prevent mutation issues
    callbacks.onToolUse?.({ ...toolCall });
  }

  /**
   * Handle user message - process tool_result blocks
   */
  private handleUser(
    message: ParsedUserMessage,
    callbacks: StreamCallbacks
  ): void {
    // Check if this is a main-chain message (sidechain tool results don't affect main context)
    const rawMsg = message.rawMessage as { parent_tool_use_id?: string | null };
    const isMainChain = !rawMsg.parent_tool_use_id;

    for (const block of message.contentBlocks) {
      if (block.type === ContentBlockType.TOOL_RESULT) {
        this.handleToolResultBlock(block, callbacks, (rawMsg as { tool_use_result?: unknown }).tool_use_result);

        // Gate 2 resolution for a SYNCHRONOUSLY-collected background task. A
        // subagent the engine launched async (system/task_started registered it
        // in the tracker) but whose result the main chain waited for returns HERE,
        // as an ordinary tool_result — never as an injected <task-notification>.
        // Registration (onTaskStarted) has no matching resolution on this path:
        // the injected form (below) is the ONLY other resolver, and it fires only
        // for fire-and-forget completions. So a task_started-registered subagent
        // that returns via tool_result stayed pending forever, and every such turn
        // ended on the 30s tracker-hold grace expiry + a resident-engine evict
        // (production 2026-09: queue turns with 6-16 of these ghosts each).
        //
        // Unlike the stream-EVENT task_notification (whose resolution was moved to
        // the injected form on 2026-08-27 precisely because it precedes a queued
        // injection + auto-resume follow-up), a tool_result carries the subagent's
        // output already MERGED into the conversation — there is no follow-up
        // window left to protect, so resolving on it cannot re-open the 08-27 gap.
        // trackTaskDone is idempotent (a no-op for any id not pending), so calling
        // it for every tool_result — plain tools included — is safe.
        //
        // EXCEPT a background LAUNCH ack ("Async agent launched successfully",
        // "Command running in background with ID: …"): it shares the launch's
        // tool_use_id and arrives right after task_started registered it, yet it
        // says the task has only STARTED. Resolving on it emptied gate 2 at every
        // fire-and-forget launch, so a task finishing mid-generation (gone from
        // the Stop ledger, notice still queued) ended the turn one follow-up
        // early — ISSUE-160: the runner took the interim reply as the answer
        // while the session worked on.
        if (!isBackgroundLaunchAck(block.content)) {
          this.pendingSource?.trackTaskDone?.(block.toolUseId);
        }

        // Estimate tokens added by tool result content (main chain only)
        if (isMainChain && this.estimatedContextTokens > 0) {
          const contentLength = block.content?.length || 0;
          // Rough estimate: ~4 chars per token for English/code, slightly less for JSON
          this.estimatedContextTokens += Math.ceil(contentLength / 4);
        }
      } else if (isMainChain && block.type === ContentBlockType.TEXT) {
        // The engine injects a background task's completion as a
        // `<task-notification>` user message (queued while a generation was
        // running, injected the moment the engine is free). Surface it through
        // the same callback as the stream's system/task_notification event —
        // it resolves the tracker's pending entry (turn-boundary gate 2) and
        // feeds the same UI emit, deduped against the system-event form.
        // ID-less notifications are NOT emitted (same guard as the poller).
        // Story 47.4 removed the no-id tracker fallback, so the reason is no
        // longer "it would remove an arbitrary pending entry" — what remains is
        // the forgery surface: requiring the tool-use-id keeps a PASTED
        // notification-lookalike from painting a card, narrowing it to exact
        // live-id collisions. The status requirement is the second half of the
        // same guard (AC1): a `<status>`-less record is a Monitor progress
        // event, and emitting it would render "Background task undefined".
        //
        // Gate-2 resolution is separate from the UI emit and needs only a
        // task id: a RESUMED subagent's completion notice names the task but
        // omits the tool-use-id, and the tracker maps it back to the entry
        // task_started re-registered (a live-id collision is still required —
        // the id must be one task_started announced this turn).
        const notif = parseTaskNotification((block as ParsedTextBlock).text);
        if (notif?.status) {
          this.pendingSource?.trackTaskDone?.(notif.toolUseId, notif.taskId || undefined);
          if (notif.toolUseId) {
            this.emitTaskNotification(
              { taskId: notif.taskId, status: notif.status, summary: notif.summary, toolUseId: notif.toolUseId },
              callbacks,
            );
          }
        }
      }
    }

    // Emit updated context estimate after processing main-chain tool results
    if (isMainChain && this.estimatedContextTokens > 0) {
      callbacks.onContextEstimate?.(this.estimatedContextTokens, this.contextWindowSize);
    }
  }

  /**
   * Handle tool_result content block
   */
  private handleToolResultBlock(
    block: ParsedToolResultBlock,
    callbacks: StreamCallbacks,
    structuredResult?: unknown,
  ): void {
    const rawContent = typeof block.content === 'string' ? block.content : '';
    const cleanContent = sanitizeToolResultContent(rawContent);
    // A task tool reports its failure only in the message's structured result (no is_error).
    const isError = block.isError || isFailedTaskToolResult(structuredResult);
    const result: ToolResult = {
      success: !isError,
      output: isError ? undefined : cleanContent,
      error: isError ? cleanContent : undefined,
    };

    // Move tool call from pending to completed
    const pendingCall = this.state.pendingToolCalls.get(block.toolUseId);
    if (pendingCall) {
      pendingCall.status = 'completed';
      pendingCall.result = result;
      this.state.pendingToolCalls.delete(block.toolUseId);
      this.state.completedToolCalls.set(block.toolUseId, pendingCall);
    }

    callbacks.onToolResult?.(block.toolUseId, result);
  }

  /**
   * Handle stream_event message - real-time text and tool streaming
   */
  private handleStreamEvent(
    message: ParsedStreamEventMessage,
    callbacks: StreamCallbacks
  ): void {
    // Extract session_id from SDKPartialAssistantMessage (available on all stream_event messages)
    // The SDK does NOT send a separate 'init' message — session_id is carried on stream_event/assistant/result
    const rawSessionId = (message.rawMessage as unknown as { session_id?: string }).session_id;
    if (rawSessionId && !this.state.sessionId) {
      this.state.sessionId = rawSessionId;
      this.state.metadata = this.state.metadata || {};
      callbacks.onSessionInit?.(rawSessionId, this.state.metadata);
    }

    // Sidechain (subagent) stream events must not disturb the main chain's
    // text-block key — their message_start/indexes belong to a different stream.
    const rawEvent = message.rawMessage as unknown as {
      parent_tool_use_id?: string | null;
      event?: { index?: number };
    };
    const isMainChain = !rawEvent.parent_tool_use_id;

    // A new API message begins: content block indexes restart at 0, so advance
    // the generation to keep text-block keys unique across messages.
    if (message.eventType === 'message_start' && isMainChain) {
      this.apiMessageGeneration++;
      // A new API call: the previous call's usage must not take this call's final counts.
      this.lastMainUsage = null;
    }

    // The assistant messages of an API call carry the usage as of `message_start`
    // (output ~1); the final counts arrive only on `message_delta`. Overlay them on the
    // call's last usage the way the engine's own accumulator does, and re-emit.
    if (message.eventType === 'message_delta' && isMainChain && this.lastMainUsage) {
      const delta = (message.rawMessage as unknown as {
        event?: { usage?: {
          input_tokens?: number | null;
          output_tokens?: number | null;
          cache_creation_input_tokens?: number | null;
          cache_read_input_tokens?: number | null;
        } | null };
      }).event?.usage;
      if (delta) {
        const prev = this.lastMainUsage;
        const next: MainChainUsage = {
          inputTokens: typeof delta.input_tokens === 'number' ? delta.input_tokens : prev.inputTokens,
          outputTokens: typeof delta.output_tokens === 'number' ? delta.output_tokens : prev.outputTokens,
          cacheCreationInputTokens: typeof delta.cache_creation_input_tokens === 'number' ? delta.cache_creation_input_tokens : prev.cacheCreationInputTokens,
          cacheReadInputTokens: typeof delta.cache_read_input_tokens === 'number' ? delta.cache_read_input_tokens : prev.cacheReadInputTokens,
        };
        const changed = next.inputTokens !== prev.inputTokens
          || next.outputTokens !== prev.outputTokens
          || next.cacheCreationInputTokens !== prev.cacheCreationInputTokens
          || next.cacheReadInputTokens !== prev.cacheReadInputTokens;
        if (changed) {
          this.lastMainUsage = next;
          this.emitMainUsage(next, callbacks);
        }
      }
    }

    // Process thinking deltas — same block-stable id contract as text deltas, so an
    // interleaved card (background subagent activity) can't split a thinking card either.
    if (message.thinkingDelta) {
      this.receivedStreamThinkingDelta = true;
      let thinkingMessageId: string | undefined;
      if (isMainChain) {
        const blockKey = `${this.apiMessageGeneration}:${rawEvent.event?.index ?? 0}`;
        if (this.currentThinkingBlockKey !== blockKey || !this.currentThinkingBlockMessageId) {
          this.currentThinkingBlockKey = blockKey;
          this.currentThinkingBlockMessageId = this.generateMessageId();
        }
        thinkingMessageId = this.currentThinkingBlockMessageId;
      }
      callbacks.onThinking?.(message.thinkingDelta, undefined, thinkingMessageId);
    }

    // Process text deltas
    if (message.textDelta) {
      this.receivedStreamTextDelta = true;
      this.state.accumulatedText += message.textDelta;

      // One messageId per text BLOCK (not per delta): the client merges chunks
      // by id, so deltas re-attach to their segment even when a tool/thinking
      // card (e.g. background subagent activity) interleaves mid-block.
      let messageId: string;
      if (isMainChain) {
        const blockKey = `${this.apiMessageGeneration}:${rawEvent.event?.index ?? 0}`;
        if (this.currentTextBlockKey !== blockKey || !this.currentTextBlockMessageId) {
          this.currentTextBlockKey = blockKey;
          this.currentTextBlockMessageId = this.generateMessageId();
          this.lastTextBlock = '';
        }
        this.lastTextBlock += message.textDelta;
        messageId = this.currentTextBlockMessageId;
      } else {
        messageId = this.generateMessageId();
      }

      // Always emit - websocket.ts uses actualSessionId fallback
      callbacks.onTextChunk?.({
        sessionId: this.state.sessionId ?? '',
        messageId,
        content: message.textDelta,
        done: false,
      });
    }

    // Process tool_use from content_block_start
    if (message.toolUse) {
      const toolCall: TrackedToolCall = {
        id: message.toolUse.id,
        name: message.toolUse.name,
        input: {}, // Input will be filled later from input_json_delta
        status: 'pending',
      };

      this.state.pendingToolCalls.set(message.toolUse.id, toolCall);
      callbacks.onToolUse?.({ ...toolCall });

      // Track tool ID by index from the raw message
      const rawMsg = message.rawMessage as { event?: { index?: number } };
      const index = rawMsg.event?.index ?? 0;
      this.toolIdByIndex.set(index, message.toolUse.id);
      this.partialJsonByIndex.set(index, '');
    }

    // Process input_json_delta for tool input streaming
    if (message.inputJsonDelta) {
      const { index, partialJson } = message.inputJsonDelta;

      // Accumulate partial JSON for this content block
      const currentJson = this.partialJsonByIndex.get(index) ?? '';
      const updatedJson = currentJson + partialJson;
      this.partialJsonByIndex.set(index, updatedJson);

      const toolId = this.toolIdByIndex.get(index);

      // Try to parse accumulated JSON (may fail if incomplete)
      try {
        const parsedInput = JSON.parse(updatedJson) as Record<string, unknown>;

        if (toolId) {
          // Update pending tool call with parsed input
          const pendingCall = this.state.pendingToolCalls.get(toolId);
          if (pendingCall) {
            pendingCall.input = parsedInput;
          }

          log.debug(`input_json_delta COMPLETE: toolId=${toolId}, keys=${Object.keys(parsedInput).join(',')}`);
          // Invoke callback with parsed input
          callbacks.onToolInputUpdate?.(toolId, parsedInput);
        }
      } catch {
        // JSON incomplete — extract partial fields for streaming preview (throttled to 200ms)
        if (toolId) {
          const now = Date.now();
          const lastEmit = this.lastPartialEmitByTool.get(toolId) ?? 0;
          if (now - lastEmit >= 200) {
            const partial = StreamHandler.extractPartialInput(updatedJson);
            if (partial) {
              this.lastPartialEmitByTool.set(toolId, now);
              log.verbose(`input_json_delta PARTIAL: toolId=${toolId}, keys=${Object.keys(partial).join(',')}, jsonLen=${updatedJson.length}`);
              callbacks.onToolInputUpdate?.(toolId, partial);
            }
          }
        }
      }
    }
  }

  /**
   * Handle system message - detect compact_boundary
   */
  private handleSystem(
    message: ParsedSystemMessage,
    callbacks: StreamCallbacks
  ): void {
    // Extract session_id and metadata from system/init message (the FIRST SDK message)
    const raw = message.rawMessage as unknown as { subtype?: string; tools?: string[]; session_id?: string; model?: string };
    if (raw.subtype === 'init') {
      if (raw.tools) {
        log.debug(`Available tools: ${raw.tools.join(', ')}`);
        const hasMcpAsk = raw.tools.some(t => t.includes('AskUserQuestion'));
        log.debug(`AskUserQuestion available: ${hasMcpAsk}`);
      }
      // system/init is the first SDK message — extract session_id for early URL navigation
      if (raw.session_id && !this.state.sessionId) {
        this.state.sessionId = raw.session_id;
        this.state.metadata = { model: raw.model };
        callbacks.onSessionInit?.(raw.session_id, this.state.metadata);
      }
    }

    if (message.subtype === 'compact_boundary' && message.compactMetadata) {
      if (message.compactMetadata.trigger === 'manual') {
        // A manual /compact IS the turn: the pre-compact size is the context it
        // just compacted away. Keeping it as the running estimate re-emitted it
        // as context:estimate on every main-chain user message after the
        // boundary (the summary), refilling the ring the client just dropped to
        // 0 — the grow-only estimate guard then pinned it there until the next
        // real turn. Drop to 0 so nothing is estimated until real usage arrives
        // (same promise as the Codex and CLI engines' manual boundaries).
        this.estimatedContextTokens = 0;
      } else if (message.compactMetadata.preTokens > 0) {
        // Auto compaction mid-turn: sync with the SDK's pre-compact token count;
        // the next assistant usage overwrites it with the compacted size.
        this.estimatedContextTokens = message.compactMetadata.preTokens;
      }
      callbacks.onCompact?.(message.compactMetadata);
    }

    // §35: the first session-state event proves this engine reports its own
    // turn-over — arms the idle-based boundary for the rest of the turn.
    if (StreamHandler.sessionStateOf(message)) {
      this._sessionStateSeen = true;
      this.sessionStateArmed = true;
    }

    if (message.subtype === 'task_notification' && message.taskNotification) {
      // The event says the task is OVER. Gate 2 deliberately does not resolve
      // on it (the queued window between it and the injection — see
      // emitTaskNotification), but while the engine's idle signal is armed
      // that window is the idle wait's job, and the injected form this
      // tracker used to wait for is not streamed at all (§35). Resolving here
      // keeps the ledger true for the post-turn wait instead of leaving every
      // finished task pending until a 30s grace condemns it.
      if (this.sessionStateArmed) {
        const { toolUseId, taskId } = message.taskNotification;
        this.pendingSource?.trackTaskDone?.(toolUseId, taskId || undefined);
      }
      this.emitTaskNotification(message.taskNotification, callbacks);
    }

    if (message.subtype === 'task_started' && message.taskStarted) {
      callbacks.onTaskStarted?.(message.taskStarted);
    }

    if (message.subtype === 'engine_notice' && message.engineNotice) {
      callbacks.onEngineNotice?.(message.engineNotice);
    }
  }

  /** The user-facing status a system message carries: an API retry, a refusal and its fallback. */
  private static engineNoticeOf(message: SDKMessage): EngineNotice | undefined {
    const m = message as unknown as {
      subtype?: string;
      attempt?: number; max_retries?: number; error?: string; error_status?: number | null;
      original_model?: string; fallback_model?: string; content?: string;
    };
    switch (m.subtype) {
      case 'api_retry':
        return {
          kind: 'api_retry',
          attempt: m.attempt ?? 1,
          maxRetries: m.max_retries ?? 0,
          errors: [m.error_status ? `${m.error ?? 'error'} (${m.error_status})` : (m.error ?? 'error')],
        };
      case 'model_refusal_fallback':
        return { kind: 'model_fallback', fromModel: m.original_model, toModel: m.fallback_model, message: m.content };
      case 'model_refusal_no_fallback':
        return { kind: 'model_refusal', model: m.original_model, message: m.content };
      default:
        return undefined;
    }
  }

  /**
   * Handle tool_progress message - update elapsed time for a running tool
   */
  private handleToolProgress(
    message: ParsedToolProgressMessage,
    callbacks: StreamCallbacks
  ): void {
    callbacks.onToolProgress?.(message.toolUseId, message.elapsedTimeSeconds, message.toolName);
  }

  /**
   * Handle tool_use_summary message - summary of preceding tool calls
   */
  private handleToolUseSummary(
    message: ParsedToolUseSummaryMessage,
    callbacks: StreamCallbacks
  ): void {
    callbacks.onToolUseSummary?.(message.summary, message.precedingToolUseIds);
  }

  /**
   * Handle result message - stream completion
   */
  private handleResult(
    message: ParsedResultMessage,
    callbacks: StreamCallbacks
  ): void {
    // Update known context window size from result's modelUsage
    if (message.usage?.contextWindow && message.usage.contextWindow > 0) {
      this.contextWindowSize = message.usage.contextWindow;
    }

    // Dispatch error details for error subtypes (before onComplete)
    if (message.isError && message.subtype !== 'success') {
      callbacks.onResultError?.({
        subtype: message.subtype,
        errors: message.errors,
        totalCostUSD: message.totalCostUSD,
        numTurns: message.numTurns,
        result: message.result,
      });
    }

    // Completion (message:complete / deferred notifyComplete / queue advance)
    // is NOT fired here anymore (Story 38.2): whether this result ENDS the turn
    // is decided asynchronously in processStream from the engine's Stop hook,
    // AFTER this synchronous per-message dispatch. processStream fires onComplete
    // at the turn-ending result; an intermediate result (background_tasks[] still
    // in flight) fires nothing — the auto-resume follow-up is still coming.
    // The context-window update + onResultError dispatch above still run for
    // every result, unchanged.
  }

  /**
   * Fire onTaskNotification exactly once per task. The same completion can
   * surface twice — as a stream `system/task_notification` event AND as the
   * injected `<task-notification>` user message. The screen's once-per-task
   * authority is the callback builder's per-stream filter, which the
   * transcript poller and the CLI drain also pass (RU-01.1.1 v2 #30); this
   * handler-local filter keeps a repeat from re-arming the grace below.
   * Gate-2 resolution is NOT done here: it belongs to the INJECTED
   * form ALONE (processMessage's text-block branch, ahead of this emit and
   * regardless of the dedupe). The event form fires the moment the task
   * COMPLETES, which can be mid-generation — long before the queued injection
   * that triggers the auto-resume follow-up. Resolving on the event re-opened
   * the exact window gate 2 covers (2026-08-27: event → tracker emptied → the
   * next result ended the turn 8ms before the injection, whose follow-up then
   * generated on a closed turn and was idle-swept mid-plan-approval). The
   * injected form IS the injection — resolving there keeps the tracker pending
   * across the window, so the result holds instead.
   */
  private emitTaskNotification(data: TaskNotificationData, callbacks: StreamCallbacks): void {
    const key = data.toolUseId || data.taskId;
    if (key) {
      if (this.notifiedTaskKeys.has(key)) return;
      this.notifiedTaskKeys.add(key);
    }
    // Re-arm ONLY a tracker-only hold to the (short) grace: a notification proves
    // the injection chain is progressing toward a follow-up. A ledger hold is left
    // to the loop's inactivity re-arm — overwriting it with the shorter grace here
    // would prematurely shrink the ledger window.
    if (this.trackerHoldDeadline !== null && !this.inLedgerHold) {
      this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
      log.info(`${this.holdKind()}: task notification sighted (${key || 'no-id'}) — grace re-armed for the follow-up start`);
    }
    callbacks.onTaskNotification?.(data);
  }

  /**
   * Cleanup resources after stream processing
   */
  private cleanup(): void {
    // Clear pending tool calls that weren't completed
    this.state.pendingToolCalls.clear();
  }
}
