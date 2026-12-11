/**
 * ISSUE-134 — background work that OUTLIVES the turn that launched it.
 *
 * The turn-scoped ledger (`BackgroundTaskTracker`) only exists while a stream is
 * open: when the turn finalizes, the client's pending counters reset to zero and
 * a still-running task becomes invisible. These types carry the post-turn view —
 * derived from the session transcript, cross-checked against the OS process table
 * — so the UI, the REST surface and the MCP tool all describe the same fact with
 * the same words.
 */

/**
 * How sure the server is that a surviving task is still doing something.
 * Deliberately three coarse steps plus an honest "cannot tell": the evidence is
 * indirect (an output file's mtime, an engine process's presence), so a finer
 * scale would claim precision the inputs do not have.
 */
export type BackgroundTaskLiveness =
  /** The task's output file was written within the silence window — it is working.
   *  Engine presence is irrelevant here: a watchdog expiry evicts the engine but
   *  hands its surviving processes over, so orphaned-but-working is a normal state. */
  | 'running'
  /** The task has produced no output for a while — possibly stuck, possibly quiet. */
  | 'silent'
  /** Traceless in-engine work (an agent) whose engine process is gone — it cannot
   *  have outlived the engine. The only verdict that claims death, and the only
   *  shape where engine death proves it. */
  | 'gone'
  /** The task leaves no observable trace (an in-engine agent), so no verdict is possible. */
  | 'unknown';

/** One background task that was launched and never reported completion. */
export interface SurvivingBackgroundTask {
  /** The launching tool call's id — the identity every other layer keys on. */
  toolUseId: string;
  /** Bash / PowerShell / Agent / SendMessage. */
  toolName: string;
  /** Bounded human description built from the tool input (command text, agent prompt). */
  description: string;
  /** Engine-assigned short task id from the launch ack (`…with ID: b1qdm1quj`), when present. */
  taskId: string | null;
  /** Absolute path of the file the engine streams this task's output into, when present. */
  outputPath: string | null;
  /** Epoch ms of the transcript record that launched it (null when the record carried no timestamp). */
  launchedAt: number | null;
  liveness: BackgroundTaskLiveness;
  /** Epoch ms of the last write to the output file, when one exists. */
  lastOutputMs: number | null;
  /** How long the output file has been untouched (ms), when one exists. */
  silentForMs: number | null;
}

export interface SessionBackgroundTasksResponse {
  sessionId: string;
  /**
   * False only when a readable OS process table, swept after the request, shows no engine
   * process for this session; true when one is present or the table could not be read
   * (absence of evidence is not engine death — RU-01.1.1 v2 #19).
   */
  engineAlive: boolean;
  /** Silence threshold (ms) the `running` / `silent` split was taken at. */
  silenceThresholdMs: number;
  tasks: SurvivingBackgroundTask[];
}

export interface BackgroundTaskOutputResponse {
  toolUseId: string;
  /** Last bytes of the task's output file, decoded as UTF-8. */
  tail: string;
  /** Total size of the output file in bytes (so the client can say "showing the last N of M"). */
  totalBytes: number;
  /** False when the task has no readable output file (an agent, or the file is gone). */
  available: boolean;
}

export interface KillBackgroundTaskResponse {
  toolUseId: string;
  /** False when no OS process could be attributed to this task — nothing was killed. */
  matched: boolean;
  killedPids: number[];
  skippedPids: number[];
}
