/**
 * Story 38.7 — pure decision helpers for turn-flow residency ACTIVATION.
 *
 * Story 38.5 delivered the resident-engine registry + resource policy as a "ready
 * seam" but never wired it into the turn flow (`chat:send` still re-spawned an
 * engine every turn). This story turns it on. The two branch decisions that gate
 * activation — "reuse the live resident engine vs create a fresh one" and "register
 * a freshly-created engine as resident now vs at re-key" — are kept PURE here so
 * they can be unit-tested WITHOUT the (pre-red) websocket socket harness, exactly
 * as Story 38.3 (stopStrategy.ts) and 38.4 (runtimeParamStrategy.ts) did for their
 * own branch logic. The stateful wiring that consumes these verdicts lives in
 * handlers/websocket.ts; the engine lifecycle lives in
 * services/engineResidencyRegistry.ts.
 */

/**
 * Whether `handleChatSend` should REUSE the live resident engine for this session
 * instead of creating (and ~3s re-spawning) a fresh one.
 *
 * Reuse only when ALL hold:
 *  - `hasLiveResident` — the registry returned a live engine for this session
 *    (a crashed/dead one was already dropped by `registry.get`, so a hit means live).
 *  - not CLI — residency is SDK-engine-only (the CLI PTY lifecycle is untouched;
 *    a CLI engine never registers, so this is a belt-and-suspenders guard).
 *  - not a fork — `forkSession` is a query() CREATION option (no live-query setter,
 *    38.5 probe), so a fork is inherently a NEW query for a NEW session; it must not
 *    ride the original session's resident engine.
 *  - not a branch/rewind — `resumeSessionAt` (conversation branching) and
 *    `rewindToMessageUuid` (inline rewind-before-send) are likewise query() CREATION
 *    options applied only when the persistent query is first built. Reusing a live
 *    query would silently ignore them, so force a fresh (registry-replacing) query.
 *
 * Note there is no separate `isResuming` input: a resume whose target is already
 * resident simply continues on that live engine (the `resume` option is only needed
 * to rebuild a NON-resident session from JSONL), so `hasLiveResident` already
 * captures it. A resume that also branches/rewinds is caught by `isBranchOrRewind`.
 */
export function shouldReuseResidentEngine(params: {
  hasLiveResident: boolean;
  engineMode: string | undefined;
  isFork: boolean;
  isBranchOrRewind: boolean;
}): boolean {
  return (
    params.hasLiveResident &&
    params.engineMode !== 'cli' &&
    !params.isFork &&
    !params.isBranchOrRewind
  );
}

/**
 * Whether a FRESHLY-CREATED engine should be registered as resident immediately at
 * creation (before the send) rather than deferred.
 *
 * Registering before the send is what makes the engine `resident` so its callback
 * path SKIPS the turn-end `close()` and the process survives into the next turn.
 *
 *  - SDK only — the CLI engine has no residency hooks (`register` is a feature-detect
 *    no-op anyway; this keeps the caller from even trying).
 *  - not a fork — a fork's final sessionId is unknown until the SDK assigns it, and
 *    registering under the ORIGINAL session key at creation would clobber the
 *    original's resident entry. A fork is therefore registered under its assigned id
 *    at re-key time instead (see the websocket re-key mirror), not here.
 */
export function shouldRegisterOnCreate(params: {
  engineMode: string | undefined;
  isFork: boolean;
}): boolean {
  return params.engineMode === 'sdk' && !params.isFork;
}
