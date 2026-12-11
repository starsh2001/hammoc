/**
 * Story BS-35: the project store's relocation state — socket events build the run
 * records, refresh the list, and announce the outcome of a move this browser started
 * (unless the dialog is showing it); a response that arrives after the events still
 * announces once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    list: vi.fn(async () => ({ projects: [] })),
    relocate: vi.fn(),
    undoRelocation: vi.fn(),
    relocations: vi.fn(async () => ({ relocations: [] })),
    forgetRelocationBackup: vi.fn(),
    relocatePlan: vi.fn(),
  },
}));
vi.mock('../../hooks/useSlashCommands', () => ({ invalidateSlashCommandsCache: vi.fn(), SLASH_COMMANDS_CHANGED_EVENT: 'x' }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../services/socket', () => {
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const socket = {
    on: (e: string, cb: (p: unknown) => void) => {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e)!.add(cb);
    },
    off: (e: string, cb: (p: unknown) => void) => listeners.get(e)?.delete(cb),
    __trigger: (e: string, p: unknown) => listeners.get(e)?.forEach((cb) => cb(p)),
  };
  return { getSocket: () => socket };
});

import { toast } from 'sonner';
import { useProjectStore } from '../projectStore';
import { projectsApi } from '../../services/api/projects';
import { getSocket } from '../../services/socket';

const socket = getSocket() as unknown as { __trigger: (e: string, p: unknown) => void };

const relocated = {
  relocationId: 'r1', kind: 'apply', fromSlug: 'a', toSlug: 'b', fromPath: '/a', toPath: '/b', journalId: 'j1', backupBytes: 1, warnings: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  useProjectStore.setState({ relocationRuns: {}, watchedRelocationId: null, relocatedLog: [], unfinishedRelocations: [] } as never);
});

describe('project store × relocation', () => {
  it('builds run state from the events and refreshes the list and the unfinished banner', () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    socket.__trigger('project:relocation-progress', { relocationId: 'r1', kind: 'apply', projectSlug: 'a', step: 1, total: 3, label: 'move' });
    expect(useProjectStore.getState().relocationRuns.r1).toMatchObject({ status: 'running', progress: { step: 1, total: 3 } });
    socket.__trigger('project:relocated', relocated);
    const s = useProjectStore.getState();
    expect(s.relocationRuns.r1).toMatchObject({ status: 'succeeded', result: { toSlug: 'b' } });
    expect(s.relocatedLog.map((e) => e.relocationId)).toEqual(['r1']);
    expect(projectsApi.list).toHaveBeenCalled();
    expect(projectsApi.relocations).toHaveBeenCalledWith({ state: 'unfinished' });
    expect(toast.success).not.toHaveBeenCalled(); // not started here
    off();
  });

  it('announces a move started here — once, even when the events beat the response', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.relocate).mockImplementationOnce(async () => {
      socket.__trigger('project:relocated', relocated); // finished before the response
      return { started: true, relocationId: 'r1' };
    });
    await useProjectStore.getState().applyRelocation('a', '/b');
    expect(toast.success).toHaveBeenCalledTimes(1);
    off();
  });

  it('stays quiet while the dialog watches the run, and toasts failures otherwise', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.relocate).mockResolvedValue({ started: true, relocationId: 'r1' });
    await useProjectStore.getState().applyRelocation('a', '/b');
    useProjectStore.getState().setWatchedRelocation('r1');
    socket.__trigger('project:relocated', relocated);
    expect(toast.success).not.toHaveBeenCalled();

    vi.mocked(projectsApi.relocate).mockResolvedValue({ started: true, relocationId: 'r2' });
    await useProjectStore.getState().applyRelocation('a', '/c');
    socket.__trigger('project:relocation-failed', { relocationId: 'r2', kind: 'apply', projectSlug: 'a', code: 'SOURCE_BUSY', message: 'x', rollbackIncomplete: false });
    expect(toast.error).toHaveBeenCalledTimes(1);
    off();
  });
});

describe('RU-09.2.1 v2 #35: a run that finishes before its start response is not toasted over the dialog showing it', () => {
  const failed = { relocationId: 'r1', kind: 'apply', projectSlug: 'a', code: 'APPLY_FAILED', message: 'FIFO', rollbackIncomplete: false };

  it('a failed move, finished before the response, with the dialog up: no toast, the run is watched', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.relocate).mockImplementationOnce(async () => {
      socket.__trigger('project:relocation-failed', failed);
      return { started: true, relocationId: 'r1' };
    });
    await useProjectStore.getState().applyRelocation('a', '/b', false, () => true);
    expect(toast.error).not.toHaveBeenCalled();
    expect(useProjectStore.getState().watchedRelocationId).toBe('r1');
    off();
  });

  it('the same order with the dialog gone (or no screen) still toasts once', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.relocate).mockImplementationOnce(async () => {
      socket.__trigger('project:relocation-failed', failed);
      return { started: true, relocationId: 'r1' };
    });
    await useProjectStore.getState().applyRelocation('a', '/b', false, () => false);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().watchedRelocationId).toBeNull();

    vi.mocked(projectsApi.undoRelocation).mockImplementationOnce(async () => {
      socket.__trigger('project:relocation-failed', { ...failed, relocationId: 'u0', kind: 'undo' });
      return { started: true, relocationId: 'u0' };
    });
    await useProjectStore.getState().undoRelocation('j1', 'a');
    expect(toast.error).toHaveBeenCalledTimes(2);
    off();
  });

  it('an undo finished before its response, with the dialog up: no toast', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.undoRelocation).mockImplementationOnce(async () => {
      socket.__trigger('project:relocation-failed', { ...failed, relocationId: 'u1', kind: 'undo' });
      return { started: true, relocationId: 'u1' };
    });
    await useProjectStore.getState().undoRelocation('j1', 'a', () => true);
    expect(toast.error).not.toHaveBeenCalled();
    expect(useProjectStore.getState().watchedRelocationId).toBe('u1');
    off();
  });

  it('a successful move finished before the response, with the dialog up: no toast', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.relocate).mockImplementationOnce(async () => {
      socket.__trigger('project:relocated', relocated);
      return { started: true, relocationId: 'r1' };
    });
    await useProjectStore.getState().applyRelocation('a', '/b', false, () => true);
    expect(toast.success).not.toHaveBeenCalled();
    off();
  });
});

describe('RU-09.2.1 v2 #23: the failure toast draws a generic failure code in the user language', () => {
  beforeEach(() => vi.mocked(toast.error).mockClear());

  it('keeps the tool text as the detail of a generic apply failure', async () => {
    const off = useProjectStore.getState().subscribeRelocationEvents();
    vi.mocked(projectsApi.relocate).mockResolvedValue({ started: true, relocationId: 'r23' });
    await useProjectStore.getState().applyRelocation('a', '/b');
    const raw = 'ENOTEMPTY: directory not empty, rename x. All completed steps were rolled back.';
    socket.__trigger('project:relocation-failed', { relocationId: 'r23', kind: 'apply', projectSlug: 'a', code: 'APPLY_FAILED', message: raw, rollbackIncomplete: false });
    expect(toast.error).toHaveBeenCalledTimes(1);
    const text = String(vi.mocked(toast.error).mock.calls[0][0]);
    expect(text).toContain('옮기는 중 파일 작업이 실패했습니다');
    expect(text).toContain(raw);
    off();
  });
});
