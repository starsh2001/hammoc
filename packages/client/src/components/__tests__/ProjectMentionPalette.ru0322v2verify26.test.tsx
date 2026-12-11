/**
 * RU-03.2.2 v2 verify26 신규-A (verdict #27) — following the selected row in the
 * `@` project list scrolls the list box only. It used scrollIntoView, which also
 * scrolls the page's scroll box; on open that ran before the measured side was
 * drawn, so in a low window the list flipped above with a height measured before
 * the page moved and its top slid under the fixed header.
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

const rect = (top: number, bottom: number) =>
  ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

// The observed low-window shape (330px): visible area below the header 65..300,
// input group 218..260, natural list height 149 — 149 fits above (218 - 4 - 65),
// only 36 below, less than the first row.
const LIST_HEIGHT = 149;
const LIST_TOP = 65; // above the input: 218 - 4 - 149
const ROW_HEIGHT = 40;
const LIST_CLIENT_HEIGHT = 147; // 149 less the 1px borders

/** scrollTop per element (jsdom keeps none). */
const scrollTops = new WeakMap<Element, number>();

function setup() {
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(330);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'project-mention-palette' ? LIST_HEIGHT : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'project-mention-palette' ? LIST_CLIENT_HEIGHT : 0;
  });
  vi.spyOn(Element.prototype, 'clientTop', 'get').mockImplementation(function (this: Element) {
    return (this as HTMLElement).dataset?.testid === 'project-mention-palette' ? 1 : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return scrollTops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) {
    scrollTops.set(this, v);
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'scroll-box') return rect(65, 300);
    if (this.dataset.testid === 'input-group') return rect(218, 260);
    if (this.dataset.testid === 'project-mention-palette') return rect(LIST_TOP, LIST_TOP + LIST_HEIGHT);
    if (this.getAttribute('role') === 'option') {
      const list = this.closest('[data-testid="project-mention-palette"]')!;
      const index = Array.from(list.children).indexOf(this);
      const top = LIST_TOP + 1 + 4 + index * ROW_HEIGHT - (scrollTops.get(list) ?? 0);
      return rect(top, top + ROW_HEIGHT);
    }
    return rect(0, 0);
  });
  const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');

  const ui = (selectedIndex: number) => (
    <div data-testid="scroll-box" style={{ overflowY: 'auto' }}>
      <div data-testid="input-group" style={{ position: 'relative' }}>
        <ProjectMentionPalette candidates={candidates} selectedIndex={selectedIndex} onSelect={vi.fn()} placement="below" />
      </div>
    </div>
  );
  const view = render(ui(0));
  return {
    scrollIntoView,
    list: screen.getByTestId('project-mention-palette'),
    scrollBox: screen.getByTestId('scroll-box'),
    select: (index: number) => view.rerender(ui(index)),
  };
}

describe('ProjectMentionPalette row following (RU-03.2.2 v2 verify26 #27)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opening in a low window leaves the page scroll box alone and the list stays inside the top bound', () => {
    const { scrollIntoView, list, scrollBox } = setup();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollBox.scrollTop).toBe(0);
    expect(list).toHaveAttribute('data-placement', 'above');
    expect(list.style.maxHeight).toBe('');
    expect(list.scrollTop).toBe(0);
  });

  it('moving the selection to a row below the box scrolls only the list box', () => {
    const { scrollIntoView, list, scrollBox, select } = setup();
    select(5);
    // Row 5: 65 + 1 + 4 + 200 = 270..310; the box shows 66..213 → scroll by 97.
    expect(list.scrollTop).toBe(97);
    expect(scrollBox.scrollTop).toBe(0);
    expect(scrollIntoView).not.toHaveBeenCalled();
    // Back to the first row: 70 - 97 = -27 < 66 → scroll up by 93 to 4 (the top padding).
    select(0);
    expect(list.scrollTop).toBe(4);
    expect(scrollBox.scrollTop).toBe(0);
  });
});
