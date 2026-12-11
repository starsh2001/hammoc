/**
 * Socket.io Client Singleton
 * Story 1.4: WebSocket Server Setup
 */

import { io, Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@hammoc/shared';
import { MESSAGES_DIFF_AUTH_KEY, HISTORY_WINDOW_AUTH_KEY } from '@hammoc/shared';
import { debugLogger } from '../utils/debugLogger';

let socketInstance: Socket<ServerToClientEvents, ClientToServerEvents> | null = null;

// After this many consecutive reconnect_error events, assume the stored engine sid will
// never be accepted again and force-reset the engine so the next attempt performs a fresh
// handshake with a new sid.
const RECONNECT_ERROR_FORCE_RESET_THRESHOLD = 3;
let consecutiveReconnectErrors = 0;

// Called when the server refuses the socket's session (`connect_error` "Unauthorized" —
// the password was changed on another device). Registered by the auth store, which
// imports this module, so the socket layer cannot call it directly.
type SessionRefusedHandler = () => void;
let sessionRefusedHandler: SessionRefusedHandler | null = null;

/** Register the handler run when the server refuses the socket's session. */
export function setSocketSessionRefusedHandler(handler: SessionRefusedHandler | null): void {
  sessionRefusedHandler = handler;
}

// Whether this tab may open the connection: the server refuses every socket without a
// signed-in session (the auth middleware), so a login or onboarding screen that connects
// only gets refused — and tearing the refused connection down races the in-flight poll
// against the close packet, leaving a `400 Session ID unknown` and a WebSocket warning
// in the console (RU-03.1 v2 verify6 new-A). The app shell feeds the auth state in.
let connectionAllowed = false;

/**
 * Get the singleton Socket.io client instance
 * Creates a new instance if one doesn't exist. Creating it does not connect unless the
 * connection is allowed ({@link setSocketConnectionAllowed}) — listeners attach either way.
 * @returns Socket.io client instance
 */
export function getSocket(): Socket<ServerToClientEvents, ClientToServerEvents> {
  if (!socketInstance) {
    // Use VITE_SERVER_PORT if explicitly set (dev mode), otherwise use the
    // current page origin so --port CLI flag works without rebuild.
    const socketUrl = import.meta.env.VITE_SERVER_PORT
      ? `http://${window.location.hostname}:${import.meta.env.VITE_SERVER_PORT}`
      : window.location.origin;
    socketInstance = io(socketUrl, {
      autoConnect: false,
      withCredentials: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      // Story 57.2: this build applies turn-end diffs — declared once per
      // connection so every join / resync path is covered by one site.
      // Story 57.3: and it pages windowed history (stream:load-prefix).
      auth: { [MESSAGES_DIFF_AUTH_KEY]: 1, [HISTORY_WINDOW_AUTH_KEY]: 1 },
    });
    // A reconnect is a new socket id: the server has dropped every project-room
    // membership. The ref map below is this tab's record of the rooms it holds, so
    // the socket restores them itself instead of relying on each holder to re-join
    // (SR-D v2 #2).
    socketInstance.on('connect', rejoinProjectRooms);
    attachConnectionRecovery(socketInstance);
    if (connectionAllowed) socketInstance.connect();
  }
  return socketInstance;
}

/**
 * Connection recovery lives on the singleton, not in a screen hook: a screen without the
 * connection-status hook (settings, the project list, onboarding) must recover the same
 * way, and several mounted hooks must not each run it (RU-03.1 v2 #27).
 */
function attachConnectionRecovery(socket: Socket<ServerToClientEvents, ClientToServerEvents>): void {
  socket.on('connect', () => {
    consecutiveReconnectErrors = 0;
  });

  // A server-side disconnect (`disconnect(true)` — a password change, the debug kill-ws)
  // closes the manager with reconnection skipped, so socket.io never comes back by itself.
  // A network drop or a server restart is `transport close` / `ping timeout`, which the
  // manager retries on its own. A client-side disconnect (logout, a refused session) is
  // `io client disconnect` and stays closed.
  socket.on('disconnect', (reason) => {
    if (reason !== 'io server disconnect' || !connectionAllowed) return;
    debugLogger.warn('ws-manual-reconnect-after-server-disconnect');
    socket.connect();
  });

  // The server refused the session itself — let the auth store re-read the sign-in state,
  // so the guards move the screen to the login page instead of leaving it on a dead
  // connection. A signed-out state then forbids the connection, ending the retries.
  socket.on('connect_error', (error) => {
    if (error.message === 'Unauthorized') sessionRefusedHandler?.();
  });

  socket.io.on('reconnect_error', (error) => {
    consecutiveReconnectErrors += 1;
    if (consecutiveReconnectErrors < RECONNECT_ERROR_FORCE_RESET_THRESHOLD) return;
    debugLogger.warn('ws-force-reset-after-consecutive-errors', {
      count: consecutiveReconnectErrors,
      lastError: error?.message,
    });
    consecutiveReconnectErrors = 0;
    forceReconnect();
  });
}

/**
 * Allow or forbid the connection — the app shell calls it with the signed-in state.
 * Allowing connects an idle socket (a login, setup, or a status check that found the
 * session); a socket already connected or connecting is left alone, so a screen that
 * connected first is not torn down and re-CONNECTed (RU-03.1 v2 #20). Forbidding drops
 * a live or retrying connection, which would only be refused from here on.
 */
export function setSocketConnectionAllowed(allowed: boolean): void {
  connectionAllowed = allowed;
  if (!socketInstance) return;
  if (allowed) {
    if (!socketInstance.connected && !socketInstance.active) socketInstance.connect();
  } else if (socketInstance.active) {
    socketInstance.disconnect();
  }
}

/**
 * Force a clean reconnection by disconnecting then reconnecting.
 * This resets Socket.io's internal backoff timer so the next attempt
 * happens immediately instead of waiting up to reconnectionDelayMax.
 * Used after mobile sleep / browser suspension where the connection may be stale.
 * Does nothing while the connection is not allowed (a signed-out screen).
 */
export function forceReconnect(): void {
  if (!socketInstance || !connectionAllowed) return;
  socketInstance.disconnect();
  socketInstance.connect();
}

/**
 * Disconnect the socket (logout, a refused session). The instance is KEPT for the
 * tab's lifetime: listeners registered once on it (module-level stores) must still be
 * on the socket the next login reconnects (login → setSocketConnectionAllowed), and a
 * cleanup that calls getSocket() after the logout must not create a new one.
 * A client-side disconnect does not reconnect by itself.
 */
export function disconnectSocket(): void {
  socketInstance?.disconnect();
}

// --- Project room reference counting ---
// Multiple consumers (project pages and hooks) independently
// join/leave the same project room. Without ref-counting, one hook's cleanup can remove
// the socket from the room while another hook still needs it.

const projectRoomRefs = new Map<string, number>();

/**
 * Join a project room with reference counting.
 * Only emits project:join on the first reference.
 */
export function joinProjectRoom(projectSlug: string): void {
  const count = projectRoomRefs.get(projectSlug) ?? 0;
  projectRoomRefs.set(projectSlug, count + 1);
  if (count === 0) {
    getSocket().emit('project:join', projectSlug);
  }
}

/**
 * Leave a project room with reference counting.
 * Only emits project:leave when the last reference is released.
 */
export function leaveProjectRoom(projectSlug: string): void {
  const count = projectRoomRefs.get(projectSlug) ?? 0;
  if (count <= 1) {
    projectRoomRefs.delete(projectSlug);
    getSocket().emit('project:leave', projectSlug);
  } else {
    projectRoomRefs.set(projectSlug, count - 1);
  }
}

/**
 * Re-join all active project rooms. Runs on every (re)connect of the singleton;
 * holders may also call it from their own connect handler — a repeated join is
 * idempotent on the server.
 */
export function rejoinProjectRooms(): void {
  const socket = getSocket();
  for (const slug of projectRoomRefs.keys()) {
    socket.emit('project:join', slug);
  }
}
