import { describe, it, expect } from 'vitest';
import {
  BYTES_PER_GB,
  DISK_SPACE_CRITICAL_GB,
  DISK_SPACE_GB_MAX,
  DISK_SPACE_WARN_GB,
  diskVolumeLabel,
  resolveDiskSpaceThresholds,
} from '../constants/diskSpace.js';

describe('diskVolumeLabel', () => {
  it('names a Windows drive root by its letter and leaves other mounts as they are', () => {
    expect(diskVolumeLabel('C:\\')).toBe('C:');
    expect(diskVolumeLabel('d:/')).toBe('d:');
    expect(diskVolumeLabel('\\\\nas\\share\\')).toBe('\\\\nas\\share\\');
    expect(diskVolumeLabel('/home')).toBe('/home');
  });
});

describe('resolveDiskSpaceThresholds', () => {
  it('defaults when the keys are absent or not numbers', () => {
    const defaults = {
      warnBytes: DISK_SPACE_WARN_GB * BYTES_PER_GB,
      criticalBytes: DISK_SPACE_CRITICAL_GB * BYTES_PER_GB,
    };
    expect(resolveDiskSpaceThresholds({})).toEqual(defaults);
    expect(resolveDiskSpaceThresholds({ diskSpaceWarnGb: NaN, diskSpaceCriticalGb: Infinity })).toEqual(defaults);
    expect(resolveDiskSpaceThresholds({ diskSpaceWarnGb: '5', diskSpaceCriticalGb: null })).toEqual(defaults);
  });

  it('converts GB to bytes, fractions included', () => {
    expect(resolveDiskSpaceThresholds({ diskSpaceWarnGb: 10, diskSpaceCriticalGb: 0.25 })).toEqual({
      warnBytes: 10 * BYTES_PER_GB,
      criticalBytes: 0.25 * BYTES_PER_GB,
    });
  });

  it('keeps 0 — the off switch — and clamps the rest to [0, max]', () => {
    expect(resolveDiskSpaceThresholds({ diskSpaceWarnGb: 0, diskSpaceCriticalGb: -3 })).toEqual({
      warnBytes: 0,
      criticalBytes: 0,
    });
    expect(resolveDiskSpaceThresholds({ diskSpaceWarnGb: DISK_SPACE_GB_MAX * 10 }).warnBytes).toBe(
      DISK_SPACE_GB_MAX * BYTES_PER_GB,
    );
  });
});
