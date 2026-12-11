/**
 * Shared session-ownership ledger + admission judgment (Story 52.2, AC3/AC9).
 *
 * 52.1 kept the ownership lock as a per-runner private Set, which cannot
 * answer "is this session owned by ANY instance tree?" — the question the
 * contract's ② boundary judgment (immediate failure on loading an owned
 * session) needs. This module promotes the lock to a module-shared ledger:
 * the SINGLE SOURCE of session-ownership truth across runner instances.
 *
 * Scope pins (SM Decisions 1/6):
 *  - The ledger itself is memory-only. RU-14 8th pass: its RUNNER-owned
 *    entries are mirrored to disk by lockTable.ts (a subscriber) and
 *    re-registered at restore — the resume replay alone left a stopped
 *    instance's sessions unlocked from the restart until its resume.
 *  - The owner identifier is the TOP-LEVEL instance (tree = one instance at
 *    this story; Story 52.3 layers sub-instance trees onto the same owner
 *    identity without changing this module's key).
 *  - Session ids are globally unique (UUIDs), so the ledger key is the
 *    session id alone.
 */
import { SCRIPT_RUNNER_ERRORS, type ScriptRunnerErrorCode } from './errors.js';

/**
 * Kinds of MACHINE input knocking on a session (ISSUE-161 — a person's input
 * is never judged here; it takes turns with the runner instead):
 *  - 'turn'    — a new conversation turn (chain drain of a machine item, MCP
 *                chain push / snippet inject, schedule…)
 *  - 'approval-response' — the answer to a pending approval/question request
 */
export type SessionInputKind = 'turn' | 'approval-response';

/**
 * Per-owner state the judgment consults — implemented by the runner, which
 * stays the single authority over its own pause/approval state.
 */
export interface SessionOwnerHooks {
  /** The pending approval/question request awaiting its one response on this
   * session, if any (contract ③). */
  pendingRequestId(sessionId: string): string | undefined;
  /** Optional multi-request form of contract ③ (2026-10 unattended-mode
   * change): a runner turn can park several approval requests at once
   * (parallel tool calls), and the single-id hook above can only answer for
   * the latest. When present, the judgment consults THIS instead. */
  isPendingRequest?(sessionId: string, requestId: string): boolean;
}

/** Ownership entry: which top-level instance tree holds the session. */
export interface SessionOwner {
  instanceId: string;
  projectSlug: string;
  /** Human-facing instance name for denial messages (Story 53.1, SM Decision 2
   * — e.g. "my-script #3"). Absent when unresolvable (a child runner cannot
   * read its ROOT's display name from its own meta); consumers fall back to
   * instanceId. */
  displayName?: string;
  hooks: SessionOwnerHooks;
  /** The tree MEMBER that acquired the session (RU-14 6th-pass): the entry
   * is registered under the root's `instanceId`, but only this member may
   * re-take or release it — another member of the same tree holding the
   * session is a conflict like another tree. Absent = not a runner member. */
  memberInstanceId?: string;
}

export interface SessionInputArgs {
  sessionId: string;
  kind: SessionInputKind;
  /** For 'approval-response': the id of the request being answered. */
  requestId?: string;
}

export type SessionInputVerdict =
  | { allowed: true }
  | { allowed: false; code: ScriptRunnerErrorCode; reason: string };

/**
 * Ownership-change notification (Story 53.2, Task 1.1). Carries identification
 * fields ONLY — never the owner's hooks. `owner: null` = release. projectSlug
 * is lifted from the ledger entry being acquired/released so release
 * notifications (owner=null) can still be scoped to a project room.
 */
export interface SessionOwnershipChange {
  sessionId: string;
  projectSlug: string;
  owner: { instanceId: string; displayName?: string } | null;
  /** RU-14.2 v2 #1: the entry was dropped from memory only (a project
   * unload), not handed back — the holder still holds it on disk, so state
   * persisted from the ledger must not follow. Absent = a real change. */
  forgotten?: true;
}

