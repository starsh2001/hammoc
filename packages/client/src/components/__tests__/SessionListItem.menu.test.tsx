/**
 * RU-09.2.1 v2 — the session card's ⋮ menu. It is drawn on a window-fixed
 * layer on the body (#29 / verify21 신규-B), so it is placed against the window,
 * not the list's scroll box: below when it fits, else above (a card at the
 * bottom of the list, #26), else pushed into the window over the button — never
 * height-capped by the list box. Escape closes it through the shared overlay
 * stack (#27 / verify18 신규-B). Being last on the body, it takes focus when it
 * opens and hands it back to ⋮ when it closes (verify22 신규-A). When the list
 * moves the button without the user (a re-sorted list, scroll anchoring) the
 * menu follows it, and closes only once the button leaves the visible part of
 * the list — never left beside another card (verify22 신규-B → #38, Q75 ⓑ).
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionListItem } from '../SessionListItem';
import type { SessionListItem as SessionListItemType } from '@hammoc/shared';

const session: SessionListItemType = {
  sessionId: 'session-1',
  firstPrompt: 'hello',
  messageCount: 3,
  created: '2026-01-15T09:30:00Z',
  modified: '2026-02-01T10:00:00Z',
};

const rect = (top: number, bottom: number, left = 0, right = 300) =>
  ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

const onDelete = vi.fn();

/**
 * Render the card inside a scrolling list box spanning `box` in a window
 * `windowHeight` tall (844 wide), with the ⋮ button's top at `buttonTop`
 * (24px tall, right edge 830) and a `menuHeight` menu.
 */
function renderInListBox({
  buttonTop,
  box = [100, 700],
  windowHeight = 900,
  menuHeight = 190,
}: { buttonTop: number; box?: [number, number]; windowHeight?: number; menuHeight?: number }) {
  // Mutable: a test moves the button or grows the menu after opening it.
  const geo = { buttonTop, menuHeight };
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(windowHeight);
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(844);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'menu' ? geo.menuHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'list-box') return rect(box[0], box[1], 0, 844);
    if (this.getAttribute('aria-label') === '세션 메뉴') return rect(geo.buttonTop, geo.buttonTop + 24, 806, 830);
    return rect(0, 0);
  });
  const utils = render(
    <div data-testid="list-box" style={{ overflowY: 'auto' }}>
      <SessionListItem session={session} onClick={vi.fn()} onDelete={onDelete} onRename={vi.fn()} onExport={vi.fn()} onPin={vi.fn()} />
    </div>,
  );
  fireEvent.click(screen.getByRole('button', { name: '세션 메뉴' }));
  return { menu: screen.getByRole('menu'), geo, ...utils };
}

