/**
 * RU-13.3 v2 #30 — every client overlay (`fixed inset-0`) handles Escape: through the shared
 * overlay stack (`useOverlayEscape`) or its own key handling. An overlay that ignores the key
 * does not only stay open — the key falls through to the chat's stop-the-turn shortcut or to
 * a stacked layer underneath (verify6 신규-a). The behaviour of each dialog is tested next to
 * it; this guard keeps a new overlay from leaving Escape out. The workbench-only guard
 * (RU-11.3 v2 #25) additionally requires the shared stack there.
 */

import { describe, it, expect } from 'vitest';

const sources = import.meta.glob<string>(['../**/*.tsx', '!../**/__tests__/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Overlays that deliberately leave Escape alone — each with its reason. */
const NO_ESCAPE = new Set([
  // Disk-conflict modal: no cancel — it forces reload / overwrite, Escape must not pick.
  '../components/settings/ContextBuilderPanel.tsx',
  // Edit-and-resume panel: full-screen only on mobile (an in-page section on desktop), and
  // closing it drops the edited code buffer — one habitual Escape in the editor would lose it.
  '../components/scriptRunner/InstanceSourcePanel.tsx',
]);

describe('RU-13.3 v2 #30 — client overlays handle Escape', () => {
  it('every file that draws a `fixed inset-0` overlay handles Escape', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(200);
    const missing = Object.entries(sources)
      .filter(([file, src]) =>
        !NO_ESCAPE.has(file)
        && src.includes('fixed inset-0')
        && !src.includes('useOverlayEscape(')
        && !src.includes('Escape'))
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });

  it('the exemptions still draw an overlay (a stale entry is removed)', () => {
    for (const file of NO_ESCAPE) expect(sources[file]).toContain('fixed inset-0');
  });
});
