// @vitest-environment jsdom
/**
 * ISSUE-180: the marketplace card grid is virtualized by row — only the rows near
 * the viewport of the scrolling ancestor are in the DOM, the column count follows
 * the `lg` breakpoint, and search, scrolling, keyboard focus and the install guide
 * behave as with the full grid.
 *
 * jsdom has no layout, so (as in HistoryMessageList.test.tsx) the layout is stood
 * in for: the scroller (an `overflow-y: auto` ancestor, like the project tab
 * layout's `<main>`) is 768px tall, every row is 140px tall, and scrollTop is
 * clamped to the content and fires the scroll event the virtualizer listens to.
 */

import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HarnessMarketplaceCatalogEntry } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: unknown) => (typeof opts === 'string' ? opts : key) }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('../../../services/api/marketplaceApi', () => ({
  fetchMarketplaceCatalog: vi.fn(),
}));

import { MarketplacePanel } from '../MarketplacePanel';
import { fetchMarketplaceCatalog } from '../../../services/api/marketplaceApi';
import { useMarketplaceStore } from '../../../stores/marketplaceStore';

const mockedFetch = vi.mocked(fetchMarketplaceCatalog);

const AREA_PX = 768;
/** The grid's own row estimate — measuring a mounted row then moves nothing. */
const ROW_PX = 140;
const ENTRY_COUNT = 300;

const entry = (n: number): HarnessMarketplaceCatalogEntry => ({
  key: `plugin-${n}@market`,
  name: `plugin-${n}`,
  marketplace: 'market',
  pluginType: 'standard',
  installed: false,
});

function installLayout() {
  const isScroller = (el: Element) => el.getAttribute('data-testid') === 'scroller';
  const contentPx = (el: Element) => {
    const sizer = el.querySelector<HTMLElement>('[data-testid="marketplace-grid"] > div');
    // `data-extra-px`: content of another section, or above the panel.
    return (sizer ? parseFloat(sizer.style.height) || 0 : 0) + Number((el as HTMLElement).dataset.extraPx ?? 0);
  };
  const maxTop = (el: Element) => Math.max(0, contentPx(el) - AREA_PX);
  const tops = new WeakMap<Element, number>();
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-index')) return ROW_PX;
      return isScroller(this) ? AREA_PX : 0;
    }),
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return isScroller(this) ? AREA_PX : 0;
    }),
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return isScroller(this) ? Math.max(AREA_PX, contentPx(this)) : 0;
    }),
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      const top = tops.get(this) ?? 0;
      return isScroller(this) ? Math.min(top, maxTop(this)) : top;
    }),
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
      if (!isScroller(this)) { tops.set(this, value); return; }
      const before = this.scrollTop;
      tops.set(this, Math.max(0, Math.min(value, maxTop(this))));
      if (this.scrollTop !== before) this.dispatchEvent(new Event('scroll'));
    }),
    // The grid moves up as the scroller scrolls, so its offset inside the content stays
    // put (jsdom puts every box at 0, which made that offset follow the scroll position).
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = this.closest('[data-testid="scroller"]');
      const top = this.getAttribute('data-testid') === 'marketplace-grid' && scroller ? -scroller.scrollTop : 0;
      return { top, left: 0, right: 0, bottom: top, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    }),
  ];
  (HTMLElement.prototype as unknown as { scrollTo: unknown }).scrollTo = function (this: HTMLElement, opts: ScrollToOptions) {
    if (opts.top !== undefined) this.scrollTop = opts.top;
  };
  return {
    scroller: () => screen.getByTestId('scroller'),
    restore() {
      spies.forEach((s) => s.mockRestore());
      delete (HTMLElement.prototype as unknown as { scrollTo?: unknown }).scrollTo;
    },
  };
}

/** `lg` and up (two columns) when `wide`; the setup file's matchMedia never matches. */
function setViewport(wide: boolean) {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    ...original(query),
    matches: wide && query === '(min-width: 64rem)',
  })) as typeof window.matchMedia;
  return () => { window.matchMedia = original; };
}

/** The page's wiring: the panel inside the element that scrolls (the tab layout's `<main>`). */
function renderInScroller() {
  return render(
    <main data-testid="scroller" style={{ overflowY: 'auto' }}>
      <MarketplacePanel projectSlug="p" />
    </main>,
  );
}

const cardNames = () => screen.queryAllByTestId('marketplace-card').map((c) => c.querySelector('.font-semibold')?.textContent);

function scrollTo(scroller: HTMLElement, top: number) {
  act(() => { scroller.scrollTop = top; });
}

