/**
 * Terminal store — output flow control (RU-12.2 v2 verify7 #24).
 * The client tells the server how much output it has drawn, so the server can
 * pause the shell while the screen lags behind.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTerminalStore } from '../terminalStore';

const mockSocket = vi.hoisted(() => ({
  emit: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  connected: true,
}));

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

type Handler = (...args: unknown[]) => void;
const handler = (event: string) =>
  mockSocket.on.mock.calls.filter((c) => c[0] === event).at(-1)![1] as Handler;
const acksSent = () =>
  mockSocket.emit.mock.calls.filter((c) => c[0] === 'terminal:ack').map((c) => c[1]);

describe('terminalStore output flow control (RU-12.2 v2 #24)', () => {
  const unregisters: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    useTerminalStore.setState({ terminals: new Map(), activeTerminalId: null, currentProjectSlug: null });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
  });

  afterEach(() => {
    unregisters.splice(0).forEach((u) => u());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
  });

  /** A renderer that holds each write until the test says it was drawn. */
  const renderer = (terminalId: string) => {
    const pending: Array<() => void> = [];
    const cb = vi.fn((_data: string, _replay: boolean | undefined, written: () => void) => {
      pending.push(written);
    });
    unregisters.push(useTerminalStore.getState().registerDataCallback(terminalId, cb));
    return { drawNext: () => pending.shift()!(), pendingCount: () => pending.length };
  };

  it('acks a chunk once it is drawn', () => {
    const onData = handler('terminal:data');
    const r = renderer('t1');

    onData({ terminalId: 't1', data: 'abc' });
    expect(acksSent()).toEqual([]);
    r.drawNext();
    expect(acksSent()).toEqual([{ terminalId: 't1', bytes: 3 }]);
  });

  it('batches acks while a backlog drains and flushes the rest when the queue empties', () => {
    const onData = handler('terminal:data');
    const r = renderer('t1');
    const piece = 'y'.repeat(10 * 1024);

    for (let i = 0; i < 5; i++) onData({ terminalId: 't1', data: piece });
    r.drawNext();
    r.drawNext();
    r.drawNext();
    expect(acksSent()).toEqual([]); // 30 KB drawn, more still queued
    r.drawNext();
    expect(acksSent()).toEqual([{ terminalId: 't1', bytes: 40 * 1024 }]); // batch reached
    r.drawNext();
    expect(acksSent()).toEqual([
      { terminalId: 't1', bytes: 40 * 1024 },
      { terminalId: 't1', bytes: 10 * 1024 }, // queue empty — nothing left owed
    ]);
  });

  it('waits for every renderer of the terminal before acking a chunk', () => {
    const onData = handler('terminal:data');
    const a = renderer('t1');
    const b = renderer('t1');
    onData({ terminalId: 't1', data: 'snap', replay: true }); // answers both mounts
    onData({ terminalId: 't1', data: 'xy' });

    a.drawNext();
    a.drawNext();
    expect(acksSent()).toEqual([]);
    b.drawNext();
    b.drawNext();
    expect(acksSent()).toEqual([{ terminalId: 't1', bytes: 6 }]);
  });

  it('acks output nobody renders at once — also with no terminal surface mounted', () => {
    const onData = handler('terminal:data');
    onData({ terminalId: 't9', data: 'unseen' });
    expect(acksSent()).toEqual([{ terminalId: 't9', bytes: 6 }]);

    // The last surface unmounts: output keeps arriving and must still be acked,
    // or the server would hold the shell paused until a surface came back.
    mockSocket.off.mockClear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    expect(mockSocket.off).not.toHaveBeenCalledWith('terminal:data', expect.any(Function));
    onData({ terminalId: 't9', data: 'later' });
    expect(acksSent()).toEqual([
      { terminalId: 't9', bytes: 6 },
      { terminalId: 't9', bytes: 5 },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any); // balance afterEach
  });

  it('never attaches the output handler twice', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const offs = mockSocket.off.mock.calls.filter((c) => c[0] === 'terminal:data').length;
    const ons = mockSocket.on.mock.calls.filter((c) => c[0] === 'terminal:data').length;
    expect(ons - offs).toBe(0); // every re-attach removed the previous one first
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
  });

  it('does not report output from before a disconnect against the next connection', () => {
    const onData = handler('terminal:data');
    const r = renderer('t1');
    onData({ terminalId: 't1', data: 'old' });

    handler('disconnect')();
    r.drawNext();
    expect(acksSent()).toEqual([]);

    onData({ terminalId: 't1', data: 'new' });
    r.drawNext();
    expect(acksSent()).toEqual([{ terminalId: 't1', bytes: 3 }]);
  });
});
