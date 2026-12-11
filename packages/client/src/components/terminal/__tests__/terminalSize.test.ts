/**
 * measureTerminalSize — RU-12.2 v2 verify20 #39: the create request measures the
 * screen with a throwaway xterm laid out like the emulator (same font, scrollback
 * and fit computation), sized like the surface's terminal area.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const xterm = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  openedIn: [] as HTMLElement[],
  disposed: 0,
  proposed: { cols: 37, rows: 19 } as { cols: number; rows: number } | undefined,
  probeStyleAtOpen: [] as Array<{ width: string; height: string; visibility: string }>,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(opts: Record<string, unknown>) { xterm.options.push(opts); }
    loadAddon() {}
    open(el: HTMLElement) {
      xterm.openedIn.push(el);
      xterm.probeStyleAtOpen.push({ width: el.style.width, height: el.style.height, visibility: el.style.visibility });
    }
    dispose() { xterm.disposed++; }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class { proposeDimensions() { return xterm.proposed; } },
}));

import { measureTerminalSize, TERMINAL_FONT_FAMILY, TERMINAL_SCROLLBACK } from '../terminalSize';

describe('measureTerminalSize (RU-12.2 v2 verify20 #39)', () => {
  beforeEach(() => {
    xterm.options.length = 0;
    xterm.openedIn.length = 0;
    xterm.probeStyleAtOpen.length = 0;
    xterm.disposed = 0;
    xterm.proposed = { cols: 37, rows: 19 };
  });

  const makeArea = () => {
    const area = document.createElement('div');
    area.style.width = '300px';
    area.style.height = '400px';
    document.body.appendChild(area);
    return area;
  };

  it('fits a hidden probe the size of the area with the emulator font and scrollback', () => {
    const area = makeArea();
    expect(measureTerminalSize(area, 13)).toEqual({ cols: 37, rows: 19 });
    expect(xterm.options[0]).toMatchObject({ fontSize: 13, fontFamily: TERMINAL_FONT_FAMILY, scrollback: TERMINAL_SCROLLBACK });
    expect(xterm.probeStyleAtOpen[0]).toEqual({ width: '300px', height: '400px', visibility: 'hidden' });
    // The probe is gone and its xterm disposed.
    expect(xterm.openedIn[0].isConnected).toBe(false);
    expect(xterm.disposed).toBe(1);
    area.remove();
  });

  it('returns undefined when the area cannot be measured (not laid out)', () => {
    const area = makeArea();
    xterm.proposed = undefined;
    expect(measureTerminalSize(area, 14)).toBeUndefined();
    expect(xterm.openedIn[0].isConnected).toBe(false);
    expect(xterm.disposed).toBe(1);
    area.remove();
  });
});
