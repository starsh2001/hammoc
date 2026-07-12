/**
 * usePromptHistory Tests
 *
 * Focused on the per-session draft persistence guarantees that prevent a
 * just-sent message from being resurrected as a draft after navigating away
 * and back (a debounce/GET race).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  params: { projectSlug: 'proj', sessionId: 'A' } as { projectSlug?: string; sessionId?: string },
  getPromptHistory: vi.fn(),
  savePromptHistory: vi.fn(),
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

import { usePromptHistory } from '../usePromptHistory';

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
