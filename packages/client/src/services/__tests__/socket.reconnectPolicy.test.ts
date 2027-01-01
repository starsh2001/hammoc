/**
 * Story 66.1 — the socket service's attempt policy, resume watchdog and round-trip check.
 *
 * - An attempt opens WebSocket first with a 6 s handshake limit; consecutive timed-out
 *   attempts double it — 12 s, then 20 s where it stays; a handshake brings it back to 6 s.
 * - An attempt that failed before its handshake (a WebSocket refused, or held open with no
 *   answer until the limit) sends the next one polling first; WebSocket working again — opened
 *   directly or upgraded to — puts it first again. A live link's error changes nothing.
 * - The resume watchdog abandons a reconnect that has not connected within 4 s — once — and
 *   is the only place besides the resume itself that forces one (the consecutive-error reset
 *   is gone: every attempt is a new engine, so its stale-sid premise no longer holds).
 * - The round-trip check answers once: the server's answer, the 2 s limit, or the drop.
 *
 * Real socket service; socket.io-client is a fake (test-utils/socketIoClientMock).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FakeIoSocket } from '../../test-utils/socketIoClientMock';

vi.mock('socket.io-client', async () => {
  const { fakeIo } = await import('../../test-utils/socketIoClientMock');
  return { io: fakeIo };
});

async function signedInSocket() {
  const mod = await import('../socket');
  mod.setSocketConnectionAllowed(true);
  const socket = mod.getSocket() as unknown as FakeIoSocket;
  socket.open('websocket');
  socket.connectNow();
  socket.connect.mockClear();
  socket.disconnect.mockClear();
  socket.io.timeout.mockClear();
  return { mod, socket };
}

/** An attempt that never finished its handshake ends in the manager's `error`. */
function attemptFails(socket: FakeIoSocket, message: string) {
  socket.connected = false;
  socket.fireIo('error', new Error(message));
}

describe('Story 66.1 — the attempt policy', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('opens WebSocket first with a 6 s handshake limit, falling to polling within an attempt', async () => {
    const mod = await import('../socket');
    const socket = mod.getSocket() as unknown as FakeIoSocket;
    expect(socket.options).toMatchObject({
      timeout: mod.ATTEMPT_TIMEOUT_MS,
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
    });
    expect(mod.ATTEMPT_TIMEOUT_MS).toBe(6_000);
    expect(mod.ATTEMPT_TIMEOUT_MAX_MS).toBe(20_000);
    expect(mod.RESUME_WATCHDOG_MS).toBe(4_000);
    expect(mod.VERIFY_TIMEOUT_MS).toBe(2_000);
  });

  it('consecutive timed-out attempts double the limit — 12 s, then 20 s where it stays; a handshake brings back 6 s', async () => {
    const { socket } = await signedInSocket();
    socket.drop('ping timeout');

    attemptFails(socket, 'timeout');
    attemptFails(socket, 'timeout');
    attemptFails(socket, 'timeout');
    expect(socket.io.timeout.mock.calls).toEqual([[12_000], [20_000]]);

    socket.open('websocket');
    expect(socket.io.timeout).toHaveBeenLastCalledWith(6_000);
  });

  it('an attempt that failed before its handshake sends the next one polling first; an upgrade to WebSocket puts it first again', async () => {
    const { socket } = await signedInSocket();
    socket.drop('transport close');

    attemptFails(socket, 'websocket error');
    expect(socket.io.opts.transports).toEqual(['polling', 'websocket']);
    // A refusal is not a timeout — the limit stays.
    expect(socket.io.timeout).not.toHaveBeenCalled();

    const engine = socket.open('polling');
    expect(socket.io.opts.transports).toEqual(['polling', 'websocket']);
    engine.fire('upgrade', { name: 'websocket' });
    expect(socket.io.opts.transports).toEqual(['websocket', 'polling']);
  });

  it('a WebSocket held open with no answer (the attempt times out) goes polling first too', async () => {
    const { socket } = await signedInSocket();
    socket.drop('transport close');

    attemptFails(socket, 'timeout');
    expect(socket.io.opts.transports).toEqual(['polling', 'websocket']);
  });

  it('opened over WebSocket directly: WebSocket first again', async () => {
    const { socket } = await signedInSocket();
    socket.drop('transport close');
    attemptFails(socket, 'websocket error');

    socket.open('websocket');
    expect(socket.io.opts.transports).toEqual(['websocket', 'polling']);
  });

  it("a live link's error changes neither the order nor the limit", async () => {
    const { socket } = await signedInSocket();

    socket.fireIo('error', new Error('timeout'));

    expect(socket.io.timeout).not.toHaveBeenCalled();
    expect(socket.io.opts.transports).toEqual(['websocket', 'polling']);
  });
});

