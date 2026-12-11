/**
 * Mock Socket.io Client for Testing
 * Story 1.4: WebSocket Server Setup
 */

import { vi } from 'vitest';

type EventHandler = (...args: unknown[]) => void;

export interface MockSocket {
  on: ReturnType<typeof vi.fn>;
  /**
   * One-shot listener (Story 47.5). Real socket.io semantics: fires at most once, then removes
   * itself. NOT an alias for `on` — production code re-arms `once('stream:complete-messages')` on
   * every stop, so an aliased listener would accumulate and one later confirmed copy would clear
   * EVERY past stop's watchdog, letting a later test in the same file pass on that side effect.
   */
  once: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  connected: boolean;
  /** socket.io's `active`: connected or a (re)connection under way. */
  active: boolean;
  io: {
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
  };
  trigger: (event: string, data?: unknown) => void;
  simulateConnect: () => void;
  simulateDisconnect: () => void;
  simulateReconnectAttempt: (attempt: number) => void;
  simulateReconnectFailed: () => void;
  simulateConnectError: (error: Error) => void;
}

/**
 * Create a mock socket instance for testing
 */
export function createMockSocket(): MockSocket {
  const handlers = new Map<string, Set<EventHandler>>();
  const ioHandlers = new Map<string, Set<EventHandler>>();
  // Handlers registered via once() — same registry as on(), flagged so trigger() removes them
  // after their single call. `off` clears the flag too, so a one-shot can be cancelled before firing.
  const onceHandlers = new Set<EventHandler>();

  const addHandler = (event: string, handler: EventHandler) => {
    if (!handlers.has(event)) {
      handlers.set(event, new Set());
    }
    handlers.get(event)!.add(handler);
  };

  const removeHandler = (event: string, handler: EventHandler) => {
    const eventHandlers = handlers.get(event);
    if (eventHandlers) {
      eventHandlers.delete(handler);
    }
    onceHandlers.delete(handler);
  };

  const addIoHandler = (event: string, handler: EventHandler) => {
    if (!ioHandlers.has(event)) {
      ioHandlers.set(event, new Set());
    }
    ioHandlers.get(event)!.add(handler);
  };

  const removeIoHandler = (event: string, handler: EventHandler) => {
    const eventHandlers = ioHandlers.get(event);
    if (eventHandlers) {
      eventHandlers.delete(handler);
    }
  };

  const trigger = (event: string, data?: unknown) => {
    const eventHandlers = handlers.get(event);
    if (!eventHandlers) return;
    // Snapshot: one-shot handlers de-register themselves during this walk, and a handler may
    // register another listener for the same event (production re-arms `once` per stop).
    for (const handler of [...eventHandlers]) {
      if (onceHandlers.has(handler)) {
        onceHandlers.delete(handler);
        eventHandlers.delete(handler);
      }
      handler(data);
    }
  };

  const triggerIo = (event: string, data?: unknown) => {
    ioHandlers.get(event)?.forEach((handler) => handler(data));
  };

  const mockSocket: MockSocket = {
    on: vi.fn((event: string, handler: EventHandler) => {
      addHandler(event, handler);
      return mockSocket;
    }),
    once: vi.fn((event: string, handler: EventHandler) => {
      addHandler(event, handler);
      onceHandlers.add(handler);
      return mockSocket;
    }),
    off: vi.fn((event: string, handler: EventHandler) => {
      removeHandler(event, handler);
      return mockSocket;
    }),
    emit: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    connected: false,
    active: false,
    io: {
      on: vi.fn((event: string, handler: EventHandler) => {
        addIoHandler(event, handler);
        return mockSocket.io;
      }),
      off: vi.fn((event: string, handler: EventHandler) => {
        removeIoHandler(event, handler);
        return mockSocket.io;
      }),
    },
    trigger,
    simulateConnect() {
      this.connected = true;
      trigger('connect');
    },
    simulateDisconnect() {
      this.connected = false;
      trigger('disconnect');
    },
    simulateReconnectAttempt(attempt: number) {
      triggerIo('reconnect_attempt', attempt);
    },
    simulateReconnectFailed() {
      triggerIo('reconnect_failed');
    },
    simulateConnectError(error: Error) {
      trigger('connect_error', error);
    },
  };

  return mockSocket;
}
