/**
 * PreferencesStore init() race tests (Story 56.4 - Task 3)
 *
 * A write that lands while the initial GET is in flight — made locally or
 * applied from another device's broadcast — must survive the response;
 * Unsaved edits already queued before init() starts also survive its snapshot.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UserPreferences } from '@hammoc/shared';
import { usePreferencesStore, __resetPreferencesWriteStateForTests } from '../preferencesStore';
import { preferencesApi } from '../../services/api/preferences';

vi.mock('../../services/api/preferences', () => ({
  preferencesApi: {
    get: vi.fn(),
    update: vi.fn().mockResolvedValue({}),
  },
}));

// Capture the preferences:changed handler the store registers on import.
const { socketHandlers } = vi.hoisted(() => ({
  socketHandlers: {} as Record<string, (data: { preferences: UserPreferences }) => void>,
}));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data: { preferences: UserPreferences }) => void) => {
      socketHandlers[event] = cb;
    },
  }),
}));

vi.mock('../chatStore', () => ({
  useChatStore: {
    getState: () => ({
      resetPermissionMode: vi.fn(),
      resetSelectedEffort: vi.fn(),
      effortTouched: false,
    }),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('preferencesStore.init — local writes during the fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetPreferencesWriteStateForTests();
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: false });
    usePreferencesStore.getState().setAuthenticated(true);
  });

  it('keeps a field written after the fetch started; other fields take the server value', async () => {
    const pending = deferred<UserPreferences & { _overrides?: string[] }>();
    vi.mocked(preferencesApi.get).mockReturnValue(pending.promise);

    const initDone = usePreferencesStore.getState().init();
    usePreferencesStore.getState().updatePreference('themeSyncEnabled', true);

    pending.resolve({ theme: 'light', defaultProvider: 'codex', language: 'ko' });
    await initDone;

    const prefs = usePreferencesStore.getState().preferences;
    expect(prefs.themeSyncEnabled).toBe(true);
    expect(prefs.theme).toBe('light');
    expect(prefs.defaultProvider).toBe('codex');

    const cached = JSON.parse(localStorage.getItem('hammoc-preferences') || '{}');
    expect(cached).toEqual({ theme: 'light', defaultProvider: 'codex', language: 'ko', themeSyncEnabled: true });
  });

  it('keeps a field applied from a broadcast during the fetch; untouched fields take the server value', async () => {
    // Registration is deferred with setTimeout(0) at module load — flush it.
    await new Promise((r) => setTimeout(r, 0));
    const onChanged = socketHandlers['preferences:changed'];
    expect(onChanged).toBeTypeOf('function');

    const pending = deferred<UserPreferences & { _overrides?: string[] }>();
    vi.mocked(preferencesApi.get).mockReturnValue(pending.promise);

    const initDone = usePreferencesStore.getState().init();
    // Another device turned theme sync on: its bundle arrives mid-fetch.
    onChanged({ preferences: { themeSyncEnabled: true, theme: 'dark' } });

    pending.resolve({ theme: 'light', defaultProvider: 'codex', language: 'ko' });
    await initDone;

    const prefs = usePreferencesStore.getState().preferences;
    expect(prefs.themeSyncEnabled).toBe(true);
    expect(prefs.theme).toBe('dark');
    expect(prefs.defaultProvider).toBe('codex');
  });

  it('preserves a queued edit made before init() starts', async () => {
    usePreferencesStore.getState().updatePreference('theme', 'dark');
    vi.mocked(preferencesApi.get).mockResolvedValue({ theme: 'light' });

    await usePreferencesStore.getState().init();

    expect(usePreferencesStore.getState().preferences.theme).toBe('dark');
  });

  it('cached values without a queued edit yield to the server', async () => {
    usePreferencesStore.setState({ preferences: { theme: 'dark' } });
    vi.mocked(preferencesApi.get).mockResolvedValue({ theme: 'light' });
    await usePreferencesStore.getState().init();
    expect(usePreferencesStore.getState().preferences.theme).toBe('light');
  });
});
