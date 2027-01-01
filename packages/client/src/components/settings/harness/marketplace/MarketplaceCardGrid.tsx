/**
 * ISSUE-180: The marketplace catalog grid, virtualized by row.
 *
 * A registered marketplace can list hundreds of plugins, and drawing every card
 * made the settings page tens of thousands of pixels of live DOM. Only the rows
 * near the viewport are mounted now — the same library and approach as the chat
 * history list (HistoryMessageList).
 *
 * The look is the former `grid grid-cols-1 lg:grid-cols-2 gap-3` exactly: the
 * entries are chunked into rows of as many cards as the grid has columns at the
 * current breakpoint (1, or 2 from Tailwind's `lg`), every row is that same grid
 * holding its cards (so the two cards of a row still share one height), and the
 * grid's row gap is each row's bottom padding (not on the last row).
 *
 * It scrolls whatever ancestor actually scrolls — the project tab layout's
 * `<main>` on PC and on mobile alike; the settings page itself never scrolls.
 */

import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  useVirtualizer,
  observeElementRect,
  defaultRangeExtractor,
  type Range,
  type Virtualizer,
} from '@tanstack/react-virtual';
import type { HarnessMarketplaceCatalogEntry } from '@hammoc/shared';
import { MarketplaceCard } from './MarketplaceCard';

/** Tailwind v4 `lg` (64rem) — where the grid goes from one column to two. */
const TWO_COLUMN_QUERY = '(min-width: 64rem)';
/** Height guess for a row that has not been measured yet (a card plus the row gap). */
const ESTIMATED_ROW_PX = 140;
/** Rows kept mounted beyond each edge of the viewport (keyboard focus walks into them). */
const OVERSCAN_ROWS = 4;

function subscribeColumns(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const query = window.matchMedia(TWO_COLUMN_QUERY);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}

function readColumns(): number {
  if (typeof window === 'undefined' || !window.matchMedia) return 1;
  return window.matchMedia(TWO_COLUMN_QUERY).matches ? 2 : 1;
}

/** The nearest ancestor that scrolls vertically; the document's scroller when none does. */
function findScrollParent(el: HTMLElement): HTMLElement {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = window.getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/**
 * The scroll container's rect, with a fallback when it reports no height: an
 * environment without layout (jsdom) or a hidden container would otherwise mount
 * only the overscan; one window's height is the honest guess there.
 */
function observeContainerRect<TItem extends Element>(
  instance: Virtualizer<HTMLElement, TItem>,
  cb: (rect: { width: number; height: number }) => void,
) {
  return observeElementRect(instance, (rect) => {
    cb(rect.height > 0 ? rect : { width: rect.width, height: window.innerHeight });
  });
}

interface Props {
  entries: HarnessMarketplaceCatalogEntry[];
  onInstall: (entry: HarnessMarketplaceCatalogEntry) => void;
  onUninstall: (entry: HarnessMarketplaceCatalogEntry) => void;
}

export const MarketplaceCardGrid = memo(function MarketplaceCardGrid({ entries, onInstall, onUninstall }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const columns = useSyncExternalStore(subscribeColumns, readColumns, () => 1);

  const rows = useMemo(() => {
    const out: HarnessMarketplaceCatalogEntry[][] = [];
    for (let i = 0; i < entries.length; i += columns) out.push(entries.slice(i, i + columns));
    return out;
  }, [entries, columns]);

  // The element that scrolls, found once the list is in the document.
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (rootRef.current) setScrollElement(findScrollParent(rootRef.current));
  }, []);

  // Where the grid starts inside the scroll content (page header, nav on mobile, the
  // panel's banners and filters sit above it) — the virtualizer measures offsets from
  // there. Re-read after every commit, and whenever the content above can have moved
  // without this list re-rendering (a banner appearing, the filters wrapping on resize).
  const [scrollMargin, setScrollMargin] = useState(0);
  const readScrollMargin = useCallback(() => {
    const root = rootRef.current;
    if (!root || !scrollElement) return;
    const margin = Math.round(
      root.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top + scrollElement.scrollTop,
    );
    setScrollMargin((prev) => (prev === margin ? prev : margin));
  }, [scrollElement]);
  useLayoutEffect(readScrollMargin);
  useLayoutEffect(() => {
    const panel = rootRef.current?.parentElement;
    if (!scrollElement || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => readScrollMargin());
    observer.observe(scrollElement);
    if (panel) observer.observe(panel);
    return () => observer.disconnect();
  }, [scrollElement, readScrollMargin]);

  // The row holding keyboard focus stays mounted when it scrolls out of view, so focus
  // is never dropped to the page — tabbing on from it, or the install guide's Escape,
  // continues from the same card as before the list was virtualized.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const focusedRow = focusedKey === null ? -1 : rows.findIndex((row) => row.some((e) => e.key === focusedKey));
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    if (focusedRow < 0 || indexes.includes(focusedRow)) return indexes;
    return [...indexes, focusedRow].sort((a, b) => a - b);
  }, [focusedRow]);

  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: rows.length,
    // Off until the scroller is known: a disabled virtualizer caches no offset, so the
    // first read is the container's real position (initialOffset below), not a 0 that
    // the attach would then scroll the page to.
    enabled: scrollElement !== null,
    getScrollElement: () => scrollElement,
    estimateSize: () => ESTIMATED_ROW_PX,
    getItemKey: (index) => rows[index].map((e) => e.key).join('\n'),
    overscan: OVERSCAN_ROWS,
    rangeExtractor,
    scrollMargin,
    // Where the container already is — never a reset (the default 0 would scroll the
    // settings page to its top the moment the list attaches).
    initialOffset: () => scrollElement?.scrollTop ?? 0,
    observeElementRect: observeContainerRect,
    // Positions and the total height are written straight to the DOM; a scroll
    // re-renders this list only when the mounted range changes.
    directDomUpdates: true,
  });

  const items = virtualizer.getVirtualItems();

  return (
    <div
      ref={rootRef}
      data-testid="marketplace-grid"
      onFocus={(e) => {
        // The focused card's own entry (a resize can re-chunk the rows around it).
        const rowEl = (e.target as HTMLElement).closest<HTMLElement>('[data-index]');
        const card = (e.target as HTMLElement).closest('[data-testid="marketplace-card"]');
        const column = rowEl && card ? Array.prototype.indexOf.call(rowEl.children, card) : -1;
        setFocusedKey(rowEl ? rows[Number(rowEl.dataset.index)]?.[Math.max(column, 0)]?.key ?? null : null);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusedKey(null);
      }}
    >
      <div ref={virtualizer.containerRef} style={{ position: 'relative' }}>
        {items.map((item) => {
          const row = rows[item.index];
          return (
            <div
              key={item.key}
              data-index={item.index}
              data-testid="marketplace-grid-row"
              ref={virtualizer.measureElement}
              // Positioned by the virtualizer (transform); the grid's row gap is the
              // padding below every row but the last.
              className={`grid grid-cols-1 lg:grid-cols-2 gap-3${item.index < rows.length - 1 ? ' pb-3' : ''}`}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%' }}
            >
              {row.map((entry) => (
                <MarketplaceCard key={entry.key} entry={entry} onInstall={onInstall} onUninstall={onUninstall} />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
});
