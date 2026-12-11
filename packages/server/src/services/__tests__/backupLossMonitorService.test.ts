/**
 * Story 49.5: the mass-loss monitor — a round-finished subscriber, tested through seams.
 *
 * No real restic, no real home, no timers: the runner, wrapper, settings and notification
 * are all injected (the 49.3 scheduler test's discipline). `detect()` is driven directly
 * for the judgment cases; the subscription itself is exercised in the lifecycle block.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BackupLossAlert, BackupRunState, BackupSettingsSummary } from '@hammoc/shared';
import { BackupLossMonitorService } from '../backupLossMonitorService.js';
import type { BackupRoundFinishedListener } from '../backupRunService.js';
import type { BackupRoundKey } from '../backupSettingsService.js';
import type { ResticSnapshot } from '../resticService.js';
import { DEFAULT_LOSS_THRESHOLDS } from '../../utils/backupLossDetection.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

const NOW = Date.UTC(2026, 8, 14, 12);

const EMPTY_REPORT = { unclassified: [], ignored: [] };

/** A finished backup round whose snapshot is `toshort01…`. */
const finishedBackup = (overrides: Partial<BackupRunState> = {}): BackupRunState => ({
  status: 'succeeded',
  trigger: 'schedule',
  result: { snapshotId: 'toshort0' },
  report: EMPTY_REPORT,
  ...overrides,
});

/** The key the round ran on — where its snapshot lives (RU-13.4 v2 verify16). */
const ROUND: BackupRoundKey = {
  destination: { kind: 's3', endpoint: 'https://s3.a.example', bucket: 'bucket-a' },
  machineId: 'machine-1',
  credentials: { repositoryPassword: 'pw-a', s3AccessKeyId: 'KEY-A', s3SecretAccessKey: 'SECRET-A' },
};

const SNAP_PREVIOUS: ResticSnapshot = {
  id: 'fromfull0'.padEnd(64, 'a'),
  short_id: 'fromshor',
  time: '2026-09-13T12:00:00Z',
  hostname: 'machine-1',
  paths: ['C:\\Users\\o\\.claude\\projects'],
  summary: { total_files_processed: 10_000 },
};

const SNAP_CURRENT: ResticSnapshot = {
  id: 'toshort0'.padEnd(64, 'b'),
  short_id: 'toshort0',
  time: '2026-09-14T12:00:00Z',
  hostname: 'machine-1',
  paths: ['C:\\Users\\o\\.claude\\projects'],
};

const removedLine = (path: string): string =>
  JSON.stringify({ message_type: 'change', path, modifier: '-' });

