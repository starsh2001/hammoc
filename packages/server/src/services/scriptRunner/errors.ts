/**
 * Defined errors for the HammocScript runner (Story 52.1, AC4).
 *
 * Contract ⓐ-2: prompt()/engine failures reject into the script as DEFINED
 * errors (code + message). A script that catches them continues (`on_fail:
 * continue`); an uncaught one pauses the instance in error-pause — the noisy
 * default. Codes cross the IPC bridge so the script can branch on them.
 */

export const SCRIPT_RUNNER_ERRORS = {
  /** Engine reported a failure for a turn (send rejected, result error, …). */
  ENGINE_ERROR: 'SCRIPT_RUNNER_ENGINE_ERROR',
  /** The engine may have TAKEN the prompt but the adapter could not confirm
   * delivery (a codex spawn whose real thread id never surfaced within the
   * wait bound — the detached turn may still be running). NOT a
   * pre-acceptance failure: non-delivery is not a fact, so auto-resending
   * risks running the same prompt twice. Host-side (the SESSION_STILL_ACTIVE
   * family): the instance error-pauses — never delivered to the script,
   * never recorded as the call's failure. With no session id on record the
   * intent CANNOT be judged on resume (RU-14 verify #2): resuming re-runs it
   * fresh, i.e. the resend happens only behind the human's explicit resume,
   * and the pause message says exactly that. */
  ENGINE_DELIVERY_UNKNOWN: 'SCRIPT_RUNNER_ENGINE_DELIVERY_UNKNOWN',
  /** The server's shutdown (a signal, the in-app restart or update) closed
   * the engine while the turn was running — it ended without a result
   * because the process is exiting, not because the engine failed (RU-02 v2
   * verify12 신규-B). Host-side: the instance stops as the restart's restore
   * would leave it ("interrupted by process exit"), the call stays pending
   * and the resume judges it — never delivered to the script, never recorded
   * as the call's failure, never resent. */
  SERVER_CLOSING: 'SCRIPT_RUNNER_SERVER_CLOSING',
  /** The turn was stopped from its conversation — the session's Stop route
   * (the chat Stop button, `hammoc_session_stop`) ended it before it
   * answered (2026-10-11). Not an engine fault, and never resent: whatever
   * reply it left is not an answer. Delivered like ENGINE_ERROR (caught =
   * continue, uncaught = error-pause); a resume judges the call again, which
   * continues it in the same session (ladder ②). */
  TURN_STOPPED: 'SCRIPT_RUNNER_TURN_STOPPED',
  /** User input rejected while the instance holds the session (ownership lock). */
  SESSION_LOCKED: 'SCRIPT_RUNNER_SESSION_LOCKED',
  /** session({ id/name }) targeted a session some instance tree owns (own tree
   * included) — immediate failure, no waiting (contract ② deadlock guard). */
  SESSION_OWNED: 'SCRIPT_RUNNER_SESSION_OWNED',
  /** The handle's session was released (by the script or the user) — a dead
   * handle fails noisily instead of silently polluting the session. */
  SESSION_RELEASED: 'SCRIPT_RUNNER_SESSION_RELEASED',
  /** A second prompt() overlapped an in-flight one on the same session —
   * one concurrent writer per session (contract ②). */
  CONCURRENT_WRITER: 'SCRIPT_RUNNER_CONCURRENT_WRITER',
  /** session({ name }) with a name the project's named-session store doesn't know. */
  UNKNOWN_SESSION_NAME: 'SCRIPT_RUNNER_UNKNOWN_SESSION_NAME',
  /** session({ id }) (or a name resolving to an id) that the injected load-
   * target check rejects — no such session, or one of ANOTHER project
   * (Story 54.1, AC4): loading it would lock that project's session. */
  UNKNOWN_SESSION_ID: 'SCRIPT_RUNNER_UNKNOWN_SESSION_ID',
  /** parallel() wait-all aggregate — at least one branch failed after all settled. */
  PARALLEL_BRANCH_FAILURE: 'SCRIPT_RUNNER_PARALLEL_BRANCH_FAILURE',
  /** A NEW call issued on a parallel branch after that parallel settled —
   * work the branch launched and did not await (RU-14 8th pass, owner
   * decision). A branch's calls are its timeline: once it returned, nothing
   * of it may still drive sessions the replay cannot account for. Replays
   * of calls recorded while the branch was live are unaffected. */
  BRANCH_ENDED: 'SCRIPT_RUNNER_BRANCH_ENDED',
  /** A saved-script argument holds a value outside plain JSON data (function/
   * closure, session handle, symbol, bigint, cycle, …) — rejected at CALL time
   * in the container, before any IPC, so the channel's silent JSON drop can
   * never happen (Story 52.3, contract §직렬화 경계). */
  NONSERIALIZABLE_ARGUMENT: 'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT',
  /** run(name) with a name the injected script resolver doesn't know (the
   * product name→source policy is Story 54.2's scriptAssetService). */
  UNKNOWN_SCRIPT_NAME: 'SCRIPT_RUNNER_UNKNOWN_SCRIPT_NAME',
  /** Spawning a child would exceed MAX_CHILD_INSTANCE_DEPTH (policy.ts) —
   * the runaway-recursion guard (ISSUE-143). */
  CHILD_DEPTH_EXCEEDED: 'SCRIPT_RUNNER_CHILD_DEPTH_EXCEEDED',
  /** A launch would exceed MAX_LIVE_CONTAINERS (policy.ts) — the server-wide
   * container cap; refused, never queued (RU-14 7th-pass #6). Guards BOTH
   * the run() child path and root launches (start/resume — SR-B #8: MCP/hub
   * spawns are parentless roots and a root fan-out exhausts the host the
   * same way). */
  CHILD_CAPACITY_EXCEEDED: 'SCRIPT_RUNNER_CHILD_CAPACITY_EXCEEDED',
  /** The awaited child instance was aborted by the USER — the only way a
   * child's end rejects the parent's call (a child error-pause keeps the
   * parent waiting; contract ⑤ / Story 52.3 SM Decision 5). */
  CHILD_ABORTED: 'SCRIPT_RUNNER_CHILD_ABORTED',
  /** session({ fork }) on an engine without forkSession — explicit
   * non-support instead of silent misbehavior. */
  FORK_UNSUPPORTED: 'SCRIPT_RUNNER_FORK_UNSUPPORTED',
  /** readProjectFile without an injected project root — the runner is not
   * wired to a real project filesystem yet (Story 52.4 stand-in, the 52.2
   * ledger / 52.3 resolver precedent), so the missing wiring is an explicit
   * non-target instead of a guessed cwd. */
  PROJECT_ROOT_UNAVAILABLE: 'SCRIPT_RUNNER_PROJECT_ROOT_UNAVAILABLE',
  /** readProjectFile target escapes the project root (absolute path or `..`
   * traversal — judged after normalization). Read-only AND root-bounded is
   * the contract ⓐ-3 admission condition. */
  PROJECT_FILE_OUTSIDE_ROOT: 'SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT',
  /** readProjectFile target exceeds PROJECT_FILE_MAX_BYTES (policy.ts).
   * NO truncation — a silently clipped read is the same silent-corruption
   * family as partial serialization (Story 52.4, SM Decision 3). */
  PROJECT_FILE_TOO_LARGE: 'SCRIPT_RUNNER_PROJECT_FILE_TOO_LARGE',
  /** The instance's readProjectFile budget (policy.ts — read count or total
   * recorded bytes) is exhausted. Every read records the WHOLE content into
   * the checkpoint, so an unbounded polling loop would grow it without limit
   * (RU-14 2nd-pass #15). */
  PROJECT_FILE_BUDGET_EXCEEDED: 'SCRIPT_RUNNER_PROJECT_FILE_BUDGET_EXCEEDED',
  /** readProjectFile could not read the target (missing file, permissions…). */
  PROJECT_FILE_READ_FAILED: 'SCRIPT_RUNNER_PROJECT_FILE_READ_FAILED',
  /** The instance's total-call budget (policy.ts) is exhausted — every
   * further prompt() rejects with this (caught = continue, uncaught =
   * error-pause; contract §동시성 계약 separate axis ⑴). */
  TOTAL_CALL_BUDGET_EXCEEDED: 'SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED',
  /** The target session's engine provider is outside the runner's recovery
   * support (Story 52.5, AC5 — provider guard). Driving or judging such a
   * session (e.g. a Claude transcript judge over a Codex session) would be
   * silent misbehavior; the guard makes it a defined immediate failure
   * ("이 엔진 세션은 복구 지원 밖" — the Epic 50 Codex non-target precedent). */
  UNSUPPORTED_ENGINE_SESSION: 'SCRIPT_RUNNER_UNSUPPORTED_ENGINE_SESSION',
  /** Recovery judgment could not be made (transcript unreadable, unknown
   * format, evidence exhausted — Story 52.5, AC6). DISTINCT from "no record
   * in the transcript" (that is grounded evidence for ladder ① resend): here
   * there is NO ground to act on, so guessing forward is forbidden. ⓐ-2
   * model: a script that catches this continues; uncaught (the default) the
   * instance stops in error-pause with the reason recorded. */
  JUDGMENT_INDETERMINATE: 'SCRIPT_RUNNER_JUDGMENT_INDETERMINATE',
  /** The session's transcript is still being written by something else (a
   * turn a crashed server left running) — no safe judgment yet (RU-14 7th
   * pass). A transient host-side condition: the runner error-pauses instead
   * of handing it to the script as a call failure. */
  SESSION_STILL_ACTIVE: 'SCRIPT_RUNNER_SESSION_STILL_ACTIVE',
  /** Script execution is not supported in this environment: the capability
   * isolation (isolated-vm + the async-lowering transform — optional
   * dependencies) cannot load here (Story 54.4, AC4). Fail-closed — start,
   * resume, child spawn and dry run are refused BEFORE any state change;
   * there is no fallback to an unisolated container. The reason comes from
   * the availability readout (isolationAvailability.ts). Defense path: a
   * container that still fails to load them after a positive readout ends
   * its script with this code — the instance, already launched, error-pauses. */
  ISOLATION_UNAVAILABLE: 'SCRIPT_RUNNER_ISOLATION_UNAVAILABLE',
  /** Runtime string code generation (eval / the Function constructor family)
   * inside a script — refused as a defined error: code created at run time
   * is not seen by the async lowering, so its awaits would resume outside
   * the logical-path carrier and break replay identity (RU-14 12th pass). */
  CODE_GENERATION_UNAVAILABLE: 'SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE',
  /** Illegal lifecycle transition or operation in the wrong state. */
  INVALID_STATE: 'SCRIPT_RUNNER_INVALID_STATE',
  /** Checkpoint on disk is unreadable or from a newer format version. */
  CHECKPOINT_FORMAT: 'SCRIPT_RUNNER_CHECKPOINT_FORMAT',
  /** A checkpoint append failed (disk full, a file held by an indexer/
   * antivirus on Windows) — HOST-side state, never the call's outcome
   * (RU-14 10th pass): the instance error-pauses instead of handing the
   * script a failure for a call that may have succeeded. */
  CHECKPOINT_WRITE_FAILED: 'SCRIPT_RUNNER_CHECKPOINT_WRITE_FAILED',
} as const;

