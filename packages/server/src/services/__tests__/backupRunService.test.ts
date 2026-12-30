/**
 * Story 49.2: the backup runner.
 *
 * No real restic, ever — the wrapper is injected wholesale. The progress fixtures are lines
 * **captured from an actual restic 0.19.1 run** (docs/spike-49.2-restic-backup-run.md §0.1)
 * rather than invented, because a parser tested against made-up JSON only proves it agrees
 * with the test author.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { BackupRunState } from '@hammoc/shared';
import { BackupRunService } from '../backupRunService.js';
import { backupSettingsService } from '../backupSettingsService.js';
import { projectService } from '../projectService.js';
import { resolveStagingDir, FILE_LIST_FILENAME, PLAN_REPORT_FILENAME } from '../../utils/backupPlan.js';
import { classifyResticFailure } from '../resticService.js';
import type { ResticProcessResult, ResticSnapshotListResult } from '../resticService.js';

/** Measured in G-1.O3 O-03-12 2: restic 0.19.1 against a repository folder renamed away. */
const ABSENT_STDERR =
  'Fatal: repository does not exist: unable to open config file: stat /tmp/n21-dest/hammoc/m/config: no such file or directory';

/**
 * Logger capture, hoisted for the same reason 49.1 hoisted its own: the service binds its
 * logger at import time, so a spy installed inside a test would observe nothing and the
 * no-secrets assertion would pass over an empty array.
 */
const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => {
    const record = (message: string, ...args: unknown[]) =>
      logLines.push([message, ...args].map(String).join(' '));
    return { error: record, warn: record, info: record, debug: record, verbose: record };
  },
}));

/** Socket.io is not running in a unit test; the service tolerates that, and so must the mock. */
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => {
    throw new Error('Socket.io not initialized');
  },
  // Story 49.4: the restore guards' default seams — quiet here; restore tests inject their own.
  getActiveStreamStartTimes: () => new Map<string, number>(),
  getActiveSessionCountsByProject: () => new Map<string, number>(),
  evictIdleResidentEnginesForRestore: async () => ({ recycled: [], skipped: [] }),
}));

// ── captured restic 0.19.1 output (spike §0.1) ──

const STATUS_LINE =
  '{"message_type":"status","percent_done":0.23569938666666668,"total_files":60,"files_done":13,"total_bytes":300000000,"bytes_done":70709816,"current_files":["/C/Users/x/big/b21.bin","/C/Users/x/big/b23.bin"]}';
const SUMMARY_LINE =
  '{"message_type":"summary","files_new":61,"files_changed":0,"files_unmodified":0,"dirs_new":9,"data_added":16055825,"data_added_packed":16014114,"total_files_processed":61,"total_bytes_processed":16000006,"total_duration":0.8788793,"snapshot_id":"3b10e05f32a8be0079591b46fc10bb840ed706efc050cf72f71c85f07a5f0176"}';
/** Arrives on **stderr**, not stdout — the axis a stdout-only reader would miss entirely. */
const ERROR_LINE =
  '{"message_type":"error","error":{"message":"open \\\\\\\\?\\\\C:\\\\home\\\\.hammoc\\\\locked.json: Access is denied."},"during":"archival","item":"C:\\\\home\\\\.hammoc\\\\locked.json"}';
/** restic emits plain text on stderr even under `--json` (spike §0.1). */
const NON_JSON_STDERR = 'C:\\home\\.hammoc\\GONE does not exist, skipping';

const READY_BINARY = {
  installed: true,
  versionSupported: true,
  minVersion: '0.14.0',
  setupCommands: { install: '' },
};

