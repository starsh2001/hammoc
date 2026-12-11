/**
 * Disk-space thresholds (2026-10-11) — global preferences in GB:
 *  - `diskSpaceWarnGb` (absent = DISK_SPACE_WARN_GB): below it every browser
 *    shows a warning banner and push/Telegram send one.
 *  - `diskSpaceCriticalGb` (absent = DISK_SPACE_CRITICAL_GB): below it a
 *    script run holds its next turn until space comes back.
 * 0 turns that one off. The preferences PATCH refuses a value outside
 * [0, DISK_SPACE_GB_MAX], but a stored value can still be anything (an older
 * save, a restored backup, a hand edit), so every reader goes through
 * `resolveDiskSpaceThresholds` / `resolveDiskSpaceGb`, never the raw keys.
 * A GB here is 1024³ bytes — what Windows Explorer and `df -h` call a GB.
 */
export const DISK_SPACE_WARN_GB = 2;
export const DISK_SPACE_CRITICAL_GB = 0.5;
export const DISK_SPACE_GB_MAX = 100_000;

export const BYTES_PER_GB = 1024 ** 3;

/** One threshold in effect, in GB: non-numbers fall back to `fallback`, numbers are clamped to [0, DISK_SPACE_GB_MAX]. */
export function resolveDiskSpaceGb(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(DISK_SPACE_GB_MAX, Math.max(0, value));
}

/** A volume as people name it: `C:` for a Windows drive root, the mount path
 * itself elsewhere (a UNC share, `/`, `/home`). */
export function diskVolumeLabel(mount: string): string {
  return /^[A-Za-z]:[\\/]$/.test(mount) ? mount.slice(0, 2) : mount;
}

/** The effective thresholds in bytes: non-numbers fall back to the defaults,
 * numbers are clamped to [0, DISK_SPACE_GB_MAX]. */
export function resolveDiskSpaceThresholds(prefs: {
  diskSpaceWarnGb?: unknown;
  diskSpaceCriticalGb?: unknown;
}): { warnBytes: number; criticalBytes: number } {
  return {
    warnBytes: Math.round(resolveDiskSpaceGb(prefs.diskSpaceWarnGb, DISK_SPACE_WARN_GB) * BYTES_PER_GB),
    criticalBytes: Math.round(resolveDiskSpaceGb(prefs.diskSpaceCriticalGb, DISK_SPACE_CRITICAL_GB) * BYTES_PER_GB),
  };
}
