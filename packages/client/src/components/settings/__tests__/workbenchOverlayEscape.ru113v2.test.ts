/**
 * RU-11.3 v2 #25 — every Harness Workbench overlay (`fixed inset-0`) closes on
 * Escape through the app's shared overlay stack (`useOverlayEscape`), so the
 * topmost one closes and the keyboard behaves alike across the workbench (Epic 28
 * "Tab · arrows · Enter · Esc"). The behaviour of each dialog is tested next to
 * it; this guard keeps a new dialog from leaving the stack out.
 *
 * Exempt: an overlay with no cancel — it forces a choice (reload / overwrite).
 */

import { describe, it, expect } from 'vitest';

const sources = {
  ...import.meta.glob<string>(['../harness/**/*.tsx', '!../harness/**/__tests__/**'], { query: '?raw', import: 'default', eager: true }),
  ...import.meta.glob<string>(['../BmadConfigPanel.tsx', '../ContextBuilderPanel.tsx'], { query: '?raw', import: 'default', eager: true }),
};

/** Overlays without a cancel path — Escape must not pick for the user. */
const NO_ESCAPE = new Set(['../ContextBuilderPanel.tsx']);

describe('RU-11.3 v2 #25 — workbench overlays are on the Escape stack', () => {
  it('every file that draws a `fixed inset-0` overlay registers it', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(30);
    const missing = Object.entries(sources)
      .filter(([file, src]) => !NO_ESCAPE.has(file) && src.includes('fixed inset-0') && !src.includes('useOverlayEscape('))
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });
});
