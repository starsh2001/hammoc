/**
 * RU-13.3 v2 verdict findings (Story 65.4) in the prompt-schedule service — numbered as in
 * docs/code-review/RU-13.3.verdict.v2.md:
 *  #1  a person's asked-for mode bounds a firing that runs on Codex;
 *  #2  a firing the ledger cannot record is not made (no re-firing every tick);
 *  #7  a booked prompt that did not run is told;
 *  #14 the ledger file is owner-only from creation;
 *  #16 a Codex start still waiting for its thread id is not a failed firing, and the
 *      firing holds no ledger lock while it waits.
 * Same isolation as promptScheduleService.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EngineProvider, PromptScheduleEntry } from '@hammoc/shared';
import type { SpawnSessionTurnResult } from '../../handlers/websocket.js';
import type { ScheduleFailureNotificationInput } from '../notificationService.js';
import { PromptScheduleService, MISSED_GRACE_MS, type PromptScheduleCreateInput } from '../promptScheduleService.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));
vi.mock('../../handlers/websocket.js', () => ({
  pushChainItems: vi.fn(),
  spawnSessionTurn: vi.fn(),
  isSessionStreaming: vi.fn(),
  getSessionPermissionMode: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({ sessionService: {} }));
vi.mock('../projectService.js', () => ({ projectService: {} }));
vi.mock('../scriptRunnerHubService.js', () => ({ scriptRunnerHub: {} }));
vi.mock('../scriptRunner/scriptRunnerRegistry.js', () => ({ sharedScriptRunnerRegistry: {} }));

const BASE = 1_800_000_000_000;

describe('RU-13.3 v2 — prompt schedule', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushCalls: Array<Record<string, unknown>>;
  let spawnCalls: Array<Record<string, unknown>>;
  let spawnImpl: () => Promise<SpawnSessionTurnResult>;
  let failures: ScheduleFailureNotificationInput[];
  let sessionExists: boolean;
  let provider: EngineProvider;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const tmpPath = () => `${ledgerPath()}.tmp-${process.pid}`;
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-ru133-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushCalls = [];
    spawnCalls = [];
    spawnImpl = async () => ({ ok: true, sessionId: 'spawned-1' }) as SpawnSessionTurnResult;
    failures = [];
    sessionExists = true;
    provider = 'claude';
    service = new PromptScheduleService({
      chain: {
        push: (_sessionId, _prompts, opts) => {
          pushCalls.push({ ...opts });
          return { ok: true, chainLength: 1 };
        },
      },
      spawn: {
        run: async (opts) => {
          spawnCalls.push({ ...opts });
          return spawnImpl();
        },
      },
      runner: { instanceState: () => undefined, resume: async () => undefined },
      notify: {
        limitAutoResume: async () => {},
        scheduleFailed: async (input) => {
          failures.push(input);
        },
      },
      session: { isStreaming: () => false, exists: async () => sessionExists, getLiveMode: () => undefined },
      project: {
        resolve: async () => ({ originalPath: 'D:/work' }),
        getEffectivePermissionMode: async () => 'bypassPermissions',
        getEffectiveProvider: async () => provider,
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
      },
      now: () => now,
    });
  });

  afterEach(async () => {
    service.resetForTests();
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(home, { recursive: true, force: true });
  });

  const input = (over: Partial<PromptScheduleCreateInput> = {}): PromptScheduleCreateInput => ({
    prompt: 'nightly report',
    target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: 'D:/work' },
    recurrence: { kind: 'once', at: now + 60_000 },
    authorityMode: 'bypassPermissions',
    origin: 'user',
    ...over,
  });

  it('#1 a person\'s "Plan" booking bounds a Codex firing to read-only', async () => {
    provider = 'codex';
    const created = await service.create(input({ requestedMode: 'plan' }));
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.entry.codexPolicyCap).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' });
    now += 60_000;
    await service.checkOnce();
    expect(spawnCalls[0].codexPolicyCap).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' });
  });

  it('#1 a booking that asks for no mode keeps the project\'s Codex defaults (unchanged)', async () => {
    const created = await service.create(input());
    if (created.ok) expect(created.entry.codexPolicyCap).toBeUndefined();
  });

  it('#2 while the ledger cannot be written, a due reservation is not fired at all — let alone every tick', async () => {
    await service.create(input());
    // The temp file's path taken by a directory: every ledger write fails (as on a full disk).
    await fs.mkdir(tmpPath(), { recursive: true });
    for (let tick = 0; tick < 3; tick++) {
      now += 60_000;
      await service.checkOnce();
    }
    expect(spawnCalls).toHaveLength(0);
    // The write works again: the reservation fires once, and is recorded.
    await fs.rm(tmpPath(), { recursive: true, force: true });
    now += 60_000;
    await service.checkOnce();
    await service.checkOnce();
    expect(spawnCalls).toHaveLength(1);
    expect((await readEntries())[0].status).toBe('completed');
  });

  it('#2 the firing is recorded before it is made — a crash after the firing does not fire it again', async () => {
    await service.create(input());
    let statusAtFiring: string | undefined;
    spawnImpl = async () => {
      statusAtFiring = (await readEntries())[0].status;
      return { ok: true, sessionId: 'spawned-1' } as SpawnSessionTurnResult;
    };
    now += 60_000;
    await service.checkOnce();
    expect(statusAtFiring).toBe('completed');
  });

  it('#7 a firing that fails is told, with where it was meant to run', async () => {
    await service.create(input({ target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: 'D:/work' } }));
    sessionExists = false;
    now += 60_000;
    await service.checkOnce();
    expect((await readEntries())[0].status).toBe('failed');
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    expect(failures[0]).toMatchObject({ promptHead: 'nightly report', target: { kind: 'session', sessionId: 'sess-1' } });
    expect(failures[0].cause).toEqual({ code: 'session-gone' });
  });

  it('#7 a reservation that missed its time is told too', async () => {
    await service.create(input());
    now += 60_000 + MISSED_GRACE_MS + 1;
    await service.checkOnce();
    expect((await readEntries())[0].status).toBe('expired');
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    expect(failures[0].cause).toEqual({ code: 'missed-grace', hours: 2 });
  });

  it('#14 the ledger is created owner-only (POSIX permission bits; Windows ignores the mode)', async () => {
    const writeSpy = vi.spyOn(fs, 'writeFile');
    await service.create(input());
    const ledgerWrite = writeSpy.mock.calls.find((c) => String(c[0]).startsWith(ledgerPath()));
    expect(ledgerWrite?.[2]).toMatchObject({ mode: 0o600 });
    writeSpy.mockRestore();
    if (process.platform !== 'win32') {
      expect((await fs.stat(ledgerPath())).mode & 0o777).toBe(0o600);
    }
  });

  describe('#16 a Codex start still waiting for its thread id', () => {
    it('is a fired reservation, not a failed one', async () => {
      provider = 'codex';
      spawnImpl = async () => ({ ok: false, kind: 'id-timeout' }) as SpawnSessionTurnResult;
      await service.create(input());
      now += 60_000;
      await service.checkOnce();
      const [stored] = await readEntries();
      expect(stored.status).toBe('completed');
      expect(stored.lastError).toBeUndefined();
      expect(failures).toHaveLength(0);
    });

    it('holds no ledger lock while it waits — a cancel goes through', async () => {
      provider = 'codex';
      let release!: () => void;
      spawnImpl = () => new Promise((resolve) => { release = () => resolve({ ok: true, sessionId: 't-1' } as SpawnSessionTurnResult); });
      await service.create(input());
      const other = await service.create(input({ recurrence: { kind: 'once', at: now + 3_600_000 } }));
      now += 60_000;
      const tick = service.checkOnce();
      await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
      // The firing waits on the engine; a person's cancel of another reservation still lands.
      const cancelled = await Promise.race([
        service.cancel(other.ok ? other.entry.id : ''),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 1_000)),
      ]);
      expect(cancelled).toEqual({ ok: true });
      release();
      await tick;
    });
  });
});
