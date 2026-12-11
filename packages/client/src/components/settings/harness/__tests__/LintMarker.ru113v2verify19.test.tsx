/**
 * RU-11.3 v2 verify19 (verdict #43): the marker tooltip opens below the marker,
 * so on a card at the bottom of a scrolled pane its tail was cut off by the
 * pane's bottom edge. Once shown, it must measure the band its clipping
 * ancestors leave visible and flip above the marker when the space there fits
 * it — staying below when neither side fits, re-measuring downward on every
 * show, and keeping the horizontal viewport shift independent of the flip.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { LintIssue } from '@hammoc/shared';
import { LintMarker } from '../LintMarker';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

const issue: LintIssue = {
  ruleId: 'mcp/url-invalid',
  severity: 'error',
  cardScope: 'project',
  cardName: 'remote',
  cardDomain: 'mcp',
  location: { kind: 'path', path: ['mcpServers', 'remote', 'url'] },
  messageI18nKey: 'harness.tools.lint.rule.mcpUrlInvalid.message',
};

const WINDOW_W = 400;
const WINDOW_H = 800;
const TOOLTIP_H = 120;
const MARKER_H = 20;

interface Layout {
  /** Visible box of the scrolling pane (`overflow: auto`). */
  pane: { top: number; bottom: number };
  /** Top of the marker wrapper. */
  markerTop: number;
  /** How far the natural (unshifted) tooltip box overflows the right edge. */
  rightOverflow?: number;
}

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

/** Emulates layout: the tooltip box follows its `top-full`/`bottom-full` class and any `translateX`. */
function mockLayout(layout: Layout) {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(WINDOW_W);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(WINDOW_H);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'pane') return rect(0, layout.pane.top, WINDOW_W, layout.pane.bottom);
    if (this.getAttribute('role') === 'tooltip') {
      const m = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(this.style.transform);
      const dx = m ? Number(m[1]) : 0;
      const left = 200 + dx;
      const right = WINDOW_W - 8 + (layout.rightOverflow ?? -50) + dx;
      const above = this.className.split(/\s+/).includes('bottom-full');
      const top = above ? layout.markerTop - 4 - TOOLTIP_H : layout.markerTop + MARKER_H + 4;
      return rect(left, top, right, top + TOOLTIP_H);
    }
    // marker wrapper and everything else
    return rect(200, layout.markerTop, 230, layout.markerTop + MARKER_H);
  });
}

function renderInPane() {
  render(
    <div data-testid="pane" style={{ overflowY: 'auto' }}>
      <LintMarker issues={[issue]} onActivate={() => {}} />
    </div>,
  );
  return {
    marker: screen.getByTestId('lint-marker-error'),
    tooltip: () => screen.getByTestId('lint-marker-tooltip-error'),
  };
}

const classes = (el: HTMLElement) => el.className.split(/\s+/);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LintMarker tooltip vertical flip (RU-11.3 #43)', () => {
  it('flips above the marker when its bottom passes the scroll pane and the space above fits', () => {
    // Window is tall (800) but the pane ends at 600 — the marker sits at its bottom.
    mockLayout({ pane: { top: 100, bottom: 600 }, markerTop: 560 });
    const { marker, tooltip } = renderInPane();
    act(() => marker.focus());
    expect(classes(tooltip())).toContain('bottom-full');
    expect(classes(tooltip())).not.toContain('top-full');
  });

  it('stays below when the space above inside the pane is too small as well', () => {
    // Pane band is 440..600; above needs 120 + 4 + 8 → only 120 px available.
    mockLayout({ pane: { top: 440, bottom: 600 }, markerTop: 560 });
    const { marker, tooltip } = renderInPane();
    act(() => marker.focus());
    expect(classes(tooltip())).toContain('top-full');
    expect(classes(tooltip())).not.toContain('bottom-full');
  });

  it('stays below when it fits under the marker', () => {
    mockLayout({ pane: { top: 100, bottom: 600 }, markerTop: 200 });
    const { marker, tooltip } = renderInPane();
    act(() => marker.focus());
    expect(classes(tooltip())).toContain('top-full');
  });

  it('re-measures downward on the next show', () => {
    const layout: Layout = { pane: { top: 100, bottom: 600 }, markerTop: 560 };
    mockLayout(layout);
    const { marker, tooltip } = renderInPane();
    act(() => marker.focus());
    expect(classes(tooltip())).toContain('bottom-full');
    act(() => marker.blur());
    expect(classes(tooltip())).toContain('sr-only');
    // The pane was scrolled so the marker now has room below.
    layout.markerTop = 200;
    act(() => marker.focus());
    expect(classes(tooltip())).toContain('top-full');
    expect(classes(tooltip())).not.toContain('bottom-full');
  });

  it('keeps the horizontal viewport shift while flipped above', () => {
    mockLayout({ pane: { top: 100, bottom: 600 }, markerTop: 560, rightOverflow: 50 });
    const { marker, tooltip } = renderInPane();
    act(() => marker.focus());
    expect(classes(tooltip())).toContain('bottom-full');
    expect(tooltip().style.transform).toBe('translateX(-50px)');
  });
});
