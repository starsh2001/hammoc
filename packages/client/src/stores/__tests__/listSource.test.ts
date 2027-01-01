/**
 * Story 66.4 (AC 1, 2, 5) — the project list and the session list keep where the list shown came
 * from (a server answer, or a stored copy) and the moment it describes, next to whether a read is
 * out and whether the last one failed. A failure leaves the list drawn; a copy never replaces a
 * list a real answer drew; a screen with nothing to show draws the stored copy while its read
 * goes on.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProjectInfo, ProjectListResponse, SessionListItem, SessionListResponse } from '@hammoc/shared';
import type { ReadSource, SourcedRead } from '../../services/api/client';

vi.mock('../../services/api/projects', () => ({ projectsApi: { list: vi.fn() } }));
vi.mock('../../services/api/sessions', () => ({ sessionsApi: { list: vi.fn() } }));
vi.mock('../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));
vi.mock('../../services/socket', () => ({ getSocket: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true }) }));

import { useProjectStore } from '../projectStore';
import { useSessionStore } from '../sessionStore';
import { projectsApi } from '../../services/api/projects';
import { sessionsApi } from '../../services/api/sessions';
import { ApiError } from '../../services/api/client';

const NOW = Date.parse('2026-12-31T09:00:00Z');
const project = (slug: string): ProjectInfo => ({
  originalPath: `/w/${slug}`, projectSlug: slug, sessionCount: 1, lastModified: '2026-12-30T00:00:00Z', isBmadProject: false,
});
const session = (id: string): SessionListItem => ({
  sessionId: id, firstPrompt: id, messageCount: 2, created: '2026-12-30T00:00:00Z', modified: '2026-12-30T00:00:00Z',
} as SessionListItem);
const server = (asOf = NOW): ReadSource => ({ origin: 'server', asOf });
const copy = (asOf = NOW - 120_000): ReadSource => ({ origin: 'copy', asOf });

/** A list read that answers when told to, and lets the test deliver a copy or a source first. */
function controlledRead<T>() {
  let read: SourcedRead<T> = {};
  let answer: (v: T) => void = () => {};
  let fail: (e: unknown) => void = () => {};
  const impl = (r?: SourcedRead<T>) => {
    read = r ?? {};
    return new Promise<T>((resolve, reject) => { answer = resolve; fail = reject; });
  };
  return {
    impl,
    read: () => read,
    answer: (v: T, source: ReadSource = server()) => { read.onSource?.(source); answer(v); },
    fail: (e: unknown) => fail(e),
  };
}