describe('MarketplacePanel — virtualized card grid (ISSUE-180)', () => {
  let layout: ReturnType<typeof installLayout>;
  let restoreViewport: () => void = () => {};

  beforeEach(() => {
    useMarketplaceStore.getState().reset();
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      marketplaces: ['market'],
      entries: Array.from({ length: ENTRY_COUNT }, (_, i) => entry(i)),
      errors: [],
    });
    layout = installLayout();
  });

  afterEach(() => {
    layout.restore();
    restoreViewport();
    restoreViewport = () => {};
  });

  it('mounts only a window of the catalog, one card per row below lg', async () => {
    renderInScroller();
    await waitFor(() => expect(screen.getAllByTestId('marketplace-card').length).toBeGreaterThan(0));
    const rows = screen.getAllByTestId('marketplace-grid-row');
    // 768px of 140px rows plus the overscan — nowhere near 300.
    expect(rows.length).toBeLessThanOrEqual(Math.ceil(AREA_PX / ROW_PX) + 4 + 1);
    expect(rows.every((r) => within(r).getAllByTestId('marketplace-card').length === 1)).toBe(true);
    expect(cardNames()[0]).toBe('plugin-0');
    // The list keeps the height of the whole catalog (unmeasured rows at their estimate),
    // so the scrollbar is the full one.
    expect(layout.scroller().scrollHeight).toBeGreaterThanOrEqual(ENTRY_COUNT * ROW_PX);
  });

  it('puts two cards in a row from lg, in the same grid classes as before', async () => {
    restoreViewport = setViewport(true);
    renderInScroller();
    await waitFor(() => expect(screen.getAllByTestId('marketplace-card').length).toBeGreaterThan(0));
    const [first] = screen.getAllByTestId('marketplace-grid-row');
    expect(first.className).toContain('grid grid-cols-1 lg:grid-cols-2 gap-3');
    expect(within(first).getAllByTestId('marketplace-card').map((c) => c.textContent)).toEqual([
      expect.stringContaining('plugin-0'),
      expect.stringContaining('plugin-1'),
    ]);
    expect(layout.scroller().scrollHeight).toBeGreaterThanOrEqual((ENTRY_COUNT / 2) * ROW_PX);
    expect(layout.scroller().scrollHeight).toBeLessThan(ENTRY_COUNT * ROW_PX);
  });

  it('mounts the rows the scroller reaches and lets the first ones go', async () => {
    renderInScroller();
    await waitFor(() => expect(cardNames()).toContain('plugin-0'));
    scrollTo(layout.scroller(), 150 * ROW_PX);
    await waitFor(() => expect(cardNames()).toContain('plugin-150'));
    expect(cardNames()).not.toContain('plugin-0');
    expect(screen.getAllByTestId('marketplace-grid-row').length).toBeLessThan(20);
  });

  it('a search narrows the mounted cards, and a narrowed list is clamped back into view', async () => {
    renderInScroller();
    await waitFor(() => expect(cardNames()).toContain('plugin-0'));
    scrollTo(layout.scroller(), 200 * ROW_PX);
    await waitFor(() => expect(cardNames()).toContain('plugin-200'));

    fireEvent.change(screen.getByTestId('marketplace-filters').querySelector('input[type="search"]')!, {
      target: { value: 'plugin-29' },
    });
    // plugin-29, plugin-290 … plugin-299: eleven rows. The shorter content clamps the
    // position, and a browser reports that with a scroll event.
    act(() => { layout.scroller().dispatchEvent(new Event('scroll')); });
    await waitFor(() => expect(cardNames()).toContain('plugin-299'));
    expect(cardNames().every((name) => name?.startsWith('plugin-29'))).toBe(true);
    expect(layout.scroller().scrollTop).toBe(11 * ROW_PX - AREA_PX);
    // Back at the top, the first match is there.
    scrollTo(layout.scroller(), 0);
    await waitFor(() => expect(cardNames()[0]).toBe('plugin-29'));
    expect(screen.queryByTestId('marketplace-no-matches')).toBeNull();
  });

  it('keeps the focused card mounted when it scrolls out of view', async () => {
    renderInScroller();
    await waitFor(() => expect(cardNames()).toContain('plugin-2'));
    const button = within(screen.getAllByTestId('marketplace-card')[2]).getByTestId('marketplace-card-install');
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    scrollTo(layout.scroller(), 150 * ROW_PX);
    await waitFor(() => expect(cardNames()).toContain('plugin-150'));
    expect(cardNames()).toContain('plugin-2');
    expect(cardNames()).not.toContain('plugin-1');
    expect(document.activeElement).toBe(button);

    // The guide that button opens closes on Escape, and focus is still on the same,
    // still mounted, card.
    fireEvent.click(button);
    expect(screen.getByTestId('marketplace-modal-command').textContent).toBe('/plugin install plugin-2@market');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('marketplace-modal')).toBeNull();
    expect(cardNames()).toContain('plugin-2');
    expect(document.activeElement).toBe(button);

    // Focus leaving the grid releases the row.
    act(() => button.blur());
    await waitFor(() => expect(cardNames()).not.toContain('plugin-2'));
  });

  it('opens the install guide from a card mounted by scrolling', async () => {
    renderInScroller();
    await waitFor(() => expect(cardNames()).toContain('plugin-0'));
    scrollTo(layout.scroller(), 250 * ROW_PX);
    await waitFor(() => expect(cardNames()).toContain('plugin-250'));
    const card = screen.getAllByTestId('marketplace-card').find((c) => c.textContent?.includes('plugin-250'))!;
    fireEvent.click(within(card).getByTestId('marketplace-card-install'));
    expect(screen.getByTestId('marketplace-modal-command').textContent).toBe('/plugin install plugin-250@market');
  });

  it('attaching to the scroller leaves its position where it was', async () => {
    // The page is already scrolled when the section opens (the catalog loaded before).
    await act(async () => { await useMarketplaceStore.getState().load('p'); });
    const { rerender } = render(<main data-testid="scroller" data-extra-px="50000" style={{ overflowY: 'auto' }} />);
    scrollTo(layout.scroller(), 30 * ROW_PX);
    rerender(
      <main data-testid="scroller" data-extra-px="50000" style={{ overflowY: 'auto' }}>
        <MarketplacePanel projectSlug="p" />
      </main>,
    );
    await waitFor(() => expect(cardNames()).toContain('plugin-30'));
    expect(layout.scroller().scrollTop).toBe(30 * ROW_PX);
    expect(cardNames()).not.toContain('plugin-0');
  });
});
