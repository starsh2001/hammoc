/**
 * Story BS-35 (AC10/AC12): the schedule and a project relocation.
 *  · create / cancel against a moving project are refused with `relocating`
 *  · a due entry of a moving project is skipped with NO state change — ahead of the
 *    runner-instance check — and fires on the first tick after the window
 *  · a "project is moving" refusal during the firing itself is not a failure
 *  · unfinished moves defer too, but past the grace window the entry expires as usual
 *  · the tick re-reads the unfinished journals while the set is non-empty
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptScheduleEntry } from '@hammoc/shared';
import type { SpawnSessionTurnResult } from '../../handlers/websocket.js';
import { PromptScheduleService, MISSED_GRACE_MS } from '../promptScheduleService.js';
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
const SLUG = 'D--proj';
const DIR = path.resolve('/proj');

describe('prompt schedule × project relocation', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let spawnResult: SpawnSessionTurnResult;
  let spawnCalls: number;
  let runnerStateCalls: number;
  let resumeImpl: () => Promise<unknown>;
  let pushCalls: number;

  const ledger = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const read = async (): Promise<PromptScheduleEntry[]> => JSON.parse(await fs.readFile(ledger(), 'utf8')).entries;
  const write = async (entries: Partial<PromptScheduleEntry>[]) => {
    await fs.mkdir(path.dirname(ledger()), { recursive: true });
    await fs.writeFile(ledger(), JSON.stringify({ entries }));
  };
  const entry = (over: Partial<PromptScheduleEntry>): Partial<PromptScheduleEntry> => ({
    id: 'e1',
    prompt: 'p',
    target: { kind: 'new-session', projectSlug: SLUG, workingDirectory: DIR },
    recurrence: { kind: 'once', at: BASE - 1 },
    nextFireAt: BASE - 1,
    permissionMode: 'default',
    origin: 'user',
    status: 'active',
    createdAt: BASE - 10,
    timezone: 'UTC',
    ...over,
  });

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-reloc-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    spawnResult = { ok: true, sessionId: 's' } as SpawnSessionTurnResult;
    spawnCalls = 0;
    runnerStateCalls = 0;
    pushCalls = 0;
    resumeImpl = async () => undefined;
    relocationGate.resetForTests();
    service = new PromptScheduleService({
      chain: { push: () => { pushCalls++; return { ok: true, chainLength: 1 }; } },
      spawn: { run: async () => { spawnCalls++; return spawnResult; } },
      // The notices stay in the test (RU-13.3 v2 #7 tells an expired reservation): the
      // production seam would read the test home while afterEach removes it.
      notify: { limitAutoResume: async () => {}, scheduleFailed: async () => {} },
      runner: {
        instanceState: () => { runnerStateCalls++; return 'paused'; },
        resume: () => resumeImpl(),
      },
      session: { isStreaming: () => false, exists: async () => true, getLiveMode: () => undefined },
      project: {
        resolve: async () => ({ originalPath: DIR }),
        getEffectivePermissionMode: async () => 'default',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' }),
      },
      now: () => now,
    });
  });

  afterEach(async () => {
    relocationGate.resetForTests();
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(home, { recursive: true, force: true });
  });

  it('refuses create and cancel for a project inside the window (AC10)', async () => {
    await write([entry({ id: 'keep', nextFireAt: BASE + 60_000, recurrence: { kind: 'once', at: BASE + 60_000 } })]);
    relocationGate.enter({ relocationId: 'r', slugs: [SLUG], paths: [DIR] });
    const created = await service.create({
      prompt: 'x',
      target: { kind: 'new-session', projectSlug: SLUG, workingDirectory: DIR },
      recurrence: { kind: 'once', at: BASE + 60_000 },
      authorityMode: 'default',
      origin: 'mcp',
    });
    expect(created).toEqual({ ok: false, kind: 'relocating' });
    expect(await service.cancel('keep')).toEqual({ ok: false, kind: 'relocating' });
    expect((await read())[0].status).toBe('active');
  });

  it('skips a moving project\'s due entry with no state change — before the runner check — then fires after', async () => {
    await write([entry({ target: { kind: 'runner-resume', projectSlug: SLUG, instanceId: 'i1' } })]);
    relocationGate.enter({ relocationId: 'r', slugs: [SLUG], paths: [DIR] });
    await service.checkOnce();
    expect(runnerStateCalls).toBe(0);
    const [stored] = await read();
    expect(stored).toMatchObject({ status: 'active', nextFireAt: BASE - 1 });
    expect(stored.lastError).toBeUndefined();

    relocationGate.exit('r');
    await service.checkOnce();
    expect((await read())[0].status).toBe('completed');
  });

  it('a "moving" refusal during the firing (spawn, runner resume, chain push) is not recorded as a failure', async () => {
    await write([entry({})]);
    spawnResult = { ok: false, kind: 'relocating' };
    await service.checkOnce();
    expect(spawnCalls).toBe(1);
    expect((await read())[0]).toMatchObject({ status: 'active' });

    await write([entry({ target: { kind: 'runner-resume', projectSlug: SLUG, instanceId: 'i1' } })]);
    resumeImpl = async () => {
      throw Object.assign(new Error('moving'), { code: 'PROJECT_RELOCATING' });
    };
    await service.checkOnce();
    expect((await read())[0]).toMatchObject({ status: 'active' });

    // the window opens between the front check and the push
    await write([entry({ target: { kind: 'session', sessionId: '11111111-1111-4111-8111-111111111111', projectSlug: 'D--other', workingDirectory: DIR } })]);
    relocationGate.enter({ relocationId: 'r2', slugs: ['D--unrelated'], paths: [DIR] });
    await service.checkOnce();
    expect(pushCalls).toBe(0);
    expect((await read())[0]).toMatchObject({ status: 'active' });
  });

  it('an unfinished move defers its slugs\' entries, but past the grace window they expire as usual', async () => {
    relocationGate.markUnfinished('j1', SLUG, 'D--other');
    await write([entry({})]);
    await service.checkOnce();
    expect(spawnCalls).toBe(0);
    expect((await read())[0].status).toBe('active');

    now = BASE + MISSED_GRACE_MS + 10;
    await service.checkOnce();
    expect((await read())[0].status).toBe('expired');
  });

  it('reads the unfinished journals on every tick — a move left unfinished outside Hammoc defers at once, its CLI undo releases it (RU-09.1.1 v2 #55)', async () => {
    let journalUnfinished = true;
    const refresh = vi.fn(async () => {
      if (journalUnfinished) relocationGate.markUnfinished('j1', 'D--other', SLUG);
      else relocationGate.clearUnfinished('j1');
    });
    relocationGate.setUnfinishedRefresher(refresh);
    await write([entry({})]);
    await service.checkOnce(); // nothing recorded before it: the tick still reads the journals
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(spawnCalls).toBe(0);
    expect((await read())[0].status).toBe('active');
    journalUnfinished = false;
    await service.checkOnce();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(spawnCalls).toBe(1); // cleared before the sweep → fired
  });
});
