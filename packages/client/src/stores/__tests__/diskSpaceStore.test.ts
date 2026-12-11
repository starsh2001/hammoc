/**
 * The app-wide disk-space feed (2026-10-11): it reads the status on start
 * and on every reconnect, takes the server's pushes as they come (a push
 * beats a read still in flight), keeps the last status when a read fails,
 * and forgets a closed warning once it is gone.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DiskSpaceStatus, DiskSpaceVolume } from '@hammoc/shared';

const api = vi.hoisted(() => ({ getStatus: vi.fn() }));
vi.mock('../../services/api/diskSpace', () => ({ diskSpaceApi: api }));

const handlers = vi.hoisted(() => new Map<string, Set<(payload?: unknown) => void>>());
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, handler: (payload?: unknown) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    },
    off: (event: string, handler: (payload?: unknown) => void) => handlers.get(event)?.delete(handler),
  }),
}));

import { diskWarningKey, useDiskSpaceStore } from '../diskSpaceStore';

const DISMISSED_KEY = 'hammoc.diskSpaceDismissed';
const GB = 1024 ** 3;

const volume = (level: DiskSpaceVolume['level'], since: string): DiskSpaceVolume => ({
  mount: 'C:\\',
  freeBytes: level === 'critical' ? 0.1 * GB : 1.5 * GB,
  totalBytes: 931 * GB,
  level,
  thresholdBytes: level === 'critical' ? 0.5 * GB : 2 * GB,
  since,
});
const status = (volumes: DiskSpaceVolume[]): DiskSpaceStatus => ({ volumes, warnBytes: 2 * GB, criticalBytes: 0.5 * GB });

const emit = (event: string, payload?: unknown) => handlers.get(event)?.forEach((handler) => handler(payload));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('diskSpaceStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    localStorage.clear();
    useDiskSpaceStore.setState({ status: null, dismissed: [] });
  });

  it('reads at once, takes pushes, reads again on reconnect, and cleans up', async () => {
    api.getStatus.mockResolvedValue(status([]));
    const unsubscribe = useDiskSpaceStore.getState().subscribe();
    await vi.waitFor(() => expect(useDiskSpaceStore.getState().status).toEqual(status([])));

    const low = status([volume('low', 't1')]);
    emit('disk:space-change', low);
    expect(useDiskSpaceStore.getState().status).toEqual(low);

    emit('connect');
    expect(api.getStatus).toHaveBeenCalledTimes(2);

    unsubscribe();
    emit('disk:space-change', status([]));
    expect(useDiskSpaceStore.getState().status).toEqual(low);
  });

  it('a push beats a read still in flight; a failed read keeps the last status', async () => {
    const slow = deferred<DiskSpaceStatus>();
    api.getStatus.mockReturnValueOnce(slow.promise);
    useDiskSpaceStore.getState().subscribe();
    const critical = status([volume('critical', 't2')]);
    emit('disk:space-change', critical);
    slow.resolve(status([]));
    await slow.promise;
    await Promise.resolve();
    expect(useDiskSpaceStore.getState().status).toEqual(critical);

    api.getStatus.mockRejectedValueOnce(new Error('offline'));
    await useDiskSpaceStore.getState().fetch();
    expect(useDiskSpaceStore.getState().status).toEqual(critical);
  });

  it('a closed warning stays closed until it is gone; then its key is dropped', () => {
    const low = volume('low', 't1');
    useDiskSpaceStore.getState().apply(status([low]));
    useDiskSpaceStore.getState().dismiss([low]);
    expect(JSON.parse(localStorage.getItem(DISMISSED_KEY)!)).toEqual([diskWarningKey(low)]);

    useDiskSpaceStore.getState().apply(status([low]));
    expect(useDiskSpaceStore.getState().dismissed).toEqual([diskWarningKey(low)]);

    useDiskSpaceStore.getState().apply(status([volume('critical', 't2')]));
    expect(useDiskSpaceStore.getState().dismissed).toEqual([]);
    expect(JSON.parse(localStorage.getItem(DISMISSED_KEY)!)).toEqual([]);
  });
});
