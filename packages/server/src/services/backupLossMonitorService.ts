/**
 * Story 49.5: the mass-loss monitor — a round-finished SUBSCRIBER, not a poller.
 *
 * ## What this service is, and is not
 *
 * It owns exactly one thing: the reaction to a finished backup round — pick the previous
 * same-machine snapshot, run one diff through the existing wrapper, judge it with the pure
 * detector, and (on an alert) persist + notify. Everything else is someone else's, on the
 * 49.3 scheduler's pattern: execution and the round lock are the runner's (this service
 * subscribes to `onRoundFinished` and never touches the runner's state or the schedule
 * ledger), aggregation is `utils/backupDiff.ts`'s, the verdict is
 * `utils/backupLossDetection.ts`'s, persistence is the settings service's.
 *
 * There is no scan and no poller (epic AC1): the ONLY detection input is the diff between
 * the snapshot a round just wrote and its predecessor. No new restic surface either — the
 * wrapper's existing `listSnapshots` (no-lock, 60s cap) and `diff` (no-lock, 120s cap) are
 * the whole interaction, so the whitelist and its exhaustive argv test stand unchanged.
 *
 * ## Failure isolation (AC1)
 *
 * Detection runs AFTER the round's outcome is sealed and entirely outside the runner's
 * lock (diff is read-only and lock-free, so overlapping the next round is harmless).
 * Every failure in here — listing, diff, judgment, persistence, notification — is logged
 * and swallowed: the 49.2 rule that a notification channel being down must never change
 * what the round was, applied to the whole detection pass.
 *
 * Swallowed is not silent, though (RU-13.4 v2 #12): a pass that could not list or diff never
 * judged its interval, and the next round compares only its own pair — so that stretch would
 * go unchecked with nobody told. Such a pass records a detection failure that the screen
 * shows and the owner is notified of once per stretch. The next pass that judges only ends the
 * stretch (the next failure notifies again): it judged its own pair, not the failed one, so the
 * notice stays until the owner dismisses it.
 *
 * ## Paths the owner took out of the backup (RU-13.4 v2 #14)
 *
 * A path the previous snapshot covered and this one does not, while it still exists on disk,
 * left the backup because the plan changed — file history switched off, an entry classified
 * "ignore", a project removed from Hammoc — not because it was lost, so its removals are not
 * counted. A dropped path that is gone from disk too still counts: that is the founding
 * incident's shape (a wiped root leaves the plan because there is nothing left to list).
 * A project MOVE is not recognised and may still alert — the owner chose to keep that (the
 * acknowledgement absorbs it).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { BackupLossAlert, BackupRunState } from '@hammoc/shared';
import { createDiffAccumulator } from '../utils/backupDiff.js';
import { collectRemovalDateEvidence, judgeMassLoss } from '../utils/backupLossDetection.js';
import { backupRunService } from './backupRunService.js';
import { backupSettingsService, type BackupRoundKey } from './backupSettingsService.js';
import { resticService, toSnapshotInternalPath, type ResticSnapshot } from './resticService.js';
import { notificationService } from './notificationService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backupLossMonitorService');

/** Injection seam — tests drive `handleRoundFinished` via the runner stand-in's listener. */
export interface BackupLossMonitorServiceDeps {
  runner?: { onRoundFinished: typeof backupRunService.onRoundFinished };
  restic?: {
    listSnapshots: typeof resticService.listSnapshots;
    diff: typeof resticService.diff;
  };
  settings?: {
    getSummary: typeof backupSettingsService.getSummary;
    recordLossAlert: typeof backupSettingsService.recordLossAlert;
    isSnapshotFromThisMachine: typeof backupSettingsService.isSnapshotFromThisMachine;
    recordLossDetectionFailure: typeof backupSettingsService.recordLossDetectionFailure;
    markLossDetectionJudged: typeof backupSettingsService.markLossDetectionJudged;
  };
  notify?: typeof notificationService.notifyMassLoss;
  notifyDetectionFailed?: typeof notificationService.notifyLossDetectionFailed;
  /** Does an absolute path exist on this machine's disk now? Defaults to `fs.stat`. */
  pathExists?: (absolutePath: string) => Promise<boolean>;
  now?: () => number;
}

