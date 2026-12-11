// @vitest-environment jsdom
/**
 * useCodexStatus push-refresh tests (Story 41.6 Task 6.3) + the EngineSelector
 * push-reaction integration (real hook, mocked transport): AC4's promise is that a
 * server-observed login/logout flips every consumer WITHOUT a page refresh.
 */
import { renderHook, act, waitFor, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useCodexStatus } from '../useCodexStatus';
import { EngineSelector } from '../../components/EngineSelector';
import { useChatStore } from '../../stores/chatStore';
import { api } from '../../services/api/client';

vi.mock('../../services/api/client', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

vi.mock('../../i18n', () => ({
  default: { t: (key: string) => key },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

// Story 44.4: EngineSelector now navigates (Claude guidance CTA) — mock the
// router seam so the real-component integration test needs no Router wrapper.
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
    (listeners[event] ??= []).push(cb);
  }),
  off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
    listeners[event] = (listeners[event] ?? []).filter((fn) => fn !== cb);
  }),
  emit: vi.fn(),
};
vi.mock('../../services/socket', () => ({
  getSocket: () => mockSocket,
}));

function fireStatusChanged() {
  act(() => {
    (listeners['codex:status-changed'] ?? []).forEach((fn) => fn());
  });
}

const LOGGED_OUT = {
  cliInstalled: true,
  authenticated: false,
  version: 'codex-cli 0.159.3',
  pinnedVersion: '0.159.3',
  platformSupported: true,
  install: { phase: 'idle' },
};
const LOGGED_IN = { ...LOGGED_OUT, authenticated: true, authMode: 'chatgpt', account: { email: 'dev@example.com' } };

// Story 44.4: the real EngineSelector also fetches /cli-status — keep Claude
// available so this suite stays a pure codex-push exercise.
const CLI_AVAILABLE = {
  cliInstalled: true,
  authenticated: true,
  apiKeySet: false,
  setupCommands: { install: 'i', login: 'l', apiKey: 'k' },
};

/** URL-aware api.get: /codex-status serves the given codex payload, /cli-status stays available. */
function mockApiGet(codexPayload: unknown) {
  vi.mocked(api.get).mockImplementation(async (url: string) =>
    url === '/cli-status' ? CLI_AVAILABLE : codexPayload,
  );
}

describe('useCodexStatus (Story 41.6 push refresh)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(listeners).forEach((k) => delete listeners[k]);
    mockApiGet(LOGGED_OUT);
  });

  it('refetches when codex:status-changed is pushed and reflects the new status', async () => {
    const { result } = renderHook(() => useCodexStatus());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(result.current.isReady).toBe(false);

    mockApiGet(LOGGED_IN);
    fireStatusChanged();

    await waitFor(() => expect(result.current.isReady).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(result.current.codexStatus?.account?.email).toBe('dev@example.com');
  });

  it('cleans up the codex:status-changed listener on unmount', async () => {
    const { unmount } = renderHook(() => useCodexStatus());
    await waitFor(() => expect(listeners['codex:status-changed']?.length).toBe(1));

    unmount();
    expect(mockSocket.off).toHaveBeenCalledWith('codex:status-changed', expect.any(Function));
    expect(listeners['codex:status-changed']).toHaveLength(0);
  });

  it('registers no listener (and no fetch) with skip:true', () => {
    renderHook(() => useCodexStatus({ skip: true }));
    expect(api.get).not.toHaveBeenCalled();
    expect(listeners['codex:status-changed'] ?? []).toHaveLength(0);
  });

  it('EngineSelector flips from disabled to enabled on the push — no refresh, no event ⇒ no change', async () => {
    useChatStore.getState().resetCodexSessionState();
    render(<EngineSelector />);

    await waitFor(() => expect(screen.getByTestId('engine-option-codex')).toBeDisabled());
    // Regression guard: absent the event, the state stays put
    expect(screen.getByTestId('engine-codex-guidance')).toBeInTheDocument();

    mockApiGet(LOGGED_IN);
    fireStatusChanged();

    await waitFor(() => expect(screen.getByTestId('engine-option-codex')).not.toBeDisabled());
    expect(screen.queryByTestId('engine-codex-guidance')).not.toBeInTheDocument();
  });

  // Story BS-41: the managed-copy install — start, poll while it runs, stop when it ends.
  describe('install (Story BS-41)', () => {
    const NOT_INSTALLED = { ...LOGGED_OUT, cliInstalled: false, version: undefined };
    const DOWNLOADING = { ...NOT_INSTALLED, install: { phase: 'downloading', receivedBytes: 5, totalBytes: 10 } };

    it('posts the install, reflects the started status at once, polls until it lands, then stops', async () => {
      mockApiGet(NOT_INSTALLED);
      const { result } = renderHook(() => useCodexStatus());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.isInstalling).toBe(false);

      vi.mocked(api.post).mockResolvedValue(DOWNLOADING);
      mockApiGet(DOWNLOADING);
      await act(async () => {
        await result.current.install();
      });
      expect(api.post).toHaveBeenCalledWith('/codex/install');
      expect(result.current.isInstalling).toBe(true);

      // The polling picks up the finished install — no push, no refresh needed.
      mockApiGet(LOGGED_OUT);
      await waitFor(() => expect(result.current.codexStatus?.cliInstalled).toBe(true), { timeout: 3000 });
      expect(result.current.isInstalling).toBe(false);

      const calls = vi.mocked(api.get).mock.calls.length;
      await new Promise((r) => setTimeout(r, 1300));
      expect(vi.mocked(api.get).mock.calls.length).toBe(calls);
    });

    it('starts polling on its own when it mounts during an install already running (boot-time install)', async () => {
      mockApiGet(DOWNLOADING);
      const { result } = renderHook(() => useCodexStatus());
      await waitFor(() => expect(result.current.isInstalling).toBe(true));

      mockApiGet({ ...NOT_INSTALLED, install: { phase: 'failed', reason: 'download-failed' } });
      await waitFor(() => expect(result.current.codexStatus?.install.phase).toBe('failed'), { timeout: 3000 });
      expect(result.current.isInstalling).toBe(false);
    });
  });
});
