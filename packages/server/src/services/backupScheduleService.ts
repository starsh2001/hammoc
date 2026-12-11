/**
 * Story 49.3: the backup scheduler — one resident timer calling 49.2's one entry point.
 *
 * ## What this service is, and is not
 *
 * It owns exactly three things: a 60-second unref'd `setInterval` that judges dueness, the
 * in-memory attempt/skip bookkeeping, and the notification *policy* for scheduled rounds
 * (the streak threshold and the recovery notice). Everything else is someone else's:
 * execution is `backupRunService.start({ trigger: 'schedule' })` — no backup logic is
 * duplicated here, and the overlap lock is 49.2's, consumed only through the `started:
 * false` return. The durable ledger (last success, failure counter) is the settings
 * service's, written by the RUNNER at round end — a fact of the round that must hold even
 * in an environment where this scheduler never started.
 *
 * ## Why the attempt timestamp is memory-only
 *
 * Dueness is judged against the last SUCCESS, so a failed round leaves the schedule due —
 * unsuppressed, that is a retry against a dead destination every 60 seconds (a restic
 * round-trip plus the 60s cap, every minute). The suppression ("last attempt + interval
 * must also have passed" — the epic's own "skip and wait for the next cycle" rule applied
 * to failures) needs only to survive between ticks. After a restart, one extra attempt is
 * indistinguishable from the boot catch-up and equally harmless: the lock and
 * single-execution guarantee are still there.
 */

import type {
  BackupRunState,
  BackupScheduleInterval,
  BackupScheduleState,
  BackupScheduleSkipReason,
  BackupSettingsSummary,
} from '@hammoc/shared';
import {
  backupSettingsService,
  repositoryKey,
  type BackupRunOutcomeRecord,
} from './backupSettingsService.js';
import { backupRunService } from './backupRunService.js';
import { notificationService } from './notificationService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backupScheduleService');

/** Tick cadence — the same 60s the residency idle sweep uses. Judgment only; cheap (local file read). */
const CHECK_INTERVAL_MS = 60_000;

