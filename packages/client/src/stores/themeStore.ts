/**
 * Theme Store - the single shared theme bundle (Epic 56, Story 56.2)
 *
 * Bundle = mode (`theme`) + one preset slot per resolved mode. One store for
 * the whole app so every useTheme() consumer (editors, terminals, Mermaid, …)
 * follows a change at once instead of holding its own copy.
 *
 * DOM rule: `.dark`, `data-theme` and the root `color-scheme` are written together, in the same
 * synchronous step as every state transition (local change · OS scheme change
 * · sync receive) — never in a React effect, where child effects would run
 * before the parent's and read stale CSS variables.
 *
 * Persistence:
 * - Sync OFF (default, `themeSyncEnabled` absent/false): localStorage is the
 *   source of truth; server theme/preset values are ignored; no PATCH.
 * - Sync ON: server preferences are the source of truth; localStorage is a
 *   write-through cache used for the first paint; local changes PATCH through
 *   preferencesStore; server-side changes are adopted.
 */

import { create } from 'zustand';
import { resolveThemePresetId, type ThemePresetMode, type UserPreferences } from '@hammoc/shared';
import { usePreferencesStore } from './preferencesStore';

export type Theme = 'light' | 'dark' | 'system';

// Device-local keys: theme lives in this browser's localStorage (the original
// pre-server-migration key), preset slots next to it.
const THEME_KEY = 'hammoc-theme';
const PRESET_KEYS: Record<ThemePresetMode, string> = {
  light: 'hammoc-theme-preset-light',
  dark: 'hammoc-theme-preset-dark',
};
const PRESET_PREF_FIELDS = {
  light: 'themePresetLight',
  dark: 'themePresetDark',
} as const satisfies Record<ThemePresetMode, keyof UserPreferences>;

interface ThemeStore {
  /** false until the first consumer initializes the bundle (lazy — see ensureThemeInitialized) */
  initialized: boolean;
  theme: Theme;
  presets: Record<ThemePresetMode, string>;
  osPrefersDark: boolean;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setPreset: (mode: ThemePresetMode, id: string) => void;
  setThemeSync: (enabled: boolean) => void;
}

function isTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark' || value === 'system';
}