export type ScriptRunnerErrorCode =
  (typeof SCRIPT_RUNNER_ERRORS)[keyof typeof SCRIPT_RUNNER_ERRORS];

/**
 * Machine-readable reason of an INVALID_STATE refusal a PERSON can reach
 * through the runner screens (RU-15.1 v2 verify13 신규-A). The English
 * message stays the log's and the MCP tools' text; the REST controller picks
 * the person's localized wording from this reason, never from the message.
 */
export type ScriptRunnerRefusal =
  | { reason: 'not-restore-failure' }
  | { reason: 'not-pausable'; state: string }
  | { reason: 'not-resumable'; state: string }
  | { reason: 'edited-resume-not-stopped'; state: string }
  | { reason: 'session-not-held' }
  | { reason: 'child-not-deletable' }
  | { reason: 'tree-not-ended' };

export class ScriptRunnerError extends Error {
  readonly code: ScriptRunnerErrorCode;
  readonly refusal?: ScriptRunnerRefusal;

  constructor(code: ScriptRunnerErrorCode, message: string, refusal?: ScriptRunnerRefusal) {
    super(message);
    this.name = 'ScriptRunnerError';
    this.code = code;
    if (refusal !== undefined) this.refusal = refusal;
  }
}

/** Normalize an arbitrary thrown value into a defined runner error. */
export function toScriptRunnerError(
  err: unknown,
  fallbackCode: ScriptRunnerErrorCode = SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
): ScriptRunnerError {
  if (err instanceof ScriptRunnerError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ScriptRunnerError(fallbackCode, message);
}
