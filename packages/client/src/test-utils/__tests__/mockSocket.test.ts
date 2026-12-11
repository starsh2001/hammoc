/**
 * Mock Socket Harness Tests (Story 47.5 — Task 4)
 *
 * The harness gained `once` because production's user-abort path calls socket.once and was therefore
 * untestable (any trigger threw). These tests lock the semantics the harness must keep: an aliased
 * `once` would accumulate listeners, and one later confirmed copy would then clear EVERY past stop's
 * watchdog — a cross-test side effect that can turn a later test green for the wrong reason.
 */

import { describe, it, expect, vi } from 'vitest';
import { createMockSocket } from '../mockSocket';

describe('createMockSocket', () => {
  describe('once', () => {
    it('fires a one-shot handler exactly once', () => {
      const socket = createMockSocket();
      const handler = vi.fn();

      socket.once('stream:complete-messages', handler);
      socket.trigger('stream:complete-messages', { n: 1 });
      socket.trigger('stream:complete-messages', { n: 2 });

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ n: 1 });
    });

    it('can be cancelled with off before it fires', () => {
      const socket = createMockSocket();
      const handler = vi.fn();

      socket.once('stream:complete-messages', handler);
      socket.off('stream:complete-messages', handler);
      socket.trigger('stream:complete-messages');

      expect(handler).not.toHaveBeenCalled();
    });

    it('coexists with on: trigger calls both, and only the on handler survives', () => {
      const socket = createMockSocket();
      const persistent = vi.fn();
      const oneShot = vi.fn();

      socket.on('stream:complete-messages', persistent);
      socket.once('stream:complete-messages', oneShot);

      socket.trigger('stream:complete-messages');
      expect(persistent).toHaveBeenCalledTimes(1);
      expect(oneShot).toHaveBeenCalledTimes(1);

      socket.trigger('stream:complete-messages');
      expect(persistent).toHaveBeenCalledTimes(2);
      expect(oneShot).toHaveBeenCalledTimes(1);
    });

    it('re-arming inside a handler (the per-stop pattern) does not fire the new listener in the same trigger', () => {
      const socket = createMockSocket();
      const second = vi.fn();
      const first = vi.fn(() => socket.once('stream:complete-messages', second));

      socket.once('stream:complete-messages', first);
      socket.trigger('stream:complete-messages');
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).not.toHaveBeenCalled();

      socket.trigger('stream:complete-messages');
      expect(second).toHaveBeenCalledTimes(1);
    });
  });

  describe('on / off / trigger regression', () => {
    it('keeps calling an on handler on every trigger', () => {
      const socket = createMockSocket();
      const handler = vi.fn();

      socket.on('message:chunk', handler);
      socket.trigger('message:chunk', 'a');
      socket.trigger('message:chunk', 'b');

      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('removes an on handler with off', () => {
      const socket = createMockSocket();
      const handler = vi.fn();

      socket.on('message:chunk', handler);
      socket.off('message:chunk', handler);
      socket.trigger('message:chunk');

      expect(handler).not.toHaveBeenCalled();
    });

    it('ignores triggers for events with no listeners', () => {
      const socket = createMockSocket();
      expect(() => socket.trigger('nothing:here')).not.toThrow();
    });
  });
});
