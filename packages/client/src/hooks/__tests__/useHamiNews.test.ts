/**
 * Story 63.3 — useHamiNews: the list re-read on mount / reconnect / summary with
 * late responses dropped, the dashboard room joined while mounted, and reading
 * only by opening (once per id + time) or "mark all read" (the list's asOf).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { RepresentativeNewsItem, RepresentativeNewsList } from '@hammoc/shared';

const { listeners, mockSocket, api } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  return {
    listeners,
    mockSocket: {
      connected: true,
      emit: vi.fn(),
      on: vi.fn((event: string, fn: (data?: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      }),
      off: vi.fn((event: string, fn: (data?: unknown) => void) => { listeners.get(event)?.delete(fn); }),
    },
    api: { news: vi.fn(), newsPreview: vi.fn(), newsRead: vi.fn() },
  };
});
vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../services/api/representative', () => ({ representativeApi: api }));

import { isUrgentNews, sortNewsItems, useHamiNews } from '../useHamiNews';

const fire = (event: string, data?: unknown) => act(() => { listeners.get(event)?.forEach((fn) => fn(data)); });
const item = (id: string, at: number, over: Partial<RepresentativeNewsItem> = {}): RepresentativeNewsItem => ({
  id, kind: 'conversation', projectSlug: 'p', at, sessionId: id, outcome: 'success', ...over,
});
const list = (items: RepresentativeNewsItem[], over: Partial<RepresentativeNewsList> = {}): RepresentativeNewsList => ({
  items, omitted: 0, asOf: 9_000, ...over,
});
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('isUrgentNews / sortNewsItems', () => {
  it('puts stops and error / timeout conversations first, newest first in each group', () => {
    const items = [
      item('ok', 5),
      item('err', 1, { outcome: 'error' }),
      item('stop', 3, { kind: 'runStopped', outcome: undefined }),
      item('abort', 9, { outcome: 'aborted' }),
      item('to', 2, { outcome: 'timeout' }),
    ];
    expect(items.filter(isUrgentNews).map((i) => i.id)).toEqual(['err', 'stop', 'to']);
    expect(sortNewsItems(items).map((i) => i.id)).toEqual(['stop', 'to', 'err', 'abort', 'ok']);
  });
});

describe('useHamiNews', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    api.newsPreview.mockResolvedValue({ id: 'x', text: 'hi', truncated: false });
  });

  it('reads the list on mount, on reconnect and on every summary; joins and leaves the dashboard room', async () => {
    api.news.mockResolvedValue(list([item('a', 1)]));
    const { result, unmount } = renderHook(() => useHamiNews());
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:subscribe');
    fire('connect');
    fire('representative:summary', { decisions: 0, inProgress: 0, unread: 1 });
    expect(api.news).toHaveBeenCalledTimes(3);
    unmount();
    expect(listeners.get('representative:summary')?.size ?? 0).toBe(0);
    expect(listeners.get('connect')?.size ?? 0).toBe(0);
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:unsubscribe');
  });

  it('a late response never overwrites a newer one', async () => {
    const slow = deferred<RepresentativeNewsList>();
    api.news.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(list([item('new', 2)]));
    const { result } = renderHook(() => useHamiNews());
    fire('representative:summary');
    await waitFor(() => expect(result.current.rows?.map((r) => r.item.id)).toEqual(['new']));
    await act(async () => { slow.resolve(list([item('old', 1)])); await slow.promise; });
    expect(result.current.rows?.map((r) => r.item.id)).toEqual(['new']);
  });

  it('opening loads the preview and sends one read per id + time; re-opening sends none', async () => {
    api.news.mockResolvedValue(list([item('a', 7)]));
    api.newsRead.mockResolvedValue({ read: ['a'], refused: [] });
    const { result } = renderHook(() => useHamiNews());
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    await act(async () => { result.current.toggle(result.current.rows![0]); });
    expect(api.newsPreview).toHaveBeenCalledWith('a');
    expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'a', at: 7 }] });
    await waitFor(() => expect(result.current.rows![0].read).toBe(true));
    await act(async () => { result.current.toggle(result.current.rows![0]); }); // fold
    await act(async () => { result.current.toggle(result.current.rows![0]); }); // open again
    expect(api.newsRead).toHaveBeenCalledTimes(1);
    expect(api.newsPreview).toHaveBeenCalledTimes(1);
  });

  it('a refused read keeps nothing and re-reads the list', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 7)])).mockResolvedValueOnce(list([]));
    api.newsRead.mockResolvedValue({ read: [], refused: ['a'] });
    const { result } = renderHook(() => useHamiNews());
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    await act(async () => { result.current.toggle(result.current.rows![0]); });
    await waitFor(() => expect(result.current.rows).toEqual([]));
    expect(api.news).toHaveBeenCalledTimes(2);
  });

  it('a failed read leaves the item unread with an error, kept nowhere', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 7)])).mockResolvedValueOnce(list([]));
    api.newsRead.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useHamiNews());
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    await act(async () => { result.current.toggle(result.current.rows![0]); });
    await waitFor(() => expect(result.current.rows![0].readFailed).toBe(true));
    expect(result.current.rows![0].read).toBe(false);
    fire('representative:summary');
    await waitFor(() => expect(result.current.rows).toEqual([]));
  });

  // RU-03.2.2 v2 #8: the late answer used to put the older item back in the newer one's place.
  it("a read answered late keeps the conversation's newer item that was read meanwhile", async () => {
    const firstRead = deferred<{ read: string[]; refused: string[] }>();
    api.news
      .mockResolvedValueOnce(list([item('a', 1)]))
      .mockResolvedValueOnce(list([item('a', 2)]))
      .mockResolvedValueOnce(list([]));
    api.newsRead.mockReturnValueOnce(firstRead.promise).mockResolvedValueOnce({ read: ['a'], refused: [] });
    const { result } = renderHook(() => useHamiNews());
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    await act(async () => { result.current.toggle(result.current.rows![0]); });
    await waitFor(() => expect(api.newsRead).toHaveBeenCalledWith({ items: [{ id: 'a', at: 1 }] }));
    fire('representative:summary');
    await waitFor(() => expect(result.current.rows![0].item.at).toBe(2));
    await act(async () => { result.current.toggle(result.current.rows![0]); });
    await waitFor(() => expect(result.current.rows![0].read).toBe(true));
    fire('representative:summary');
    await waitFor(() => expect(api.news).toHaveBeenCalledTimes(3));
    await act(async () => { firstRead.resolve({ read: ['a'], refused: [] }); await firstRead.promise; });
    expect(result.current.rows?.map((r) => [r.item.id, r.item.at, r.read])).toEqual([['a', 2, true]]);
  });

  it('"mark all read" sends the list\'s asOf, and the items read stay dimmed after the list drops them', async () => {
    api.news.mockResolvedValueOnce(list([item('a', 7), item('b', 6)], { asOf: 1234 })).mockResolvedValueOnce(list([]));
    api.newsRead.mockResolvedValue({ read: ['a', 'b'], refused: [] });
    const { result } = renderHook(() => useHamiNews());
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    await act(async () => { result.current.markAllRead(); });
    expect(api.newsRead).toHaveBeenCalledWith({ all: true, upTo: 1234 });
    fire('representative:summary');
    await waitFor(() => expect(api.news).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.rows?.map((r) => [r.item.id, r.read])).toEqual([['a', true], ['b', true]]));
  });
});
