/**
 * Story 49.6: the capacity meter — a round-finished SUBSCRIBER plus a manual refresh.
 *
 * ## What this service is, and is not
 *
 * It owns exactly one thing: turning `restic stats` into a persisted size measurement, at
 * exactly two moments (SM Decision 1) — right after a backup round leaves a snapshot behind
 * (the 49.5 monitor's firing condition, verbatim), and when the owner presses refresh. There
 * is no poller, no timer, and no periodic measurement; `GET /status` carries persisted
 * values only (zero remote round-trips — the 49.1 status/snapshots split, mirrored).
 *
 * Measurement is the ONLY restic interaction, through the wrapper's one new method. Nothing
 * here can reach `forget`/`prune`/`unlock` — those exist solely as display-only strings in
 * `utils/backupMaintenanceGuidance.ts`, and the exhaustive argv test pins this service's
 * entire wrapper traffic to `stats` (Task 6.2).
 *
 * ## Failure isolation (AC1)
 *
 * The subscriber path is wrapped whole: a failed measurement is a log line, never a change
 * to the round's outcome, the schedule ledger, or anything the runner owns. `stats` is a
 * `--no-lock` read, so overlapping the next round is harmless — no runner lock is taken.
 */

import type { BackupCapacityMeasurement, BackupCapacityRefreshFailure, BackupRunState } from '@hammoc/shared';
import { backupRunService } from './backupRunService.js';
import { backupSettingsService, isBackupReady } from './backupSettingsService.js';
import { resticService } from './resticService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backupCapacityService');

/** Injection seam — the 49.3/49.5 skeleton: every collaborator replaceable, none required. */
export interface BackupCapacityServiceDeps {
  runner?: { onRoundFinished: typeof backupRunService.onRoundFinished };
  restic?: {
    stats: typeof resticService.stats;
    getBinaryStatus: typeof resticService.getBinaryStatus;
  };
  settings?: {
    getSummary: typeof backupSettingsService.getSummary;
    recordCapacityMeasurement: typeof backupSettingsService.recordCapacityMeasurement;
  };
  now?: () => number;
}

/** Outcome of one measurement attempt — a value either way (graceful shape). */
export type CapacityMeasureOutcome =
  | { ok: true; measurement: BackupCapacityMeasurement }
  | { ok: false; reason: BackupCapacityRefreshFailure; errorMessage?: string };

class BackupCapacityService {
  private unsubscribe: (() => void) | null = null;

  /**
   * The in-flight measurement, shared by every overlapping caller. A refresh click racing
   * the post-round automatic measurement must not run two `stats` processes for one answer;
   * joining the running one is the whole serialization this needs (Task 3.2 — deliberately
   * NOT the runner's preparation lock: stats is a lock-free read and may overlap a round).
   */
  private inFlight: Promise<CapacityMeasureOutcome> | null = null;

  private readonly deps: BackupCapacityServiceDeps;

  constructor(deps: BackupCapacityServiceDeps = {}) {
    this.deps = deps;
  }

  // ── lifecycle (idempotent start, paired stop — the 49.3/49.5 shape) ──

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.runner().onRoundFinished((state) => {
      // Listener contract is synchronous; the measurement is not. Detach and absorb every
      // failure here — nothing may propagate back into the runner (AC1).
      void this.handleRoundFinished(state).catch((err: unknown) => {
        log.warn(`capacity measurement failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // ── the two measurement moments ──

  /**
   * Post-round automatic measurement. Fires on exactly the rounds that left a snapshot
   * behind: backup rounds (absence of `operation` = backup — the 49.4 rule; restore is
   * explicitly excluded) whose result carries a snapshot id, which `succeeded` AND
   * `partial` both do. Exposed for tests — production traffic arrives via the subscription.
   */
  async handleRoundFinished(state: BackupRunState): Promise<void> {
    if (state.operation === 'restore') return;
    if (!state.result?.snapshotId) return;
    if (state.status !== 'succeeded' && state.status !== 'partial') return;

    const outcome = await this.measureNow();
    if (!outcome.ok) {
      log.warn(`post-round capacity measurement skipped: ${outcome.reason}`);
    }
  }

  /**
   * Measure right now — the refresh route's entry point (Task 3.2).
   *
   * Refuses without measuring when backup is not ready (destination/binary/credentials
   * incomplete): `stats` against a half-configured destination would only manufacture a
   * confusing failure reason for a screen that already shows which axis is missing.
   */
  async measureNow(): Promise<CapacityMeasureOutcome> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.measure().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async measure(): Promise<CapacityMeasureOutcome> {
    const [summary, binary] = await Promise.all([
      this.settings().getSummary(),
      this.restic().getBinaryStatus(),
    ]);
    if (!isBackupReady(summary, binary)) return { ok: false, reason: 'not-ready' };

    const result = await this.restic().stats();
    if (!result.ok) {
      return {
        ok: false,
        reason: result.reason,
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      };
    }

    // restic's raw field names stop here — the shared contract carries Hammoc names only
    // (the epic-wide rule), and only fields a spike confirmed meaningful (49.6 §2.2).
    const measurement: BackupCapacityMeasurement = {
      measuredAt: this.now(),
      totalBytes: result.stats.total_size ?? 0,
      ...(typeof result.stats.total_uncompressed_size === 'number'
        ? { uncompressedBytes: result.stats.total_uncompressed_size }
        : {}),
      ...(typeof result.stats.total_blob_count === 'number'
        ? { blobCount: result.stats.total_blob_count }
        : {}),
      ...(typeof result.stats.snapshots_count === 'number'
        ? { snapshotCount: result.stats.snapshots_count }
        : {}),
    };
    await this.settings().recordCapacityMeasurement(measurement);
    return { ok: true, measurement };
  }

  // ── seams ──

  private runner(): NonNullable<BackupCapacityServiceDeps['runner']> {
    return this.deps.runner ?? backupRunService;
  }

  private restic(): NonNullable<BackupCapacityServiceDeps['restic']> {
    return this.deps.restic ?? resticService;
  }

  private settings(): NonNullable<BackupCapacityServiceDeps['settings']> {
    return this.deps.settings ?? backupSettingsService;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}

export const backupCapacityService = new BackupCapacityService();
export { BackupCapacityService };
