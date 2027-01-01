/**
 * Story 66.1 — what a resume does (the story's Testing table, rows 1–12).
 *
 * The screen comes back (visibilitychange / BFCache pageshow / online): a connection that
 * is down reconnects at once; one that looks up is checked with a round trip — answered,
 * nothing happens; unanswered or dropped, it reconnects. A reconnect that has not connected
 * within 4 s is abandoned once. Triggers during a resume merge into it, and each resume
 * ends with one report to the server.
 *
 * Real hook and socket service; socket.io-client is a fake (test-utils/socketIoClientMock):
 * a probe is answered by the test — no argument = the server answered, an Error = the
 * library's 2 s limit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { MockInstance } from 'vitest';
import type { ResumeReport } from '@hammoc/shared';
import type { FakeIoSocket } from '../../test-utils/socketIoClientMock';

vi.mock('socket.io-client', async () => {
  const { fakeIo } = await import('../../test-utils/socketIoClientMock');
  return { io: fakeIo };
});

let visibility: DocumentVisibilityState = 'visible';
let unmount: (() => void) | null = null;
let nowSpy: MockInstance<() => number> | null = null;

/** A signed-in tab whose connection is up (or already down), with the resume hook mounted. */
async function setup({ connected = true }: { connected?: boolean } = {}) {
  const socketMod = await import('../../services/socket');
  const loginState = await import('../../services/loginState');
  const { useAuthStore } = await import('../../stores/authStore');
  const { useMessageStore } = await import('../../stores/messageStore');
  const { useAppResumeRecovery } = await import('../useAppResumeRecovery');
  const recheckAuth = vi.fn().mockResolvedValue(undefined);
  useAuthStore.setState({ recheckAuth });

  socketMod.setSocketConnectionAllowed(true);
  const socket = socketMod.getSocket() as unknown as FakeIoSocket;
  socket.open('websocket');
  socket.connectNow();
  if (!connected) socket.drop('transport close');
  socket.connect.mockClear();
  socket.disconnect.mockClear();
  socket.emit.mockClear();

  unmount = renderHook(() => useAppResumeRecovery()).unmount;
  return { socketMod, loginState, useMessageStore, recheckAuth, socket };
}

function hide() {
  visibility = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
}
function show() {
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
}
function pageshow() {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { value: true });
  window.dispatchEvent(event);
}
function online() {
  window.dispatchEvent(new Event('online'));
}
/** The round-trip check settles in a promise — let it land. */
async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
function reports(socket: FakeIoSocket): ResumeReport[] {
  return socket.emit.mock.calls
    .filter(([event]) => event === 'connection:resume-report')
    .map(([, report]) => report as ResumeReport);
}

