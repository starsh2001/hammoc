// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { settleLoginStores } from '../../test-utils/loginStores';
import { renderHook, act } from '@testing-library/react';
import { useCodexLogin } from '../useCodexLogin';
import { isLoginInProgress } from '../../services/loginState';
import { useCodexLoginStore } from '../../stores/loginFlowStore';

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

const MOCK_STATUS = {
  cliInstalled: true,
  authenticated: true,
  version: 'codex-cli 0.107.0',
  authMode: 'chatgpt',
  account: { email: 'dev@example.com', planType: 'plus' },
  pinnedVersion: '0.159.3',
  platformSupported: true,
  install: { phase: 'idle' },
};

describe('useCodexLogin', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
  });

  it('starts in idle phase', () => {
    const { result } = renderHook(() => useCodexLogin());
    expect(result.current.phase).toBe('idle');
    expect(result.current.url).toBeNull();
    expect(result.current.userCode).toBeNull();
  });

  it('start() emits codex-auth:start and enters initializing', () => {
    const { result } = renderHook(() => useCodexLogin());
    act(() => { result.current.start(); });
    expect(result.current.phase).toBe('initializing');
    expect(mockSocket.emit).toHaveBeenCalledWith('codex-auth:start');
  });

  it('handles happy path: url+code → awaiting-auth → complete carries the fresh status', () => {
    const onComplete = vi.fn();
    const { result } = renderHook(() => useCodexLogin({ onComplete }));

    act(() => { result.current.start(); });
    act(() => { fireEvent('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' }); });
    expect(result.current.phase).toBe('awaiting-auth');
    expect(result.current.url).toBe('https://auth.openai.com/codex/device');
    expect(result.current.userCode).toBe('99AB-CDE9F');

    act(() => { fireEvent('codex-auth:complete', { status: MOCK_STATUS }); });
    expect(result.current.phase).toBe('done');
    expect(onComplete).toHaveBeenCalledWith(MOCK_STATUS);
  });

  it('handles error event and retry restarts the flow', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useCodexLogin({ onError }));

    act(() => { result.current.start(); });
    act(() => { fireEvent('codex-auth:error', { message: 'Login timed out' }); });
    expect(result.current.phase).toBe('error');
    expect(result.current.errorMsg).toBe('Login timed out');
    expect(onError).toHaveBeenCalledWith('Login timed out');

    act(() => { result.current.start(); });
    expect(result.current.phase).toBe('initializing');
    expect(result.current.errorMsg).toBeNull();
    expect(mockSocket.emit).toHaveBeenCalledTimes(2);
  });

  it('sets loginInProgress during active phases and clears it on settle', () => {
    const { result } = renderHook(() => useCodexLogin());
    // Mounted idle → inactive
    expect(isLoginInProgress()).toBe(false);

    act(() => { result.current.start(); });
    expect(isLoginInProgress()).toBe(true);

    act(() => { fireEvent('codex-auth:url', { url: 'https://x', userCode: 'AAAA-BBBBB' }); });
    expect(isLoginInProgress()).toBe(true);

    act(() => { fireEvent('codex-auth:complete', { status: MOCK_STATUS }); });
    expect(isLoginInProgress()).toBe(false);
  });

  // RU-08 v2 #49: "left" = no Codex login screen came back by the next tick — then the server's
  // login child is cancelled (codex-auth:cancel, the Claude rule) and the flag clears.
  it('on leaving mid-login: cancels the login child on the next tick and clears loginInProgress', async () => {
    const { result, unmount } = renderHook(() => useCodexLogin());
    act(() => { result.current.start(); });
    expect(isLoginInProgress()).toBe(true);
    unmount();
    expect(isLoginInProgress()).toBe(true);
    expect(mockSocket.emit).not.toHaveBeenCalledWith('codex-auth:cancel');

    await flushLeave();

    expect(mockSocket.emit.mock.calls.filter(([e]) => e === 'codex-auth:cancel')).toHaveLength(1);
    expect(isLoginInProgress()).toBe(false);
    expect(useCodexLoginStore.getState().phase).toBe('idle');
  });

  it('a settled login sends no cancel when left', async () => {
    const { result, unmount } = renderHook(() => useCodexLogin());
    act(() => { result.current.start(); });
    act(() => { fireEvent('codex-auth:complete', { status: MOCK_STATUS }); });
    unmount();
    await flushLeave();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('codex-auth:cancel');
  });

  it('stops listening once the last login screen is left', async () => {
    const { unmount } = renderHook(() => useCodexLogin());
    unmount();
    expect(mockSocket.off).not.toHaveBeenCalled();
    await flushLeave();
    expect(mockSocket.off).toHaveBeenCalledWith('codex-auth:url', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('codex-auth:complete', expect.any(Function));
    expect(mockSocket.off).toHaveBeenCalledWith('codex-auth:error', expect.any(Function));
  });
});
