/**
 * SR-D v2 #2 — a reconnect is a new socket id, so the server has dropped every
 * project-room membership. The ref-counted room map is the client's record of
 * which rooms this tab holds; the socket module itself must re-join them on every
 * reconnect, so a holder that only refetches on `connect` (the session list, the
 * project tab layout) does not stay out of the room until it remounts.
 */
import { describe, it, expect, vi } from 'vitest';

const { created } = vi.hoisted(() => ({
  created: [] as Array<{
    listeners: Map<string, Array<(data?: unknown) => void>>;
    emit: ReturnType<typeof vi.fn>;
    fire: (event: string) => void;
  }>,
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const listeners = new Map<string, Array<(data?: unknown) => void>>();
    const socket = {
      listeners,
      connected: true,
      on(event: string, cb: (data?: unknown) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), cb]);
      },
      off(event: string, cb?: (data?: unknown) => void) {
        listeners.set(event, (listeners.get(event) ?? []).filter((l) => cb && l !== cb));
      },
      emit: vi.fn(),
      io: { on() {}, off() {} },
      connect: vi.fn(),
      disconnect: vi.fn(),
      fire(event: string) {
        for (const l of listeners.get(event) ?? []) l();
      },
    };
    created.push(socket);
    return socket;
  }),
}));

import { getSocket, joinProjectRoom, leaveProjectRoom } from '../socket';

describe('project rooms across a reconnect (SR-D v2 #2)', () => {
  it('re-joins every held project room when the socket reconnects, without a holder asking', () => {
    getSocket();
    const socket = created[0];
    joinProjectRoom('held');
    joinProjectRoom('released');
    leaveProjectRoom('released');
    socket.emit.mockClear();

    socket.fire('connect'); // reconnect after sleep — server memberships are gone

    expect(socket.emit).toHaveBeenCalledWith('project:join', 'held');
    expect(socket.emit).not.toHaveBeenCalledWith('project:join', 'released');
    leaveProjectRoom('held');
  });
});