function readLocal(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function writeLocal(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch { /* quota / unavailable */ }
}

// Samsung Internet doesn't support prefers-color-scheme; fall back to dark
const isSamsungBrowser = typeof navigator !== 'undefined' && /SamsungBrowser/i.test(navigator.userAgent);

export function resolveMode(theme: Theme, osPrefersDark: boolean): ThemePresetMode {
  return theme === 'system' ? (osPrefersDark ? 'dark' : 'light') : theme;
}

function isSyncOn(): boolean {
  return usePreferencesStore.getState().preferences.themeSyncEnabled === true;
}

function applyToDom(theme: Theme, presets: Record<ThemePresetMode, string>, osPrefersDark: boolean): void {
  if (typeof document === 'undefined') return;
  const resolved = resolveMode(theme, osPrefersDark);
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.setAttribute('data-theme', presets[resolved]);
  // Pin the document color-scheme to the app's mode: the stylesheet's `dark light`
  // lets the browser pick by OS preference, so uncolored text and native controls
  // would follow the OS instead of the chosen theme. Light is declared `only light`:
  // a bare `light` marks the page light-only, so browsers with forced dark (Chrome's
  // auto-darken web contents) would repaint the chosen light theme algorithmically.
  root.style.setProperty('color-scheme', resolved === 'light' ? 'only light' : 'dark');
}

/** Commit a bundle change: state and DOM in one synchronous step. */
function commit(partial: Partial<Pick<ThemeStore, 'theme' | 'presets' | 'osPrefersDark'>>): void {
  useThemeStore.setState(partial);
  const { theme, presets, osPrefersDark } = useThemeStore.getState();
  applyToDom(theme, presets, osPrefersDark);
}

// ── OS color scheme ─────────────────────────────────────────────────────────
let mediaQuery: MediaQueryList | null = null;

function onOsSchemeChange(e: MediaQueryListEvent): void {
  commit({ osPrefersDark: e.matches });
}

function readOsPrefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  if (isSamsungBrowser) return true;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function bindOsScheme(): void {
  if (mediaQuery || typeof window === 'undefined' || !window.matchMedia || isSamsungBrowser) return;
  mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  mediaQuery.addEventListener('change', onOsSchemeChange);
}

// ── Server bundle ───────────────────────────────────────────────────────────
type Bundle = Pick<ThemeStore, 'theme' | 'presets'>;

/**
 * The bundle after applying the server's values when sync is ON — returns `base`
 * itself when sync is OFF or nothing differs. Only fields the server carries are
 * taken; preset ids are normalized so a corrupt server value cannot break the UI.
 */
function overlayServerBundle(base: Bundle, prefs: UserPreferences): Bundle {
  if (prefs.themeSyncEnabled !== true) return base;
  const theme = isTheme(prefs.theme) ? prefs.theme : base.theme;
  const presets = { ...base.presets };
  for (const mode of ['light', 'dark'] as const) {
    const raw = prefs[PRESET_PREF_FIELDS[mode]];
    if (raw !== undefined) presets[mode] = resolveThemePresetId(mode, raw);
  }
  if (theme === base.theme && presets.light === base.presets.light && presets.dark === base.presets.dark) {
    return base;
  }
  return { theme, presets };
}

function writeLocalBundle(bundle: Bundle): void {
  writeLocal(THEME_KEY, bundle.theme);
  writeLocal(PRESET_KEYS.light, bundle.presets.light);
  writeLocal(PRESET_KEYS.dark, bundle.presets.dark);
}

// ── Initialization ──────────────────────────────────────────────────────────
function readInitialTheme(): Theme {
  const local = readLocal(THEME_KEY);
  if (isTheme(local)) return local;
  // One-time migration: adopt the value still on the server (for users coming off server
  // storage), persist it locally, then localStorage is authoritative from here on.
  const stored = usePreferencesStore.getState().preferences.theme;
  if (isTheme(stored)) {
    writeLocal(THEME_KEY, stored);
    return stored;
  }
  return 'dark';
}

/**
 * Initialize the bundle on first use (localStorage → migration → defaults) and
 * apply it to the DOM — mode and preset in the same call, so a preset never adds
 * a flash of its own. Lazy rather than at import so the reads happen when the
 * app first renders; safe to call during render because until it has run no
 * component can be subscribed to this store.
 */
export function ensureThemeInitialized(): void {
  if (useThemeStore.getState().initialized) return;
  bindOsScheme();
  const local: Bundle = {
    theme: readInitialTheme(),
    presets: {
      light: resolveThemePresetId('light', readLocal(PRESET_KEYS.light)),
      dark: resolveThemePresetId('dark', readLocal(PRESET_KEYS.dark)),
    },
  };
  // Sync ON: the preferences cache is as fresh as the local keys (both are
  // write-through), fresher once init() has loaded — overlay it before the one commit.
  const bundle = overlayServerBundle(local, usePreferencesStore.getState().preferences);
  commit({ ...bundle, osPrefersDark: readOsPrefersDark() });
  if (bundle !== local) writeLocalBundle(bundle);
  useThemeStore.setState({ initialized: true });
}

/** Test helper: drop the initialized bundle and the OS scheme listener. */
export function resetThemeStoreForTests(): void {
  mediaQuery?.removeEventListener('change', onOsSchemeChange);
  mediaQuery = null;
  useThemeStore.setState({
    initialized: false,
    theme: 'dark',
    presets: { light: resolveThemePresetId('light', null), dark: resolveThemePresetId('dark', null) },
    osPrefersDark: false,
  });
}

export const useThemeStore = create<ThemeStore>((_set, get) => ({
  initialized: false,
  theme: 'dark',
  presets: { light: resolveThemePresetId('light', null), dark: resolveThemePresetId('dark', null) },
  osPrefersDark: false,

  setTheme: (theme) => {
    ensureThemeInitialized();
    commit({ theme });
    writeLocal(THEME_KEY, theme);
    if (isSyncOn()) usePreferencesStore.getState().updatePreference('theme', theme);
  },

  toggleTheme: () => {
    ensureThemeInitialized();
    const { theme, osPrefersDark } = get();
    // system resolves to the actual mode first, then flips to the opposite
    get().setTheme(resolveMode(theme, osPrefersDark) === 'dark' ? 'light' : 'dark');
  },

  setPreset: (mode, id) => {
    ensureThemeInitialized();
    const resolvedId = resolveThemePresetId(mode, id);
    commit({ presets: { ...get().presets, [mode]: resolvedId } });
    writeLocal(PRESET_KEYS[mode], resolvedId);
    if (isSyncOn()) usePreferencesStore.getState().updatePreference(PRESET_PREF_FIELDS[mode], resolvedId);
  },

  setThemeSync: (enabled) => {
    ensureThemeInitialized();
    const prefs = usePreferencesStore.getState();
    if (enabled) {
      // One PATCH = one server merge = one broadcast: other devices receive the
      // toggle and this device's bundle (the new server seed) in the same message.
      const { theme, presets } = get();
      prefs.updatePreferences({
        theme,
        themePresetLight: presets.light,
        themePresetDark: presets.dark,
        themeSyncEnabled: true,
      });
    } else {
      // Each device already holds its last synced bundle locally (write-through),
      // so turning sync off needs nothing beyond the toggle itself.
      prefs.updatePreference('themeSyncEnabled', false);
    }
  },
}));

// ── Sync receive ────────────────────────────────────────────────────────────
// While sync is ON, server preference changes (init() load or another device's
// `preferences:changed`) are adopted into the bundle, the DOM and the local cache.
// While OFF they are ignored — the bundle stays device-local.
function adoptServerBundle(prefs: UserPreferences): void {
  const current = useThemeStore.getState();
  if (!current.initialized) return;
  const next = overlayServerBundle(current, prefs);
  if (next === current) return;
  commit(next);
  writeLocalBundle(next);
}

usePreferencesStore.subscribe((state, prev) => {
  if (state.preferences !== prev.preferences) adoptServerBundle(state.preferences);
});
