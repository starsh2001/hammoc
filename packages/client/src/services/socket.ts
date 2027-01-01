/**
 * Socket.io Client Singleton
 * Story 1.4: WebSocket Server Setup
 */

import { io, Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@hammoc/shared';
import { MESSAGES_DIFF_AUTH_KEY, HISTORY_WINDOW_AUTH_KEY } from '@hammoc/shared';
import { debugLogger } from '../utils/debugLogger';

type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

let socketInstance: AppSocket | null = null;

// --- Story 66.1: connection timing policy — every value in one place ---
/** How long the resume's round-trip check waits for the server's answer. */
export const VERIFY_TIMEOUT_MS = 2_000;
/**
 * A reconnect a resume started that has not connected by then is abandoned and started
 * afresh — once per resume (about twice the 99th-percentile reconnect gap of the live
 * server's logs, 1.9 s). Watched on `connect`, not on the engine handshake: the attempt
 * timeout below only covers the handshake.
 */
export const RESUME_WATCHDOG_MS = 4_000;
/** One connection attempt's handshake time limit (socket.io's `timeout`, default 20 s). */
export const ATTEMPT_TIMEOUT_MS = 6_000;
/**
 * Consecutive timed-out attempts double the limit up to this (the library's old value), so a
 * network whose handshake takes longer than 6 s still connects instead of being dropped at
 * 6 s forever. A successful handshake brings it back to {@link ATTEMPT_TIMEOUT_MS}.
 */
export const ATTEMPT_TIMEOUT_MAX_MS = 20_000;

const WEBSOCKET_FIRST = ['websocket', 'polling'];
const POLLING_FIRST = ['polling', 'websocket'];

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
export function getSocket(): AppSocket {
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
      // Story 66.1: a short handshake limit (doubled on consecutive timeouts — see
      // attachConnectionRecovery), and WebSocket first — one connection carries the
      // handshake and the first packets, instead of polling then upgrading. A WebSocket
      // refused while opening falls through to polling within the same attempt.
      timeout: ATTEMPT_TIMEOUT_MS,
      transports: [...WEBSOCKET_FIRST],
      tryAllTransports: true,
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

// --- Story 66.1: attempt timeout and transport order, carried from one attempt to the next ---
let attemptTimeoutMs = ATTEMPT_TIMEOUT_MS;
/**
 * The tab's last word on WebSocket: set once a connection had to fall back to polling (a
 * WebSocket refused, or an attempt that failed — a WebSocket held open with no answer only
 * ends in the attempt timeout), cleared once WebSocket works again (opened directly or
 * upgraded to). Kept for the tab only.
 */
let preferPolling = false;
/** Engine handshakes done and not yet closed — tells an attempt's failure from a live link's error. */
let managerOpen = false;
/** Connection attempts started (forced + the library's retries) — the resume report reads it. */
let attemptsStarted = 0;
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogConnectListener: (() => void) | null = null;

function setPreferPolling(socket: AppSocket, value: boolean): void {
  if (preferPolling === value) return;
  preferPolling = value;
  // The manager builds each attempt's engine from these options (`new Engine(uri, opts)`),
  // so the next attempt — not the live connection — takes the new order.
  socket.io.opts.transports = [...(value ? POLLING_FIRST : WEBSOCKET_FIRST)];
  debugLogger.info('ws-transport-order', { first: value ? 'polling' : 'websocket' });
}

function setAttemptTimeout(socket: AppSocket, ms: number): void {
  if (attemptTimeoutMs === ms) return;
  attemptTimeoutMs = ms;
  socket.io.timeout(ms); // taken by the next open()
}

/**
 * Connection recovery lives on the singleton, not in a screen hook: a screen without the
 * connection-status hook (settings, the project list, onboarding) must recover the same
 * way, and several mounted hooks must not each run it (RU-03.1 v2 #27). It is also the one
 * place that forces a reconnect (Story 66.1 — {@link forceReconnect}, the resume watchdog).
 */
function attachConnectionRecovery(socket: AppSocket): void {
  const manager = socket.io;

  // Story 66.1: an attempt is judged on the manager (handshakes), not on the namespace
  // socket — a refused session (`connect_error` "Unauthorized") is not a transport failure.
  manager.on('reconnect_attempt', () => {
    attemptsStarted += 1;
  });
  manager.on('open', () => {
    managerOpen = true;
    setAttemptTimeout(socket, ATTEMPT_TIMEOUT_MS);
    const engine = manager.engine;
    // Opened over polling: WebSocket was refused in this attempt (or the order already was
    // polling first). Opened over WebSocket: it works — WebSocket first again.
    setPreferPolling(socket, engine?.transport?.name === 'polling');
    engine?.on('upgrade', (transport) => {
      if (transport.name === 'websocket') setPreferPolling(socket, false);
    });
  });
  manager.on('close', () => {
    managerOpen = false;
  });
  manager.on('error', (error) => {
    // A live link's transport error is followed by its close and the library's retry; only
    // an attempt that never finished its handshake reaches the policy below.
    if (managerOpen) return;
    if (error instanceof Error && error.message === 'timeout') {
      setAttemptTimeout(socket, Math.min(attemptTimeoutMs * 2, ATTEMPT_TIMEOUT_MAX_MS));
    }
    setPreferPolling(socket, true);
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

/** Whether this tab may open the connection now (a signed-in session). */
export function isSocketConnectionAllowed(): boolean {
  return connectionAllowed;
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
  attemptsStarted += 1;
}

function clearResumeWatchdog(): void {
  if (watchdogTimer) clearTimeout(watchdogTimer);
  watchdogTimer = null;
  if (watchdogConnectListener) socketInstance?.off('connect', watchdogConnectListener);
  watchdogConnectListener = null;
}

/**
 * Story 66.1 AC 2: a resume's reconnect — force a fresh attempt, and abandon it once more if
 * it has not connected within {@link RESUME_WATCHDOG_MS} (a hung attempt: the network came
 * back later than the attempt started). It fires once per call; after that the library's
 * retries carry on. Abandoning is a disconnect + connect, never a second `connect()` on a
 * socket still connecting (the server closes it — RU-03.1 v2 #20).
 * @param onFired - told when the watchdog abandoned the attempt (the resume report)
 * Does nothing while the connection is not allowed.
 */
export function reconnectWithWatchdog(onFired?: () => void): void {
  if (!socketInstance || !connectionAllowed) return;
  const socket = socketInstance;
  clearResumeWatchdog();
  forceReconnect();
  watchdogConnectListener = () => clearResumeWatchdog();
  socket.on('connect', watchdogConnectListener);
  watchdogTimer = setTimeout(() => {
    clearResumeWatchdog();
    if (socket.connected || !connectionAllowed) return;
    debugLogger.warn('ws-resume-watchdog-fired', { afterMs: RESUME_WATCHDOG_MS });
    onFired?.();
    // An attempt abandoned before its handshake failed like a timed-out one, only sooner —
    // a WebSocket held open with no answer: the next attempt goes polling first (AC 4).
    if (!managerOpen) setPreferPolling(socket, true);
    forceReconnect();
  }, RESUME_WATCHDOG_MS);
}

export type VerifyConnectionResult =
  | { ok: true; rttMs: number }
  | { ok: false; reason: 'timeout' | 'dropped' };

/**
 * Story 66.1 AC 1: is the connection that looks up really alive? A round trip the server
 * answers at once (`connection:probe`). An answer means everything the server sent before
 * it has arrived too (one connection keeps order), so nothing needs re-syncing.
 * - no answer within {@link VERIFY_TIMEOUT_MS} → `timeout`
 * - the connection drops meanwhile → `dropped` at once, without waiting out the limit. The
 *   send itself notices an expired ping deadline (a long sleep) and closes the link; a probe
 *   still in the send buffer then is not failed by the library's disconnect, so the drop is
 *   watched here.
 * Settles once: a probe still buffered when a new connection comes up may be answered late.
 */
export function verifyConnection(): Promise<VerifyConnectionResult> {
  const socket = getSocket();
  return new Promise((resolve) => {
    let settled = false;
    const started = performance.now();
    const settle = (result: VerifyConnectionResult) => {
      if (settled) return;
      settled = true;
      socket.off('disconnect', onDisconnect);
      resolve(result);
    };
    const onDisconnect = () => settle({ ok: false, reason: 'dropped' });
    if (!socket.connected) {
      settle({ ok: false, reason: 'dropped' });
      return;
    }
    socket.on('disconnect', onDisconnect);
    socket.timeout(VERIFY_TIMEOUT_MS).emit('connection:probe', (err: Error | null) => {
      if (err) settle({ ok: false, reason: socket.connected ? 'timeout' : 'dropped' });
      else settle({ ok: true, rttMs: Math.round(performance.now() - started) });
    });
  });
}

/** Story 66.1: connection attempts started so far (the resume report takes a difference). */
export function connectionAttemptCount(): number {
  return attemptsStarted;
}

/** Story 66.1: the live connection's transport, null when there is none. */
export function currentTransport(): 'websocket' | 'polling' | null {
  const name = socketInstance?.connected ? socketInstance.io.engine?.transport?.name : null;
  return name === 'websocket' || name === 'polling' ? name : null;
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
 * Re-join all active project rooms. Runs on every (re)connect of the singleton — the one
 * place that does it: holders only (un)reference rooms and re-read their own data on
 * `connect` (Story 66.1 — four holders used to call this again, a tab joining the same
 * room up to four times per reconnect).
 */
export function rejoinProjectRooms(): void {
  const socket = getSocket();
  for (const slug of projectRoomRefs.keys()) {
    socket.emit('project:join', slug);
  }
}
