/**
 * HistoryListContext — the link between MessageArea (owner of the scroll
 * container, the auto-scroll hook and the imperative scroll API) and the
 * virtualized history list rendered inside it. [Source: Story 57.4 - Task 4.2, 5.4]
 *
 * The list scrolls MessageArea's container (it never owns a scroller), and it
 * registers its index jump so MessageArea's "scroll to element" can reach a
 * target that is loaded but not mounted: identifier → item index → jump there →
 * align the now-mounted element.
 */

import { createContext, useContext } from 'react';

export interface HistoryListJump {
  /** Item index holding the target (`tool-<toolId>` element id or a message id); -1 = not in the loaded list. */
  indexOf: (target: string) => number;
  /** Bring the item into the mounted range (instant). */
  scrollToIndex: (index: number, align: 'start' | 'center' | 'end' | 'auto') => void;
  /**
   * Where the item holding the target sits in the scroll content (px from its top, the
   * gap below it left out) — from the list's layout, so it is known for an item that is
   * not mounted. null = not in the loaded list.
   */
  spanOf: (target: string) => { start: number; end: number } | null;
  /** The nearest message before `messageId` (else after it) that stays when intermediate steps are hidden. */
  nearestKept: (messageId: string) => { id: string; before: boolean } | null;
  /**
   * While held, a row whose measured height changes does not move the scroll position to
   * keep the rows below it still. That instant write stops a smooth scroll the app started
   * (the browser drops a smooth scroll on any other scroll write), so a smooth jump holds
   * it and re-aims at its target instead (RU-03.2.3 v2 verify22 #24).
   */
  holdSizeCorrections: (held: boolean) => void;
}

export interface HistoryListContextValue {
  /**
   * The scroll container, as a value: the list's own layout effects run before an
   * ancestor's ref is attached, so a ref would still be empty on the first commit.
   */
  scrollElement: HTMLDivElement | null;
  registerJump: (jump: HistoryListJump | null) => void;
  /** The list placed or re-measured its items (a commit, a scroll range change, a row's measured height). */
  onLayoutChange: () => void;
  /**
   * Send the scroll event that makes the list's own copy of the position read the real
   * one. Through the owner, not straight to the element: the owner's pinned-state
   * judgment must know the event for the app's — nobody scrolled (RU-03.2.1 v2 verify19 #24).
   */
  rereadPosition: () => void;
}

export const HistoryListContext = createContext<HistoryListContextValue | null>(null);

export function useHistoryListContext(): HistoryListContextValue | null {
  return useContext(HistoryListContext);
}
