/**
 * Theme Hook
 * Story 1.5: End-to-End Test Page
 * Story 10.2: Added 'system' theme option with OS preference detection
 * Story 56.2: Selector over the shared themeStore (mode + per-mode preset slots)
 *
 * Manages dark/light/system theme, persisted device-locally in localStorage
 * (server preferences value is read once as a legacy migration source only,
 * unless theme sync is turned on — see themeStore).
 */

import type { ThemePresetMode } from '@hammoc/shared';
import { useThemeStore, ensureThemeInitialized, resolveMode, type Theme } from '../stores/themeStore';

export type { Theme };

export interface UseThemeReturn {
  /** Raw theme preference ('light' | 'dark' | 'system') */
  theme: Theme;
  /** Resolved effective theme ('light' | 'dark'), accounts for OS preference when 'system' */
  resolvedTheme: 'dark' | 'light';
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  /** Preset id of the slot for the resolved mode (the one applied as `data-theme`) */
  activePresetId: string;
  /** Preset id per mode slot */
  presets: Record<ThemePresetMode, string>;
  setPreset: (mode: ThemePresetMode, id: string) => void;
}

/**
 * Hook for managing theme state
 * @returns Theme state and control functions
 */
export function useTheme(): UseThemeReturn {
  ensureThemeInitialized();
  const theme = useThemeStore((s) => s.theme);
  const presets = useThemeStore((s) => s.presets);
  const osPrefersDark = useThemeStore((s) => s.osPrefersDark);
  const setTheme = useThemeStore((s) => s.setTheme);
  const toggleTheme = useThemeStore((s) => s.toggleTheme);
  const setPreset = useThemeStore((s) => s.setPreset);

  const resolvedTheme = resolveMode(theme, osPrefersDark);

  return {
    theme,
    resolvedTheme,
    toggleTheme,
    setTheme,
    activePresetId: presets[resolvedTheme],
    presets,
    setPreset,
  };
}
