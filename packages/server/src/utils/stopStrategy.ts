/**
 * Story 38.3: pure decision helpers for the Stop button (`chat:abort`) split and
 * the user-interrupt suppression predicates.
 *
 * These were extracted from the websocket handler so the orchestration decisions
 * — how a running stream is stopped, and how a turn-only interrupt's error result
 * is treated — can be unit-tested WITHOUT a live socket harness. The socket-level
 * suite (websocket.test.ts chat:send path) is blocked by a pre-existing environmental
 * red (QA gate 38.3 TEST-COV-1), so adding socket tests would introduce new red.
 * Keeping the branch logic pure gives AC1 (abort/interrupt split) and the interrupt
 * suppression branches a deterministic regression guard that does not touch sockets.
 */

/** How the Stop button stops a running stream. */
export type StopStrategy = 'interrupt' | 'abort';

/**
 * Decide how the Stop button stops a running stream (Story 38.3 AC1, Story 47.2 AC1).
 *
 *  - SDK engine that exposes `interrupt()` AND still has something to interrupt →
 *    `'interrupt'`: turn-only, the persistent query's generator/session stays alive so
 *    the conversation can continue.
 *  - CLI engine (PTY Ctrl+C runs off the abortController), an SDK engine not yet
 *    created (boot window, no interrupt capability), OR an engine whose query is gone
 *    → `'abort'`: hard abort.
 *
 * Story 47.2 — why `canInterrupt` alone was not enough. `canInterrupt` is
 * `!!svc?.interrupt`, i.e. *does the method exist on the class*, used as a proxy for
 * *is there anything to interrupt*. A class method always exists, so the proxy is only
 * right while the engine OBJECT is absent (the boot window this comment already named)
 * and always wrong once the object exists but its persistent query does not: then
 * `ChatService.interrupt()` sees `currentQuery === null` and returns silently
 * (chatService.ts:529-533) — no exception, so the caller's `.catch()` fallback never
 * runs and the stop reaches nothing. Adding `engineAlive` therefore does not introduce
 * a new policy; it RESTORES the intent this comment has documented since 38.3.
 *
 * `engineAlive` follows the residency registry's liveness convention verbatim (only an
 * explicit `isLive() === false` counts as dead; an absent `isLive` is treated as live —
 * engineResidencyRegistry.ts:144·243-245). Reading absence as death would silently flip
 * the CLI/Codex branch, which is why the caller derives this flag from a single
 * three-valued liveness read rather than computing it separately.
 */
export function resolveStopStrategy(params: {
  engineMode: string | undefined;
  canInterrupt: boolean;
  engineAlive: boolean;
  /**
   * Story BS-32: the engine still holds steers it has not taken off its queue.
   * An interrupt ends the turn and lets the engine run them next (probe §34
   * (d)/(d1) — into the record and the next turn's context); only closing the
   * engine first keeps them out. Such a turn's engine is evicted anyway (BS-26
   * AC7), so the hard stop costs no residency the interrupt would have kept.
   * Optional and absent on the inactivity-timeout label call (see websocket).
   */
  hasQueuedSteers?: boolean;
}): StopStrategy {
  return params.engineMode !== 'cli' && params.canInterrupt && params.engineAlive && !params.hasQueuedSteers
    ? 'interrupt'
    : 'abort';
}

/**
 * Story 47.2 (AC2): how long a turn-only `interrupt()` gets to actually END the turn
 * before the stop is promoted to a hard stop (abort + resident engine eviction).
 *
 * DERIVED from the client's patience budget, not invented. After `stream:detached` the
 * client force-ends its streaming state at 10s (useStreaming.ts:952-957, "polling
 * timeout 5s + generous margin"). Once a turn ends the server still polls the JSONL for
 * stability for up to FILE_POLL_TIMEOUT_MS (5s, websocket.ts) before broadcasting the
 * confirmed messages. So a promotion has to happen within 10 − 5 = 5s for the confirmed
 * broadcast to beat the client watchdog; 3s leaves the unwind margin under that ceiling.
 * A future edit that wants to move this value has to move one of those two constants
 * first — that is the point of writing the arithmetic down (Story 47.1's derivation
 * discipline). Do not confuse this with the 47.1 turn-boundary constants
 * (STOP_SNAPSHOT_GRACE_MS ↔ TRACKER_HOLD_GRACE_MS ↔ BG_FOLLOWUP_GRACE_MS): those bound
 * the turn boundary, this one bounds stop REACHABILITY.
 *
 * The arithmetic above only fixes the UPPER bound. Whether 3s is longer than a healthy
 * interrupt actually takes is NOT measured in this repo (tests/integration/
 * sdk-upstream-issues.md has no interrupt-latency entry). The only sibling constant that
 * judged the same thing — the Codex engine's ABORT_SETTLE_FALLBACK_MS = 5000
 * (codexChatEngine.ts:37, "settle window when the expected end notification never
 * arrives after turn/interrupt") — is LARGER than the ceiling above, so the two bounds
 * pull in opposite directions and both belong in this comment. If the deadline is too
 * short, every normal stop promotes and the resident engine is evicted every time (AC6
 * quietly lost), and a mocked unit test cannot see that failure by construction — the
 * watchdog for it is the C-07-05 scenario's log expectation ("promotion warn absent,
 * 'reached in time' info present").
 *
 * Cost of an over-eager promotion, stated honestly: it is a hard stop plus eviction, and
 * the evicted session's next send resumes FRESH from the JSONL (the existing
 * crash-reconnect path). So the price is a ~3s engine restart, not a lost conversation —
 * which is why the value can sit this low, and equally why it should not go lower.
 */
