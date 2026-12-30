/**
 * Story BS-53: the safe-restart banner — silent without a plan; while waiting it says what it
 * waits for and lists it, and offers stop-one / restart now / cancel; while building or
 * restarting it says so; a plan that stopped before the restart shows why until closed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SafeRestartStatus } from '@hammoc/shared';

const api = vi.hoisted(() => ({
  getStatus: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn().mockResolvedValue({}),
  restartNow: vi.fn().mockResolvedValue({}),
  stopTurn: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../services/api/safeRestart', () => ({ safeRestartApi: api }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key,
    i18n: { language: 'en' },
  }),
}));

import { SafeRestartBanner } from '../SafeRestartBanner';
import { useSafeRestartStore } from '../../stores/safeRestartStore';

const base: SafeRestartStatus = { phase: 'idle', conversations: [], runners: [], jobs: [], heldQueueItems: 0 };

function renderWith(status: Partial<SafeRestartStatus>) {
  useSafeRestartStore.setState({ status: { ...base, ...status } });
  return render(<MemoryRouter><SafeRestartBanner /></MemoryRouter>);
}

describe('SafeRestartBanner (Story BS-53)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSafeRestartStore.setState({ status: null });
  });

  it('stays silent without a plan', () => {
    renderWith({ phase: 'idle' });
    expect(screen.queryByTestId('safe-restart-banner')).toBeNull();
  });

  it('while waiting, says how it applies and what it waits for, and lists it', () => {
    renderWith({
      phase: 'waiting',
      kind: 'rebuild',
      mode: 'now',
      conversations: [
        { sessionId: 's1', projectSlug: 'p', label: 'Fix the login', state: 'asked-to-stop' },
        { sessionId: 's2', projectSlug: 'p', state: 'runner' },
      ],
      runners: [{ projectSlug: 'p', instanceId: 'r1', displayName: 'Nightly', state: 'pausing' }],
      heldQueueItems: 3,
    });
    expect(screen.getByText('safeRestart.waitingNow:what=safeRestart.whatRebuild')).toBeTruthy();
    fireEvent.click(screen.getByTestId('safe-restart-toggle'));
    expect(screen.getByTestId('safe-restart-toggle').textContent).toContain('conversations=2,runners=1,queued=3');
    const rows = screen.getAllByTestId('safe-restart-conversation');
    expect(rows[0].textContent).toContain('Fix the login');
    expect(rows[0].textContent).toContain('safeRestart.state.askedToStop');
    // A run's turn is not stopped from here — the run pauses after it.
    expect(rows[1].querySelector('[data-testid="safe-restart-stop-turn"]')).toBeNull();
    expect(screen.getByTestId('safe-restart-runner').textContent).toContain('safeRestart.runnerState.pausing');

    fireEvent.click(screen.getAllByTestId('safe-restart-stop-turn')[0]);
    expect(api.stopTurn).toHaveBeenCalledWith('s1');
  });

  it('now: says when the wait gives up on what still runs; when-idle has no such line', () => {
    const deadline = new Date(2026, 11, 25, 14, 30).getTime();
    const { unmount } = renderWith({ phase: 'waiting', kind: 'rebuild', mode: 'now', deadline });
    expect(screen.getByTestId('safe-restart-deadline').textContent).toMatch(/^safeRestart\.deadline:time=.*30/);
    unmount();
    renderWith({ phase: 'waiting', kind: 'rebuild', mode: 'when-idle' });
    expect(screen.queryByTestId('safe-restart-deadline')).toBeNull();
  });

  it('writes the deadline in the app language, not the browser locale (r210)', async () => {
    const i18n = (await import('../../i18n')).default;
    const before = i18n.language;
    await i18n.changeLanguage('es');
    try {
      renderWith({ phase: 'waiting', kind: 'rebuild', mode: 'now', deadline: new Date(2026, 11, 25, 14, 30).getTime() });
      const text = screen.getByTestId('safe-restart-deadline').textContent ?? '';
      expect(text).toContain('14:30');
      expect(text).not.toMatch(/PM|오후/);
    } finally {
      await i18n.changeLanguage(before);
    }
  });

  it('cancel and restart now reach the server (restart now after a confirm)', async () => {
    renderWith({ phase: 'waiting', kind: 'update', mode: 'when-idle', targetVersion: '2.0.2' });
    expect(screen.getByText('safeRestart.waitingIdle:what=safeRestart.whatUpdate:version=2.0.2')).toBeTruthy();

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByTestId('safe-restart-now'));
    expect(api.restartNow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('safe-restart-now'));
    expect(api.restartNow).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
    // The buttons stay locked while a request is in flight.
    await waitFor(() => expect((screen.getByTestId('safe-restart-cancel') as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByTestId('safe-restart-cancel'));
    expect(api.cancel).toHaveBeenCalledTimes(1);
  });

  it('names the background work it waits for, and restart now warns it cuts it (ISSUE-197)', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderWith({ phase: 'waiting', kind: 'rebuild', mode: 'when-idle', jobs: ['backup', 'relocation'] });
    expect(screen.getByTestId('safe-restart-jobs').textContent).toBe('safeRestart.jobsWaiting:list=safeRestart.job.backup, safeRestart.job.relocation');
    fireEvent.click(screen.getByTestId('safe-restart-now'));
    expect(confirm.mock.calls[0][0]).toContain('safeRestart.restartNowCutsJobs:list=safeRestart.job.backup, safeRestart.job.relocation');
    expect(api.restartNow).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('no background work: no job line', () => {
    renderWith({ phase: 'waiting', kind: 'rebuild', mode: 'when-idle' });
    expect(screen.queryByTestId('safe-restart-jobs')).toBeNull();
  });

  it('says it builds, then restarts, without the waiting controls', () => {
    const { unmount } = renderWith({ phase: 'building', kind: 'rebuild', mode: 'when-idle' });
    expect(screen.getByText('safeRestart.building')).toBeTruthy();
    expect(screen.queryByTestId('safe-restart-cancel')).toBeNull();
    unmount();
    renderWith({ phase: 'restarting', kind: 'rebuild', mode: 'when-idle' });
    expect(screen.getByText('safeRestart.restarting')).toBeTruthy();
    expect(screen.queryByTestId('safe-restart-now')).toBeNull();
  });

  it('a plan that stopped before the restart says why until it is closed', () => {
    renderWith({ phase: 'failed', error: 'the build failed' });
    expect(screen.getByTestId('safe-restart-banner').getAttribute('data-phase')).toBe('failed');
    expect(screen.getByText('safeRestart.failed:error=the build failed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('safe-restart-dismiss'));
    expect(api.cancel).toHaveBeenCalledTimes(1);
  });
});
