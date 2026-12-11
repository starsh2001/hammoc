/**
 * RU-03.2.2 v2 verify11 신규-A (verdict #18) — the `@` project list measures the
 * room left in the visible area (the window cut down by every clipping ancestor)
 * when it opens: the caller's side if the whole list fits there, else the other
 * side if it fits there, else the side with more room with the box shortened to
 * that room (it scrolls inside). With no layout to measure it keeps the caller's
 * side.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ProjectInfo } from '@hammoc/shared';
import { ProjectMentionPalette } from '../ProjectMentionPalette';

const candidates: ProjectInfo[] = Array.from({ length: 6 }, (_, i) => ({
  originalPath: `/Users/user/project-${i}`,
  projectSlug: `slug-${i}`,
  sessionCount: 0,
  lastModified: '2026-01-31T12:00:00Z',
  methodology: 'none',
  isBmadProject: false,
}));

const LIST_HEIGHT = 322; // six rows

const rect = (top: number, bottom: number) =>
  ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/**
 * Render the list in an input group spanning `anchor`, inside a page scroll box
 * spanning `box` (window 760 tall — the scroll box, not the window, clips, as
 * the project list's `main` ends above the footer bar).
 */
function openPalette(placement: 'above' | 'below', anchor: [number, number], box: [number, number], listHeight = LIST_HEIGHT) {
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(760);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'project-mention-palette' ? listHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'scroll-box') return rect(box[0], box[1]);
    if (this.dataset.testid === 'input-group') return rect(anchor[0], anchor[1]);
    return rect(0, 0);
  });
  render(
    <div data-testid="scroll-box" style={{ overflowY: 'auto' }}>
      <div data-testid="input-group" style={{ position: 'relative' }}>
        <ProjectMentionPalette candidates={candidates} selectedIndex={0} onSelect={vi.fn()} placement={placement} />
      </div>
    </div>,
  );
  return screen.getByTestId('project-mention-palette');
}

describe('ProjectMentionPalette placement (RU-03.2.2 v2 verify11 #18)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preferred below with room below opens below at full height', () => {
    // Below: 715 - 354 - 4 = 357 >= 322.
    const list = openPalette('below', [300, 354], [60, 715]);
    expect(list).toHaveAttribute('data-placement', 'below');
    expect(list).toHaveClass('top-full');
    expect(list.style.maxHeight).toBe('');
  });

  it('preferred below without room below but with room above flips above', () => {
    // Below: 715 - 514 - 4 = 197 < 322 (the window alone would allow 242 — still short).
    // Above: 440 - 4 - 60 = 376 >= 322.
    const list = openPalette('below', [440, 514], [60, 715]);
    expect(list).toHaveAttribute('data-placement', 'above');
    expect(list).toHaveClass('bottom-full');
    expect(list).not.toHaveClass('top-full');
    expect(list.style.maxHeight).toBe('');
  });

  it('neither side fits: opens on the roomier side, shortened to that room', () => {
    // The observed shape: Above 344 - 4 - 60 = 280, Below 715 - 514 - 4 = 197.
    const list = openPalette('below', [344, 514], [60, 715]);
    expect(list).toHaveAttribute('data-placement', 'above');
    expect(list).toHaveClass('bottom-full');
    expect(list.style.maxHeight).toBe('280px');
  });

  it('neither side fits and below has more room: stays below, shortened', () => {
    // Above 200 - 4 - 60 = 136, Below 715 - 450 - 4 = 261.
    const list = openPalette('below', [200, 450], [60, 715]);
    expect(list).toHaveAttribute('data-placement', 'below');
    expect(list.style.maxHeight).toBe('261px');
  });

  it('preferred above without room above but with room below flips below', () => {
    // Above: 150 - 4 - 60 = 86 < 322. Below: 715 - 200 - 4 = 511 >= 322.
    const list = openPalette('above', [150, 200], [60, 715]);
    expect(list).toHaveAttribute('data-placement', 'below');
    expect(list).toHaveClass('top-full');
    expect(list.style.maxHeight).toBe('');
  });

  it('preferred above with room above stays above', () => {
    const list = openPalette('above', [600, 650], [60, 715]);
    expect(list).toHaveAttribute('data-placement', 'above');
    expect(list.style.maxHeight).toBe('');
  });

  it('no layout to measure (every size 0) keeps the caller side', () => {
    const above = openPalette('above', [0, 0], [0, 0], 0);
    expect(above).toHaveAttribute('data-placement', 'above');
    expect(above.style.maxHeight).toBe('');
  });

  it('no layout to measure keeps below too', () => {
    const below = openPalette('below', [0, 0], [0, 0], 0);
    expect(below).toHaveAttribute('data-placement', 'below');
    expect(below.style.maxHeight).toBe('');
  });
});
