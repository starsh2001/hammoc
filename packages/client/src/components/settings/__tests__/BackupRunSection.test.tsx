// @vitest-environment jsdom
/**
 * Story 49.2: the run half of the backup screen.
 *
 * What is worth asserting here is what the owner would be misled by:
 *  - a start button that is off without saying which axis turned it off,
 *  - a redaction block that shows a value instead of a field path,
 *  - an unclassified report the owner cannot act on,
 *  - a first-backup notice that starts the round without being acknowledged.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BackupRunState, BackupSettingsSummary } from '@hammoc/shared';
import { BackupRunSection } from '../BackupRunSection';
import { useBackupStore } from '../../../stores/backupStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'en' },
  }),
}));

const startRun = vi.fn();
const cancelRun = vi.fn();
const classifyEntry = vi.fn();
const setIncludeFileHistory = vi.fn();
const dismissFirstBackupPrompt = vi.fn();
const subscribe = vi.fn(() => () => {});

const SETTINGS: BackupSettingsSummary = {
  machineId: 'm1',
  hasCredentials: true,
  passwordAcknowledged: true,
  enabled: true,
  includeFileHistory: false,
  classificationDecisions: { global: {}, project: {} },
};

const IDLE: BackupRunState = { status: 'idle', report: { unclassified: [], ignored: [] } };

function seed(run: Partial<BackupRunState> = {}, extra: Record<string, unknown> = {}): void {
  useBackupStore.setState({
    settings: SETTINGS,
    isBusy: false,
    firstBackupPrompt: false,
    targetsRejection: null,
    run: { ...IDLE, ...run },
    startRun,
    cancelRun,
    classifyEntry,
    setIncludeFileHistory,
    dismissFirstBackupPrompt,
    subscribe,
    ...extra,
  } as never);
}

const renderSection = (canRun = true, blockedReason = '') =>
  render(<BackupRunSection canRun={canRun} blockedReason={blockedReason} buttonClass="btn" />);

describe('BackupRunSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    startRun.mockResolvedValue(undefined);
    cancelRun.mockResolvedValue(undefined);
    classifyEntry.mockResolvedValue(undefined);
    setIncludeFileHistory.mockResolvedValue(undefined);
  });

  it('subscribes to progress exactly once per mount and releases on unmount', () => {
    const release = vi.fn();
    subscribe.mockReturnValue(release);
    seed();

    const { unmount } = renderSection();
    expect(subscribe).toHaveBeenCalledTimes(1);
    unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('disables the start button and names the blocking axis', () => {
    seed();
    renderSection(false, 'backup.run.blocked.notVerified');

    expect(screen.getByTestId('backup-run-start')).toBeDisabled();
    // A disabled button with no explanation is the thing that makes an owner file a bug.
    expect(screen.getByTestId('backup-run-blocked').textContent).toBe(
      'backup.run.blocked.notVerified',
    );
  });

  it('starts a round without an acknowledgement flag on the first attempt', () => {
    seed();
    renderSection();
    fireEvent.click(screen.getByTestId('backup-run-start'));
    expect(startRun).toHaveBeenCalledWith();
  });

  // RU-13.5 v2 #23: while the start request waits on the destination check, say so.
  it('shows a spinner and what it waits for while the start request is out, and nothing otherwise', () => {
    seed({}, { isBusy: true, isStartingRun: true });
    const { unmount } = renderSection();
    expect(screen.getByTestId('backup-run-start-spinner')).toBeInTheDocument();
    expect(screen.getByTestId('backup-run-checking').textContent).toBe('backup.run.checkingDestination');
    unmount();

    seed({}, { isBusy: false, isStartingRun: false });
    renderSection();
    expect(screen.queryByTestId('backup-run-start-spinner')).toBeNull();
    expect(screen.queryByTestId('backup-run-checking')).toBeNull();
  });

  it('swaps start for cancel while a round is running, and shows progress', () => {
    seed({
      status: 'running',
      incremental: true,
      progress: {
        percentDone: 0.42,
        filesDone: 13,
        totalFiles: 60,
        bytesDone: 70_709_816,
        totalBytes: 300_000_000,
        currentFile: '/C/Users/x/big/b21.bin',
        errorCount: 0,
      },
    });
    renderSection();

    expect(screen.queryByTestId('backup-run-start')).not.toBeInTheDocument();
    const progress = screen.getByTestId('backup-run-progress');
    expect(progress.textContent).toContain('42%');
    expect(progress.textContent).toContain('backup.run.progress.files:{"done":13,"total":60}');
    expect(progress.textContent).toContain('/C/Users/x/big/b21.bin');
    // restic 0.19.1 never emitted an ETA on a piped run, so the line is absent rather than faked.
    expect(progress.textContent).not.toContain('backup.run.progress.remaining');

    fireEvent.click(screen.getByTestId('backup-run-cancel'));
    expect(cancelRun).toHaveBeenCalledTimes(1);
  });

  it('reports a partial round as its own outcome, with the snapshot it did produce', () => {
    seed({
      status: 'partial',
      result: { snapshotId: '3b10e05f', filesNew: 61, filesChanged: 0, dataAdded: 16_055_825 },
      progress: { errorCount: 2 },
    });
    renderSection();

    const result = screen.getByTestId('backup-run-result');
    expect(result.textContent).toContain('backup.run.status.partial');
    // Exit code 3 still writes a snapshot; hiding the id would send the owner to re-run a round
    // that already produced something restorable.
    expect(result.textContent).toContain('3b10e05f');
    expect(result.textContent).toContain('MB');
  });

  it('says a locked repository is not worth retrying', () => {
    seed({ status: 'failed', failure: { reason: 'repo-locked', retryable: false } });
    renderSection();

    const result = screen.getByTestId('backup-run-result');
    expect(result.textContent).toContain('backup.verify.repoLocked');
    // Hammoc never runs `unlock`, so "retry" would be advice that loops forever.
    expect(result.textContent).toContain('backup.run.result.notRetryable');
  });

  // RU-13.5 v2 #15: a backup round is not a verification; the summary is the only clue left.
  it('names no verification when a round failed for an unknown reason, and shows the summary', () => {
    seed({
      status: 'failed',
      failure: { reason: 'unknown', retryable: true, errorMessage: 'backup round failed' },
    });
    renderSection();

    const result = screen.getByTestId('backup-run-result');
    expect(result.textContent).toContain('backup.unknownFailure');
    expect(result.textContent).not.toContain('backup.verify.unknown');
    expect(result.textContent).toContain('backup round failed');
  });

  // RU-13.5 v2 #7: a restore rides the same run state; this section must not describe it as a
  // backup (the restore section draws it).
  it('draws no progress, cancel or backup result for a restore round', () => {
    seed({ status: 'running', operation: 'restore', progress: { percentDone: 0.3, errorCount: 0 } });
    const view = renderSection();
    expect(screen.queryByTestId('backup-run-progress')).toBeNull();
    expect(screen.queryByTestId('backup-run-cancel')).toBeNull();
    // Backup and restore exclude each other — the start button says why it waits.
    expect(screen.getByTestId('backup-run-start')).toBeDisabled();
    expect(screen.getByTestId('backup-run-blocked').textContent).toBe('backup.run.blocked.restoreRunning');
    view.unmount();

    seed({ status: 'cancelled', operation: 'restore' });
    renderSection();
    expect(screen.queryByTestId('backup-run-result')).toBeNull();
    expect(screen.getByTestId('backup-run-start')).toBeEnabled();
  });

  it('tells the truth about what cancelling left behind', () => {
    seed({ status: 'cancelled' });
    renderSection();
    expect(screen.getByTestId('backup-run-result').textContent).toContain(
      'backup.run.cancelledDetail',
    );
  });

  it('shows redaction-blocked field paths and never a value', () => {
    seed({
      status: 'failed',
      failure: { reason: 'redaction-leak', retryable: false },
      report: {
        unclassified: [],
        ignored: [],
        redactionBlocked: { paths: ['telegram.botToken', 'legacyCopy'] },
      },
    });
    renderSection();

    const block = screen.getByTestId('backup-redaction-blocked');
    expect(block.textContent).toContain('telegram.botToken');
    expect(block.textContent).toContain('legacyCopy');
    expect(block.textContent).toContain('backup.run.redactionBlocked.body');
  });

  it('distinguishes "could not be redacted" from "redaction was blocked"', () => {
    // Different axes: one file was skipped and the round still ran; the other stopped the round.
    seed({
      status: 'succeeded',
      report: {
        unclassified: [],
        ignored: [],
        redactionSkipped: { files: ['C:/home/.hammoc/preferences.json'] },
      },
    });
    renderSection();

    expect(screen.getByTestId('backup-redaction-skipped')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-redaction-blocked')).not.toBeInTheDocument();
    expect(screen.getByTestId('backup-run-result').textContent).toContain(
      'backup.run.status.succeeded',
    );
  });

  it('offers include and ignore for each unclassified entry', () => {
    seed({
      status: 'succeeded',
      report: {
        unclassified: [{ scope: 'global', rootPath: 'C:/home/.hammoc', name: 'mystery.json' }],
        ignored: [],
      },
    });
    renderSection();

    const block = screen.getByTestId('backup-unclassified');
    expect(block.textContent).toContain('mystery.json');
    fireEvent.click(screen.getByText('backup.run.unclassified.include'));
    expect(classifyEntry).toHaveBeenCalledWith('global', 'mystery.json', 'include');

    fireEvent.click(screen.getByText('backup.run.unclassified.ignore'));
    expect(classifyEntry).toHaveBeenCalledWith('global', 'mystery.json', 'ignore');
  });

  it('lets an ignored entry be taken back', () => {
    seed({
      status: 'succeeded',
      report: {
        unclassified: [],
        ignored: [{ scope: 'project', rootPath: 'C:/p/.hammoc', name: 'stale.json' }],
      },
    });
    renderSection();

    fireEvent.click(screen.getByText('backup.run.unclassified.undo'));
    expect(classifyEntry).toHaveBeenCalledWith('project', 'stale.json', null);
  });

  it('explains a refused classification', () => {
    seed({}, { targetsRejection: 'protected-entry' });
    renderSection();
    expect(screen.getByTestId('backup-targets-rejected').textContent).toBe(
      'backup.run.rejected.protectedEntry',
    );
  });

  it('does not start the first backup until the notice is acknowledged', () => {
    seed({}, { firstBackupPrompt: true });
    renderSection();

    const dialog = screen.getByTestId('backup-first-run-dialog');
    expect(dialog.textContent).toContain('backup.run.firstBackup.body');
    // The size/duration warning is pointless if the owner cannot decline.
    expect(dialog.textContent).toContain('backup.run.firstBackup.background');

    fireEvent.click(screen.getByTestId('backup-first-run-confirm'));
    expect(startRun).toHaveBeenCalledWith(true);
  });

  it('closes the first-backup notice without starting anything', () => {
    seed({}, { firstBackupPrompt: true });
    renderSection();
    fireEvent.click(screen.getByText('backup.run.firstBackup.cancel'));
    expect(dismissFirstBackupPrompt).toHaveBeenCalledTimes(1);
    expect(startRun).not.toHaveBeenCalled();
  });

  // RU-13.3 v2 #30 — Escape is "later", through the shared stack (marked handled, so it does not
  // fall through to a layer underneath).
  it('Escape closes the first-backup notice without starting anything (RU-13.3 v2 #30)', () => {
    const fellThrough = vi.fn();
    const below = (e: KeyboardEvent) => { if (!e.defaultPrevented) fellThrough(); };
    window.addEventListener('keydown', below);
    try {
      seed({}, { firstBackupPrompt: true });
      renderSection();
      fireEvent.keyDown(screen.getByTestId('backup-first-run-dialog'), { key: 'Escape' });
      expect(dismissFirstBackupPrompt).toHaveBeenCalledTimes(1);
      expect(startRun).not.toHaveBeenCalled();
      expect(fellThrough).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', below);
    }
  });

  it('toggles the file-history opt-in, and locks it while a round is running', () => {
    seed();
    const { unmount } = renderSection();
    fireEvent.click(screen.getByTestId('backup-file-history-toggle'));
    expect(setIncludeFileHistory).toHaveBeenCalledWith(true);
    unmount();

    // Changing the target set mid-round would describe a plan the running backup is not using.
    seed({ status: 'running' });
    renderSection();
    expect(screen.getByTestId('backup-file-history-toggle')).toBeDisabled();
  });

  it('uses no id/htmlFor — SettingsPage mounts this section twice', () => {
    // Duplicate ids make every mobile label bind to the desktop input. 49.1 hit this in a
    // browser, so the rule is asserted rather than remembered.
    seed({}, { firstBackupPrompt: true });
    const { container } = renderSection();
    expect(container.querySelectorAll('[id]')).toHaveLength(0);
    expect(container.querySelectorAll('label[for]')).toHaveLength(0);
  });
});
