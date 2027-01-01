/**
 * RU-04.2.1 v2 verdict regressions (Story 65.4) — the overview hooks keep up
 * with what changed: the methodology status after a conversation's turn ends
 * (#4), the launched-conversation list after "stop tracking" (#11), the
 * loop cap against late reads and missed changes (#12) and when its read
 * fails (#13), and the launch lists after a failed first read (verify v2 new-1).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { MethodologyStatusEnvelope, ProjectSettingsApiResponse, SessionOriginEntry } from '@hammoc/shared';
import { useMethodologyStatus } from '../useMethodologyStatus';
import { useMethodologyLoopMax } from '../useMethodologyLoopMax';
import { useDashboardLaunches } from '../useDashboardLaunches';
import { useProjectRunnerRows } from '../useProjectRunnerRows';
import { methodologyStatusApi } from '../../services/api/methodologyStatus';
import { scriptRunnerApi } from '../../services/api/scriptRunner';
import { projectsApi } from '../../services/api/projects';
import { sessionsApi } from '../../services/api/sessions';

vi.mock('../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: { getStatus: vi.fn() },
}));
vi.mock('../../services/api/projects', () => ({
  projectsApi: { getSettings: vi.fn() },
}));
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { listOrigins: vi.fn(), forgetOrigin: vi.fn() },
}));
vi.mock('../../services/api/scriptRunner', () => ({
  scriptRunnerApi: { listInstances: vi.fn(async () => ({ instances: [] })) },
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

const handlers = new Map<string, Array<(...args: never[]) => void>>();
const fire = (ev: string, ...args: unknown[]) =>
  (handlers.get(ev) ?? []).forEach((fn) => (fn as (...a: unknown[]) => void)(...args));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (ev: string, fn: (...args: never[]) => void) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    off: (ev: string, fn: (...args: never[]) => void) => handlers.set(ev, (handlers.get(ev) ?? []).filter((f) => f !== fn)),
    emit: vi.fn(),
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
}));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
});

describe('RU-04.2.1 v2 #4 — status after a conversation ends', () => {
  const envelope = { methodology: 'bmad', status: null } as unknown as MethodologyStatusEnvelope;

  it('reads the status again when a conversation of this project ends its turn', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(envelope);
    const { result } = renderHook(() => useMethodologyStatus('proj-ru0421-a'));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(1);

    act(() => fire('session:stream-change', { sessionId: 's1', active: false, projectSlug: 'proj-ru0421-a' }));

    await waitFor(() => expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it('ignores another project and a turn start', async () => {
    vi.mocked(methodologyStatusApi.getStatus).mockResolvedValue(envelope);
    const { result } = renderHook(() => useMethodologyStatus('proj-ru0421-b'));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      fire('session:stream-change', { sessionId: 's1', active: false, projectSlug: 'other' });
      fire('session:stream-change', { sessionId: 's2', active: true, projectSlug: 'proj-ru0421-b' });
    });
    await new Promise((r) => setTimeout(r, 700));

    expect(methodologyStatusApi.getStatus).toHaveBeenCalledTimes(1);
  });
});

describe('RU-04.2.1 v2 #11 — stop tracking', () => {
  const entry = (sessionId: string): SessionOriginEntry => ({
    sessionId,
    origin: 'bmad:start-dev:5.2',
    startedAt: '2026-10-26T00:00:00.000Z',
  });

  it('a read already out when tracking stopped does not bring the conversation back', async () => {
    vi.mocked(sessionsApi.listOrigins).mockResolvedValueOnce({ sessions: [entry('dev-1')] });
    const { result } = renderHook(() => useDashboardLaunches('proj', null));
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    // A turn change sends a read; it is still out when "stop tracking" lands.
    const late = deferred<{ sessions: SessionOriginEntry[] }>();
    vi.mocked(sessionsApi.listOrigins).mockReturnValueOnce(late.promise).mockResolvedValue({ sessions: [] });
    vi.mocked(sessionsApi.forgetOrigin).mockResolvedValue(undefined as never);
    act(() => fire('connect'));
    await act(async () => {
      await result.current.forgetSession('dev-1');
    });
    expect(result.current.sessions).toEqual([]);

    await act(async () => late.resolve({ sessions: [entry('dev-1')] }));

    expect(result.current.sessions).toEqual([]);
  });
});

describe('RU-04.2.1 v2 #12 — loop cap', () => {
  const settings = (bmadLoopMax: number) => ({ bmadLoopMax }) as unknown as ProjectSettingsApiResponse;

  it('a late first read does not undo a newer pushed change', async () => {
    const first = deferred<ProjectSettingsApiResponse>();
    vi.mocked(projectsApi.getSettings).mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useMethodologyLoopMax('proj', 'bmadLoopMax'));

    act(() => fire('project:settings-changed', { projectSlug: 'proj', settings: settings(5) }));
    expect(result.current.loopMax).toBe(5);

    await act(async () => first.resolve(settings(100)));

    expect(result.current.loopMax).toBe(5);
  });

  it('reads the cap again on reconnect (a change made while disconnected sends nothing)', async () => {
    vi.mocked(projectsApi.getSettings).mockResolvedValueOnce(settings(100)).mockResolvedValueOnce(settings(3));
    const { result } = renderHook(() => useMethodologyLoopMax('proj', 'bmadLoopMax'));
    await waitFor(() => expect(result.current.loopMax).toBe(100));

    act(() => fire('connect'));

    await waitFor(() => expect(result.current.loopMax).toBe(3));
  });
});

describe('RU-04.2.1 v2 #13 — loop cap when the settings cannot be read', () => {
  const settings = (bmadLoopMax?: number) => ({ bmadLoopMax }) as unknown as ProjectSettingsApiResponse;

  it('a failed read is the default cap flagged unread, not "the project stores no value"', async () => {
    vi.mocked(projectsApi.getSettings).mockRejectedValueOnce(new Error('503'));
    const { result } = renderHook(() => useMethodologyLoopMax('proj', 'bmadLoopMax'));

    await waitFor(() => expect(result.current.loopMax).toBe(100));
    expect(result.current.unread).toBe(true);

    act(() => fire('project:settings-changed', { projectSlug: 'proj', settings: settings(3) }));

    expect(result.current.loopMax).toBe(3);
    expect(result.current.unread).toBe(false);
  });

  it('a failed re-read keeps the value read before, unflagged', async () => {
    vi.mocked(projectsApi.getSettings).mockResolvedValueOnce(settings(3)).mockRejectedValueOnce(new Error('503'));
    const { result } = renderHook(() => useMethodologyLoopMax('proj', 'bmadLoopMax'));
    await waitFor(() => expect(result.current.loopMax).toBe(3));

    await act(async () => fire('connect'));

    expect(result.current.loopMax).toBe(3);
    expect(result.current.unread).toBe(false);
  });
});

describe('RU-04.2.1 v2 #25 — loop cap reload (the loop card retry)', () => {
  const settings = (bmadLoopMax?: number) => ({ bmadLoopMax }) as unknown as ProjectSettingsApiResponse;

  it('with no value yet: pending while it reads, then the read value, unflagged', async () => {
    vi.mocked(projectsApi.getSettings).mockRejectedValueOnce(new Error('503'));
    const { result } = renderHook(() => useMethodologyLoopMax('proj', 'bmadLoopMax'));
    await waitFor(() => expect(result.current.unread).toBe(true));

    const again = deferred<ProjectSettingsApiResponse>();
    vi.mocked(projectsApi.getSettings).mockReturnValueOnce(again.promise);
    act(() => result.current.reload());
    expect(result.current.loopMax).toBeUndefined();
    expect(result.current.unread).toBe(false);

    await act(async () => again.resolve(settings(4)));
    expect(result.current.loopMax).toBe(4);
    expect(result.current.unread).toBe(false);
  });

  it('a reload that fails again is the default flagged unread', async () => {
    vi.mocked(projectsApi.getSettings).mockRejectedValueOnce(new Error('503')).mockRejectedValueOnce(new Error('503'));
    const { result } = renderHook(() => useMethodologyLoopMax('proj', 'bmadLoopMax'));
    await waitFor(() => expect(result.current.unread).toBe(true));

    await act(async () => result.current.reload());

    await waitFor(() => expect(result.current.loopMax).toBe(100));
    expect(result.current.unread).toBe(true);
  });
});

describe('RU-04.2.1 verify v2 new-1 — a failed first read of the launch lists', () => {
  // No socket event fires in these tests: a quiet project sends none, so the
  // list must come back on its own or every launch button stays "still checking".
  it('reads the conversation list again on its own after the first read fails', async () => {
    vi.mocked(sessionsApi.listOrigins)
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValue({ sessions: [] });
    const { result } = renderHook(() => useDashboardLaunches('proj', null));
    await waitFor(() => expect(sessionsApi.listOrigins).toHaveBeenCalledTimes(1));
    expect(result.current.sessions).toBeNull();

    await waitFor(() => expect(result.current.sessions).toEqual([]), { timeout: 3000 });
  });

  // Story 66.1: the runner list is the overview's one read (useProjectRunnerRows), handed to
  // the launch buttons and the stop notice — the retry lives with that read.
  it('reads the runner list again on its own after the first read fails', async () => {
    vi.mocked(scriptRunnerApi.listInstances).mockRejectedValueOnce(new Error('503'));
    const { result } = renderHook(() => useProjectRunnerRows('proj'));
    await waitFor(() => expect(scriptRunnerApi.listInstances).toHaveBeenCalledTimes(1));
    expect(result.current).toBeNull();

    await waitFor(() => expect(result.current).toEqual([]), { timeout: 3000 });
  });

  it('a failed refetch after a list landed keeps that list and does not retry', async () => {
    vi.mocked(sessionsApi.listOrigins).mockResolvedValueOnce({ sessions: [] }).mockRejectedValue(new Error('503'));
    const { result } = renderHook(() => useDashboardLaunches('proj', null));
    await waitFor(() => expect(result.current.sessions).toEqual([]));

    act(() => fire('connect'));
    await waitFor(() => expect(sessionsApi.listOrigins).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 1500));

    expect(sessionsApi.listOrigins).toHaveBeenCalledTimes(2);
    expect(result.current.sessions).toEqual([]);
  });
});
