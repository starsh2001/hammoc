/**
 * hookBridge — converts the SDK's first-class hook callbacks (delivered over the
 * control channel that the persistent stream keeps open, Epic 38) into
 * server-internal events plus a small in-memory ledger.
 *
 * Story 38.1 is OBSERVE-ONLY, plus Story 46.3's Stop-limited decide stage: every
 * callback still records + logs and returns a side-effect-free pass value, and
 * ONLY the main-thread Stop matcher — and only when a guard evaluator was
 * injected — may return the SDK's `{ decision: 'block', reason }` instead
 * (runtime honoring probe-verified: tests/integration/sdk-upstream-issues.md
 * §24). No guard injected ⇒ byte-identical observe-only behavior. The
 * completion verdict (Stop `background_tasks[]` as the single source of truth)
 * remains Story 38.2 and is untouched by the guard.
 *
 * Known limit (Story 46.3, GO path): the CLI engine also receives the hammocMcp
 * injection and can spawn sessions, but has no SDK hook channel — the
 * spawn-without-watch guard does not cover CLI-engine parents (the watches and
 * completion notes themselves are engine-agnostic and still work; only the
 * turn-end warning is absent there).
 *
 * Placed next to `streamCallbacks.ts` — the SDK-facing seam of the streaming
 * engine — and kept server-side because it depends on the SDK's hook types.
 */

import type {
  HookEvent,
  HookCallbackMatcher,
  HookInput,
  HookJSONOutput,
  PreCompactHookInput,
  StopHookInput,
  SubagentStopHookInput,
  TaskCreatedHookInput,
  TaskCompletedHookInput,
  BackgroundTaskSummary,
} from '@anthropic-ai/claude-agent-sdk';
import { createLogger } from '../utils/logger.js';
import { BoundedRing } from '../utils/boundedRing.js';

const log = createLogger('hookBridge');

/**
 * The minimal, stable ledger entry handed to Story 38.2. Intentionally a SUBSET
 * of the SDK `BackgroundTaskSummary` so 38.2 can widen it without a migration:
 * `{ id, type, status, description? }`. `type` is the friendly discriminant
 * ('shell' | 'subagent' | 'monitor' | 'workflow' | raw fallback).
 */
export interface BackgroundTaskLedgerEntry {
  id: string;
  type: string;
  status: string;
  description?: string;
}

/**
 * A single Stop-hook observation: the `background_tasks[]` snapshot at that Stop.
 * An EMPTY array means nothing is in flight — the "turn is really over" signal
 * that 38.2 will gate completion on (replacing the ack-marker + 45s-grace guess).
 */
export interface StopSnapshot {
  backgroundTasks: BackgroundTaskLedgerEntry[];
  /** `false` when `background_tasks[]` was empty/absent (= nothing in flight). */
  hadInFlight: boolean;
  /** `true` for a SubagentStop hook (auxiliary subagent-tracking signal, Task 4). */
  fromSubagent: boolean;
  /** Subagent type on SubagentStop (or main-thread `--agent` sessions). */
  agentType?: string;
}

export type InternalHookEvent =
  | { kind: 'task-created'; taskId: string; subject: string; description?: string }
  | { kind: 'task-completed'; taskId: string; subject: string; description?: string }
  | { kind: 'stop'; snapshot: StopSnapshot };

/**
 * Story 46.3 — the Stop guard's decide-stage input: the two `StopHookInput`
 * fields the guard consumes, promoted to a server-local shape so the evaluator
 * (websocket.ts) stays SDK-type-free. `stopHookActive` is the SDK's first-class
 * resume-loop signal (`true` on the Stop that follows a block — probe §24);
 * `hadInFlight` marks a Stop that is a 38.x background HOLD, not a turn end.
 * `session_crons` is deliberately NOT promoted: a scheduled wakeup does not
 * deliver spawn results, so the guard's premise is unaffected by it.
 */
export interface StopGuardInput {
  stopHookActive: boolean;
  hadInFlight: boolean;
}

/** `undefined` = pass (the overwhelmingly common case); block carries the model-facing reason. */
export type StopGuardDecision = { block: true; reason: string } | undefined;

/** Per-turn guard evaluator injected by chatService's stable delegator. */
export type StopGuardEvaluator = (input: StopGuardInput) => StopGuardDecision;

export class HookEventBridge {
  /**
   * Bounded-ledger capacity (Story 38.5 Task 6c). Both observation ledgers are
   * {@link BoundedRing}s of this size — a long-lived resident session overwrites
   * the oldest entries rather than growing without bound. The completion cursor
   * below is independent of these rings (counts + latest main Stop), so the
   * overwrite is judgment-safe. Declared first so the ring initializers below can
   * reference it.
   */
  private static readonly MAX_LEDGER = 200;

