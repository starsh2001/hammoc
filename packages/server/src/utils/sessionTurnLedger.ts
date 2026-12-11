/**
 * Story 46.1: per-session LAST-TURN outcome ledger — the recording half of the
 * "session final state" foundation Epic 46's completion notifications build on.
 *
 * LAYER BOUNDARY — this ledger is a SERVER-side session observation mechanism,
 * fed by the turn-end chokepoints in websocket.ts (browser chat:send finally,
 * MCP spawn runPromise finally, chain drain finally, a runner resume turn's
 * finalizeStream). It is a SEPARATE machine
 * from the engine's own background-task tracking (backgroundTaskTracker /
 * backgroundTaskPoller): those live INSIDE one engine's turn and resolve off
 * that engine's own JSONL notifications, so a sibling session can never
 * register with them. The two mechanisms do not know about each other. Because
 * registration happens at the server chokepoints, any engine (Claude or Codex)
 * is recorded the moment its turn passes through — engine-agnostic by
 * construction.
 *
 * MEMORY-ONLY by design (Epic 46 hard constraint 4): if the server dies, the
 * worker engines it supervises die with it, so persisting this ledger would be
 * over-engineering. After a restart past sessions simply have no record —
 * consumers report that honestly as 'unknown' (46.2's note self-containment).
 */

export type SessionTurnOutcome = 'success' | 'error' | 'timeout' | 'aborted';

export interface SessionTurnRecord {
  sessionId: string;
  outcome: SessionTurnOutcome;
  /** Epoch ms, stamped AFTER the turn's JSONL flush (completeBufferAndBroadcast)
   *  — the settled probe compares transcript mtime against this, so a record
   *  written before the flush would mark the turn's own final write as
   *  "detached activity". */
  endedAt: number;
  /** Captured at record time — by the time a settled probe needs it, the
   *  turn-end finally has already deleted the sessionProjectMap entry. */
  projectSlug?: string;
  /** Last buffered stream error message, present when outcome is 'error'. */
  errorSummary?: string;
  /** The engine refused to start (its `startup_failure_reason`, e.g. a broken config
   * file) — `errorSummary` is then the engine's own explanation (RU-01.2.1 verify26 신규-B). */
  startupFailureReason?: string;
  /** The stream ended WITHOUT a turn-ending result (RU-14 10th pass — a
   * background-work hold that expired, or the engine dying mid-hold): the
   * turn's last reply is an intermediate one, not the answer. */
  unfinished?: boolean;
}

/**
 * Abort reasons that mean the USER (or a user-driven chain action) intended the
 * stop — the vocabulary the chain drain's cancel check already uses
 * (websocket.ts isChainCanceled). An aborted signal with any other reason is an
 * unexplained termination and classifies as 'error', not 'aborted'.
 */
const USER_ABORT_REASONS: ReadonlySet<unknown> = new Set([
  'user-abort',
  'chain-item-removed',
  'chain-cleared',
]);

/**
 * Classify how a turn ended from the signals the chokepoints already have.
 * Pure function — no state, no I/O.
 *
 * Priority: timedOut wins over everything. Story 38.7 implements the
 * inactivity timeout via interrupt(), so a timed-out turn can ALSO look
 * aborted/interrupted — but "timeout is a failure, interrupt is intent" is the
 * exact distinction that made timedOut a separate flag, so it must classify
 * first. User-intent stops (userInterrupted flag or a user-vocabulary abort
 * reason) come next; only then does sendSuccess count as success.
 */
export function classifyTurnOutcome(signals: {
  sendSuccess: boolean;
  userInterrupted: boolean;
  timedOut: boolean;
  aborted: boolean;
  abortReason?: unknown;
}): SessionTurnOutcome {
  if (signals.timedOut) return 'timeout';
  if (signals.userInterrupted || (signals.aborted && USER_ABORT_REASONS.has(signals.abortReason))) {
    return 'aborted';
  }
  if (signals.sendSuccess) return 'success';
  return 'error';
}

/** Memory-hygiene bound on the ledger Map — NOT a behavioral policy cap
 *  (Epic 46 hard constraint 2 forbids new spawn/chain-style limits; this only
 *  bounds internal bookkeeping growth). Oldest entry evicted past this size. */
const MAX_LEDGER_ENTRIES = 2000;

// Insertion order doubles as age order — see recordTurnOutcome's delete-then-set.
const ledger = new Map<string, SessionTurnRecord>();

/**
 * Record (overwrite) the last-turn outcome for a session. Delete-then-set:
 * re-setting an existing Map key does NOT refresh its insertion position, so a
 * plain set would leave a just-updated session looking oldest and eligible for
 * eviction. Deleting first makes insertion order equal recency order.
 */
export function recordTurnOutcome(record: SessionTurnRecord): void {
  ledger.delete(record.sessionId);
  ledger.set(record.sessionId, record);
  if (ledger.size > MAX_LEDGER_ENTRIES) {
    const oldest = ledger.keys().next().value;
    if (oldest !== undefined) ledger.delete(oldest);
  }
}

export function getTurnOutcome(sessionId: string): SessionTurnRecord | undefined {
  return ledger.get(sessionId);
}

/** The turns that ended at or after `sinceMs`, newest last. */
export function turnsEndedSince(sinceMs: number): SessionTurnRecord[] {
  return [...ledger.values()].filter((r) => r.endedAt >= sinceMs);
}

/** Test-only: wipe the ledger between cases. */
export function resetTurnLedger(): void {
  ledger.clear();
}
