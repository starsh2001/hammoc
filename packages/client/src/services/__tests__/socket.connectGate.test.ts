/**
 * RU-03.1 v2 verify6 new-A — the socket connects only on a signed-in session.
 *
 * The server refuses every socket without a session (auth middleware). A login or
 * onboarding screen that opened one was only refused, and tearing the refused connection
 * down raced the in-flight poll against the close packet: a `400 Session ID unknown` and a
 * "WebSocket is closed before the connection is established" warning in the console.
 *
 * `opens` counts connection starts — `autoConnect` at creation as well as `connect()`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type MockSocket = {
  options: { autoConnect?: boolean };
  connected: boolean;
  active: boolean;
  opens: number;
  on: (event: string, cb: () => void) => void;
  off: () => void;
  emit: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

const { created } = vi.hoisted(() => ({ created: [] as MockSocket[] }));

vi.mock('socket.io-client', () => ({
  io: vi.fn((_url: string, options: { autoConnect?: boolean }) => {
    const socket: MockSocket = {
      options,
      connected: false,
      active: false,
      opens: 0,
      on: () => {},
      off: () => {},
      emit: vi.fn(),
      io: { on: () => {}, off: () => {} },
      connect: vi.fn(() => { socket.opens += 1; socket.active = true; }),
      disconnect: vi.fn(() => { socket.active = false; socket.connected = false; }),
    };
    // socket.io starts connecting right away unless autoConnect is false.
    if (options.autoConnect !== false) { socket.opens += 1; socket.active = true; }
    created.push(socket);
    return socket;
  }),
}));

describe('socket connection follows the signed-in state (RU-03.1 v2 verify6 new-A)', () => {
  beforeEach(() => {
    vi.resetModules();
    created.length = 0;
  });

  it('creating the socket on a signed-out screen does not connect it', async () => {
    const { getSocket } = await import('../socket');
    getSocket();

    expect(created).toHaveLength(1);
    expect(created[0].options.autoConnect).toBe(false);
    expect(created[0].opens).toBe(0);
  });

  it('a resume / force reconnect on a signed-out screen does not open the connection', async () => {
    const { getSocket, forceReconnect } = await import('../socket');
    getSocket();
    forceReconnect();

    expect(created[0].opens).toBe(0);
  });

  it('connects exactly once when the session is confirmed', async () => {
    const { getSocket, setSocketConnectionAllowed } = await import('../socket');
    getSocket();
    setSocketConnectionAllowed(true);
    // A second "signed in" (re-render, a screen that connected first) leaves a
    // connecting socket alone — no second namespace CONNECT (#20).
    setSocketConnectionAllowed(true);

    expect(created[0].opens).toBe(1);
  });

  it('a socket created after sign-in connects at creation', async () => {
    const { getSocket, setSocketConnectionAllowed } = await import('../socket');
    setSocketConnectionAllowed(true);
    getSocket();

    expect(created[0].opens).toBe(1);
  });

  it('signing out drops the connection and keeps it closed', async () => {
    const { getSocket, setSocketConnectionAllowed, forceReconnect } = await import('../socket');
    getSocket();
    setSocketConnectionAllowed(true);
    setSocketConnectionAllowed(false);
    forceReconnect();

    expect(created[0].disconnect).toHaveBeenCalledTimes(1);
    expect(created[0].active).toBe(false);
    expect(created[0].opens).toBe(1);
  });

  it('a force reconnect while signed in still cycles the connection', async () => {
    const { getSocket, setSocketConnectionAllowed, forceReconnect } = await import('../socket');
    getSocket();
    setSocketConnectionAllowed(true);
    forceReconnect();

    expect(created[0].disconnect).toHaveBeenCalledTimes(1);
    expect(created[0].opens).toBe(2);
  });
});