  /**
   * Observation ledgers as bounded rings (Story 38.5 Task 6c). Under turn-boundary
   * process residency these live for the whole session, so a proper ring keeps them
   * O(MAX_LEDGER) with O(1) pushes — no per-overflow `splice` re-index.
   */
  private readonly _taskEvents = new BoundedRing<InternalHookEvent>(HookEventBridge.MAX_LEDGER);
  private readonly _stopSnapshots = new BoundedRing<StopSnapshot>(HookEventBridge.MAX_LEDGER);
  private readonly listener?: (event: InternalHookEvent) => void;
  private readonly stopGuard?: StopGuardEvaluator;
  private readonly compactNotify?: (trigger: 'manual' | 'auto') => void;

  /**
   * Turn-completion cursor (Story 38.2). `_mainStopCount` counts MAIN-thread Stop
   * snapshots (`fromSubagent === false`) only — a SubagentStop must never be read
   * as the main turn ending (the `53fe5414` early-termination shape). `_latestMainStop`
   * holds the most recent one; `_mainStopConsumed` marks how many completion
   * judgment has already taken, so a later turn cannot reuse an earlier turn's
   * Stop (turn↔snapshot correlation). SubagentStop stays in `_stopSnapshots` for
   * observation but is invisible to this cursor.
   */
  private _mainStopCount = 0;
  private _mainStopConsumed = 0;
  private _latestMainStop: StopSnapshot | undefined;

  /**
   * @param listener optional in-process sink for converted events. Story 38.1
   *   wires none in production (log + ledger only); tests and 38.2 use it.
   * @param stopGuard optional Story 46.3 guard consulted ONLY on main-thread
   *   Stop, after observation. chatService passes a stable delegator that reads
   *   its per-turn slot (refreshed every send), so a turn without a guard
   *   evaluates to pass — absent entirely ⇒ observe-only, byte-identical.
   * @param compactNotify optional PreCompact begin signal. Same stable-delegator
   *   shape as stopGuard: chatService reads its per-turn slot, so the notification
   *   reaches the CURRENT turn's stream callbacks (→ `system:compact` phase 'start',
   *   the accurate "compacting now" indicator that replaces the client-side guess).
   */
  constructor(
    listener?: (event: InternalHookEvent) => void,
    stopGuard?: StopGuardEvaluator,
    compactNotify?: (trigger: 'manual' | 'auto') => void,
  ) {
    this.listener = listener;
    this.stopGuard = stopGuard;
    this.compactNotify = compactNotify;
  }

  /** Latest Stop snapshot — includes SubagentStop. For completion judgment use
   *  {@link consumeMainStopSnapshot} (main Stop only, turn-correlated). */
  get latestStopSnapshot(): StopSnapshot | undefined {
    return this._stopSnapshots.last;
  }

  get stopSnapshots(): readonly StopSnapshot[] {
    return this._stopSnapshots.toArray();
  }

  get taskEvents(): readonly InternalHookEvent[] {
    return this._taskEvents.toArray();
  }

  /**
   * True when a MAIN Stop snapshot has arrived that completion judgment has not
   * consumed yet — i.e. this turn's Stop is already in the ledger.
   */
  hasUnconsumedMainStop(): boolean {
    return this._mainStopCount > this._mainStopConsumed;
  }

  /**
   * Story 38.2 single completion source. Consume this turn's latest MAIN Stop
   * snapshot (`fromSubagent === false`) and mark all main Stops so far consumed,
   * so the next turn's result cannot reuse this one. Returns `undefined` when no
   * unconsumed main Stop has arrived yet (the caller applies a bounded micro-grace
   * — Stop reliably leads the result by ~2-5ms, probe-verified 2026-07-08, but it
   * is a control-channel/main-stream race).
   */
  consumeMainStopSnapshot(): StopSnapshot | undefined {
    if (this._mainStopCount === this._mainStopConsumed) return undefined;
    this._mainStopConsumed = this._mainStopCount;
    return this._latestMainStop;
  }

  /**
   * Align the completion cursor at TURN START: mark every main Stop recorded so
   * far as consumed. An ERROR result ends its turn without consuming its snapshot
   * (streamHandler.resolveInFlight returns early on isError), so on a resident
   * engine a leftover could otherwise be mis-consumed by the NEXT turn's result
   * when that result wins the Stop/result race — a stale `hadInFlight=true` there
   * would hold the new turn open forever. At send time the new turn has generated
   * nothing yet, so any unconsumed main Stop is stale by definition.
   */
  discardStaleMainStops(): void {
    this._mainStopConsumed = this._mainStopCount;
  }