describe('projectStore — list source and state (Story 66.4)', () => {
  beforeEach(() => {
    vi.mocked(projectsApi.list).mockReset();
    useProjectStore.setState({ projects: [], hasListed: false, isLoading: false, isRefreshing: false, error: null, listSource: null });
  });

  it('a server answer: the list as of its arrival, read', async () => {
    vi.mocked(projectsApi.list).mockImplementation(async (read) => {
      read?.onSource?.(server());
      return { projects: [project('a')] };
    });
    await useProjectStore.getState().fetchProjects();
    const s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['a']);
    expect(s.listSource).toEqual(server());
    expect(s.hasListed).toBe(true);
    expect(s.error).toBeNull();
  });

  it('a reader that names no source is a server answer (as of now)', async () => {
    vi.mocked(projectsApi.list).mockResolvedValue({ projects: [project('a')] });
    const before = Date.now();
    await useProjectStore.getState().fetchProjects();
    expect(useProjectStore.getState().listSource?.origin).toBe('server');
    expect(useProjectStore.getState().listSource!.asOf).toBeGreaterThanOrEqual(before);
  });

  it('a re-read that fails keeps the list and when it was last confirmed — the error as before', async () => {
    useProjectStore.setState({ projects: [project('a')], hasListed: true, listSource: server(NOW - 60_000) });
    const read = controlledRead<ProjectListResponse>();
    vi.mocked(projectsApi.list).mockImplementation(read.impl);
    const fetching = useProjectStore.getState().fetchProjects();
    expect(useProjectStore.getState().isRefreshing).toBe(true);
    expect(read.read().onCopy).toBeUndefined(); // a list is drawn: no copy asked for
    read.fail(new ApiError(500, 'X', 'boom'));
    await fetching;
    const s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['a']);
    expect(s.error).toBe('boom');
    expect(s.isRefreshing).toBe(false);
    expect(s.listSource).toEqual(server(NOW - 60_000));
  });

  it('nothing drawn and the read fails: no list, the error (the page\'s error screen, as before)', async () => {
    vi.mocked(projectsApi.list).mockRejectedValue(new TypeError('Failed to fetch'));
    await useProjectStore.getState().fetchProjects();
    const s = useProjectStore.getState();
    expect(s.projects).toEqual([]);
    expect(s.error).not.toBeNull();
    expect(s.listSource).toBeNull();
  });

  it('the service worker\'s copy over a list a real answer drew: the list stays, the read failed', async () => {
    useProjectStore.setState({ projects: [project('a'), project('b')], hasListed: true, listSource: server(NOW - 30_000) });
    vi.mocked(projectsApi.list).mockImplementation(async (read) => {
      read?.onSource?.(copy());
      return { projects: [project('a')] };
    });
    await useProjectStore.getState().fetchProjects();
    const s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['a', 'b']);
    expect(s.listSource).toEqual(server(NOW - 30_000));
    expect(s.error).not.toBeNull();
  });

  it('the service worker\'s copy with nothing drawn: the copy is drawn as one, and the read counts as failed', async () => {
    vi.mocked(projectsApi.list).mockImplementation(async (read) => {
      read?.onSource?.(copy());
      return { projects: [project('a')] };
    });
    await useProjectStore.getState().fetchProjects();
    const s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['a']);
    expect(s.listSource).toEqual(copy());
    expect(s.hasListed).toBe(false);
    expect(s.error).not.toBeNull();
    expect(s.isLoading).toBe(false);
  });

  it('nothing drawn: the waited-for copy first (still reading), then the real answer replaces it', async () => {
    const read = controlledRead<ProjectListResponse>();
    vi.mocked(projectsApi.list).mockImplementation(read.impl);
    const fetching = useProjectStore.getState().fetchProjects();
    expect(useProjectStore.getState().isLoading).toBe(true);
    read.read().onCopy!({ projects: [project('old')] }, copy());
    let s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['old']);
    expect(s.listSource).toEqual(copy());
    expect(s.isLoading).toBe(false);
    expect(s.isRefreshing).toBe(true);
    read.answer({ projects: [project('fresh')] }, server(NOW + 5000));
    await fetching;
    s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['fresh']);
    expect(s.listSource).toEqual(server(NOW + 5000));
    expect(s.isRefreshing).toBe(false);
    expect(s.hasListed).toBe(true);
  });

  it('a copy drawn, then the read fails: the copy stays as the list, the read failed', async () => {
    const read = controlledRead<ProjectListResponse>();
    vi.mocked(projectsApi.list).mockImplementation(read.impl);
    const fetching = useProjectStore.getState().fetchProjects();
    read.read().onCopy!({ projects: [project('old')] }, copy());
    read.fail(new TypeError('Failed to fetch'));
    await fetching;
    const s = useProjectStore.getState();
    expect(s.projects.map((p) => p.projectSlug)).toEqual(['old']);
    expect(s.listSource).toEqual(copy());
    expect(s.error).not.toBeNull();
    expect(s.isRefreshing).toBe(false);
  });

  it('a copy from a read a newer one replaced is not drawn', async () => {
    const first = controlledRead<ProjectListResponse>();
    vi.mocked(projectsApi.list).mockImplementationOnce(first.impl).mockImplementationOnce(async (read) => {
      read?.onSource?.(server());
      return { projects: [project('new')] };
    });
    const one = useProjectStore.getState().fetchProjects();
    const onCopy = first.read().onCopy!;
    await useProjectStore.getState().fetchProjects();
    onCopy({ projects: [project('old')] }, copy());
    expect(useProjectStore.getState().projects.map((p) => p.projectSlug)).toEqual(['new']);
    first.answer({ projects: [] });
    await one;
  });
});

