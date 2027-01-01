// Story 20.1: Dashboard status aggregation types

export interface DashboardProjectStatus {
  projectSlug: string;
  activeSessionCount: number;
  totalSessionCount: number;
  terminalCount: number;
  /**
   * Conversations with a question card waiting for a person (one per
   * conversation). Emitted only when > 0. The project card shows
   * `pendingInteractionCount`.
   */
  pendingQuestionCount?: number;
  /**
   * Cards waiting for a person's answer — questions, tool approvals and human
   * confirmation cards, one per card (two cards in one conversation count 2).
   * The same list Hami's decisions count, so it equals that project's
   * decisions. What the project card shows as "awaiting selection". Emitted
   * only when > 0.
   */
  pendingInteractionCount?: number;
  /**
   * Sessions whose turn ended with nobody viewing (unread blue-dot marks,
   * `.hammoc/unread-sessions.json`). Emitted only when > 0.
   */
  unreadSessionCount?: number;
  /**
   * Of the unread sessions, those whose last unseen turn ended in an error or
   * timed out (the outcome in `.hammoc/unread-details.json`) — never more than
   * `unreadSessionCount`, and not taken out of it. Emitted only when > 0.
   */
  unreadErrorCount?: number;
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
