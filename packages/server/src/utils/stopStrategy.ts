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
 * Decide how the Stop button stops a running stream (Story 38.3 AC1).
 *
 *  - SDK engine that exposes `interrupt()` → `'interrupt'`: turn-only, the persistent
 *    query's generator/session stays alive so the conversation can continue.
 *  - CLI engine (PTY Ctrl+C runs off the abortController), OR an SDK engine not yet
 *    created (boot window, no interrupt capability) → `'abort'`: hard abort.
 *
 * Faithful to the inline guard `engineMode !== 'cli' && svc?.interrupt`.
 */
export function resolveStopStrategy(params: {
  engineMode: string | undefined;
  canInterrupt: boolean;
}): StopStrategy {
  return params.engineMode !== 'cli' && params.canInterrupt ? 'interrupt' : 'abort';
}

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
 * `hasNotifiableViewers` folds in `notificationService.shouldNotify(sockets.size)`.
 */
export function shouldNotifyComplete(userInterrupted: boolean, hasNotifiableViewers: boolean): boolean {
  return !userInterrupted && hasNotifiableViewers;
}

/**
 * Whether an error result while resuming should be converted to a thrown error and
 * retried. A user interrupt ALSO ends the turn with an error result, so it must not
 * be mistaken for a resume failure and retried — the user asked to stop.
 *
 * Faithful to `isError && isResumeAttempt && !aborted && !userInterrupted && !hasEmittedOutput`.
 */
export function shouldRetryResumeAfterError(params: {
  isError: boolean;
  isResumeAttempt: boolean;
  aborted: boolean;
  userInterrupted: boolean;
  hasEmittedOutput: boolean;
}): boolean {
  return (
    params.isError &&
    params.isResumeAttempt &&
    !params.aborted &&
    !params.userInterrupted &&
    !params.hasEmittedOutput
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