describe('sessionStore — list source and state (Story 66.4)', () => {
  const page = (ids: string[]): SessionListResponse => ({ sessions: ids.map(session), total: ids.length, hasMore: false });

  beforeEach(() => {
    vi.mocked(sessionsApi.list).mockReset();
    useSessionStore.setState({
      sessions: [], currentProjectSlug: null, isLoading: false, isRefreshing: false, error: null, errorType: 'none',
      searchQuery: '', listSource: null, _lastFetchedAt: 0,
    });
  });

  const readOf = (call = 0) => (vi.mocked(sessionsApi.list).mock.calls[call][1] as { read?: SourcedRead<SessionListResponse> }).read;

  it('a server answer: the list as of its arrival — the freshness check uses the same moment', async () => {
    vi.mocked(sessionsApi.list).mockImplementation(async (_slug, options) => {
      options?.read?.onSource?.(server(NOW));
      return page(['s1']);
    });
    await useSessionStore.getState().fetchSessions('p');
    const s = useSessionStore.getState();
    expect(s.listSource).toEqual(server(NOW));
    expect(s._lastFetchedAt).toBe(NOW);
    expect(readOf().onCopy).toBeDefined(); // nothing was drawn for this project
  });

  it('a re-read that fails keeps the rows; the error as before (not shown as a block — rows exist)', async () => {
    useSessionStore.setState({ sessions: [session('s1')], currentProjectSlug: 'p', listSource: server(NOW - 10_000) });
    vi.mocked(sessionsApi.list).mockRejectedValue(new ApiError(503, 'X', 'down'));
    await useSessionStore.getState().fetchSessions('p');
    const s = useSessionStore.getState();
    expect(s.sessions.map((x) => x.sessionId)).toEqual(['s1']);
    expect(s.errorType).toBe('server');
    expect(s.listSource).toEqual(server(NOW - 10_000));
    expect(readOf().onCopy).toBeUndefined();
  });

  it('nothing drawn: the waited-for copy first, then the real answer replaces it', async () => {
    const read = controlledRead<SessionListResponse>();
    vi.mocked(sessionsApi.list).mockImplementation((_slug, options) => read.impl(options?.read));
    const fetching = useSessionStore.getState().fetchSessions('p');
    read.read().onCopy!(page(['old']), copy());
    let s = useSessionStore.getState();
    expect(s.sessions.map((x) => x.sessionId)).toEqual(['old']);
    expect(s.listSource).toEqual(copy());
    expect(s.isLoading).toBe(false);
    expect(s.isRefreshing).toBe(true);
    read.answer(page(['fresh']), server(NOW + 4500));
    await fetching;
    s = useSessionStore.getState();
    expect(s.sessions.map((x) => x.sessionId)).toEqual(['fresh']);
    expect(s.listSource).toEqual(server(NOW + 4500));
  });

  it('the service worker\'s copy over rows a real answer drew: the rows stay, a network failure', async () => {
    useSessionStore.setState({ sessions: [session('s1'), session('s2')], currentProjectSlug: 'p', listSource: server(NOW - 5000), _lastFetchedAt: NOW - 5000 });
    vi.mocked(sessionsApi.list).mockImplementation(async (_slug, options) => {
      options?.read?.onSource?.(copy());
      return page(['s1']);
    });
    await useSessionStore.getState().fetchSessions('p');
    const s = useSessionStore.getState();
    expect(s.sessions.map((x) => x.sessionId)).toEqual(['s1', 's2']);
    expect(s.errorType).toBe('network');
    expect(s.listSource).toEqual(server(NOW - 5000));
    expect(s._lastFetchedAt).toBe(NOW - 5000);
  });

  it('moving to another project clears the list and its source (as before)', async () => {
    useSessionStore.setState({ sessions: [session('s1')], currentProjectSlug: 'p', listSource: server(NOW - 5000) });
    const read = controlledRead<SessionListResponse>();
    vi.mocked(sessionsApi.list).mockImplementation((_slug, options) => read.impl(options?.read));
    const fetching = useSessionStore.getState().fetchSessions('q');
    const s = useSessionStore.getState();
    expect(s.sessions).toEqual([]);
    expect(s.listSource).toBeNull();
    expect(s.isLoading).toBe(true);
    expect(read.read().onCopy).toBeDefined();
    read.answer(page([]));
    await fetching;
  });

  it('a search asks for no copy (its result list is drawn as before)', async () => {
    useSessionStore.setState({ currentProjectSlug: 'p', searchQuery: 'find me' });
    vi.mocked(sessionsApi.list).mockResolvedValue(page([]));
    await useSessionStore.getState().fetchSessions('p');
    expect(readOf().onCopy).toBeUndefined();
  });
});
