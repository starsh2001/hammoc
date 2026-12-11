import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferences } from '@hammoc/shared';

const { get, update } = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock('../../services/api/preferences', () => ({ preferencesApi: { get, update } }));
vi.mock('../../services/socket', () => ({ getSocket: () => ({ on: vi.fn() }) }));
vi.mock('../../utils/debugLogger', () => ({ debugLogger: { error: vi.fn() }, setDebugLogLevel: vi.fn() }));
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

describe('preferences authentication and first-run draft', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    get.mockReset().mockResolvedValue({ theme: 'light', language: 'ko' });
    update.mockReset().mockResolvedValue({});
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    (await import('../preferencesStore')).__resetPreferencesWriteStateForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('keeps submitted name local, including pagehide, until authentication', async () => {
    const store = await loadStore();
    store.getState().setOnboardingNameDraft('  Package smoke  ');
    store.getState().submitOnboardingName();
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(120_000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    window.dispatchEvent(new Event('pagehide'));
    expect(get).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(store.getState().preferences.displayName).toBeUndefined();
    expect(localStorage.getItem('hammoc-preferences')).toBeNull();
    fetchSpy.mockRestore();

    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(update).toHaveBeenCalledWith({ displayName: 'Package smoke' });
    expect(store.getState().preferences).toMatchObject({ theme: 'light', displayName: 'Package smoke' });
    expect(store.getState().onboardingNameDraft).toBeNull();
  });

  it('restores a submitted draft after reload and clears it only after PATCH succeeds', async () => {
    const first = await loadStore();
    first.getState().setOnboardingNameDraft('Reloaded name');
    first.getState().submitOnboardingName();
    (await import('../preferencesStore')).__resetPreferencesWriteStateForTests();
    vi.resetModules();
    const reloaded = await loadStore();
    expect(reloaded.getState().onboardingNameDraft).toEqual({ value: 'Reloaded name', submitted: true });
    const save = deferred<UserPreferences>();
    update.mockReturnValue(save.promise);
    reloaded.getState().setAuthenticated(true);
    await reloaded.getState().init();
    expect(update).toHaveBeenCalledWith({ displayName: 'Reloaded name' });
    expect(sessionStorage.getItem('hammoc-onboarding-display-name')).not.toBeNull();
    save.resolve({ displayName: 'Reloaded name' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionStorage.getItem('hammoc-onboarding-display-name')).toBeNull();
  });

  it('restores unsubmitted typing without treating it as a saved preference', async () => {
    const first = await loadStore();
    first.getState().setOnboardingNameDraft('Still typing');
    vi.resetModules();
    const reloaded = await loadStore();
    expect(reloaded.getState().onboardingNameDraft?.value).toBe('Still typing');
    reloaded.getState().setAuthenticated(true);
    await reloaded.getState().init();
    expect(update).not.toHaveBeenCalled();
    expect(reloaded.getState().preferences.displayName).toBeUndefined();
  });

  it('discarding a submitted first-run draft never changes the existing preference cache', async () => {
    const store = await loadStore();
    store.setState({ preferences: { displayName: 'Existing name' } });
    store.getState().setOnboardingNameDraft('Skipped name');
    store.getState().submitOnboardingName();
    store.getState().discardOnboardingName();
    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(update).not.toHaveBeenCalled();
    expect(store.getState().onboardingNameDraft).toBeNull();
    expect(sessionStorage.getItem('hammoc-onboarding-display-name')).toBeNull();
  });

  it('retains a failed draft across logout and retries after the next login', async () => {
    const store = await loadStore();
    store.getState().setOnboardingNameDraft('Retry name');
    store.getState().submitOnboardingName();
    update.mockRejectedValueOnce(new Error('offline'));
    store.getState().setAuthenticated(true);
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    store.getState().setAuthenticated(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(update).toHaveBeenCalledTimes(1);
    expect(store.getState().onboardingNameDraft?.submitted).toBe(true);
    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(update).toHaveBeenCalledTimes(2);
    expect(store.getState().onboardingNameDraft).toBeNull();
  });

  it('coalesces initialization and preserves edits during its GET', async () => {
    const store = await loadStore();
    const snapshot = deferred<UserPreferences>();
    get.mockReturnValue(snapshot.promise);
    store.getState().setAuthenticated(true);
    const first = store.getState().init();
    const second = store.getState().init();
    store.getState().setOnboardingNameDraft('Latest name');
    store.getState().submitOnboardingName();
    await vi.advanceTimersByTimeAsync(300);
    expect(get).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    snapshot.resolve({ displayName: 'Old name', theme: 'light', language: 'ko' });
    await Promise.all([first, second]);
    expect(store.getState().preferences.displayName).toBe('Latest name');
    expect(update).toHaveBeenCalledWith({ displayName: 'Latest name' });
  });

  it('ignores an old initialization response after logout and another login', async () => {
    const store = await loadStore();
    const stale = deferred<UserPreferences>();
    get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ theme: 'dark', language: 'ko' });
    store.getState().setAuthenticated(true);
    const first = store.getState().init();
    store.getState().setAuthenticated(false);
    store.getState().setAuthenticated(true);
    await store.getState().init();
    stale.resolve({ theme: 'light', displayName: 'Stale', language: 'ko' });
    await first;
    expect(store.getState().preferences).toEqual({ theme: 'dark', language: 'ko' });
  });

  it('preserves an in-flight preference write during reauthentication initialization', async () => {
    const store = await loadStore();
    store.getState().setAuthenticated(true);
    await store.getState().init();
    const save = deferred<UserPreferences>();
    update.mockReturnValueOnce(save.promise);
    store.getState().updatePreference('theme', 'dark');
    await vi.advanceTimersByTimeAsync(300);
    expect(update).toHaveBeenCalledWith({ theme: 'dark' });

    store.getState().setAuthenticated(false);
    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(store.getState().preferences.theme).toBe('dark');
    save.resolve({ theme: 'dark' });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().preferences.theme).toBe('dark');
    expect(JSON.parse(localStorage.getItem('hammoc-preferences') || '{}').theme).toBe('dark');
  });

  it('settles a failed initialization with cache and retries after reauthentication', async () => {
    const store = await loadStore();
    store.setState({ preferences: { defaultProvider: 'codex' } });
    get.mockRejectedValueOnce(new Error('offline'));
    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(store.getState().loaded).toBe(true);
    expect(store.getState().preferences.defaultProvider).toBe('codex');
    store.getState().setAuthenticated(false);
    store.getState().setAuthenticated(true);
    await store.getState().init();
    expect(store.getState().loaded).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
