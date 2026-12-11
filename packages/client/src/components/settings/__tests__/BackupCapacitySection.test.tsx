// @vitest-environment jsdom
/**
 * Story 49.6: the capacity section.
 *
 * What is worth asserting is what protects the two design lines:
 *  - the no-cleanup default is on screen unconditionally, and the threshold card appears
 *    only when a SET threshold is actually exceeded (default unset = no card);
 *  - the manual-procedure area contains copy buttons and nothing that executes — a delete
 *    or cleanup ACTION in this section is the regression this suite exists to catch.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { BackupMaintenanceGuidance, BackupSettingsSummary } from '@hammoc/shared';
import { toast } from 'sonner';
import { BackupCapacitySection } from '../BackupCapacitySection';
import { useBackupStore } from '../../../stores/backupStore';
import { backupApi } from '../../../services/api/backupApi';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('react-i18next', () => ({
  // Something in the import graph runs `.use(initReactI18next)` at module load — the mock
  // must provide it or the suite fails to collect (the AccountSettingsSection precedent).
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'en' },
  }),
}));

const refreshCapacity = vi.fn();
// The store's own action, taken before `seed` swaps in the mock — for the request-failure path.
const realRefreshCapacity = useBackupStore.getState().refreshCapacity;
const setCapacityThreshold = vi.fn();
const loadMaintenanceGuidance = vi.fn();

const GIB = 1024 * 1024 * 1024;

const MEASURED_SETTINGS = {
  machineId: 'machine-1',
  capacity: {
    last: { measuredAt: Date.parse('2026-09-14T10:00:00+09:00'), totalBytes: 6 * GIB, snapshotCount: 12 },
    history: [
      { measuredAt: Date.parse('2026-08-14T10:00:00+09:00'), totalBytes: 5 * GIB },
      { measuredAt: Date.parse('2026-09-14T10:00:00+09:00'), totalBytes: 6 * GIB },
    ],
    monthlyGrowthBytes: GIB,
  },
  capacityThresholds: {},
} as unknown as BackupSettingsSummary;

const GUIDANCE: BackupMaintenanceGuidance = {
  repositoryPath: 'D:\\backup\\hammoc\\machine-1',
  destinationKind: 'local',
  steps: [
    { id: 'env-repository', commands: ['$env:RESTIC_REPOSITORY = "D:\\backup\\hammoc\\machine-1"'] },
    { id: 'env-password', commands: ['$env:RESTIC_PASSWORD = "<password>"'] },
    { id: 'forget', commands: ['restic forget --keep-within 90d'] },
    { id: 'prune', commands: ['restic prune'] },
    { id: 'unlock', commands: ['restic unlock'] },
    { id: 'delete-locks', commands: ['Remove-Item "D:\\backup\\hammoc\\machine-1\\locks\\*" -Force'] },
    { id: 'no-lock-reads', commands: [] },
  ],
};

function seed(extra: Record<string, unknown> = {}): void {
  useBackupStore.setState({
    settings: MEASURED_SETTINGS,
    isBusy: false,
    capacityError: null,
    isCapacityRefreshing: false,
    maintenanceGuidance: null,
    maintenanceError: null,
    isMaintenanceLoading: false,
    refreshCapacity,
    setCapacityThreshold,
    loadMaintenanceGuidance,
    ...extra,
  } as never);
}

const renderSection = () =>
  render(<BackupCapacitySection buttonClass="btn" inputClass="inp" labelClass="lbl" />);

describe('BackupCapacitySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refreshCapacity.mockResolvedValue(undefined);
    setCapacityThreshold.mockResolvedValue(undefined);
    loadMaintenanceGuidance.mockResolvedValue(undefined);
  });

  it('renders the measurement, the growth trend, and the ALWAYS-ON no-cleanup notice', () => {
    seed();
    renderSection();
    expect(screen.getByTestId('backup-capacity-current').textContent).toContain('6.0 GB');
    expect(screen.getByTestId('backup-capacity-growth').textContent).toContain('1.0 GB');
    // Hard constraint 7: the notice does not depend on any state.
    expect(screen.getByTestId('backup-capacity-no-cleanup-note')).toBeInTheDocument();
  });

  it('renders guidance, not zeros, before the first measurement — notice still on', () => {
    seed({ settings: { machineId: 'machine-1', capacityThresholds: {} } });
    renderSection();
    expect(screen.getByTestId('backup-capacity-current').textContent).toContain(
      'backup.capacity.noMeasurement',
    );
    expect(screen.getByTestId('backup-capacity-no-cleanup-note')).toBeInTheDocument();
  });

  it('the refresh button triggers a manual measurement', () => {
    seed();
    renderSection();
    fireEvent.click(screen.getByTestId('backup-capacity-refresh'));
    expect(refreshCapacity).toHaveBeenCalledTimes(1);
  });

  it('shows the classified reason when a measurement failed', () => {
    seed({ capacityError: { reason: 'repo-locked' } });
    renderSection();
    expect(screen.getByTestId('backup-capacity-error').textContent).toContain(
      'backup.verify.repoLocked',
    );
  });

  // RU-13.5 v2 #15: a measurement is not a verification — the unknown cause must not borrow the
  // verify screen's line, and the server's summary stays as the only clue.
  it('names no verification when a measurement failed for an unknown reason', () => {
    seed({ capacityError: { reason: 'unknown', errorMessage: 'stats output unreadable' } });
    renderSection();
    const line = screen.getByTestId('backup-capacity-error').textContent;
    expect(line).toContain('backup.unknownFailure');
    expect(line).not.toContain('backup.verify.unknown');
    expect(line).toContain('stats output unreadable');
  });

  it('a refresh request that never reached the server reads as an unknown failure, not verification', async () => {
    vi.spyOn(backupApi, 'refreshCapacity').mockRejectedValueOnce(new Error('Request failed with status 502'));
    seed({ refreshCapacity: realRefreshCapacity });
    renderSection();
    await act(async () => {
      fireEvent.click(screen.getByTestId('backup-capacity-refresh'));
    });
    const line = screen.getByTestId('backup-capacity-error').textContent;
    expect(line).toContain('backup.unknownFailure');
    expect(line).not.toContain('backup.verify.unknown');
    expect(line).toContain('Request failed with status 502');
  });

  it('saves the threshold in bytes (GB input) and clears it with null', () => {
    seed({ settings: { ...MEASURED_SETTINGS, capacityThresholds: { warnBytes: 5 * GIB } } });
    renderSection();

    fireEvent.change(screen.getByTestId('backup-capacity-threshold-input'), {
      target: { value: '8' },
    });
    fireEvent.click(screen.getByTestId('backup-capacity-threshold-save'));
    expect(setCapacityThreshold).toHaveBeenCalledWith(8 * GIB);

    fireEvent.click(screen.getByTestId('backup-capacity-threshold-clear'));
    expect(setCapacityThreshold).toHaveBeenCalledWith(null);
  });

  // RU-13.5 v2 #22: the input shows the stored threshold — never a "0" that cannot be stored.
  it.each([
    [1074, '0.000001'],
    [Math.round(0.03 * GIB), '0.03'],
    [Math.round(1.25 * GIB), '1.3'],
    [1234 * GIB, '1,234'],
  ])('a stored threshold of %i bytes shows as %s GB in the input', (warnBytes, shown) => {
    seed({ settings: { ...MEASURED_SETTINGS, capacityThresholds: { warnBytes } } });
    renderSection();
    expect(screen.getByTestId('backup-capacity-threshold-input')).toHaveAttribute('placeholder', shown);
  });

  it('shows the guidance card only when a SET threshold is exceeded', () => {
    // Unset threshold (the default): no card, however big the repository is.
    seed();
    const { unmount } = renderSection();
    expect(screen.queryByTestId('backup-capacity-card')).toBeNull();
    unmount();

    // Set and exceeded (6 GiB measured > 5 GiB threshold): the card appears — words only.
    seed({ settings: { ...MEASURED_SETTINGS, capacityThresholds: { warnBytes: 5 * GIB } } });
    const second = renderSection();
    expect(screen.getByTestId('backup-capacity-card')).toBeInTheDocument();
    second.unmount();

    // Set but not exceeded: no card.
    seed({ settings: { ...MEASURED_SETTINGS, capacityThresholds: { warnBytes: 10 * GIB } } });
    renderSection();
    expect(screen.queryByTestId('backup-capacity-card')).toBeNull();
  });

  it('opens the manual procedure on demand and renders copyable commands', () => {
    seed();
    const first = renderSection();
    fireEvent.click(screen.getByTestId('backup-capacity-maintenance-toggle'));
    expect(loadMaintenanceGuidance).toHaveBeenCalledTimes(1);
    first.unmount();

    seed({ maintenanceGuidance: GUIDANCE });
    renderSection();
    fireEvent.click(screen.getByTestId('backup-capacity-maintenance-toggle'));
    const block = screen.getByTestId('backup-capacity-maintenance');
    expect(block.textContent).toContain('restic forget --keep-within 90d');
    expect(block.textContent).toContain('restic prune');
    expect(block.textContent).toContain('restic unlock');
    // The password is a placeholder — the value never reaches this screen.
    expect(block.textContent).toContain('<password>');
  });

  // RU-13.5 v2 #5: the commands name one repository, so they are never reused across openings
  // or across a change of destination / machine id.
  it('re-reads the procedure on every opening and when the repository changes while open', () => {
    seed({ maintenanceGuidance: GUIDANCE });
    const view = renderSection();
    const toggle = screen.getByTestId('backup-capacity-maintenance-toggle');
    fireEvent.click(toggle);
    expect(loadMaintenanceGuidance).toHaveBeenCalledTimes(1);

    // A refresh carrying the same repository (new object, same content) is not a change.
    act(() => useBackupStore.setState({ settings: { ...MEASURED_SETTINGS } }));
    view.rerender(<BackupCapacitySection buttonClass="btn" inputClass="inp" labelClass="lbl" />);
    expect(loadMaintenanceGuidance).toHaveBeenCalledTimes(1);

    act(() =>
      useBackupStore.setState({
        settings: { ...MEASURED_SETTINGS, destination: { kind: 'local', path: 'E:\\other' } } as BackupSettingsSummary,
      }),
    );
    expect(loadMaintenanceGuidance).toHaveBeenCalledTimes(2);

    fireEvent.click(toggle); // close
    fireEvent.click(toggle); // reopen
    expect(loadMaintenanceGuidance).toHaveBeenCalledTimes(3);
  });

  // RU-13.5 v2 #6: the check means "it is on your clipboard" — never shown when it is not.
  it('shows the copied check only once the clipboard took the command', async () => {
    seed({ maintenanceGuidance: GUIDANCE });
    renderSection();
    fireEvent.click(screen.getByTestId('backup-capacity-maintenance-toggle'));
    const block = screen.getByTestId('backup-capacity-maintenance');
    const firstCopy = () => block.querySelector('button[aria-label="backup.capacity.maintenance.copyAriaLabel"]')!;

    // Plain-HTTP LAN access: no clipboard API at all.
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    await act(async () => fireEvent.click(firstCopy()));
    expect(toast.error).toHaveBeenCalledWith('backup.copyFailed');
    expect(block.querySelector('.text-green-500')).toBeNull();

    // A refused write.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    await act(async () => fireEvent.click(firstCopy()));
    expect(block.querySelector('.text-green-500')).toBeNull();

    // A write that went through.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    await act(async () => fireEvent.click(firstCopy()));
    expect(block.querySelector('.text-green-500')).not.toBeNull();
  });

  it('has ZERO execute/delete actions — every button in the procedure is a copy button (AC2/AC3)', () => {
    seed({ maintenanceGuidance: GUIDANCE });
    renderSection();
    fireEvent.click(screen.getByTestId('backup-capacity-maintenance-toggle'));

    const block = screen.getByTestId('backup-capacity-maintenance');
    const buttons = Array.from(block.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.getAttribute('aria-label')).toBe('backup.capacity.maintenance.copyAriaLabel');
    }
    // And the section as a whole exposes exactly the known controls — refresh, threshold
    // save, toggle, and copies. Nothing runs restic from here.
    const sectionButtons = Array.from(
      screen.getByTestId('backup-capacity-section').querySelectorAll('button'),
    );
    for (const button of sectionButtons) {
      const id = button.getAttribute('data-testid');
      const aria = button.getAttribute('aria-label');
      expect(
        id === 'backup-capacity-refresh' ||
          id === 'backup-capacity-threshold-save' ||
          id === 'backup-capacity-threshold-clear' ||
          id === 'backup-capacity-maintenance-toggle' ||
          aria === 'backup.capacity.maintenance.copyAriaLabel',
      ).toBe(true);
    }
  });
});
