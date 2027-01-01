/**
 * Story 54.3 Task 8.9 — the hub data hook: joins the project room, refetches
 * the list and the open detail on `runner:instances-change` (debounced, own
 * project only), follows `runner:instance-progress` instead of polling, and
 * retries on a timer only while a kept detail is stale.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const handlers = vi.hoisted(() => new Map<string, (data: unknown) => void>());
const socketFns = vi.hoisted(() => ({ join: vi.fn(), leave: vi.fn(), rejoin: vi.fn() }));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data: unknown) => void) => handlers.set(event, cb),
    off: (event: string) => handlers.delete(event),
  }),
  joinProjectRoom: socketFns.join,
  leaveProjectRoom: socketFns.leave,
  rejoinProjectRooms: socketFns.rejoin,
}));

const api = vi.hoisted(() => ({ listInstances: vi.fn(), lastLogs: vi.fn(), getInstance: vi.fn(), listScripts: vi.fn() }));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));

import { useScriptRunnerHub, RUNNER_DETAIL_POLL_MS } from '../useScriptRunnerHub';
import { useScriptRunnerStore } from '../../stores/scriptRunnerStore';

const LIST = { instances: [], restoreFailures: [], isolation: { available: true } };
const detailIn = (state: string) => ({
  instance: { instanceId: 'i1', scriptName: null, displayName: 'x', createdAt: '', state },
  hasFinalValue: false,
  ownedSessionIds: [],
  children: [],
  trace: [],
  traceAvailable: false,
});

describe('useScriptRunnerHub', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    handlers.clear();
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
    api.listInstances.mockResolvedValue(LIST);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('joins the room, loads, and refetches list + detail on the project event (debounced)', async () => {
    api.getInstance.mockResolvedValue(detailIn('paused'));
    const { unmount } = renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    expect(socketFns.join).toHaveBeenCalledWith('proj');
    expect(api.listInstances).toHaveBeenCalledTimes(1);
    expect(api.getInstance).toHaveBeenCalledTimes(1);

    const onChange = handlers.get('runner:instances-change')!;
    act(() => {
      onChange({ projectSlug: 'other' });
      onChange({ projectSlug: 'proj' });
      onChange({ projectSlug: 'proj' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.listInstances).toHaveBeenCalledTimes(2);
    expect(api.getInstance).toHaveBeenCalledTimes(2);

    unmount();
    expect(socketFns.leave).toHaveBeenCalledWith('proj');
    expect(handlers.has('runner:instances-change')).toBe(false);
    expect(handlers.has('runner:instance-progress')).toBe(false);
    for (const event of ['session:stream-change', 'session:waiting-change', 'session:question-change', 'session:ownership-change']) {
      expect(handlers.has(event)).toBe(false);
    }
  });

  it('hub page: a progress event refreshes only the latest log lines — never the full list; nothing runs on a timer', async () => {
    const rowIn = (state: string) => ({ instanceId: 'i1', scriptName: null, displayName: 'x', createdAt: '', state });
    api.listInstances.mockResolvedValue({ ...LIST, instances: [rowIn('running')] });
    api.lastLogs.mockResolvedValue({ lastLogs: { i1: 'story 2/5' } });
    renderHook(() => useScriptRunnerHub('proj'));
    await act(async () => {});
    // A script waiting on a model turn sends nothing — and nothing is asked.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS * 3);
    });
    expect(api.lastLogs).not.toHaveBeenCalled();

    const onProgress = handlers.get('runner:instance-progress')!;
    await act(async () => {
      onProgress({ projectSlug: 'other', instanceId: 'x' });
      onProgress({ projectSlug: 'proj', instanceId: 'i1' });
    });
    expect(api.lastLogs).toHaveBeenCalledTimes(1);
    expect(api.listInstances).toHaveBeenCalledTimes(1);
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 2/5');
  });

  it('hub page: an event during an in-flight log read is asked once more after it answers (never lost, never stacked)', async () => {
    const rowIn = (state: string) => ({ instanceId: 'i1', scriptName: null, displayName: 'x', createdAt: '', state });
    api.listInstances.mockResolvedValue({ ...LIST, instances: [rowIn('running')] });
    let release!: (v: { lastLogs: Record<string, string> }) => void;
    api.lastLogs.mockReturnValueOnce(new Promise((r) => (release = r))).mockResolvedValue({ lastLogs: { i1: 'step 3' } });
    renderHook(() => useScriptRunnerHub('proj'));
    await act(async () => {});
    const onProgress = handlers.get('runner:instance-progress')!;
    await act(async () => {
      onProgress({ projectSlug: 'proj', instanceId: 'i1' });
      onProgress({ projectSlug: 'proj', instanceId: 'i1' });
      onProgress({ projectSlug: 'proj', instanceId: 'i1' });
    });
    expect(api.lastLogs).toHaveBeenCalledTimes(1);
    await act(async () => {
      release({ lastLogs: { i1: 'step 2' } });
    });
    expect(api.lastLogs).toHaveBeenCalledTimes(2);
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('step 3');
  });

  it('detail page: refetches on its own progress, ignores unrelated instances, and never polls a healthy detail', async () => {
    api.getInstance.mockResolvedValue(detailIn('running'));
    renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS * 3);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(1);

    const onProgress = handlers.get('runner:instance-progress')!;
    await act(async () => {
      onProgress({ projectSlug: 'proj', instanceId: 'other' });
      onProgress({ projectSlug: 'proj', instanceId: 'i1' });
    });
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    expect(api.lastLogs).not.toHaveBeenCalled();
  });

  it('refreshes the open parent when a nested descendant progresses, including descendants beneath a child', async () => {
    const child = { ...detailIn('awaiting-children').instance, instanceId: 'c1', parentInstanceId: 'i1', rootInstanceId: 'i1' };
    const grandchild = { ...detailIn('running').instance, instanceId: 'c2', parentInstanceId: 'c1', rootInstanceId: 'i1' };
    api.getInstance.mockResolvedValue({ ...detailIn('awaiting-children'), children: [child], descendants: [child, grandchild] });
    renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    const onProgress = handlers.get('runner:instance-progress')!;
    await act(async () => {
      onProgress({ projectSlug: 'other', instanceId: 'c2' });
      onProgress({ projectSlug: 'proj', instanceId: 'unrelated' });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    await act(async () => {
      onProgress({ projectSlug: 'proj', instanceId: 'c2' });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenLastCalledWith('proj', 'i1', expect.anything());
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    expect(api.lastLogs).not.toHaveBeenCalled();
  });

  it.each(['session:stream-change', 'session:waiting-change', 'session:question-change'])('%s refreshes only sessions displayed in the open work tree', async (event) => {
    api.getInstance.mockResolvedValue({
      ...detailIn('running'),
      ownedSessionIds: ['s1'],
      sessions: [{ sessionId: 's1', ownerInstanceId: 'i1' }],
    });
    renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    const onSessionChange = handlers.get(event)!;
    expect(onSessionChange).toBeTypeOf('function');
    await act(async () => {
      onSessionChange({ projectSlug: 'other', sessionId: 's1', active: true, waiting: true, hasPendingQuestion: true });
      onSessionChange({ projectSlug: 'proj', sessionId: 'unrelated', active: true, waiting: true, hasPendingQuestion: true });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    await act(async () => {
      onSessionChange({ projectSlug: 'proj', sessionId: 's1', active: true, waiting: true, hasPendingQuestion: true });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    expect(api.listInstances).toHaveBeenCalledTimes(2);
    // Streaming broadcasts may omit the project; a known session still
    // identifies the work tree without accepting unrelated sessions.
    if (event === 'session:stream-change') {
      await act(async () => {
        onSessionChange({ sessionId: 's1', active: false });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(api.getInstance).toHaveBeenCalledTimes(3);
    }
  });

  it('refreshes for a displayed session release and a new session claimed by this run tree, but ignores other owners', async () => {
    const child = { ...detailIn('running').instance, instanceId: 'c1', parentInstanceId: 'i1', rootInstanceId: 'i1' };
    api.getInstance.mockResolvedValue({
      ...detailIn('running'),
      ownedSessionIds: ['s1'],
      children: [child],
      descendants: [child],
      sessions: [{ sessionId: 's1', ownerInstanceId: 'i1' }],
    });
    renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    const onOwnershipChange = handlers.get('session:ownership-change')!;
    expect(onOwnershipChange).toBeTypeOf('function');
    await act(async () => {
      onOwnershipChange({ projectSlug: 'proj', sessionId: 'other-session', owner: { instanceId: 'other-instance' } });
      onOwnershipChange({ projectSlug: 'other', sessionId: 's1', owner: null });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    await act(async () => {
      onOwnershipChange({ projectSlug: 'proj', sessionId: 's1', owner: null });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    await act(async () => {
      onOwnershipChange({ projectSlug: 'proj', sessionId: 'new-session', owner: { instanceId: 'i1' } });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(3);
  });

  it('keeps polling a non-live instance while its kept detail is stale, and stops after the healing success (RU-15 3rd pass)', async () => {
    api.getInstance.mockResolvedValue(detailIn('paused'));
    renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    // paused + healthy: no poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS * 2);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(1);

    // a broadcast-triggered refetch fails once — the kept detail goes stale
    const { ApiError } = await import('../../services/api/client');
    api.getInstance.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchDetail('proj', 'i1');
    });
    expect(useScriptRunnerStore.getState().detailRefreshError).not.toBeNull();

    // stale: the poll runs even though the instance is paused, and heals it
    api.getInstance.mockResolvedValue(detailIn('paused'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS);
    });
    expect(useScriptRunnerStore.getState().detailRefreshError).toBeNull();
    const afterHeal = api.getInstance.mock.calls.length;

    // healed + paused: quiet again
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS * 3);
    });
    expect(api.getInstance.mock.calls.length).toBe(afterHeal);
  });

  // Story 66.1: the socket re-joins its rooms itself on every connect — the hub only re-reads.
  it('reconnect refetches, leaving the room re-join to the socket', async () => {
    renderHook(() => useScriptRunnerHub('proj'));
    await act(async () => {});
    act(() => handlers.get('connect')!(undefined));
    await act(async () => {});
    expect(socketFns.rejoin).not.toHaveBeenCalled();
    expect(api.listInstances).toHaveBeenCalledTimes(2);
  });
});

describe('useScriptRunnerHub — RU-15.2 v2 verdict findings', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    handlers.clear();
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
    api.listInstances.mockResolvedValue(LIST);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it('#1: a progress burst during a slow detail read is coalesced, and the in-flight answer still lands', async () => {
    const child = { ...detailIn('running').instance, instanceId: 'c1', parentInstanceId: 'i1', rootInstanceId: 'i1' };
    api.getInstance.mockResolvedValueOnce({ ...detailIn('running'), children: [child], descendants: [child] });
    renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    expect(api.getInstance).toHaveBeenCalledTimes(1);

    const slow = deferred<unknown>();
    api.getInstance.mockReturnValueOnce(slow.promise);
    const onProgress = handlers.get('runner:instance-progress')!;
    // A child's log line arrives as (child, root) — and keeps coming.
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        onProgress({ projectSlug: 'proj', instanceId: 'c1' });
        onProgress({ projectSlug: 'proj', instanceId: 'i1' });
      }
    });
    expect(api.getInstance).toHaveBeenCalledTimes(2); // one read, not ten

    const next = deferred<unknown>();
    api.getInstance.mockReturnValueOnce(next.promise);
    await act(async () => {
      slow.resolve({ ...detailIn('error-paused'), children: [child], descendants: [child] });
    });
    // The answer lands even though more events came while it was in flight…
    expect(useScriptRunnerStore.getState().detail?.instance.state).toBe('error-paused');
    // …and exactly one follow-up read picks up what those events announced.
    expect(api.getInstance).toHaveBeenCalledTimes(3);
    await act(async () => {
      next.resolve({ ...detailIn('completed'), children: [child], descendants: [child] });
    });
    expect(useScriptRunnerStore.getState().detail?.instance.state).toBe('completed');
    expect(api.getInstance).toHaveBeenCalledTimes(3);
  });

  it('#2: a callback of the previous project (a late save response) never pulls the store back to it', async () => {
    const { result, rerender } = renderHook(({ slug }) => useScriptRunnerHub(slug), { initialProps: { slug: 'a' } });
    await act(async () => {});
    const staleRefresh = result.current.refresh;
    rerender({ slug: 'b' });
    await act(async () => {});
    expect(useScriptRunnerStore.getState().projectSlug).toBe('b');
    api.listInstances.mockClear();
    await act(async () => {
      staleRefresh();
    });
    expect(api.listInstances).not.toHaveBeenCalled();
    expect(useScriptRunnerStore.getState().projectSlug).toBe('b');
    expect(useScriptRunnerStore.getState().list).not.toBeNull();
  });

  it('#10: a failed list refetch is retried on the timer until it heals', async () => {
    renderHook(() => useScriptRunnerHub('proj'));
    await act(async () => {});
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchList('proj');
    });
    expect(useScriptRunnerStore.getState().listError).not.toBeNull();
    const calls = api.listInstances.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS);
    });
    expect(api.listInstances.mock.calls.length).toBe(calls + 1);
    expect(useScriptRunnerStore.getState().listError).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS * 3);
    });
    expect(api.listInstances.mock.calls.length).toBe(calls + 1); // healed: quiet again
  });

  it('#31: a list read that 404s (project gone) is not retried — first read or kept list', async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', 'gone'));
    const { unmount } = renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    expect(useScriptRunnerStore.getState().listError?.status).toBe(404);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.listInstances).toHaveBeenCalledTimes(1);
    unmount();

    // A held list whose refetch 404s: the same — no timer.
    useScriptRunnerStore.getState().reset();
    api.listInstances.mockReset();
    api.listInstances.mockResolvedValueOnce(LIST);
    renderHook(() => useScriptRunnerHub('proj'));
    await act(async () => {});
    expect(useScriptRunnerStore.getState().list).not.toBeNull();
    api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', 'gone'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchList('proj');
    });
    const calls = api.listInstances.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.listInstances.mock.calls.length).toBe(calls);
  });

  it("#31: the project's re-registration re-reads the list, the open detail and an asked-for script library", async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', 'gone'));
    api.getInstance.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', 'gone'));
    api.listScripts.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', 'gone'));
    renderHook(() => useScriptRunnerHub('D--repo-app', 'i1'));
    await act(async () => {});
    await act(async () => {
      await useScriptRunnerStore.getState().fetchScripts('D--repo-app');
    });
    expect(api.listInstances).toHaveBeenCalledTimes(1);
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    expect(api.listScripts).toHaveBeenCalledTimes(1);

    const onListChange = handlers.get('project:list-change')!;
    // Another project's creation, or this project's deletion, is not a reason.
    await act(async () => {
      onListChange({ projectSlug: 'D--repo-other', change: 'created' });
      onListChange({ projectSlug: 'D--repo-app', change: 'deleted' });
    });
    expect(api.listInstances).toHaveBeenCalledTimes(1);
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    expect(api.listScripts).toHaveBeenCalledTimes(1);

    api.listInstances.mockResolvedValue(LIST);
    api.getInstance.mockResolvedValue(detailIn('completed'));
    api.listScripts.mockResolvedValue({ scripts: [] });
    // The drive letter's case may differ.
    await act(async () => {
      onListChange({ projectSlug: 'd--repo-app', change: 'created' });
    });
    expect(api.listInstances).toHaveBeenCalledTimes(2);
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    expect(api.listScripts).toHaveBeenCalledTimes(2);
    expect(useScriptRunnerStore.getState().list).toEqual(LIST);
    expect(useScriptRunnerStore.getState().listError).toBeNull();
    expect(useScriptRunnerStore.getState().detail?.instance.state).toBe('completed');
    expect(useScriptRunnerStore.getState().scripts).toEqual([]);
  });

  it('#31: the instance page (no script library asked) does not read the library on re-registration', async () => {
    api.getInstance.mockResolvedValue(detailIn('completed'));
    const { unmount } = renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    await act(async () => {
      handlers.get('project:list-change')!({ projectSlug: 'proj', change: 'created' });
    });
    expect(api.listScripts).not.toHaveBeenCalled();
    unmount();
    expect(handlers.has('project:list-change')).toBe(false);
  });

  it('#12: a first detail read that failed (not 404) is retried on the timer; a 404 is not', async () => {
    const { ApiError } = await import('../../services/api/client');
    api.getInstance.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
    const { unmount } = renderHook(() => useScriptRunnerHub('proj', 'i1'));
    await act(async () => {});
    expect(useScriptRunnerStore.getState().detailError?.status).toBe(500);
    api.getInstance.mockResolvedValueOnce(detailIn('error-paused'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS);
    });
    expect(useScriptRunnerStore.getState().detail?.instance.state).toBe('error-paused');
    expect(useScriptRunnerStore.getState().detailError).toBeNull();
    unmount();

    api.getInstance.mockReset();
    api.getInstance.mockRejectedValue(new ApiError(404, 'RUNNER_INSTANCE_NOT_FOUND', 'gone'));
    renderHook(() => useScriptRunnerHub('proj', 'ghost'));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNER_DETAIL_POLL_MS * 3);
    });
    expect(api.getInstance).toHaveBeenCalledTimes(1);
  });
});
