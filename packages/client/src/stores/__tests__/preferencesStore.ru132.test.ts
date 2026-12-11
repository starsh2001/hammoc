/**
 * RU-13.2 v2 — preference write queue and init/broadcast regressions.
 *
 * #3 a late failure of an earlier save must not resend its value over a later one that succeeded
 * #4 a save the server rejects outright leaves the queue (later saves go alone) and is reverted
 * #5 a field another device deletes during init()'s GET stays deleted
 * #6 the page-hide flush keeps ownership of its values: a failed send is retried
 * #7 an empty server replaces the cached settings instead of leaving them as truth
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferences } from '@hammoc/shared';

const { get, update, toastError, socketHandlers } = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  toastError: vi.fn(),
  socketHandlers: {} as Record<string, (data: { preferences: UserPreferences }) => void>,
}));
vi.mock('../../services/api/preferences', () => ({ preferencesApi: { get, update } }));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data: { preferences: UserPreferences }) => void) => { socketHandlers[event] = cb; },
  }),
}));
vi.mock('../../utils/debugLogger', () => ({ debugLogger: { error: vi.fn() }, setDebugLogLevel: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('../chatStore', () => ({ useChatStore: { getState: () => ({
  resetPermissionMode: vi.fn(), resetSelectedEffort: vi.fn(), effortTouched: false,
}) } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function loadStore() {
  return (await import('../preferencesStore')).usePreferencesStore;
}

async function signedIn(serverPrefs: UserPreferences = { theme: 'light', language: 'ko' }) {
  const store = await loadStore();
  get.mockResolvedValueOnce(serverPrefs);
  store.getState().setAuthenticated(true);
  await store.getState().init();
  return store;
}

describe('preferencesStore — RU-13.2 v2', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    get.mockReset();
    update.mockReset().mockResolvedValue({});
    toastError.mockReset();
    for (const key of Object.keys(socketHandlers)) delete socketHandlers[key];
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    (await import('../preferencesStore')).__resetPreferencesWriteStateForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('#3 does not resend an earlier value whose late failure follows a later success', async () => {
    const store = await signedIn();
    const first = deferred<UserPreferences>();
    const second = deferred<UserPreferences>();
    update.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    store.getState().updatePreference('displayName', 'A');
    await vi.advanceTimersByTimeAsync(300);
    store.getState().updatePreference('displayName', 'B');
    await vi.advanceTimersByTimeAsync(300);
    expect(update).toHaveBeenNthCalledWith(1, { displayName: 'A' });
    expect(update).toHaveBeenNthCalledWith(2, { displayName: 'B' });

    second.resolve({ displayName: 'B' });
    await vi.advanceTimersByTimeAsync(0);
    first.reject(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(120_000);

    expect(update).toHaveBeenCalledTimes(2);
    expect(store.getState().preferences.displayName).toBe('B');
  });

  it('#3 still retries an earlier failed value that nothing newer replaced', async () => {
    const store = await signedIn();
    update.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    store.getState().updatePreference('displayName', 'A');
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({ displayName: 'A' });
  });

  it('#4 drops a rejected value from the queue, reverts it to the server value, and says so', async () => {
    const store = await signedIn({ customSystemPrompt: 'saved', language: 'ko' });
    update.mockRejectedValueOnce(Object.assign(new Error('Payload too large'), { status: 413 }));
    get.mockResolvedValueOnce({ customSystemPrompt: 'saved', language: 'ko' });

    store.getState().updatePreference('customSystemPrompt', 'too large for the server');
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(0);

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(store.getState().preferences.customSystemPrompt).toBe('saved');

    store.getState().updatePreference('theme', 'dark');
    await vi.advanceTimersByTimeAsync(300);
    expect(update).toHaveBeenLastCalledWith({ theme: 'dark' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('#5 keeps a field another device deleted while init() was fetching', async () => {
    const store = await loadStore();
    await vi.advanceTimersByTimeAsync(0); // module-load socket registration
    store.setState({ preferences: { customSystemPrompt: 'OLD', language: 'en' } });
    const snapshot = deferred<UserPreferences>();
    get.mockReturnValueOnce(snapshot.promise);
    store.getState().setAuthenticated(true);
    const initDone = store.getState().init();

    // Another device restored the default prompt (field deleted).
    socketHandlers['preferences:changed']({ preferences: { language: 'en' } });
    expect(store.getState().preferences.customSystemPrompt).toBeUndefined();

    snapshot.resolve({ customSystemPrompt: 'OLD', language: 'en' });
    await initDone;
    expect(store.getState().preferences.customSystemPrompt).toBeUndefined();
    expect(store.getState().preferences.language).toBe('en');
  });

  it('#6 a failed page-hide send stays queued and is retried when the page lives on', async () => {
    const store = await signedIn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
    update.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    store.getState().updatePreference('displayName', 'X');
    window.dispatchEvent(new Event('pagehide'));
    expect(update).toHaveBeenCalledWith({ displayName: 'X' }, { keepalive: true });

    // Back from the back/forward cache: the retry still owns the value.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({ displayName: 'X' });
    fetchSpy.mockRestore();
  });

  // The empty server takes this screen's language (#31) and nothing of the stale cache.
  it('#7 an empty server replaces the cached settings of another server on this origin', async () => {
    localStorage.setItem('hammoc-preferences', JSON.stringify({ permissionMode: 'plan', customSystemPrompt: 'other server' }));
    const store = await signedIn({});
    expect(store.getState().preferences).toEqual({ language: 'ko' });
    expect(JSON.parse(localStorage.getItem('hammoc-preferences') || 'null')).toEqual({ language: 'ko' });
    expect(update.mock.calls).toEqual([[{ language: 'ko' }]]);
  });

  it('#7 a change queued before the empty-server answer survives it', async () => {
    const store = await loadStore();
    store.setState({ preferences: { customSystemPrompt: 'other server' } });
    store.getState().updatePreference('theme', 'dark');
    get.mockResolvedValueOnce({});
    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(store.getState().preferences).toEqual({ theme: 'dark', language: 'ko' });
    expect(update).toHaveBeenCalledWith({ theme: 'dark', language: 'ko' });
  });
});
