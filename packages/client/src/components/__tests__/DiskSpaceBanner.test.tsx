/**
 * DiskSpaceBanner (2026-10-11) — a disk Hammoc works on below the warning
 * threshold shows on the home / project / chat screens: the drive, what is
 * left and the threshold; amber while low, red once critical. Closing hides
 * that one warning; the same drive getting worse shows again.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { DiskSpaceVolume } from '@hammoc/shared';

vi.mock('../../services/api/diskSpace', () => ({ diskSpaceApi: { getStatus: vi.fn() } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Echo the key plus the interpolated values so they are assertable without coupling to copy.
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key,
    i18n: { language: 'en' },
  }),
}));

import { DiskSpaceBanner } from '../DiskSpaceBanner';
import { useDiskSpaceStore } from '../../stores/diskSpaceStore';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const THRESHOLDS = { warnBytes: 2 * GB, criticalBytes: 0.5 * GB };

const volume = (overrides: Partial<DiskSpaceVolume> = {}): DiskSpaceVolume => ({
  mount: 'C:\\',
  freeBytes: 1.5 * GB,
  totalBytes: 931 * GB,
  level: 'low',
  thresholdBytes: overrides.level === 'critical' ? THRESHOLDS.criticalBytes : THRESHOLDS.warnBytes,
  since: '2026-10-10T14:16:00.000Z',
  ...overrides,
});

function renderBanner(volumes: DiskSpaceVolume[]) {
  useDiskSpaceStore.setState({ status: { volumes, ...THRESHOLDS } });
  return render(<DiskSpaceBanner />);
}

describe('DiskSpaceBanner', () => {
  beforeEach(() => {
    localStorage.clear();
    useDiskSpaceStore.setState({ status: null, dismissed: [] });
  });

  it('stays silent while every disk is above the warning threshold', () => {
    renderBanner([]);
    expect(screen.queryByTestId('disk-space-banner')).toBeNull();
  });

  it('a low disk names the drive, what is left and the warning threshold', () => {
    renderBanner([volume()]);
    expect(screen.getByTestId('disk-space-banner').getAttribute('data-level')).toBe('low');
    expect(screen.getByText('diskSpace.low.title:drive=C:,free=1.5 GB')).toBeTruthy();
    expect(screen.getByTestId('disk-space-warning-detail').textContent).toBe('diskSpace.low.detail:threshold=2.0 GB');
  });

  it('a critical disk turns the banner red and names the stop threshold — one row per drive', () => {
    renderBanner([volume({ level: 'critical', freeBytes: 120 * MB }), volume({ mount: 'D:\\', freeBytes: 1 * GB })]);
    expect(screen.getByTestId('disk-space-banner').getAttribute('data-level')).toBe('critical');
    expect(screen.getAllByTestId('disk-space-warning')).toHaveLength(2);
    expect(screen.getByText('diskSpace.critical.title:drive=C:,free=120 MB')).toBeTruthy();
    expect(screen.getAllByTestId('disk-space-warning-detail')[0].textContent).toBe(
      'diskSpace.critical.detail:threshold=512 MB',
    );
  });

  it('RU-13.3 v2 #17: a small drive names the lowered threshold it is judged against, and says so', () => {
    renderBanner([
      volume({ mount: '/tmp', totalBytes: 1 * GB, freeBytes: 300 * MB, thresholdBytes: 512 * MB }),
      volume({ mount: '/', freeBytes: 1 * GB }),
    ]);
    const [small, big] = screen.getAllByTestId('disk-space-warning-detail');
    expect(small.textContent).toBe(
      'diskSpace.low.detail:threshold=512 MB diskSpace.scaledThreshold:configured=2.0 GB,total=1.0 GB',
    );
    // A drive judged against the configured threshold carries no note.
    expect(big.textContent).toBe('diskSpace.low.detail:threshold=2.0 GB');
    expect(screen.getAllByTestId('disk-space-warning-scaled')).toHaveLength(1);
  });

  it('closing hides that warning — the same drive getting worse shows again', () => {
    renderBanner([volume()]);
    fireEvent.click(screen.getByTestId('disk-space-dismiss'));
    expect(screen.queryByTestId('disk-space-banner')).toBeNull();

    act(() =>
      useDiskSpaceStore.getState().apply({
        volumes: [volume({ level: 'critical', freeBytes: 100 * MB, since: '2026-10-10T14:20:00.000Z' })],
        ...THRESHOLDS,
      }),
    );
    expect(screen.getByTestId('disk-space-banner').getAttribute('data-level')).toBe('critical');
  });
});
