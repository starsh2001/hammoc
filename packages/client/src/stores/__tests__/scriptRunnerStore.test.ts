/**
 * Story 54.3 Task 8.9 — the hub store: list/detail loading, the superseded-
 * response guard, the project-switch reset, and the 404 detail error.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RunnerInstanceListResponse } from '@hammoc/shared';

const api = vi.hoisted(() => ({
  listInstances: vi.fn(),
  lastLogs: vi.fn(),
  getInstance: vi.fn(),
  listScripts: vi.fn(),
}));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));

import { LAST_LOGS_TIMEOUT_MS, useScriptRunnerStore } from '../scriptRunnerStore';
import { ApiError } from '../../services/api/client';

const listOf = (ids: string[]): RunnerInstanceListResponse => ({
  instances: ids.map((id) => ({ instanceId: id, scriptName: null, displayName: id, createdAt: '2026-09-27T00:00:00Z', state: 'running' })),
  restoreFailures: [],
  isolation: { available: true },
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('scriptRunnerStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
  });

  it('a superseded list response never lands over a newer one', async () => {
    const slow = deferred<RunnerInstanceListResponse>();
    api.listInstances.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(listOf(['new']));
    const first = useScriptRunnerStore.getState().fetchList('p');
    await useScriptRunnerStore.getState().fetchList('p');
    slow.resolve(listOf(['old']));
    await first;
    expect(useScriptRunnerStore.getState().list?.instances.map((r) => r.instanceId)).toEqual(['new']);
  });

  it('fetchLastLogs merges the lines into the rows — and yields to a list fetch that started meanwhile', async () => {
    api.listInstances.mockResolvedValueOnce(listOf(['a', 'b']));
    await useScriptRunnerStore.getState().fetchList('p');
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'story 1/3', gone: 'x' } });
    await useScriptRunnerStore.getState().fetchLastLogs('p');
    expect(useScriptRunnerStore.getState().list?.instances.map((r) => r.lastLog)).toEqual(['story 1/3', undefined]);

    // A list fetch begins while the log poll is in flight: the poll's (older) lines are dropped.
    const logs = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(logs.promise);
    const poll = useScriptRunnerStore.getState().fetchLastLogs('p');
    const fresh = listOf(['a', 'b']);
    fresh.instances[0].lastLog = 'story 3/3';
    api.listInstances.mockResolvedValueOnce(fresh);
    await useScriptRunnerStore.getState().fetchList('p');
    logs.resolve({ lastLogs: { a: 'story 2/3' } });
    await poll;
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 3/3');

    // A slow answer (longer than the poll cadence): the next tick is skipped
    // rather than stacked, and the slow answer still lands.
    const slow = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(slow.promise);
    const callsBefore = api.lastLogs.mock.calls.length;
    const first = useScriptRunnerStore.getState().fetchLastLogs('p');
    await useScriptRunnerStore.getState().fetchLastLogs('p');
    expect(api.lastLogs.mock.calls.length).toBe(callsBefore + 1);
    slow.resolve({ lastLogs: { a: 'story 5/5' } });
    await first;
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 5/5');

    // A line the server no longer has (a resume dropped it) leaves the row.
    api.lastLogs.mockResolvedValueOnce({ lastLogs: {} });
    await useScriptRunnerStore.getState().fetchLastLogs('p');
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBeUndefined();
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'story 5/5' } });
    await useScriptRunnerStore.getState().fetchLastLogs('p');

    // A hanging poll of the PREVIOUS project never blocks the new project's polls.
    const hanging = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(hanging.promise);
    const stuck = useScriptRunnerStore.getState().fetchLastLogs('p');
    api.listInstances.mockResolvedValueOnce(listOf(['q1']));
    await useScriptRunnerStore.getState().fetchList('q');
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { q1: 'q step 1' } });
    await useScriptRunnerStore.getState().fetchLastLogs('q');
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('q step 1');
    hanging.resolve({ lastLogs: { a: 'late' } });
    await stuck;
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('q step 1');
    api.listInstances.mockResolvedValueOnce(listOf(['a', 'b']));
    await useScriptRunnerStore.getState().fetchList('p');
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'story 5/5' } });
    await useScriptRunnerStore.getState().fetchLastLogs('p');

    // A poll that started while a list fetch was in flight is older than the
    // list's answer — it must not overwrite the line the list carried.
    const slowList = deferred<RunnerInstanceListResponse>();
    api.listInstances.mockReturnValueOnce(slowList.promise);
    const listFetch = useScriptRunnerStore.getState().fetchList('p');
    const stalePoll = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(stalePoll.promise);
    const pollDuringList = useScriptRunnerStore.getState().fetchLastLogs('p');
    const withLog = listOf(['a', 'b']);
    withLog.instances[0].lastLog = 'step 2';
    slowList.resolve(withLog);
    await listFetch;
    stalePoll.resolve({ lastLogs: { a: 'step 1' } });
    await pollDuringList;
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('step 2');
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'story 5/5' } });
    await useScriptRunnerStore.getState().fetchLastLogs('p');

    // A → B → A round trip while A's first request hangs: the old answer is
    // dropped and its completion does not unlock a second concurrent poll.
    const oldA = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(oldA.promise);
    const oldPoll = useScriptRunnerStore.getState().fetchLastLogs('p');
    api.listInstances.mockResolvedValueOnce(listOf(['q1']));
    await useScriptRunnerStore.getState().fetchList('q');
    api.listInstances.mockResolvedValueOnce(listOf(['a', 'b']));
    await useScriptRunnerStore.getState().fetchList('p');
    const newA = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(newA.promise);
    const callsAtRoundTrip = api.lastLogs.mock.calls.length;
    const newPoll = useScriptRunnerStore.getState().fetchLastLogs('p');
    expect(api.lastLogs.mock.calls.length).toBe(callsAtRoundTrip + 1); // the hung request no longer blocks
    oldA.resolve({ lastLogs: { a: 'story 2/5' } });
    await oldPoll;
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBeUndefined();
    const before = api.lastLogs.mock.calls.length;
    await useScriptRunnerStore.getState().fetchLastLogs('p'); // still one in flight → skipped
    expect(api.lastLogs.mock.calls.length).toBe(before);
    newA.resolve({ lastLogs: { a: 'story 3/5' } });
    await newPoll;
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 3/5');
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'story 5/5' } });
    await useScriptRunnerStore.getState().fetchLastLogs('p');

    // A failed poll changes nothing.
    api.lastLogs.mockRejectedValueOnce(new Error('blip'));
    await useScriptRunnerStore.getState().fetchLastLogs('p');
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 5/5');
    expect(useScriptRunnerStore.getState().listError).toBeNull();
  });

  it('a poll that never answers is abandoned at the deadline and releases the lock', async () => {
    vi.useFakeTimers();
    try {
      api.listInstances.mockResolvedValueOnce(listOf(['a']));
      await useScriptRunnerStore.getState().fetchList('p');
      // Honors the abort signal like the real client — rejects when aborted.
      api.lastLogs.mockImplementationOnce(
        (_slug: string, o?: { signal?: AbortSignal }) =>
          new Promise((_, reject) => o?.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      );
      const hung = useScriptRunnerStore.getState().fetchLastLogs('p');
      await useScriptRunnerStore.getState().fetchLastLogs('p');
      expect(api.lastLogs).toHaveBeenCalledTimes(1); // locked while the first hangs
      await vi.advanceTimersByTimeAsync(LAST_LOGS_TIMEOUT_MS);
      await hung;
      api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'after' } });
      await useScriptRunnerStore.getState().fetchLastLogs('p');
      expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('after');
    } finally {
      vi.useRealTimers();
    }
  });

  it('switching project clears the previous project state', async () => {
    api.listInstances.mockResolvedValueOnce(listOf(['a']));
    await useScriptRunnerStore.getState().fetchList('p1');
    const pending = deferred<RunnerInstanceListResponse>();
    api.listInstances.mockReturnValueOnce(pending.promise);
    const next = useScriptRunnerStore.getState().fetchList('p2');
    expect(useScriptRunnerStore.getState().list).toBeNull();
    expect(useScriptRunnerStore.getState().projectSlug).toBe('p2');
    pending.resolve(listOf(['b']));
    await next;
    expect(useScriptRunnerStore.getState().list?.instances[0].instanceId).toBe('b');
  });

  it('#31: a list read that 404s (project gone) drops the held list; any other failure keeps it', async () => {
    api.listInstances.mockResolvedValueOnce(listOf(['a']));
    await useScriptRunnerStore.getState().fetchList('p');
    api.listInstances.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
    await useScriptRunnerStore.getState().fetchList('p');
    expect(useScriptRunnerStore.getState().list?.instances[0].instanceId).toBe('a');
    expect(useScriptRunnerStore.getState().listError?.status).toBe(500);
    api.listInstances.mockRejectedValueOnce(new ApiError(404, 'PROJECT_NOT_FOUND', 'Project not found: p'));
    await useScriptRunnerStore.getState().fetchList('p');
    expect(useScriptRunnerStore.getState().list).toBeNull();
    expect(useScriptRunnerStore.getState().listError).toEqual({ status: 404, message: 'Project not found: p' });
  });

  it('a 404 detail keeps its status for the not-found notice', async () => {
    api.getInstance.mockRejectedValueOnce(new ApiError(404, 'RUNNER_INSTANCE_NOT_FOUND', 'nope'));
    await useScriptRunnerStore.getState().fetchDetail('p', 'ghost');
    const s = useScriptRunnerStore.getState();
    expect(s.detailId).toBe('ghost');
    expect(s.detail).toBeNull();
    expect(s.detailError).toEqual({ status: 404, message: 'nope' });
  });

  it('a stale detail response for a previous instance is dropped', async () => {
    const slow = deferred<unknown>();
    api.getInstance.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ instance: { instanceId: 'b' } });
    const first = useScriptRunnerStore.getState().fetchDetail('p', 'a');
    await useScriptRunnerStore.getState().fetchDetail('p', 'b');
    slow.resolve({ instance: { instanceId: 'a' } });
    await first;
    expect(useScriptRunnerStore.getState().detail?.instance.instanceId).toBe('b');
  });
});

/** RU-15 #2 — a transient REFETCH failure must not tear down a detail the
 * user is looking at (it unmounted the page body — edit buffers with it —
 * and stopped the live poll). Only a 404 (the instance is gone) or a failure
 * with nothing loaded yet clears. */