export type SessionOwnershipListener = (change: SessionOwnershipChange) => void;

export class SessionOwnershipLedger {
  private owners = new Map<string, SessionOwner>();
  /** Observation-only subscribers (Story 53.2). Empty by default — with no
   * listener registered the ledger behaves exactly as before. */
  private listeners = new Set<SessionOwnershipListener>();
  /** In-flight turns per session — the observation window the unowned-load
   * path waits on (Story 52.2 Task 4.3). Fed by runner-fired turns AND, since
   * Story 53.1, by the real server's active-stream lifecycle (every stream
   * registers on its real session id and settles at stream cleanup). */
  private turns = new Map<string, Set<Promise<unknown>>>();

  /** Subscribe to ownership changes (acquire / individual release / batch
   * release — one notification per session). Observation only: listener
   * exceptions are isolated and never propagate into ledger behavior, so the
   * observation surface cannot break enforcement. Returns an unsubscriber. */
  subscribe(listener: SessionOwnershipListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(change: SessionOwnershipChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // Listener faults stay on the observation side (Story 53.2, Task 1.1).
      }
    }
  }

  /** Take (or re-take on replay) ownership. Latest owner wins — the replay
   * path trusts the checkpoint's session ledger and never re-judges. */
  own(sessionId: string, owner: SessionOwner): void {
    this.owners.set(sessionId, owner);
    this.notify({
      sessionId,
      projectSlug: owner.projectSlug,
      owner: {
        instanceId: owner.instanceId,
        ...(owner.displayName !== undefined ? { displayName: owner.displayName } : {}),
      },
    });
  }

  /** Individual hand-back (explicit release — distinct from the end-of-
   * instance batch). Returns false when the session was not owned. */
  release(sessionId: string): boolean {
    const owner = this.owners.get(sessionId);
    const deleted = this.owners.delete(sessionId);
    if (deleted && owner) {
      this.notify({ sessionId, projectSlug: owner.projectSlug, owner: null });
    }
    return deleted;
  }

  /** Drop an entry from memory WITHOUT handing it back (RU-14.2 v2 #1 — a
   * project unload before its records load again from disk). Observers still
   * see the session go unowned; the notification is marked `forgotten` so the
   * persisted lock table keeps the lock the reload re-registers. */
  forget(sessionId: string): boolean {
    const owner = this.owners.get(sessionId);
    if (!owner) return false;
    this.owners.delete(sessionId);
    this.notify({ sessionId, projectSlug: owner.projectSlug, owner: null, forgotten: true });
    return true;
  }

  /** One-batch release at instance end. Sessions already individually
   * released are gone from the ledger, so they cannot double-release. */
  releaseAllOwnedBy(instanceId: string): string[] {
    const released: string[] = [];
    for (const [sessionId, owner] of this.owners) {
      if (owner.instanceId === instanceId) {
        this.owners.delete(sessionId);
        released.push(sessionId);
        this.notify({ sessionId, projectSlug: owner.projectSlug, owner: null });
      }
    }
    return released;
  }

  ownerOf(sessionId: string): SessionOwner | undefined {
    return this.owners.get(sessionId);
  }

  isOwned(sessionId: string): boolean {
    return this.owners.has(sessionId);
  }

  sessionsOwnedBy(instanceId: string): string[] {
    const out: string[] = [];
    for (const [sessionId, owner] of this.owners) {
      if (owner.instanceId === instanceId) out.push(sessionId);
    }
    return out;
  }

  /** Read-only enumeration of a project's owned sessions (Story 53.3, Task
   * 1.2). Identification fields ONLY — hooks never leave the ledger through
   * this surface. */
  entriesForProject(
    projectSlug: string,
  ): Array<{ sessionId: string; owner: { instanceId: string; projectSlug: string; displayName?: string } }> {
    const out: Array<{ sessionId: string; owner: { instanceId: string; projectSlug: string; displayName?: string } }> = [];
    for (const [sessionId, owner] of this.owners) {
      if (owner.projectSlug === projectSlug) {
        out.push({
          sessionId,
          owner: {
            instanceId: owner.instanceId,
            projectSlug: owner.projectSlug,
            ...(owner.displayName !== undefined ? { displayName: owner.displayName } : {}),
          },
        });
      }
    }
    return out;
  }

  /** Register an in-flight turn on a session (runner-fired or a real stream
   * of any origin); auto-deregisters on settle. */
  noteTurn(sessionId: string, turn: Promise<unknown>): void {
    let set = this.turns.get(sessionId);
    if (!set) {
      set = new Set();
      this.turns.set(sessionId, set);
    }
    const tracked = turn.catch(() => undefined);
    set.add(tracked);
    void tracked.finally(() => {
      set.delete(tracked);
      if (set.size === 0) this.turns.delete(sessionId);
    });
  }

  inFlightTurns(sessionId: string): number {
    return this.turns.get(sessionId)?.size ?? 0;
  }

  /** Wait until no turn is in flight on the session (contract ② — the
   * unowned-load path drains the in-progress turn, then acquires). */
  async waitForIdle(sessionId: string): Promise<void> {
    for (;;) {
      const set = this.turns.get(sessionId);
      if (!set || set.size === 0) return;
      await Promise.allSettled([...set]);
    }
  }

  /** See judgeSessionInput. */
  judge(input: SessionInputArgs): SessionInputVerdict {
    const owner = this.owners.get(input.sessionId);
    if (!owner) return { allowed: true }; // unowned sessions are free
    if (input.kind === 'approval-response' && input.requestId !== undefined) {
      // Contract ③: exactly the response to a pending request is allowed.
      // Allowing it does NOT unlock the session — the caller clears the wait
      // state, after which the next response is blocked again. The multi-
      // request hook (2026-10) wins when the owner provides it; the single-id
      // hook stays for stand-in owners (registry restore, harness).
      const pending = owner.hooks.isPendingRequest
        ? owner.hooks.isPendingRequest(input.sessionId, input.requestId)
        : owner.hooks.pendingRequestId(input.sessionId) === input.requestId;
      if (pending) return { allowed: true };
    }
    return {
      allowed: false,
      code: SCRIPT_RUNNER_ERRORS.SESSION_LOCKED,
      reason: 'session is held by a script instance',
    };
  }
}