describe('Story 66.1 — the resume watchdog', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('forces a fresh attempt at once; connected within 4 s, it stays quiet', async () => {
    const { mod, socket } = await signedInSocket();
    const fired = vi.fn();

    mod.reconnectWithWatchdog(fired);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3_000);
    socket.open('websocket');
    socket.connectNow();
    vi.advanceTimersByTime(30_000);

    expect(fired).not.toHaveBeenCalled();
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it('no connect in 4 s: abandoned once more, the next attempt polling first — then left to the library', async () => {
    const { mod, socket } = await signedInSocket();
    const fired = vi.fn();

    mod.reconnectWithWatchdog(fired);
    vi.advanceTimersByTime(3_999);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    expect(fired).toHaveBeenCalledTimes(1);
    expect(socket.disconnect).toHaveBeenCalledTimes(2);
    expect(socket.connect).toHaveBeenCalledTimes(2);
    expect(socket.io.opts.transports).toEqual(['polling', 'websocket']);

    // The second attempt hangs too: the watchdog does not fire again.
    vi.advanceTimersByTime(60_000);
    expect(fired).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('a handshake done but not yet connected is not a hung WebSocket — the order stays', async () => {
    const { mod, socket } = await signedInSocket();

    mod.reconnectWithWatchdog();
    socket.open('websocket');
    vi.advanceTimersByTime(4_000);

    expect(socket.connect).toHaveBeenCalledTimes(2);
    expect(socket.io.opts.transports).toEqual(['websocket', 'polling']);
  });

  it('reconnect errors during a watched attempt add no forced reconnect — one place forces it', async () => {
    const { mod, socket } = await signedInSocket();

    mod.reconnectWithWatchdog();
    for (let i = 0; i < 3; i++) socket.fireIo('reconnect_error', new Error(`e${i}`));
    vi.advanceTimersByTime(4_000);

    // The resume's own attempt and the watchdog's — nothing else.
    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('a second resume replaces the first watchdog — never two at once', async () => {
    const { mod, socket } = await signedInSocket();
    const first = vi.fn();
    const second = vi.fn();

    mod.reconnectWithWatchdog(first);
    vi.advanceTimersByTime(2_000);
    mod.reconnectWithWatchdog(second);
    vi.advanceTimersByTime(4_000);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(3);
  });

  it('does nothing while the connection is not allowed', async () => {
    const { mod, socket } = await signedInSocket();
    mod.setSocketConnectionAllowed(false);
    socket.connect.mockClear();

    mod.reconnectWithWatchdog();
    vi.advanceTimersByTime(10_000);

    expect(socket.connect).not.toHaveBeenCalled();
  });

  it('counts the attempts started — forced ones and the library’s', async () => {
    const { mod, socket } = await signedInSocket();
    const before = mod.connectionAttemptCount();

    mod.reconnectWithWatchdog();
    socket.fireIo('reconnect_attempt', 1);
    vi.advanceTimersByTime(4_000);

    expect(mod.connectionAttemptCount() - before).toBe(3);
  });
});

describe('Story 66.1 — the round-trip check', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('asks the server with a 2 s limit and answers ok with the round trip', async () => {
    const { mod, socket } = await signedInSocket();

    const result = mod.verifyConnection();
    expect(socket.timeout).toHaveBeenCalledWith(2_000);
    expect(socket.probes).toHaveLength(1);
    expect(socket.probes[0].event).toBe('connection:probe');
    socket.probes[0].answer();

    await expect(result).resolves.toMatchObject({ ok: true, rttMs: expect.any(Number) });
  });

  it('no answer within the limit: timeout', async () => {
    const { mod, socket } = await signedInSocket();

    const result = mod.verifyConnection();
    socket.probes[0].answer(new Error('operation has timed out'));

    await expect(result).resolves.toEqual({ ok: false, reason: 'timeout' });
  });

  it('the link drops during the check: dropped at once, and a late answer changes nothing', async () => {
    const { mod, socket } = await signedInSocket();
    const settled = vi.fn();

    const result = mod.verifyConnection().then((r) => { settled(r); return r; });
    socket.drop('ping timeout');
    await expect(result).resolves.toEqual({ ok: false, reason: 'dropped' });

    socket.probes[0].answer();
    await Promise.resolve();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount('disconnect')).toBe(1); // only the service's own server-disconnect watch
  });

  it('a link already down: dropped without a probe', async () => {
    const { mod, socket } = await signedInSocket();
    socket.drop('transport close');

    await expect(mod.verifyConnection()).resolves.toEqual({ ok: false, reason: 'dropped' });
    expect(socket.probes).toHaveLength(0);
  });

  it('names the live transport, none when down', async () => {
    const { mod, socket } = await signedInSocket();
    expect(mod.currentTransport()).toBe('websocket');
    socket.open('polling');
    expect(mod.currentTransport()).toBe('polling');
    socket.drop();
    expect(mod.currentTransport()).toBeNull();
  });
});
