/**
 * RU-13.2 v2 #1 — the settings-sync listener survives logout → login without a reload.
 *
 * The store registers its `preferences:changed` listener once, on the socket that
 * exists at startup. Logout (password change, session expiry) used to throw that
 * socket away, so the next login ran on a new socket with no listener and other
 * devices' changes stopped arriving until a reload.
 */
import { describe, it, expect, vi } from 'vitest';

const { created } = vi.hoisted(() => ({
  created: [] as Array<{ handlers: Map<string, (data: unknown) => void> }>,
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const socket = {
      handlers: new Map<string, (data: unknown) => void>(),
      id: 'sock',
      on(event: string, cb: (data: unknown) => void) { socket.handlers.set(event, cb); },
      emit: vi.fn(),
      io: { on() {}, off() {} },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    created.push(socket);
    return socket;
  }),
}));
vi.mock('../../services/api/preferences', () => ({
  preferencesApi: { get: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
}));

import { getSocket, disconnectSocket, setSocketConnectionAllowed } from '../../services/socket';
import { usePreferencesStore } from '../preferencesStore';

describe('preferences sync across logout / login (#1)', () => {
  it("applies another device's change on the socket the next login uses", async () => {
    await new Promise((r) => setTimeout(r, 0)); // module-load listener registration
    expect(created).toHaveLength(1);

    disconnectSocket(); // logout
    setSocketConnectionAllowed(true); // next login
    const socket = getSocket() as unknown as { handlers: Map<string, (data: unknown) => void> };

    const handler = socket.handlers.get('preferences:changed');
    expect(handler).toBeTypeOf('function');
    handler!({ preferences: { displayName: 'From another device' } });
    expect(usePreferencesStore.getState().preferences.displayName).toBe('From another device');
  });
});