describe('RU-15 #2 — detail retention across a transient refetch failure', () => {
  const DETAIL = { instance: { instanceId: 'i1', state: 'running' } };
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
  });

  it('keeps the last good detail on a transient failure — flagged stale, cleared on the next success', async () => {
    api.getInstance.mockResolvedValueOnce(DETAIL);
    await useScriptRunnerStore.getState().fetchDetail('p', 'i1');
    api.getInstance.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
    await useScriptRunnerStore.getState().fetchDetail('p', 'i1');
    expect(useScriptRunnerStore.getState().detail).toBe(DETAIL);
    expect(useScriptRunnerStore.getState().detailError).toBeNull();
    // 2nd pass #4: a persistent failure must not masquerade as live data
    expect(useScriptRunnerStore.getState().detailRefreshError?.status).toBe(500);
    api.getInstance.mockResolvedValueOnce(DETAIL);
    await useScriptRunnerStore.getState().fetchDetail('p', 'i1');
    expect(useScriptRunnerStore.getState().detailRefreshError).toBeNull();
  });

  it('a 404 still clears — the instance is actually gone (retention)', async () => {
    api.getInstance.mockResolvedValueOnce(DETAIL);
    await useScriptRunnerStore.getState().fetchDetail('p', 'i1');
    api.getInstance.mockRejectedValueOnce(new ApiError(404, 'RUNNER_INSTANCE_NOT_FOUND', 'gone'));
    await useScriptRunnerStore.getState().fetchDetail('p', 'i1');
    expect(useScriptRunnerStore.getState().detail).toBeNull();
    expect(useScriptRunnerStore.getState().detailError?.status).toBe(404);
  });

  it('a failure for ANOTHER instance never retains the previous instance detail', async () => {
    api.getInstance.mockResolvedValueOnce(DETAIL);
    await useScriptRunnerStore.getState().fetchDetail('p', 'i1');
    api.getInstance.mockRejectedValueOnce(new ApiError(500, 'X', 'boom'));
    await useScriptRunnerStore.getState().fetchDetail('p', 'i2');
    expect(useScriptRunnerStore.getState().detailId).toBe('i2');
    expect(useScriptRunnerStore.getState().detail).toBeNull();
    expect(useScriptRunnerStore.getState().detailError?.status).toBe(500);
  });
});

