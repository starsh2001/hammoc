/**
 * useHamiNews — the Hami unread list's state (Story 63.3): the server's news
 * list, and what this screen did with it.
 *
 * The list is re-read on mount, on every reconnect and on every
 * `representative:summary` (the news list's change signal, Story 63.2); every
 * request takes a turn number and only the latest one lands. The summary
 * broadcast goes to the `dashboard` room, joined while the list is on screen.
 *
 * Reading is explicit only (Epic 63 hard constraint 3): opening an item's details, or
 * tapping it to go to its conversation or run (markRead), sends its read request with
 * the time the screen saw (`id + at`), once per item and time; "mark all read" sends
 * the list's `asOf`. Nothing else reads anything.
 * An item read here stays in place, dimmed, until the screen leaves (SM 결정 4)
 * — unless the server lists the same id again with a newer time, which wins.
 * A refused read keeps nothing and re-reads the list; open state and previews
 * are keyed by `id + at`, so a newer time comes back folded (SM 결정 5).
 * Screen-local state only, no global store (60.4 SM 결정 6).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RepresentativeNewsItem, RepresentativeNewsList, RepresentativeNewsPreview, RunnerInstanceState } from '@hammoc/shared';
import { runnerStateTone } from '../components/scriptRunner/runnerUi';
import { getSocket } from '../services/socket';
import { representativeApi } from '../services/api/representative';
import { useDashboardStore } from '../stores/dashboardStore';

/** The errors-and-stops group — the same test as the server's `sortNews`. */
export function isUrgentNews(item: RepresentativeNewsItem): boolean {
  return item.kind === 'runStopped' || item.outcome === 'error' || item.outcome === 'timeout';
}

/** A stopped run someone meant to stop (a pause, an interjection, a stop from its
 * conversation) — not an error stop. The runner surfaces' own tone rule; an older
 * server's item without its reason is told by its state alone (RU-03.2.2 v2 #21). */
export function isHeldRunNews(item: RepresentativeNewsItem): boolean {
  return item.kind === 'runStopped' && runnerStateTone(item.state as RunnerInstanceState, item.stateReason) === 'paused';
}

/** The server's order rule (urgent first, newest first in each group); stable, so ties keep the input order. */
export function sortNewsItems(items: RepresentativeNewsItem[]): RepresentativeNewsItem[] {
  return [...items].sort((a, b) => Number(isUrgentNews(b)) - Number(isUrgentNews(a)) || b.at - a.at);
}

export const newsKey = (item: Pick<RepresentativeNewsItem, 'id' | 'at'>) => `${item.id}@${item.at}`;

/** Where a news item's tap goes: its conversation, or its run. */
export function newsTargetPath(item: Pick<RepresentativeNewsItem, 'projectSlug' | 'sessionId' | 'instanceId'>): string | undefined {
  if (item.sessionId) return `/project/${item.projectSlug}/session/${encodeURIComponent(item.sessionId)}`;
  if (item.instanceId) return `/project/${item.projectSlug}/runner/${encodeURIComponent(item.instanceId)}`;
  return undefined;
}

export type NewsPreviewState =
  | { status: 'loading' }
  | { status: 'loaded'; preview: RepresentativeNewsPreview }
  | { status: 'error' };

export interface HamiNewsRow {
  item: RepresentativeNewsItem;
  key: string;
  /** Read on this screen. */
  read: boolean;
  expanded: boolean;
  preview?: NewsPreviewState;
  /** The read request failed — the item is still unread. */
  readFailed: boolean;
}

export interface UseHamiNewsReturn {
  /** Undefined until the first list arrives. */
  rows: HamiNewsRow[] | undefined;
  omitted: number;
  loadFailed: boolean;
  toggle: (row: HamiNewsRow) => void;
  /** Read the item without opening it here — a notification tapped to go to its conversation or run. */
  markRead: (row: HamiNewsRow) => void;
  markAllRead: () => void;
  markingAll: boolean;
  markAllFailed: boolean;
}

type ReadState = 'sending' | 'done' | 'failed';