describe('backupRunService', () => {
  let home: string;
  let staging: string;
  let service: BackupRunService;
  let states: BackupRunState[];
  let notified: Array<Record<string, unknown>>;
  let backupSpy: ReturnType<typeof vi.fn>;
  let listSpy: ReturnType<typeof vi.fn>;

  /** What the injected wrapper returns unless a test overrides it. */
  let backupScript: {
    stdout?: string[];
    stderr?: string[];
    code?: number;
    hold?: boolean;
  };
  let listResult: ResticSnapshotListResult;

  const write = async (filePath: string, body = '{}') => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, body, 'utf-8');
  };

  /** Make the settings pass the readiness gate for real, through the real settings service. */
  const makeReady = async () => {
    await backupSettingsService.setDestination({ kind: 'local', path: home });
    await backupSettingsService.acknowledgePassword();
    await backupSettingsService.markVerified();
    await backupSettingsService.setEnabled(true, READY_BINARY as never);
  };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-run-home-'));
    staging = resolveStagingDir(home);
    process.env.HAMMOC_HOME_OVERRIDE = home;
    backupSettingsService.resetCacheForTests();
    logLines.length = 0;
    states = [];
    notified = [];

    await write(path.join(home, '.claude', 'projects', 'p1', 't.jsonl'), 'x');
    await write(path.join(home, '.hammoc', 'backup.json'));

    backupScript = { stdout: [STATUS_LINE, SUMMARY_LINE], code: 0 };
    listResult = { ok: true, snapshots: [{ id: 'abc', short_id: 'abc' }], raw: { code: 0, stdout: '[]', stderr: '' } };

    backupSpy = vi.fn(
      async (
        _input: unknown,
        options?: {
          cancelSignal?: AbortSignal;
          onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
        },
      ): Promise<ResticProcessResult> => {
        for (const line of backupScript.stdout ?? []) options?.onLine?.(line, 'stdout');
        for (const line of backupScript.stderr ?? []) options?.onLine?.(line, 'stderr');
        if (backupScript.hold) {
          return new Promise<ResticProcessResult>((resolve) => {
            options?.cancelSignal?.addEventListener('abort', () =>
              resolve({ code: null, stdout: '', stderr: '' }),
            );
          });
        }
        return { code: backupScript.code ?? 0, stdout: '', stderr: backupScript.stderr?.join('\n') ?? '' };
      },
    );
    listSpy = vi.fn(async () => listResult);

    service = new BackupRunService({
      restic: {
        backup: backupSpy as never,
        listSnapshots: listSpy as never,
        getBinaryStatus: (async () => READY_BINARY) as never,
      },
      broadcast: (state) => states.push(state),
      notify: (async (input: Record<string, unknown>) => {
        notified.push(input);
      }) as never,
      homeDir: () => home,
      listProjectRoots: async () => [],
    });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    backupSettingsService.resetCacheForTests();
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  /**
   * Wait for the background round to settle — `start` returns as soon as restic is underway.
   *
   * Two conditions, not one. The terminal status is broadcast from `finish()`, which runs
   * *before* the ledger write, the notification and the `finally` that deletes the round's
   * artifacts — so the round is settled only once it has released the lock (RU-13.4 v2 #2).
   */
  const settled = async () => {
    for (let i = 0; i < 2000; i++) {
      if (
        !['running', 'cancelling', 'idle'].includes(service.getState().status) &&
        !service.isRunningOrPreparing()
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`run never settled — status=${service.getState().status}`);
  };

  describe('a round cut by a restart or crash starts again at boot (ISSUE-197)', () => {
    const mark = () => path.join(home, '.hammoc', 'backup-in-progress.json');
    const exists = async (p: string) => fs.access(p).then(() => true, () => false);

    it('a running round leaves its mark; a cancel removes it, so nothing starts again', async () => {
      await makeReady();
      backupScript = { ...backupScript, hold: true };
      expect((await service.start()).started).toBe(true);
      expect(JSON.parse(await fs.readFile(mark(), 'utf-8'))).toMatchObject({ trigger: 'manual' });

      service.cancel();
      await settled();
      expect(await exists(mark())).toBe(false);
      expect(await service.resumeInterrupted()).toBe(false);
      expect(backupSpy).toHaveBeenCalledTimes(1);
    });

    it('a finished round removes its mark', async () => {
      await makeReady();
      await service.start();
      await settled();
      expect(service.getState().status).toBe('succeeded');
      expect(await exists(mark())).toBe(false);
    });

    it('a mark left behind starts the round again with its trigger — a first backup too, the person agreed already', async () => {
      await makeReady();
      listResult = { ok: true, snapshots: [], raw: { code: 0, stdout: '[]', stderr: '' } };
      await write(mark(), JSON.stringify({ trigger: 'schedule', startedAt: 1 }));

      expect(await service.resumeInterrupted()).toBe(true);
      await settled();
      expect(service.getState()).toMatchObject({ status: 'succeeded', trigger: 'schedule', incremental: false });
      expect(await exists(mark())).toBe(false);
    });

    it('a round that cannot start again is tried once — the mark is gone either way', async () => {
      await write(mark(), JSON.stringify({ trigger: 'manual' }));
      // Not ready (no destination): refused.
      expect(await service.resumeInterrupted()).toBe(false);
      expect(await exists(mark())).toBe(false);
      expect(backupSpy).not.toHaveBeenCalled();
    });

    it('no mark: nothing starts', async () => {
      await makeReady();
      expect(await service.resumeInterrupted()).toBe(false);
      expect(backupSpy).not.toHaveBeenCalled();
    });
  });

  describe('project config roots (Story 60.1)', () => {
    it('skips the representative residence — the global `representative` entry already holds it', async () => {
      vi.spyOn(projectService, 'scanProjects').mockResolvedValue([
        { originalPath: path.join(home, 'work', 'app'), projectSlug: 'app' },
        {
          originalPath: path.join(home, '.hammoc', 'representative'),
          projectSlug: 'residence',
          isRepresentativeResidence: true,
        },
      ] as never);
      const realRoots = new BackupRunService({ homeDir: () => home }) as unknown as {
        listProjectRoots(): Promise<string[]>;
      };

      expect(await realRoots.listProjectRoots()).toEqual([path.join(home, 'work', 'app', '.hammoc')]);
    });
  });

  describe('the readiness gate (Task 5.2)', () => {
    it('refuses when the feature is disabled, and never touches restic', async () => {
      const result = await service.start();
      expect(result).toMatchObject({ started: false, rejected: 'not-ready' });
      expect(backupSpy).not.toHaveBeenCalled();
      expect(listSpy).not.toHaveBeenCalled();
    });

    it('refuses when readiness was lost after enabling', async () => {
      await makeReady();
      await backupSettingsService.clearVerified(); // the destination stopped answering

      const result = await service.start();
      expect(result.rejected).toBe('not-ready');
      expect(backupSpy).not.toHaveBeenCalled();
    });

    it('leaves the previous round visible when a request is refused', async () => {
      await makeReady();
      await service.start({ acknowledgeFirstBackup: true });
      await settled();
      const succeeded = service.getState();
      expect(succeeded.status).toBe('succeeded');

      await backupSettingsService.setEnabled(false, READY_BINARY as never);
      const refused = await service.start();

      // Overwriting this with `failed` would erase a successful backup's record from every
      // open browser because *a later request* was refused.
      expect(refused.run).toEqual(succeeded);
      expect(service.getState().status).toBe('succeeded');
    });
  });

  describe('single flight (Task 5.3)', () => {
    it('returns the current state instead of starting a second round', async () => {
      await makeReady();
      backupScript.hold = true;
      await service.start();
      const second = await service.start();

      expect(second.started).toBe(false);
      expect(backupSpy).toHaveBeenCalledTimes(1);
      service.cancel();
      await settled();
    });

    it('holds the lock through preparation, before restic exists', async () => {
      // The window that matters: the pre-run snapshot listing is a remote round-trip. A lock
      // that only covered `running` would leave it open, and two browsers would start two
      // backups of which only one could ever be cancelled or watched.
      await makeReady();
      let releaseListing!: () => void;
      listSpy.mockImplementation(
        () =>
          new Promise<ResticSnapshotListResult>((resolve) => {
            releaseListing = () => resolve(listResult);
          }),
      );

      const first = service.start({ acknowledgeFirstBackup: true });
      await new Promise((resolve) => setTimeout(resolve, 5)); // let `start` reach the listing
      const second = await service.start();

      expect(second.started).toBe(false);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(backupSpy).not.toHaveBeenCalled();

      releaseListing();
      await first;
      await settled();
      expect(backupSpy).toHaveBeenCalledTimes(1);
    });

    it('releases the lock when preparation ends in a refusal', async () => {
      await makeReady();
      listResult = { ok: true, snapshots: [], raw: { code: 0, stdout: '[]', stderr: '' } };

      const before = service.getState();
      const refused = await service.start();
      expect(refused.requiresFirstBackupAck).toBe(true);
      // The flag is released, so the acknowledged retry gets through…
      const accepted = await service.start({ acknowledgeFirstBackup: true });
      expect(accepted.started).toBe(true);
      await settled();
      // …and the refusal itself changed nothing that a browser can see.
      expect(refused.run).toEqual(before);
    });
  });

  describe('first backup (Task 5.7, AC7)', () => {
    it('asks for acknowledgement when the repository is empty', async () => {
      await makeReady();
      listResult = { ok: true, snapshots: [], raw: { code: 0, stdout: '[]', stderr: '' } };

      const result = await service.start();
      expect(result).toMatchObject({ started: false, requiresFirstBackupAck: true });
      expect(backupSpy).not.toHaveBeenCalled();
    });

    it('starts once acknowledged', async () => {
      await makeReady();
      listResult = { ok: true, snapshots: [], raw: { code: 0, stdout: '[]', stderr: '' } };

      const result = await service.start({ acknowledgeFirstBackup: true });
      expect(result.started).toBe(true);
      expect(result.run.incremental).toBe(false);
      await settled();
    });

    it('marks a round incremental when snapshots already exist', async () => {
      await makeReady();
      const result = await service.start();
      expect(result.started).toBe(true);
      expect(result.run.incremental).toBe(true);
      await settled();
    });

    it('fails the attempt when the destination cannot be reached', async () => {
      await makeReady();
      listResult = {
        ok: false,
        reason: 'network',
        errorMessage: 'Fatal: dial tcp: connection refused',
        raw: { code: 1, stdout: '', stderr: '' },
      };

      const result = await service.start();

      // Not a refusal: we tried to run and could not reach the destination, which is a failed
      // attempt and belongs in the visible state.
      expect(result.started).toBe(false);
      expect(service.getState()).toMatchObject({
        status: 'failed',
        failure: { reason: 'network', retryable: true },
      });
      expect(backupSpy).not.toHaveBeenCalled();
      expect(notified).toHaveLength(1);
    });

    it('names the unplugged disk when the checked repository is gone (RU-13.4 v2 #23)', async () => {
      await makeReady();
      // The listing's reason comes from the real classifier, as `listSnapshots` produces it.
      listResult = {
        ok: false,
        reason: classifyResticFailure(10, ABSENT_STDERR),
        raw: { code: 10, stdout: '', stderr: ABSENT_STDERR },
      };

      const result = await service.start();

      expect(result.started).toBe(false);
      expect(service.getState()).toMatchObject({
        status: 'failed',
        failure: { reason: 'repository-missing', retryable: true },
      });
      expect(notified).toEqual([
        expect.objectContaining({ status: 'failed', failureReason: 'repository-missing', retryable: true }),
      ]);
    });
  });

  describe('rounds in sequence (QA REL-002 · TEST-001)', () => {
    it("a pre-run failure does not wear the previous round's result", async () => {
      await makeReady();
      await service.start();
      await settled();
      expect(service.getState().result?.snapshotId).toBeDefined();
      notified.length = 0;

      listResult = {
        ok: false,
        reason: 'network',
        errorMessage: 'Fatal: dial tcp: connection refused',
        raw: { code: 1, stdout: '', stderr: '' },
      };
      await service.start();

      // The owner's first question about a failed report is "was a snapshot made?" — inheriting
      // the previous round's id, counts and progress here answered it with a lie.
      const failed = service.getState();
      expect(failed.status).toBe('failed');
      expect(failed.result).toBeUndefined();
      expect(failed.progress).toBeUndefined();
      expect(failed.startedAt).toBeUndefined();
      expect(failed.incremental).toBeUndefined();
      expect(notified).toHaveLength(1);
      expect(notified[0]).not.toHaveProperty('snapshotId');
      expect(notified[0]).not.toHaveProperty('filesNew');
      expect(notified[0]).not.toHaveProperty('dataAdded');
    });

    it('success → failure → success: every state speaks only of its own round', async () => {
      await makeReady();
      await service.start();
      await settled();
      expect(service.getState().status).toBe('succeeded');

      listResult = { ok: false, reason: 'network', raw: { code: 1, stdout: '', stderr: '' } };
      await service.start();
      expect(service.getState().status).toBe('failed');
      expect(service.getState().result).toBeUndefined();

      listResult = { ok: true, snapshots: [{ id: 'abc', short_id: 'abc' }], raw: { code: 0, stdout: '[]', stderr: '' } };
      const third = await service.start();
      expect(third.started).toBe(true);
      await settled();
      const final = service.getState();
      expect(final.status).toBe('succeeded');
      expect(final.result?.snapshotId).toBeDefined();
      expect(final.failure).toBeUndefined(); // the failed attempt must not haunt the next success
    });

    it('passes no option override to the pre-run listing, so the wrapper cap applies (QA REL-001)', async () => {
      // The wrapper defaults a 60s cap on `listSnapshots`; the one way to lose it is exactly
      // what the runner used to do — pass an options object whose timeoutMs is undefined.
      // Without the cap, an unreachable destination holds the preparation lock for as long as
      // restic keeps retrying, during which start is ignored and cancel does not work.
      await makeReady();
      await service.start();
      await settled();
      // Only the round's key (RU-13.4 v2 #25, verify16) — still no options object.
      expect(listSpy.mock.calls[0]).toHaveLength(1);
      expect(listSpy.mock.calls[0][0]).toMatchObject({ destination: { kind: 'local', path: home } });
    });
  });

  describe('progress (AC3)', () => {
    it('translates captured restic status lines into run progress', async () => {
      await makeReady();
      await service.start();
      await settled();

      const running = states.find((s) => s.progress?.percentDone !== undefined);
      expect(running?.progress).toMatchObject({
        percentDone: 0.23569938666666668,
        filesDone: 13,
        totalFiles: 60,
        bytesDone: 70709816,
        totalBytes: 300000000,
        // restic reports a LIST of concurrently-read files; the screen shows one.
        currentFile: '/C/Users/x/big/b21.bin',
      });
      // No status line on 0.19.1 carried an ETA, so the field stays empty rather than faked.
      expect(running?.progress?.secondsRemaining).toBeUndefined();
    });

    it('keeps going when a line is not JSON', async () => {
      await makeReady();
      backupScript = {
        stdout: ['{ this is not json', STATUS_LINE, '', SUMMARY_LINE],
        stderr: [NON_JSON_STDERR],
        code: 0,
      };

      await service.start();
      await settled();

      expect(service.getState().status).toBe('succeeded');
      expect(service.getState().result?.snapshotId).toBe('3b10e05f');
    });

    it('counts error lines that arrive on stderr', async () => {
      // Measured: restic writes `error` to stderr. Listening to stdout alone would report zero
      // unreadable files on every partially-failed round.
      await makeReady();
      backupScript = { stdout: [SUMMARY_LINE], stderr: [ERROR_LINE, ERROR_LINE], code: 3 };

      await service.start();
      await settled();

      expect(service.getState().progress?.errorCount).toBe(2);
      expect(service.getState().status).toBe('partial');
    });

    it('coalesces progress frames but pushes transitions immediately', async () => {
      await makeReady();
      backupScript = { stdout: Array.from({ length: 50 }, () => STATUS_LINE).concat(SUMMARY_LINE), code: 0 };

      await service.start();
      await settled();

      // 50 status lines would be 50 frames unthrottled; transitions are 2 (start + finish).
      expect(states.length).toBeLessThan(20);
      expect(states[0]?.status).toBe('running');
      expect(states[states.length - 1]?.status).toBe('succeeded');
    });
  });

  describe('outcomes (Task 5.5, AC6)', () => {
    it('exit 0 succeeds and carries the summary', async () => {
      await makeReady();
      await service.start();
      await settled();

      expect(service.getState()).toMatchObject({
        status: 'succeeded',
        result: { snapshotId: '3b10e05f', filesNew: 61, filesChanged: 0, dataAdded: 16055825 },
      });
    });

    it('exit 3 is partial and still carries a snapshot id', async () => {
      await makeReady();
      backupScript = { stdout: [SUMMARY_LINE], stderr: [ERROR_LINE], code: 3 };
      await service.start();
      await settled();

      const state = service.getState();
      expect(state.status).toBe('partial');
      // Exit 3 means "written, but some sources were unreadable" — the round produced something
      // restorable, so calling it a failure would send the owner to re-run what mostly worked.
      expect(state.result?.snapshotId).toBe('3b10e05f');
    });

    it('classifies other exits and fills retryability from the table', async () => {
      await makeReady();
      backupScript = { stdout: [], stderr: ['Fatal: repository is already locked'], code: 11 };
      await service.start();
      await settled();

      expect(service.getState().failure).toMatchObject({
        reason: 'repo-locked',
        // Retrying often WOULD work, but Hammoc never runs `unlock`, so a silent retry loop
        // against a lock nobody removes runs forever. The owner has to be told.
        retryable: false,
      });
    });

    it('reports network failures as retryable', async () => {
      await makeReady();
      backupScript = { stdout: [], stderr: ['Fatal: dial tcp: connection refused'], code: 1 };
      await service.start();
      await settled();

      expect(service.getState().failure).toMatchObject({ reason: 'network', retryable: true });
    });

    it('names a repository that vanished mid-round (RU-13.4 v2 #23)', async () => {
      await makeReady();
      backupScript = { stdout: [], stderr: [ABSENT_STDERR], code: 10 };
      await service.start();
      await settled();

      expect(service.getState().failure).toMatchObject({ reason: 'repository-missing', retryable: true });
      expect(notified[0]).toMatchObject({ status: 'failed', failureReason: 'repository-missing', retryable: true });
    });
  });

  describe('cancellation (AC4)', () => {
    it('ends as cancelled and sends no notification', async () => {
      await makeReady();
      backupScript = { stdout: [STATUS_LINE], hold: true };

      await service.start();
      expect(service.getState().status).toBe('running');
      service.cancel();
      await settled();

      expect(service.getState().status).toBe('cancelled');
      // The owner did this deliberately; telling them about it is noise.
      expect(notified).toHaveLength(0);
    });

    it('is a no-op when nothing is running', async () => {
      const state = service.cancel();
      expect(state.status).toBe('idle');
    });
  });

  describe('redaction (Task 3, AC2b)', () => {
    it('stages a redacted copy and backs that up instead of the original', async () => {
      await makeReady();
      await write(
        path.join(home, '.hammoc', 'preferences.json'),
        JSON.stringify({ language: 'ko', telegram: { botToken: 'SECRET-BOT-TOKEN', chatId: '7' } }),
      );

      let listBody = '';
      let copyBody = '';
      backupSpy.mockImplementation(async (input: { fileListPath: string }, options?: { onLine?: (l: string, s: 'stdout' | 'stderr') => void }) => {
        listBody = await fs.readFile(input.fileListPath, 'utf-8');
        copyBody = await fs.readFile(path.join(staging, 'preferences.json'), 'utf-8');
        options?.onLine?.(SUMMARY_LINE, 'stdout');
        return { code: 0, stdout: '', stderr: '' };
      });

      await service.start();
      await settled();

      expect(copyBody).not.toContain('SECRET-BOT-TOKEN');
      expect(JSON.parse(copyBody)).toEqual({ language: 'ko', telegram: { chatId: '7' } });
      expect(listBody).toContain(path.join(staging, 'preferences.json'));
      expect(listBody).not.toContain(path.join(home, '.hammoc', 'preferences.json'));
    });

    it('blocks the whole round when a secret survives redaction', async () => {
      await makeReady();
      // The realistic bug: the value is duplicated under a key the redaction list does not name.
      await write(
        path.join(home, '.hammoc', 'preferences.json'),
        JSON.stringify({
          telegram: { botToken: 'SECRET-BOT-TOKEN' },
          legacyCopy: 'SECRET-BOT-TOKEN',
        }),
      );

      const result = await service.start();
      expect(result.started).toBe(false);

      const state = service.getState();
      expect(state.status).toBe('failed');
      expect(state.failure).toMatchObject({ reason: 'redaction-leak', retryable: false });
      expect(backupSpy).not.toHaveBeenCalled();

      // Dot-paths only — the value must not travel anywhere.
      expect(state.report.redactionBlocked?.paths).toContain('legacyCopy');
      const serialized = JSON.stringify(state) + logLines.join('\n') + JSON.stringify(notified);
      expect(serialized).not.toContain('SECRET-BOT-TOKEN');
    });

    it('skips an unparseable original without stopping the round', async () => {
      await makeReady();
      await write(path.join(home, '.hammoc', 'preferences.json'), 'not json at all');

      let listBody = '';
      backupSpy.mockImplementation(async (input: { fileListPath: string }, options?: { onLine?: (l: string, s: 'stdout' | 'stderr') => void }) => {
        listBody = await fs.readFile(input.fileListPath, 'utf-8');
        options?.onLine?.(SUMMARY_LINE, 'stdout');
        return { code: 0, stdout: '', stderr: '' };
      });

      await service.start();
      await settled();

      // One corrupt settings file must not stop the session transcripts from being backed up…
      expect(service.getState().status).toBe('succeeded');
      // …but shipping it whole would defeat fail-closed, so it is left out and reported.
      expect(listBody).not.toContain(path.join(home, '.hammoc', 'preferences.json'));
      expect(service.getState().report.redactionSkipped?.files).toEqual([
        path.join(home, '.hammoc', 'preferences.json'),
      ]);
    });
  });

  describe('the plan report travels inside the snapshot (Task 3.5)', () => {
    it('writes it to the staging dir and lists it as a backup target', async () => {
      await makeReady();
      await write(path.join(home, '.hammoc', 'mystery.json'), '{"token":"SECRET-VALUE"}');

      let listBody = '';
      let reportBody = '';
      backupSpy.mockImplementation(async (input: { fileListPath: string }, options?: { onLine?: (l: string, s: 'stdout' | 'stderr') => void }) => {
        listBody = await fs.readFile(input.fileListPath, 'utf-8');
        reportBody = await fs.readFile(path.join(staging, PLAN_REPORT_FILENAME), 'utf-8');
        options?.onLine?.(SUMMARY_LINE, 'stdout');
        return { code: 0, stdout: '', stderr: '' };
      });

      await service.start();
      await settled();

      expect(listBody).toContain(path.join(staging, PLAN_REPORT_FILENAME));
      expect(reportBody).toContain('mystery.json');
      expect(reportBody).not.toContain('SECRET-VALUE');
      // The file list is restic's input, not content worth keeping, and its bytes change every
      // round — backing it up would show as snapshot drift.
      expect(listBody).not.toContain(FILE_LIST_FILENAME);
    });
  });

  describe('cleanup (Task 5.8)', () => {
    const artifactsLeft = async () => {
      try {
        return await fs.readdir(staging);
      } catch {
        return [];
      }
    };

    it('removes every artifact after success', async () => {
      await makeReady();
      await write(path.join(home, '.hammoc', 'preferences.json'), JSON.stringify({ telegram: {} }));
      await service.start();
      await settled();
      expect(await artifactsLeft()).toEqual([]);
    });

    it('removes them after a failure too', async () => {
      await makeReady();
      backupScript = { stdout: [], stderr: ['Fatal: nope'], code: 1 };
      await service.start();
      await settled();
      expect(await artifactsLeft()).toEqual([]);
    });

    it('removes them after cancellation', async () => {
      await makeReady();
      backupScript = { hold: true };
      await service.start();
      service.cancel();
      await settled();
      expect(await artifactsLeft()).toEqual([]);
    });

    it('removes the redacted copy even when the leak check blocked the round', async () => {
      // The copy is a plaintext settings file outside the hardened ~/.hammoc directory. Leaving
      // one behind after a blocked round would be a slow leak of exactly what this epic guards.
      await makeReady();
      await write(
        path.join(home, '.hammoc', 'preferences.json'),
        JSON.stringify({ telegram: { botToken: 'SECRET-BOT-TOKEN' }, copy: 'SECRET-BOT-TOKEN' }),
      );
      await service.start();
      expect(await artifactsLeft()).toEqual([]);
    });
  });

  describe('notification (AC6)', () => {
    it('reports success with counts and no stderr', async () => {
      await makeReady();
      await service.start();
      await settled();

      expect(notified).toHaveLength(1);
      expect(notified[0]).toMatchObject({
        status: 'succeeded',
        snapshotId: '3b10e05f',
        filesNew: 61,
        dataAdded: 16055825,
      });
    });

    it('reports a failure cause and its retryability', async () => {
      await makeReady();
      backupScript = { stdout: [], stderr: ['Fatal: wrong password or no key found'], code: 12 };
      await service.start();
      await settled();

      expect(notified[0]).toMatchObject({
        status: 'failed',
        failureReason: 'credentials-rejected',
        retryable: false,
      });
      // Telegram is a third party: raw stderr and source paths must not reach it.
      expect(JSON.stringify(notified[0])).not.toContain('Fatal:');
    });

    it('flags unclassified entries so the owner knows to look', async () => {
      await makeReady();
      await write(path.join(home, '.hammoc', 'mystery.json'), '{}');
      await service.start();
      await settled();

      expect(notified[0]).toMatchObject({ unclassifiedCount: 1 });
    });

    it('a failing notification channel does not turn a successful backup into a failure', async () => {
      await makeReady();
      service = new BackupRunService({
        restic: {
          backup: backupSpy as never,
          listSnapshots: listSpy as never,
          getBinaryStatus: (async () => READY_BINARY) as never,
        },
        broadcast: (state) => states.push(state),
        notify: (async () => {
          throw new Error('telegram unreachable');
        }) as never,
        homeDir: () => home,
        listProjectRoots: async () => [],
      });

      await service.start();
      await settled();
      expect(service.getState().status).toBe('succeeded');
    });
  });

  describe('round-finished listener + schedule ledger (Story 49.3, Task 3)', () => {
    type ListenerCall = { state: BackupRunState; outcome?: Record<string, unknown> };
    let calls: ListenerCall[];

    beforeEach(() => {
      calls = [];
      service.onRoundFinished((state, outcome) =>
        calls.push({ state, ...(outcome ? { outcome: outcome as never } : {}) }),
      );
    });

    it('fires on success with the ledger record in the payload, and stamps lastSuccessAt', async () => {
      await makeReady();
      await service.start();
      await settled();

      expect(calls).toHaveLength(1);
      expect(calls[0].state.status).toBe('succeeded');
      expect(calls[0].outcome).toEqual({
        consecutiveFailures: 0,
        crossedThreshold: false,
        recovered: false,
      });
      // A defensive copy, not the live object — mutating it must not touch the runner's state.
      (calls[0].state as { status: string }).status = 'idle';
      expect(service.getState().status).toBe('succeeded');

      const summary = await backupSettingsService.getSummary();
      expect(typeof summary.schedule.lastSuccessAt).toBe('number');
    });

    it('counts partial as success — a snapshot was written (exit 3)', async () => {
      await makeReady();
      await backupSettingsService.recordRunOutcome('failure'); // pre-existing streak
      backupScript = { stdout: [SUMMARY_LINE], stderr: [ERROR_LINE], code: 3 };

      await service.start();
      await settled();

      expect(calls[0].state.status).toBe('partial');
      expect(calls[0].outcome).toMatchObject({ consecutiveFailures: 0 });
      const summary = await backupSettingsService.getSummary();
      expect(typeof summary.schedule.lastSuccessAt).toBe('number');
    });

    it('fires on cancellation with NO outcome — neither counted nor reset', async () => {
      await makeReady();
      await backupSettingsService.recordRunOutcome('failure');
      backupScript = { hold: true };

      await service.start();
      service.cancel();
      await settled();

      expect(calls).toHaveLength(1);
      expect(calls[0].state.status).toBe('cancelled');
      expect(calls[0].outcome).toBeUndefined();
      const summary = await backupSettingsService.getSummary();
      // Counting it would make three cancellations a false alarm; resetting would let a
      // cancellation erase a real failure streak. It moves nothing.
      expect(summary.schedule.consecutiveFailures).toBe(1);
      expect(summary.schedule.lastSuccessAt).toBeUndefined();
    });

    it('fires on a pre-run (withoutRound) failure and counts it as a failed attempt', async () => {
      await makeReady();
      listResult = { ok: false, reason: 'network', raw: { code: 1, stdout: '', stderr: '' } };

      await service.start();

      expect(calls).toHaveLength(1);
      expect(calls[0].state.status).toBe('failed');
      expect(calls[0].outcome).toMatchObject({ consecutiveFailures: 1 });
    });

    it('never fires on a refusal — a request turned away is not a round', async () => {
      const refused = await service.start(); // not-ready
      expect(refused.rejected).toBe('not-ready');
      expect(calls).toHaveLength(0);
    });

    it('a throwing listener does not change what the round was', async () => {
      await makeReady();
      service.onRoundFinished(() => {
        throw new Error('scheduler bug');
      });

      await service.start();
      await settled();
      expect(service.getState().status).toBe('succeeded');
      expect(calls[0].state.status).toBe('succeeded'); // the earlier listener still ran
    });

    it('unsubscribe stops the calls', async () => {
      await makeReady();
      const off = service.onRoundFinished(() => calls.push({ state: service.getState() }));
      off();
      await service.start();
      await settled();
      expect(calls).toHaveLength(1); // only the beforeEach listener
    });
  });

  describe('trigger-scoped notification (Story 49.3, Task 3.3)', () => {
    it('suppresses the per-round notification for schedule rounds', async () => {
      await makeReady();
      await service.start({ trigger: 'schedule' });
      await settled();

      expect(service.getState().status).toBe('succeeded');
      expect(notified).toHaveLength(0);
    });

    it('suppresses it for failed schedule rounds too — the streak threshold speaks instead', async () => {
      await makeReady();
      backupScript = { stdout: [], stderr: ['Fatal: dial tcp: connection refused'], code: 1 };
      await service.start({ trigger: 'schedule' });
      await settled();

      expect(service.getState().status).toBe('failed');
      expect(notified).toHaveLength(0);
    });

    it('suppresses it for a schedule round that fails before running', async () => {
      await makeReady();
      listResult = { ok: false, reason: 'network', raw: { code: 1, stdout: '', stderr: '' } };
      await service.start({ trigger: 'schedule' });

      expect(service.getState().status).toBe('failed');
      expect(notified).toHaveLength(0);
    });

    it('manual rounds keep notifying exactly as before', async () => {
      await makeReady();
      await service.start({ trigger: 'manual' });
      await settled();
      expect(notified).toHaveLength(1);
    });
  });

  describe('restore rounds (Story 49.4)', () => {
    // Captured restore output shapes (spike 49.4 §0.1) — note the restore-specific field names.
    const R_STATUS =
      '{"message_type":"status","percent_done":0.5,"total_files":79,"files_restored":11,"total_bytes":629145709,"bytes_restored":77440327}';
    const R_SUMMARY =
      '{"message_type":"summary","total_files":79,"files_restored":78,"total_bytes":629145709,"bytes_restored":629145709}';
    const R_ERROR =
      '{"message_type":"error","error":{"message":"open s2.md: The process cannot access the file because it is being used by another process."},"during":"restore","item":"\\\\s2.md"}';

    const SNAP_ID = 'a'.repeat(64);

    let restoreSpy: ReturnType<typeof vi.fn>;
    let restoreScript: { stdout?: string[]; stderr?: string[]; code?: number | null; hold?: boolean };
    let restoreNotified: Array<Record<string, unknown>>;
    let recordSpy: ReturnType<typeof vi.fn>;
    let recycleSpy: ReturnType<typeof vi.fn>;
    let sameMachine: boolean;
    let activeStreams: Map<string, number>;
    let skippedEngines: string[];
    let snapshotPaths: string[];
    let applyPrefsSpy: ReturnType<typeof vi.fn>;
    let invalidateSpy: ReturnType<typeof vi.fn>;

    /** Build a runner with the full 49.4 seam set injected. */
    const listRestoreSnapshots = async () => ({
      ok: true as const,
      snapshots: [{ id: SNAP_ID, short_id: 'aaaaaaaa', paths: snapshotPaths }],
      raw: { code: 0, stdout: '[]', stderr: '' },
    });
    const buildRestoreService = (listSnapshots: (target?: unknown) => Promise<unknown> = listRestoreSnapshots) =>
      new BackupRunService({
        restic: {
          backup: backupSpy as never,
          listSnapshots: listSnapshots as never,
          getBinaryStatus: (async () => READY_BINARY) as never,
          restore: restoreSpy as never,
        },
        broadcast: (state) => states.push(state),
        notify: (async (input: Record<string, unknown>) => {
          notified.push(input);
        }) as never,
        notifyRestore: (async (input: Record<string, unknown>) => {
          restoreNotified.push(input);
        }) as never,
        recordOutcome: recordSpy as never,
        homeDir: () => home,
        listProjectRoots: async () => [],
        getActiveStreams: () => activeStreams,
        getActiveCountsByProject: () => new Map([['proj-a', activeStreams.size]]),
        recycleIdleEngines: recycleSpy as never,
        isSameMachineSnapshot: async () => sameMachine,
        applyRestoredPreferences: applyPrefsSpy as never,
        invalidateSessionCaches: invalidateSpy as never,
      });

    /** Destination + credentials only — deliberately NOT enabled and NOT verified. */
    const makeRestoreReady = async () => {
      await backupSettingsService.setDestination({ kind: 'local', path: home });
    };

    const settledOn = async (svc: BackupRunService) => {
      for (let i = 0; i < 2000; i++) {
        if (!['running', 'cancelling', 'idle'].includes(svc.getState().status) && !svc.isRunningOrPreparing()) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`restore never settled — status=${svc.getState().status}`);
    };

    beforeEach(async () => {
      restoreNotified = [];
      restoreScript = { stdout: [R_STATUS, R_SUMMARY], code: 0 };
      sameMachine = true;
      activeStreams = new Map();
      skippedEngines = [];
      snapshotPaths = [
        path.join(home, '.claude', 'projects'),
        path.join(home, '.hammoc-backup-staging'),
        path.join(home, '.hammoc', 'backup.json'),
      ];
      recordSpy = vi.fn(async () => ({ consecutiveFailures: 0, crossedThreshold: false, recovered: false }));
      recycleSpy = vi.fn(async () => ({ recycled: ['idle-1'], skipped: skippedEngines }));
      invalidateSpy = vi.fn(async () => {});
      // Stands in for the preferences save path: the same merge (null clears a key), on the
      // fixture home's file.
      applyPrefsSpy = vi.fn(async (patch: Record<string, unknown>) => {
        const livePath = path.join(home, '.hammoc', 'preferences.json');
        let current: Record<string, unknown> = {};
        try {
          current = JSON.parse(await fs.readFile(livePath, 'utf-8'));
        } catch {
          current = {};
        }
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete current[key];
          else current[key] = value;
        }
        await write(livePath, JSON.stringify(current));
      });
      restoreSpy = vi.fn(
        async (
          _input: unknown,
          options?: {
            cancelSignal?: AbortSignal;
            onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
          },
        ): Promise<ResticProcessResult> => {
          for (const line of restoreScript.stdout ?? []) options?.onLine?.(line, 'stdout');
          for (const line of restoreScript.stderr ?? []) options?.onLine?.(line, 'stderr');
          if (restoreScript.hold) {
            // Mirror Node's spawn: an ALREADY-aborted signal ends the process immediately —
            // the abort can land between the runner's mkdir await and this call.
            if (options?.cancelSignal?.aborted) return { code: null, stdout: '', stderr: '' };
            return new Promise<ResticProcessResult>((resolve) => {
              options?.cancelSignal?.addEventListener('abort', () =>
                resolve({ code: null, stdout: '', stderr: '' }),
              );
            });
          }
          return {
            code: restoreScript.code ?? 0,
            stdout: '',
            stderr: restoreScript.stderr?.join('\n') ?? '',
          };
        },
      );
    });

    it('shares THE lock: a running backup refuses restore, a running restore refuses backup and the scheduler', async () => {
      await makeReady();
      backupScript = { hold: true };
      await service.start();

      // The singleton lock is per-instance; drive the SAME instance for the overlap case.
      const svc = service as unknown as {
        startRestore: BackupRunService['startRestore'];
      };
      const refused = await svc.startRestore.call(service, {
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      expect(refused).toMatchObject({ started: false, rejected: 'overlap' });

      service.cancel();
      await settled();

      // And the other direction: restore holds, backup (manual or scheduled) is refused.
      const restoreService = buildRestoreService();
      await makeRestoreReady();
      restoreScript = { hold: true };
      const started = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out2'),
      });
      expect(started.started).toBe(true);
      const backupRefused = await restoreService.start({ trigger: 'schedule' });
      expect(backupRefused.started).toBe(false);
      restoreService.cancel();
      await settledOn(restoreService);
    });

    it('restores with the backup feature DISABLED — disaster recovery is exactly that state', async () => {
      await makeRestoreReady(); // no setEnabled, no markVerified, no acknowledge
      const restoreService = buildRestoreService();

      const response = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'extract'),
      });
      expect(response.started).toBe(true);
      await settledOn(restoreService);
      expect(restoreService.getState().status).toBe('succeeded');
    });

    it('refuses without destination/credentials (not-ready), leaving state untouched', async () => {
      const restoreService = buildRestoreService();
      const response = await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place' });
      expect(response).toMatchObject({ started: false, rejected: 'not-ready' });
      expect(states).toHaveLength(0);
      expect(restoreService.getState().status).toBe('idle');
    });

    it('SERVER-enforces the machine gate: a foreign snapshot is refused (AC3)', async () => {
      await makeRestoreReady();
      sameMachine = false;
      const restoreService = buildRestoreService();
      const response = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      expect(response).toMatchObject({ started: false, rejected: 'foreign-machine' });
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it('SERVER-enforces the overwrite confirmation for in-place (AC5)', async () => {
      await makeRestoreReady();
      const restoreService = buildRestoreService();
      const response = await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place' });
      expect(response).toMatchObject({ started: false, rejected: 'confirm-required' });
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(states).toHaveLength(0);
    });

    it('refuses in-place while streams run, naming what is in the way (AC6a)', async () => {
      await makeRestoreReady();
      activeStreams = new Map([
        ['session-1', Date.now()],
        ['session-2', Date.now()],
      ]);
      const restoreService = buildRestoreService();
      const response = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'in-place',
        confirmOverwrite: true,
      });
      expect(response).toMatchObject({ started: false, rejected: 'active-sessions' });
      expect(response.activeSessions).toEqual({ count: 2, byProject: { 'proj-a': 2 } });
      expect(recycleSpy).not.toHaveBeenCalled(); // stream check comes first
    });

    it('evicts idle engines, and refuses when the recycle reports still-generating ones (AC6b)', async () => {
      await makeRestoreReady();
      skippedEngines = ['busy-session'];
      const restoreService = buildRestoreService();
      const response = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'in-place',
        confirmOverwrite: true,
      });
      expect(recycleSpy).toHaveBeenCalledTimes(1);
      expect(response).toMatchObject({
        started: false,
        rejected: 'active-sessions',
        activeSessions: { count: 1 },
      });
    });

    it('folder mode needs an empty or new directory, and skips every write guard', async () => {
      await makeRestoreReady();
      await write(path.join(home, 'occupied', 'file.txt'), 'x');
      const restoreService = buildRestoreService();

      const refused = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'occupied'),
      });
      expect(refused).toMatchObject({ started: false, rejected: 'invalid-target' });

      const ok = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'brand-new'),
      });
      expect(ok.started).toBe(true);
      await settledOn(restoreService);
      // Folder mode never consults the write guards — nothing on the live disk is touched.
      expect(recycleSpy).not.toHaveBeenCalled();
    });

    // RU-13.4 v2 verify16 (복원 갈래): the start-up lookup and every restore call used to read
    // the configured destination each on their own, so a save between them restored a snapshot
    // picked in A from B. Both now take the key read at the round's start.
    it('restores from the repository the snapshot was looked up in, whatever is saved meanwhile', async () => {
      await makeRestoreReady();
      const planned = {
        destination: { kind: 'local', path: home },
        machineId: await backupSettingsService.getMachineId(),
        credentials: await backupSettingsService.readCredentials(),
      };
      let releaseListing!: () => void;
      const listingGate = new Promise<void>((resolve) => {
        releaseListing = resolve;
      });
      const gatedList = vi.fn(async (_target?: unknown) => {
        await listingGate;
        return listRestoreSnapshots();
      });
      const restoreService = buildRestoreService(gatedList);

      const starting = restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'restored-by-key'),
      });
      await vi.waitFor(() => expect(gatedList).toHaveBeenCalledTimes(1));
      await backupSettingsService.setDestination(
        { kind: 's3', endpoint: 'https://s3.b.example', bucket: 'bucket-b' },
        { s3AccessKeyId: 'KEY-B', s3SecretAccessKey: 'SECRET-B' },
      );
      releaseListing();
      expect((await starting).started).toBe(true);
      await settledOn(restoreService);

      expect(gatedList.mock.calls[0]![0]).toEqual(planned);
      expect(restoreSpy).toHaveBeenCalledTimes(snapshotPaths.length);
      for (const call of restoreSpy.mock.calls) {
        expect((call[0] as { repository?: unknown }).repository).toEqual(planned);
      }
    });

    it('runs ONE subtree restore per path in order — the adopted argv form (spike §0.2)', async () => {
      await makeRestoreReady();
      const restoreService = buildRestoreService();
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'in-place',
        confirmOverwrite: true,
      });
      await settledOn(restoreService);

      expect(restoreSpy).toHaveBeenCalledTimes(3);
      const inputs = restoreSpy.mock.calls.map((call) => call[0] as Record<string, unknown>);
      // Parent subtree + root-anchored include of the basename, file and directory alike.
      expect(inputs[0]).toMatchObject({
        snapshotId: SNAP_ID,
        targetDir: path.join(home, '.claude'),
        includePaths: ['/projects'],
      });
      // The backup feature's own settings go to staging, never onto the live file (RU-13.4 v2 #1).
      expect(inputs[2]).toMatchObject({
        targetDir: staging,
        includePaths: ['/backup.json'],
      });
      expect((inputs[2].subtree as string).endsWith('/.hammoc')).toBe(true);
      expect((inputs[0].subtree as string).endsWith('/.claude')).toBe(true);

      const state = restoreService.getState();
      expect(state.status).toBe('succeeded');
      expect(state.operation).toBe('restore');
      expect(state.restoreDetail).toMatchObject({ snapshotId: 'aaaaaaaa', mode: 'in-place' });
      expect(state.result?.snapshotId).toBe('aaaaaaaa');
    });

    it('folder mode lays paths out under the folder with plain-directory ancestors', async () => {
      await makeRestoreReady();
      const target = path.join(home, 'extracted');
      const restoreService = buildRestoreService();
      await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'folder', targetPath: target });
      await settledOn(restoreService);

      const firstTarget = restoreSpy.mock.calls[0][0].targetDir as string;
      expect(firstTarget.startsWith(target)).toBe(true);
      // Drive letter as first segment — restic's own layout, but WE made the directories.
      const rel = path.relative(target, firstTarget);
      expect(rel.split(path.sep)[0]).toMatch(/^[A-Za-z]$/);
      await expect(fs.stat(firstTarget)).resolves.toBeTruthy();
    });

    it('honors an explicit include selection and refuses an unknown one (AC4)', async () => {
      await makeRestoreReady();
      const restoreService = buildRestoreService();

      const refused = await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'o1'),
        includePaths: ['D:/not/in/snapshot'],
      });
      expect(refused).toMatchObject({ started: false, rejected: 'invalid-target' });

      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'o2'),
        includePaths: [path.join(home, '.hammoc', 'backup.json')],
      });
      await settledOn(restoreService);
      expect(restoreSpy).toHaveBeenCalledTimes(1);
      expect(restoreSpy.mock.calls[0][0]).toMatchObject({ includePaths: ['/backup.json'] });
    });

    it('synthesizes overall progress across the path sequence and maps restore field names', async () => {
      await makeRestoreReady();
      const restoreService = buildRestoreService();
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      await settledOn(restoreService);

      const progressFrames = states.filter(
        (state) => state.operation === 'restore' && state.progress?.percentDone !== undefined,
      );
      // Broadcast throttling coalesces frames, so which frames survive is timing-dependent —
      // assert the synthesis properties instead of a specific frame: every overall percent is
      // weighted into [0,1], and the highest one is (2 completed paths + 0.5)/3, never the
      // raw per-path 0.5-of-79-files reading.
      expect(progressFrames.length).toBeGreaterThan(0);
      for (const frame of progressFrames) {
        expect(frame.progress!.percentDone!).toBeGreaterThanOrEqual(0);
        expect(frame.progress!.percentDone!).toBeLessThanOrEqual(1);
      }
      const top = progressFrames.reduce((a, b) =>
        (a.progress!.percentDone ?? 0) >= (b.progress!.percentDone ?? 0) ? a : b,
      );
      expect(top.progress!.percentDone!).toBeCloseTo(2.5 / 3, 3);
      // files_restored (not backup's files_done) accumulated across completed paths: 78+78+11.
      expect(top.progress!.filesDone).toBe(167);
    });

    it('NEVER touches the schedule ledger, and listeners get no outcome (Task 4.3)', async () => {
      await makeRestoreReady();
      const restoreService = buildRestoreService();
      const listenerCalls: Array<{ status: string; outcome: unknown }> = [];
      restoreService.onRoundFinished((state, outcome) =>
        listenerCalls.push({ status: state.status, outcome }),
      );

      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      await settledOn(restoreService);

      expect(restoreService.getState().status).toBe('succeeded');
      // A restore consumes a restorable point; it does not create one. lastSuccessAt moving
      // here would push the next backup cycle out (SM Decision 7).
      expect(recordSpy).not.toHaveBeenCalled();
      expect(listenerCalls).toEqual([{ status: 'succeeded', outcome: undefined }]);
      const summary = await backupSettingsService.getSummary();
      expect(summary.schedule.lastSuccessAt).toBeUndefined();
    });

    it('notifies through the restore event, not the backup one', async () => {
      await makeRestoreReady();
      const restoreService = buildRestoreService();
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      await settledOn(restoreService);

      expect(notified).toHaveLength(0); // the backup notifier stays silent
      expect(restoreNotified).toHaveLength(1);
      expect(restoreNotified[0]).toMatchObject({ status: 'succeeded', snapshotId: 'aaaaaaaa' });
    });

    it('closes the turn gate ONLY while an in-place restore runs (AC6c)', async () => {
      await makeRestoreReady();
      restoreScript = { hold: true };
      const restoreService = buildRestoreService();

      // Folder mode never blocks turns — nothing on the live disk is being rewritten.
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'gate-out'),
      });
      expect(restoreService.isInPlaceRestoreActive()).toBe(false);
      restoreService.cancel();
      await settledOn(restoreService);

      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'in-place',
        confirmOverwrite: true,
      });
      expect(restoreService.isInPlaceRestoreActive()).toBe(true);
      restoreService.cancel();
      await settledOn(restoreService);
      expect(restoreService.isInPlaceRestoreActive()).toBe(false);
    });

    it('cancel reuses the existing path and reports cancelled without notifying', async () => {
      await makeRestoreReady();
      restoreScript = { hold: true };
      const restoreService = buildRestoreService();
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      restoreService.cancel();
      await settledOn(restoreService);

      expect(restoreService.getState().status).toBe('cancelled');
      expect(restoreNotified).toHaveLength(0);
      // The sequence stopped — remaining paths were never attempted.
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    });

    it('a non-zero exit WITH a summary is partial and the sequence continues (spike §0.3c)', async () => {
      await makeRestoreReady();
      restoreScript = { stdout: [R_SUMMARY], stderr: [R_ERROR], code: 1 };
      const restoreService = buildRestoreService();
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      await settledOn(restoreService);

      const state = restoreService.getState();
      expect(state.status).toBe('partial');
      expect(state.progress?.errorCount).toBe(3); // one stderr error line per path
      expect(restoreSpy).toHaveBeenCalledTimes(3); // partial does not stop the sequence
      expect(restoreNotified[0]).toMatchObject({ status: 'partial' });
    });

    it('a non-zero exit WITHOUT a summary is a hard failure: classified, sequence stops', async () => {
      await makeRestoreReady();
      restoreScript = { stdout: [], stderr: ['Fatal: wrong password or no key found'], code: 12 };
      const restoreService = buildRestoreService();
      await restoreService.startRestore({
        snapshotId: 'aaaaaaaa',
        mode: 'folder',
        targetPath: path.join(home, 'out'),
      });
      await settledOn(restoreService);

      const state = restoreService.getState();
      expect(state.status).toBe('failed');
      expect(state.failure).toMatchObject({ reason: 'credentials-rejected', retryable: false });
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    });

    describe('post-restore processing (Task 7)', () => {
      it('reinjects the LIVE token into the restored copy, moves it back, then empties staging', async () => {
        await makeRestoreReady();
        // Live file with a living credential…
        await write(
          path.join(home, '.hammoc', 'preferences.json'),
          JSON.stringify({ language: 'en', telegram: { botToken: 'LIVE-TOKEN', chatId: 'c1' } }),
        );
        // …and the snapshot's artifacts "restored" into staging (the restore spy writes
        // nothing, so the fixture stands in for what restic just put back).
        await write(
          path.join(staging, 'preferences.json'),
          JSON.stringify({ language: 'ko', telegram: { chatId: 'c1' } }),
        );
        await write(
          path.join(staging, PLAN_REPORT_FILENAME),
          JSON.stringify({
            unclassified: [{ scope: 'global', rootPath: 'x', name: 'account.json' }],
            ignored: [],
          }),
        );

        const restoreService = buildRestoreService();
        await restoreService.startRestore({
          snapshotId: 'aaaaaaaa',
          mode: 'in-place',
          confirmOverwrite: true,
        });
        await settledOn(restoreService);

        // The copy took the original's place WITH the live token preserved (SM Decision 6).
        const live = JSON.parse(
          await fs.readFile(path.join(home, '.hammoc', 'preferences.json'), 'utf-8'),
        );
        expect(live.language).toBe('ko'); // the snapshot's value came back
        expect(live.telegram.botToken).toBe('LIVE-TOKEN'); // the living credential survived
        // Staging was emptied AFTER the copy-back.
        await expect(fs.stat(path.join(staging, 'preferences.json'))).rejects.toThrow();
        await expect(fs.stat(path.join(staging, PLAN_REPORT_FILENAME))).rejects.toThrow();

        // Guidance rode the terminal frame, with the plan report's unclassified names.
        const state = restoreService.getState();
        expect(state.restoreGuidance).toBeDefined();
        const redacted = state.restoreGuidance!.items.find((i) => i.kind === 'redacted-field')!;
        expect(redacted.state).toBe('kept');
        const unclassified = state.restoreGuidance!.items.find((i) => i.kind === 'unclassified')!;
        expect(unclassified.detail).toEqual(['global:account.json']);
        expect(state.restoreGuidance!.planReportAvailable).toBe(true);
        const terminalFrame = states[states.length - 1];
        expect(terminalFrame.restoreGuidance).toBeDefined();
      });

      it('no live file → no reinjection, and the guidance says the field is empty', async () => {
        await makeRestoreReady();
        await write(
          path.join(staging, 'preferences.json'),
          JSON.stringify({ language: 'ko', telegram: { chatId: 'c1' } }),
        );

        const restoreService = buildRestoreService();
        await restoreService.startRestore({
          snapshotId: 'aaaaaaaa',
          mode: 'in-place',
          confirmOverwrite: true,
        });
        await settledOn(restoreService);

        const live = JSON.parse(
          await fs.readFile(path.join(home, '.hammoc', 'preferences.json'), 'utf-8'),
        );
        expect(live.telegram?.botToken).toBeUndefined();
        const state = restoreService.getState();
        const redacted = state.restoreGuidance!.items.find((i) => i.kind === 'redacted-field')!;
        expect(redacted.state).toBe('empty');
        // Pre-report snapshot: unclassified renders "no information", not "all clear".
        expect(state.restoreGuidance!.planReportAvailable).toBe(false);
      });

      it('guidance reflects existence over the nine exclusions (AC8 two-state)', async () => {
        await makeRestoreReady();
        await write(path.join(home, '.hammoc', 'key.pem'), 'k');
        await write(path.join(home, '.hammoc', 'cert.pem'), 'c');
        // accounts.json, vapid, config.json… left absent on purpose.

        const restoreService = buildRestoreService();
        await restoreService.startRestore({
          snapshotId: 'aaaaaaaa',
          mode: 'in-place',
          confirmOverwrite: true,
        });
        await settledOn(restoreService);

        const items = restoreService.getState().restoreGuidance!.items;
        expect(items.find((i) => i.kind === 'tls')!.state).toBe('kept');
        expect(items.find((i) => i.kind === 'claude-login')!.state).toBe('empty');
        expect(items.find((i) => i.kind === 'web-push')!.state).toBe('empty');
      });
    });

    describe('RU-13.4 v2 restore fixes', () => {
      const livePrefs = () => path.join(home, '.hammoc', 'preferences.json');

      it('#5: a staging copy this round did not restore is never applied', async () => {
        await makeRestoreReady();
        await write(livePrefs(), JSON.stringify({ language: 'en', telegram: { botToken: 'LIVE', chatId: 'c1' } }));
        // Left behind by an earlier cancelled restore / crashed backup.
        await write(path.join(staging, 'preferences.json'), JSON.stringify({ language: 'ko', telegram: {} }));

        const restoreService = buildRestoreService();
        // The owner picks the transcripts only — staging is not part of this round.
        await restoreService.startRestore({
          snapshotId: 'aaaaaaaa',
          mode: 'in-place',
          confirmOverwrite: true,
          includePaths: [path.join(home, '.claude', 'projects')],
        });
        await settledOn(restoreService);

        expect(applyPrefsSpy).not.toHaveBeenCalled();
        expect(JSON.parse(await fs.readFile(livePrefs(), 'utf-8')).language).toBe('en');
        expect(restoreService.getState().status).toBe('succeeded');
      });

      it('#5: a cancelled in-place restore removes the staging copies it restored', async () => {
        await makeRestoreReady();
        await write(path.join(staging, 'preferences.json'), JSON.stringify({ language: 'ko' }));
        restoreScript = { hold: true };

        const restoreService = buildRestoreService();
        await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
        restoreService.cancel();
        await settledOn(restoreService);

        expect(restoreService.getState().status).toBe('cancelled');
        await expect(fs.stat(path.join(staging, 'preferences.json'))).rejects.toThrow();
        expect(applyPrefsSpy).not.toHaveBeenCalled();
      });

      it('#7: the restored preferences go through the save path as an exact replacement', async () => {
        await makeRestoreReady();
        await write(
          livePrefs(),
          JSON.stringify({ language: 'en', addedLater: true, telegram: { botToken: 'LIVE', chatId: 'c2' } }),
        );
        await write(path.join(staging, 'preferences.json'), JSON.stringify({ language: 'ko', telegram: { chatId: 'c1' } }));

        const restoreService = buildRestoreService();
        await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
        await settledOn(restoreService);

        expect(applyPrefsSpy).toHaveBeenCalledTimes(1);
        expect(applyPrefsSpy.mock.calls[0][0]).toEqual({
          language: 'ko',
          // The notification channel is this machine's state — the live object stays (#24).
          telegram: { botToken: 'LIVE', chatId: 'c2' },
          addedLater: null, // a key the snapshot never had is cleared, not kept
        });
      });

      describe('#24: an in-place restore keeps the live notification channels', () => {
        const LIVE_TELEGRAM = {
          enabled: true,
          botToken: 'LIVE',
          chatId: 'c2',
          baseUrl: 'https://now.example',
          notifyBackup: true,
        };

        it('a snapshot taken before the channels were set up does not switch them off', async () => {
          await makeRestoreReady();
          await write(
            livePrefs(),
            JSON.stringify({ language: 'en', telegram: LIVE_TELEGRAM, webPush: { enabled: true } }),
          );
          // Telegram / web push were configured after this snapshot.
          await write(path.join(staging, 'preferences.json'), JSON.stringify({ language: 'ko' }));

          const restoreService = buildRestoreService();
          await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
          await settledOn(restoreService);

          const live = JSON.parse(await fs.readFile(livePrefs(), 'utf-8'));
          expect(live.telegram).toEqual(LIVE_TELEGRAM);
          expect(live.webPush).toEqual({ enabled: true });
          expect(live.language).toBe('ko'); // owner tastes still come back from the snapshot
          expect(restoreNotified).toHaveLength(1);
          const redacted = restoreService.getState().restoreGuidance!.items.find((i) => i.kind === 'redacted-field')!;
          expect(redacted.state).toBe('kept'); // the token verdict is unchanged
        });

        it("the snapshot's alert switches and old address do not come back", async () => {
          await makeRestoreReady();
          await write(livePrefs(), JSON.stringify({ language: 'en', telegram: LIVE_TELEGRAM }));
          await write(
            path.join(staging, 'preferences.json'),
            JSON.stringify({
              language: 'ko',
              telegram: { enabled: true, chatId: 'c1', baseUrl: 'https://old.example', notifyBackup: false },
              webPush: { enabled: false },
            }),
          );

          const restoreService = buildRestoreService();
          await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
          await settledOn(restoreService);

          const live = JSON.parse(await fs.readFile(livePrefs(), 'utf-8'));
          expect(live.telegram).toEqual(LIVE_TELEGRAM);
          // No live webPush → the snapshot's is not created either.
          expect(live).not.toHaveProperty('webPush');
          expect(live.language).toBe('ko');
        });

        it('no live telegram → the restore does not create one from the snapshot', async () => {
          await makeRestoreReady();
          await write(livePrefs(), JSON.stringify({ language: 'en' }));
          await write(
            path.join(staging, 'preferences.json'),
            JSON.stringify({ language: 'ko', telegram: { enabled: true, chatId: 'c1' } }),
          );

          const restoreService = buildRestoreService();
          await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
          await settledOn(restoreService);

          expect(applyPrefsSpy.mock.calls[0][0]).toEqual({ language: 'ko' });
          const live = JSON.parse(await fs.readFile(livePrefs(), 'utf-8'));
          expect(live).not.toHaveProperty('telegram');
          const redacted = restoreService.getState().restoreGuidance!.items.find((i) => i.kind === 'redacted-field')!;
          expect(redacted.state).toBe('empty'); // there is no living token — same as before
        });
      });

      it('#8: a failed write-back makes the round partial, not succeeded', async () => {
        await makeRestoreReady();
        await write(path.join(staging, 'preferences.json'), JSON.stringify({ language: 'ko' }));
        applyPrefsSpy.mockRejectedValueOnce(new Error('EACCES: preferences.json'));

        const restoreService = buildRestoreService();
        await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
        await settledOn(restoreService);

        const state = restoreService.getState();
        expect(state.status).toBe('partial');
        expect(state.progress?.errorCount).toBeGreaterThanOrEqual(1);
        expect(restoreNotified.at(-1)).toMatchObject({ status: 'partial' });
      });

      describe('#1: the snapshot backup.json brings back only the owner choices', () => {
        const liveSettings = () => path.join(home, '.hammoc', 'backup.json');
        const readLive = async () => JSON.parse(await fs.readFile(liveSettings(), 'utf-8'));

        /** The snapshot's backup.json, as of before the repository moved from E: to the live one. */
        const SNAPSHOT_SETTINGS = {
          destination: { kind: 'local', path: 'E:\\old-drive' },
          machineId: 'snapshot-era-id',
          passwordAcknowledged: false,
          enabled: false,
          manualResticPath: 'C:\\gone\\restic.exe',
          includeFileHistory: true,
          classificationDecisions: { global: { 'notes.md': 'include' }, project: {} },
          schedule: { interval: 'weekly', lastSuccessAt: 1, consecutiveFailures: 0, failureStreakNotified: false },
          lossAlert: { fromId: 'old1', toId: 'old2', removed: 900, detectedAt: 1, acknowledged: false },
          lossThresholds: { removedMin: 50 },
        };

        /** restic writing the snapshot's copy wherever the runner points it. */
        const restoreWritesSettings = () => {
          const base = restoreSpy.getMockImplementation()!;
          restoreSpy.mockImplementation(async (input: { targetDir: string; includePaths: string[] }, options: unknown) => {
            if (input.includePaths[0] === '/backup.json') {
              await write(path.join(input.targetDir, 'backup.json'), JSON.stringify(SNAPSHOT_SETTINGS));
            }
            return base(input, options);
          });
        };

        it('keeps this machine connection, ledger and alert state; restores what to back up and how it is judged', async () => {
          await makeRestoreReady();
          await backupSettingsService.markVerified(5_000);
          await backupSettingsService.acknowledgePassword();
          await backupSettingsService.setScheduleInterval('6h');
          await backupSettingsService.recordRunOutcome('failure');
          await backupSettingsService.recordLossAlert({ fromId: 'n1', toId: 'n2', removed: 700, detectedAt: 9, acknowledged: true });
          const before = await readLive();
          restoreWritesSettings();

          const restoreService = buildRestoreService();
          await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
          await settledOn(restoreService);

          expect(restoreService.getState().status).toBe('succeeded');
          const live = await readLive();
          // This machine's state — live values.
          expect(live.destination).toEqual(before.destination);
          expect(live.machineId).toBe(before.machineId);
          expect(live.lastVerifiedAt).toBe(5_000);
          expect(live.passwordAcknowledged).toBe(true);
          expect(live.manualResticPath).toBe(before.manualResticPath);
          expect(live.enabled).toBe(before.enabled);
          expect(live.lossAlert).toEqual(before.lossAlert);
          expect(live.schedule).toMatchObject({ consecutiveFailures: 1 });
          expect(live.schedule.lastSuccessAt).toBe(before.schedule.lastSuccessAt);
          // The owner's choices — the snapshot's values.
          expect(live.schedule.interval).toBe('weekly');
          expect(live.includeFileHistory).toBe(true);
          expect(live.classificationDecisions).toEqual(SNAPSHOT_SETTINGS.classificationDecisions);
          expect(live.lossThresholds).toEqual({ removedMin: 50 });
          // And the staged copy is gone.
          await expect(fs.stat(path.join(staging, 'backup.json'))).rejects.toThrow();
        });

        it('a choice the snapshot never had returns to its default', async () => {
          await makeRestoreReady();
          await backupSettingsService.setScheduleInterval('daily');
          await backupSettingsService.setIncludeFileHistory(true);
          const { schedule: _schedule, includeFileHistory: _history, ...older } = SNAPSHOT_SETTINGS;
          const base = restoreSpy.getMockImplementation()!;
          restoreSpy.mockImplementation(async (input: { targetDir: string; includePaths: string[] }, options: unknown) => {
            if (input.includePaths[0] === '/backup.json') {
              await write(path.join(input.targetDir, 'backup.json'), JSON.stringify(older));
            }
            return base(input, options);
          });

          const restoreService = buildRestoreService();
          await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
          await settledOn(restoreService);

          const summary = await backupSettingsService.getSummary();
          expect(summary.schedule.interval).toBe('manual');
          expect(summary.includeFileHistory).toBe(false);
        });

        it('an unreadable restored copy leaves the live settings alone and makes the round partial', async () => {
          await makeRestoreReady();
          const before = await readLive();
          const base = restoreSpy.getMockImplementation()!;
          restoreSpy.mockImplementation(async (input: { targetDir: string; includePaths: string[] }, options: unknown) => {
            if (input.includePaths[0] === '/backup.json') await write(path.join(input.targetDir, 'backup.json'), '{trunc');
            return base(input, options);
          });

          const restoreService = buildRestoreService();
          await restoreService.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
          await settledOn(restoreService);

          expect(restoreService.getState().status).toBe('partial');
          expect(await readLive()).toEqual(before);
        });
      });

      it('#9: an in-place restore drops the transcript caches — on success and on cancel; a folder restore does not', async () => {
        await makeRestoreReady();
        const inPlace = buildRestoreService();
        await inPlace.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
        await settledOn(inPlace);
        expect(invalidateSpy).toHaveBeenCalledTimes(1);

        restoreScript = { hold: true };
        const cancelled = buildRestoreService();
        await cancelled.startRestore({ snapshotId: 'aaaaaaaa', mode: 'in-place', confirmOverwrite: true });
        cancelled.cancel();
        await settledOn(cancelled);
        expect(invalidateSpy).toHaveBeenCalledTimes(2);

        restoreScript = { stdout: [R_STATUS, R_SUMMARY], code: 0 };
        const folder = buildRestoreService();
        await folder.startRestore({ snapshotId: 'aaaaaaaa', mode: 'folder', targetPath: path.join(home, 'out') });
        await settledOn(folder);
        expect(invalidateSpy).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('RU-13.4 v2 backup fixes', () => {
    const buildService = (overrides: ConstructorParameters<typeof BackupRunService>[0] = {}) =>
      new BackupRunService({
        restic: {
          backup: backupSpy as never,
          listSnapshots: listSpy as never,
          getBinaryStatus: (async () => READY_BINARY) as never,
        },
        broadcast: (state) => states.push(state),
        notify: (async (input: Record<string, unknown>) => {
          notified.push(input);
        }) as never,
        homeDir: () => home,
        listProjectRoots: async () => [],
        ...overrides,
      });

    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 400 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(predicate()).toBe(true);
    };

    it('#2: the round holds the lock until its teardown is done — a start during the notification is refused', async () => {
      await makeReady();
      let releaseNotify!: () => void;
      const notifyGate = new Promise<void>((resolve) => {
        releaseNotify = resolve;
      });
      const svc = buildService({
        notify: (async (input: Record<string, unknown>) => {
          notified.push(input);
          await notifyGate;
        }) as never,
      });

      expect((await svc.start()).started).toBe(true);
      // The terminal frame is out and the notification is in flight.
      await waitFor(() => notified.length === 1);
      expect(svc.getState().status).toBe('succeeded');

      // A new round now would share the fixed staging names with the old one's cleanup.
      const overlapping = await svc.start();
      expect(overlapping.started).toBe(false);
      expect(backupSpy).toHaveBeenCalledTimes(1);

      releaseNotify();
      await waitFor(() => svc.isRunningOrPreparing() === false);
      // Teardown done: its artifacts are gone and the next round starts normally.
      await expect(fs.stat(path.join(staging, FILE_LIST_FILENAME))).rejects.toThrow();
      expect((await svc.start()).started).toBe(true);
      await waitFor(() => svc.isRunningOrPreparing() === false);
    });

    // SR-D v2 #9: every tab re-reads the status when the terminal frame lands, so the frame
    // must not go out before the schedule ledger has the round — or the re-read shows the
    // previous round's lastSuccessAt / failure streak until the next refresh.
    it('SR-D v2 #9: the terminal frame goes out only after the schedule ledger recorded the round', async () => {
      await makeReady();
      let releaseLedger!: () => void;
      const ledgerGate = new Promise<void>((resolve) => {
        releaseLedger = resolve;
      });
      const recordSpy = vi.fn(async () => {
        await ledgerGate;
        return { consecutiveFailures: 0, crossedThreshold: false, recovered: false };
      });
      const svc = buildService({ recordOutcome: recordSpy as never });

      expect((await svc.start()).started).toBe(true);
      await waitFor(() => recordSpy.mock.calls.length === 1);
      expect(states.some((s) => s.status === 'succeeded')).toBe(false);

      releaseLedger();
      await waitFor(() => states.some((s) => s.status === 'succeeded'));
      await waitFor(() => svc.isRunningOrPreparing() === false);
    });

    // RU-13.4 v2 #25 (verify14): the last success vouches for the repository the round wrote
    // to. A round still running on A when the owner saves B must not credit B with it.
    describe('#25: a round credits its success to the repository it ran on', () => {
      const runGated = async (whileRunning: () => Promise<void>) => {
        let releaseBackup!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseBackup = resolve;
        });
        const gatedBackup = vi.fn(async () => {
          await gate;
          return { code: 0, stdout: '', stderr: '' };
        });
        const svc = buildService({
          restic: {
            backup: gatedBackup as never,
            listSnapshots: listSpy as never,
            getBinaryStatus: (async () => READY_BINARY) as never,
          },
        });
        expect((await svc.start()).started).toBe(true);
        await waitFor(() => gatedBackup.mock.calls.length === 1);
        await whileRunning();
        releaseBackup();
        await waitFor(() => svc.isRunningOrPreparing() === false);
        expect(svc.getState().status).toBe('succeeded');
        return (await backupSettingsService.getSummary()).schedule;
      };

      it('leaves the new destination without a last success, still clearing the streak', async () => {
        await makeReady();
        await backupSettingsService.recordRunOutcome('failure');

        const schedule = await runGated(async () => {
          await backupSettingsService.setDestination({ kind: 'local', path: path.join(home, 'dest-b') });
        });

        expect(schedule.lastSuccessAt).toBeUndefined();
        expect(schedule.consecutiveFailures).toBe(0);
      });

      it('records it when the destination did not change', async () => {
        await makeReady();

        const schedule = await runGated(async () => {});

        expect(typeof schedule.lastSuccessAt).toBe('number');
      });

      // verify15: the round's repository is fixed once at its start. A destination saved during
      // preparation (here: while the first-backup listing is in flight) must not redirect the
      // restic write, or the ledger and restic name different repositories.
      const runWithListingGate = async (whileListing: () => Promise<void>, whileRunning: () => Promise<void>) => {
        let releaseListing!: () => void;
        const listingGate = new Promise<void>((resolve) => {
          releaseListing = resolve;
        });
        const gatedList = vi.fn(async (_target?: unknown) => {
          await listingGate;
          return { ok: true as const, raw: { code: 0, stdout: '[]', stderr: '' }, snapshots: [{ id: 'prev' }] };
        });
        let releaseBackup!: () => void;
        const backupGate = new Promise<void>((resolve) => {
          releaseBackup = resolve;
        });
        const gatedBackup = vi.fn(async (_input: { repository?: { destination: unknown; credentials?: unknown } }) => {
          await backupGate;
          return { code: 0, stdout: '', stderr: '' };
        });
        const svc = buildService({
          restic: {
            backup: gatedBackup as never,
            listSnapshots: gatedList as never,
            getBinaryStatus: (async () => READY_BINARY) as never,
          },
        });
        const finishedWith: unknown[] = [];
        svc.onRoundFinished((_state, _outcome, roundKey) => finishedWith.push(roundKey));
        const starting = svc.start();
        await waitFor(() => gatedList.mock.calls.length === 1);
        await whileListing();
        releaseListing();
        expect((await starting).started).toBe(true);
        await waitFor(() => gatedBackup.mock.calls.length === 1);
        await whileRunning();
        releaseBackup();
        await waitFor(() => svc.isRunningOrPreparing() === false);
        expect(svc.getState().status).toBe('succeeded');
        return {
          wroteTo: gatedBackup.mock.calls[0]![0].repository?.destination,
          schedule: (await backupSettingsService.getSummary()).schedule,
          // verify16: the whole key each consumer of the round received.
          listedWith: gatedList.mock.calls[0]![0],
          backedUpWith: gatedBackup.mock.calls[0]![0].repository,
          finishedWith,
        };
      };
      const saveB = () => backupSettingsService.setDestination({ kind: 'local', path: path.join(home, 'dest-b') });

      // verify16 (신규-A · 신규-B): not just the repository string — the keys that open it, and
      // the consumer that reads the snapshot back, take the one key read at the round's start.
      it('runs the whole round on the key read at its start when another destination and keys are saved during preparation', async () => {
        await makeReady();
        const planned = {
          destination: { kind: 'local', path: home },
          machineId: await backupSettingsService.getMachineId(),
          credentials: await backupSettingsService.readCredentials(),
        };
        const saveS3B = () =>
          backupSettingsService.setDestination(
            { kind: 's3', endpoint: 'https://s3.b.example', bucket: 'bucket-b' },
            { s3AccessKeyId: 'KEY-B', s3SecretAccessKey: 'SECRET-B' },
          );

        const { listedWith, backedUpWith, finishedWith } = await runWithListingGate(saveS3B, async () => {});

        expect(listedWith).toEqual(planned);
        expect(backedUpWith).toEqual(planned); // A's credentials — B's keys never reach A
        expect(finishedWith).toEqual([planned]); // the mass-loss pass reads A back, not B
      });

      it('writes a round to the repository it planned when the destination changes during preparation', async () => {
        await makeReady();
        await backupSettingsService.recordRunOutcome('failure');

        const { wroteTo, schedule } = await runWithListingGate(saveB, async () => {});

        expect(wroteTo).toEqual({ kind: 'local', path: home });
        expect(schedule.lastSuccessAt).toBeUndefined(); // B never received this round
        expect(schedule.consecutiveFailures).toBe(0);
      });

      it('credits the planned repository only because restic wrote there (B saved, then A again)', async () => {
        await makeReady();

        const { wroteTo, schedule } = await runWithListingGate(saveB, () =>
          backupSettingsService.setDestination({ kind: 'local', path: home }),
        );

        expect(wroteTo).toEqual({ kind: 'local', path: home });
        expect(typeof schedule.lastSuccessAt).toBe('number');
      });
    });

    it('#6: a preparation throw is a failed attempt — visible, counted, notified, cleaned up', async () => {
      await makeReady();
      const recordSpy = vi.fn(async () => ({ consecutiveFailures: 1, crossedThreshold: false, recovered: false }));
      let scans = 0;
      const svc = buildService({
        recordOutcome: recordSpy as never,
        listProjectRoots: async () => {
          scans += 1;
          if (scans === 1) throw new Error('EACCES: project scan');
          return [];
        },
      });

      const response = await svc.start();

      expect(response.started).toBe(false);
      const state = svc.getState();
      expect(state.status).toBe('failed');
      expect(state.failure).toMatchObject({ reason: 'unknown', retryable: true });
      expect(recordSpy).toHaveBeenCalledWith('failure');
      expect(notified).toHaveLength(1);
      expect(backupSpy).not.toHaveBeenCalled();
      // The lock is free again — the next attempt runs.
      expect((await svc.start()).started).toBe(true);
      await waitFor(() => svc.isRunningOrPreparing() === false);
    });
  });

  describe('no secrets on any outbound axis (Task 10.4)', () => {
    it('keeps the repository password out of logs, socket payloads and notifications', async () => {
      await makeReady();
      const password = (await backupSettingsService.revealPassword())!;
      logLines.length = 0;

      await service.start();
      await settled();

      // Lower bounds first — an empty capture satisfies every loop below trivially, which is
      // how this exact test passed vacuously in 49.1 before the hoisted mock was added.
      expect(logLines.length + states.length).toBeGreaterThan(0);
      expect(states.length).toBeGreaterThan(0);
      expect(notified.length).toBeGreaterThan(0);

      const everything = [
        ...logLines,
        JSON.stringify(states),
        JSON.stringify(notified),
      ].join('\n');
      expect(everything).not.toContain(password);
    });
  });
});

