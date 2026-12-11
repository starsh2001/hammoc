/**
 * BackupLossAlertBanner (Story 49.5 AC3/AC5).
 *
 * What matters here: the banner appears ONLY for an unacknowledged alert (silence is the
 * normal state and must stay silent), the acknowledgement names the alert's own interval
 * (so a stale banner cannot erase a newer alert server-side), and the home mount's
 * autoLoad is what triggers the status read — the settings mount adds none.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { BackupLossAlert } from '@hammoc/shared';
import { BackupLossAlertBanner } from '../BackupLossAlertBanner';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key,
    i18n: { language: 'en' },
  }),
}));

const mockLoad = vi.fn();
const mockAck = vi.fn();
const mockDismiss = vi.fn();
let mockSettings: {
  lossAlert?: BackupLossAlert;
  lossDetectionFailure?: { since: number; lastAt: number; judgedAt?: number };
} | null = null;

vi.mock('../../stores/backupStore', () => ({
  useBackupStore: () => ({
    settings: mockSettings,
    isBusy: false,
    load: mockLoad,
    acknowledgeLossAlert: mockAck,
    dismissLossDetectionFailure: mockDismiss,
  }),
}));

const ALERT: BackupLossAlert = {
  fromId: 'deadbeef',
  toId: 'cafebabe',
  fromTime: Date.UTC(2026, 8, 10, 12),
  toTime: Date.UTC(2026, 8, 11, 12),
  removed: 9914,
  removedRatio: 0.99,
  detectedAt: Date.UTC(2026, 8, 11, 13),
  acknowledged: false,
};

function renderBanner(autoLoad = false) {
  return render(
    <MemoryRouter>
      <BackupLossAlertBanner autoLoad={autoLoad} />
    </MemoryRouter>,
  );
}

describe('BackupLossAlertBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSettings = null;
  });

  it('renders nothing before settings arrive', () => {
    renderBanner();
    expect(screen.queryByTestId('backup-loss-alert-banner')).toBeNull();
  });

  it('renders nothing when no alert exists', () => {
    mockSettings = {};
    renderBanner();
    expect(screen.queryByTestId('backup-loss-alert-banner')).toBeNull();
  });

  it('renders nothing for an ACKNOWLEDGED alert — the record survives, the banner does not', () => {
    mockSettings = { lossAlert: { ...ALERT, acknowledged: true } };
    renderBanner();
    expect(screen.queryByTestId('backup-loss-alert-banner')).toBeNull();
  });

  it('shows count and interval for an unacknowledged alert, with a restore link', () => {
    mockSettings = { lossAlert: ALERT };
    renderBanner();
    const banner = screen.getByTestId('backup-loss-alert-banner');
    expect(banner.textContent).toContain('count=9914');
    expect(banner.textContent).toContain('backupLossAlert.range');
    // The restore entry point (AC3) — a link into the settings backup tab itself, not the
    // settings landing page (RU-13.5 v2 #10: bare /settings opens the global tab).
    expect(screen.getByText('backupLossAlert.restoreLink').closest('a')).toHaveAttribute(
      'href',
      '/settings/backup',
    );
  });

  it('omits the interval line when the snapshot times are unknown', () => {
    mockSettings = {
      lossAlert: { ...ALERT, fromTime: undefined, toTime: undefined },
    };
    renderBanner();
    expect(screen.getByTestId('backup-loss-alert-banner').textContent).not.toContain(
      'backupLossAlert.range',
    );
  });

  it('acknowledges with the alert\'s OWN interval — the stale-banner race is closed server-side', () => {
    mockSettings = { lossAlert: ALERT };
    renderBanner();
    fireEvent.click(screen.getByText('backupLossAlert.acknowledge'));
    expect(mockAck).toHaveBeenCalledWith('deadbeef', 'cafebabe');
  });

  // RU-13.4 v2 #12: a check that could not run is shown, on its own or beside an alert.
  it('shows the detection-failure notice with the stretch start and a backup link', () => {
    mockSettings = { lossDetectionFailure: { since: Date.UTC(2026, 8, 10, 12), lastAt: Date.UTC(2026, 8, 11, 12) } };
    renderBanner();
    const notice = screen.getByTestId('backup-loss-detection-failed-banner');
    expect(notice.textContent).toContain('backupLossAlert.detectionFailed.title');
    expect(notice.textContent).toContain('backupLossAlert.detectionFailed.message:since=');
    expect(notice.querySelector('a')?.getAttribute('href')).toBe('/settings/backup');
    expect(screen.queryByTestId('backup-loss-alert-banner')).toBeNull();
  });

  it('shows both when an alert and a later failed check coexist', () => {
    mockSettings = { lossAlert: ALERT, lossDetectionFailure: { since: 1, lastAt: 2 } };
    renderBanner();
    expect(screen.getByTestId('backup-loss-alert-banner')).toBeTruthy();
    expect(screen.getByTestId('backup-loss-detection-failed-banner')).toBeTruthy();
  });

  // verify3: a later check that judged did not judge the failed stretch — the notice stays,
  // and the owner dismisses it, naming its own start.
  it('keeps the notice after a later check judged, and dismisses it by its own start', () => {
    mockSettings = { lossDetectionFailure: { since: 1_000, lastAt: 1_000, judgedAt: 2_000 } };
    renderBanner();
    expect(screen.getByTestId('backup-loss-detection-failed-banner')).toBeTruthy();
    fireEvent.click(screen.getByText('backupLossAlert.detectionFailed.dismiss'));
    expect(mockDismiss).toHaveBeenCalledWith(1_000);
  });

  it('autoLoad triggers exactly one status read; without it, none', () => {
    renderBanner(true);
    expect(mockLoad).toHaveBeenCalledTimes(1);

    mockLoad.mockClear();
    renderBanner(false);
    expect(mockLoad).not.toHaveBeenCalled();
  });
});
