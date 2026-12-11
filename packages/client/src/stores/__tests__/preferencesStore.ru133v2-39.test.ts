/**
 * RU-13.3 v2 #39 — a settings change made just before leaving is sent on `beforeunload`, while
 * the page is still alive (a save started on `pagehide` in a page a service worker controls
 * never reached the server). The listener is held only while a change waits to be sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferences } from '@hammoc/shared';

const { get, update } = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock('../../services/api/preferences', () => ({ preferencesApi: { get, update } }));
vi.mock('../../services/socket', () => ({ getSocket: () => ({ on: vi.fn() }) }));
vi.mock('../../utils/debugLogger', () => ({ debugLogger: { error: vi.fn() }, setDebugLogLevel: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../chatStore', () => ({ useChatStore: { getState: () => ({
  resetPermissionMode: vi.fn(), resetSelectedEffort: vi.fn(), effortTouched: false,
}) } }));

async function signedIn(serverPrefs: UserPreferences = { theme: 'light', language: 'ko' }) {
  const store = (await import('../preferencesStore')).usePreferencesStore;
  get.mockResolvedValueOnce(serverPrefs);
  store.getState().setAuthenticated(true);
  await store.getState().init();
  return store;
}

describe('preferencesStore — leaving sends the change while the page lives (RU-13.3 v2 #39)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    get.mockReset();
    update.mockReset().mockResolvedValue({});
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    (await import('../preferencesStore')).__resetPreferencesWriteStateForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('beforeunload sends the pending change with keepalive, and the later pagehide sends nothing more', async () => {
    const store = await signedIn();
    update.mockClear();
    store.getState().updatePreference('theme', 'dark');
    await vi.advanceTimersByTimeAsync(100);
    window.dispatchEvent(new Event('beforeunload'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ theme: 'dark' }, { keepalive: true });
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('listens to beforeunload only while a change waits to be sent', async () => {
    const store = await signedIn();
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    store.getState().updatePreference('theme', 'dark');
    const listener = added.mock.calls.find(([type]) => type === 'beforeunload')?.[1];
    expect(listener).toBeDefined();
    await vi.advanceTimersByTimeAsync(300);
    expect(update).toHaveBeenLastCalledWith({ theme: 'dark' });
    expect(removed).toHaveBeenCalledWith('beforeunload', listener);
  });
});
