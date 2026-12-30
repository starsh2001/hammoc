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
import type { QueryCreationParams } from '../services/chatEngine.js';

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
 *  - creation parameters unchanged — effort and the thinking configuration are
 *    likewise baked into the query at creation (the Query interface has no setter for
 *    effort; see runtimeParamStrategy), so a turn asking for different values than the
 *    live query was built with must get a fresh query or it silently runs on the old
 *    ones (RU-02 v2 #3 — a viewed session is never idle-swept, so "applied at the next
 *    re-spawn" could mean never). See {@link sameQueryCreationParams}.
 *
 *  - credential unchanged — an engine registered before the on-disk credential changed owner
 *    holds the previous account's token in process memory (SR-A v2 #4); a turn on it would
 *    run, and bill, as that account.
 *
 *  - same project — an engine keeps the transcript path of the folder it started in, so one
 *    registered for another project (left bound to the old place by a move made outside
 *    Hammoc — RU-09.1.1 v2 #54) would write this turn into that project's records.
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
  creationParamsChanged: boolean;
  credentialChanged?: boolean;
  projectChanged?: boolean;
  /** ISSUE-192: a restart of this conversation's engine was asked for while it was busy. */
  restartRequested?: boolean;
}): boolean {
  return (
    params.hasLiveResident &&
    params.engineMode !== 'cli' &&
    !params.isFork &&
    !params.isBranchOrRewind &&
    !params.creationParamsChanged &&
    !params.credentialChanged &&
    !params.projectChanged &&
    !params.restartRequested
  );
}

/**
 * Whether two sets of creation-only turn parameters ask for the same query. Absent and
 * `undefined` are the same request (the engine default); the thinking configuration is
 * compared by value, the removed tools as a set (absent = none removed — RU-14.3 v2 #10: an
 * unattended query's engine has no shell tools, and a person's later turn on that session
 * must not inherit the gap).
 */
export function sameQueryCreationParams(a: QueryCreationParams, b: QueryCreationParams): boolean {
  const toolSet = (p: QueryCreationParams) => JSON.stringify([...new Set(p.disallowedTools ?? [])].sort());
  return (a.effort ?? null) === (b.effort ?? null)
    && (a.maxThinkingTokens ?? null) === (b.maxThinkingTokens ?? null)
    && JSON.stringify(a.thinking ?? null) === JSON.stringify(b.thinking ?? null)
    && toolSet(a) === toolSet(b);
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
