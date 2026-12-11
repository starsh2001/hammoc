/**
 * Disk-space monitor wire types (2026-10-11).
 *
 * A full disk fails Hammoc's work silently — the engine drops conversation
 * record lines it cannot write, with no error on the stream. The server
 * watches the free space of every volume the work lands on (conversation
 * records, Hammoc's own data, the OS temp folder, the projects being worked
 * in). A volume below the warning threshold is reported to every browser
 * (`GET /api/system/disk-space` + the `disk:space-change` push); below the
 * critical threshold a script run holds its next turn until space comes back
 * (`RunnerInstanceRow.waitingForDisk`). Thresholds: constants/diskSpace.ts.
 */

/** 'low' = below the warning threshold; 'critical' = below the critical one. */
export type DiskSpaceLevel = 'low' | 'critical';

/** One volume below the warning threshold. */
export interface DiskSpaceVolume {
  /** Where the volume is mounted — a drive root on Windows (`C:\`), a mount path elsewhere. */
  mount: string;
  freeBytes: number;
  totalBytes: number;
  level: DiskSpaceLevel;
  /** The threshold of `level` this volume is judged against: the configured one, or,
   * on a volume too small for it, its share of the volume's size (lower than the
   * configured one then). */
  thresholdBytes: number;
  /** When the volume reached this level (ISO 8601) — a warning's identity. */
  since: string;
}

/** `GET /api/system/disk-space` and the `disk:space-change` payload. */
export interface DiskSpaceStatus {
  /** Volumes below the warning threshold, critical ones first. Empty = all clear. */
  volumes: DiskSpaceVolume[];
  /** The configured thresholds in bytes (0 = that one is off). A small volume may be
   * judged against less — its `thresholdBytes`. */
  warnBytes: number;
  criticalBytes: number;
}

/** A volume a script run's next turn waits on — below the critical threshold. */
export interface DiskSpaceWait {
  mount: string;
  freeBytes: number;
  /** The threshold the volume must clear before the run goes on — on a volume too
   * small for the configured one, its share of the volume's size. */
  criticalBytes: number;
}