/** The module-shared default ledger — production single source. Tests may
 * inject their own ledger per scenario via ScriptRunnerOptions. */
export const sharedSessionOwnershipLedger = new SessionOwnershipLedger();

/**
 * The MACHINE-input admission judgment (Story 52.2, AC9; narrowed by
 * ISSUE-161).
 *
 * Input: the target session id + what kind of input is knocking ('turn' — a
 * new conversation turn; 'approval-response' — the answer to a pending
 * approval/question, with the request id it answers). Output: allowed, or
 * denied with the defined error code and a human-readable reason.
 *
 * Semantics enforced here (single source — the runner supplies state, this
 * function decides):
 *  - Unowned session → always allowed.
 *  - Owned session → denied, EXCEPT the one response to a pending
 *    approval/question request (contract ③).
 *
 * Consumers: none in production since Story 59.4 — the machine-fired entry
 * points (chain drain, MCP chain push / snippet inject, schedule firing) now
 * judge by the run's own-input mark and record other inputs as interjections,
 * like a person's input since ISSUE-161 / Story 59.2. Kept as the ledger's
 * contract-③ statement (its tests). Guards that ask "is this session held
 * by a runner at all" (the MCP runner-spawn guard) ask the ledger directly.
 */
export function judgeSessionInput(
  input: SessionInputArgs,
  ledger: SessionOwnershipLedger = sharedSessionOwnershipLedger,
): SessionInputVerdict {
  return ledger.judge(input);
}
