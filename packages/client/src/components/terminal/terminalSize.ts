/**
 * Terminal screen options shared by the real emulator and the size probe, and the
 * probe itself.
 *
 * A new shell must be born at the size of the screen it will be shown in: a shell
 * that draws its first prompt at another width and is resized afterwards redraws it
 * from the old width's line count, leaving a fragment of a long prompt behind
 * (RU-12.2 v2 verify20 #39). The emulator only exists once the session does, so the
 * create request measures the screen beforehand with a throwaway xterm laid out
 * exactly like the emulator's — same font, scrollback and fit computation.
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

export const TERMINAL_FONT_FAMILY = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace";
export const TERMINAL_SCROLLBACK = 1000;

/**
 * Columns and rows an emulator filling `area` (the surface's terminal area) at
 * `fontSize` would fit, or undefined when it cannot be measured (not laid out).
 */
export function measureTerminalSize(
  area: HTMLElement,
  fontSize: number,
): { cols: number; rows: number } | undefined {
  const areaStyle = window.getComputedStyle(area);
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  Object.assign(probe.style, {
    position: 'fixed',
    left: '0',
    top: '0',
    width: areaStyle.width,
    height: areaStyle.height,
    visibility: 'hidden',
    pointerEvents: 'none',
  });
  document.body.appendChild(probe);
  const terminal = new Terminal({
    fontSize,
    fontFamily: TERMINAL_FONT_FAMILY,
    scrollback: TERMINAL_SCROLLBACK,
    disableStdin: true,
  });
  try {
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(probe);
    const dims = fitAddon.proposeDimensions();
    if (!dims || !Number.isInteger(dims.cols) || !Number.isInteger(dims.rows)) return undefined;
    if (dims.cols <= 0 || dims.rows <= 0) return undefined;
    return { cols: dims.cols, rows: dims.rows };
  } catch {
    return undefined;
  } finally {
    terminal.dispose();
    probe.remove();
  }
}
