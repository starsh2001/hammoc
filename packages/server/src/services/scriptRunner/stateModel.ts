/**
 * Instance state model (Story 52.1, AC4).
 *
 * Six public states — running, paused, error-paused, awaiting-children,
 * completed, aborted — plus the pre-lifecycle 'created' an instance sits in
 * between registration and its first start. Transitions are enforced through
 * assertTransition; anything not in the table is a defined INVALID_STATE
 * error, never a silent no-op.
 */
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';

export const INSTANCE_STATES = [
  'running',
  'paused',
  'error-paused',
  'awaiting-children',
  'completed',
  'aborted',
] as const;

export type InstanceState = (typeof INSTANCE_STATES)[number];

/** 'created' = registered but never started. Not part of the six-state public model. */
export type LifecycleState = 'created' | InstanceState;

/**
 * Transition table.
 *
 * 'awaiting-children' was DEFINED by Story 52.1 (edges declared, no entry
 * path) and is in live use since Story 52.3: the host wires running →
 * awaiting-children when the script body finishes with unjoined children
 * (contract ⑤ normal-completion join), awaiting-children → completed on full
 * join, and awaiting-children → error-paused when a child is user-aborted
 * during the join wait (no script is left to catch the defined error).
 */
const TRANSITIONS: Record<LifecycleState, readonly LifecycleState[]> = {
  created: ['running', 'aborted'],
  running: ['paused', 'error-paused', 'awaiting-children', 'completed', 'aborted'],
  paused: ['running', 'aborted'],
  // error-pause resumes by checkpoint replay or aborts (locks release in one batch) — AC4.
  'error-paused': ['running', 'aborted'],
  'awaiting-children': ['completed', 'error-paused', 'aborted'],
  completed: [],
  aborted: [],
};

export function canTransition(from: LifecycleState, to: LifecycleState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: LifecycleState, to: LifecycleState): void {
  if (!canTransition(from, to)) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      `illegal instance transition ${from} → ${to}`,
    );
  }
}

export function isTerminal(state: LifecycleState): boolean {
  return TRANSITIONS[state].length === 0;
}

/** The stop a run the server's exit cut short is left in — the restart's restore below, and a
 * turn the shutdown's engine close ended before the exit (RU-02 v2 verify12 신규-B). */
export const PROCESS_EXIT_REASON = 'interrupted by process exit';

/**
 * Map a persisted state to the state an instance restores into after a
 * process restart. A meta that still says running/awaiting-children means the
 * process died (or was stopped) mid-run — that is an ABNORMAL stop and
 * restores as error-pause with a recorded reason (noisy-failure principle),
 * from which resume replays the checkpoint. Every other state restores as
 * itself.
 */
export function mapPersistedStateAfterRestart(state: 'created' | InstanceState): {
  state: 'created' | InstanceState;
  reason?: string;
} {
  if (state === 'running' || state === 'awaiting-children') {
    return { state: 'error-paused', reason: PROCESS_EXIT_REASON };
  }
  return { state };
}
