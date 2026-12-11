/**
 * useTheme Hook Tests
 * Story 1.5: End-to-End Test Page
 * Story 10.2: Added 'system' theme support tests
 * Story 56.2: Backed by the shared themeStore (mode + per-mode preset slots)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTheme } from '../useTheme';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { resetThemeStoreForTests } from '../../stores/themeStore';

describe('useTheme', () => {
  // Mock matchMedia
  let mediaQueryMatches = false;
  const mockChangeListeners: Array<(e: MediaQueryListEvent) => void> = [];

  const mockMatchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: mediaQueryMatches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn((_event: string, handler: (e: MediaQueryListEvent) => void) => {
      mockChangeListeners.push(handler);
    }),
    removeEventListener: vi.fn((_event: string, handler: (e: MediaQueryListEvent) => void) => {
      const idx = mockChangeListeners.indexOf(handler);
      if (idx >= 0) mockChangeListeners.splice(idx, 1);
    }),
    dispatchEvent: vi.fn(),
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mediaQueryMatches = false;
    mockChangeListeners.length = 0;
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    Object.defineProperty(window, 'matchMedia', {
      value: mockMatchMedia,
      writable: true,
    });
    // Reset document classes + the shared theme store (lazy re-init on next render)
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.removeProperty('color-scheme');
    resetThemeStoreForTests();
  });

  afterEach(() => {
    document.documentElement.classList.remove('dark');
  });

  describe('initial state', () => {
    it('should return dark theme by default when no preference is set', () => {
      const { result } = renderHook(() => useTheme());
      expect(result.current.theme).toBe('dark');
    });

    it('should restore theme from preferencesStore', () => {
      usePreferencesStore.setState({ preferences: { theme: 'dark' }, loaded: true });
      const { result } = renderHook(() => useTheme());
      expect(result.current.theme).toBe('dark');
    });

    it('should use light theme when stored in preferencesStore', () => {
      usePreferencesStore.setState({ preferences: { theme: 'light' }, loaded: true });
      const { result } = renderHook(() => useTheme());
      expect(result.current.theme).toBe('light');
    });

    it('should use system theme when stored in preferencesStore', () => {
      usePreferencesStore.setState({ preferences: { theme: 'system' }, loaded: true });
      const { result } = renderHook(() => useTheme());
      expect(result.current.theme).toBe('system');
    });
  });

  describe('toggleTheme', () => {
    it('should toggle from light to dark', () => {
      usePreferencesStore.setState({ preferences: { theme: 'light' }, loaded: true });
      const { result } = renderHook(() => useTheme());
      expect(result.current.theme).toBe('light');

      act(() => {
        result.current.toggleTheme();
      });

      expect(result.current.theme).toBe('dark');
    });

    it('should toggle from dark to light', () => {
      usePreferencesStore.setState({ preferences: { theme: 'dark' }, loaded: true });
      const { result } = renderHook(() => useTheme());
      expect(result.current.theme).toBe('dark');

      act(() => {
        result.current.toggleTheme();
      });

      expect(result.current.theme).toBe('light');
    });

    it('should toggle from system (OS dark) to light', () => {
      mediaQueryMatches = true;
      usePreferencesStore.setState({ preferences: { theme: 'system' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.toggleTheme();
      });

      expect(result.current.theme).toBe('light');
    });

    it('should toggle from system (OS light) to dark', () => {
      mediaQueryMatches = false;
      usePreferencesStore.setState({ preferences: { theme: 'system' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.toggleTheme();
      });

      expect(result.current.theme).toBe('dark');
    });

    it('should save theme to localStorage (device-local)', () => {
      usePreferencesStore.setState({ preferences: { theme: 'light' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.toggleTheme();
      });

      expect(localStorage.getItem('hammoc-theme')).toBe('dark');
    });
  });

  describe('setTheme', () => {
    it('should set theme to dark', () => {
      usePreferencesStore.setState({ preferences: { theme: 'light' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.setTheme('dark');
      });

      expect(result.current.theme).toBe('dark');
    });

    it('should set theme to light', () => {
      usePreferencesStore.setState({ preferences: { theme: 'dark' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.setTheme('light');
      });

      expect(result.current.theme).toBe('light');
    });

    it('should set theme to system', () => {
      usePreferencesStore.setState({ preferences: { theme: 'dark' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.setTheme('system');
      });

      expect(result.current.theme).toBe('system');
    });

    it('should save theme to localStorage (device-local)', () => {
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.setTheme('dark');
      });

      expect(localStorage.getItem('hammoc-theme')).toBe('dark');
    });
  });

  describe('document class', () => {
    it('should add dark class to document when theme is dark', () => {
      usePreferencesStore.setState({ preferences: { theme: 'dark' }, loaded: true });
      renderHook(() => useTheme());
      expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it('should remove dark class from document when theme is light', () => {
      document.documentElement.classList.add('dark');
      usePreferencesStore.setState({ preferences: { theme: 'light' }, loaded: true });
      renderHook(() => useTheme());
      expect(document.documentElement.classList.contains('dark')).toBe(false);
    });

    it('should toggle dark class when theme changes', () => {
      usePreferencesStore.setState({ preferences: { theme: 'light' }, loaded: true });
      const { result } = renderHook(() => useTheme());

      expect(document.documentElement.classList.contains('dark')).toBe(false);

      act(() => {
        result.current.toggleTheme();
      });

      expect(document.documentElement.classList.contains('dark')).toBe(true);

      act(() => {
        result.current.toggleTheme();
      });

      expect(document.documentElement.classList.contains('dark')).toBe(false);
    });

    it('should apply dark class when system theme is set and OS prefers dark', () => {
      mediaQueryMatches = true;
      usePreferencesStore.setState({ preferences: { theme: 'system' }, loaded: true });
      renderHook(() => useTheme());
      expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it('should remove dark class when system theme is set and OS prefers light', () => {
      mediaQueryMatches = false;
      document.documentElement.classList.add('dark');
      usePreferencesStore.setState({ preferences: { theme: 'system' }, loaded: true });
      renderHook(() => useTheme());
      expect(document.documentElement.classList.contains('dark')).toBe(false);
    });

    it('should respond to OS theme changes when in system mode', () => {
      mediaQueryMatches = false;
      usePreferencesStore.setState({ preferences: { theme: 'system' }, loaded: true });
      renderHook(() => useTheme());

      expect(document.documentElement.classList.contains('dark')).toBe(false);

      // Simulate OS switching to dark mode
      act(() => {
        mediaQueryMatches = true;
        mockChangeListeners.forEach(handler =>
          handler({ matches: true } as MediaQueryListEvent)
        );
      });

      expect(document.documentElement.classList.contains('dark')).toBe(true);
    });
  });

  // RU-13.2 #17: the stylesheet's `color-scheme: dark light` lets the browser pick by
  // OS preference, so uncolored text followed the OS instead of the app theme.
  describe('root color-scheme follows the app theme (RU-13.2 #17)', () => {
    const scheme = () => document.documentElement.style.getPropertyValue('color-scheme');

    it('app dark on an OS-light browser pins color-scheme to dark', () => {
      mediaQueryMatches = false;
      localStorage.setItem('hammoc-theme', 'dark');
      renderHook(() => useTheme());
      expect(scheme()).toBe('dark');
    });

    it('app light on an OS-dark browser pins color-scheme to light', () => {
      mediaQueryMatches = true;
      localStorage.setItem('hammoc-theme', 'light');
      renderHook(() => useTheme());
      expect(scheme()).toBe('only light');
    });

    // RU-13.2 verify6 A: a bare `light` declares the page light-only, which lets a browser's
    // forced dark (Chrome auto-darken web contents) repaint the chosen light theme.
    // `only light` opts the page out of that, as the stylesheet's `dark light` did before #17.
    it('light mode opts out of browser forced dark (only light)', () => {
      mediaQueryMatches = true;
      localStorage.setItem('hammoc-theme', 'system');
      const { result } = renderHook(() => useTheme());
      act(() => {
        mediaQueryMatches = false;
        mockChangeListeners.forEach(handler => handler({ matches: false } as MediaQueryListEvent));
      });
      expect(scheme()).toBe('only light');
      act(() => { result.current.setTheme('light'); });
      expect(scheme()).toBe('only light');
    });

    it('changes together with .dark when the theme is switched', () => {
      localStorage.setItem('hammoc-theme', 'light');
      const { result } = renderHook(() => useTheme());
      act(() => {
        result.current.setTheme('dark');
        expect(document.documentElement.classList.contains('dark')).toBe(true);
        expect(scheme()).toBe('dark');
      });
    });

    it('system mode follows an OS scheme change', () => {
      mediaQueryMatches = false;
      localStorage.setItem('hammoc-theme', 'system');
      renderHook(() => useTheme());
      expect(scheme()).toBe('only light');
      act(() => {
        mediaQueryMatches = true;
        mockChangeListeners.forEach(handler => handler({ matches: true } as MediaQueryListEvent));
      });
      expect(scheme()).toBe('dark');
    });
  });

  describe('shared store + presets (Story 56.2)', () => {
    const html = document.documentElement;

    it('a change in one instance reaches every other instance immediately', () => {
      const a = renderHook(() => useTheme());
      const b = renderHook(() => useTheme());

      act(() => {
        a.result.current.setTheme('light');
      });
      expect(b.result.current.theme).toBe('light');
      expect(b.result.current.resolvedTheme).toBe('light');

      act(() => {
        b.result.current.setPreset('light', 'warm-paper');
        a.result.current.setTheme('dark');
      });
      expect(b.result.current.resolvedTheme).toBe('dark');
      expect(a.result.current.activePresetId).toBe('navy');
    });

    it('setPreset touches only its own slot', () => {
      localStorage.setItem('hammoc-theme-preset-light', 'warm-paper');
      const { result } = renderHook(() => useTheme());

      act(() => {
        result.current.setPreset('dark', 'navy');
      });
      expect(result.current.presets.light).toBe('warm-paper');
      expect(localStorage.getItem('hammoc-theme-preset-dark')).toBe('navy');
      expect(localStorage.getItem('hammoc-theme-preset-light')).toBe('warm-paper');

      act(() => {
        result.current.setPreset('light', 'warm-paper');
      });
      expect(result.current.presets.dark).toBe('navy');
    });

    it('system mode follows an OS scheme change with the other slot preset', () => {
      mediaQueryMatches = false;
      localStorage.setItem('hammoc-theme', 'system');
      const { result } = renderHook(() => useTheme());
      expect(html.getAttribute('data-theme')).toBe('warm-paper');

      act(() => {
        mockChangeListeners.forEach(handler => handler({ matches: true } as MediaQueryListEvent));
      });

      expect(html.getAttribute('data-theme')).toBe('navy');
      expect(html.classList.contains('dark')).toBe(true);
      expect(result.current.activePresetId).toBe('navy');
    });

    it('unknown or mode-mismatched stored preset ids fall back to the mode default', () => {
      localStorage.setItem('hammoc-theme', 'light');
      localStorage.setItem('hammoc-theme-preset-light', 'navy');
      localStorage.setItem('hammoc-theme-preset-dark', 'bogus');
      let hook: ReturnType<typeof renderHook<ReturnType<typeof useTheme>, unknown>> | undefined;
      expect(() => {
        hook = renderHook(() => useTheme());
      }).not.toThrow();
      expect(hook!.result.current.presets).toEqual({ light: 'warm-paper', dark: 'navy' });
      expect(html.getAttribute('data-theme')).toBe('warm-paper');
    });

    it('setPreset normalizes an unregistered id to the mode default', () => {
      const { result } = renderHook(() => useTheme());
      act(() => {
        result.current.setPreset('dark', 'bogus');
      });
      expect(result.current.presets.dark).toBe('navy');
    });

    it('.dark and data-theme change in the same call', () => {
      localStorage.setItem('hammoc-theme', 'light');
      const { result } = renderHook(() => useTheme());
      // Synchronously after the call (inside act, before any effect could run),
      // both reflect the new mode.
      act(() => {
        result.current.setTheme('dark');
        expect(html.classList.contains('dark')).toBe(true);
        expect(html.getAttribute('data-theme')).toBe('navy');
      });
    });

    it('sets data-theme on first apply together with the mode', () => {
      localStorage.setItem('hammoc-theme', 'dark');
      renderHook(() => useTheme());
      expect(html.classList.contains('dark')).toBe(true);
      expect(html.getAttribute('data-theme')).toBe('navy');
    });
  });
});
