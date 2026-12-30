/**
 * Story BS-53: safe restart — the server restarts (a development rebuild, or an update of an
 * installed Hammoc) without cutting the work running on it.
 *
 * A plan holds new work first: queued chain items stay queued and every running script run
 * pauses at its next turn boundary. Then it waits for the running conversation turns to end —
 * on their own (`when-idle`), or after each was asked in-turn to stop at a safe point and say
 * where it got to (`now`). Once nothing runs, the server writes down what it held, restarts,
 * and the next server puts it all back: the held items return to their queues, every
 * conversation that was asked to stop gets a "continue" turn first, and the paused runs resume.
 *
 * `GET /api/server/safe-restart` reads the plan; `server:safe-restart` pushes it to every tab.
 */

/** What the restart does once nothing runs. */
export type SafeRestartKind = 'rebuild' | 'update';

/** `when-idle` waits for the running turns to end on their own; `now` asks them to stop. */
export type SafeRestartMode = 'when-idle' | 'now';

/**
 * `idle` — no plan. `preparing` — installing the update into a staging folder before anything
 * is held. `waiting` — holding new work until the running turns end. `building` — nothing runs;
 * the development build runs beside the running one (put in place at the restart).
 * `restarting` — the server is about to exit. `failed` — the last plan stopped before the
 * restart (`error`), everything it held is back.
 */
export type SafeRestartPhase = 'idle' | 'preparing' | 'waiting' | 'building' | 'restarting' | 'failed';

/** A conversation whose running turn the plan waits for. */
export interface SafeRestartConversation {
  sessionId: string;
  projectSlug: string;
  /** The turn's first prompt, folded to one line (the label the lists use). */
  label?: string;
  /**
   * `running` — the turn works on. `asked-to-stop` — it was asked to stop at a safe point
   * (`now`); it will be told to continue after the restart. `awaiting-answer` — it waits for a
   * person's answer and goes on only once someone answers (or stops it). `runner` — a script
   * run's turn; the run pauses when it ends.
   */
  state: 'running' | 'asked-to-stop' | 'awaiting-answer' | 'runner';
}

/** A script run the plan paused (or is pausing). */
export interface SafeRestartRunner {
  projectSlug: string;
  instanceId: string;
  displayName: string;
  /** `pausing` — its current step still runs; `paused` — it will resume after the restart. */
  state: 'pausing' | 'paused';
}

/**
 * ISSUE-197: long work the server runs on its own. A plan waits for it in both modes and never
 * cuts it at the `now` cap — cut, a backup or restore starts over and a move or archive is left
 * half done. Only an explicit "restart now" cuts it (a cut backup starts again at the next boot).
 */
export type SafeRestartJobKind = 'backup' | 'restore' | 'relocation' | 'project-archive' | 'codex-image-cleanup';

export interface SafeRestartStatus {
  phase: SafeRestartPhase;
  kind?: SafeRestartKind;
  mode?: SafeRestartMode;
  /** The version an update installs. */
  targetVersion?: string;
  /** When the plan started (epoch ms). */
  startedAt?: number;
  /** The running turns the plan waits for (`waiting`). */
  conversations: SafeRestartConversation[];
  /** The script runs the plan paused. */
  runners: SafeRestartRunner[];
  /** Background work the plan waits for (ISSUE-197). */
  jobs: SafeRestartJobKind[];
  /** Queued chain items held until after the restart. */
  heldQueueItems: number;
  /**
   * `now` only: when the wait ends (epoch ms) — the turns still running then are cut and
   * told to continue after the restart, as "restart now" does.
   */
  deadline?: number;
  /** Why the last plan stopped (`failed`). */
  error?: string;
}

/** `GET /api/server/safe-restart/activity` — what an immediate restart would cut now. */
export interface SafeRestartActivity {
  /** Conversations with a running turn. */
  conversations: number;
  /** Script runs mid-step (each run tree counted once). */
  runners: number;
  /** Background work running now (ISSUE-197). */
  jobs: SafeRestartJobKind[];
}

/** `POST /api/server/safe-restart` */
export interface SafeRestartStartRequest {
  kind: SafeRestartKind;
  mode: SafeRestartMode;
  /** Development rebuild only: whether the restarted server runs with HAMMOC_DEBUG=1. */
  debugMode?: boolean;
  /** Update only: the version to install — the one the update check showed. */
  version?: string;
}
