/**
 * Story 66.1 — the Hami feed: the representative summary and the news list read once for
 * the whole app. Pieces coming on screen together share one read; a reconnect reads once
 * however many pieces hold the feed; a late answer never overwrites a newer read or a
 * broadcast; the last release stops the feed and forgets its value.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RepresentativeNewsList, RepresentativeSummary } from '@hammoc/shared';

const { listeners, api } = vi.hoisted(() => ({
  listeners: new Map<string, Set<(data?: unknown) => void>>(),
  api: { summary: vi.fn(), news: vi.fn() },
}));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, fn: (data?: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    off: (event: string, fn: (data?: unknown) => void) => { listeners.get(event)?.delete(fn); },
  }),
}));
vi.mock('../../services/api/representative', () => ({ representativeApi: api }));

const s = (decisions: number): RepresentativeSummary => ({ decisions, inProgress: 0, unread: 0 });
const list = (asOf: number): RepresentativeNewsList => ({ items: [], omitted: 0, asOf });
const fire = (event: string, data?: unknown) => { for (const fn of [...(listeners.get(event) ?? [])]) fn(data); };
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function feed() {
  return import('../hamiFeedStore');
}

describe('Story 66.1 — the Hami feed', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    listeners.clear();
    api.summary.mockResolvedValue(s(0));
    api.news.mockResolvedValue(list(1));
  });

  describe('the summary', () => {
    it('pieces coming on screen together share one read; a reconnect reads once for all of them', async () => {
      const { holdHamiSummary, useHamiFeedStore } = await feed();
      const releases = [holdHamiSummary(), holdHamiSummary(), holdHamiSummary()];
      expect(api.summary).toHaveBeenCalledTimes(1);
      await settle();
      expect(useHamiFeedStore.getState().summary).toEqual(s(0));
      expect(listeners.get('connect')?.size).toBe(1);

      api.summary.mockResolvedValue(s(2));
      fire('connect');
      await settle();

      expect(api.summary).toHaveBeenCalledTimes(2);
      expect(useHamiFeedStore.getState().summary).toEqual(s(2));
      releases.forEach((release) => release());
    });

    it('a piece coming on screen after the read landed reads again — fresh for what it shows', async () => {
      const { holdHamiSummary } = await feed();
      const first = holdHamiSummary();
      await settle();
      const second = holdHamiSummary();
      expect(api.summary).toHaveBeenCalledTimes(2);
      first();
      second();
    });

    it('a late read never overwrites a broadcast; listeners hear only what landed, with its source', async () => {
      const { holdHamiSummary, listenHamiSummary, useHamiFeedStore } = await feed();
      const slow = deferred<RepresentativeSummary>();
      api.summary.mockReturnValue(slow.promise);
      const heard = vi.fn();
      const stop = listenHamiSummary(heard);
      const release = holdHamiSummary();

      fire('representative:summary', s(3));
      slow.resolve(s(1));
      await settle();

      expect(useHamiFeedStore.getState().summary).toEqual(s(3));
      expect(heard.mock.calls).toEqual([[s(3), 'broadcast']]);
      stop();
      release();
    });

    it('a later read wins over an earlier one still out, whichever answers first', async () => {
      const { holdHamiSummary, useHamiFeedStore } = await feed();
      const early = deferred<RepresentativeSummary>();
      const late = deferred<RepresentativeSummary>();
      api.summary.mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
      const release = holdHamiSummary();
      fire('connect');

      late.resolve(s(2));
      await settle();
      early.resolve(s(1));
      await settle();

      expect(useHamiFeedStore.getState().summary).toEqual(s(2));
      release();
    });

    it('the last release stops the feed: a read still out lands nowhere and the value is forgotten', async () => {
      const { holdHamiSummary, useHamiFeedStore } = await feed();
      const release = holdHamiSummary();
      await settle();
      const slow = deferred<RepresentativeSummary>();
      api.summary.mockReturnValue(slow.promise);
      fire('connect');

      release();
      slow.resolve(s(9));
      await settle();

      expect(useHamiFeedStore.getState().summary).toBeUndefined();
      expect(listeners.get('connect')?.size ?? 0).toBe(0);
      expect(listeners.get('representative:summary')?.size ?? 0).toBe(0);
    });
  });

  describe('the news list', () => {
    it('one read per group of holders, per reconnect, per broadcast and per refresh', async () => {
      const { holdHamiNews, refreshHamiNews, useHamiFeedStore } = await feed();
      const releases = [holdHamiNews(), holdHamiNews()];
      expect(api.news).toHaveBeenCalledTimes(1);
      await settle();
      expect(useHamiFeedStore.getState().news).toEqual(list(1));

      fire('connect');
      fire('representative:summary', s(1));
      refreshHamiNews();

      expect(api.news).toHaveBeenCalledTimes(4);
      releases.forEach((release) => release());
    });

    it('a failed read keeps the last list and tells the listeners; only the newest read lands', async () => {
      const { holdHamiNews, listenHamiNews, useHamiFeedStore } = await feed();
      const heard = vi.fn();
      const stop = listenHamiNews(heard);
      const release = holdHamiNews();
      await settle();
      expect(heard.mock.calls).toEqual([[{ list: list(1) }]]);

      const overtaken = deferred<RepresentativeNewsList>();
      api.news.mockReturnValueOnce(overtaken.promise).mockRejectedValueOnce(new Error('down'));
      fire('representative:summary', s(1));
      fire('connect');
      await settle();
      overtaken.resolve(list(2));
      await settle();

      expect(useHamiFeedStore.getState()).toMatchObject({ news: list(1), newsFailed: true });
      expect(heard.mock.calls).toEqual([[{ list: list(1) }], [{ failed: true }]]);
      stop();
      release();
      expect(useHamiFeedStore.getState()).toMatchObject({ news: undefined, newsFailed: false });
    });
  });
});
