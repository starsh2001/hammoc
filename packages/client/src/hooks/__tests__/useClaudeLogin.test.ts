// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settleLoginStores } from '../../test-utils/loginStores';
import { renderHook, act } from '@testing-library/react';
import enAuth from '../../locales/en/auth.json';
import koAuth from '../../locales/ko/auth.json';
import jaAuth from '../../locales/ja/auth.json';
import zhAuth from '../../locales/zh-CN/auth.json';
import esAuth from '../../locales/es/auth.json';
import ptAuth from '../../locales/pt/auth.json';
import { useClaudeLogin, claudeLoginFailureKey } from '../useClaudeLogin';
import { useClaudeLoginStore } from '../../stores/loginFlowStore';

const listeners: Record<string, (...args: unknown[]) => void> = {};
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { listeners[event] = cb; }),
  off: vi.fn(),
  emit: vi.fn(),
};

vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

function fireEvent(event: string, data?: unknown) {
  listeners[event]?.(data);
}

/** Let the login store's deferred "left" check run. */
async function flushLeave() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe('useClaudeLogin', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
  });

  it('starts in idle phase by default', () => {
    const { result } = renderHook(() => useClaudeLogin());
    expect(result.current.phase).toBe('idle');
  });

  it('starts in initializing phase with autoStart', () => {
    const { result } = renderHook(() => useClaudeLogin({ autoStart: true }));
    expect(result.current.phase).toBe('initializing');
    expect(mockSocket.emit).toHaveBeenCalledWith('auth:start');
  });

  it('start() emits auth:start and resets state', () => {
    const { result } = renderHook(() => useClaudeLogin());
    act(() => { result.current.start(); });
    expect(result.current.phase).toBe('initializing');
    expect(mockSocket.emit).toHaveBeenCalledWith('auth:start');
  });

  it('selectMethod() emits auth:select-method', () => {
    const { result } = renderHook(() => useClaudeLogin());
    act(() => { result.current.selectMethod(1); });
    expect(mockSocket.emit).toHaveBeenCalledWith('auth:select-method', { method: 1 });
  });

  it('submitCode() emits auth:submit-code with trimmed code', () => {
    const { result } = renderHook(() => useClaudeLogin());
    act(() => { result.current.setCode('  abc123  '); });
    act(() => { result.current.submitCode(); });
    expect(mockSocket.emit).toHaveBeenCalledWith('auth:submit-code', { code: 'abc123' });
    expect(result.current.phase).toBe('completing');
  });

  it('submitCode() does nothing when code is empty', () => {
    const { result } = renderHook(() => useClaudeLogin());
    act(() => { result.current.submitCode(); });
    expect(mockSocket.emit).not.toHaveBeenCalledWith('auth:submit-code', expect.anything());
  });

  it('handles happy path: method-prompt → url → code-prompt → complete', () => {
    const onComplete = vi.fn();
    const { result } = renderHook(() => useClaudeLogin({ onComplete }));

    act(() => { fireEvent('auth:method-prompt'); });
    // Subscription-only: the method menu auto-selects option 1 and advances straight to
    // awaiting-auth (no chooser surfaced).
    expect(result.current.phase).toBe('awaiting-auth');
    expect(mockSocket.emit).toHaveBeenCalledWith('auth:select-method', { method: 1 });

    act(() => { fireEvent('auth:url', { url: 'https://example.com/oauth' }); });
    expect(result.current.phase).toBe('awaiting-auth');
    expect(result.current.url).toBe('https://example.com/oauth');

    act(() => { fireEvent('auth:code-prompt'); });
    expect(result.current.phase).toBe('code-input');

    const mockAccount = { email: 'test@example.com' };
    act(() => { fireEvent('auth:complete', { account: mockAccount }); });
    expect(result.current.phase).toBe('done');
    expect(onComplete).toHaveBeenCalledWith(mockAccount);
  });

  it('handles error event', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useClaudeLogin({ onError }));

    act(() => { result.current.start(); });
    act(() => { fireEvent('auth:error', { message: 'Auth failed' }); });
    expect(result.current.phase).toBe('error');
    expect(result.current.errorMsg).toBe('Auth failed');
    expect(onError).toHaveBeenCalledWith('Auth failed');
  });

  it('keeps the failure kind the server sent, and clears it on a new start (RU-06.2 v2 #20)', () => {
    const { result } = renderHook(() => useClaudeLogin());

    act(() => { result.current.start(); });
    act(() => { fireEvent('auth:error', { message: 'Login timed out', reason: 'timeout' }); });
    expect(result.current.errorReason).toBe('timeout');

    act(() => { result.current.start(); });
    expect(result.current.errorReason).toBeNull();
    expect(result.current.errorMsg).toBeNull();
  });

  // RU-08 v2 #49: the login store listens, not the screen — it stops once the screen is left
  // (the next tick, when no Claude login screen came back).
  it('stops listening once the last login screen is left', async () => {
    const { unmount } = renderHook(() => useClaudeLogin());
    unmount();
    expect(mockSocket.off).not.toHaveBeenCalled();
    await flushLeave();
    expect(mockSocket.off).toHaveBeenCalledWith('auth:method-prompt', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('auth:url', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('auth:code-prompt', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('auth:complete', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('auth:error', expect.any(Function));
  });

  // RU-06.2 v2 #5: the server disposes a connection's login session — silently — when that
  // connection drops, so nothing would ever answer the login again.
  it('settles an in-flight login as failed when the connection drops', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useClaudeLogin({ onError }));
    act(() => { result.current.start(); });
    act(() => { fireEvent('auth:url', { url: 'https://example.com/oauth' }); });

    act(() => { fireEvent('disconnect', 'transport close'); });

    expect(result.current.phase).toBe('error');
    // Worded by the client, not a server diagnostic (RU-06.2 v2 #20).
    expect(result.current.errorReason).toBe('connection-lost');
    expect(result.current.errorMsg).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('ignores a dropped connection when no login is running', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useClaudeLogin({ onError }));
    act(() => { fireEvent('disconnect', 'transport close'); });
    expect(result.current.phase).toBe('idle');
    expect(onError).not.toHaveBeenCalled();
  });

  // RU-06.2 v2 #16: leaving the login screen must end the server's login PTY. RU-08 v2 #49:
  // "left" is decided on the next tick — no Claude login screen mounted again by then.
  it('cancels the server-side login on the next tick when unmounted mid-login', async () => {
    const { result, unmount } = renderHook(() => useClaudeLogin());
    act(() => { result.current.start(); });
    act(() => { fireEvent('auth:code-prompt'); });

    unmount();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('auth:cancel');
    await flushLeave();

    expect(mockSocket.emit.mock.calls.filter(([e]) => e === 'auth:cancel')).toHaveLength(1);
    expect(useClaudeLoginStore.getState().phase).toBe('idle');
  });

  it('sends no cancel for a login that never started or already finished', async () => {
    const idle = renderHook(() => useClaudeLogin());
    idle.unmount();

    const done = renderHook(() => useClaudeLogin());
    act(() => { done.result.current.start(); });
    act(() => { fireEvent('auth:complete', { account: null }); });
    done.unmount();
    await flushLeave();

    expect(mockSocket.emit).not.toHaveBeenCalledWith('auth:cancel');
  });
});

// RU-06.1 v2 verify17 new-A: a login stopped on a screen the engine never moved past (its
// first-run theme picker) is worded as that, in every UI language — not as the generic failure.
describe('claudeLoginFailureKey — unexpected-screen', () => {
  it('maps to its own message, present in all six locales', () => {
    const key = claudeLoginFailureKey('unexpected-screen');
    expect(key).toBe('loginFlow.errors.unexpectedScreen');
    const locales = { en: enAuth, ko: koAuth, ja: jaAuth, 'zh-CN': zhAuth, es: esAuth, pt: ptAuth };
    for (const [locale, auth] of Object.entries(locales)) {
      expect(typeof auth.loginFlow.errors.unexpectedScreen, locale).toBe('string');
    }
  });
});