export const STOP_REACH_DEADLINE_MS = 3_000;

/**
 * A turn-only interrupt ends the turn with an `error_during_execution` result. That
 * is the intended Stop, not a failure — its error emission is suppressed (viewers
 * already received `stream:detached`), so no spurious error card appears.
 */
export function shouldSuppressResultError(userInterrupted: boolean): boolean {
  return userInterrupted;
}

/**
 * An interrupted turn still fires `onComplete` to finalize partial output, but it is
 * a Stop rather than a natural finish — skip the "완료" completion notification.
 * `hasNotifiableViewers` folds in `notificationService.shouldNotify(<viewing screens>)`.
 */
export function shouldNotifyComplete(userInterrupted: boolean, hasNotifiableViewers: boolean): boolean {
  return !userInterrupted && hasNotifiableViewers;
}

/**
 * Whether an error result while resuming should be converted to a thrown error and
 * retried. A user interrupt ALSO ends the turn with an error result, so it must not
 * be mistaken for a resume failure and retried — the user asked to stop.
 * Nor is an engine that refused to start (RU-01.2.1 v2 #45 — a startup-failure result:
 * a broken config file, a refused org config): a retry, with or without resume, meets
 * the same refusal, and converting it replaced the engine's explanation with a placeholder.
 *
 * Faithful to `isError && isResumeAttempt && !aborted && !userInterrupted && !hasEmittedOutput && !startupRefused`.
 */
export function shouldRetryResumeAfterError(params: {
  isError: boolean;
  isResumeAttempt: boolean;
  aborted: boolean;
  userInterrupted: boolean;
  hasEmittedOutput: boolean;
  startupRefused?: boolean;
}): boolean {
  return (
    params.isError &&
    params.isResumeAttempt &&
    !params.aborted &&
    !params.userInterrupted &&
    !params.hasEmittedOutput &&
    !params.startupRefused
  );
}

/**
 * Whether the turn should hold, waiting on in-flight background tasks, at the end of
 * the main generation. A user interrupt means "stop now" — do NOT hold. (The hard-abort
 * path short-circuits via its aborted signal; the interrupt path leaves the signal unset,
 * so this gates on the flag explicitly.)
 */
export function shouldWaitForBackgroundTasks(userInterrupted: boolean, backgroundIsWaiting: boolean): boolean {
  return !userInterrupted && backgroundIsWaiting;
}

/**
 * Story 47.2 (AC3): whether a turn that is ALREADY holding on background tasks should
 * keep holding. The loop-time twin of {@link shouldWaitForBackgroundTasks}, which is
 * only an ENTRY gate — evaluated once, before the wait begins. A stop pressed after that
 * point had no way in: the interrupt route deliberately leaves the abort signal unset,
 * so the poller's per-iteration abort check never trips and the hold runs to its 30
 * minute cap.
 *
 * The poller already re-checks every iteration via its `keepRunning` option; the browser
 * path simply never passed one (the queue runner did, which is why only the queue
 * escaped this). Both stop flavors end the hold: `userInterrupted` (Stop button, chain
 * cancel) and `timedOut` (inactivity timeout) mean the turn is over either way. Kept in
 * this file so the stop vocabulary does not fork.
 */
export function shouldContinueBackgroundWait(userInterrupted: boolean, timedOut: boolean): boolean {
  return !userInterrupted && !timedOut;
}
