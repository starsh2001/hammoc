/**
 * RU-03.1 v2 #3 / #4 — the socket singleton lives for the tab's lifetime.
 *
 * A logout (or a refused session) disconnects it but keeps the instance:
 * - #3: a cleanup that calls getSocket() after the logout must not create — and
 *   auto-connect — a new socket (a lingering authenticated channel, or endless
 *   reconnects on the login screen);
 * - #4: listeners registered once on it (the session list's module-level ones)
 *   must still be on the socket the next login reconnects.
 */
import { describe, it, expect, vi } from 'vitest';

const { created } = vi.hoisted(() => ({
  created: [] as Array<{
    handlers: Map<string, (data: unknown) => void>;
    connected: boolean;
    on: (event: string, cb: (data: unknown) => void) => void;
    off: (event: string) => void;
    emit: (...args: unknown[]) => void;
    connect: () => void;
    disconnect: () => void;
  }>,
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const socket = {
      handlers: new Map<string, (data: unknown) => void>(),
      connected: true,
      on(event: string, cb: (data: unknown) => void) { socket.handlers.set(event, cb); },
      off(event: string) { socket.handlers.delete(event); },
      emit: vi.fn(),
      io: { on() {}, off() {} },
      connect: vi.fn(() => { socket.connected = true; }),
      disconnect: vi.fn(() => { socket.connected = false; }),
    };
    created.push(socket);
    return socket;
  }),
}));

vi.mock('../api/sessions', () => ({
  sessionsApi: { list: vi.fn() },
}));

import { getSocket, disconnectSocket, setSocketConnectionAllowed, leaveProjectRoom, joinProjectRoom } from '../socket';
import { useSessionStore } from '../../stores/sessionStore';

describe('socket singleton across logout / login', () => {
  it('keeps one socket: a cleanup after logout reuses it instead of opening a new one (#3)', () => {
    const before = getSocket();
    joinProjectRoom('proj');

    disconnectSocket();
    // The chat screen's unmount cleanup, run after the logout.
    leaveProjectRoom('proj');
    const after = getSocket();

    expect(after).toBe(before);
    expect(created).toHaveLength(1);
    expect(after.connected).toBe(false);
  });

  it('the session list listeners are still on the socket the next login reconnects (#4)', async () => {
    // Module-level registration runs on a 0ms timer after import.
    for (let i = 0; i < 50 && !created[0]?.handlers.has('session:unread-change'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    useSessionStore.setState({
      currentProjectSlug: 'proj',
      sessions: [{ sessionId: 's1', firstPrompt: 'p', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' }],
    });

    disconnectSocket();
    setSocketConnectionAllowed(true); // login
    const socket = getSocket() as unknown as (typeof created)[number];
    socket.handlers.get('session:unread-change')?.({ sessionId: 's1', unread: true, projectSlug: 'proj' });

    expect(created).toHaveLength(1);
    expect(socket.connected).toBe(true);
    expect(useSessionStore.getState().sessions[0].unread).toBe(true);
  });

  it('the account and usage subscription survives a logout and the next login (RU-06.2 v2 #1)', async () => {
    // App mounts the account subscription once; a Hammoc logout and the login after it must
    // not leave it on a discarded socket — the tab would miss every switch, logout and usage
    // broadcast until a reload.
    const { useAccountStore } = await import('../../stores/accountStore');
    const unsubscribe = useAccountStore.getState().subscribe();
    useAccountStore.setState({ info: { email: 'a@example.com', subscriptionType: 'max' } as never });

    disconnectSocket(); // Hammoc logout
    setSocketConnectionAllowed(true); // next login
    const socket = getSocket() as unknown as (typeof created)[number];
    socket.handlers.get('account:logged-out')?.(undefined);

    expect(created).toHaveLength(1);
    expect(useAccountStore.getState().info).toBeNull();
    unsubscribe();
  });
});
