/**
 * Story 60.5 — useRepresentativeSummary: the first value by request (again on
 * reconnect), later values by broadcast, a late response never overwriting a
 * fresher broadcast, listeners removed on unmount.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { RepresentativeSummary } from '@hammoc/shared';
import { useRepresentativeSummary } from '../useRepresentativeSummary';

const handlers = new Map<string, (data?: unknown) => void>();
const mockSocket = {
  on: vi.fn((event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); }),
  off: vi.fn((event: string) => { handlers.delete(event); }),
};
vi.mock('../../services/socket', () => ({ getSocket: () => mockSocket }));

const mockSummary = vi.fn();
vi.mock('../../services/api/representative', () => ({
  representativeApi: { summary: () => mockSummary() },
}));

const s = (decisions: number): RepresentativeSummary => ({ decisions, inProgress: 0, unread: 0 });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('useRepresentativeSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
  });

  it('asks for the summary on mount and again on reconnect', async () => {
    mockSummary.mockResolvedValueOnce(s(1)).mockResolvedValueOnce(s(2));
    const { result } = renderHook(() => useRepresentativeSummary());
    await waitFor(() => expect(result.current).toEqual(s(1)));
    act(() => handlers.get('connect')!());
    await waitFor(() => expect(result.current).toEqual(s(2)));
    expect(mockSummary).toHaveBeenCalledTimes(2);
  });

  it('takes broadcasts as they come', async () => {
    mockSummary.mockResolvedValue(s(0));
    const { result } = renderHook(() => useRepresentativeSummary());
    await waitFor(() => expect(result.current).toEqual(s(0)));
    act(() => handlers.get('representative:summary')!(s(5)));
    expect(result.current).toEqual(s(5));
  });

  it('a response that arrives after a newer broadcast is dropped', async () => {
    const slow = deferred<RepresentativeSummary>();
    mockSummary.mockReturnValue(slow.promise);
    const { result } = renderHook(() => useRepresentativeSummary());
    act(() => handlers.get('representative:summary')!(s(3)));
    await act(async () => { slow.resolve(s(1)); await slow.promise; });
    expect(result.current).toEqual(s(3));
  });

  it('a failed request leaves the value unset; unmount removes the listeners', async () => {
    mockSummary.mockRejectedValue(new Error('offline'));
    const { result, unmount } = renderHook(() => useRepresentativeSummary());
    await act(async () => {});
    expect(result.current).toBeUndefined();
    unmount();
    expect(handlers.has('representative:summary')).toBe(false);
    expect(handlers.has('connect')).toBe(false);
  });
});
