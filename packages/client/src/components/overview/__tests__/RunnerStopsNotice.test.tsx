/**
 * RunnerStopsNotice (2026-10-21) — the overview lists this project's runs that
 * stand paused or stopped by an error, one row per stop a resume lifts, errors
 * first; it follows the project's runner list live and leaves once nothing is
 * stopped. The list is the overview's one read (useProjectRunnerRows, shared with
 * the launch buttons — Story 66.1), rendered here as the overview feeds it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { RunnerInstanceRow } from '@hammoc/shared';

const handlers = vi.hoisted(() => new Map<string, (data?: unknown) => void>());
const socketFns = vi.hoisted(() => ({ join: vi.fn(), leave: vi.fn(), rejoin: vi.fn() }));
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data?: unknown) => void) => handlers.set(event, cb),
    off: (event: string) => handlers.delete(event),
  }),
  joinProjectRoom: socketFns.join,
  leaveProjectRoom: socketFns.leave,
  rejoinProjectRooms: socketFns.rejoin,
}));

const api = vi.hoisted(() => ({ listInstances: vi.fn() }));
vi.mock('../../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Echo the key plus the interpolated values so they are assertable without coupling to copy.
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key,
    i18n: { language: 'en' },
  }),
}));

import { RunnerStopsNotice, stoppedRuns } from '../RunnerStopsNotice';
import { useProjectRunnerRows } from '../../../hooks/useProjectRunnerRows';

/** The notice as the overview feeds it: the page reads the list once and hands it down. */
function LiveNotice({ projectSlug }: { projectSlug: string }) {
  const rows = useProjectRunnerRows(projectSlug);
  return <RunnerStopsNotice projectSlug={projectSlug} rows={rows} />;
}

const row = (instanceId: string, overrides: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
  instanceId,
  scriptName: null,
  displayName: `${instanceId} #1`,
  createdAt: '2026-10-20T00:00:00Z',
  state: 'running',
  ...overrides,
});

const list = (instances: RunnerInstanceRow[]) => ({ instances, restoreFailures: [], isolation: { available: true } });

async function renderNotice(instances: RunnerInstanceRow[]) {
  api.listInstances.mockResolvedValue(list(instances));
  const result = render(
    <MemoryRouter>
      <LiveNotice projectSlug="D--repo-app" />
    </MemoryRouter>,
  );
  await act(async () => {});
  return result;
}

describe('stoppedRuns', () => {
  it('keeps the stops a resume lifts — errors first, the newest stop first in each', () => {
    const rows = [
      row('old-pause', { state: 'paused', stoppedAt: '2026-10-20T01:00:00Z' }),
      row('new-pause', { state: 'paused', stoppedAt: '2026-10-20T03:00:00Z' }),
      row('error', { state: 'error-paused', stoppedAt: '2026-10-20T00:30:00Z' }),
      row('running'),
      row('done', { state: 'completed' }),
    ];
    expect(stoppedRuns(rows).map((r) => r.instanceId)).toEqual(['error', 'new-pause', 'old-pause']);
  });

  it("leaves out a member under a stopped ancestor — the ancestor's resume covers it", () => {
    const rows = [
      row('root', { state: 'paused' }),
      row('child', { state: 'awaiting-children', parentInstanceId: 'root', rootInstanceId: 'root' }),
      row('grandchild', { state: 'paused', parentInstanceId: 'child', rootInstanceId: 'root' }),
    ];
    expect(stoppedRuns(rows).map((r) => r.instanceId)).toEqual(['root']);
  });

  it('keeps a stopped member whose ancestors still go on', () => {
    const rows = [
      row('root', { state: 'awaiting-children' }),
      row('child', { state: 'error-paused', parentInstanceId: 'root', rootInstanceId: 'root' }),
    ];
    expect(stoppedRuns(rows).map((r) => r.instanceId)).toEqual(['child']);
  });
});

