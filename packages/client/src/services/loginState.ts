/**
 * Tracks whether an in-app login (Claude's OAuth PTY or Codex's device-auth child) is currently
 * in flight, shared across hooks via a module singleton.
 *
 * Both login processes are bound to the WebSocket on the server: ANY socket disconnect tears
 * them down. The login REQUIRES the user to leave the tab — open the auth page, (for Claude)
 * copy the code, come back — which fires a `visibilitychange` on return. `useAppResumeRecovery`
 * checks the connection on return and reconnects one that does not answer — which would kill
 * the login mid-flight if the server merely answered late. The resume-recovery hook consults
 * this flag to keep the connection on an unanswered check while a login is active (a live
 * socket answers and is never torn down — Story 66.1).
 *
 * The flag follows each engine's login store (RU-08 v2 #49), not a login screen: a screen
 * re-mounting on a layout change does not clear it — only the login settling (done / error /
 * cancelled) does. Per engine, so one engine's login settling never clears the other's.
 */
export type LoginEngine = 'claude' | 'codex';

const inProgress: Record<LoginEngine, boolean> = { claude: false, codex: false };

export function setLoginInProgress(engine: LoginEngine, active: boolean): void {
  inProgress[engine] = active;
}

export function isLoginInProgress(): boolean {
  return inProgress.claude || inProgress.codex;
}
