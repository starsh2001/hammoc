/**
 * hookBridge — converts the SDK's first-class hook callbacks (delivered over the
 * control channel that the persistent stream keeps open, Epic 38) into
 * server-internal events plus a small in-memory ledger.
 *
 * Story 38.1 is OBSERVE-ONLY. These callbacks make NO decisions — the completion
 * verdict (Stop `background_tasks[]` as the single source of truth) is Story 38.2.
 * Here we only record + log, and each callback returns a side-effect-free pass
 * value so the engine proceeds exactly as before (regression-0, no wire change).
 *
 * Placed next to `streamCallbacks.ts` — the SDK-facing seam of the streaming
 * engine — and kept server-side because it depends on the SDK's hook types.
 */

import type {
  HookEvent,
  HookCallbackMatcher,
  HookInput,
  HookJSONOutput,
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
   */
  constructor(listener?: (event: InternalHookEvent) => void) {
    this.listener = listener;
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
      Stop: [this.matcher((input) => this.handleStop(input as StopHookInput, false))],
      // SubagentStop carries its own background_tasks[] + agent_type — the fallback
      // signal if Stop omits subagents from background_tasks[] (Task 4 NO-GO branch).
      SubagentStop: [this.matcher((input) => this.handleStop(input as SubagentStopHookInput, true))],
    };
  }

  /** Wrap an observer into a HookCallbackMatcher whose callback returns a pass value. */
  private matcher(observe: (input: HookInput) => void): HookCallbackMatcher {
    return {
      hooks: [async (input: HookInput): Promise<HookJSONOutput> => {
        try {
          observe(input);
        } catch (err) {
          // Observation must never break the turn — swallow and log.
          log.warn(`hook observation error: ${err instanceof Error ? err.message : String(err)}`);
        }
        // Side-effect-free pass: no decision, no message, engine continues.
        return {};
      }],
    };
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
