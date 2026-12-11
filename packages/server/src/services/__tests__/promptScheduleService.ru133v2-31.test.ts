/**
 * RU-13.3 v2 #31 (docs/code-review/RU-13.3.verdict.v2.md): a reservation whose target was
 * deleted — its project or its conversation — ends instead of failing (and being told) every
 * cycle, and a firing runs only in the project it was booked for, never in its old folder
 * under another project that now holds the same slug.
 * Same isolation as promptScheduleService.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptScheduleEntry } from '@hammoc/shared';
import type { ScheduleFailureNotificationInput } from '../notificationService.js';
import { PromptScheduleService, type PromptScheduleCreateInput } from '../promptScheduleService.js';
import { relocationGate } from '../projectRelocationGate.js';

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
const HOUR = 3_600_000;
const X = path.resolve('/work/my_app');
const Y = path.resolve('/work/my-app');

describe('RU-13.3 v2 #31 — reservations of a deleted target', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushes: string[];
  let spawns: Array<Record<string, unknown>>;
  let failures: ScheduleFailureNotificationInput[];
  let registered: { originalPath: string } | null;
  let sessionExists: boolean;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;
  const byId = async (id: string) => (await readEntries()).find((e) => e.id === id)!;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-ru133-31-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushes = [];
    spawns = [];
    failures = [];
    registered = { originalPath: X };
    sessionExists = true;
    service = new PromptScheduleService({
      chain: {
        push: (sessionId) => {
          pushes.push(sessionId);
          return { ok: true, chainLength: 1 };
        },
      },
      spawn: {
        run: async (opts) => {
          spawns.push({ ...opts });
          return { ok: true, sessionId: 'spawned-1' };
        },
      },
      runner: { instanceState: () => 'error-paused', resume: async () => undefined },
      notify: {
        limitAutoResume: async () => {},
        scheduleFailed: async (input) => {
          failures.push(input);
        },
      },
      session: { isStreaming: () => false, exists: async () => sessionExists, getLiveMode: () => undefined },
      project: {
        resolve: async () => registered,
        getEffectivePermissionMode: async () => 'bypassPermissions',
        getEffectiveProvider: async () => 'claude',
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

  const book = async (over: Partial<PromptScheduleCreateInput> = {}): Promise<PromptScheduleEntry> => {
    const created = await service.create({
      prompt: 'nightly report',
      target: { kind: 'new-session', projectSlug: 'C--work-my-app', workingDirectory: X },
      recurrence: { kind: 'interval', hours: 1 },
      authorityMode: 'bypassPermissions',
      origin: 'user',
      ...over,
    });
    if (!created.ok) throw new Error(`create refused: ${created.kind}`);
    return created.entry;
  };

  it('a deleted project ends every reservation under its slug, silently — and they never fire', async () => {
    const fresh = await book();
    const intoSession = await book({
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'C--work-my-app', workingDirectory: X },
    });
    const resume = await book({
      target: { kind: 'runner-resume', projectSlug: 'C--work-my-app', instanceId: 'run-1' },
      recurrence: { kind: 'once', at: now + HOUR },
      origin: 'limit-auto-resume',
    });
    const elsewhere = await book({ target: { kind: 'new-session', projectSlug: 'C--other', workingDirectory: path.resolve('/other') } });

    expect(await service.cancelForDeletedTarget({ projectSlug: 'C--work-my-app' })).toBe(3);

    for (const id of [fresh.id, intoSession.id, resume.id]) expect((await byId(id)).status).toBe('cancelled');
    expect((await byId(elsewhere.id)).status).toBe('active');
    now += 2 * HOUR;
    registered = { originalPath: path.resolve('/other') };
    await service.checkOnce();
    expect(spawns.map((s) => s.projectSlug)).toEqual(['C--other']);
    expect(pushes).toEqual([]);
    expect(failures).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('matches the slug however Windows cased it', async () => {
    const entry = await book();
    expect(await service.cancelForDeletedTarget({ projectSlug: 'c--WORK-my-app' })).toBe(1);
    expect((await byId(entry.id)).status).toBe('cancelled');
  });

  it('a deleted conversation ends only the reservations into it', async () => {
    const intoDeleted = await book({
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'C--work-my-app', workingDirectory: X },
    });
    const intoOther = await book({
      target: { kind: 'session', sessionId: 'sess-2', projectSlug: 'C--work-my-app', workingDirectory: X },
    });
    const fresh = await book();

    expect(await service.cancelForDeletedTarget({ projectSlug: 'C--work-my-app', sessionIds: ['sess-1'] })).toBe(1);

    expect((await byId(intoDeleted.id)).status).toBe('cancelled');
    expect((await byId(intoOther.id)).status).toBe('active');
    expect((await byId(fresh.id)).status).toBe('active');
    expect(failures).toEqual([]);
  });

  it('a project being relocated is left to the firing check', async () => {
    const entry = await book();
    const spy = vi.spyOn(relocationGate, 'blocksSlug').mockReturnValue(true);
    try {
      expect(await service.cancelForDeletedTarget({ projectSlug: 'C--work-my-app' })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect((await byId(entry.id)).status).toBe('active');
  });

  it('a recurring reservation of a project no longer registered ends at its first cycle, told once', async () => {
    const entry = await book();
    registered = null;
    now += HOUR;
    await service.checkOnce();
    const after = await byId(entry.id);
    expect(after.status).toBe('failed');
    expect(after.lastError).toMatch(/no longer registered/);
    expect(failures).toHaveLength(1);

    now += HOUR;
    await service.checkOnce();
    expect(failures).toHaveLength(1);
    expect(spawns).toEqual([]);
  });

  it('a recurring reservation into a conversation that is gone ends at its first cycle, told once', async () => {
    const entry = await book({
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'C--work-my-app', workingDirectory: X },
    });
    sessionExists = false;
    now += HOUR;
    await service.checkOnce();
    expect((await byId(entry.id)).status).toBe('failed');
    now += HOUR;
    await service.checkOnce();
    expect(failures).toHaveLength(1);
    expect(pushes).toEqual([]);
  });

  it('another path now holding the slug does not run the booked prompt in the old folder', async () => {
    const entry = await book();
    registered = { originalPath: Y };
    now += HOUR;
    await service.checkOnce();
    expect(spawns).toEqual([]);
    expect((await byId(entry.id)).status).toBe('failed');
    expect(failures).toHaveLength(1);
    expect(failures[0].cause).toEqual({ code: 'project-retargeted' });
  });

  it.runIf(process.platform === 'win32')('the same folder in another casing still fires', async () => {
    await book();
    registered = { originalPath: X.toUpperCase() };
    now += HOUR;
    await service.checkOnce();
    expect(spawns).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it('a once-off failure that is not about a vanished target keeps a recurring reservation alive', async () => {
    const entry = await book({
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'C--work-my-app', workingDirectory: X },
    });
    service = new PromptScheduleService({
      chain: { push: () => ({ ok: false, reason: 'cap', chainLength: 10, limit: 10 }) as never },
      notify: { limitAutoResume: async () => {}, scheduleFailed: async (input) => void failures.push(input) },
      session: { isStreaming: () => false, exists: async () => true, getLiveMode: () => undefined },
      project: {
        resolve: async () => registered,
        getEffectivePermissionMode: async () => 'bypassPermissions',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
      },
      now: () => now,
    });
    now += HOUR;
    await service.checkOnce();
    expect((await byId(entry.id)).status).toBe('active');
  });
});
