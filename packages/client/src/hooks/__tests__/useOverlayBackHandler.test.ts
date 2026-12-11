/**
 * useOverlayBackHandler — a normal close takes the overlay's history entry back out;
 * Story 63.5: a move made from inside the overlay (a link in Hami's tab) already left
 * that entry — going back then would undo the move, so the close leaves history alone.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useState } from 'react';
import { useOverlayBackHandler } from '../useOverlayBackHandler';

describe('useOverlayBackHandler', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a normal close goes back over its own entry', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const { rerender } = renderHook(({ open }) => useOverlayBackHandler(open, () => {}), { initialProps: { open: true } });
    expect(window.history.state?.__overlay).toBe(true);
    rerender({ open: false });
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('a close after a move from inside (a new entry on top) does not go back', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const { rerender } = renderHook(({ open }) => useOverlayBackHandler(open, () => {}), { initialProps: { open: true } });
    window.history.pushState({ usr: null, key: 'moved', idx: 2 }, '', '/project/p1/session/s2');
    rerender({ open: false });
    expect(back).not.toHaveBeenCalled();
  });

  it('nor after a move that replaced its entry', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const { rerender } = renderHook(({ open }) => useOverlayBackHandler(open, () => {}), { initialProps: { open: true } });
    window.history.replaceState({ usr: null, key: 'replaced', idx: 1 }, '', '/project/p1/session/s3');
    rerender({ open: false });
    expect(back).not.toHaveBeenCalled();
  });

  const popTo = (state: unknown) =>
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate', { state }));
    });

  // RU-12.2 v2 #15: back from an overlay opened on top of another closes only the top one
  it('back to the entry of an overlay underneath closes only the overlays above it', () => {
    vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const closePanel = vi.fn();
    const closeEditor = vi.fn();
    renderHook(() => useOverlayBackHandler(true, closePanel));
    const panelEntry = window.history.state;
    renderHook(() => useOverlayBackHandler(true, closeEditor));

    popTo(panelEntry);

    expect(closeEditor).toHaveBeenCalledTimes(1);
    expect(closePanel).not.toHaveBeenCalled();
  });

  // RU-12.2 v2 #16: an overlay that stays open after back (unsaved-changes prompt
  // cancelled) gets its entry back, so the next back reaches it again
  it('puts the entry back when the overlay is still open after back', () => {
    vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const closeAttempts = vi.fn();
    renderHook(() => {
      const [, setPrompt] = useState(0);
      useOverlayBackHandler(true, () => {
        closeAttempts();
        setPrompt((n) => n + 1); // the editor shows its prompt instead of closing
      });
    });

    popTo(null);
    expect(closeAttempts).toHaveBeenCalledTimes(1);
    expect(window.history.state?.__overlay).toBe(true);

    popTo(null);
    expect(closeAttempts).toHaveBeenCalledTimes(2);
  });
});
