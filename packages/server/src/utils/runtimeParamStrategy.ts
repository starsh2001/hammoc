/**
 * Story 38.4 — runtime parameter transition strategy.
 *
 * Classifies each mid-session parameter change as either injectable into the
 * LIVE persistent query via a runtime setter (no process restart, no ~3s
 * relaunch) or requiring a generator restart (a fresh query — the session /
 * conversation is preserved, only the underlying generation process restarts).
 *
 * The classification is the probe-confirmed GO/NO-GO verdict from
 * `scripts/probe-persistent-hooks.mjs runtime` (feedback_sdk_verify — measured,
 * not assumed):
 *
 *   · model          → runtime-inject  (Query.setModel — GO: the next turn's
 *                                        response reports the new model id)
 *   · permissionMode  → runtime-inject  (Query.setPermissionMode — GO, in place
 *                                        since Story 37.5; survives the
 *                                        persistent stream)
 *   · thinking        → runtime-inject  (Query.setMaxThinkingTokens — GO, but no
 *                                        caller changes it mid-turn today; the
 *                                        budget is derived at query creation from
 *                                        the model + showThinkingBlocks pref, so
 *                                        it stays a creation option — capability
 *                                        confirmed, wiring deferred)
 *   · effort          → restart         (the Query interface has NO setEffort —
 *                                        effort is a query() creation option only,
 *                                        so a change is inherently NO-GO for
 *                                        runtime injection and falls back to a
 *                                        generator restart)
 *
 * This is a PURE classifier (no SDK / socket dependency) so the "runtime inject
 * vs fallback" branch (AC3) is unit-testable without the pre-red websocket
 * harness. It is the SEAM the Story 38.5 residency path consumes: when a
 * retained live query exists across turns, a 'runtime-inject' param is applied
 * via its setter while a 'restart' param forces `createPersistentQuery`. Under
 * the current instance-per-turn production (Story 38.1), every send already
 * recreates the query, so 'restart' is the status quo and the turn-between
 * benefit of 'runtime-inject' only becomes observable once 38.5 keeps the
 * process resident — 38.4 leaves the seam, it does not implement residency.
 */

export type RuntimeParam = 'model' | 'permissionMode' | 'thinking' | 'effort';

export type RuntimeTransition = 'runtime-inject' | 'restart';

/**
 * How a mid-session change to `param` reaches the engine: injected into the live
 * query via its runtime setter, or applied by restarting the generator (new
 * query, session preserved). See the module doc for the probe verdict backing
 * each mapping.
 */
export function runtimeTransitionFor(param: RuntimeParam): RuntimeTransition {
  switch (param) {
    case 'model':
    case 'permissionMode':
    case 'thinking':
      return 'runtime-inject';
    case 'effort':
      return 'restart';
  }
}

/** True when `param` can be applied to a live query without a generator restart. */
export function canRuntimeInject(param: RuntimeParam): boolean {
  return runtimeTransitionFor(param) === 'runtime-inject';
}
