/**
 * Story 49.6: the capacity meter — a round-finished subscriber + manual refresh, tested
 * through seams (the 49.5 monitor test's discipline: no real restic, no real home, no
 * timers). The display-only proof's service half lives here too: driven through a REAL
 * wrapper instance with a spied process seam, this service's entire wrapper traffic is
 * `stats` (plus the version probe) — no cleanup subcommand has a channel out of it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type {
  BackupBinaryStatus,
  BackupCapacityMeasurement,
  BackupRunState,
  BackupSettingsSummary,
} from '@hammoc/shared';
import { BackupCapacityService } from '../backupCapacityService.js';
import { ResticService, VERSION_PROBE_ARGV } from '../resticService.js';
import { backupSettingsService } from '../backupSettingsService.js';
import type { BackupRoundFinishedListener } from '../backupRunService.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

const NOW = Date.UTC(2026, 8, 14, 12);

const EMPTY_REPORT = { unclassified: [], ignored: [] };

const finishedBackup = (overrides: Partial<BackupRunState> = {}): BackupRunState => ({
  status: 'succeeded',
  trigger: 'schedule',
  result: { snapshotId: 'toshort0' },
  report: EMPTY_REPORT,
  ...overrides,
});

/** A summary that satisfies every `isBackupReady` axis. */
const READY_SUMMARY = {
  destination: { kind: 'local', path: 'C:/tmp/dest' },
  machineId: 'machine-1',
  hasCredentials: true,
  passwordAcknowledged: true,
  lastVerifiedAt: NOW,
  enabled: true,
  includeFileHistory: false,
  classificationDecisions: { global: {}, project: {} },
  schedule: { interval: 'manual', consecutiveFailures: 0 },
  lossThresholds: { removedMin: 500, ratioMin: 0.1, removedExtreme: 5000, cleanupAgeDays: 30 },
  capacityThresholds: {},
} as BackupSettingsSummary;

const READY_BINARY: BackupBinaryStatus = {
  installed: true,
  versionSupported: true,
  minVersion: '0.14.0',
  setupCommands: { install: 'winget install restic' },
};

const RAW_STATS = {
  ok: true as const,
  stats: { total_size: 233_934, total_uncompressed_size: 1_664_073, total_blob_count: 41, snapshots_count: 2 },
  raw: { code: 0, stdout: '', stderr: '' },
};