describe('backupLossMonitorService', () => {
  let service: BackupLossMonitorService;
  let listeners: BackupRoundFinishedListener[];
  let snapshots: ResticSnapshot[];
  let listOk: boolean;
  let diffLines: string[];
  let diffCode: number;
  let diffCalls: Array<[string, string]>;
  /** What each listing / diff was told to open — the round's key, or nothing (= configured now). */
  let listTargets: unknown[];
  let diffRepositories: unknown[];
  let recordedAlerts: BackupLossAlert[];
  let recordResult: { recorded: boolean };
  let notifications: Array<Record<string, unknown>>;
  let summary: Pick<BackupSettingsSummary, 'lossThresholds'>;
  let sameMachineIds: Set<string>;
  /**
   * When set, the same-machine stand-in follows the real rule instead of the id set: a
   * snapshot is this machine's when its host equals the identity handed in, or — none handed
   * in — this id, the one configured NOW (RU-13.4 v2 verify17 신규-C).
   */
  let configuredMachineId: string | undefined;
  let detectionFailure: { since: number; lastAt: number; judgedAt?: number } | undefined;
  let detectionFailedNotices: number[];
  let judgedCalls: number;
  let existingPaths: Set<string>;

  beforeEach(() => {
    listeners = [];
    snapshots = [SNAP_PREVIOUS, SNAP_CURRENT];
    listOk = true;
    diffLines = [];
    diffCode = 0;
    diffCalls = [];
    listTargets = [];
    diffRepositories = [];
    recordedAlerts = [];
    recordResult = { recorded: true };
    notifications = [];
    summary = { lossThresholds: { ...DEFAULT_LOSS_THRESHOLDS } };
    sameMachineIds = new Set([SNAP_PREVIOUS.id, SNAP_CURRENT.id]);
    configuredMachineId = undefined;
    detectionFailure = undefined;
    detectionFailedNotices = [];
    judgedCalls = 0;
    existingPaths = new Set();

    service = new BackupLossMonitorService({
      runner: {
        onRoundFinished: ((listener: BackupRoundFinishedListener) => {
          listeners.push(listener);
          return () => {
            listeners = listeners.filter((entry) => entry !== listener);
          };
        }) as never,
      },
      restic: {
        listSnapshots: (async (target?: unknown) => {
          listTargets.push(target);
          return listOk
            ? { ok: true, snapshots, raw: { code: 0, stdout: '', stderr: '' } }
            : { ok: false, reason: 'network', raw: { code: 1, stdout: '', stderr: '' } };
        }) as never,
        diff: (async (
          from: string,
          to: string,
          options?: { onLine?: (line: string, stream: 'stdout' | 'stderr') => void },
          repository?: unknown,
        ) => {
          diffCalls.push([from, to]);
          diffRepositories.push(repository);
          for (const line of diffLines) options?.onLine?.(line, 'stdout');
          return { code: diffCode, stdout: '', stderr: '' };
        }) as never,
      },
      settings: {
        getSummary: (async () => summary) as never,
        recordLossAlert: (async (alert: BackupLossAlert) => {
          if (recordResult.recorded) recordedAlerts.push(alert);
          return recordResult;
        }) as never,
        isSnapshotFromThisMachine: (async (snapshot: { hostname?: string }, asMachineId?: string) =>
          configuredMachineId !== undefined
            ? snapshot.hostname === (asMachineId ?? configuredMachineId)
            : sameMachineIds.has((snapshot as ResticSnapshot).id)) as never,
        // The settings ledger's rule in miniature: `first` only when no stretch is open.
        recordLossDetectionFailure: async (at: number) => {
          const first = !detectionFailure || detectionFailure.judgedAt !== undefined;
          detectionFailure = { since: detectionFailure?.since ?? at, lastAt: at };
          return { first };
        },
        markLossDetectionJudged: async (at: number) => {
          judgedCalls += 1;
          if (detectionFailure && detectionFailure.judgedAt === undefined) {
            detectionFailure = { ...detectionFailure, judgedAt: at };
          }
        },
      },
      notify: (async (input: Record<string, unknown>) => {
        notifications.push(input);
      }) as never,
      notifyDetectionFailed: async (since: number) => {
        detectionFailedNotices.push(since);
      },
      pathExists: async (absolutePath: string) => existingPaths.has(absolutePath),
      now: () => NOW,
    });
  });

  /** Enough removed lines (undated Claude paths) to cross the default thresholds. */
  const massRemoval = (count = 9_914): string[] =>
    Array.from({ length: count }, (_, i) =>
      removedLine(`/C/Users/o/.claude/projects/p/session-${i}.jsonl`),
    );

  describe('firing conditions (AC1)', () => {
    it('detects on a succeeded backup round with a snapshot id', async () => {
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(diffCalls).toEqual([[SNAP_PREVIOUS.id, SNAP_CURRENT.id]]);
      expect(notifications).toHaveLength(1);
    });

    it('detects on partial too — exit 3 wrote a snapshot, and loss + partial is the worst path', async () => {
      diffLines = massRemoval();
      await service.detect(finishedBackup({ status: 'partial' }), ROUND);
      expect(notifications).toHaveLength(1);
    });

    it('never runs for a restore round, even one carrying a snapshot id', async () => {
      await service.detect(
        finishedBackup({ operation: 'restore', restoreDetail: { snapshotId: 'toshort0', mode: 'in-place' } }),
        ROUND,
      );
      expect(diffCalls).toHaveLength(0);
    });

    it('never runs for cancelled/failed rounds or pre-round failures (no snapshot id)', async () => {
      await service.detect({ status: 'cancelled', report: EMPTY_REPORT }, undefined);
      await service.detect({ status: 'failed', report: EMPTY_REPORT }, undefined);
      expect(diffCalls).toHaveLength(0);
    });

    it('exits quietly on the first backup — no predecessor, no diff', async () => {
      snapshots = [SNAP_CURRENT];
      await service.detect(finishedBackup(), ROUND);
      expect(diffCalls).toHaveLength(0);
      expect(notifications).toHaveLength(0);
    });
  });

  describe('predecessor selection (Task 4.2)', () => {
    it('skips foreign snapshots — the previous SAME-MACHINE snapshot wins', async () => {
      const foreignNewer: ResticSnapshot = {
        id: 'foreign0'.padEnd(64, 'c'),
        time: '2026-09-14T00:00:00Z', // between previous and current — would win on time alone
        hostname: 'other-machine',
        paths: ['C:\\Users\\other\\.claude'],
      };
      snapshots = [SNAP_PREVIOUS, foreignNewer, SNAP_CURRENT];
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(diffCalls).toEqual([[SNAP_PREVIOUS.id, SNAP_CURRENT.id]]);
    });

    it('picks the time-wise closest among several same-machine snapshots', async () => {
      const older: ResticSnapshot = { ...SNAP_PREVIOUS, id: 'older000'.padEnd(64, 'd'), time: '2026-09-10T12:00:00Z' };
      sameMachineIds.add(older.id);
      snapshots = [older, SNAP_PREVIOUS, SNAP_CURRENT];
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(diffCalls).toEqual([[SNAP_PREVIOUS.id, SNAP_CURRENT.id]]);
    });
  });

  describe('verdict → persistence → notification (AC3/AC5)', () => {
    it('persists the alert with interval identity, counts, ratio and times — no paths', async () => {
      diffLines = massRemoval(9_914);
      await service.detect(finishedBackup(), ROUND);
      expect(recordedAlerts).toHaveLength(1);
      const alert = recordedAlerts[0];
      expect(alert).toMatchObject({
        fromId: 'fromshor',
        toId: 'toshort0',
        removed: 9_914,
        detectedAt: NOW,
        acknowledged: false,
      });
      expect(alert.removedRatio).toBeCloseTo(0.9914);
      expect(alert.fromTime).toBe(Date.parse(SNAP_PREVIOUS.time!));
      expect(alert.toTime).toBe(Date.parse(SNAP_CURRENT.time!));
      expect(JSON.stringify(alert)).not.toContain('.claude'); // no file paths, anywhere
    });

    it('stays quiet below the thresholds — routine cleanup does not notify', async () => {
      diffLines = massRemoval(100);
      await service.detect(finishedBackup(), ROUND);
      expect(recordedAlerts).toHaveLength(0);
      expect(notifications).toHaveLength(0);
    });

    it('respects threshold overrides from settings — the small-fixture reproduction route', async () => {
      // Both candidate axes lowered, the way an integration fixture would: 5 removals out
      // of a 10,000-file previous snapshot must clear count AND ratio.
      summary = { lossThresholds: { ...DEFAULT_LOSS_THRESHOLDS, removedMin: 3, ratioMin: 0.0001 } };
      diffLines = massRemoval(5);
      await service.detect(finishedBackup(), ROUND);
      expect(notifications).toHaveLength(1);
    });

    it('does not re-notify the same interval — recordLossAlert said it is already on file', async () => {
      recordResult = { recorded: false };
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(notifications).toHaveLength(0);
    });

    it('carries count and interval times to the notification', async () => {
      diffLines = massRemoval(9_914);
      await service.detect(finishedBackup(), ROUND);
      expect(notifications[0]).toEqual({
        removed: 9_914,
        fromTime: Date.parse(SNAP_PREVIOUS.time!),
        toTime: Date.parse(SNAP_CURRENT.time!),
      });
    });
  });

  describe('failure isolation (AC1)', () => {
    it('a failed snapshot listing is a logged skip, never a throw', async () => {
      listOk = false;
      await expect(service.detect(finishedBackup(), ROUND)).resolves.toBeUndefined();
      expect(notifications).toHaveLength(0);
    });

    it('a failed diff is a logged skip', async () => {
      diffCode = 1;
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(recordedAlerts).toHaveLength(0);
      expect(notifications).toHaveLength(0);
    });

    it('a throw inside the pass is absorbed by the subscription wrapper', async () => {
      service.start();
      listOk = true;
      snapshots = null as never; // force a TypeError inside detect
      expect(() => {
        for (const listener of listeners) listener(finishedBackup(), undefined, ROUND);
      }).not.toThrow();
      await vi.waitFor(() => expect(notifications).toHaveLength(0));
    });
  });

  // RU-13.4 v2 #12: a pass that could not judge its interval must not be silent.
  // RU-13.4 v2 verify16 신규-B: a destination saved while the round prepared or ran sent the
  // pass to the configured repository, where the round's snapshot was never written — a
  // "could not check" notice for a healthy round, and its interval never judged.
  describe("reads the round's own repository back (RU-13.4 v2 verify16)", () => {
    it('lists and diffs the repository the round wrote to, not the configured one', async () => {
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(listTargets).toEqual([ROUND]);
      expect(diffRepositories).toEqual([ROUND]);
      expect(notifications).toHaveLength(1);
      expect(detectionFailure).toBeUndefined();
    });

    it('the subscription passes the runner\'s round key through', async () => {
      service.start();
      for (const listener of listeners) listener(finishedBackup(), undefined, ROUND);
      await vi.waitFor(() => expect(judgedCalls).toBe(1));
      expect(listTargets).toEqual([ROUND]);
    });

    // verify17 신규-C: the listing came from the key, but "is this predecessor mine?" read the
    // machine id configured now — a reconnect adopted mid-round filtered every predecessor out
    // and the round passed as a first backup, with no alert and no "could not check" notice.
    it("judges predecessors against the round's machine id, not one adopted while it ran", async () => {
      configuredMachineId = 'machine-0'; // reconnect adopted during the round
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND); // ROUND.machineId = 'machine-1' = both snapshots' host
      expect(diffCalls).toEqual([[SNAP_PREVIOUS.id, SNAP_CURRENT.id]]);
      expect(notifications).toHaveLength(1);
      expect(detectionFailure).toBeUndefined();
    });

    it('a snapshot without a round key is a detection failure — never a guess at the configured repository', async () => {
      await service.detect(finishedBackup(), undefined);
      expect(listTargets).toHaveLength(0);
      expect(detectionFailure).toBeDefined();
      expect(detectionFailedNotices).toHaveLength(1);
    });
  });

  describe('a check that could not run is shown and told (RU-13.4 v2 #12)', () => {
    it('a failed listing records the failure and notifies once for the stretch', async () => {
      listOk = false;
      await service.detect(finishedBackup(), ROUND);
      expect(detectionFailure).toEqual({ since: NOW, lastAt: NOW });
      expect(detectionFailedNotices).toEqual([NOW]);

      await service.detect(finishedBackup(), ROUND); // still failing — no second message
      expect(detectionFailedNotices).toEqual([NOW]);
      expect(notifications).toHaveLength(0);
    });

    it('a failed diff is a detection failure too', async () => {
      diffCode = 1;
      diffLines = massRemoval();
      await service.detect(finishedBackup(), ROUND);
      expect(detectionFailure).toBeDefined();
      expect(detectionFailedNotices).toHaveLength(1);
    });

    // verify3: the next pass judges only its own pair, never the stretch that failed — so it
    // must not take the notice down (the owner who has no notification channel would never
    // learn of it). It only ends the stretch, so the next failure speaks again.
    it('the next pass that judges keeps the notice and only ends the stretch — quiet verdicts and first backups included', async () => {
      listOk = false;
      await service.detect(finishedBackup(), ROUND);
      listOk = true;
      await service.detect(finishedBackup(), ROUND); // no removals — a quiet verdict is still a judgment
      expect(detectionFailure).toEqual({ since: NOW, lastAt: NOW, judgedAt: NOW });

      listOk = false;
      await service.detect(finishedBackup(), ROUND); // a new stretch — told again, the older start kept
      expect(detectionFailedNotices).toEqual([NOW, NOW]);
      expect(detectionFailure).toEqual({ since: NOW, lastAt: NOW });
      listOk = true;
      snapshots = [SNAP_CURRENT];
      await service.detect(finishedBackup(), ROUND);
      expect(detectionFailure).toEqual({ since: NOW, lastAt: NOW, judgedAt: NOW });
    });

    it('rounds that never wrote a snapshot are not detection failures', async () => {
      await service.detect(finishedBackup({ status: 'failed', result: undefined }), ROUND);
      expect(detectionFailure).toBeUndefined();
      expect(judgedCalls).toBe(0);
    });
  });

  // RU-13.4 v2 #14: what the owner took out of the backup did not go missing.
  describe('paths the owner took out of the plan (RU-13.4 v2 #14)', () => {
    const FILE_HISTORY = 'C:\\Users\\o\\.claude\\file-history';
    const historyRemoval = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => removedLine(`/C/Users/o/.claude/file-history/h${i}/v1`));

    beforeEach(() => {
      snapshots = [
        { ...SNAP_PREVIOUS, paths: [...SNAP_PREVIOUS.paths!, FILE_HISTORY] },
        SNAP_CURRENT, // file history switched off — the current plan no longer covers it
      ];
      sameMachineIds = new Set(snapshots.map((snapshot) => snapshot.id));
    });

    it('does not count removals under a dropped path that still exists on disk', async () => {
      existingPaths.add(FILE_HISTORY);
      diffLines = historyRemoval(9_000);
      await service.detect(finishedBackup(), ROUND);
      expect(recordedAlerts).toHaveLength(0);
      expect(notifications).toHaveLength(0);
    });

    it('still counts a dropped path that is gone from disk — the wiped-root incident', async () => {
      diffLines = historyRemoval(9_000);
      await service.detect(finishedBackup(), ROUND);
      expect(recordedAlerts).toHaveLength(1);
      expect(recordedAlerts[0].removed).toBe(9_000);
    });

    it('judges the rest against what is still backed up', async () => {
      // 9,000 of the previous 10,000 files were file history; 600 transcripts really vanished.
      existingPaths.add(FILE_HISTORY);
      diffLines = [...historyRemoval(9_000), ...massRemoval(600)];
      await service.detect(finishedBackup(), ROUND);
      expect(recordedAlerts).toHaveLength(1);
      expect(recordedAlerts[0].removed).toBe(600);
      expect(recordedAlerts[0].removedRatio).toBeCloseTo(600 / 1_000);
    });
  });

  describe('lifecycle', () => {
    it('start() is idempotent and stop() unsubscribes', () => {
      service.start();
      service.start();
      expect(listeners).toHaveLength(1);
      service.stop();
      expect(listeners).toHaveLength(0);
    });
  });
});
