// @vitest-environment jsdom
/**
 * Story 49.4: the browse/restore half of the backup screen.
 *
 * What is worth asserting is what would mislead or endanger the owner:
 *  - a foreign snapshot that could be selected for restore,
 *  - an in-place start that fires without the overwrite confirmation,
 *  - a cancelled restore reported as anything other than the measured mixed state,
 *  - guidance that alarms on healthy credentials or stays silent on empty ones.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { BackupRunState, BackupSnapshotSummary } from '@hammoc/shared';
import { BackupRestoreSection } from '../BackupRestoreSection';
import { useBackupStore } from '../../../stores/backupStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'en' },
  }),
}));

// Only the store's own status read is driven for real here (verify9 신규-C); every action the
// section calls is replaced in `seed`.
const api = vi.hoisted(() => ({ status: vi.fn() }));
vi.mock('../../../services/api/backupApi', () => ({ backupApi: api }));

const loadSnapshots = vi.fn();
const loadDiff = vi.fn();
const clearDiff = vi.fn();
const startRestore = vi.fn();
const cancelRestore = vi.fn();

const IDLE: BackupRunState = { status: 'idle', report: { unclassified: [], ignored: [] } };

const SNAPSHOTS: BackupSnapshotSummary[] = [
  {
    id: 'b'.repeat(64),
    shortId: 'bbbbbbbb',
    time: Date.parse('2026-09-14T10:00:00+09:00'),
    foreign: false,
    paths: ['C:\\Users\\o\\.claude\\projects', 'C:\\Users\\o\\.hammoc\\backup.json'],
    sizeBytes: 629_145_692,
    fileCount: 64,
  },
  {
    id: 'a'.repeat(64),
    shortId: 'aaaaaaaa',
    time: Date.parse('2026-09-13T10:00:00+09:00'),
    foreign: true,
    paths: ['D:\\other\\.claude\\projects'],
  },
];

function seed(extra: Record<string, unknown> = {}): void {
  useBackupStore.setState({
    run: IDLE,
    isBusy: false,
    snapshots: SNAPSHOTS,
    snapshotsError: null,
    isSnapshotsLoading: false,
    diff: null,
    diffError: null,
    isDiffLoading: false,
    restoreRejection: null,
    restoreActiveSessions: null,
    restoreRoundSuperseded: false,
    loadSnapshots,
    loadDiff,
    clearDiff,
    startRestore,
    cancelRestore,
    ...extra,
  } as never);
}

const renderSection = () =>
  render(<BackupRestoreSection buttonClass="btn" inputClass="inp" labelClass="lbl" />);

const open = () => fireEvent.click(screen.getByTestId('backup-restore-open'));

describe('BackupRestoreSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    startRestore.mockResolvedValue(undefined);
    cancelRestore.mockResolvedValue(undefined);
    loadSnapshots.mockResolvedValue(undefined);
    loadDiff.mockResolvedValue(undefined);
  });

  it('lists snapshots with the foreign lock — a foreign snapshot cannot be selected', () => {
    seed();
    renderSection();
    open();

    const list = screen.getByTestId('backup-snapshot-list');
    expect(list.textContent).toContain('bbbbbbbb');
    expect(screen.getByTestId('backup-snapshot-foreign')).toBeInTheDocument();
    // The AC3 explanation (slugs encode paths, session ids collide) is on screen.
    expect(screen.getByTestId('backup-foreign-explanation')).toBeInTheDocument();

    const radios = screen.getAllByRole('radio', { hidden: true });
    // First (own) snapshot selectable, second (foreign) disabled.
    expect((radios[0] as HTMLInputElement).disabled).toBe(false);
    const foreignRadio = list.querySelectorAll('input[type=radio]')[1] as HTMLInputElement;
    expect(foreignRadio.disabled).toBe(true);
  });

  it('does not fire an in-place restore without the overwrite confirmation', () => {
    seed();
    renderSection();
    open();
    fireEvent.click(screen.getByTestId('backup-snapshot-list').querySelector('input[type=radio]')!);

    const start = screen.getByTestId('backup-restore-start');
    expect(start).toBeDisabled();

    fireEvent.click(screen.getByTestId('backup-restore-confirm-overwrite'));
    expect(start).not.toBeDisabled();
    fireEvent.click(start);
    expect(startRestore).toHaveBeenCalledWith({
      snapshotId: 'b'.repeat(64),
      mode: 'in-place',
      confirmOverwrite: true,
    });
  });

  it('folder mode requires a target path and sends it instead of the confirmation', () => {
    seed();
    renderSection();
    open();
    fireEvent.click(screen.getByTestId('backup-snapshot-list').querySelector('input[type=radio]')!);
    fireEvent.click(screen.getByRole('radio', { name: 'backup.restore.modeFolder' }));

    const start = screen.getByTestId('backup-restore-start');
    expect(start).toBeDisabled();
    fireEvent.change(screen.getByTestId('backup-restore-folder-path'), {
      target: { value: 'D:\\extract-here' },
    });
    fireEvent.click(start);
    expect(startRestore).toHaveBeenCalledWith({
      snapshotId: 'b'.repeat(64),
      mode: 'folder',
      targetPath: 'D:\\extract-here',
    });
  });

  it('sends includePaths only when the selection is partial (AC4)', () => {
    seed();
    renderSection();
    open();
    fireEvent.click(screen.getByTestId('backup-snapshot-list').querySelector('input[type=radio]')!);

    // Uncheck the second target.
    const wizard = screen.getByTestId('backup-restore-wizard');
    const checkboxes = wizard.querySelectorAll('details input[type=checkbox]');
    fireEvent.click(checkboxes[1]);

    fireEvent.click(screen.getByTestId('backup-restore-confirm-overwrite'));
    fireEvent.click(screen.getByTestId('backup-restore-start'));
    expect(startRestore).toHaveBeenCalledWith({
      snapshotId: 'b'.repeat(64),
      mode: 'in-place',
      confirmOverwrite: true,
      includePaths: ['C:\\Users\\o\\.claude\\projects'],
    });
  });

  it('renders the refusal panel with the active-session detail', () => {
    seed({
      restoreRejection: 'active-sessions',
      restoreActiveSessions: { count: 2, byProject: { p1: 2 } },
    });
    renderSection();
    open();
    const panel = screen.getByTestId('backup-restore-rejected');
    expect(panel.textContent).toContain('backup.restore.rejected.activeSessions');
    expect(panel.textContent).toContain('"count":2');
  });

  it('shows restore progress with a cancel button while a restore round runs', () => {
    seed({
      run: {
        ...IDLE,
        status: 'running',
        operation: 'restore',
        restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
        progress: { percentDone: 0.4, filesDone: 42, errorCount: 0 },
      },
    });
    renderSection();
    open();

    const progress = screen.getByTestId('backup-restore-progress');
    expect(progress.textContent).toContain('40%');
    fireEvent.click(screen.getByTestId('backup-restore-cancel'));
    expect(cancelRestore).toHaveBeenCalledTimes(1);
  });

  it('reports a cancelled restore as the measured mixed state with the rerun recommendation', () => {
    seed({
      run: {
        ...IDLE,
        status: 'cancelled',
        operation: 'restore',
        restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
      },
    });
    renderSection();
    open();
    const result = screen.getByTestId('backup-restore-result');
    expect(result.textContent).toContain('backup.restore.status.cancelled');
    expect(result.textContent).toContain('backup.restore.cancelledDetail');
  });

  // RU-13.5 v2 #15: one reason table serves restore, the snapshot list and the diff — none of
  // them is a verification, so an unknown cause must not read "verification failed".
  it('names no verification when a restore round failed for an unknown reason, and shows the summary', () => {
    seed({
      run: {
        ...IDLE,
        status: 'failed',
        operation: 'restore',
        failure: { reason: 'unknown', retryable: true, errorMessage: 'restore round failed' },
      },
    });
    renderSection();
    open();
    const result = screen.getByTestId('backup-restore-result');
    expect(result.textContent).toContain('backup.unknownFailure');
    expect(result.textContent).not.toContain('backup.verify.unknown');
    expect(result.textContent).toContain('restore round failed');
  });

  it('an unknown snapshot-list failure says the list could not be read', () => {
    seed({ snapshots: null, snapshotsError: { reason: 'unknown', errorMessage: 'snapshots output unreadable' } });
    renderSection();
    open();
    const error = screen.getByTestId('backup-snapshots-error');
    expect(error.textContent).toContain('backup.restore.listFailed');
    expect(error.textContent).not.toContain('backup.verify.unknown');
    expect(error.textContent).toContain('snapshots output unreadable');
  });

  it('an unknown diff failure says the comparison could not be made, and shows the summary', () => {
    seed({ diffError: { reason: 'unknown', errorMessage: 'diff output unreadable' } });
    renderSection();
    open();
    const error = screen.getByTestId('backup-diff-error');
    expect(error.textContent).toContain('backup.restore.diffFailed');
    expect(error.textContent).not.toContain('backup.verify.unknown');
    expect(error.textContent).toContain('diff output unreadable');
  });

  it('renders the two-state guidance — empty items instruct, kept items inform (AC8)', () => {
    seed({
      run: {
        ...IDLE,
        status: 'succeeded',
        operation: 'restore',
        restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
        restoreGuidance: {
          planReportAvailable: false,
          items: [
            { kind: 'web-push', state: 'empty', detail: ['.hammoc/vapid-keys.json'] },
            { kind: 'tls', state: 'kept' },
            { kind: 'redacted-field', state: 'empty', detail: ['preferences.json:telegram.botToken'] },
          ],
        },
      },
    });
    renderSection();
    open();

    const guidance = screen.getByTestId('backup-restore-guidance');
    expect(guidance.textContent).toContain('backup.restore.guidance.webPush.empty');
    expect(guidance.textContent).toContain('backup.restore.guidance.kept');
    expect(guidance.textContent).not.toContain('backup.restore.guidance.tls.empty');
    // No plan report in the snapshot → "no information", never "all clear".
    expect(guidance.textContent).toContain('backup.restore.guidance.noPlanReport');
  });

  // RU-13.5 v2 verify8 신규-A: the previous restore round's success must not sit under a refusal
  // of the attempt just made — it reads as "this attempt succeeded".
  describe('a refused attempt over a previous successful restore', () => {
    const previousRound: BackupRunState = {
      ...IDLE,
      status: 'succeeded',
      operation: 'restore',
      restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
      result: { snapshotId: 'bbbbbbbb' },
      restoreGuidance: { planReportAvailable: true, items: [{ kind: 'tls', state: 'kept' }] },
    };

    it.each(['active-sessions', 'snapshot-missing'] as const)(
      'shows only the %s refusal, not the previous result or guidance',
      (reason) => {
        seed({
          run: previousRound,
          restoreRejection: reason,
          restoreActiveSessions: reason === 'active-sessions' ? { count: 1 } : null,
          restoreRoundSuperseded: true,
        });
        renderSection();
        open();
        expect(screen.getByTestId('backup-restore-rejected')).toBeInTheDocument();
        expect(screen.queryByTestId('backup-restore-result')).toBeNull();
        expect(screen.queryByTestId('backup-restore-guidance')).toBeNull();
      },
    );

    // RU-13.5 v2 verify9 신규-C: another device finished a newer restore round while this screen
    // was away; the status read on return brings it, and it replaces the stale refusal.
    it('shows a newer round that a status read brings, instead of the stale refusal', async () => {
      seed({
        run: { ...previousRound, startedAt: 1 },
        restoreRejection: 'active-sessions',
        restoreActiveSessions: { count: 1 },
        restoreRoundSuperseded: true,
      });
      api.status.mockResolvedValue({
        binary: { installed: true, versionSupported: true, minVersion: '0.14.0', setupCommands: {} },
        settings: null,
        ready: true,
        run: {
          ...previousRound,
          startedAt: 2,
          restoreDetail: { snapshotId: 'cccccccc', mode: 'in-place' },
          result: { snapshotId: 'cccccccc' },
        },
      });
      renderSection();
      open();
      expect(screen.getByTestId('backup-restore-rejected')).toBeInTheDocument();

      await act(() => useBackupStore.getState().load());
      expect(screen.queryByTestId('backup-restore-rejected')).toBeNull();
      expect(screen.getByTestId('backup-restore-result').textContent).toContain('cccccccc');
      expect(screen.getByTestId('backup-restore-guidance')).toBeInTheDocument();
    });

    it('shows the previous round while no attempt stands in front of it (screen just opened)', () => {
      seed({ run: previousRound });
      renderSection();
      open();
      expect(screen.getByTestId('backup-restore-result').textContent).toContain('bbbbbbbb');
      expect(screen.getByTestId('backup-restore-guidance')).toBeInTheDocument();
    });
  });

  // RU-13.5 v2 verify14 #19: the restore round lives in the store (status read, progress frames),
  // so a screen that never opened the snapshot list — another tab, a reload — must still show it.
  describe('the restore round without opening the snapshot list', () => {
    it('shows the running restore with its progress and a working cancel button', () => {
      seed({
        run: {
          ...IDLE,
          status: 'running',
          operation: 'restore',
          restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
          progress: { percentDone: 0.4, filesDone: 42, errorCount: 0 },
        },
      });
      renderSection();
      expect(screen.getByTestId('backup-restore-open')).toBeInTheDocument();
      expect(screen.getByTestId('backup-restore-progress').textContent).toContain('40%');
      fireEvent.click(screen.getByTestId('backup-restore-cancel'));
      expect(cancelRestore).toHaveBeenCalledTimes(1);
      expect(loadSnapshots).not.toHaveBeenCalled();
    });

    it('shows a cancelled restore with the rerun recommendation, and the guidance of a finished one', () => {
      seed({
        run: {
          ...IDLE,
          status: 'cancelled',
          operation: 'restore',
          restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
          restoreGuidance: { planReportAvailable: true, items: [{ kind: 'tls', state: 'empty' }] },
        },
      });
      renderSection();
      const result = screen.getByTestId('backup-restore-result');
      expect(result.textContent).toContain('backup.restore.status.cancelled');
      expect(result.textContent).toContain('backup.restore.cancelledDetail');
      expect(screen.getByTestId('backup-restore-guidance')).toBeInTheDocument();
    });

    it('still hides the previous result and guidance behind a refusal (verify8 신규-A)', () => {
      seed({
        run: {
          ...IDLE,
          status: 'succeeded',
          operation: 'restore',
          restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' },
          restoreGuidance: { planReportAvailable: true, items: [{ kind: 'tls', state: 'kept' }] },
        },
        restoreRejection: 'snapshot-missing',
        restoreRoundSuperseded: true,
      });
      renderSection();
      expect(screen.getByTestId('backup-restore-rejected')).toBeInTheDocument();
      expect(screen.queryByTestId('backup-restore-result')).toBeNull();
      expect(screen.queryByTestId('backup-restore-guidance')).toBeNull();
    });

    it('shows no restore block for a backup round', () => {
      seed({ run: { ...IDLE, status: 'succeeded', operation: 'backup' } });
      renderSection();
      expect(screen.queryByTestId('backup-restore-result')).toBeNull();
      expect(screen.queryByTestId('backup-restore-progress')).toBeNull();
    });
  });

  it('compares with the previous snapshot and renders the aggregate diff panel', () => {
    seed({
      diff: {
        fromId: 'a'.repeat(64),
        toId: 'b'.repeat(64),
        added: 3,
        removed: 1,
        changed: 2,
        entries: [{ path: '/C/Users/o/.hammoc/snippets/s1.md', kind: 'changed' }],
        entriesTruncated: true,
      },
    });
    renderSection();
    open();

    // The newest snapshot's "compare with previous" targets the next-older one.
    fireEvent.click(screen.getAllByText('backup.restore.diffPrevious')[0]);
    expect(loadDiff).toHaveBeenCalledWith('a'.repeat(64), 'b'.repeat(64));

    const panel = screen.getByTestId('backup-diff-panel');
    expect(panel.textContent).toContain('"added":3');
    expect(panel.textContent).toContain('backup.restore.diffTruncated');
  });
});
