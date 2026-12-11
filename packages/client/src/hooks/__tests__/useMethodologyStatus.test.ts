/**
 * useMethodologyStatus Hook Tests
 * [Source: Story 43.2 - Task 6.4]
 *
 * Mirrors the useBmadStatus test shape. Uses unique slugs per test to avoid the
 * module-level cache bleeding across cases.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { useMethodologyStatus } from '../useMethodologyStatus';
import { methodologyStatusApi } from '../../services/api/methodologyStatus';
import { ApiError } from '../../services/api/client';
import { projectsApi } from '../../services/api/projects';
import { useProjectStore } from '../../stores/projectStore';
import type { MethodologyStatusEnvelope, BmadStatusResponse, GrovespecStatusResponse } from '@hammoc/shared';

vi.mock('../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: {
    getStatus: vi.fn(),
  },
}));

// Capture socket handlers so the runner push leg can be driven from tests.
const socketHandlers = new Map<string, (...args: never[]) => void>();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (ev: string, fn: (...args: never[]) => void) => socketHandlers.set(ev, fn),
    off: vi.fn(),
    emit: vi.fn(),
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
}));

const bmadStatus: BmadStatusResponse = {
  config: { prdFile: 'docs/prd.md' },
  documents: {
    prd: { exists: true, path: 'docs/prd.md' },
    architecture: { exists: true, path: 'docs/architecture.md' },
    supplementary: [],
  },
  auxiliaryDocuments: [{ type: 'stories', path: 'docs/stories', fileCount: 3 }],
  epics: [{ number: 1, name: 'Setup', stories: [{ file: '1.1.story.md', status: 'Done' }] }],
};

const mockEnvelope: MethodologyStatusEnvelope = {
  methodology: 'bmad',
  status: bmadStatus,
};

describe('useMethodologyStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TC-MH-1: fetch on mount exposes the envelope + derived convenience fields
  it('fetches on mount and exposes the envelope with derived fields', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(mockEnvelope);

    const { result } = renderHook(() => useMethodologyStatus('proj-mount'));

    expect(methodologyStatusApi.getStatus).toHaveBeenCalledWith('proj-mount');

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.data).toEqual(mockEnvelope);
    expect(result.current.methodology).toBe('bmad');
    expect(result.current.status).toEqual(bmadStatus);
    expect(result.current.error).toBeNull();
  });

  // TC-MH-2: loading state on first load
  it('sets isLoading true initially, then false after fetch completes', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(mockEnvelope);

    const { result } = renderHook(() => useMethodologyStatus('proj-loading'));

    expect(result.current.isLoading).toBe(true);

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
  });

  // TC-MH-3: cache hit shows no loading skeleton on remount
  it('does not flash a loading skeleton on a cache hit', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(mockEnvelope);

    const first = renderHook(() => useMethodologyStatus('proj-cache'));
    await waitFor(() => {
      expect(first.result.current.isLoading).toBe(false);
    });

    // Second mount with the same slug reads from the module cache → no skeleton.
    const second = renderHook(() => useMethodologyStatus('proj-cache'));
    expect(second.result.current.isLoading).toBe(false);
    expect(second.result.current.data).toEqual(mockEnvelope);
    await act(async () => {});
  });

  // TC-MH-4: none/unregistered envelope surfaces as methodology='none', status=null
  it('exposes a none envelope with status null', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue({
      methodology: 'none',
      status: null,
    });

    const { result } = renderHook(() => useMethodologyStatus('proj-none'));

    await waitFor(() => {
      expect(result.current.data).not.toBeNull();
    });
    expect(result.current.methodology).toBe('none');
    expect(result.current.status).toBeNull();
  });

  // TC-MH-5: ApiError sets the error message
  it('sets the error message on ApiError', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockRejectedValue(
      new ApiError(500, 'SCAN_ERROR', '프로젝트 스캔 중 오류가 발생했습니다.'),
    );

    const { result } = renderHook(() => useMethodologyStatus('proj-error'));

    await waitFor(() => {
      expect(result.current.error).toBe('프로젝트 스캔 중 오류가 발생했습니다.');
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeNull();
  });

  // TC-MH-6: retry resets error and refetches
  it('retries fetch when retry is called', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockRejectedValueOnce(
      new ApiError(500, 'SCAN_ERROR', '스캔 오류'),
    );

    const { result } = renderHook(() => useMethodologyStatus('proj-retry'));

    await waitFor(() => {
      expect(result.current.error).toBe('스캔 오류');
    });

    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValueOnce(mockEnvelope);

    act(() => {
      result.current.retry();
    });

    await waitFor(() => {
      expect(result.current.data).toEqual(mockEnvelope);
      expect(result.current.error).toBeNull();
    });
    expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(2);
  });

  // TC-MH-8: the runner push leg (the queue-event leg's 55.5 successor)
  it('revalidates on runner:instances-change for its own project only (debounced)', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(mockEnvelope);
    const { result } = renderHook(() => useMethodologyStatus('proj-runner-push'));
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(1);
    const onRunnerChange = socketHandlers.get('runner:instances-change');
    expect(onRunnerChange).toBeDefined();

    // Another project's transition is ignored — no refetch past the debounce.
    act(() => {
      (onRunnerChange as (d: { projectSlug: string }) => void)({ projectSlug: 'someone-else' });
    });
    await new Promise((r) => setTimeout(r, 700));
    expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(1);

    // Own project's transition refetches after the debounce window.
    act(() => {
      (onRunnerChange as (d: { projectSlug: string }) => void)({ projectSlug: 'proj-runner-push' });
    });
    await waitFor(() => {
      expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(2);
    }, { timeout: 2000 });
    expect(methodologyStatusApi.getStatus).toHaveBeenLastCalledWith('proj-runner-push');
  });

  // SR-C v2 #13: another screen's methodology install ends with this broadcast — a read
  // taken while it was copying must not stay on screen until the next turn end.
  it('revalidates when the settings of its project change on another screen', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(mockEnvelope);
    const { result } = renderHook(() => useMethodologyStatus('proj-settings-push'));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const onSettings = socketHandlers.get('project:settings-changed') as ((d: { projectSlug: string }) => void) | undefined;
    expect(onSettings).toBeDefined();

    act(() => onSettings!({ projectSlug: 'someone-else' }));
    await new Promise((r) => setTimeout(r, 700));
    expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(1);

    act(() => onSettings!({ projectSlug: 'proj-settings-push' }));
    await waitFor(() => expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  // SR-C v2 #14: the markers changed outside Hammoc (git checkout) — the status read
  // resolves the new methodology, and the list the overview routes on follows it.
  it('re-reads the project list entry when the status resolves another methodology', async () => {
    useProjectStore.setState({
      projects: [{ projectSlug: 'proj-reconcile', originalPath: '/p', sessionCount: 0, lastModified: '', isBmadProject: true, methodology: 'bmad' }],
    } as never);
    const list = vi.spyOn(projectsApi, 'list').mockResolvedValue({
      projects: [{ projectSlug: 'proj-reconcile', originalPath: '/p', sessionCount: 0, lastModified: '', isBmadProject: false, methodology: 'grovespec' }],
    } as never);
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue({ methodology: 'grovespec', status: null } as never);

    renderHook(() => useMethodologyStatus('proj-reconcile'));

    await waitFor(() => expect(useProjectStore.getState().projects[0].methodology).toBe('grovespec'));
    expect(list).toHaveBeenCalledTimes(1);
    list.mockRestore();
  });

  // TC-MH-7: undefined slug skips fetch
  it('skips fetch when projectSlug is undefined', () => {
    const { result } = renderHook(() => useMethodologyStatus(undefined));

    expect(methodologyStatusApi.getStatus).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeNull();
  });
});

describe('useMethodologyStatus visible polling', () => {
  let visibility: DocumentVisibilityState;
  const statusApi = vi.mocked(methodologyStatusApi.getStatus);
  const newerEnvelope: MethodologyStatusEnvelope = {
    ...mockEnvelope,
    status: { ...bmadStatus, auxiliaryDocuments: [] },
  };

  function grovespecEnvelope(state: 'absent' | 'armed' | 'empty'): MethodologyStatusEnvelope<GrovespecStatusResponse> {
    const candidates = state === 'armed'
      ? [{ node: 'TASK-2', from: 'TASK-1', need: 'Changed token contract', declared: '2026-10-04T00:00:00Z', closed: '', verdict: '' }]
      : [];
    return {
      methodology: 'grovespec',
      status: {
        formatVersion: { state: 'supported', declared: '1' },
        config: { paths: {
          brief: 'docs/brief.md', tree: 'docs/tree.md', conventions: 'docs/conventions.md',
          tasks: 'docs/tasks', ref: 'docs/ref', findings: 'docs/findings.md',
          restructuring: 'docs/restructuring.md', review: '.grovespec/review',
        } },
        tree: ['TASK-1', 'TASK-2'].map((id) => ({ id, name: id, status: 'done', blockedBy: [], children: [] })),
        derived: {
          statusCounts: { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 2 },
          progress: { done: 2, total: 2 }, nodeCount: 2, maxDepth: 1,
          actionableIds: [], confirmGateIds: [], escalated: [],
        },
        reviews: [],
        specDocs: {
          brief: { exists: true, path: 'docs/brief.md' }, tree: { exists: true, path: 'docs/tree.md' },
          conventions: { exists: true, path: 'docs/conventions.md' },
          ref: { exists: false, path: 'docs/ref', fileCount: 0 },
          findings: { exists: false, path: 'docs/findings.md' },
          restructuring: { exists: false, path: 'docs/restructuring.md' }, taskFileCount: 2,
        },
        recheck: { state, path: '.grovespec/candidates.yaml', open: candidates, armed: candidates, waiting: [], broken: null },
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    statusApi.mockReset().mockResolvedValue(mockEnvelope);
    socketHandlers.clear();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  function setVisibility(value: DocumentVisibilityState) {
    act(() => {
      visibility = value;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  it('preserves the non-polling default for other methodologies', async () => {
    renderHook(() => useMethodologyStatus('poll-default'));
    await act(async () => {});
    await advance(20_000);
    setVisibility('hidden');
    setVisibility('visible');
    await act(async () => {});
    expect(statusApi).toHaveBeenCalledTimes(1);
  });

  it('rereads newly created and closed candidate ledgers without a file or runner event', async () => {
    const absent = grovespecEnvelope('absent');
    const armed = grovespecEnvelope('armed');
    const empty = grovespecEnvelope('empty');
    statusApi.mockResolvedValueOnce(absent).mockResolvedValue(armed);
    const { result } = renderHook(() => useMethodologyStatus('poll-disk', { pollIntervalMs: 5000 }));
    await act(async () => {});
    expect(result.current.status).toEqual(absent.status);

    // The polling boundary does not rely on change notifications: first file
    // creation, external writes, and app writes all become visible on a read.
    await advance(4999);
    expect(statusApi).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(result.current.data).toEqual(armed);
    statusApi.mockResolvedValue(empty);
    await advance(5000);
    expect(result.current.data).toEqual(empty);
    expect(statusApi).toHaveBeenCalledTimes(3);
  });

  it('stops while hidden and revalidates immediately on becoming visible', async () => {
    const { result } = renderHook(() => useMethodologyStatus('poll-visibility', { pollIntervalMs: 5000 }));
    await act(async () => {});
    await advance(2000);
    setVisibility('hidden');
    await advance(20_000);
    expect(statusApi).toHaveBeenCalledTimes(1);
    statusApi.mockResolvedValue(newerEnvelope);
    setVisibility('visible');
    await act(async () => {});
    expect(statusApi).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual(newerEnvelope);
    await advance(5000);
    expect(statusApi).toHaveBeenCalledTimes(3);
  });

  it('coalesces retry and push signals during a slow request without overlapping scans', async () => {
    let resolveFirst!: (value: MethodologyStatusEnvelope) => void;
    statusApi.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
    const { result } = renderHook(() => useMethodologyStatus('poll-inflight', { pollIntervalMs: 5000 }));
    await advance(15_000);
    expect(statusApi).toHaveBeenCalledTimes(1);
    act(() => {
      result.current.retry();
      result.current.retry();
      (socketHandlers.get('runner:instances-change') as (data: { projectSlug: string }) => void)(
        { projectSlug: 'poll-inflight' },
      );
    });
    await advance(500);
    expect(statusApi).toHaveBeenCalledTimes(1);
    await act(async () => { resolveFirst(mockEnvelope); });
    expect(statusApi).toHaveBeenCalledTimes(2);
    await advance(4999);
    expect(statusApi).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(statusApi).toHaveBeenCalledTimes(3);
  });

  it('a periodic poll is silent and an unchanged answer keeps the same object on screen', async () => {
    const { result } = renderHook(() => useMethodologyStatus('poll-silent', { pollIntervalMs: 5000 }));
    await act(async () => {});
    const first = result.current.data;
    const refreshingSeen: boolean[] = [];
    let resolvePoll!: (value: MethodologyStatusEnvelope) => void;
    statusApi.mockReturnValueOnce(new Promise((resolve) => { resolvePoll = resolve; }));
    await advance(5000);
    expect(statusApi).toHaveBeenCalledTimes(2);
    refreshingSeen.push(result.current.isRefreshing, result.current.isLoading);
    // Same content in a new object (as from the network).
    await act(async () => { resolvePoll(JSON.parse(JSON.stringify(mockEnvelope))); });
    expect(refreshingSeen).toEqual([false, false]);
    expect(result.current.data).toBe(first);
    expect(result.current.isRefreshing).toBe(false);
  });

  it('a change signal during a silent poll shows refreshing until the follow-up read lands', async () => {
    const { result } = renderHook(() => useMethodologyStatus('poll-signal', { pollIntervalMs: 5000 }));
    await act(async () => {});
    let resolvePoll!: (value: MethodologyStatusEnvelope) => void;
    statusApi.mockReturnValueOnce(new Promise((resolve) => { resolvePoll = resolve; }));
    await advance(5000);
    expect(result.current.isRefreshing).toBe(false);
    act(() => {
      (socketHandlers.get('runner:instances-change') as (data: { projectSlug: string }) => void)(
        { projectSlug: 'poll-signal' },
      );
    });
    await advance(500);
    expect(result.current.isRefreshing).toBe(true);
    let resolveFollowUp!: (value: MethodologyStatusEnvelope) => void;
    statusApi.mockReturnValueOnce(new Promise((resolve) => { resolveFollowUp = resolve; }));
    await act(async () => { resolvePoll(mockEnvelope); });
    expect(statusApi).toHaveBeenCalledTimes(3);
    expect(result.current.isRefreshing).toBe(true);
    await act(async () => { resolveFollowUp(newerEnvelope); });
    expect(result.current.isRefreshing).toBe(false);
    expect(result.current.data).toEqual(newerEnvelope);
  });

  it('keeps stale data and the failure visible until a later read succeeds', async () => {
    const { result } = renderHook(() => useMethodologyStatus('poll-recovery', { pollIntervalMs: 5000 }));
    await act(async () => {});
    statusApi.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Temporary scan failure'));
    await advance(5000);
    expect(result.current.data).toEqual(mockEnvelope);
    expect(result.current.error).toBe('Temporary scan failure');
    expect(result.current.isRefreshing).toBe(false);

    let resolveRecovery!: (value: MethodologyStatusEnvelope) => void;
    statusApi.mockReturnValueOnce(new Promise((resolve) => { resolveRecovery = resolve; }));
    await advance(5000);
    // The retry is a periodic poll: silent, the stale state stays as it was.
    expect(statusApi).toHaveBeenCalledTimes(3);
    expect(result.current.isRefreshing).toBe(false);
    expect(result.current.data).toEqual(mockEnvelope);
    expect(result.current.error).toBe('Temporary scan failure');
    await act(async () => { resolveRecovery(newerEnvelope); });
    expect(result.current.data).toEqual(newerEnvelope);
    expect(result.current.error).toBeNull();
  });

  it('cleans up polling, visibility and pending push work on unmount', async () => {
    const { unmount } = renderHook(() => useMethodologyStatus('poll-unmount', { pollIntervalMs: 5000 }));
    await act(async () => {});
    act(() => {
      (socketHandlers.get('runner:instances-change') as (data: { projectSlug: string }) => void)(
        { projectSlug: 'poll-unmount' },
      );
    });
    unmount();
    setVisibility('hidden');
    setVisibility('visible');
    await advance(20_000);
    expect(statusApi).toHaveBeenCalledTimes(1);
  });

  it('does not let an old project response or timer replace the current project', async () => {
    let resolveOld!: (value: MethodologyStatusEnvelope) => void;
    statusApi.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    const { result, rerender } = renderHook(
      ({ slug }) => useMethodologyStatus(slug, { pollIntervalMs: 5000 }),
      { initialProps: { slug: 'poll-old-project' } },
    );
    statusApi.mockResolvedValue(newerEnvelope);
    rerender({ slug: 'poll-new-project' });
    await act(async () => {});
    await act(async () => { resolveOld(mockEnvelope); });
    expect(result.current.data).toEqual(newerEnvelope);
    await advance(5000);
    expect(statusApi).toHaveBeenCalledTimes(3);
    expect(statusApi).toHaveBeenLastCalledWith('poll-new-project');
  });
});
