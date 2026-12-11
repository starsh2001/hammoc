/**
 * getXtermTheme — background/foreground read from CSS variables (Story 56.2)
 */

import { describe, it, expect, afterEach } from 'vitest';
import { getXtermTheme, xtermDarkTheme, xtermLightTheme } from '../xtermTheme';

const ANSI_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow',
  'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite', 'selectionBackground',
] as const;

describe('getXtermTheme', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty('--xterm-bg');
    document.documentElement.style.removeProperty('--xterm-fg');
  });

  it('falls back to the mode palette when the variables are empty', () => {
    expect(getXtermTheme('dark')).toEqual(xtermDarkTheme);
    expect(getXtermTheme('light')).toEqual(xtermLightTheme);
  });

  it('uses the CSS variable values for background/cursorAccent and foreground/cursor', () => {
    document.documentElement.style.setProperty('--xterm-bg', '#101010');
    document.documentElement.style.setProperty('--xterm-fg', '#eeeeee');
    const theme = getXtermTheme('dark');
    expect(theme.background).toBe('#101010');
    expect(theme.cursorAccent).toBe('#101010');
    expect(theme.foreground).toBe('#eeeeee');
    expect(theme.cursor).toBe('#eeeeee');
  });

  it('keeps ANSI colors and selection color regardless of the variables', () => {
    document.documentElement.style.setProperty('--xterm-bg', '#101010');
    document.documentElement.style.setProperty('--xterm-fg', '#eeeeee');
    for (const [resolved, base] of [['dark', xtermDarkTheme], ['light', xtermLightTheme]] as const) {
      const theme = getXtermTheme(resolved);
      for (const key of ANSI_KEYS) expect(theme[key]).toBe(base[key]);
    }
  });
});
