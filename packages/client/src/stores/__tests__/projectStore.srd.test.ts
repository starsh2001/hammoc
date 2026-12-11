/**
 * SR-D v2 — what the project store missed while the socket was down.
 *
 * #15 a relocation that finished meanwhile is caught up on reconnect: its run state, the
 *     list refresh and the address rewrite all follow, as if the event had arrived live —
 *     also when the socket was connected before the subscription started; when the starting
 *     position could not be read (signed out), the next connect only takes the baseline;
 *     the position outlives a sign-out re-subscription, so a run started here and finished
 *     while signed out settles on sign-in (RU-09.2.1 v2 verify5 new-A)
 * #16 project settings changed meanwhile (pin, hide, methodology) are re-read on reconnect
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    list: vi.fn(async () => ({ projects: [] })),
    relocate: vi.fn(),
    undoRelocation: vi.fn(),
    relocations: vi.fn(async () => ({ relocations: [] })),
    relocationEvents: vi.fn(),
    forgetRelocationBackup: vi.fn(),
    relocatePlan: vi.fn(),
  },
}));
vi.mock('../../hooks/useSlashCommands', () => ({ invalidateSlashCommandsCache: vi.fn(), SLASH_COMMANDS_CHANGED_EVENT: 'x' }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../services/socket', () => {
  const listeners = new Map<string, Set<(p?: unknown) => void>>();
  const socket = {
    on: (e: string, cb: (p?: unknown) => void) => {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e)!.add(cb);
    },
    off: (e: string, cb: (p?: unknown) => void) => listeners.get(e)?.delete(cb),
    __trigger: (e: string, p?: unknown) => listeners.get(e)?.forEach((cb) => cb(p)),
  };
  return { getSocket: () => socket };
});

import { toast } from 'sonner';
import type { ProjectInfo } from '@hammoc/shared';
import { useProjectStore, resetRelocationCursorForTests } from '../projectStore';
import { projectsApi } from '../../services/api/projects';
import { getSocket } from '../../services/socket';

const socket = getSocket() as unknown as { __trigger: (e: string, p?: unknown) => void };
const flush = () => new Promise((r) => setTimeout(r, 0));
const relocationEvents = vi.mocked((projectsApi as unknown as { relocationEvents: (...a: unknown[]) => Promise<unknown> }).relocationEvents);

const relocated = (id: string, fromSlug = 'a', toSlug = 'b') => ({
  relocationId: id, kind: 'apply', fromSlug, toSlug, fromPath: `/${fromSlug}`, toPath: `/${toSlug}`, journalId: `j-${id}`, backupBytes: 1, warnings: [],
});

const project = (slug: string, extra: Partial<ProjectInfo> = {}) =>
  ({ projectSlug: slug, originalPath: `/${slug}`, sessionCount: 0, lastModified: '2026-11-01T00:00:00.000Z', isBmadProject: false, ...extra }) as ProjectInfo;

// Subscriptions a failed assertion left behind would replay into the next test.
const unsubscribers: Array<() => void> = [];
afterEach(() => { unsubscribers.splice(0).forEach((off) => off()); });

beforeEach(() => {
  vi.clearAllMocks();
  relocationEvents.mockReset();
  resetRelocationCursorForTests();
  useProjectStore.setState({
    projects: [], hasListed: false, relocationRuns: {}, watchedRelocationId: null, relocatedLog: [], unfinishedRelocations: [],
  } as never);
});

describe('#15 relocation catch-up on reconnect', () => {
  it('the subscription takes the baseline; a later connect applies what finished meanwhile', async () => {
    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 3, events: [] });
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    await flush();
    expect(relocationEvents).toHaveBeenLastCalledWith(undefined);

    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 4, events: [{ type: 'relocated', event: relocated('r1') }] });
    socket.__trigger('connect');
    await flush();

    expect(relocationEvents).toHaveBeenLastCalledWith({ epoch: 'e1', after: 3 });
    const s = useProjectStore.getState();
    expect(s.relocationRuns.r1).toMatchObject({ status: 'succeeded', result: { toSlug: 'b' } });
    expect(s.relocatedLog.map((e) => e.relocationId)).toEqual(['r1']);
    expect(projectsApi.list).toHaveBeenCalled();
  });

  it('an event already seen live is not applied twice', async () => {
    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 0, events: [] });
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    await flush();
    socket.__trigger('project:relocated', relocated('r1'));

    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 1, events: [{ type: 'relocated', event: relocated('r1') }] });
    socket.__trigger('connect');
    await flush();

    expect(useProjectStore.getState().relocatedLog.map((e) => e.relocationId)).toEqual(['r1']);
  });

  it('a failure of a move started here, missed while offline, settles its run and is announced', async () => {
    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 0, events: [] });
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    await flush();
    useProjectStore.setState({
      relocationRuns: { r2: { relocationId: 'r2', kind: 'apply', projectSlug: 'a', status: 'running', initiatedHere: true } },
    } as never);

    relocationEvents.mockResolvedValueOnce({
      epoch: 'e1', latest: 1,
      events: [{ type: 'failed', event: { relocationId: 'r2', kind: 'apply', projectSlug: 'a', code: 'X', message: 'boom', rollbackIncomplete: false } }],
    });
    socket.__trigger('connect');
    await flush();

    expect(useProjectStore.getState().relocationRuns.r2).toMatchObject({ status: 'failed' });
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('a socket already connected when the subscription starts still gets its first reconnect caught up', async () => {
    // No `connect` reaches the subscription before the socket drops: the app-level effect runs
    // after the socket finished its handshake.
    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 2, events: [] });
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    await flush();

    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 3, events: [{ type: 'relocated', event: relocated('r1') }] });
    socket.__trigger('connect');
    await flush();

    expect(relocationEvents).toHaveBeenLastCalledWith({ epoch: 'e1', after: 2 });
    expect(useProjectStore.getState().relocatedLog.map((e) => e.relocationId)).toEqual(['r1']);
  });

  it('a connect that comes while the starting read is in flight waits for it and reads from there', async () => {
    let release!: (v: unknown) => void;
    relocationEvents.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 5, events: [{ type: 'relocated', event: relocated('r6') }] });
    socket.__trigger('connect');
    await flush();
    expect(relocationEvents).toHaveBeenCalledTimes(1);

    release({ epoch: 'e1', latest: 4, events: [{ type: 'relocated', event: relocated('r-old') }] });
    await flush();

    expect(relocationEvents).toHaveBeenLastCalledWith({ epoch: 'e1', after: 4 });
    expect(useProjectStore.getState().relocatedLog.map((e) => e.relocationId)).toEqual(['r6']);
  });

  it('a starting read that failed leaves no position — the next connect takes the baseline, the one after replays', async () => {
    // verify2 new-1: a tab opened signed out gets a 401 on the starting read. The connect its
    // sign-in brings must not replay the moves the server kept from earlier — they predate the tab.
    relocationEvents.mockRejectedValueOnce(new Error('401'));
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    await flush();

    relocationEvents.mockResolvedValueOnce({
      epoch: 'e1', latest: 2,
      events: [{ type: 'relocated', event: relocated('r1', 'a', 'b') }, { type: 'relocated', event: relocated('r2', 'b', 'a') }],
    });
    socket.__trigger('connect');
    await flush();

    expect(relocationEvents).toHaveBeenLastCalledWith(undefined);
    let s = useProjectStore.getState();
    expect(s.relocatedLog).toEqual([]);
    expect(s.relocationRuns).toEqual({});
    expect(toast.info).not.toHaveBeenCalled();
    expect(projectsApi.list).not.toHaveBeenCalled();

    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 3, events: [{ type: 'relocated', event: relocated('r3') }] });
    socket.__trigger('connect');
    await flush();

    expect(relocationEvents).toHaveBeenLastCalledWith({ epoch: 'e1', after: 2 });
    s = useProjectStore.getState();
    expect(s.relocatedLog.map((e) => e.relocationId)).toEqual(['r3']);
  });

  it('sign-out drops the subscription, sign-in takes a new one: a move started here that failed meanwhile settles (verify5 new-A)', async () => {
    relocationEvents.mockResolvedValueOnce({ epoch: 'e1', latest: 3, events: [] });
    const off = useProjectStore.getState().subscribeRelocationEvents();
    await flush();
    useProjectStore.setState({
      relocationRuns: { r1: { relocationId: 'r1', kind: 'apply', projectSlug: 'a', status: 'running', initiatedHere: true } },
    } as never);

    // Signed out: the app lets go of the subscription; the move fails on the server meanwhile.
    off();
    // Signed in again: a new subscription on an already-connected socket — no `connect` comes.
    relocationEvents.mockResolvedValueOnce({
      epoch: 'e1', latest: 4,
      events: [{ type: 'failed', event: { relocationId: 'r1', kind: 'apply', projectSlug: 'a', code: 'X', message: 'boom', rollbackIncomplete: false } }],
    });
    unsubscribers.push(useProjectStore.getState().subscribeRelocationEvents());
    await flush();

    expect(relocationEvents).toHaveBeenLastCalledWith({ epoch: 'e1', after: 3 });
    expect(useProjectStore.getState().relocationRuns.r1).toMatchObject({ status: 'failed', failure: { message: 'boom' } });
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});

describe('#16 project settings re-read on reconnect', () => {
  it('re-reads a loaded project list after a reconnect', async () => {
    useProjectStore.setState({ projects: [project('p1')], hasListed: true } as never);
    vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [project('p1', { pinned: true, hidden: true })] } as never);
    unsubscribers.push(useProjectStore.getState().subscribeSettingsSync());

    socket.__trigger('connect');
    await flush();

    expect(projectsApi.list).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().projects[0]).toMatchObject({ pinned: true, hidden: true });
  });

  it('a list read empty is still re-read after a reconnect (RU-09.1.1 v2 verify11 #29)', async () => {
    vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [] } as never);
    await useProjectStore.getState().fetchProjects();
    vi.mocked(projectsApi.list).mockClear();
    vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [project('p1')] } as never);
    unsubscribers.push(useProjectStore.getState().subscribeSettingsSync());

    socket.__trigger('connect');
    await flush();

    expect(projectsApi.list).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['p1']);
  });

  it('a first list read that failed is read again after a reconnect, and its error leaves the screen', async () => {
    vi.mocked(projectsApi.list).mockRejectedValueOnce(new TypeError('Load failed'));
    await useProjectStore.getState().fetchProjects();
    expect(useProjectStore.getState()).toMatchObject({ hasListed: false, projects: [] });
    expect(useProjectStore.getState().error).not.toBeNull();
    vi.mocked(projectsApi.list).mockClear();
    vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [project('p1')] } as never);
    unsubscribers.push(useProjectStore.getState().subscribeSettingsSync());

    socket.__trigger('connect');
    await flush();

    expect(projectsApi.list).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().error).toBeNull();
    expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['p1']);
  });

  it('no list loaded yet ⇒ nothing to correct, no read', async () => {
    useProjectStore.setState({ error: null } as never);
    unsubscribers.push(useProjectStore.getState().subscribeSettingsSync());
    socket.__trigger('connect');
    await flush();
    expect(projectsApi.list).not.toHaveBeenCalled();
    expect(projectsApi.relocations).not.toHaveBeenCalled();
  });

  it('RU-09.1.1 v2 verify91 new-F: the unfinished moves are re-read with the list — a project deleted elsewhere while the socket was down leaves their names', async () => {
    const held = { journalId: 'j91', fromPath: '/o', toPath: '/o2', fromSlug: 'o', toSlug: 'o2', status: 'undo-incomplete', interrupted: false, undoable: true, startedAt: '', finishedAt: null, backupBytes: 0 };
    useProjectStore.setState({ projects: [project('o'), project('o-inner')], hasListed: true, unfinishedRelocations: [{ ...held, listedSlugs: ['o', 'o-inner'] }] } as never);
    vi.mocked(projectsApi.list).mockResolvedValueOnce({ projects: [project('o')] } as never);
    vi.mocked(projectsApi.relocations).mockResolvedValueOnce({ relocations: [{ ...held, listedSlugs: ['o'] }] } as never);
    unsubscribers.push(useProjectStore.getState().subscribeSettingsSync());

    socket.__trigger('connect');
    await flush();

    expect(projectsApi.relocations).toHaveBeenCalledWith({ state: 'unfinished' });
    expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['o']);
    expect(useProjectStore.getState().unfinishedRelocations[0]?.listedSlugs).toEqual(['o']);
  });
});