describe('backupCapacityService', () => {
  let service: BackupCapacityService;
  let listeners: BackupRoundFinishedListener[];
  let statsCalls: number;
  let statsResult: typeof RAW_STATS | { ok: false; reason: 'repo-locked'; raw: { code: number; stdout: string; stderr: string } };
  let recorded: BackupCapacityMeasurement[];
  let summary: BackupSettingsSummary;

  beforeEach(() => {
    listeners = [];
    statsCalls = 0;
    statsResult = RAW_STATS;
    recorded = [];
    summary = READY_SUMMARY;

    service = new BackupCapacityService({
      runner: {
        onRoundFinished: ((listener: BackupRoundFinishedListener) => {
          listeners.push(listener);
          return () => {
            listeners = listeners.filter((entry) => entry !== listener);
          };
        }) as never,
      },
      restic: {
        stats: (async () => {
          statsCalls += 1;
          return statsResult;
        }) as never,
        getBinaryStatus: (async () => READY_BINARY) as never,
      },
      settings: {
        getSummary: (async () => summary) as never,
        recordCapacityMeasurement: (async (measurement: BackupCapacityMeasurement) => {
          recorded.push(measurement);
          return summary;
        }) as never,
      },
      now: () => NOW,
    });
  });

  describe('firing condition (AC1 — the 49.5 monitor condition, verbatim)', () => {
    it('measures after a succeeded backup round and persists the mapped measurement', async () => {
      await service.handleRoundFinished(finishedBackup());
      expect(statsCalls).toBe(1);
      expect(recorded).toEqual([
        {
          measuredAt: NOW,
          totalBytes: 233_934,
          uncompressedBytes: 1_664_073,
          blobCount: 41,
          snapshotCount: 2,
        },
      ]);
    });

    it('measures after a partial round too — exit 3 still wrote a snapshot', async () => {
      await service.handleRoundFinished(finishedBackup({ status: 'partial' }));
      expect(statsCalls).toBe(1);
    });

    it('never measures on a restore round, whatever its result carries', async () => {
      await service.handleRoundFinished(
        finishedBackup({ operation: 'restore', restoreDetail: { snapshotId: 'aa', mode: 'folder' } }),
      );
      expect(statsCalls).toBe(0);
    });

    it('never measures on failed/cancelled rounds — no snapshot id, nothing changed', async () => {
      await service.handleRoundFinished(
        finishedBackup({ status: 'failed', result: {} }),
      );
      await service.handleRoundFinished(
        finishedBackup({ status: 'cancelled', result: {} }),
      );
      expect(statsCalls).toBe(0);
    });

    it('a failed measurement is absorbed — nothing persisted, nothing thrown (AC1 isolation)', async () => {
      statsResult = { ok: false, reason: 'repo-locked', raw: { code: 11, stdout: '', stderr: '' } };
      await expect(service.handleRoundFinished(finishedBackup())).resolves.toBeUndefined();
      expect(recorded).toEqual([]);
    });
  });

  describe('measureNow (Task 3.2)', () => {
    it('refuses without measuring when backup is not ready — graceful shape', async () => {
      summary = { ...READY_SUMMARY, hasCredentials: false } as BackupSettingsSummary;
      const outcome = await service.measureNow();
      expect(outcome).toEqual({ ok: false, reason: 'not-ready' });
      expect(statsCalls).toBe(0);
    });

    it('hands the wrapper failure reason through as a value', async () => {
      statsResult = { ok: false, reason: 'repo-locked', raw: { code: 11, stdout: '', stderr: '' } };
      const outcome = await service.measureNow();
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.reason).toBe('repo-locked');
    });

    it('joins an in-flight measurement instead of running a second stats (the in-flight guard)', async () => {
      // The guard is armed synchronously in measureNow, so a second call issued before the
      // first settles must join it — one stats process for one answer.
      const [a, b] = await Promise.all([service.measureNow(), service.measureNow()]);
      expect(statsCalls).toBe(1);
      expect(a).toBe(b);
      // And the NEXT call measures again — the guard is per-flight, not a latch.
      await service.measureNow();
      expect(statsCalls).toBe(2);
    });
  });

  describe('lifecycle', () => {
    it('start subscribes once (idempotent), stop unsubscribes', () => {
      service.start();
      service.start();
      expect(listeners).toHaveLength(1);
      service.stop();
      expect(listeners).toHaveLength(0);
    });

    it('a listener-path failure never propagates into the runner', async () => {
      summary = null as unknown as BackupSettingsSummary; // getSummary consumer will throw
      service.start();
      expect(() => listeners[0](finishedBackup())).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));
    });
  });

  describe('display-only proof — wrapper traffic is stats alone (Task 6.2)', () => {
    let tmpHome: string;

    afterEach(async () => {
      delete process.env.HAMMOC_HOME_OVERRIDE;
      backupSettingsService.resetCacheForTests();
      await fs.rm(tmpHome, { recursive: true, force: true });
    });

    it('through a REAL wrapper, every argv this service emits is stats or the version probe', async () => {
      tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'capacity-svc-home-'));
      process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
      backupSettingsService.resetCacheForTests();
      await backupSettingsService.setManualResticPath(process.execPath);

      const observed: string[][] = [];
      const restic = new ResticService({
        spawnRestic: (async (_bin: string, argv: readonly string[]) => {
          observed.push([...argv]);
          return argv[0] === 'stats'
            ? { code: 0, stdout: '{"total_size":1}', stderr: '' }
            : { code: 0, stdout: 'restic 0.19.1 compiled with go1.26.4 on windows/amd64', stderr: '' };
        }) as never,
      });
      const wired = new BackupCapacityService({
        restic: {
          stats: restic.stats.bind(restic),
          getBinaryStatus: restic.getBinaryStatus.bind(restic),
        },
        settings: {
          getSummary: (async () => READY_SUMMARY) as never,
          recordCapacityMeasurement: (async () => READY_SUMMARY) as never,
        },
        now: () => NOW,
      });

      const outcome = await wired.measureNow();
      expect(outcome.ok).toBe(true);
      expect(observed.length).toBeGreaterThan(0);
      for (const argv of observed) {
        const isProbe =
          argv.length === VERSION_PROBE_ARGV.length &&
          argv.every((value, index) => value === VERSION_PROBE_ARGV[index]);
        expect(isProbe || argv[0] === 'stats').toBe(true);
      }
      const flat = observed.flat();
      expect(flat).not.toContain('forget');
      expect(flat).not.toContain('prune');
      expect(flat).not.toContain('unlock');
    });
  });
});