  /**
   * Build the `Options.hooks` map for `query()`. Registers TaskCreated,
   * TaskCompleted and Stop (AC2), plus SubagentStop as the auxiliary
   * subagent-tracking signal observed by Task 4.
   */
  buildHooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    return {
      TaskCreated: [this.matcher((input) => {
        const i = input as TaskCreatedHookInput;
        this.record({ kind: 'task-created', taskId: i.task_id, subject: i.task_subject, description: i.task_description });
        log.debug(`hook TaskCreated: id=${i.task_id} subject="${i.task_subject}"`);
      })],
      // ⚠️ TaskCompleted does NOT fire for shell-type children (verified 2026-07-08).
      // Its ABSENCE must never be read as "task not complete" — completion is
      // decided by Stop's background_tasks[] emptying, not by this event. Registered
      // for observation only (subagent/teammate tasks may still emit it).
      TaskCompleted: [this.matcher((input) => {
        const i = input as TaskCompletedHookInput;
        this.record({ kind: 'task-completed', taskId: i.task_id, subject: i.task_subject, description: i.task_description });
        log.debug(`hook TaskCompleted: id=${i.task_id} subject="${i.task_subject}"`);
      })],
      // Story 46.3: main Stop is the ONLY matcher with a decide stage. A blocked
      // Stop is still fully observed first (snapshot recorded, `_mainStopCount`
      // advanced, `_latestMainStop` set) — after the model resumes, the SECOND
      // Stop overwrites `_latestMainStop`, and the result-time
      // `consumeMainStopSnapshot` reads that latest one, so the 38.2 completion
      // judgment stays coherent without suppressing anything (probe §24 observed
      // exactly this order: blocked Stop → resumed generation → second Stop → result).
      Stop: [this.matcher(
        (input) => this.handleStop(input as StopHookInput, false),
        (input) => this.decideStop(input as StopHookInput),
      )],
      // SubagentStop carries its own background_tasks[] + agent_type — the fallback
      // signal if Stop omits subagents from background_tasks[] (Task 4 NO-GO branch).
      // No decide stage: a subagent finishing is never the main turn ending (AC5).
      SubagentStop: [this.matcher((input) => this.handleStop(input as SubagentStopHookInput, true))],
      // PreCompact fires the moment compaction BEGINS (auto = context limit hit
      // mid-turn, manual = /compact) — the summarization work follows, and the
      // compact_boundary stream message only lands after it completes. Notifying
      // here is what lets the UI say "compacting" while it is actually happening
      // instead of guessing from silence.
      PreCompact: [this.matcher((input) => {
        const i = input as PreCompactHookInput;
        log.debug(`hook PreCompact: trigger=${i.trigger}`);
        this.compactNotify?.(i.trigger);
      })],
    };
  }

  /**
   * Wrap an observer into a HookCallbackMatcher whose callback returns a pass
   * value — plus, for the main Stop matcher only, a Story 46.3 decide stage that
   * runs AFTER observation and may return the SDK block contract instead.
   */
  private matcher(
    observe: (input: HookInput) => void,
    decide?: (input: HookInput) => StopGuardDecision,
  ): HookCallbackMatcher {
    return {
      hooks: [async (input: HookInput): Promise<HookJSONOutput> => {
        try {
          observe(input);
        } catch (err) {
          // Observation must never break the turn — swallow and log.
          log.warn(`hook observation error: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (decide) {
          try {
            const decision = decide(input);
            if (decision?.block) {
              log.info(`Stop guard BLOCK: ${decision.reason.slice(0, 160)}`);
              return { decision: 'block', reason: decision.reason };
            }
          } catch (err) {
            // The guard must never break the turn either — a broken guard passes.
            log.warn(`stop guard error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // Side-effect-free pass: no decision, no message, engine continues.
        return {};
      }],
    };
  }

  /** Story 46.3: promote the SDK Stop input to the guard's server-local shape and consult it. */
  private decideStop(input: StopHookInput): StopGuardDecision {
    if (!this.stopGuard) return undefined;
    return this.stopGuard({
      stopHookActive: input.stop_hook_active === true,
      hadInFlight: (input.background_tasks ?? []).length > 0,
    });
  }

  private handleStop(input: StopHookInput | SubagentStopHookInput, fromSubagent: boolean): void {
    const backgroundTasks = toLedger(input.background_tasks);
    const snapshot: StopSnapshot = {
      backgroundTasks,
      hadInFlight: backgroundTasks.length > 0,
      fromSubagent,
      agentType: (input as SubagentStopHookInput).agent_type,
    };
    this._stopSnapshots.push(snapshot);
    // Advance the main-Stop completion cursor only for main-thread Stops — a
    // SubagentStop finishing must not read as the main turn ending.
    if (!fromSubagent) {
      this._mainStopCount++;
      this._latestMainStop = snapshot;
    }
    const detail = backgroundTasks.length > 0
      ? `[${backgroundTasks.map((t) => `${t.type}:${t.id}`).join(', ')}]`
      : '(empty → nothing in flight)';
    log.debug(`hook Stop${fromSubagent ? '(subagent)' : ''}: background_tasks=${backgroundTasks.length} ${detail}`);
    this.emit({ kind: 'stop', snapshot });
  }

  private record(event: InternalHookEvent): void {
    this._taskEvents.push(event);
    this.emit(event);
  }

  private emit(event: InternalHookEvent): void {
    this.listener?.(event);
  }
}

function toLedger(tasks?: BackgroundTaskSummary[]): BackgroundTaskLedgerEntry[] {
  return (tasks ?? []).map((t) => ({
    id: t.id,
    type: t.type,
    status: t.status,
    description: t.description,
  }));
}