describe('RunnerStopsNotice', () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
  });

  it('stays silent while nothing is stopped', async () => {
    await renderNotice([row('a'), row('b', { state: 'completed' })]);
    expect(screen.queryByTestId('runner-stops-notice')).not.toBeInTheDocument();
    expect(api.listInstances).toHaveBeenCalledWith('D--repo-app');
    expect(socketFns.join).toHaveBeenCalledWith('D--repo-app');
  });

  it('lists a pause and an error stop with when, why and a way to the detail', async () => {
    await renderNotice([
      row('paused', { state: 'paused', stoppedAt: new Date(Date.now() - 60_000).toISOString(), lastLog: 'iteration 4/100' }),
      row('broken', { state: 'error-paused', stateReason: 'SCRIPT_ERROR: boom' }),
    ]);
    const notice = screen.getByTestId('runner-stops-notice');
    expect(notice).toHaveAttribute('data-tone', 'error');
    expect(notice).toHaveTextContent('overview.runnerStops.title:count=2');
    const rows = screen.getAllByTestId('runner-stops-row');
    expect(rows.map((r) => r.getAttribute('data-instance-id'))).toEqual(['broken', 'paused']);
    expect(within(rows[0]).getByTestId('runner-stops-reason')).toHaveTextContent('SCRIPT_ERROR: boom');
    expect(within(rows[1]).getByText(/overview\.runnerStops\.stoppedAt/)).toBeInTheDocument();
    expect(within(rows[1]).getByText('iteration 4/100')).toBeInTheDocument();
    expect(within(rows[1]).getByTestId('runner-stops-open')).toHaveAttribute('href', '/project/D--repo-app/runner/paused');
  });

  it('is amber while only pauses stand, and says what holds a held one', async () => {
    await renderNotice([
      row('held', { state: 'paused', interjectionHeld: true, interjection: { sessionId: 's1', by: 'person', via: 'queued' } }),
    ]);
    expect(screen.getByTestId('runner-stops-notice')).toHaveAttribute('data-tone', 'hold');
    expect(screen.getByTestId('runner-interjection-note')).toBeInTheDocument();
  });

  it('a turn its conversation stopped is a hold, not an error — until an error stop joins (RU-15.2 v2 #14)', async () => {
    const turnStopped = row('stopped', {
      state: 'error-paused',
      stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered',
      stoppedAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const { unmount } = await renderNotice([turnStopped]);
    expect(screen.getByTestId('runner-stops-notice')).toHaveAttribute('data-tone', 'hold');
    const reason = screen.getByTestId('runner-stops-reason');
    expect(reason).toHaveTextContent('runnerHub.detail.turnStoppedReason');
    expect(reason.className).not.toMatch(/red/);
    expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-tone', 'paused');
    unmount();

    await renderNotice([turnStopped, row('broken', { state: 'error-paused', stateReason: 'SCRIPT_ERROR: boom', stoppedAt: '2026-10-20T00:00:00Z' })]);
    expect(screen.getByTestId('runner-stops-notice')).toHaveAttribute('data-tone', 'error');
    const rows = screen.getAllByTestId('runner-stops-row');
    expect(rows.map((r) => r.getAttribute('data-instance-id'))).toEqual(['broken', 'stopped']);
  });

  it('a usage-limit stop says when it resumes by itself instead of its reason', async () => {
    await renderNotice([
      row('limit', { state: 'error-paused', stateReason: 'LIMIT', autoResume: { scheduleId: 's', fireAt: Date.now() + 60_000 } }),
    ]);
    expect(screen.getByTestId('runner-stops-row')).toHaveTextContent('runnerHub.detail.autoResumeAt');
    expect(screen.queryByTestId('runner-stops-reason')).not.toBeInTheDocument();
  });

  it("names a member's run", async () => {
    await renderNotice([
      row('root', { displayName: 'bmad-auto #3', state: 'awaiting-children' }),
      row('child', { state: 'error-paused', parentInstanceId: 'root', rootInstanceId: 'root' }),
    ]);
    expect(screen.getByTestId('runner-stops-row')).toHaveTextContent('overview.runnerStops.memberOf:name=bmad-auto #3');
  });

  it('folds stops beyond three into a link to the runner tab', async () => {
    await renderNotice(['a', 'b', 'c', 'd', 'e'].map((id) => row(id, { state: 'paused' })));
    expect(screen.getAllByTestId('runner-stops-row')).toHaveLength(3);
    const more = screen.getByTestId('runner-stops-more');
    expect(more).toHaveTextContent('overview.runnerStops.more:count=2');
    expect(more).toHaveAttribute('href', '/project/D--repo-app/runner');
  });

  it("follows the project's runner list — a resume makes it leave", async () => {
    vi.useFakeTimers();
    try {
      await renderNotice([row('paused', { state: 'paused' })]);
      expect(screen.getByTestId('runner-stops-notice')).toBeInTheDocument();
      api.listInstances.mockResolvedValue(list([row('paused')]));
      // Another project's change is not this notice's.
      await act(async () => handlers.get('runner:instances-change')!({ projectSlug: 'D--repo-other' }));
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(api.listInstances).toHaveBeenCalledTimes(1);
      // The drive letter's case may differ.
      await act(async () => handlers.get('runner:instances-change')!({ projectSlug: 'd--repo-app' }));
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(api.listInstances).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('runner-stops-notice')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the last list when a refetch fails, and reads again on reconnect', async () => {
    await renderNotice([row('paused', { state: 'paused' })]);
    api.listInstances.mockRejectedValue(new Error('offline'));
    await act(async () => handlers.get('connect')!());
    expect(api.listInstances).toHaveBeenCalledTimes(2);
    // The socket re-joins its held project rooms itself on every connect (Story 66.1).
    expect(socketFns.rejoin).not.toHaveBeenCalled();
    expect(screen.getByTestId('runner-stops-notice')).toBeInTheDocument();
  });

  it('a first read that 404s (project gone) is not retried — the re-registration reads again (RU-15.2 v2 #31)', async () => {
    vi.useFakeTimers();
    try {
      const { ApiError } = await import('../../../services/api/client');
      api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', 'gone'));
      render(
        <MemoryRouter>
          <LiveNotice projectSlug="D--repo-app" />
        </MemoryRouter>,
      );
      await act(async () => {});
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(api.listInstances).toHaveBeenCalledTimes(1);
      api.listInstances.mockResolvedValue(list([row('paused', { state: 'paused' })]));
      await act(async () => handlers.get('project:list-change')!({ projectSlug: 'D--repo-other', change: 'created' }));
      await act(async () => handlers.get('project:list-change')!({ projectSlug: 'D--repo-app', change: 'deleted' }));
      expect(api.listInstances).toHaveBeenCalledTimes(1);
      await act(async () => handlers.get('project:list-change')!({ projectSlug: 'd--repo-app', change: 'created' }));
      expect(api.listInstances).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('runner-stops-notice')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a first read that fails otherwise is still retried with backoff', async () => {
    vi.useFakeTimers();
    try {
      api.listInstances.mockRejectedValueOnce(new Error('offline'));
      await renderNotice([row('paused', { state: 'paused' })]);
      expect(api.listInstances).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(api.listInstances).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('runner-stops-notice')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the project room when it goes', async () => {
    const { unmount } = await renderNotice([]);
    unmount();
    expect(socketFns.leave).toHaveBeenCalledWith('D--repo-app');
    expect(handlers.has('runner:instances-change')).toBe(false);
  });
});

describe('stoppedRuns — RU-15.2 v2 #6', () => {
  it('keeps an interjection-held member under a stopped ancestor — the ancestor’s resume skips it', () => {
    const rows = [
      row('root', { state: 'paused' }),
      row('held', { state: 'error-paused', interjectionHeld: true, parentInstanceId: 'root', rootInstanceId: 'root' }),
    ];
    expect(stoppedRuns(rows).map((r) => r.instanceId)).toEqual(['held', 'root']);
  });

  it('keeps a stop beneath a held member — a resume never gets below the hold', () => {
    const rows = [
      row('root', { state: 'paused' }),
      row('held', { state: 'awaiting-children', interjectionHeld: true, parentInstanceId: 'root', rootInstanceId: 'root' }),
      row('leaf', { state: 'error-paused', parentInstanceId: 'held', rootInstanceId: 'root' }),
    ];
    expect(stoppedRuns(rows).map((r) => r.instanceId)).toEqual(['leaf', 'root']);
  });

  it('a stop under a stopped held member belongs to that member — its own resume reaches it', () => {
    const rows = [
      row('root', { state: 'paused' }),
      row('held', { state: 'paused', interjectionHeld: true, parentInstanceId: 'root', rootInstanceId: 'root' }),
      row('leaf', { state: 'paused', parentInstanceId: 'held', rootInstanceId: 'root' }),
    ];
    expect(stoppedRuns(rows).map((r) => r.instanceId)).toEqual(['root', 'held']);
  });
});
