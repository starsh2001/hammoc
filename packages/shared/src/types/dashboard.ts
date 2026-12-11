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
   * Story 53.2: script-runner instance TREES (grouped by root identity) with
   * at least one running/awaiting-children member. Emitted only when > 0 —
   * with zero instances the field is absent and the card looks like today.
   */
  runnerRunningCount?: number;
}

export interface DashboardStatusResponse {
  projects: DashboardProjectStatus[];
}

export interface DashboardStatusChangeEvent {
  projectSlug: string;
  status: DashboardProjectStatus;
}
