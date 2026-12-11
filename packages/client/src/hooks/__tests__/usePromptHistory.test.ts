/**
 * usePromptHistory Tests
 *
 * Focused on the per-session draft persistence guarantees that prevent a
 * just-sent message from being resurrected as a draft after navigating away
 * and back (a debounce/GET race).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { StrictMode, createElement, type ReactNode } from 'react';

const h = vi.hoisted(() => ({
  params: { projectSlug: 'proj', sessionId: 'A' } as { projectSlug?: string; sessionId?: string },
  getPromptHistory: vi.fn(),
  savePromptHistory: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('react-router-dom', () => ({
  useParams: () => h.params,
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: {
    getPromptHistory: h.getPromptHistory,
    savePromptHistory: h.savePromptHistory,
  },
}));

vi.mock('../../utils/debugLogger', () => ({ debugLogger: { error: h.logError } }));

import { usePromptHistory, NEW_SESSION_DRAFT_ID, KEEPALIVE_BODY_LIMIT_BYTES } from '../usePromptHistory';

describe('usePromptHistory — draft persistence', () => {
  beforeEach(() => {
    h.params = { projectSlug: 'proj', sessionId: 'A' };
    h.getPromptHistory.mockReset().mockResolvedValue({ history: [] });
    h.savePromptHistory.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each([false, true])('does not erase a restored draft during StrictMode cleanup (unborn=%s)', async (unborn) => {
    h.params = { projectSlug: `strict-draft-${unborn}`, sessionId: 'session' };
    const reads: Array<(data: { history: string[]; draft: string }) => void> = [];
    h.getPromptHistory.mockImplementation(() => new Promise((resolve) => { reads.push(resolve); }));
    const setContent = vi.fn();
    const { unmount } = renderHook(() => usePromptHistory(setContent, unborn), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children),
    });

    expect(h.savePromptHistory).not.toHaveBeenCalled();
    await act(async () => { reads.forEach((resolve) => resolve({ history: [], draft: 'saved before reload' })); });
    expect(setContent).toHaveBeenLastCalledWith('saved before reload');
    unmount();
    expect(h.savePromptHistory).not.toHaveBeenCalled();
  });

  it.each([false, true])('leaving before a draft GET completes does not save or poison a later restore (unborn=%s)', async (unborn) => {
    h.params = { projectSlug: `early-unmount-${unborn}`, sessionId: 'session' };
    let resolveRead!: (data: { history: string[]; draft: string }) => void;
    h.getPromptHistory.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    const abandonedContent = vi.fn();
    const first = renderHook(() => usePromptHistory(abandonedContent, unborn));
    first.unmount();
    expect(h.savePromptHistory).not.toHaveBeenCalled();

    abandonedContent.mockClear();
    await act(async () => { resolveRead({ history: [], draft: 'old GET after leaving' }); });
    expect(abandonedContent).not.toHaveBeenCalled();
    h.getPromptHistory.mockResolvedValue({ history: [], draft: 'still on server' });
    const setContent = vi.fn();
    renderHook(() => usePromptHistory(setContent, unborn));
    await waitFor(() => expect(setContent).toHaveBeenLastCalledWith('still on server'));
    expect(h.savePromptHistory).not.toHaveBeenCalled();
  });

  it('flushes an edited draft on route change but never writes the untouched destination', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'edited-route', sessionId: 'source' };
    const setContent = vi.fn();
    const { result, rerender, unmount } = renderHook(() => usePromptHistory(setContent));
    await act(async () => { await Promise.resolve(); });
    act(() => { result.current.saveDraft('local edit'); });
    h.params = { projectSlug: 'edited-route', sessionId: 'destination' };
    rerender();
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
    expect(h.savePromptHistory).toHaveBeenCalledWith('edited-route', 'source', { history: [], draft: 'local edit' });
    unmount();
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
  });

  it('does not read, write, or clear drafts from a loading/error composer', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => usePromptHistory(vi.fn(), false, false));
    act(() => {
      result.current.saveDraft('unresolved input');
      result.current.addToHistory('unresolved prompt');
      result.current.clearDraft();
      vi.runAllTimers();
    });
    unmount();
    expect(h.getPromptHistory).not.toHaveBeenCalled();
    expect(h.savePromptHistory).not.toHaveBeenCalled();
  });

  it('loads only the new-session draft when metadata resolves after loading', async () => {
    h.params = { projectSlug: 'loading-project', sessionId: 'unborn-route' };
    h.getPromptHistory.mockResolvedValue({ history: [], draft: 'restored after loading' });
    const setContent = vi.fn();
    const { rerender } = renderHook(({ ready }) => usePromptHistory(setContent, ready, ready), {
      initialProps: { ready: false },
    });
    expect(h.getPromptHistory).not.toHaveBeenCalled();
    rerender({ ready: true });
    await waitFor(() => expect(setContent).toHaveBeenLastCalledWith('restored after loading'));
    expect(h.getPromptHistory).toHaveBeenCalledTimes(1);
    expect(h.getPromptHistory).toHaveBeenCalledWith('loading-project', '_new');
    expect(h.savePromptHistory).not.toHaveBeenCalled();
  });

  it('persists an empty draft to the server immediately on clear (not debounced)', () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj', sessionId: 'clr' };
    const setContent = vi.fn();
    const { result } = renderHook(() => usePromptHistory(setContent));

    act(() => { result.current.saveDraft('hello'); });
    h.savePromptHistory.mockClear();

    // Clear (as happens on send) — must write draft:undefined without advancing timers.
    act(() => { result.current.clearDraft(); });

    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj',
      'clr',
      expect.objectContaining({ draft: undefined }),
    );
  });

  it('does not resurrect a cleared draft from a stale server response', async () => {
    const key = 'resurrect';
    h.params = { projectSlug: 'proj', sessionId: key };
    const setContent = vi.fn();
    const { result, rerender } = renderHook(() => usePromptHistory(setContent));
    await waitFor(() => expect(h.getPromptHistory).toHaveBeenCalledWith('proj', key));

    act(() => { result.current.saveDraft('hello'); });
    act(() => { result.current.clearDraft(); });

    // Server file is now stale — it still reports the just-sent text as a draft.
    h.getPromptHistory.mockResolvedValue({ history: [], draft: 'hello' });

    // Navigate away to another session, then back to the original one.
    h.params = { projectSlug: 'proj', sessionId: 'other' };
    rerender();
    await waitFor(() => expect(h.getPromptHistory).toHaveBeenCalledWith('proj', 'other'));

    setContent.mockClear();
    h.params = { projectSlug: 'proj', sessionId: key };
    rerender();
    await waitFor(() => expect(h.getPromptHistory).toHaveBeenLastCalledWith('proj', key));
    // Let the (stale) GET promise settle.
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // The local tombstone wins: input is restored empty, never the stale 'hello'.
    expect(setContent).toHaveBeenCalledWith('');
    expect(setContent).not.toHaveBeenCalledWith('hello');
  });

  it('restores a saved draft from the server on a fresh session load', async () => {
    h.params = { projectSlug: 'proj', sessionId: 'freshload' };
    h.getPromptHistory.mockResolvedValue({ history: [], draft: 'resume me' });
    const setContent = vi.fn();
    renderHook(() => usePromptHistory(setContent));

    await waitFor(() => expect(setContent).toHaveBeenCalledWith('resume me'));
  });

  // RU-01.2.1 v2 verify41 #52: the input box matches a writer-lock resend against the
  // draft only once it is in place — for a box with no copy in this tab, that is after the
  // server's read, not when the box is drawn.
  it('RU-01.2.1 v2 verify41 #52 the draft is settled only after the server read of a session this tab has no copy of', async () => {
    h.params = { projectSlug: 'proj', sessionId: 'settle-fresh' };
    let resolveRead!: (data: { history: string[]; draft?: string }) => void;
    h.getPromptHistory.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    const setContent = vi.fn();
    const { result } = renderHook(() => usePromptHistory(setContent));
    expect(result.current.draftSettled).toBe(false);

    await act(async () => { resolveRead({ history: [], draft: 'look at this' }); });
    expect(setContent).toHaveBeenLastCalledWith('look at this');
    expect(result.current.draftSettled).toBe(true);
  });

  it('RU-01.2.1 v2 verify41 #52 a failed read settles the draft too; a session this tab knows is settled at once', async () => {
    h.params = { projectSlug: 'proj', sessionId: 'settle-failed' };
    h.getPromptHistory.mockRejectedValueOnce(new Error('offline'));
    const first = renderHook(() => usePromptHistory(vi.fn()));
    await waitFor(() => expect(first.result.current.draftSettled).toBe(true));
    act(() => { first.result.current.saveDraft('typed here'); });
    first.unmount();

    h.getPromptHistory.mockImplementationOnce(() => new Promise(() => {}));
    const second = renderHook(() => usePromptHistory(vi.fn()));
    expect(second.result.current.draftSettled).toBe(true);
  });

  it('flushes the current draft to the server on unmount', () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj', sessionId: 'unmt' };
    const setContent = vi.fn();
    const { result, unmount } = renderHook(() => usePromptHistory(setContent));

    act(() => { result.current.saveDraft('bye'); });
    h.savePromptHistory.mockClear();

    unmount();

    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj',
      'unmt',
      expect.objectContaining({ draft: 'bye' }),
    );
  });

  it('getHistory returns sent prompts oldest → newest as a defensive copy', async () => {
    h.params = { projectSlug: 'proj', sessionId: 'gethist' };
    const { result } = renderHook(() => usePromptHistory());
    await waitFor(() => expect(h.getPromptHistory).toHaveBeenCalledWith('proj', 'gethist'));

    act(() => { result.current.addToHistory('first'); });
    act(() => { result.current.addToHistory('second'); });

    expect(result.current.getHistory()).toEqual(['first', 'second']);

    // Mutating the returned array must not corrupt the internal cache.
    result.current.getHistory().push('junk');
    expect(result.current.getHistory()).toEqual(['first', 'second']);
  });

  it('hasHistory reflects loaded server history and flips true on first send', async () => {
    h.params = { projectSlug: 'proj', sessionId: 'hh-empty' };
    h.getPromptHistory.mockResolvedValue({ history: [] });
    const { result } = renderHook(() => usePromptHistory());
    await waitFor(() => expect(h.getPromptHistory).toHaveBeenCalledWith('proj', 'hh-empty'));

    // Fresh session with no server history — no hint should be offered.
    expect(result.current.hasHistory).toBe(false);

    act(() => { result.current.addToHistory('first prompt'); });
    expect(result.current.hasHistory).toBe(true);
  });

  it('hasHistory is true immediately after loading a session that already has history', async () => {
    h.params = { projectSlug: 'proj', sessionId: 'hh-loaded' };
    h.getPromptHistory.mockResolvedValue({ history: ['old one', 'old two'] });
    const { result } = renderHook(() => usePromptHistory());

    await waitFor(() => expect(result.current.hasHistory).toBe(true));
  });
});

describe('usePromptHistory — unborn-session draft slot', () => {
  beforeEach(() => {
    h.getPromptHistory.mockReset().mockResolvedValue({ history: [] });
    h.savePromptHistory.mockReset().mockResolvedValue(undefined);
    h.logError.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('loads only the project draft before birth, then loads history without a route change', async () => {
    h.params = { projectSlug: 'proj-ub-query', sessionId: 'unborn-route' };
    h.getPromptHistory.mockImplementation((_slug: string, sid: string) =>
      Promise.resolve({ history: sid === '_new' ? [] : ['persisted prompt'] }));
    const setContent = vi.fn();
    const { result, rerender } = renderHook(
      ({ unborn }: { unborn: boolean }) => usePromptHistory(setContent, unborn),
      { initialProps: { unborn: true } },
    );

    await act(async () => { await Promise.resolve(); });
    expect(h.getPromptHistory.mock.calls).toEqual([['proj-ub-query', '_new']]);
    expect(result.current.hasHistory).toBe(false);

    rerender({ unborn: false });
    await waitFor(() => expect(result.current.getHistory()).toEqual(['persisted prompt']));
    expect(h.getPromptHistory).toHaveBeenLastCalledWith('proj-ub-query', 'unborn-route');
  });

  it('retains the first prompt when the post-birth GET arrives before its debounced save', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj-ub-race', sessionId: 'first-send' };
    let resolveHistory!: (data: { history: string[]; draft?: string }) => void;
    h.getPromptHistory.mockImplementation((_slug: string, sid: string) => sid === '_new'
      ? Promise.resolve({ history: [] })
      : new Promise((resolve) => { resolveHistory = resolve; }));
    const setContent = vi.fn();
    const { result, rerender } = renderHook(
      ({ unborn }: { unborn: boolean }) => usePromptHistory(setContent, unborn),
      { initialProps: { unborn: true } },
    );

    act(() => {
      result.current.saveDraft('first prompt');
      result.current.addToHistory('first prompt');
      result.current.clearDraft();
    });
    rerender({ unborn: false });
    setContent.mockClear();
    await act(async () => { resolveHistory({ history: [], draft: 'first prompt' }); });

    expect(result.current.getHistory()).toEqual(['first prompt']);
    expect(result.current.hasHistory).toBe(true);
    expect(setContent).not.toHaveBeenCalledWith('first prompt');
    act(() => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory).toHaveBeenCalledWith('proj-ub-race', 'first-send', {
      history: ['first prompt'], draft: undefined,
    });
  });

  it('reports a failed draft read instead of silently treating it as missing', async () => {
    h.params = { projectSlug: 'proj-ub-failure', sessionId: 'failed-draft' };
    h.getPromptHistory.mockRejectedValue(new Error('HTTP 500'));
    renderHook(() => usePromptHistory(undefined, true));

    await waitFor(() => expect(h.logError).toHaveBeenCalledWith(
      'Failed to load new-session draft', { error: 'HTTP 500' },
    ));
  });

  it('saves an unborn session draft to the per-project _new slot (never the route UUID)', () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj-ub-save', sessionId: 'uuid-1' };
    const { result } = renderHook(() => usePromptHistory(vi.fn(), true));

    act(() => { result.current.saveDraft('typing'); });
    act(() => { vi.advanceTimersByTime(600); });

    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj-ub-save',
      '_new',
      expect.objectContaining({ draft: 'typing', history: [] }),
    );
    expect(h.savePromptHistory).not.toHaveBeenCalledWith('proj-ub-save', 'uuid-1', expect.anything());
  });

  it('flushes an unborn draft to the _new slot on unmount', () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj-ub-unmt', sessionId: 'uuid-2' };
    const { result, unmount } = renderHook(() => usePromptHistory(vi.fn(), true));

    act(() => { result.current.saveDraft('leaving'); });
    h.savePromptHistory.mockClear();

    unmount();

    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj-ub-unmt',
      '_new',
      expect.objectContaining({ draft: 'leaving' }),
    );
  });

  it('restores the project new-session draft into the next unborn session (fresh tab)', async () => {
    h.params = { projectSlug: 'proj-ub-restore', sessionId: 'uuid-3' };
    h.getPromptHistory.mockImplementation((_slug: string, sid: string) =>
      Promise.resolve(sid === '_new' ? { history: [], draft: 'kept draft' } : { history: [] }));
    const setContent = vi.fn();
    renderHook(() => usePromptHistory(setContent, true));

    await waitFor(() => expect(setContent).toHaveBeenCalledWith('kept draft'));
  });

  it('first send clears the _new slot without dropping the history save to the real id', () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj-ub-send', sessionId: 'uuid-4' };
    const { result } = renderHook(() => usePromptHistory(vi.fn(), true));

    act(() => { result.current.saveDraft('hello world'); });
    h.savePromptHistory.mockClear();

    // ChatInput send order: addToHistory, then clearDraft.
    act(() => { result.current.addToHistory('hello world'); });
    act(() => { result.current.clearDraft(); });

    // The shared new-session slot is consumed immediately…
    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj-ub-send',
      '_new',
      expect.objectContaining({ draft: undefined, history: [] }),
    );

    // …and the debounced history write to the real session id still fires.
    act(() => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj-ub-send',
      'uuid-4',
      expect.objectContaining({ history: ['hello world'] }),
    );
  });

  it('after birth (unborn → born) drafts save under the real session id', () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'proj-ub-born', sessionId: 'uuid-5' };
    const { result, rerender } = renderHook(
      ({ unborn }: { unborn: boolean }) => usePromptHistory(vi.fn(), unborn),
      { initialProps: { unborn: true } },
    );

    rerender({ unborn: false });
    h.savePromptHistory.mockClear();

    act(() => { result.current.saveDraft('post-birth'); });
    act(() => { vi.advanceTimersByTime(600); });

    expect(h.savePromptHistory).toHaveBeenCalledWith(
      'proj-ub-born',
      'uuid-5',
      expect.objectContaining({ draft: 'post-birth' }),
    );
  });

  // RU-03.3 v2 #12 — a send before the history GET answers must not replace the
  // server's earlier prompts with the one new prompt.
  it('merges a late server history with a prompt sent before it arrived', async () => {
    h.params = { projectSlug: 'late-history', sessionId: 'S' };
    let resolveRead!: (data: { history: string[] }) => void;
    h.getPromptHistory.mockImplementation(() => new Promise((resolve) => { resolveRead = resolve; }));
    const { result } = renderHook(() => usePromptHistory(vi.fn()));

    // ChatInput send order: addToHistory, then clearDraft (which flushes at once).
    act(() => {
      result.current.addToHistory('new prompt');
      result.current.clearDraft();
    });
    await act(async () => { resolveRead({ history: ['old one', 'old two'] }); });

    expect(result.current.getHistory()).toEqual(['old one', 'old two', 'new prompt']);
    await waitFor(() => expect(h.savePromptHistory).toHaveBeenLastCalledWith(
      'late-history', 'S', expect.objectContaining({ history: ['old one', 'old two', 'new prompt'] }),
    ));
  });

  it('counts a prompt the late server copy already holds once', async () => {
    h.params = { projectSlug: 'late-history-overlap', sessionId: 'S' };
    let resolveRead!: (data: { history: string[] }) => void;
    h.getPromptHistory.mockImplementation(() => new Promise((resolve) => { resolveRead = resolve; }));
    const { result } = renderHook(() => usePromptHistory(vi.fn()));

    act(() => { result.current.addToHistory('new prompt'); });
    await act(async () => { resolveRead({ history: ['old one', 'new prompt'] }); });

    expect(result.current.getHistory()).toEqual(['old one', 'new prompt']);
  });
});

// RU-09.1.2 v2 verify2 #29 — every save carries the whole recent history and the
// draft, so one oversized prompt got every later save of the session refused
// (413) and the prompts sent after it never reached the server.
describe('usePromptHistory — save size', () => {
  // What the server accepts on this route (freeTextJsonParser, 5MB).
  const SERVER_LIMIT = 5 * 1024 * 1024;
  let stored: { history: string[]; draft?: string } | null;

  beforeEach(() => {
    stored = null;
    h.getPromptHistory.mockReset().mockImplementation(async () => stored ?? { history: [] });
    h.savePromptHistory.mockReset().mockImplementation(async (_slug: string, _sid: string, body: { history: string[]; draft?: string }) => {
      if (new TextEncoder().encode(JSON.stringify(body)).length > SERVER_LIMIT) throw new Error('413 Payload Too Large');
      stored = body;
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('a prompt past the save budget is left out, and the prompts around it still save and come back', async () => {
    h.params = { projectSlug: 'big-prompt', sessionId: 'S' };
    const huge = 'x'.repeat(SERVER_LIMIT + 1);
    const first = renderHook(() => usePromptHistory(vi.fn()));
    await waitFor(() => expect(h.getPromptHistory).toHaveBeenCalled());

    act(() => {
      first.result.current.addToHistory('before');
      first.result.current.clearDraft();
    });
    act(() => {
      first.result.current.addToHistory(huge);
      first.result.current.clearDraft();
    });
    act(() => {
      first.result.current.addToHistory('after');
      first.result.current.clearDraft();
    });
    // The tab still recalls the big prompt.
    expect(first.result.current.getHistory()).toEqual(['before', huge, 'after']);
    await waitFor(() => expect(stored?.history).toEqual(['before', 'after']));
    first.unmount();

    // Coming back reads the server copy: the prompts sent around the big one are there.
    const again = renderHook(() => usePromptHistory(vi.fn()));
    await waitFor(() => expect(again.result.current.getHistory()).toEqual(['before', 'after']));
  });

  it('a draft past the save budget is not saved, while the history still is', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'big-draft', sessionId: 'S' };
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => {
      result.current.addToHistory('kept');
      result.current.saveDraft('가'.repeat(400_000)); // 1.2MB in UTF-8 — past the 1MiB budget
    });
    await act(async () => { vi.advanceTimersByTime(600); });
    const body = h.savePromptHistory.mock.calls.at(-1)![2];
    expect(body).toEqual({ history: ['kept'], draft: undefined });
  });

  it('prompts over the old 100KB app default are saved whole', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'mid-prompt', sessionId: 'S' };
    const mid = '한'.repeat(60_000); // ~180KB in UTF-8
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => {
      result.current.addToHistory(mid);
      result.current.saveDraft(mid);
    });
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory.mock.calls.at(-1)![2]).toEqual({ history: [mid], draft: mid });
  });

  it('keeps the newest prompts that fit when the history adds up past the budget', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'many-prompts', sessionId: 'S' };
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    const prompts = Array.from({ length: 5 }, (_, i) => `${i}`.repeat(300 * 1024));
    act(() => { for (const p of prompts) result.current.addToHistory(p); });
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory.mock.calls.at(-1)![2].history).toEqual(prompts.slice(-3));
  });
});

describe('usePromptHistory — page unload (RU-03.3 v2 #34)', () => {
  beforeEach(() => {
    h.getPromptHistory.mockReset().mockResolvedValue({ history: [] });
    h.savePromptHistory.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const pageHide = () => { window.dispatchEvent(new Event('pagehide')); };

  it('a draft cleared <500ms before the page goes away is saved at once with keepalive', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'unload-born', sessionId: 'S' };
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => { result.current.saveDraft('draftA'); });
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory).toHaveBeenLastCalledWith('unload-born', 'S', { history: [], draft: 'draftA' });
    h.savePromptHistory.mockClear();

    act(() => { result.current.saveDraft(''); });
    act(() => { vi.advanceTimersByTime(100); });
    pageHide();
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
    expect(h.savePromptHistory).toHaveBeenCalledWith('unload-born', 'S', { history: [], draft: undefined }, { keepalive: true });
    // The debounced save it replaced does not run a second time.
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
  });

  it('an unborn session draft goes to the new-session slot on page hide', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'unload-unborn', sessionId: 'route-uuid' };
    const { result } = renderHook(() => usePromptHistory(vi.fn(), true));
    await act(async () => { await Promise.resolve(); });
    act(() => { result.current.saveDraft('new idea'); });
    pageHide();
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
    expect(h.savePromptHistory).toHaveBeenCalledWith('unload-unborn', NEW_SESSION_DRAFT_ID, { history: [], draft: 'new idea' }, { keepalive: true });
  });

  it('sends nothing on page hide when no save is pending', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'unload-idle', sessionId: 'S' };
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => { result.current.saveDraft('typed'); });
    await act(async () => { vi.advanceTimersByTime(600); });
    h.savePromptHistory.mockClear();
    pageHide();
    expect(h.savePromptHistory).not.toHaveBeenCalled();
  });

  it('a body past the keepalive limit is still saved whole, as a plain request', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'unload-big', sessionId: 'S' };
    const big = 'a'.repeat(KEEPALIVE_BODY_LIMIT_BYTES + 10);
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => {
      result.current.addToHistory('kept');
      result.current.saveDraft(big);
    });
    pageHide();
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
    expect(h.savePromptHistory.mock.calls[0]).toEqual(['unload-big', 'S', { history: ['kept'], draft: big }]);
  });
});

describe('usePromptHistory — leaving starts the save while the page lives (RU-13.3 v2 #39)', () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    h.getPromptHistory.mockReset().mockResolvedValue({ history: [] });
    h.savePromptHistory.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    spies.forEach((spy) => spy.mockRestore());
    spies.length = 0;
  });

  it('beforeunload sends the pending draft save with keepalive, and the later pagehide sends nothing more', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'leave-born', sessionId: 'S' };
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => { result.current.saveDraft('draftA'); });
    await act(async () => { vi.advanceTimersByTime(600); });
    h.savePromptHistory.mockClear();

    act(() => { result.current.saveDraft(''); });
    act(() => { vi.advanceTimersByTime(100); });
    window.dispatchEvent(new Event('beforeunload'));
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
    expect(h.savePromptHistory).toHaveBeenCalledWith('leave-born', 'S', { history: [], draft: undefined }, { keepalive: true });
    window.dispatchEvent(new Event('pagehide'));
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(h.savePromptHistory).toHaveBeenCalledTimes(1);
  });

  it('listens to beforeunload only while a save is pending', async () => {
    vi.useFakeTimers();
    h.params = { projectSlug: 'leave-listener', sessionId: 'S' };
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    spies.push(added, removed);
    const { result } = renderHook(() => usePromptHistory(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    act(() => { result.current.saveDraft('typed'); });
    const listener = added.mock.calls.find(([type]) => type === 'beforeunload')?.[1];
    expect(listener).toBeDefined();
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(removed).toHaveBeenCalledWith('beforeunload', listener);
    h.savePromptHistory.mockClear();
    window.dispatchEvent(new Event('beforeunload'));
    expect(h.savePromptHistory).not.toHaveBeenCalled();
  });
});
