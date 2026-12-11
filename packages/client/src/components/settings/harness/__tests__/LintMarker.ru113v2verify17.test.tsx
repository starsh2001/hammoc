/**
 * RU-11.3 v2 verify17 (verdict #42): the marker tooltip has two independent
 * triggers — pointer hover and keyboard focus (Story 30.2 AC3.b). Ending one
 * must not hide the tooltip while the other is still active, and a focus that
 * came from a mouse click (not keyboard focus) must not keep it open after the
 * pointer leaves.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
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

function renderMarker() {
  render(<LintMarker issues={[issue]} onActivate={() => {}} />);
  return {
    marker: screen.getByTestId('lint-marker-error'),
    tooltip: () => screen.getByTestId('lint-marker-tooltip-error'),
  };
}

const isShown = (el: HTMLElement) => !el.className.split(/\s+/).includes('sr-only');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LintMarker tooltip triggers (RU-11.3 #42)', () => {
  it('stays visible while keyboard focus remains after the pointer passes over and leaves', () => {
    const { marker, tooltip } = renderMarker();
    act(() => marker.focus());
    expect(isShown(tooltip())).toBe(true);
    fireEvent.mouseEnter(marker);
    fireEvent.mouseLeave(marker);
    expect(isShown(tooltip())).toBe(true);
    act(() => marker.blur());
    expect(isShown(tooltip())).toBe(false);
  });

  it('stays visible while the pointer is still over the marker after keyboard focus moves on', () => {
    const { marker, tooltip } = renderMarker();
    fireEvent.mouseEnter(marker);
    act(() => marker.focus());
    act(() => marker.blur());
    expect(isShown(tooltip())).toBe(true);
    fireEvent.mouseLeave(marker);
    expect(isShown(tooltip())).toBe(false);
  });

  it('does not count a mouse-click focus as a trigger — the tooltip closes when the pointer leaves', () => {
    // jsdom answers `:focus-visible` as true for any focus; pin it to false to
    // model the focus a mouse click leaves on the button.
    const realMatches = Element.prototype.matches;
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, sel: string) {
      if (sel === ':focus-visible') return false;
      return realMatches.call(this, sel);
    });
    const { marker, tooltip } = renderMarker();
    fireEvent.mouseEnter(marker);
    act(() => marker.focus());
    expect(isShown(tooltip())).toBe(true);
    fireEvent.mouseLeave(marker);
    expect(isShown(tooltip())).toBe(false);
  });

  it('keeps the viewport shift while the trigger changes hands and drops it once hidden', () => {
    const width = 400;
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
    // Emulate layout: the tooltip's natural box overflows the right edge by 50px;
    // an applied translateX moves the measured box like a real browser would.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const m = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(this.style.transform);
      const dx = m ? Number(m[1]) : 0;
      const left = 200 + dx;
      const right = width - 8 + 50 + dx;
      return { left, right, top: 0, bottom: 10, width: right - left, height: 10, x: left, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const { marker, tooltip } = renderMarker();
    act(() => marker.focus());
    expect(tooltip().style.transform).toBe('translateX(-50px)');
    fireEvent.mouseEnter(marker);
    fireEvent.mouseLeave(marker);
    expect(isShown(tooltip())).toBe(true);
    expect(tooltip().style.transform).toBe('translateX(-50px)');
    act(() => marker.blur());
    expect(isShown(tooltip())).toBe(false);
    expect(tooltip().style.transform).toBe('');
    // Re-showing measures the untransformed box again, so the shift comes back intact.
    act(() => marker.focus());
    expect(tooltip().style.transform).toBe('translateX(-50px)');
  });
});
