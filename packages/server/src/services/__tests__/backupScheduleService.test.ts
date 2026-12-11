/**
 * Story 49.3: the backup scheduler.
 *
 * No real timer is ever awaited — tests call `checkOnce()` directly, the same discipline the
 * watch-TTL sweep set (`sweepExpiredSessionWatches` is called, not waited for). The runner and
 * settings service are injected seams: no real restic, no real home, no real notification.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type {
  BackupRunResponse,
  BackupRunState,
  BackupSettingsSummary,
} from '@hammoc/shared';
import { BackupScheduleService, CHECK_INTERVAL_MS, INTERVAL_MS } from '../backupScheduleService.js';
import type { BackupRoundFinishedListener } from '../backupRunService.js';
import type { BackupRunOutcomeRecord } from '../backupSettingsService.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

const IDLE_RUN: BackupRunState = { status: 'idle', report: { unclassified: [], ignored: [] } };
const RUNNING_RUN: BackupRunState = { status: 'running', report: { unclassified: [], ignored: [] } };

function makeSummary(overrides: {
  enabled?: boolean;
  interval?: BackupSettingsSummary['schedule']['interval'];
  lastSuccessAt?: number;
  consecutiveFailures?: number;
} = {}): BackupSettingsSummary {
  return {
    machineId: 'machine-1',
    hasCredentials: true,
    passwordAcknowledged: true,
    enabled: overrides.enabled ?? true,
    includeFileHistory: false,
    classificationDecisions: { global: {}, project: {} },
    schedule: {
      interval: overrides.interval ?? '6h',
      ...(overrides.lastSuccessAt !== undefined ? { lastSuccessAt: overrides.lastSuccessAt } : {}),
      consecutiveFailures: overrides.consecutiveFailures ?? 0,
    },
  };
}

describe('backupScheduleService', () => {
  let service: BackupScheduleService;
  let summary: BackupSettingsSummary;
  let startResponse: BackupRunResponse;
  let startCalls: Array<Record<string, unknown>>;
  let listeners: BackupRoundFinishedListener[];
  let streakNotices: number[];
  let recoveredNotices: number;
  let recordedOutcomes: Array<'success' | 'failure'>;
  /** The settings service's connection-judgment activity (RU-13.5 v2 verify11 #18). */
  let verification: { inFlight: number; transitions: number };
  let now: number;

  const BASE = 1_700_000_000_000;

  beforeEach(() => {
    summary = makeSummary();
    startResponse = { started: true, run: RUNNING_RUN };
    startCalls = [];
    listeners = [];
    streakNotices = [];
    recoveredNotices = 0;
    recordedOutcomes = [];
    verification = { inFlight: 0, transitions: 0 };
    now = BASE;

    service = new BackupScheduleService({
      runner: {
        start: (async (options: Record<string, unknown> = {}) => {
          startCalls.push(options);
          return startResponse;
        }) as never,
        onRoundFinished: ((listener: BackupRoundFinishedListener) => {
          listeners.push(listener);
          return () => {
            listeners = listeners.filter((entry) => entry !== listener);
          };
        }) as never,
      },
      settings: {
        getSummary: async () => summary,
        // The ledger's own counting rule, in miniature (the real one is backupSettingsService's).
        recordRunOutcome: async (outcome) => {
          recordedOutcomes.push(outcome);
          const previous = summary.schedule.consecutiveFailures;
          const consecutiveFailures = outcome === 'failure' ? previous + 1 : 0;
          summary = { ...summary, schedule: { ...summary.schedule, consecutiveFailures } };
          return { consecutiveFailures, crossedThreshold: consecutiveFailures === 3, recovered: false };
        },
        verificationActivity: () => ({ ...verification }),
      },
      notify: {
        failureStreak: async (count) => {
          streakNotices.push(count);
        },
        recovered: async () => {
          recoveredNotices += 1;
        },
      },
      now: () => now,
    });
  });

  const finishRound = (state: BackupRunState, outcome?: BackupRunOutcomeRecord) => {
    for (const listener of listeners) listener(state, outcome);
  };

  describe('dueness (AC2/AC3)', () => {
    it('does nothing on manual interval', async () => {
      summary = makeSummary({ interval: 'manual' });
      await service.checkOnce();
      expect(startCalls).toHaveLength(0);
    });

    it('does nothing while the feature is disabled', async () => {
      summary = makeSummary({ enabled: false });
      await service.checkOnce();
      expect(startCalls).toHaveLength(0);
    });

    it('fires immediately when no success was ever recorded — arming the schedule IS the instruction', async () => {
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
      // The one entry point, with the schedule trigger and NO first-backup acknowledgement.
      expect(startCalls[0]).toEqual({ trigger: 'schedule' });
      expect(startCalls[0]).not.toHaveProperty('acknowledgeFirstBackup');
    });

    it('waits until lastSuccessAt + interval has passed', async () => {
      summary = makeSummary({ lastSuccessAt: now - INTERVAL_MS['6h'] + 60_000 });
      await service.checkOnce();
      expect(startCalls).toHaveLength(0);

      now += 60_000;
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
    });

    it('catches up exactly once no matter how many cycles were missed', async () => {
      // Three missed 6h cycles: dueness is "last success + interval", not a backlog queue.
      summary = makeSummary({ lastSuccessAt: now - 3 * INTERVAL_MS['6h'] });
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
      // The very next tick is suppressed by the attempt timestamp — no drain-the-backlog loop.
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
    });

    it('start() runs the boot catch-up check immediately', async () => {
      service.start();
      await vi.waitFor(() => expect(startCalls).toHaveLength(1));
      service.stop();
    });
  });

  describe('skip interpretation (AC4/AC7)', () => {
    it('records overlap when a round is already underway, and does not notify', async () => {
      startResponse = { started: false, run: RUNNING_RUN };
      await service.checkOnce();
      const state = await service.getState();
      expect(state.lastSkip).toMatchObject({ reason: 'overlap', at: now });
      expect(streakNotices).toHaveLength(0);
      expect(recoveredNotices).toBe(0);
    });

    it('records first-backup-pending — the scheduler never acknowledges on its own', async () => {
      startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
      await service.checkOnce();
      expect((await service.getState()).lastSkip?.reason).toBe('first-backup-pending');
    });

    it('records not-ready', async () => {
      startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
      await service.checkOnce();
      expect((await service.getState()).lastSkip?.reason).toBe('not-ready');
    });

    // RU-13.4 v2 #13: a failed connection check clears the verification, and every firing after
    // that is refused as not-ready — a backup that stopped must reach the failure streak.
    it('counts each not-ready firing as a failure, and the third one notifies', async () => {
      startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
      service.start(); // subscribe + boot firing (1st refusal)
      await vi.waitFor(() => expect(recordedOutcomes).toEqual(['failure']));
      service.stop();
      for (let cycle = 2; cycle <= 3; cycle++) {
        now += INTERVAL_MS['6h'];
        await service.checkOnce();
      }
      expect(recordedOutcomes).toEqual(['failure', 'failure', 'failure']);
      expect(summary.schedule.consecutiveFailures).toBe(3);
      expect(streakNotices).toEqual([3]);
      // The retry suppression still holds: no extra count inside the same cycle.
      await service.checkOnce();
      expect(recordedOutcomes).toHaveLength(3);
    });

    // RU-13.5 v2 verify11 #18: a destination save clears the verification stamp and verifies
    // right after. A tick landing in between is refused as not-ready — but nothing was judged
    // yet, so it must neither count as a failure nor hold the schedule off for a whole cycle.
    describe('a refusal while the destination is still being judged', () => {
      it('is not counted, not suppressed, and the next tick fires against the verified destination', async () => {
        verification = { inFlight: 1, transitions: 1 }; // the save's round-trip is under way
        startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
        await service.checkOnce();
        expect(startCalls).toHaveLength(1);
        expect(recordedOutcomes).toEqual([]);
        expect(summary.schedule.consecutiveFailures).toBe(0);
        const pending = await service.getState();
        expect(pending.lastSkip).toBeUndefined();
        expect(pending.nextDueAt).toBe(now); // still due — the next tick, not the next cycle

        // The round-trip answers; the new repository has no snapshot yet.
        verification = { inFlight: 0, transitions: 2 };
        now += CHECK_INTERVAL_MS;
        startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
        await service.checkOnce();
        expect(startCalls).toHaveLength(2);
        expect((await service.getState()).lastSkip?.reason).toBe('first-backup-pending');
        expect(recordedOutcomes).toEqual([]);
      });

      it('also when the round-trip began and answered while the firing was being refused', async () => {
        startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
        service = new BackupScheduleService({
          runner: {
            start: (async () => {
              startCalls.push({});
              verification = { inFlight: 0, transitions: verification.transitions + 2 };
              return startResponse;
            }) as never,
            onRoundFinished: (() => () => {}) as never,
          },
          settings: {
            getSummary: async () => summary,
            recordRunOutcome: async (outcome) => {
              recordedOutcomes.push(outcome);
              return { consecutiveFailures: 1, crossedThreshold: false, recovered: false };
            },
            verificationActivity: () => ({ ...verification }),
          },
          now: () => now,
        });
        await service.checkOnce();
        expect(recordedOutcomes).toEqual([]);
        now += CHECK_INTERVAL_MS;
        await service.checkOnce();
        expect(startCalls).toHaveLength(2); // not held off for the 6h cycle
      });

      it('a round-trip that answered FAILED before the firing is counted as before (#13)', async () => {
        verification = { inFlight: 1, transitions: 1 };
        startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
        await service.checkOnce();
        expect(recordedOutcomes).toEqual([]);

        verification = { inFlight: 0, transitions: 2 }; // answered, stamp still cleared
        now += CHECK_INTERVAL_MS;
        await service.checkOnce();
        expect(recordedOutcomes).toEqual(['failure']);
        expect((await service.getState()).lastSkip?.reason).toBe('not-ready');
        // …and the retry suppression is back in force for the failed destination.
        now += CHECK_INTERVAL_MS;
        await service.checkOnce();
        expect(startCalls).toHaveLength(2);
        expect(recordedOutcomes).toEqual(['failure']);
      });
    });

    it('does not count other skips, nor a refusal for a feature switched off meanwhile', async () => {
      startResponse = { started: false, run: RUNNING_RUN };
      await service.checkOnce();
      now += INTERVAL_MS['6h'];
      startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
      await service.checkOnce();
      now += INTERVAL_MS['6h'];
      startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
      const enabledAtTick = summary;
      service = new BackupScheduleService({
        runner: {
          start: (async () => {
            summary = makeSummary({ enabled: false }); // switched off between the tick's read and the refusal
            return startResponse;
          }) as never,
          onRoundFinished: (() => () => {}) as never,
        },
        settings: {
          getSummary: async () => summary,
          recordRunOutcome: async (outcome) => {
            recordedOutcomes.push(outcome);
            return { consecutiveFailures: 1, crossedThreshold: false, recovered: false };
          },
          verificationActivity: () => ({ inFlight: 0, transitions: 0 }),
        },
        now: () => now,
      });
      summary = enabledAtTick;
      await service.checkOnce();
      expect(recordedOutcomes).toEqual([]);
    });

    it('clears the skip once a firing goes through', async () => {
      startResponse = { started: false, run: RUNNING_RUN };
      await service.checkOnce();
      expect((await service.getState()).lastSkip).toBeDefined();

      now += INTERVAL_MS['6h'];
      startResponse = { started: true, run: RUNNING_RUN };
      await service.checkOnce();
      expect((await service.getState()).lastSkip).toBeUndefined();
    });

    it('records no skip for a pre-run failure — the round listener already counted it', async () => {
      startResponse = {
        started: false,
        run: { ...IDLE_RUN, status: 'failed' },
      };
      await service.checkOnce();
      expect((await service.getState()).lastSkip).toBeUndefined();
    });
  });

  describe('retry suppression (AC4)', () => {
    it('does not refire inside the same cycle after a failed attempt', async () => {
      await service.checkOnce(); // fires (no success recorded)
      expect(startCalls).toHaveLength(1);
      // The round failed: lastSuccessAt stays absent, so dueness alone would refire every tick.
      await service.checkOnce();
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
    });

    it('refires once the interval has passed since the attempt', async () => {
      await service.checkOnce();
      now += INTERVAL_MS['6h'];
      await service.checkOnce();
      expect(startCalls).toHaveLength(2);
    });

    // RU-13.4 v2 #25: the suppression belongs to the repository the attempt was aimed at.
    describe('across a destination change', () => {
      const onDestination = (dir: string, lastSuccessAt?: number): BackupSettingsSummary => ({
        ...makeSummary({ interval: 'weekly', ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}) }),
        destination: { kind: 'local', path: `/mnt/${dir}` },
      });

      it('a new, empty repository gets its first-backup instruction at the next tick, not a week later', async () => {
        summary = onDestination('nas-a');
        await service.checkOnce(); // the scheduled round on A…
        expect(startCalls).toHaveLength(1);
        summary = onDestination('nas-a', now); // …succeeded.

        now += 2 * 24 * 60 * 60 * 1000;
        // The owner moves to an empty disk B; the settings service dropped A's success.
        summary = onDestination('disk-b');
        startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
        await service.checkOnce();

        expect(startCalls).toHaveLength(2);
        expect((await service.getState()).lastSkip?.reason).toBe('first-backup-pending');
      });

      it('still suppresses a retry against the same repository', async () => {
        summary = onDestination('nas-a');
        await service.checkOnce();
        now += CHECK_INTERVAL_MS;
        await service.checkOnce();
        expect(startCalls).toHaveLength(1);
      });
    });

    // RU-13.5 v2 verify14 #18 (owner answer Q47 ⓐ): a destination saved from a conversation without
    // its secret is refused as not-ready until the owner types it into the input card. That refusal
    // counts one failure, but once the same repository verifies after it, the retry suppression it
    // set is lifted — the first backup must not wait a whole cycle.
    describe('a not-ready refusal followed by a verification', () => {
      const onNas = (extra: Partial<BackupSettingsSummary> = {}): BackupSettingsSummary => ({
        ...makeSummary(),
        destination: { kind: 'local', path: '/mnt/nas-a' },
        ...extra,
      });
      const refuseNotReady = async () => {
        startResponse = { started: false, rejected: 'not-ready', run: IDLE_RUN };
        await service.checkOnce();
      };

      it('lifts the suppression: the next tick asks the runner again, and the failure stays counted', async () => {
        summary = onNas();
        await refuseNotReady();
        expect(recordedOutcomes).toEqual(['failure']);
        const refusedAt = now;

        // The input card's save verifies the same repository.
        now += 20_000;
        summary = { ...onNas({ lastVerifiedAt: now }), schedule: summary.schedule };
        expect((await service.getState()).nextDueAt).toBeLessThanOrEqual(now + CHECK_INTERVAL_MS);

        now = refusedAt + CHECK_INTERVAL_MS;
        startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
        await service.checkOnce();
        expect(startCalls).toHaveLength(2);
        expect((await service.getState()).lastSkip?.reason).toBe('first-backup-pending');
        expect(recordedOutcomes).toEqual(['failure']);
        expect(summary.schedule.consecutiveFailures).toBe(1);
      });

      it('keeps the suppression when the verification predates the refusal', async () => {
        summary = onNas({ lastVerifiedAt: now - 1000 });
        await refuseNotReady();
        now += CHECK_INTERVAL_MS;
        await service.checkOnce();
        expect(startCalls).toHaveLength(1);
      });

      it('one verification lifts one refusal: a refusal after it waits its cycle and counts once', async () => {
        summary = onNas();
        await refuseNotReady();
        now += 20_000;
        summary = { ...onNas({ lastVerifiedAt: now }), schedule: summary.schedule };
        now += CHECK_INTERVAL_MS;
        await refuseNotReady(); // e.g. the connection tool went missing
        expect(startCalls).toHaveLength(2);
        expect(recordedOutcomes).toEqual(['failure', 'failure']);
        for (let tick = 0; tick < 3; tick++) {
          now += CHECK_INTERVAL_MS;
          await service.checkOnce();
        }
        expect(startCalls).toHaveLength(2);
        expect(recordedOutcomes).toEqual(['failure', 'failure']);
      });

      it('does not lift an overlap, a first-backup instruction or a failed round', async () => {
        summary = onNas();
        for (const response of [
          { started: false, run: RUNNING_RUN },
          { started: false, requiresFirstBackupAck: true, run: IDLE_RUN },
          { started: true, run: RUNNING_RUN },
        ] as BackupRunResponse[]) {
          startResponse = response;
          now += INTERVAL_MS['6h'];
          const calls = startCalls.length;
          await service.checkOnce();
          expect(startCalls).toHaveLength(calls + 1);
          now += 20_000;
          summary = { ...onNas({ lastVerifiedAt: now }), schedule: summary.schedule };
          now += CHECK_INTERVAL_MS;
          await service.checkOnce();
          expect(startCalls).toHaveLength(calls + 1);
        }
      });
    });
  });

  describe('notification policy (AC5)', () => {
    beforeEach(() => {
      service.start(); // subscribes (and runs the boot check once against startResponse)
      service.stop(); // detaches timer AND subscription
    });

    it('stop() unsubscribes — a stopped scheduler must not keep deciding', () => {
      finishRound({ ...IDLE_RUN, status: 'failed' }, { consecutiveFailures: 3, crossedThreshold: true, recovered: false });
      expect(streakNotices).toHaveLength(0);
    });
  });

  describe('notification policy while running (AC5)', () => {
    beforeEach(() => {
      service.start();
    });

    it('speaks exactly once, on the round that crosses the threshold', () => {
      finishRound({ ...IDLE_RUN, status: 'failed' }, { consecutiveFailures: 1, crossedThreshold: false, recovered: false });
      finishRound({ ...IDLE_RUN, status: 'failed' }, { consecutiveFailures: 2, crossedThreshold: false, recovered: false });
      finishRound({ ...IDLE_RUN, status: 'failed' }, { consecutiveFailures: 3, crossedThreshold: true, recovered: false });
      finishRound({ ...IDLE_RUN, status: 'failed' }, { consecutiveFailures: 4, crossedThreshold: false, recovered: false });

      expect(streakNotices).toEqual([3]);
      expect(recoveredNotices).toBe(0);
      service.stop();
    });

    it('announces recovery once when a notified streak ends in success', () => {
      finishRound({ ...IDLE_RUN, status: 'succeeded' }, { consecutiveFailures: 0, crossedThreshold: false, recovered: true });
      expect(recoveredNotices).toBe(1);
      service.stop();
    });

    it('stays silent for an unnotified streak ending in success', () => {
      finishRound({ ...IDLE_RUN, status: 'succeeded' }, { consecutiveFailures: 0, crossedThreshold: false, recovered: false });
      expect(recoveredNotices).toBe(0);
      service.stop();
    });

    it('stays silent on cancellation — no outcome, nothing to decide', () => {
      finishRound({ ...IDLE_RUN, status: 'cancelled' }, undefined);
      expect(streakNotices).toHaveLength(0);
      expect(recoveredNotices).toBe(0);
      service.stop();
    });
  });

  describe('getState (AC7)', () => {
    it('computes nextDueAt from the same formula the tick judges with', async () => {
      const lastSuccessAt = now - 60_000;
      summary = makeSummary({ lastSuccessAt });
      const state = await service.getState();
      expect(state.nextDueAt).toBe(lastSuccessAt + INTERVAL_MS['6h']);

      // And the tick agrees: not due now, due exactly at nextDueAt.
      await service.checkOnce();
      expect(startCalls).toHaveLength(0);
      now = state.nextDueAt!;
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
    });

    it('accounts for the attempt suppression in nextDueAt', async () => {
      await service.checkOnce(); // fires at BASE, attempt recorded
      const state = await service.getState();
      expect(state.nextDueAt).toBe(BASE + INTERVAL_MS['6h']);
    });

    it('is absent on manual interval and while disabled', async () => {
      summary = makeSummary({ interval: 'manual' });
      expect((await service.getState()).nextDueAt).toBeUndefined();
      summary = makeSummary({ enabled: false });
      expect((await service.getState()).nextDueAt).toBeUndefined();
    });

    // RU-13.4 v2 #19: "no success yet" judges as epoch + interval (due now) — the screen must get
    // the moment it will actually fire, not 1970.
    it('shows the next tick, not the epoch-based dueness, before any success', async () => {
      const state = await service.getState();
      expect(state.nextDueAt).toBeGreaterThanOrEqual(now);
      expect(state.nextDueAt).toBeLessThanOrEqual(now + CHECK_INTERVAL_MS);

      // With the timer running, an already-due schedule fires on the tick after the last one.
      startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
      summary = makeSummary({ interval: 'manual' });
      service.start(); // boot tick at BASE judges nothing (manual)
      now = BASE + 20_000;
      summary = makeSummary(); // the owner arms the schedule between ticks
      expect((await service.getState()).nextDueAt).toBe(BASE + CHECK_INTERVAL_MS);
      service.stop();

      // The dueness judgment itself is unchanged: still due immediately.
      await service.checkOnce();
      expect(startCalls).toHaveLength(1);
    });

    it('shows the next tick when a shortened interval puts dueness in the past', async () => {
      summary = makeSummary({ lastSuccessAt: now - 3 * 24 * 60 * 60 * 1000 });
      const state = await service.getState();
      expect(state.nextDueAt).toBeGreaterThanOrEqual(now);
      expect(state.nextDueAt).toBeLessThanOrEqual(now + CHECK_INTERVAL_MS);
    });

    // RU-13.4 v2 #20: the first-backup instruction is spent once the owner did what it says.
    it('drops first-backup-pending once a round succeeded after it, whatever its trigger', async () => {
      startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
      await service.checkOnce();
      expect((await service.getState()).lastSkip?.reason).toBe('first-backup-pending');

      // The owner's manual first backup succeeds — only the ledger moves, no scheduled firing.
      now += 5 * 60_000;
      summary = makeSummary({ lastSuccessAt: now });
      expect((await service.getState()).lastSkip).toBeUndefined();
    });

    it('keeps first-backup-pending when the only success is older than the skip', async () => {
      // A destination switched to a fresh repository: the old success predates the skip.
      summary = makeSummary({ lastSuccessAt: now - 2 * INTERVAL_MS['6h'] });
      startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
      await service.checkOnce();
      expect((await service.getState()).lastSkip?.reason).toBe('first-backup-pending');
    });

    it('keeps an overlap skip after a later success — it explains the last firing', async () => {
      startResponse = { started: false, run: RUNNING_RUN };
      await service.checkOnce();
      summary = makeSummary({ lastSuccessAt: now + 60_000 });
      expect((await service.getState()).lastSkip?.reason).toBe('overlap');
    });

    it('reports no skip while the schedule cannot fire', async () => {
      startResponse = { started: false, requiresFirstBackupAck: true, run: IDLE_RUN };
      await service.checkOnce();
      summary = makeSummary({ interval: 'manual' });
      expect((await service.getState()).lastSkip).toBeUndefined();
      summary = makeSummary({ enabled: false });
      expect((await service.getState()).lastSkip).toBeUndefined();
    });
  });

  describe('lifecycle', () => {
    it('start() is idempotent — one subscription, one timer', async () => {
      service.start();
      service.start();
      expect(listeners).toHaveLength(1);
      service.stop();
      expect(listeners).toHaveLength(0);
    });
  });
});