// RU-09.1.2 v2 #54: Codex writes its rollouts and `auth.json` under its own home — CODEX_HOME
// when set — so the plan root and the restore guidance's credential check follow that home
// instead of a fixed `<home>/.codex`.
describe('the Codex home (RU-09.1.2 v2 #54)', () => {
  let root: string;
  let home: string;
  let codexHome: string;
  const savedCodexHome = process.env.CODEX_HOME;
  type Internals = {
    buildPlan(summary: unknown): Promise<{ targetPaths: string[] }>;
    checkCredentialFiles(home: string): Promise<Record<string, boolean>>;
  };
  const summary = { classificationDecisions: { global: {}, project: {} }, includeFileHistory: false };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-backup-codex-home-'));
    home = path.join(root, 'home');
    codexHome = path.join(root, 'codex-alt');
    await fs.mkdir(path.join(home, '.codex', 'sessions'), { recursive: true });
    await fs.mkdir(path.join(codexHome, 'sessions'), { recursive: true });
  });

  afterEach(async () => {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('backs up the injected Codex home’s sessions, not <home>/.codex/sessions', async () => {
    const svc = new BackupRunService({
      homeDir: () => home,
      codexHomeDir: () => codexHome,
      listProjectRoots: async () => [],
    }) as unknown as Internals;

    const plan = await svc.buildPlan(summary);
    expect(plan.targetPaths).toContain(path.join(codexHome, 'sessions'));
    expect(plan.targetPaths).not.toContain(path.join(home, '.codex', 'sessions'));
  });

  it('a test that injects only the home keeps the Codex root inside that fixture', async () => {
    process.env.CODEX_HOME = codexHome;
    const svc = new BackupRunService({ homeDir: () => home, listProjectRoots: async () => [] }) as unknown as Internals;

    const plan = await svc.buildPlan(summary);
    expect(plan.targetPaths).toContain(path.join(home, '.codex', 'sessions'));
    expect(plan.targetPaths).not.toContain(path.join(codexHome, 'sessions'));
  });

  it('the real server follows CODEX_HOME — HAMMOC_HOME_OVERRIDE does not move the Codex home', async () => {
    process.env.HAMMOC_HOME_OVERRIDE = home;
    process.env.CODEX_HOME = codexHome;
    const svc = new BackupRunService({ listProjectRoots: async () => [] }) as unknown as Internals;

    const plan = await svc.buildPlan(summary);
    expect(plan.targetPaths).toContain(path.join(codexHome, 'sessions'));
    expect(plan.targetPaths).not.toContain(path.join(home, '.codex', 'sessions'));
  });

  it('the restore guidance finds the Codex login in the Codex home, under its usual key', async () => {
    await fs.writeFile(path.join(codexHome, 'auth.json'), '{}');
    const svc = new BackupRunService({ homeDir: () => home, codexHomeDir: () => codexHome }) as unknown as Internals;

    const exists = await svc.checkCredentialFiles(home);
    expect(exists['.codex/auth.json']).toBe(true);
    expect(exists['.claude/.credentials.json']).toBe(false);
  });
});