describe('SessionListItem ⋮ menu (RU-09.2.1 v2 verify18·21)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    onDelete.mockClear();
  });

  it('#29: on a short screen the menu leaves the list box and shows every item without an inner scroll', () => {
    // 844×390 landscape phone, list scrolled: the list box is visible from the sticky
    // toolbar's bottom (150) to the window's bottom (390); the button sits at 268..292.
    // Inside the list box neither side held a 150px menu (below 86, above 106), so it
    // was capped at 106px and "Delete" sat behind an inner scroll. Against the window
    // there is 256px above.
    const { menu, getByTestId } = renderInListBox({ buttonTop: 268, box: [150, 390], windowHeight: 390, menuHeight: 150 });
    expect(getByTestId('list-box')).not.toContainElement(menu);
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveClass('fixed');
    expect(menu).toHaveAttribute('data-placement', 'up');
    expect(menu.style.top).toBe(`${268 - 4 - 150}px`);
    expect(menu.style.maxHeight).toBe('');
    expect(menu.style.visibility).toBe('');
    // Right-aligned to the button.
    expect(menu.style.left).toBe(`${830 - 144}px`);
  });

  it('#26: a card near the bottom of the list box opens its menu upward', () => {
    const { menu } = renderInListBox({ buttonTop: 510, windowHeight: 600 });
    // Below: 600 - 534 - 12 = 54 < 190. Above: 510 - 4 - 190 = 316 ≥ 8.
    expect(menu).toHaveAttribute('data-placement', 'up');
    expect(menu.style.top).toBe(`${510 - 4 - 190}px`);
    expect(menu.style.maxHeight).toBe('');
  });

  it('#26: a card with room below opens its menu downward', () => {
    const { menu } = renderInListBox({ buttonTop: 150 });
    expect(menu).toHaveAttribute('data-placement', 'down');
    expect(menu.style.top).toBe(`${174 + 4}px`);
    expect(menu.style.maxHeight).toBe('');
  });

  it('#29: when neither side of the button fits, the whole menu is pushed into the window over the button', () => {
    // Window 300 tall, button 120..144: below 300 - 144 - 4 - 8 = 144 < 190,
    // above 120 - 4 - 190 < 8 → bottom edge 8px above the window's bottom.
    const { menu } = renderInListBox({ buttonTop: 120, box: [0, 300], windowHeight: 300 });
    expect(menu).toHaveAttribute('data-placement', 'shifted');
    expect(menu.style.top).toBe(`${300 - 8 - 190}px`);
    expect(menu.style.maxHeight).toBe('');
  });

  it('#29: only a menu taller than the window itself is capped and scrolls inside', () => {
    const { menu } = renderInListBox({ buttonTop: 60, box: [0, 150], windowHeight: 150 });
    expect(menu).toHaveAttribute('data-placement', 'shifted');
    expect(menu.style.top).toBe('8px');
    expect(menu.style.maxHeight).toBe(`${150 - 16}px`);
    expect(menu).toHaveClass('overflow-y-auto');
  });

  it('#29: pressing a menu item on the body layer runs it instead of closing the menu first', () => {
    renderInListBox({ buttonTop: 150 });
    const item = screen.getByRole('menuitem', { name: /세션 삭제|Delete/ });
    fireEvent.mouseDown(item);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.click(item);
    expect(onDelete).toHaveBeenCalledWith('session-1');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('#29: the user scrolling the list (wheel or touch drag) or resizing the window closes the menu', () => {
    const { getByTestId } = renderInListBox({ buttonTop: 150 });
    fireEvent.wheel(screen.getByRole('menu'));
    fireEvent.scroll(screen.getByRole('menu'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.wheel(getByTestId('list-box'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '세션 메뉴' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.touchMove(getByTestId('list-box'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '세션 메뉴' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent(window, new Event('resize'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('a mousedown outside both the button and the menu closes it', () => {
    renderInListBox({ buttonTop: 150 });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('#27: Escape closes the open card menu', () => {
    renderInListBox({ buttonTop: 150 });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '세션 메뉴' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('verify22 신규-A: a menu opened from the keyboard takes focus, and Escape hands it back to ⋮', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900);
    render(
      <>
        <SessionListItem session={session} onClick={vi.fn()} onDelete={onDelete} onRename={vi.fn()} onExport={vi.fn()} onPin={vi.fn()} />
        <SessionListItem session={{ ...session, sessionId: 'session-2' }} onClick={vi.fn()} onDelete={onDelete} onPin={vi.fn()} />
      </>,
    );
    const button = screen.getAllByRole('button', { name: '세션 메뉴' })[0];
    button.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // Before: focus stayed on ⋮ and the next Tab went to the next card, since
    // the menu now sits at the very end of the body.
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '고정' }));

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(button);
  });

  it('verify22 신규-A: arrows move between items, and Tab leaves the menu from ⋮', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900);
    render(<SessionListItem session={session} onClick={vi.fn()} onDelete={onDelete} onRename={vi.fn()} onExport={vi.fn()} onPin={vi.fn()} />);
    const button = screen.getByRole('button', { name: '세션 메뉴' });
    button.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '이름 변경' }));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '세션 삭제' }));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '고정' }));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '세션 삭제' }));
    await user.keyboard('{Enter}');
    expect(onDelete).toHaveBeenCalledWith('session-1');
    expect(document.activeElement).toBe(button);

    await user.keyboard('{Enter}');
    fireEvent.keyDown(screen.getByRole('menuitem', { name: '고정' }), { key: 'Tab' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(button);
  });

  it('#38: when its card moves without a scroll (the list re-sorted) the menu follows its ⋮ instead of closing', async () => {
    const { menu, geo } = renderInListBox({ buttonTop: 300 });
    expect(menu.style.top).toBe(`${300 + 24 + 4}px`);
    // Unmoved, the menu stays open across frames.
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    // Another session starts streaming and jumps to the top: this card slides
    // down one row with no scroll event. verify22: the menu must not stay at its
    // old spot beside another card. Before (#38): it closed under the user's hand.
    geo.buttonTop = 410;
    await waitFor(() => expect(screen.getByRole('menu').style.top).toBe(`${410 + 24 + 4}px`));
    expect(screen.getByRole('button', { name: '세션 메뉴' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('#38: once its ⋮ leaves the visible part of the list box the menu closes', async () => {
    const { geo } = renderInListBox({ buttonTop: 300, box: [100, 700] });
    // Centre 702 is past the list box's bottom (700), though still inside the window.
    geo.buttonTop = 690;
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '세션 메뉴' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('#38: a menu whose own height changes is placed again', async () => {
    // Opened upward: 510 - 4 - 190.
    const { menu, geo } = renderInListBox({ buttonTop: 510, windowHeight: 600 });
    expect(menu.style.top).toBe(`${510 - 4 - 190}px`);
    // The turn ended while it was open and "disconnect other devices" appeared.
    geo.menuHeight = 230;
    await waitFor(() => expect(screen.getByRole('menu').style.top).toBe(`${510 - 4 - 230}px`));
  });

  it('#38: a scroll with no user input (scroll anchoring) moves the menu with its ⋮ instead of closing it', () => {
    const { geo, getByTestId } = renderInListBox({ buttonTop: 300 });
    geo.buttonTop = 250;
    fireEvent.scroll(getByTestId('list-box'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.getByRole('menu').style.top).toBe(`${250 + 24 + 4}px`);
    // Anchored out of the list box's visible part: closes.
    geo.buttonTop = 60;
    fireEvent.scroll(getByTestId('list-box'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
