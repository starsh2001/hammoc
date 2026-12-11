/**
 * usePullToRefresh Tests
 * [Source: Story 3.4 - Task 4]
 *
 * Note: Touch event simulation is challenging in jsdom environment.
 * These tests focus on hook structure and state initialization.
 * Full interaction tests are covered in E2E tests.
 */

import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { usePullToRefresh } from '../usePullToRefresh';

describe('usePullToRefresh', () => {
  const mockOnRefresh = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns initial state with correct properties', () => {
    const { result } = renderHook(() =>
      usePullToRefresh({ onRefresh: mockOnRefresh })
    );

    expect(result.current.isPulling).toBe(false);
    expect(result.current.pullDistance).toBe(0);
    expect(result.current.isRefreshing).toBe(false);
    expect(result.current.containerRef).toBeDefined();
    expect(result.current.containerRef.current).toBeNull();
  });

  it('accepts custom threshold option', () => {
    const { result } = renderHook(() =>
      usePullToRefresh({ onRefresh: mockOnRefresh, threshold: 100 })
    );

    // Hook should initialize correctly with custom threshold
    expect(result.current.pullDistance).toBe(0);
    expect(result.current.isRefreshing).toBe(false);
  });

  it('accepts disabled option', () => {
    const { result } = renderHook(() =>
      usePullToRefresh({ onRefresh: mockOnRefresh, disabled: true })
    );

    expect(result.current.isPulling).toBe(false);
    expect(result.current.pullDistance).toBe(0);
  });

  it('provides a ref object for container attachment', () => {
    const { result } = renderHook(() =>
      usePullToRefresh({ onRefresh: mockOnRefresh })
    );

    // containerRef should be a valid ref object
    expect(typeof result.current.containerRef).toBe('object');
    expect('current' in result.current.containerRef).toBe(true);
  });

  it('maintains stable function identity across renders', () => {
    const { result, rerender } = renderHook(() =>
      usePullToRefresh({ onRefresh: mockOnRefresh })
    );

    const initialRef = result.current.containerRef;

    rerender();

    // containerRef should maintain identity
    expect(result.current.containerRef).toBe(initialRef);
  });

  it('resets to initial state when disabled changes', () => {
    const { result, rerender } = renderHook(
      ({ disabled }) => usePullToRefresh({ onRefresh: mockOnRefresh, disabled }),
      { initialProps: { disabled: false } }
    );

    expect(result.current.isPulling).toBe(false);

    rerender({ disabled: true });

    expect(result.current.isPulling).toBe(false);
    expect(result.current.pullDistance).toBe(0);
  });
});

describe('usePullToRefresh gestures', () => {
  const touch = (type: string, y?: number): Event => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: y === undefined ? [] : [{ clientY: y }] });
    return event;
  };

  /** A container whose scroll metrics the test controls (jsdom has no layout). */
  function mountContainer() {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const metrics = { scrollHeight: 300, clientHeight: 300, scrollTop: 0 };
    Object.defineProperty(el, 'scrollHeight', { get: () => metrics.scrollHeight });
    Object.defineProperty(el, 'clientHeight', { get: () => metrics.clientHeight });
    Object.defineProperty(el, 'scrollTop', { get: () => metrics.scrollTop });
    return { el, metrics };
  }

  function setup(el: HTMLDivElement) {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const hook = renderHook(() => {
      const r = usePullToRefresh({ onRefresh, threshold: 80 });
      // Attach during render so the effect (which runs after commit) sees the element.
      (r.containerRef as { current: HTMLDivElement | null }).current = el;
      return r;
    });
    return { onRefresh, hook };
  }

  const pull = async (el: HTMLElement, from: number, to: number, end = 'touchend') => {
    await act(async () => {
      el.dispatchEvent(touch('touchstart', from));
      el.dispatchEvent(touch('touchmove', to));
      el.dispatchEvent(touch(end));
    });
  };

  // RU-13.6 v2 #2: the scroll target was fixed at mount; a list that grew afterwards kept
  // being judged by the document root's scrollTop of 0, so pulling mid-list refreshed.
  it('judges "at the top" by the list that became scrollable after mount', async () => {
    const { el, metrics } = mountContainer();
    const { onRefresh } = setup(el);

    // Content loaded: the container now scrolls and the user is mid-list.
    metrics.scrollHeight = 2000;
    metrics.scrollTop = 600;
    await pull(el, 100, 400);

    expect(onRefresh).not.toHaveBeenCalled();
    el.remove();
  });

  it('still refreshes on a pull from the top', async () => {
    const { el } = mountContainer();
    const { onRefresh } = setup(el);

    await pull(el, 100, 400);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    el.remove();
  });

  // RU-13.6 v2 #4: a cancelled pull left its distance behind, and the next plain tap refreshed.
  it('drops a pull the OS cancelled, so a later tap does not refresh', async () => {
    const { el } = mountContainer();
    const { onRefresh, hook } = setup(el);

    await pull(el, 100, 400, 'touchcancel');
    expect(hook.result.current.pullDistance).toBe(0);

    await act(async () => {
      el.dispatchEvent(touch('touchstart', 100));
      el.dispatchEvent(touch('touchend'));
    });

    expect(onRefresh).not.toHaveBeenCalled();
    el.remove();
  });
});
