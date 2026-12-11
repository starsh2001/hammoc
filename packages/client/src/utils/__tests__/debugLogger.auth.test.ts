import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('debug logger authentication lifecycle', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    (await import('../debugLogger')).debugLogger.setAuthenticated(false);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not probe at import or while unauthenticated; probes once after login', async () => {
    const { debugLogger } = await import('../debugLogger');
    debugLogger.setAuthenticated(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ isDevMode: false }) });
    debugLogger.setAuthenticated(true);
    debugLogger.setAuthenticated(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/server/info', expect.objectContaining({ credentials: 'include' }));
    expect(debugLogger.isServerLoggingEnabled()).toBe(false);
  });

  it('ignores a dev-mode response from a previous authentication session', async () => {
    let resolve!: (value: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((yes) => { resolve = yes; }));
    const { debugLogger } = await import('../debugLogger');
    debugLogger.setAuthenticated(true);
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    debugLogger.setAuthenticated(false);
    expect(signal.aborted).toBe(true);
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ isDevMode: false }) });
    debugLogger.setAuthenticated(true);
    resolve({ ok: true, json: async () => ({ isDevMode: true }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(debugLogger.isServerLoggingEnabled()).toBe(false);
  });

  it('stops queued server logging immediately on logout', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ isDevMode: true }) });
    const { debugLogger } = await import('../debugLogger');
    debugLogger.setAuthenticated(true);
    await vi.advanceTimersByTimeAsync(0);
    debugLogger.info('queued before logout');
    debugLogger.setAuthenticated(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(debugLogger.isServerLoggingEnabled()).toBe(false);
  });
});
