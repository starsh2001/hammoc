/**
 * RU-03.1 v2 #27 — connection recovery runs on the socket singleton, not in a screen hook.
 *
 * A server-side disconnect (`disconnect(true)` — a password change, the debug kill-ws) closes
 * socket.io's manager with reconnection skipped. The only code that reconnected it, and that
 * re-read the sign-in state on a refused session, lived in the connection-status hook — which
 * the settings, project list and onboarding screens do not mount, so a tab there stayed
 * disconnected (and signed in) after the server cut it.
 *
 * Real socket service and hook; only the socket.io transport is a mock (multi-listener socket
 * and manager events).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

type Listener = (arg?: unknown) => void;
type MockSocket = {
  connected: boolean;
  active: boolean;
  listeners: Map<string, Listener[]>;
  ioListeners: Map<string, Listener[]>;
  on: (event: string, cb: Listener) => void;
  off: (event: string, cb?: Listener) => void;
  emit: ReturnType<typeof vi.fn>;
  io: { on: (event: string, cb: Listener) => void; off: (event: string, cb?: Listener) => void };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  fire: (event: string, arg?: unknown) => void;
  fireIo: (event: string, arg?: unknown) => void;
};

const { created } = vi.hoisted(() => ({ created: [] as MockSocket[] }));

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const add = (map: Map<string, Listener[]>, event: string, cb: Listener) =>
      map.set(event, [...(map.get(event) ?? []), cb]);
    const remove = (map: Map<string, Listener[]>, event: string, cb?: Listener) =>
      map.set(event, (map.get(event) ?? []).filter((l) => cb && l !== cb));
    const listeners = new Map<string, Listener[]>();
    const ioListeners = new Map<string, Listener[]>();
    const socket: MockSocket = {
      connected: false,
      active: false,
      listeners,
      ioListeners,
      on: (event, cb) => { add(listeners, event, cb); },
      off: (event, cb) => { remove(listeners, event, cb); },
      emit: vi.fn(),
      io: {
        on: (event, cb) => { add(ioListeners, event, cb); },
        off: (event, cb) => { remove(ioListeners, event, cb); },
      },
      connect: vi.fn(() => { socket.active = true; }),
      disconnect: vi.fn(() => { socket.active = false; socket.connected = false; }),
      fire: (event, arg) => { for (const l of [...(listeners.get(event) ?? [])]) l(arg); },
      fireIo: (event, arg) => { for (const l of [...(ioListeners.get(event) ?? [])]) l(arg); },
    };
    created.push(socket);
    return socket;
  }),
}));

// socket.io's order for a server-side disconnect: the socket is destroyed (inactive), then
// `disconnect` is emitted with the reason.
function serverDisconnect(socket: MockSocket, reason = 'io server disconnect'): void {
  socket.connected = false;
  socket.active = false;
  socket.fire('disconnect', reason);
}

function connected(socket: MockSocket): void {
  socket.connected = true;
  socket.active = true;
  socket.fire('connect');
}

async function signedInSocket() {
  const mod = await import('../socket');
  mod.setSocketConnectionAllowed(true);
  const socket = mod.getSocket() as unknown as MockSocket;
  connected(socket);
  socket.connect.mockClear();
  socket.disconnect.mockClear();
  return { mod, socket };
}

describe('socket layer recovers the connection without any screen hook (RU-03.1 v2 #27)', () => {
  beforeEach(() => {
    vi.resetModules();
    created.length = 0;
  });

  it('reconnects once after a server-side disconnect while signed in', async () => {
    const { socket } = await signedInSocket();

    serverDisconnect(socket);

    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect a server-side disconnect while the connection is not allowed', async () => {
    const { mod, socket } = await signedInSocket();
    mod.setSocketConnectionAllowed(false);
    socket.connect.mockClear();

    serverDisconnect(socket);

    expect(socket.connect).not.toHaveBeenCalled();
  });

  it('leaves a client-side disconnect closed and a transport drop to socket.io', async () => {
    const { socket } = await signedInSocket();

    serverDisconnect(socket, 'io client disconnect');
    serverDisconnect(socket, 'transport close');
    serverDisconnect(socket, 'ping timeout');

    expect(socket.connect).not.toHaveBeenCalled();
  });

  it('runs the registered session-refused handler on an Unauthorized refusal only', async () => {
    const { mod, socket } = await signedInSocket();
    const refused = vi.fn();
    mod.setSocketSessionRefusedHandler(refused);

    socket.fire('connect_error', new Error('xhr poll error'));
    expect(refused).not.toHaveBeenCalled();

    socket.fire('connect_error', new Error('Unauthorized'));
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('force-resets the engine once after three consecutive reconnect errors', async () => {
    const { socket } = await signedInSocket();

    socket.fireIo('reconnect_error', new Error('e1'));
    socket.fireIo('reconnect_error', new Error('e2'));
    expect(socket.disconnect).not.toHaveBeenCalled();
    socket.fireIo('reconnect_error', new Error('e3'));

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it('a successful connect resets the reconnect-error count', async () => {
    const { socket } = await signedInSocket();

    socket.fireIo('reconnect_error', new Error('e1'));
    socket.fireIo('reconnect_error', new Error('e2'));
    connected(socket);
    socket.fireIo('reconnect_error', new Error('e3'));

    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it('the auth store re-reads the sign-in state when the socket session is refused', async () => {
    const { socket } = await signedInSocket();
    const { useAuthStore } = await import('../../stores/authStore');
    const recheckAuth = vi.fn().mockResolvedValue(undefined);
    useAuthStore.setState({ recheckAuth });

    socket.fire('connect_error', new Error('Unauthorized'));

    expect(recheckAuth).toHaveBeenCalledTimes(1);
  });
});

describe('connection-status hook only shows the state (RU-03.1 v2 #27)', () => {
  beforeEach(() => {
    vi.resetModules();
    created.length = 0;
  });

  it('with four hooks mounted, a server-side disconnect reconnects exactly once', async () => {
    const { socket } = await signedInSocket();
    const { useWebSocket } = await import('../../hooks/useWebSocket');
    const hooks = Array.from({ length: 4 }, () => renderHook(() => useWebSocket()));
    socket.connect.mockClear();

    act(() => serverDisconnect(socket));

    expect(socket.connect).toHaveBeenCalledTimes(1);
    for (const h of hooks) expect(h.result.current.connectionStatus).toBe('disconnected');

    act(() => connected(socket));
    for (const h of hooks) expect(h.result.current.connectionStatus).toBe('connected');
  });

  it('with four hooks mounted, a refused session re-reads the sign-in state once', async () => {
    const { socket } = await signedInSocket();
    const { useAuthStore } = await import('../../stores/authStore');
    const recheckAuth = vi.fn().mockResolvedValue(undefined);
    useAuthStore.setState({ recheckAuth });
    const { useWebSocket } = await import('../../hooks/useWebSocket');
    for (let i = 0; i < 4; i++) renderHook(() => useWebSocket());

    act(() => socket.fire('connect_error', new Error('Unauthorized')));

    expect(recheckAuth).toHaveBeenCalledTimes(1);
  });
});
