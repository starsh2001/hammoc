/**
 * A fake of socket.io-client's socket and manager for tests of the socket service and the
 * resume recovery (Story 66.1): several listeners per event on the socket and the manager,
 * the manager's options / timeout / engine, the engine's `upgrade`, and the probe's
 * `timeout(ms).emit(event, ack)` with the ack held for the test to answer.
 *
 * Use it from a `vi.mock('socket.io-client', …)` factory:
 *   vi.mock('socket.io-client', async () => {
 *     const { fakeIo } = await import('../../test-utils/socketIoClientMock');
 *     return { io: fakeIo };
 *   });
 * and read the sockets made from `fakeIoSockets`.
 */
import { vi } from 'vitest';

type Listener = (arg?: unknown) => void;

export interface FakeEngine {
  transport: { name: string };
  on: (event: string, cb: Listener) => void;
  fire: (event: string, arg?: unknown) => void;
}

export interface FakeProbe {
  ms: number;
  event: string;
  args: unknown[];
  /** Answer the probe: no argument = the server answered; an Error = the library's timeout. */
  answer: (err?: Error) => void;
}

export interface FakeIoSocket {
  connected: boolean;
  active: boolean;
  options: Record<string, unknown>;
  on: (event: string, cb: Listener) => void;
  off: (event: string, cb?: Listener) => void;
  emit: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  timeout: ReturnType<typeof vi.fn>;
  probes: FakeProbe[];
  io: {
    on: (event: string, cb: Listener) => void;
    off: (event: string, cb?: Listener) => void;
    opts: Record<string, unknown> & { transports?: string[] };
    timeout: ReturnType<typeof vi.fn>;
    engine: FakeEngine | null;
  };
  listenerCount: (event: string) => number;
  fire: (event: string, arg?: unknown) => void;
  fireIo: (event: string, arg?: unknown) => void;
  /** A handshake finished over `transport` — the manager's `open`. */
  open: (transport: 'websocket' | 'polling') => FakeEngine;
  /** The namespace connected (`connect`). */
  connectNow: () => void;
  /** The link dropped with `reason` (the manager closes, the socket disconnects). */
  drop: (reason?: string) => void;
}

export const fakeIoSockets: FakeIoSocket[] = [];

const add = (map: Map<string, Listener[]>, event: string, cb: Listener) =>
  map.set(event, [...(map.get(event) ?? []), cb]);
const remove = (map: Map<string, Listener[]>, event: string, cb?: Listener) =>
  map.set(event, (map.get(event) ?? []).filter((l) => cb && l !== cb));
const fireAll = (map: Map<string, Listener[]>, event: string, arg?: unknown) => {
  for (const l of [...(map.get(event) ?? [])]) l(arg);
};

export const fakeIo = vi.fn((_url: string, options: Record<string, unknown> = {}) => {
  const listeners = new Map<string, Listener[]>();
  const ioListeners = new Map<string, Listener[]>();
  const socket: FakeIoSocket = {
    connected: false,
    active: false,
    options,
    on: (event, cb) => { add(listeners, event, cb); },
    off: (event, cb) => { remove(listeners, event, cb); },
    emit: vi.fn(),
    connect: vi.fn(() => { socket.active = true; }),
    disconnect: vi.fn(() => {
      const was = socket.connected;
      socket.active = false;
      socket.connected = false;
      if (was) {
        socket.fireIo('close', 'forced close');
        socket.fire('disconnect', 'io client disconnect');
      }
    }),
    timeout: vi.fn((ms: number) => ({
      emit: (event: string, ...args: unknown[]) => {
        const ack = args.pop() as (err: Error | null) => void;
        socket.probes.push({ ms, event, args, answer: (err) => ack(err ?? null) });
      },
    })),
    probes: [],
    io: {
      on: (event, cb) => { add(ioListeners, event, cb); },
      off: (event, cb) => { remove(ioListeners, event, cb); },
      opts: { ...options, transports: Array.isArray(options.transports) ? [...(options.transports as string[])] : undefined },
      timeout: vi.fn(),
      engine: null,
    },
    listenerCount: (event) => (listeners.get(event) ?? []).length,
    fire: (event, arg) => fireAll(listeners, event, arg),
    fireIo: (event, arg) => fireAll(ioListeners, event, arg),
    open: (transport) => {
      const engineListeners = new Map<string, Listener[]>();
      const engine: FakeEngine = {
        transport: { name: transport },
        on: (event, cb) => { add(engineListeners, event, cb); },
        fire: (event, arg) => fireAll(engineListeners, event, arg),
      };
      socket.io.engine = engine;
      socket.fireIo('open');
      return engine;
    },
    connectNow: () => {
      socket.connected = true;
      socket.active = true;
      socket.fire('connect');
    },
    drop: (reason = 'transport close') => {
      socket.connected = false;
      socket.fireIo('close', reason);
      socket.fire('disconnect', reason);
    },
  };
  fakeIoSockets.push(socket);
  return socket;
});