describe('Story 66.1 — a resume', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    // The resume measures its steps on performance.now — follow the fake clock.
    nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  });
  afterEach(() => {
    unmount?.();
    unmount = null;
    nowSpy?.mockRestore();
    vi.useRealTimers();
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it('1 · down on return: reconnects at once — no check — with the watchdog armed', async () => {
    const { socket } = await setup({ connected: false });

    hide();
    vi.advanceTimersByTime(60_000);
    show();

    expect(socket.probes).toHaveLength(0);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4_000);
    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('2 · alive (answered in 300 ms): no disconnect, no re-join, reported "verified"', async () => {
    const { socket } = await setup();

    hide();
    vi.advanceTimersByTime(30_000);
    show();
    expect(socket.probes).toHaveLength(1);
    expect(socket.probes[0]).toMatchObject({ ms: 2_000, event: 'connection:probe' });
    vi.advanceTimersByTime(300);
    socket.probes[0].answer();
    await settle();

    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
    // Nothing but the report — no session:join, no project:join.
    expect(socket.emit.mock.calls.map(([event]) => event)).toEqual(['connection:resume-report']);
    expect(reports(socket)).toEqual([{
      outcome: 'verified',
      trigger: 'visibilitychange',
      hiddenMs: 30_000,
      verifyMs: 300,
      connectMs: null,
      resyncMs: null,
      attempts: 0,
      watchdog: false,
      transport: 'websocket',
    }]);
  });

  it('3 · dead without knowing it (no answer in 2 s): reconnects', async () => {
    const { socket } = await setup();

    hide();
    show();
    vi.advanceTimersByTime(2_000);
    socket.probes[0].answer(new Error('operation has timed out'));
    await settle();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    socket.open('websocket');
    socket.connectNow();
    expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'verify-timeout', attempts: 1 })]);
  });

  it('4 · the link drops during the check: reconnects at once, without waiting out the limit', async () => {
    const { socket } = await setup();

    hide();
    show();
    socket.drop('ping timeout');
    await settle();

    expect(socket.connect).toHaveBeenCalledTimes(1);
    socket.open('websocket');
    socket.connectNow();
    expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'verify-dropped', verifyMs: null, connectMs: 0 })]);
  });

  it('5 · the library already reconnected while hidden: verified, nothing else', async () => {
    const { socket } = await setup();

    hide();
    socket.drop('transport close');
    vi.advanceTimersByTime(5_000);
    socket.fireIo('reconnect_attempt', 1);
    socket.open('websocket');
    socket.connectNow();
    socket.emit.mockClear();
    show();
    socket.probes[0].answer();
    await settle();

    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
    expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'verified', attempts: 0 })]);
  });

  it('6 · not connected 4 s after the reconnect: abandoned once, polling first, and the next attempt connects', async () => {
    const { socket } = await setup({ connected: false });

    hide();
    show();
    vi.advanceTimersByTime(4_000);

    expect(socket.connect).toHaveBeenCalledTimes(2);
    expect(socket.io.opts.transports).toEqual(['polling', 'websocket']);
    socket.open('polling');
    socket.connectNow();
    expect(reports(socket)).toEqual([expect.objectContaining({
      outcome: 'already-down',
      connectMs: 4_000,
      attempts: 2,
      watchdog: true,
      transport: 'polling',
    })]);
  });

  it('7 · the second attempt hangs too: no more watchdog — the library carries on, the report waits for it', async () => {
    const { socket } = await setup({ connected: false });

    hide();
    show();
    vi.advanceTimersByTime(4_000);
    vi.advanceTimersByTime(60_000);

    expect(socket.connect).toHaveBeenCalledTimes(2);
    expect(reports(socket)).toEqual([]);
    socket.fireIo('reconnect_attempt', 1);
    socket.open('websocket');
    socket.connectNow();
    expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'already-down', attempts: 3, watchdog: true })]);
  });

  describe('8 · an in-app login in flight', () => {
    it('answered: verified as usual', async () => {
      const { socket, loginState } = await setup();
      loginState.setLoginInProgress('claude', true);

      hide();
      show();
      socket.probes[0].answer();
      await settle();

      expect(socket.disconnect).not.toHaveBeenCalled();
      expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'verified' })]);
    });

    it('no answer: the connection is kept (the login is bound to it) — reported "login-held"', async () => {
      const { socket, loginState } = await setup();
      loginState.setLoginInProgress('codex', true);

      hide();
      show();
      vi.advanceTimersByTime(2_000);
      socket.probes[0].answer(new Error('operation has timed out'));
      await settle();

      expect(socket.disconnect).not.toHaveBeenCalled();
      expect(socket.connect).not.toHaveBeenCalled();
      expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'login-held', attempts: 0 })]);
    });

    it('already down: reconnects', async () => {
      const { socket, loginState } = await setup({ connected: false });
      loginState.setLoginInProgress('claude', true);

      hide();
      show();

      expect(socket.connect).toHaveBeenCalledTimes(1);
    });

    it('dropped during the check: reconnects', async () => {
      const { socket, loginState } = await setup();
      loginState.setLoginInProgress('claude', true);

      hide();
      show();
      socket.drop('ping timeout');
      await settle();

      expect(socket.connect).toHaveBeenCalledTimes(1);
    });
  });

  it('9 · visibilitychange, pageshow and online in a row: one check, one reconnect, one report', async () => {
    const { socket } = await setup();

    hide();
    show();
    pageshow();
    online();
    expect(socket.probes).toHaveLength(1);

    socket.probes[0].answer(new Error('operation has timed out'));
    await settle();
    online(); // inside the watched reconnect
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(socket.probes).toHaveLength(1);

    socket.open('websocket');
    socket.connectNow();
    expect(reports(socket)).toEqual([expect.objectContaining({ trigger: 'visibilitychange', outcome: 'verify-timeout' })]);
  });

  it('10 · the connection is not allowed (signed out): nothing at all', async () => {
    const { socket, socketMod } = await setup();
    socketMod.setSocketConnectionAllowed(false);
    socket.connect.mockClear();
    socket.disconnect.mockClear();
    socket.emit.mockClear();

    hide();
    show();
    pageshow();
    online();
    vi.advanceTimersByTime(10_000);

    expect(socket.probes).toHaveLength(0);
    expect(socket.connect).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  it('11 · hidden over 5 minutes: the sign-in is re-checked once', async () => {
    const { socket, recheckAuth } = await setup();

    hide();
    vi.advanceTimersByTime(5 * 60_000);
    show();
    expect(recheckAuth).not.toHaveBeenCalled();
    socket.probes[0].answer();
    await settle();

    hide();
    vi.advanceTimersByTime(5 * 60_000 + 1);
    show();
    pageshow();
    online();
    expect(recheckAuth).toHaveBeenCalledTimes(1);
  });

  describe('12 · one report per resume, with the steps it took', () => {
    it('reconnected and re-synced: every step measured from the return', async () => {
      const { socket, useMessageStore } = await setup();
      useMessageStore.setState({ currentSessionId: 's1' });

      hide();
      vi.advanceTimersByTime(120_000);
      show();
      vi.advanceTimersByTime(2_000);
      socket.probes[0].answer(new Error('operation has timed out'));
      await settle();
      vi.advanceTimersByTime(500);
      socket.open('websocket');
      socket.connectNow();
      online(); // during the re-sync: merged
      vi.advanceTimersByTime(200);
      socket.fire('stream:status', { sessionId: 'another' }); // not this conversation
      vi.advanceTimersByTime(100);
      socket.fire('stream:status', { sessionId: 's1' });

      expect(reports(socket)).toEqual([{
        outcome: 'verify-timeout',
        trigger: 'visibilitychange',
        hiddenMs: 120_000,
        verifyMs: null,
        connectMs: 2_500,
        resyncMs: 2_800,
        attempts: 1,
        watchdog: false,
        transport: 'websocket',
      }]);
      socket.fire('stream:status', { sessionId: 's1' });
      expect(reports(socket)).toHaveLength(1);
    });

    it('the re-join answer never comes: reported without it 15 s after the connect', async () => {
      const { socket, useMessageStore } = await setup({ connected: false });
      useMessageStore.setState({ currentSessionId: 's1' });

      hide();
      show();
      socket.open('websocket');
      socket.connectNow();
      vi.advanceTimersByTime(14_999);
      expect(reports(socket)).toEqual([]);
      vi.advanceTimersByTime(1);

      expect(reports(socket)).toEqual([expect.objectContaining({ outcome: 'already-down', connectMs: 0, resyncMs: null })]);
    });

    it('a trigger after the watched window takes over: the previous resume is reported as it stood', async () => {
      const { socket } = await setup({ connected: false });

      hide();
      show();
      vi.advanceTimersByTime(4_000); // the watchdog
      vi.advanceTimersByTime(30_000);
      online();

      expect(reports(socket)).toEqual([expect.objectContaining({
        trigger: 'visibilitychange',
        outcome: 'already-down',
        connectMs: null,
        attempts: 2,
        watchdog: true,
        transport: null,
      })]);
      expect(socket.connect).toHaveBeenCalledTimes(3);
      socket.open('websocket');
      socket.connectNow();
      expect(reports(socket)).toHaveLength(2);
      expect(reports(socket)[1]).toMatchObject({ trigger: 'online', outcome: 'already-down', attempts: 1, watchdog: false });
    });

    it('unmounted mid-resume: nothing more is reported', async () => {
      const { socket } = await setup();

      hide();
      show();
      unmount?.();
      unmount = null;
      socket.probes[0].answer(new Error('operation has timed out'));
      await settle();

      expect(socket.connect).not.toHaveBeenCalled();
      expect(reports(socket)).toEqual([]);
    });
  });
});