export function useHamiNews(): UseHamiNewsReturn {
  const [list, setList] = useState<RepresentativeNewsList>();
  const [loadFailed, setLoadFailed] = useState(false);
  /** Items read on this screen (id → the item as seen). */
  const [kept, setKept] = useState<Map<string, RepresentativeNewsItem>>(() => new Map());
  const [reads, setReads] = useState<Record<string, ReadState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [previews, setPreviews] = useState<Record<string, NewsPreviewState>>({});
  const [markingAll, setMarkingAll] = useState(false);
  const [markAllFailed, setMarkAllFailed] = useState(false);
  const readsRef = useRef(reads);
  readsRef.current = reads;
  const listRef = useRef(list);
  listRef.current = list;
  const refetchRef = useRef<() => void>(() => {});

  /**
   * Keep read items in place — unless a newer time of the same id is known here, kept or
   * listed: a read answered late must not bring an older item back (RU-03.2.2 v2 #8).
   */
  const keepRead = useCallback((items: RepresentativeNewsItem[]) => {
    setKept((prev) => {
      const listed = new Map((listRef.current?.items ?? []).map((i) => [i.id, i.at]));
      let next = prev;
      for (const item of items) {
        const newest = Math.max(prev.get(item.id)?.at ?? -Infinity, listed.get(item.id) ?? -Infinity);
        if (newest > item.at) continue;
        if (next === prev) next = new Map(prev);
        next.set(item.id, item);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const socket = getSocket();
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    let disposed = false;
    let turn = 0;

    const fetchList = () => {
      const mine = ++turn;
      representativeApi
        .news()
        .then((value) => {
          if (disposed || mine !== turn) return;
          setList(value);
          setLoadFailed(false);
          // The same id at a newer time: the server's item wins over the one kept here.
          setKept((prev) => {
            const newer = value.items.filter((i) => (prev.get(i.id)?.at ?? Infinity) < i.at);
            if (newer.length === 0) return prev;
            const next = new Map(prev);
            for (const i of newer) next.delete(i.id);
            return next;
          });
        })
        .catch(() => {
          if (!disposed && mine === turn) setLoadFailed(true);
        });
    };
    refetchRef.current = fetchList;

    subscribe();
    socket.on('representative:summary', fetchList);
    socket.on('connect', fetchList);
    fetchList();

    return () => {
      disposed = true;
      refetchRef.current = () => {};
      socket.off('representative:summary', fetchList);
      socket.off('connect', fetchList);
      unsubscribe();
    };
  }, []);

  const sendRead = useCallback((item: RepresentativeNewsItem) => {
    const key = newsKey(item);
    setReads((prev) => ({ ...prev, [key]: 'sending' }));
    representativeApi
      .newsRead({ items: [{ id: item.id, at: item.at }] })
      .then(({ read }) => {
        if (read.includes(item.id)) {
          setReads((prev) => ({ ...prev, [key]: 'done' }));
          keepRead([item]);
        } else {
          // Refused — newer than seen, or already read elsewhere: keep nothing, re-read.
          setReads((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          refetchRef.current();
        }
      })
      .catch(() => setReads((prev) => ({ ...prev, [key]: 'failed' })));
  }, [keepRead]);

  /** Resolves true once the preview is on screen. */
  const loadPreview = useCallback((item: RepresentativeNewsItem): Promise<boolean> => {
    const key = newsKey(item);
    setPreviews((prev) => ({ ...prev, [key]: { status: 'loading' } }));
    return representativeApi
      .newsPreview(item.id)
      .then((preview) => {
        setPreviews((prev) => ({ ...prev, [key]: { status: 'loaded', preview } }));
        return true;
      })
      .catch(() => {
        setPreviews((prev) => ({ ...prev, [key]: { status: 'error' } }));
        return false;
      });
  }, []);

  const toggle = useCallback((row: HamiNewsRow) => {
    if (row.expanded) {
      setExpanded((prev) => {
        const next = new Set(prev);
        next.delete(row.key);
        return next;
      });
      return;
    }
    setExpanded((prev) => new Set(prev).add(row.key));
    // Opening is the read — once per item and time; a failed one is sent again.
    // The read waits for the preview: the server previews only items still
    // unread, so a read landing first would take the preview away. A preview
    // that fails leaves the item unread (nothing was seen) for the next open.
    const read = () => {
      const state = readsRef.current[row.key];
      if (state !== 'sending' && state !== 'done') sendRead(row.item);
    };
    if (!row.preview || row.preview.status === 'error') {
      void loadPreview(row.item).then((shown) => { if (shown) read(); });
    } else if (row.preview.status === 'loaded') {
      read();
    }
  }, [loadPreview, sendRead]);

  const markRead = useCallback((row: HamiNewsRow) => {
    const state = readsRef.current[row.key];
    if (state !== 'sending' && state !== 'done') sendRead(row.item);
  }, [sendRead]);

  const markAllRead = useCallback(() => {
    if (!list || list.items.length === 0) return;
    const shown = list.items;
    setMarkingAll(true);
    setMarkAllFailed(false);
    representativeApi
      .newsRead({ all: true, upTo: list.asOf })
      .then(({ read, refused }) => {
        const ids = new Set(read);
        const done = shown.filter((i) => ids.has(i.id));
        keepRead(done);
        setReads((prev) => {
          const next = { ...prev };
          for (const i of done) next[newsKey(i)] = 'done';
          return next;
        });
        if (refused.length > 0) refetchRef.current();
      })
      .catch(() => setMarkAllFailed(true))
      .finally(() => setMarkingAll(false));
  }, [list, keepRead]);

  const rows = useMemo(() => {
    if (!list) return undefined;
    const listed = new Set(list.items.map((i) => i.id));
    const items = sortNewsItems([...list.items, ...[...kept.values()].filter((i) => !listed.has(i.id))]);
    return items.map((item): HamiNewsRow => {
      const key = newsKey(item);
      return {
        item,
        key,
        read: reads[key] === 'done',
        expanded: expanded.has(key),
        preview: previews[key],
        readFailed: reads[key] === 'failed',
      };
    });
  }, [list, kept, reads, expanded, previews]);

  return { rows, omitted: list?.omitted ?? 0, loadFailed, toggle, markRead, markAllRead, markingAll, markAllFailed };
}
