import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useCliStatus } from '../useCliStatus';
import { api } from '../../services/api/client';

vi.mock('../../services/api/client', () => ({
  api: {
    get: vi.fn(),
  },
}));

// Socket transport mock (Story 44.4) — the hook registers a claude:status-changed
// push listener; tests fire it via the listeners registry (useCodexStatus.test idiom).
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
    (listeners['claude:status-changed'] ?? []).forEach((fn) => fn());
  });
}

describe('useCliStatus', () => {
  const mockCliStatus = {
    cliInstalled: true,
    authenticated: true,
    apiKeySet: false,
    setupCommands: {
      install: 'npm install -g @anthropic-ai/claude-code',
      login: 'claude (then type /login in interactive mode)',
      apiKey: 'export ANTHROPIC_API_KEY=<your-api-key>',
    },
  };

  beforeEach(() => {
    Object.keys(listeners).forEach((k) => delete listeners[k]);
    vi.mocked(api.get).mockResolvedValue(mockCliStatus);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should start with loading state', () => {
    const { result } = renderHook(() => useCliStatus());

    expect(result.current.isLoading).toBe(true);
  });

  it('should fetch CLI status on mount', async () => {
    const { result } = renderHook(() => useCliStatus());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(api.get).toHaveBeenCalledWith('/cli-status');
    expect(result.current.cliStatus).toEqual(mockCliStatus);
  });

  it('should return isReady true when cli installed and authenticated', async () => {
    const { result } = renderHook(() => useCliStatus());

    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });
  });

  it('should return isReady false when cli not installed', async () => {
    vi.mocked(api.get).mockResolvedValue({
      ...mockCliStatus,
      cliInstalled: false,
    });

    const { result } = renderHook(() => useCliStatus());

    await waitFor(() => {
      expect(result.current.isReady).toBe(false);
    });
  });

  it('should return isReady false when not authenticated', async () => {
    vi.mocked(api.get).mockResolvedValue({
      ...mockCliStatus,
      authenticated: false,
    });

    const { result } = renderHook(() => useCliStatus());

    await waitFor(() => {
      expect(result.current.isReady).toBe(false);
    });
  });

  it('should handle API error', async () => {
    vi.mocked(api.get).mockRejectedValue(new Error('Network error'));

    const { result } = renderHook(() => useCliStatus());

    await waitFor(() => {
      expect(result.current.error).toBe('Network error');
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.cliStatus).toBeNull();
  });

  it('should refetch status when refetch is called', async () => {
    const { result } = renderHook(() => useCliStatus());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(api.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.refetch();
    });

    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('should skip initial fetch when skip option is true', () => {
    const { result } = renderHook(() => useCliStatus({ skip: true }));

    expect(result.current.isLoading).toBe(false);
    expect(api.get).not.toHaveBeenCalled();
  });

  // ── Story 44.4: availability derivation + push/focus refetch symmetry ──────

  describe('isAvailable derivation (Story 44.4)', () => {
    it('derives true from authenticated-only, apiKey-only, and both — install-agnostic', async () => {
      // authenticated only (cliInstalled false — must not participate)
      vi.mocked(api.get).mockResolvedValue({
        ...mockCliStatus,
        cliInstalled: false,
        authenticated: true,
        apiKeySet: false,
      });
      const first = renderHook(() => useCliStatus());
      await waitFor(() => expect(first.result.current.isAvailable).toBe(true));
      expect(first.result.current.isReady).toBe(false); // isReady semantics untouched
      first.unmount();

      // apiKey only
      vi.mocked(api.get).mockResolvedValue({
        ...mockCliStatus,
        authenticated: false,
        apiKeySet: true,
      });
      const second = renderHook(() => useCliStatus());
      await waitFor(() => expect(second.result.current.isAvailable).toBe(true));
      second.unmount();
    });

    it('derives false from neither credential, and false while status is null (non-optimistic)', async () => {
      vi.mocked(api.get).mockResolvedValue({
        ...mockCliStatus,
        authenticated: false,
        apiKeySet: false,
      });
      const { result } = renderHook(() => useCliStatus());
      // Before the fetch settles: null status → false, never optimistic
      expect(result.current.isAvailable).toBe(false);
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.isAvailable).toBe(false);
    });

    it('derives false when the fetch fails (error state, null status)', async () => {
      vi.mocked(api.get).mockRejectedValue(new Error('Network error'));
      const { result } = renderHook(() => useCliStatus());
      await waitFor(() => expect(result.current.error).toBe('Network error'));
      expect(result.current.isAvailable).toBe(false);
    });
  });

  describe('push + focus refetch (Story 44.4, useCodexStatus mirror)', () => {
    it('refetches when claude:status-changed is pushed and reflects the new status', async () => {
      vi.mocked(api.get).mockResolvedValue({
        ...mockCliStatus,
        authenticated: false,
        apiKeySet: false,
      });
      const { result } = renderHook(() => useCliStatus());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(api.get).toHaveBeenCalledTimes(1);
      expect(result.current.isAvailable).toBe(false);

      vi.mocked(api.get).mockResolvedValue(mockCliStatus);
      fireStatusChanged();

      await waitFor(() => expect(result.current.isAvailable).toBe(true));
      expect(api.get).toHaveBeenCalledTimes(2);
    });

    it('cleans up the claude:status-changed listener on unmount', async () => {
      const { unmount } = renderHook(() => useCliStatus());
      await waitFor(() => expect(listeners['claude:status-changed']?.length).toBe(1));

      unmount();
      expect(mockSocket.off).toHaveBeenCalledWith('claude:status-changed', expect.any(Function));
      expect(listeners['claude:status-changed']).toHaveLength(0);
    });

    it('registers no listener (and no fetch) with skip:true', () => {
      renderHook(() => useCliStatus({ skip: true }));
      expect(api.get).not.toHaveBeenCalled();
      expect(listeners['claude:status-changed'] ?? []).toHaveLength(0);
    });

    it('refetches on window focus (external login/key setup return flow)', async () => {
      const { result } = renderHook(() => useCliStatus());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(api.get).toHaveBeenCalledTimes(1);

      act(() => {
        window.dispatchEvent(new Event('focus'));
      });

      await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    });

    it('does not refetch on window focus with skip:true', async () => {
      renderHook(() => useCliStatus({ skip: true }));

      act(() => {
        window.dispatchEvent(new Event('focus'));
      });

      await new Promise((r) => setTimeout(r, 50));
      expect(api.get).not.toHaveBeenCalled();
    });
  });

  // RU-06.2 v2 #9: focus, push and polling each fire a read; only the latest one's answer counts.
  it('an older read answering after a newer one does not overwrite it', async () => {
    const answers: Array<(v: typeof mockCliStatus) => void> = [];
    vi.mocked(api.get).mockImplementation(
      () => new Promise((resolve) => { answers.push(resolve as (v: typeof mockCliStatus) => void); }) as never,
    );
    const { result } = renderHook(() => useCliStatus());
    await waitFor(() => expect(answers).toHaveLength(1)); // initial read (pre-logout)

    fireStatusChanged(); // the logout push fires a second read
    expect(answers).toHaveLength(2);

    await act(async () => { answers[1]({ ...mockCliStatus, authenticated: false }); });
    expect(result.current.cliStatus?.authenticated).toBe(false);

    // The read that left before the logout answers last.
    await act(async () => { answers[0](mockCliStatus); });
    expect(result.current.cliStatus?.authenticated).toBe(false);
    expect(result.current.isAvailable).toBe(false);
  });
});
