/**
 * themeStore sync semantics (Story 56.2 — Task 4.5)
 *
 * OFF (toggle absent/false): server theme/preset values ignored, local changes never PATCH.
 * ON: local changes PATCH + write-through to localStorage; server changes are adopted.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { usePreferencesStore, __resetPreferencesWriteStateForTests } from '../preferencesStore';
import { useThemeStore, ensureThemeInitialized, resetThemeStoreForTests } from '../themeStore';
import { preferencesApi } from '../../services/api/preferences';

vi.mock('../../services/api/preferences', () => ({
  preferencesApi: {
    get: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
}));

const html = document.documentElement;
const flushPatch = () => vi.advanceTimersByTime(400); // past the 300ms PATCH debounce

describe('themeStore sync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    html.classList.remove('dark');
    html.removeAttribute('data-theme');
    // Preference writes reach the server only for a signed-in session.
    __resetPreferencesWriteStateForTests();
    usePreferencesStore.getState().setAuthenticated(true);
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    resetThemeStoreForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('OFF: ignores server theme/preset changes and never PATCHes local changes', () => {
    localStorage.setItem('hammoc-theme', 'dark');
    ensureThemeInitialized();

    usePreferencesStore.setState({ preferences: { theme: 'light', themePresetDark: 'navy' } });
    expect(useThemeStore.getState().theme).toBe('dark');
    expect(html.classList.contains('dark')).toBe(true);

    useThemeStore.getState().setTheme('light');
    useThemeStore.getState().setPreset('dark', 'navy');
    flushPatch();
    expect(preferencesApi.update).not.toHaveBeenCalled();
    expect(localStorage.getItem('hammoc-theme')).toBe('light');
  });

  it('ON: a local change PATCHes the field and writes localStorage', () => {
    usePreferencesStore.setState({ preferences: { themeSyncEnabled: true } });
    ensureThemeInitialized();

    useThemeStore.getState().setTheme('system');
    useThemeStore.getState().setPreset('light', 'warm-paper');
    flushPatch();

    expect(preferencesApi.update).toHaveBeenCalledTimes(1);
    expect(preferencesApi.update).toHaveBeenCalledWith({ theme: 'system', themePresetLight: 'warm-paper' });
    expect(localStorage.getItem('hammoc-theme')).toBe('system');
    expect(localStorage.getItem('hammoc-theme-preset-light')).toBe('warm-paper');
  });

  it('ON: a server change is adopted into the store, the DOM and localStorage', () => {
    localStorage.setItem('hammoc-theme', 'dark');
    usePreferencesStore.setState({ preferences: { themeSyncEnabled: true, theme: 'dark' } });
    ensureThemeInitialized();

    usePreferencesStore.setState({
      preferences: { themeSyncEnabled: true, theme: 'light', themePresetLight: 'warm-paper' },
    });

    expect(useThemeStore.getState().theme).toBe('light');
    expect(html.classList.contains('dark')).toBe(false);
    expect(html.getAttribute('data-theme')).toBe('warm-paper');
    expect(localStorage.getItem('hammoc-theme')).toBe('light');
    expect(localStorage.getItem('hammoc-theme-preset-light')).toBe('warm-paper');
    // Adopting a server value never echoes a PATCH back
    flushPatch();
    expect(preferencesApi.update).not.toHaveBeenCalled();
  });

  it('OFF→ON: one PATCH carries the toggle and this device\'s whole bundle', () => {
    localStorage.setItem('hammoc-theme', 'light');
    usePreferencesStore.setState({ preferences: { theme: 'dark' } }); // stale server value
    ensureThemeInitialized();

    useThemeStore.getState().setThemeSync(true);
    flushPatch();

    expect(preferencesApi.update).toHaveBeenCalledTimes(1);
    expect(preferencesApi.update).toHaveBeenCalledWith({
      theme: 'light',
      themePresetLight: 'warm-paper',
      themePresetDark: 'navy',
      themeSyncEnabled: true,
    });
    // The device keeps its own value (it is the new server seed)
    expect(useThemeStore.getState().theme).toBe('light');
  });

  it('ON→OFF: PATCHes only the toggle and keeps the local bundle', () => {
    usePreferencesStore.setState({ preferences: { themeSyncEnabled: true, theme: 'light' } });
    ensureThemeInitialized();
    expect(useThemeStore.getState().theme).toBe('light');

    useThemeStore.getState().setThemeSync(false);
    flushPatch();
    expect(preferencesApi.update).toHaveBeenCalledWith({ themeSyncEnabled: false });

    // Later server theme changes are ignored again
    usePreferencesStore.setState({ preferences: { themeSyncEnabled: false, theme: 'dark' } });
    expect(useThemeStore.getState().theme).toBe('light');
    expect(localStorage.getItem('hammoc-theme')).toBe('light');
  });

  it('ON: a corrupt server preset id falls back to the mode default', () => {
    localStorage.setItem('hammoc-theme', 'dark');
    usePreferencesStore.setState({ preferences: { themeSyncEnabled: true } });
    ensureThemeInitialized();

    expect(() => usePreferencesStore.setState({
      preferences: { themeSyncEnabled: true, themePresetDark: 'bogus', themePresetLight: 'navy' },
    })).not.toThrow();

    expect(useThemeStore.getState().presets).toEqual({ light: 'warm-paper', dark: 'navy' });
    expect(html.getAttribute('data-theme')).toBe('navy');
  });

  it('ON at startup: the synced preferences value wins over a stale local key', () => {
    localStorage.setItem('hammoc-theme', 'dark');
    usePreferencesStore.setState({ preferences: { themeSyncEnabled: true, theme: 'light' } });
    ensureThemeInitialized();

    expect(useThemeStore.getState().theme).toBe('light');
    expect(html.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('hammoc-theme')).toBe('light');
  });
});
