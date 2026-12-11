/**
 * RU-13.3 v2 #40 (docs/code-review/RU-13.3.verify26.v2.md 신규-B): a runner run that ended or
 * left the list takes its resume reservations with it — they end `cancelled` (#31's rule:
 * nothing is told), and only that run's, never another run's or a conversation's. The firing's
 * quiet refusal stays as the safety net, logged without a warning.
 * Same isolation as promptScheduleService.ru133v2-31.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptScheduleEntry, RunnerInstanceState } from '@hammoc/shared';
import { PromptScheduleService, type PromptScheduleCreateInput } from '../promptScheduleService.js';

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({ createLogger: () => log }));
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
const X = path.resolve('/work/app');

describe('RU-13.3 v2 #40 — resume reservations of an ended runner run', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let failures: unknown[];
  let state: RunnerInstanceState | undefined;
  let announced: string[];

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;
  const byId = async (id: string) => (await readEntries()).find((e) => e.id === id)!;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-ru133-40-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    failures = [];
    state = 'error-paused';
    announced = [];
    log.warn.mockClear();
    log.info.mockClear();
    service = new PromptScheduleService({
      chain: { push: () => ({ ok: true, chainLength: 1 }) },
      spawn: { run: async () => ({ ok: true, sessionId: 'spawned-1' }) },
      runner: {
        instanceState: () => state,
        resume: async () => undefined,
        reservationsChanged: (projectSlug) => { announced.push(projectSlug); },
      },
      notify: { limitAutoResume: async () => {}, scheduleFailed: async (input) => { failures.push(input); } },
      session: { isStreaming: () => false, exists: async () => true, getLiveMode: () => undefined },
      project: {
        resolve: async () => ({ originalPath: X }),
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
      prompt: '',
      target: { kind: 'runner-resume', projectSlug: 'C--work-app', instanceId: 'run-1' },
      recurrence: { kind: 'once', at: now + HOUR },
      authorityMode: 'bypassPermissions',
      origin: 'limit-auto-resume',
      ...over,
    });
    if (!created.ok) throw new Error(`create refused: ${created.kind}`);
    return created.entry;
  };

  it("ends only that run's active resume reservations, silently", async () => {
    const mine = await book();
    const otherRun = await book({ target: { kind: 'runner-resume', projectSlug: 'C--work-app', instanceId: 'run-2' } });
    const otherProject = await book({ target: { kind: 'runner-resume', projectSlug: 'C--other', instanceId: 'run-1' } });
    const intoSession = await book({
      prompt: 'nightly',
      target: { kind: 'session', sessionId: 'run-1', projectSlug: 'C--work-app', workingDirectory: X },
      origin: 'user',
    });

    expect(await service.cancelForDeletedTarget({ projectSlug: 'C--work-app', instanceIds: ['run-1'] })).toBe(1);
    expect(await byId(mine.id)).toMatchObject({ status: 'cancelled', lastError: expect.stringContaining('runner run ended') });
    for (const kept of [otherRun, otherProject, intoSession]) expect((await byId(kept.id)).status).toBe('active');
    expect(announced).toContain('C--work-app');

    now += HOUR;
    state = 'aborted';
    await service.checkOnce();
    expect(failures).toHaveLength(0);
  });

  it('an empty run list ends nothing', async () => {
    const mine = await book();
    expect(await service.cancelForDeletedTarget({ projectSlug: 'C--work-app', instanceIds: [] })).toBe(0);
    expect((await byId(mine.id)).status).toBe('active');
  });

  it('the firing safety net refuses an ended run without a warning', async () => {
    await book();
    state = 'aborted';
    now += HOUR;
    await service.checkOnce();
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('reservation firing refused'));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('reservation firing refused'));
    expect(failures).toHaveLength(0);
  });
});
