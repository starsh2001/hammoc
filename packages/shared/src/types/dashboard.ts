// Story 20.1: Dashboard status aggregation types

export interface DashboardProjectStatus {
  projectSlug: string;
  activeSessionCount: number;
  totalSessionCount: number;
  terminalCount: number;
  pendingQuestionCount?: number;
  /**
   * Sessions whose turn ended with nobody viewing (unread blue-dot marks,
   * `.hammoc/unread-sessions.json`). Emitted only when > 0.
   */
  unreadSessionCount?: number;
  /**
   * Script-runner INSTANCES (children included) in the running state. An
   * awaiting-children parent is not counted — its children are. Emitted only
   * when > 0 — with zero instances the field is absent and the card looks
   * like today.
   */
  runnerRunningCount?: number;
  /** Runner instances in the paused state. Emitted only when > 0. */
  runnerPausedCount?: number;
  /** Runner instances in the error-paused state. Emitted only when > 0. */
  runnerErrorPausedCount?: number;
}

export interface DashboardStatusResponse {
  projects: DashboardProjectStatus[];
}

export interface DashboardStatusChangeEvent {
  projectSlug: string;
  status: DashboardProjectStatus;
}
