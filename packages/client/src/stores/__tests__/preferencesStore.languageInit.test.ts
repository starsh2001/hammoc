/**
 * RU-13.2 v2 #31 — a home whose settings carry no language stores the one the screen shows on the
 * first read, so server output with no request to read a language from (notifications) matches it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferences } from '@hammoc/shared';

const { get, update, i18nMock } = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  i18nMock: { language: 'ko', changeLanguage: vi.fn() },
}));
vi.mock('../../services/api/preferences', () => ({ preferencesApi: { get, update } }));
vi.mock('../../services/socket', () => ({ getSocket: () => ({ on: vi.fn() }) }));
vi.mock('../../utils/debugLogger', () => ({ debugLogger: { error: vi.fn() }, setDebugLogLevel: vi.fn() }));
vi.mock('../../i18n', () => ({ default: i18nMock }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../chatStore', () => ({ useChatStore: { getState: () => ({
  resetPermissionMode: vi.fn(), resetSelectedEffort: vi.fn(), effortTouched: false,
}) } }));

async function signIn(serverPrefs: UserPreferences) {
  const store = (await import('../preferencesStore')).usePreferencesStore;
  get.mockResolvedValueOnce(serverPrefs);
  store.getState().setAuthenticated(true);
  await store.getState().init();
  await vi.advanceTimersByTimeAsync(300);
  return store;
}

const languagePatches = () => update.mock.calls.filter(([partial]) => 'language' in partial);

describe('preferencesStore.init — RU-13.2 v2 #31 stores the displayed language', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    get.mockReset();
    update.mockReset().mockImplementation(async (partial: UserPreferences) => partial);
    i18nMock.language = 'ko';
    // Like i18next: changeLanguage resolves once the switch is done.
    i18nMock.changeLanguage.mockReset().mockResolvedValue(undefined);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    (await import('../preferencesStore')).__resetPreferencesWriteStateForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('saves the detected language when the server settings have none', async () => {
    const store = await signIn({ theme: 'dark' });
    expect(languagePatches()).toEqual([[{ language: 'ko' }]]);
    expect(store.getState().preferences.language).toBe('ko');
    expect(JSON.parse(localStorage.getItem('hammoc-preferences') || '{}').language).toBe('ko');
    // The screen already runs in it.
    expect(i18nMock.changeLanguage).not.toHaveBeenCalled();
  });

  it('keeps a stored language', async () => {
    const store = await signIn({ theme: 'dark', language: 'ja' });
    expect(languagePatches()).toEqual([]);
    expect(store.getState().preferences.language).toBe('ja');
  });

  it('saves it on the empty-server path', async () => {
    const store = await signIn({});
    expect(languagePatches()).toEqual([[{ language: 'ko' }]]);
    expect(store.getState().preferences.language).toBe('ko');
  });

  it('saves it after migrating legacy browser settings', async () => {
    localStorage.setItem('hammoc-theme', 'dark');
    const store = await signIn({});
    expect(update.mock.calls[0][0]).not.toHaveProperty('language');
    expect(languagePatches()).toEqual([[{ language: 'ko' }]]);
    expect(store.getState().preferences.language).toBe('ko');
  });

  it('stores English when the browser language is not supported (the screen is English)', async () => {
    i18nMock.language = 'fr';
    const store = await signIn({ theme: 'dark' });
    expect(languagePatches()).toEqual([[{ language: 'en' }]]);
    expect(store.getState().preferences.language).toBe('en');
  });

  it('does not overwrite a pick made while the first read was in flight', async () => {
    const store = (await import('../preferencesStore')).usePreferencesStore;
    let answer!: (prefs: UserPreferences) => void;
    get.mockReturnValueOnce(new Promise<UserPreferences>((resolve) => { answer = resolve; }));
    store.getState().setAuthenticated(true);
    const init = store.getState().init();
    store.getState().setLanguage('es');
    answer({ theme: 'dark' });
    await init;
    await vi.advanceTimersByTimeAsync(300);
    expect(languagePatches().map(([p]) => p.language)).toEqual(['es']);
    expect(store.getState().preferences.language).toBe('es');
  });

  it('does not save after a failed first read', async () => {
    const store = (await import('../preferencesStore')).usePreferencesStore;
    get.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    store.getState().setAuthenticated(true);
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(300);
    expect(languagePatches()).toEqual([]);
  });
});