describe('Claude’s config folder (RU-09.1.2 v2 #55)', () => {
  let root: string;
  let home: string;
  let configDir: string;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  type Internals = {
    buildPlan(summary: unknown): Promise<{ targetPaths: string[] }>;
    checkCredentialFiles(home: string): Promise<Record<string, boolean>>;
  };
  const summary = { classificationDecisions: { global: {}, project: {} }, includeFileHistory: true };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-backup-claude-config-'));
    home = path.join(root, 'home');
    configDir = path.join(root, 'claude-alt');
    for (const dir of [path.join(home, '.claude'), configDir]) {
      await fs.mkdir(path.join(dir, 'projects'), { recursive: true });
      await fs.mkdir(path.join(dir, 'file-history'), { recursive: true });
    }
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('the real server backs up the records and file history under CLAUDE_CONFIG_DIR', async () => {
    process.env.HAMMOC_HOME_OVERRIDE = home;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const svc = new BackupRunService({ listProjectRoots: async () => [] }) as unknown as Internals;

    const plan = await svc.buildPlan(summary);
    expect(plan.targetPaths).toContain(path.join(configDir, 'projects'));
    expect(plan.targetPaths).toContain(path.join(configDir, 'file-history'));
    expect(plan.targetPaths).not.toContain(path.join(home, '.claude', 'projects'));
  });

  it('a test that injects only the home keeps the Claude root inside that fixture', async () => {
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const svc = new BackupRunService({ homeDir: () => home, listProjectRoots: async () => [] }) as unknown as Internals;

    const plan = await svc.buildPlan(summary);
    expect(plan.targetPaths).toContain(path.join(home, '.claude', 'projects'));
    expect(plan.targetPaths).not.toContain(path.join(configDir, 'projects'));
  });

  it('the restore guidance finds the Claude login in the config folder, under its usual key', async () => {
    await fs.writeFile(path.join(configDir, '.credentials.json'), '{}');
    const svc = new BackupRunService({ homeDir: () => home, claudeConfigDir: () => configDir }) as unknown as Internals;

    const exists = await svc.checkCredentialFiles(home);
    expect(exists['.claude/.credentials.json']).toBe(true);
  });
});
