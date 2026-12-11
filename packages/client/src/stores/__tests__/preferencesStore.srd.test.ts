/**
 * SR-D v2 — preferences that another device changed must reach this one.
 *
 * #7  a broadcast missed while the socket was down is recovered by re-reading on reconnect
 * #11 another device's broadcast of a key our PATCH was carrying is not lost for good:
 *     once the PATCH settles, the server's final value for that key is read back
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferences } from '@hammoc/shared';

const { get, update, socketHandlers } = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  socketHandlers: {} as Record<string, (data?: { preferences: UserPreferences }) => void>,
}));
vi.mock('../../services/api/preferences', () => ({ preferencesApi: { get, update } }));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data?: { preferences: UserPreferences }) => void) => { socketHandlers[event] = cb; },
  }),
}));
vi.mock('../../utils/debugLogger', () => ({ debugLogger: { error: vi.fn() }, setDebugLogLevel: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../chatStore', () => ({ useChatStore: { getState: () => ({
  resetPermissionMode: vi.fn(), resetSelectedEffort: vi.fn(), effortTouched: false,
}) } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

async function signedIn(serverPrefs: UserPreferences) {
  const store = (await import('../preferencesStore')).usePreferencesStore;
  await vi.advanceTimersByTimeAsync(0); // module-load socket registration
  get.mockResolvedValueOnce(serverPrefs);
  store.getState().setAuthenticated(true);
  await store.getState().init();
  return store;
}

describe('preferencesStore — SR-D v2', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    get.mockReset();
    update.mockReset().mockResolvedValue({});
    for (const key of Object.keys(socketHandlers)) delete socketHandlers[key];
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    (await import('../preferencesStore')).__resetPreferencesWriteStateForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('#7 re-reads the server settings on reconnect, picking up a change missed while offline', async () => {
    const store = await signedIn({ assistantEnabled: true, defaultModel: 'opus' });
    get.mockResolvedValueOnce({ assistantEnabled: false, defaultModel: 'sonnet' });

    socketHandlers.connect?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getState().preferences.assistantEnabled).toBe(false);
    expect(store.getState().preferences.defaultModel).toBe('sonnet');
  });

  it('#7 the reconnect re-read keeps a local change that has not reached the server yet', async () => {
    const store = await signedIn({ defaultModel: 'opus', displayName: 'old' });
    store.getState().updatePreference('displayName', 'mine');
    get.mockResolvedValueOnce({ defaultModel: 'sonnet', displayName: 'old' });

    socketHandlers.connect?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getState().preferences.defaultModel).toBe('sonnet');
    expect(store.getState().preferences.displayName).toBe('mine');
    await vi.advanceTimersByTimeAsync(300);
    expect(update).toHaveBeenLastCalledWith({ displayName: 'mine' });
  });

  it('#7 a connect while init() is still reading leaves the read to init()', async () => {
    const store = (await import('../preferencesStore')).usePreferencesStore;
    await vi.advanceTimersByTimeAsync(0);
    const snapshot = deferred<UserPreferences>();
    get.mockReturnValueOnce(snapshot.promise);
    store.getState().setAuthenticated(true);
    const initDone = store.getState().init();

    socketHandlers.connect?.();
    snapshot.resolve({ defaultModel: 'opus' });
    await initDone;
    await vi.advanceTimersByTimeAsync(0);

    expect(get).toHaveBeenCalledTimes(1);
    expect(store.getState().preferences.defaultModel).toBe('opus');
  });

  it('#11 adopts another device\'s later save of a key whose PATCH was in flight', async () => {
    const store = await signedIn({ displayName: 'start' });
    const patch = deferred<UserPreferences>();
    update.mockReturnValueOnce(patch.promise);

    store.getState().updatePreference('displayName', 'A');
    await vi.advanceTimersByTimeAsync(300);
    expect(update).toHaveBeenCalledWith({ displayName: 'A' });

    // Device B saved the same key after ours reached the server; its broadcast lands while our
    // response is still on the way (the server answers only after re-applying side effects).
    socketHandlers['preferences:changed']?.({ preferences: { displayName: 'B' } });
    expect(store.getState().preferences.displayName).toBe('A');

    get.mockResolvedValueOnce({ displayName: 'B' });
    patch.resolve({ displayName: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getState().preferences.displayName).toBe('B');
  });

  it('#11 keeps our value when the server still holds it after the PATCH settles', async () => {
    const store = await signedIn({ displayName: 'start' });
    const patch = deferred<UserPreferences>();
    update.mockReturnValueOnce(patch.promise);

    store.getState().updatePreference('displayName', 'A');
    await vi.advanceTimersByTimeAsync(300);
    // An older save from device B: ours reached the server after it.
    socketHandlers['preferences:changed']?.({ preferences: { displayName: 'B' } });

    get.mockResolvedValueOnce({ displayName: 'A' });
    patch.resolve({ displayName: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getState().preferences.displayName).toBe('A');
  });

  it('#11 a PATCH that saw no competing broadcast does not re-read', async () => {
    const store = await signedIn({ displayName: 'start' });
    store.getState().updatePreference('displayName', 'A');
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);
    expect(store.getState().preferences.displayName).toBe('A');
  });
});