/** The discrete-enum→milliseconds table. `'manual'` has no row because it never fires. */
const INTERVAL_MS: Record<Exclude<BackupScheduleInterval, 'manual'>, number> = {
  '6h': 6 * 60 * 60 * 1000,
  '12h': 12 * 60 * 60 * 1000,
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

/** Injection seam — tests drive `checkOnce()` directly, with no real timer and no real runner. */
export interface BackupScheduleServiceDeps {
  runner?: {
    start: typeof backupRunService.start;
    onRoundFinished: typeof backupRunService.onRoundFinished;
  };
  settings?: Pick<typeof backupSettingsService, 'getSummary' | 'recordRunOutcome' | 'verificationActivity'>;
  notify?: {
    failureStreak: (count: number) => Promise<void>;
    recovered: () => Promise<void>;
  };
  now?: () => number;
}

class BackupScheduleService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;

  /** Memory-only retry suppression — see the file header for why it is not persisted. */
  private lastAttemptAt: number | null = null;
  /**
   * The repository that attempt was aimed at (RU-13.4 v2 #25). The suppression is about a
   * repository that did not take a backup; once another repository is configured, it has had
   * no attempt at all and is due on its own ledger.
   */
  private lastAttemptRepository: string | undefined;
  /**
   * Whether that attempt was a not-ready refusal (RU-13.5 v2 verify14 #18, owner answer Q47 ⓐ).
   * Such a refusal is about a repository that was not ready THEN; once the same repository
   * passes a connection check afterwards, the suppression it set has nothing left to protect.
   * Same lifetime as the attempt it describes — the next attempt rewrites it, a restart clears it.
   */
  private lastAttemptNotReady = false;
  /** Memory-only; the next firing rewrites it, a restart clears it, both are fine. */
  private lastSkip: BackupScheduleState['lastSkip'];
  /** When the last dueness judgment ran — memory-only, it only places the NEXT tick for the screen. */
  private lastTickAt: number | null = null;

  private readonly deps: BackupScheduleServiceDeps;

  constructor(deps: BackupScheduleServiceDeps = {}) {
    this.deps = deps;
  }

  // ── lifecycle ──

  /**
   * Begin the resident sweep. Idempotent — the duplicate-start guard is what keeps a
   * `--watch` restart from stacking two timers (the household discipline every resident
   * timer in this server follows, even though unref means a leak would not hold the
   * process open).
   *
   * The immediate first check is AC3's boot catch-up: a cycle that expired while Hammoc
   * was off fires once, now. Because dueness is "last success + interval", several missed
   * cycles still mean exactly one catch-up run — there is no backlog to drain.
   */
  start(): void {
    if (this.timer) return;
    // Notification policy subscription (AC5). The ledger record arrives in the payload;
    // this subscriber only decides whether it warrants a message.
    this.unsubscribe = this.runner().onRoundFinished((state, outcome) =>
      this.handleRoundFinished(state, outcome),
    );
    void this.checkOnce();
    this.timer = setInterval(() => void this.checkOnce(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // ── the tick ──

  /**
   * One dueness judgment. The timer calls this; tests call it directly (no fake timers).
   *
   * Order of exits: interval `'manual'` → nothing to do. Feature disabled → nothing to do —
   * `start()` would refuse anyway, but a refusal round-trip every 60 seconds serves nobody
   * when the judgment is one local file read. Not yet due → wait.
   */
  async checkOnce(): Promise<void> {
    this.lastTickAt = this.now();
    let summary: BackupSettingsSummary;
    try {
      summary = await this.settings().getSummary();
    } catch (err) {
      // An unreadable settings file is 49.1's loud, deliberate error. The scheduler must
      // not spin on it — log once per tick and let the REST surface tell the owner.
      log.warn(`schedule tick could not read settings: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const dueAt = this.computeNextDueAt(summary);
    if (dueAt === undefined) return; // manual interval or feature disabled
    const now = this.now();
    if (dueAt > now) return;

    // Recorded BEFORE the call, deliberately: whatever this attempt turns into — a run, an
    // overlap skip, a refusal — the schedule's answer is the same "next cycle" (epic AC4).
    // The one exception is undone below: a refusal of a destination not judged yet.
    const previousAttempt = {
      at: this.lastAttemptAt,
      repository: this.lastAttemptRepository,
      notReady: this.lastAttemptNotReady,
    };
    this.lastAttemptAt = now;
    this.lastAttemptRepository = repositoryOf(summary);
    this.lastAttemptNotReady = false;

    const verificationBefore = this.settings().verificationActivity();
    const response = await this.runner().start({ trigger: 'schedule' });
    if (response.rejected === 'not-ready' && this.judgmentPendingSince(verificationBefore)) {
      // RU-13.5 v2 verify11 #18: a connection round-trip was under way while the runner read
      // readiness — typically a destination save, which clears the stamp and verifies right
      // after. That refusal is about no verdict yet, not a failed one: no attempt (no retry
      // suppression), no skip, no failure count. The next tick judges again.
      this.lastAttemptAt = previousAttempt.at;
      this.lastAttemptRepository = previousAttempt.repository;
      this.lastAttemptNotReady = previousAttempt.notReady;
      log.info('scheduled backup firing deferred to the next tick (destination verification under way)');
      return;
    }
    if (response.started) {
      this.lastSkip = undefined;
      log.info('scheduled backup round started');
      return;
    }

    // None of these skips notifies on its own (AC5 — alert fatigue): an execution FAILURE is
    // counted by the round-finished listener, and a start refusal is surfaced on the screen.
    // The pre-run failure case (`withoutRound`, state `failed`) also lands here with
    // `started: false`, but the listener has already recorded it — no skip entry, no
    // double-handling. A not-ready refusal additionally joins the failure streak (below).
    const reason = this.classifySkip(response.run, response);
    if (reason) this.lastSkip = { at: now, reason };
    this.lastAttemptNotReady = reason === 'not-ready';
    log.info(`scheduled backup firing skipped${reason ? ` (${reason})` : ''}`);
    if (reason === 'not-ready') await this.recordNotReadyFailure();
  }

  /**
   * A due backup the runner turned away as not ready is a backup that did not happen
   * (RU-13.4 v2 #13). A failed connection check clears the verification on purpose (49.2 —
   * readiness follows reality), and from then on every firing is refused; uncounted, those
   * refusals stopped the schedule with no streak and no notification. They join the failure
   * streak a failed round feeds, so the existing threshold notice and the screen's failure
   * count speak, and the next successful round clears them. The retry suppression in
   * {@link checkOnce} keeps this to one count per interval.
   */
  private async recordNotReadyFailure(): Promise<void> {
    try {
      // `start()` also answers not-ready for a switched-off feature — the owner turning
      // backups off between this tick's read and the refusal is not a failure.
      if (!(await this.settings().getSummary()).enabled) return;
      const outcome = await this.settings().recordRunOutcome('failure');
      this.handleRoundFinished(undefined, outcome);
    } catch (err) {
      log.warn(`could not count a not-ready firing as a failure: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Could the runner's readiness read have seen a connection judgment in progress? One was
   * in flight when the firing began, or one began or ended since.
   */
  private judgmentPendingSince(before: { inFlight: number; transitions: number }): boolean {
    return before.inFlight > 0 || this.settings().verificationActivity().transitions !== before.transitions;
  }

  private classifySkip(
    run: BackupRunState,
    response: { requiresFirstBackupAck?: true; rejected?: 'not-ready' | 'relocating' },
  ): BackupScheduleSkipReason | null {
    // The scheduler never acknowledges the first backup (AC7): the multi-GB initial upload
    // is the owner's informed call. This reason must reach the screen as an instruction.
    if (response.requiresFirstBackupAck) return 'first-backup-pending';
    if (response.rejected === 'not-ready') return 'not-ready';
    if (run.status === 'running' || run.status === 'cancelling') return 'overlap';
    // Story BS-35: a project relocation held the machine — the same 'something else is
    // running' skip as an overlapping round; the next tick tries again.
    if (response.rejected === 'relocating') return 'overlap';
    return null;
  }

  // ── state for the screen ──

  /**
   * The scheduler's view for `GET /api/backup/status`.
   *
   * `nextDueAt` comes from the SAME function the tick judges dueness with — sharing the
   * computation is what makes it impossible for the screen's "next run" to disagree with
   * the actual firing time. A dueness instant the next tick has not reached yet is not a
   * firing time, though: "no success yet" reads as epoch (due now), and a shortened interval
   * can land in the past. Either fires at the next tick, so that is what the screen gets
   * (RU-13.4 v2 #19) — never 1970 or a moment already gone.
   *
   * `lastSkip` is re-read against the current state (RU-13.4 v2 #20): a schedule that cannot
   * fire (manual interval, feature off) has no "last firing" to explain, and a
   * `first-backup-pending` instruction is spent once any round — manual or scheduled — has
   * succeeded after it.
   */
  async getState(): Promise<BackupScheduleState> {
    const summary = await this.settings().getSummary();
    const dueAt = this.computeNextDueAt(summary);
    if (dueAt === undefined) return {};

    const lastSuccessAt = summary.schedule.lastSuccessAt;
    if (
      this.lastSkip?.reason === 'first-backup-pending' &&
      lastSuccessAt !== undefined &&
      lastSuccessAt > this.lastSkip.at
    ) {
      this.lastSkip = undefined;
    }

    return {
      nextDueAt: Math.max(dueAt, this.nextTickAt()),
      ...(this.lastSkip ? { lastSkip: this.lastSkip } : {}),
    };
  }

  /** The earliest moment a due schedule can actually fire: the resident timer's next tick. */
  private nextTickAt(): number {
    const now = this.now();
    if (!this.timer || this.lastTickAt === null) return now;
    return Math.max(now, this.lastTickAt + CHECK_INTERVAL_MS);
  }

  /**
   * The single dueness formula: the first instant past BOTH suppressions — "last success +
   * interval" (AC3; absent success reads as epoch, i.e. due immediately: arming the
   * schedule is the instruction to run) and "last attempt + interval" (AC4's retry
   * suppression). Absent when the schedule cannot fire at all.
   *
   * A not-ready refusal stops counting as an attempt once the same repository was verified
   * after it (RU-13.5 v2 verify14 #18, Q47 ⓐ): the owner fixed what the refusal was about, so
   * waiting out a cycle only delays the first backup. The failure it counted stays (a backup
   * really did not happen then). Only a not-ready refusal is lifted — an overlap, a
   * first-backup instruction or a failed round waits its cycle regardless of verification
   * (AC4). One verification lifts one refusal: a refusal after it is later than the stamp and
   * is suppressed as usual, so #13's once-per-cycle counting holds. The stamp is cleared when
   * the repository changes, and `lastAttemptRepository` must match the current one, so the
   * stamp read here is always this repository's.
   */
  private computeNextDueAt(summary: BackupSettingsSummary): number | undefined {
    const interval = summary.schedule.interval;
    if (interval === 'manual') return undefined;
    if (!summary.enabled) return undefined;
    const ms = INTERVAL_MS[interval];
    const attemptAt =
      this.lastAttemptRepository === repositoryOf(summary) && !this.notReadyRefusalLifted(summary)
        ? (this.lastAttemptAt ?? 0)
        : 0;
    const base = Math.max(summary.schedule.lastSuccessAt ?? 0, attemptAt);
    return base + ms;
  }

  /** The last attempt was a not-ready refusal and the repository was verified after it. */
  private notReadyRefusalLifted(summary: BackupSettingsSummary): boolean {
    return (
      this.lastAttemptNotReady &&
      this.lastAttemptAt !== null &&
      typeof summary.lastVerifiedAt === 'number' &&
      summary.lastVerifiedAt > this.lastAttemptAt
    );
  }

  // ── notification policy (AC5) ──

  /**
   * Ledger recording belongs to the runner (a fact of the round); the DECISION to speak
   * belongs here (a policy of the schedule feature). The payload's record is used as-is —
   * re-reading the summary would race the next round's ledger write.
   */
  private handleRoundFinished(_state: BackupRunState | undefined, outcome?: BackupRunOutcomeRecord): void {
    if (!outcome) return; // cancelled, or the ledger write itself failed — nothing to decide
    if (outcome.crossedThreshold) {
      void this.notify()
        .failureStreak(outcome.consecutiveFailures)
        .catch((err: unknown) => {
          // Same rule as 49.2's notifyResult: a notification channel being down must never
          // change what the backup round was.
          log.warn(`failure-streak notification failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    if (outcome.recovered) {
      void this.notify()
        .recovered()
        .catch((err: unknown) => {
          log.warn(`recovery notification failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
  }

  // ── seams ──

  private runner(): NonNullable<BackupScheduleServiceDeps['runner']> {
    return this.deps.runner ?? backupRunService;
  }

  private settings(): NonNullable<BackupScheduleServiceDeps['settings']> {
    return this.deps.settings ?? backupSettingsService;
  }

  private notify(): NonNullable<BackupScheduleServiceDeps['notify']> {
    return (
      this.deps.notify ?? {
        failureStreak: (count) => notificationService.notifyBackupFailureStreak(count),
        recovered: () => notificationService.notifyBackupRecovered(),
      }
    );
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Test seam: clean slate between cases. */
  resetForTests(): void {
    this.stop();
    this.lastAttemptAt = null;
    this.lastAttemptRepository = undefined;
    this.lastAttemptNotReady = false;
    this.lastSkip = undefined;
    this.lastTickAt = null;
  }
}

/** The configured repository's identity, or undefined with no destination. */
function repositoryOf(summary: BackupSettingsSummary): string | undefined {
  return summary.destination ? repositoryKey(summary.destination, summary.machineId) : undefined;
}

export const backupScheduleService = new BackupScheduleService();
export { BackupScheduleService, CHECK_INTERVAL_MS, INTERVAL_MS };
