/**
 * SR-B v2 verdict findings (Story 65.5) in the prompt-schedule service — numbered as in
 * docs/code-review/SR-B.verdict.v2.md:
 *  #5  a firing into a resting conversation is judged by the mode the person's next turn
 *      there gets (its remembered mode), and a Codex conversation's own policy bounds it;
 *  #20 the auto-resume of a run a person deleted is not told as a failure — a run that was
 *      never restored still is.
 * Same isolation as promptScheduleService.ru133v2.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode, PromptScheduleEntry } from '@hammoc/shared';
import type { ScheduleFailureNotificationInput } from '../notificationService.js';
import type { CodexPolicyCap } from '../../utils/mcpToolPolicy.js';
import { PromptScheduleService, type PromptScheduleCreateInput } from '../promptScheduleService.js';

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
vi.mock('../preferencesService.js', () => ({ preferencesService: {} }));
vi.mock('../scriptRunnerHubService.js', () => ({ scriptRunnerHub: {} }));
vi.mock('../scriptRunner/scriptRunnerRegistry.js', () => ({ sharedScriptRunnerRegistry: {} }));

const BASE = 1_800_000_000_000;

describe('SR-B v2 — prompt schedule', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushCalls: Array<Record<string, unknown>>;
  let failures: ScheduleFailureNotificationInput[];
  let remembered: PermissionMode | undefined;
  let conversationCodex: CodexPolicyCap | undefined;
  let recordOnDisk: boolean;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-srb-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushCalls = [];
    failures = [];
    remembered = undefined;
    conversationCodex = undefined;
    recordOnDisk = false;
    service = new PromptScheduleService({
      chain: {
        push: (_sessionId, _prompts, opts) => {
          pushCalls.push({ ...opts });
          return { ok: true, chainLength: 1 };
        },
      },
      spawn: { run: async () => ({ ok: true, sessionId: 'spawned-1' }) as never },
      runner: {
        instanceState: () => undefined,
        instanceRecordExists: () => recordOnDisk,
        resume: async () => undefined,
      },
      notify: {
        limitAutoResume: async () => {},
        scheduleFailed: async (input) => {
          failures.push(input);
        },
      },
      session: {
        isStreaming: () => false,
        exists: async () => true,
        getLiveMode: () => undefined,
        getRememberedMode: async () => remembered,
        getCodexPolicy: async () => conversationCodex,
      },
      project: {
        resolve: async () => ({ originalPath: 'D:/work' }),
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

  const sessionInput = (over: Partial<PromptScheduleCreateInput> = {}): PromptScheduleCreateInput => ({
    prompt: 'nightly report',
    target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: 'D:/work' },
    recurrence: { kind: 'once', at: now + 60_000 },
    authorityMode: 'bypassPermissions',
    origin: 'user',
    ...over,
  });

  describe('#5 a firing into a resting conversation', () => {
    it("is refused when the person narrowed that conversation to Plan while it rested (the project's mode is Bypass)", async () => {
      expect((await service.create(sessionInput())).ok).toBe(true);
      remembered = 'plan';
      now += 60_000;
      await service.checkOnce();
      // Before: the project's Bypass was the authority and the Bypass turn went ahead.
      expect(pushCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('fire-time permission clamp refused');
    });

    it('goes ahead when nothing narrower is remembered', async () => {
      expect((await service.create(sessionInput())).ok).toBe(true);
      now += 60_000;
      await service.checkOnce();
      expect(pushCalls).toHaveLength(1);
      expect(pushCalls[0].permissionMode).toBe('bypassPermissions');
    });

    it("a Codex conversation's own approval × sandbox bounds the firing's Codex turn", async () => {
      // An Ask booking: since RU-13.3 v2 #41 the mode clamp reads the conversation's own pair
      // too, so a broader booking is refused outright (promptScheduleService.ru133v2-41.test.ts).
      expect((await service.create(sessionInput({ authorityMode: 'default' }))).ok).toBe(true);
      conversationCodex = { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' };
      now += 60_000;
      await service.checkOnce();
      expect(pushCalls).toHaveLength(1);
      expect(pushCalls[0].codexPolicyCap).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' });
    });
  });

  describe('#20 the auto-resume of a run that is no longer listed', () => {
    const runnerInput = (): PromptScheduleCreateInput => ({
      prompt: '',
      target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-gone' },
      recurrence: { kind: 'once', at: now + 60_000 },
      authorityMode: 'bypassPermissions',
      origin: 'limit-auto-resume',
    });

    it('a person deleted it: settled without a "did not run" notice', async () => {
      expect((await service.create(runnerInput())).ok).toBe(true);
      now += 60_000;
      await service.checkOnce();
      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('was deleted');
      await new Promise((r) => setTimeout(r, 20));
      expect(failures).toHaveLength(0);
    });

    it('its record is still on disk (never restored): told', async () => {
      recordOnDisk = true;
      expect((await service.create(runnerInput())).ok).toBe(true);
      now += 60_000;
      await service.checkOnce();
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      expect(failures[0].cause).toEqual({ code: 'runner-not-restored' });
      // RU-13.3 v2 #38: the notice gets a code, never the internal id; the ledger keeps the
      // English diagnostic (the AI schedule tool and the log read it).
      expect(JSON.stringify(failures[0].cause)).not.toContain('inst-gone');
      expect((await readEntries())[0].lastError).toContain('never restored');
    });
  });
});