/** Case-folded on Windows, where paths compare case-insensitively. */
function foldPath(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

async function defaultPathExists(absolutePath: string): Promise<boolean> {
  try {
    await fs.stat(absolutePath);
    return true;
  } catch {
    return false;
  }
}

/** Epoch ms of a snapshot's timestamp, or undefined when it fails to parse. */
function snapshotTime(snapshot: ResticSnapshot): number | undefined {
  if (!snapshot.time) return undefined;
  const parsed = Date.parse(snapshot.time);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** User-facing short form — the same 8-char convention the run result carries. */
function shortId(snapshot: ResticSnapshot): string {
  return snapshot.short_id ?? snapshot.id.slice(0, 8);
}

class BackupLossMonitorService {
  private unsubscribe: (() => void) | null = null;

  private readonly deps: BackupLossMonitorServiceDeps;

  constructor(deps: BackupLossMonitorServiceDeps = {}) {
    this.deps = deps;
  }

  // ── lifecycle (the 49.3 scheduler's shape: idempotent start, paired stop) ──

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.runner().onRoundFinished((state, _outcome, repository) => {
      // The listener contract is synchronous; the detection pass is not. Detach it and
      // absorb EVERY failure here — nothing may propagate back into the runner (AC1).
      void this.detect(state, repository).catch((err: unknown) => {
        log.warn(`mass-loss detection failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // ── the detection pass ──

  /**
   * One pass, for one finished round. Exposed for tests (no timers, no real listener
   * plumbing needed) — production traffic arrives only through the subscription.
   *
   * `repository` is the round's key — the repository its snapshot was written to. The listing
   * and the diff read THAT repository, not the configured one: a destination saved while the
   * round prepared or ran would otherwise send the pass looking for the snapshot where it was
   * never written, and leave the round's interval unjudged (RU-13.4 v2 verify16).
   */
  async detect(state: BackupRunState, repository: BackupRoundKey | undefined): Promise<void> {
    // Backup rounds only — restore rounds are explicitly excluded (absence = backup, the
    // 49.4 compatibility rule), and the snapshot-id filter drops everything else in one
    // judgment: cancelled/failed rounds and pre-round failures carry no snapshot id, while
    // `succeeded` AND `partial` (exit 3 — "the snapshot WAS written") both do. A loss that
    // coincides with a partial failure is the worst path, and detection must not sit it out
    // (SM Decision 6).
    if (state.operation === 'restore') return;
    const toShortId = state.result?.snapshotId;
    if (!toShortId) return;
    if (state.status !== 'succeeded' && state.status !== 'partial') return;

    // The runner hands a key to every round that wrote a snapshot; without one the pass cannot
    // know where the snapshot lives, and guessing the configured repository is the bug above.
    if (!repository) return this.detectionFailed(`snapshot ${toShortId} has no round repository`);

    const listed = await this.restic().listSnapshots(repository);
    if (!listed.ok) return this.detectionFailed(`snapshot listing failed (${listed.reason})`);

    const current = listed.snapshots.find((snapshot) => snapshot.id.startsWith(toShortId));
    if (!current) return this.detectionFailed(`snapshot ${toShortId} not in listing`);
    const currentTime = snapshotTime(current);
    if (currentTime === undefined) {
      return this.detectionFailed(`snapshot ${toShortId} has no parseable time`);
    }

    // Predecessor = the time-wise previous SAME-MACHINE snapshot (Task 4.2). The judgment
    // is 49.4's single same-machine function — never restic's `parent` field, which goes
    // orphan whenever the target-path list changes (the `--group-by host` finding: restic
    // matches host AND the exact path list, so adding one project breaks the chain).
    // "Same machine" means the round's identity — the key's machine id, which also names the
    // repository path just listed — never the id configured now: a reconnect adopted while the
    // round ran would otherwise filter out every predecessor and pass the round as a first
    // backup, silently (RU-13.4 v2 verify17 신규-C).
    let previous: ResticSnapshot | undefined;
    let previousTime = -Infinity;
    for (const candidate of listed.snapshots) {
      if (candidate.id === current.id) continue;
      const time = snapshotTime(candidate);
      if (time === undefined || time >= currentTime || time <= previousTime) continue;
      if (!(await this.settings().isSnapshotFromThisMachine(candidate, repository.machineId))) continue;
      previous = candidate;
      previousTime = time;
    }
    if (!previous) {
      // First backup — nothing to diff against: judged, trivially.
      await this.settings().markLossDetectionJudged(this.now());
      return;
    }

    // One diff, streamed: the accumulator keeps the exhaustive counts (one place, 49.4's),
    // and the observer feeds the age evidence — the detector never parses lines itself.
    // Removals under a path the owner took out of the plan are set aside (#14, module note).
    const droppedRoots = await this.droppedPlanRoots(previous, current);
    let droppedRemoved = 0;
    const evidence: number[] = [];
    const accumulator = createDiffAccumulator(previous.id, current.id, (entry) => {
      if (entry.kind === 'removed' && droppedRoots.length > 0) {
        const key = foldPath(entry.path);
        if (droppedRoots.some((root) => key === root || key.startsWith(`${root}/`))) {
          droppedRemoved += 1;
          return;
        }
      }
      collectRemovalDateEvidence(entry, evidence);
    });
    const diffResult = await this.restic().diff(
      previous.id,
      current.id,
      {
        onLine: (line, stream) => {
          if (stream === 'stdout') accumulator.consumeLine(line);
        },
      },
      repository,
    );
    if (diffResult.code !== 0) return this.detectionFailed(`diff exited ${diffResult.code}`);

    const summary = await this.settings().getSummary();
    const aggregate = accumulator.result();
    // The ratio denominator is the PREVIOUS snapshot's own file count (0.17+ summary field,
    // free with the listing — never a per-snapshot `stats` round-trip), less what the owner
    // took out: the ratio asks what share of what is still backed up went missing.
    const previousFileCount =
      typeof previous.summary?.total_files_processed === 'number'
        ? previous.summary.total_files_processed - droppedRemoved
        : undefined;
    const verdict = judgeMassLoss({
      removed: aggregate.removed - droppedRemoved,
      removedDateEvidence: evidence,
      ...(previousFileCount !== undefined && previousFileCount > 0 ? { previousFileCount } : {}),
      thresholds: summary.lossThresholds,
      now: this.now(),
    });
    await this.settings().markLossDetectionJudged(this.now());
    if (verdict.verdict !== 'alert') return;

    const alert: BackupLossAlert = {
      fromId: shortId(previous),
      toId: shortId(current),
      fromTime: previousTime,
      toTime: currentTime,
      removed: verdict.removed,
      ...(verdict.removedRatio !== undefined ? { removedRatio: verdict.removedRatio } : {}),
      detectedAt: this.now(),
      acknowledged: false,
    };

    // Same interval already on file (acknowledged or not) → no rewrite, no re-notification
    // (AC5). A new interval replaces the record and speaks once.
    const { recorded } = await this.settings().recordLossAlert(alert);
    if (!recorded) return;

    log.warn(
      `mass loss detected: ${verdict.removed} files removed between ${alert.fromId} and ${alert.toId}`,
    );
    await this.notify()({
      removed: verdict.removed,
      fromTime: alert.fromTime,
      toTime: alert.toTime,
    });
  }

  /**
   * The previous snapshot's paths this one no longer covers but that still exist on disk —
   * taken out of the plan by the owner (#14). Snapshot-internal form, case-folded on Windows,
   * to match diff entry paths.
   */
  private async droppedPlanRoots(previous: ResticSnapshot, current: ResticSnapshot): Promise<string[]> {
    const fold = (p: string): string => foldPath(path.resolve(p));
    const kept = new Set((current.paths ?? []).map(fold));
    const roots: string[] = [];
    for (const recorded of previous.paths ?? []) {
      if (kept.has(fold(recorded))) continue;
      if (await this.pathExists()(recorded)) roots.push(foldPath(toSnapshotInternalPath(recorded)));
    }
    return roots;
  }

  /** The pass could not judge its interval (#12): recorded for the screen, the first of a stretch notifies. */
  private async detectionFailed(why: string): Promise<void> {
    log.warn(`mass-loss detection could not run: ${why}`);
    const at = this.now();
    const { first } = await this.settings().recordLossDetectionFailure(at);
    if (first) await this.notifyDetectionFailed()(at);
  }

  // ── seams ──

  private runner(): NonNullable<BackupLossMonitorServiceDeps['runner']> {
    return this.deps.runner ?? backupRunService;
  }

  private restic(): NonNullable<BackupLossMonitorServiceDeps['restic']> {
    return this.deps.restic ?? resticService;
  }

  private settings(): NonNullable<BackupLossMonitorServiceDeps['settings']> {
    return this.deps.settings ?? backupSettingsService;
  }

  private notify(): NonNullable<BackupLossMonitorServiceDeps['notify']> {
    return this.deps.notify ?? notificationService.notifyMassLoss.bind(notificationService);
  }

  private notifyDetectionFailed(): NonNullable<BackupLossMonitorServiceDeps['notifyDetectionFailed']> {
    return (
      this.deps.notifyDetectionFailed ??
      notificationService.notifyLossDetectionFailed.bind(notificationService)
    );
  }

  private pathExists(): NonNullable<BackupLossMonitorServiceDeps['pathExists']> {
    return this.deps.pathExists ?? defaultPathExists;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}

export const backupLossMonitorService = new BackupLossMonitorService();
export { BackupLossMonitorService };