describe('scriptRunnerStore — RU-15.2 v2 verdict findings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
  });

  it('#9: a list answer older than a log read that landed during it is followed by a fresh log read', async () => {
    api.listInstances.mockResolvedValueOnce(listOf(['a']));
    await useScriptRunnerStore.getState().fetchList('p');
    // The list read L1 starts; a log read R1 (newer line X) lands first.
    const slowList = deferred<RunnerInstanceListResponse>();
    api.listInstances.mockReturnValueOnce(slowList.promise);
    const listFetch = useScriptRunnerStore.getState().fetchList('p');
    api.lastLogs.mockResolvedValueOnce({ lastLogs: { a: 'story 3/5' } });
    await useScriptRunnerStore.getState().fetchLastLogs('p');
    expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 3/5');
    // L1 answers with the server's state from BEFORE X.
    const older = listOf(['a']);
    older.instances[0].lastLog = 'story 2/5';
    const followUp = deferred<{ lastLogs: Record<string, string> }>();
    api.lastLogs.mockReturnValueOnce(followUp.promise);
    slowList.resolve(older);
    await listFetch;
    expect(api.lastLogs).toHaveBeenCalledTimes(2); // asked again, after L1 landed
    followUp.resolve({ lastLogs: { a: 'story 3/5' } });
    await vi.waitFor(() => expect(useScriptRunnerStore.getState().list?.instances[0].lastLog).toBe('story 3/5'));
  });

  it('#9: a list fetch no log read raced asks for no extra log read', async () => {
    api.listInstances.mockResolvedValueOnce(listOf(['a']));
    await useScriptRunnerStore.getState().fetchList('p');
    api.listInstances.mockResolvedValueOnce(listOf(['a']));
    await useScriptRunnerStore.getState().fetchList('p');
    expect(api.lastLogs).not.toHaveBeenCalled();
  });

  it('#2: a script-library read of a project the store no longer holds neither lands nor supersedes', async () => {
    api.listInstances.mockResolvedValue(listOf([]));
    await useScriptRunnerStore.getState().fetchList('a');
    const lateA = deferred<{ scripts: unknown[] }>();
    api.listScripts.mockReturnValueOnce(lateA.promise);
    const aRead = useScriptRunnerStore.getState().fetchScripts('a');
    await useScriptRunnerStore.getState().fetchList('b');
    const bRead = deferred<{ scripts: unknown[] }>();
    api.listScripts.mockReturnValueOnce(bRead.promise);
    const bFetch = useScriptRunnerStore.getState().fetchScripts('b');
    // The previous project's late callback asks again — no request, no takeover.
    await useScriptRunnerStore.getState().fetchScripts('a');
    expect(api.listScripts).toHaveBeenCalledTimes(2);
    bRead.resolve({ scripts: [{ name: 'b-script', size: 1, mtime: '', params: {} }] });
    await bFetch;
    lateA.resolve({ scripts: [{ name: 'a-script', size: 1, mtime: '', params: {} }] });
    await aRead;
    expect(useScriptRunnerStore.getState().scripts?.map((s) => s.name)).toEqual(['b-script']);
    expect(useScriptRunnerStore.getState().projectSlug).toBe('b');
  });
});
