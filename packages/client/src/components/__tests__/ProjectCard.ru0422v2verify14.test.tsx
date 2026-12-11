/**
 * RU-04.2.2 v2 verify14 신규-B (verdict #25) — the project card's ⋮ menu measures
 * the visible part of the list's scroll box: it opens below when it fits there,
 * above when only that side fits, and when neither side has room for the whole
 * menu it is pushed inside the visible area at full height (never shortened).
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ProjectCard } from '../ProjectCard';
import type { ProjectInfo } from '@hammoc/shared';

const project: ProjectInfo = {
  originalPath: '/Users/user/plain-project',
  projectSlug: 'def456',
  sessionCount: 2,
  lastModified: '2026-01-31T12:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

const MENU_LABEL = '프로젝트 메뉴';
const MENU_HEIGHT = 270; // six touch rows

const rect = (top: number, bottom: number) =>
  ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/**
 * Render the card inside a scrolling list box spanning `box` (window 900 tall —
 * the list box, not the window, is what clips), the ⋮ button (and its
 * positioned wrapper) at `buttonTop`, 24px tall.
 */
function openMenu(buttonTop: number, box: [number, number]) {
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'menu' ? MENU_HEIGHT : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'list-box') return rect(box[0], box[1]);
    if (this.getAttribute('aria-label') === MENU_LABEL) return rect(buttonTop, buttonTop + 24);
    if (this.firstElementChild?.getAttribute('aria-label') === MENU_LABEL) return rect(buttonTop, buttonTop + 24);
    return rect(0, 0);
  });
  render(
    <div data-testid="list-box" style={{ overflowY: 'auto' }}>
      <ProjectCard
        project={project}
        onClick={vi.fn()}
        onDelete={vi.fn()}
        onPin={vi.fn()}
        onHide={vi.fn()}
        onRelocate={vi.fn()}
      />
    </div>,
  );
  fireEvent.click(screen.getByRole('button', { name: MENU_LABEL }));
  return screen.getByRole('menu');
}

describe('ProjectCard ⋮ menu placement (RU-04.2.2 v2 verify14 #25)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens below the button when the whole menu fits under it in the list box', () => {
    // 174 + 4 + 270 = 448 <= 700 - 8
    const menu = openMenu(150, [100, 700]);
    expect(menu).toHaveAttribute('data-placement', 'down');
    expect(menu).toHaveClass('top-full');
    expect(menu.style.visibility).toBe('');
  });

  it('a card near the bottom edge of the list box opens its menu upward', () => {
    // Below: 624 + 4 + 270 = 898 > 692 (the window alone would allow it — the list box clips).
    // Above: 600 - 4 - 270 = 326 >= 108.
    const menu = openMenu(600, [100, 700]);
    expect(menu).toHaveAttribute('data-placement', 'up');
    expect(menu).toHaveClass('bottom-full');
    expect(menu).not.toHaveClass('top-full');
  });

  it('with room on neither side the menu keeps its full height and is pushed inside the visible area', () => {
    // A low landscape list box (60..360): below 174 + 274 = 448 > 352, above 150 - 274 < 68.
    const menu = openMenu(150, [60, 360]);
    expect(menu).toHaveAttribute('data-placement', 'shifted');
    expect(menu).not.toHaveClass('top-full');
    expect(menu).not.toHaveClass('bottom-full');
    expect(menu.style.maxHeight).toBe('');
    // Viewport top = max(60, 360 - 8 - 270) = 82 → 82 - 150 (wrapper top) = -68px,
    // so the menu spans 82..352, inside the list box.
    expect(menu.style.top).toBe('-68px');
  });
});
