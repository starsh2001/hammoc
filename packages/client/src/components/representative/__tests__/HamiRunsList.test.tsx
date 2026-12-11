/**
 * 2026-10-21 — HamiRunsList: every project's runs in three groups (stops first,
 * then running, then ended in the last day), each row naming its project and
 * opening its run's detail; the list follows run changes, reconnects and a
 * visible-page poll, and keeps its last read when one fails.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, within, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ProjectInfo, RunnerRunRow, RunnerRunsResponse } from '@hammoc/shared';

const { listeners, mockSocket, api } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  return {
    listeners,
    mockSocket: {
      connected: true,
      emit: vi.fn(),
      on: vi.fn((event: string, fn: (data?: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      }),
      off: vi.fn((event: string, fn: (data?: unknown) => void) => { listeners.get(event)?.delete(fn); }),
    },
    api: { listRuns: vi.fn() },
  };
});
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('../../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));
vi.mock('../../../utils/formatters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/formatters')>()),
  formatRelativeTime: () => '방금 전',
  formatBytes: () => '1 GB',
}));

import { HamiRunsList } from '../HamiRunsList';
import { HAMI_RUNS_POLL_MS } from '../../../hooks/useHamiRuns';
import { useProjectStore } from '../../../stores/projectStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';

const fire = (event: string) => listeners.get(event)?.forEach((fn) => fn());
const run = (instanceId: string, over: Partial<RunnerRunRow> = {}): RunnerRunRow => ({
  projectSlug: 'p1',
  instanceId,
  scriptName: null,
  displayName: `${instanceId} #1`,
  createdAt: '2026-10-21T00:00:00Z',
  state: 'running',
  ...over,
});
const runs = (over: Partial<RunnerRunsResponse> = {}): RunnerRunsResponse => ({ stopped: [], running: [], ended: [], endedOmitted: 0, ...over });

const onNavigate = vi.fn();
async function renderList() {
  const result = render(
    <MemoryRouter initialEntries={['/project/res/runs']}>
      <Routes>
        <Route path="/project/res/runs" element={<HamiRunsList onNavigate={onNavigate} />} />
        <Route path="/project/:slug/runner/:id" element={<div data-testid="runner-page" />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  return result;
}

describe('HamiRunsList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    usePreferencesStore.setState({ preferences: {} });
    useProjectStore.setState({ projects: [{ projectSlug: 'p1', originalPath: '/work/billing-app' } as ProjectInfo] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // RU-03.2.2 v2 #29: a project the list leaves out (its folder gone, its runs kept) is
  // named by the row's folder name; the list's own name wins; the slug only as a last resort.
  it('names a project the project list does not have by the row, not by its slug', async () => {
    api.listRuns.mockResolvedValue(
      runs({
        stopped: [
          run('moved', { projectSlug: '-root-b13-p-Moved-App', projectName: 'App', state: 'paused', stoppedAt: '2026-10-21T01:00:00Z' }),
          run('listed', { projectName: 'other-name', state: 'paused', stoppedAt: '2026-10-21T00:50:00Z' }),
          run('unnamed', { projectSlug: '-root-nameless', state: 'paused', stoppedAt: '2026-10-21T00:40:00Z' }),
        ],
      }),
    );
    await renderList();
    const names = within(screen.getByTestId('hami-runs-stopped')).getAllByTestId('hami-runs-project').map((n) => n.textContent);
    expect(names).toEqual(['App', 'billing-app', '-root-nameless']);
  });

  it('lists stops first, then running, then ended — each row with its state, project and time', async () => {
    api.listRuns.mockResolvedValue(
      runs({
        stopped: [
          run('broken', { state: 'error-paused', stateReason: 'SCRIPT_ERROR: boom', stoppedAt: '2026-10-21T01:00:00Z' }),
          run('held', { state: 'paused', stoppedAt: '2026-10-21T00:30:00Z', rootDisplayName: 'bmad-auto #3' }),
        ],
        running: [run('loop', { lastLog: 'iteration 17/100', stoppedMembers: 1 })],
        ended: [run('done', { state: 'completed', endedAt: '2026-10-21T02:00:00Z' })],
      }),
    );
    await renderList();
    const sections = ['stopped', 'running', 'ended'].map((group) => screen.getByTestId(`hami-runs-${group}`));
    expect(sections.map((s) => within(s).getAllByTestId('hami-runs-row').map((r) => r.getAttribute('data-instance-id')))).toEqual([
      ['broken', 'held'],
      ['loop'],
      ['done'],
    ]);
    const [broken, held] = within(sections[0]).getAllByTestId('hami-runs-row');
    expect(within(broken).getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'error-paused');
    expect(within(broken).getByTestId('hami-runs-reason')).toHaveTextContent('SCRIPT_ERROR: boom');
    expect(within(broken).getByTestId('hami-runs-project')).toHaveTextContent('billing-app');
    expect(broken).toHaveTextContent('방금 전 멈춤');
    expect(held).toHaveTextContent('bmad-auto #3의 하위 작업');
    const loop = within(sections[1]).getByTestId('hami-runs-row');
    expect(loop).toHaveTextContent('iteration 17/100');
    expect(within(loop).getByTestId('hami-runs-stopped-members')).toHaveTextContent('멈춘 하위 작업 1개');
    expect(loop).toHaveTextContent('방금 전 시작');
    expect(within(sections[2]).getByTestId('hami-runs-row')).toHaveTextContent('방금 전 끝남');
  });

  it('a run whose next turn waits for a turn slot says so with the cap (RU-14.1 v2 #13)', async () => {
    api.listRuns.mockResolvedValue(runs({ running: [run('queued', { waitingForTurnSlot: { cap: 8 } }), run('plain')] }));
    await renderList();
    const [queued, plain] = within(screen.getByTestId('hami-runs-running')).getAllByTestId('hami-runs-row');
    expect(within(queued).getByTestId('runner-waiting-for-turn-slot-note')).toHaveTextContent(
      '러너 턴 자리를 기다리는 중 (동시 실행 상한 8)'
    );
    expect(within(plain).queryByTestId('runner-waiting-for-turn-slot-note')).not.toBeInTheDocument();
  });

  it("a usage-limit stop says when it resumes instead of its reason; a pending pause says so", async () => {
    api.listRuns.mockResolvedValue(
      runs({
        stopped: [run('limit', { state: 'error-paused', stateReason: 'LIMIT', autoResume: { scheduleId: 's', fireAt: Date.now() + 60_000 } })],
        running: [run('pausing', { pausePending: true })],
      }),
    );
    await renderList();
    expect(screen.getByTestId('runner-auto-resume-note')).toBeInTheDocument();
    expect(screen.queryByTestId('hami-runs-reason')).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-runs-pausing')).toHaveTextContent('지금 답변이 끝나면 일시정지돼요');
  });

  it('a turn its conversation stopped reads as a hold — row, reason line and badge; an error stays red (RU-15.2 v2)', async () => {
    api.listRuns.mockResolvedValue(
      runs({
        stopped: [
          run('stopped', { state: 'error-paused', stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered' }),
          run('broken', { state: 'error-paused', stateReason: 'SCRIPT_ERROR: boom' }),
        ],
      }),
    );
    await renderList();
    const [stopped, broken] = screen.getAllByTestId('hami-runs-row');
    expect(stopped.className).toMatch(/bg-amber-50/);
    expect(stopped.className).not.toMatch(/red/);
    expect(within(stopped).getByTestId('hami-runs-reason')).toHaveTextContent('대화에서 러너의 답변이 중단되었습니다.');
    expect(within(stopped).getByTestId('hami-runs-reason').className).not.toMatch(/red/);
    expect(within(stopped).getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'error-paused');
    expect(within(stopped).getByTestId('runner-state-badge')).toHaveAttribute('data-tone', 'paused');
    expect(broken.className).toMatch(/bg-red-50/);
    expect(within(broken).getByTestId('hami-runs-reason').className).toMatch(/text-red-700/);
    expect(within(broken).getByTestId('runner-state-badge')).toHaveAttribute('data-tone', 'error-paused');
  });

  it('a row opens its run’s detail and tells the holder it moved', async () => {
    api.listRuns.mockResolvedValue(runs({ running: [run('loop')] }));
    await renderList();
    fireEvent.click(screen.getByRole('button', { name: 'loop #1 작업 상세 열기' }));
    expect(screen.getByTestId('runner-page')).toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('counts the ended ones the cap left out', async () => {
    api.listRuns.mockResolvedValue(runs({ ended: [run('done', { state: 'completed' })], endedOmitted: 4 }));
    await renderList();
    expect(screen.getByTestId('hami-runs-ended')).toHaveTextContent('5');
    expect(screen.getByTestId('hami-runs-ended-omitted')).toHaveTextContent('그 밖에 4개가 더 끝났어요');
  });

  it('says so when nothing runs, stopped or ended', async () => {
    api.listRuns.mockResolvedValue(runs());
    await renderList();
    expect(screen.getByTestId('hami-runs-empty')).toHaveTextContent('지금 진행 중이거나 멈춘 러너가 없어요');
  });

  it('says the first read failed, and keeps the last list when a later one fails', async () => {
    api.listRuns.mockRejectedValueOnce(new Error('offline'));
    await renderList();
    expect(screen.getByTestId('hami-runs-load-failed')).toBeInTheDocument();

    api.listRuns.mockResolvedValue(runs({ running: [run('loop')] }));
    await act(async () => fire('connect'));
    expect(screen.getByTestId('hami-runs-row')).toBeInTheDocument();
    api.listRuns.mockRejectedValue(new Error('offline'));
    await act(async () => fire('connect'));
    expect(screen.getByTestId('hami-runs-row')).toBeInTheDocument();
    expect(screen.queryByTestId('hami-runs-load-failed')).not.toBeInTheDocument();
  });

  it('reads again on the Hami summary signal (a run list changed anywhere), and every 15 s while visible', async () => {
    vi.useFakeTimers();
    api.listRuns.mockResolvedValue(runs());
    await renderList();
    expect(api.listRuns).toHaveBeenCalledTimes(1);
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:subscribe');
    await act(async () => {
      fire('representative:summary');
      fire('representative:summary');
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(api.listRuns).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(HAMI_RUNS_POLL_MS));
    expect(api.listRuns).toHaveBeenCalledTimes(3);
  });

  it('lets go of its listeners, its room and its timer when it goes', async () => {
    vi.useFakeTimers();
    api.listRuns.mockResolvedValue(runs());
    const { unmount } = await renderList();
    unmount();
    expect(listeners.get('representative:summary')?.size ?? 0).toBe(0);
    expect(listeners.get('connect')?.size ?? 0).toBe(0);
    expect(mockSocket.emit).toHaveBeenCalledWith('dashboard:unsubscribe');
    await act(async () => vi.advanceTimersByTimeAsync(HAMI_RUNS_POLL_MS * 2));
    expect(api.listRuns).toHaveBeenCalledTimes(1);
  });
});
