/**
 * RU-13.3 v2 #33 (docs/code-review/RU-13.3.verify16.v2.md): a reservation on an existing
 * Hami conversation is bounded by the residence's permission NOW — the conversation's
 * remembered mode (or recorded Codex pair) is what an earlier send carried, not what the
 * person's next turn there gets (BS-47 pins the residence's run settings). An ordinary
 * project keeps the SR-B v2 #5 ladder (memory wins).
 * Same isolation as promptScheduleService.srBv2.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode, PromptScheduleEntry } from '@hammoc/shared';
import type { CodexPolicyCap } from '../../utils/mcpToolPolicy.js';
import { PromptScheduleService, type PromptScheduleCreateInput } from '../promptScheduleService.js';
import { getRepresentativeResidencePath, getRepresentativeResidenceSlug } from '../../utils/representativeResidence.js';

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

describe('RU-13.3 v2 #33 — a Hami conversation reservation follows the residence', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushCalls: Array<Record<string, unknown>>;
  let remembered: PermissionMode | undefined;
  let conversationCodex: CodexPolicyCap | undefined;
  let projectMode: PermissionMode;
  let projectPath: string;
  let projectSlug: string;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;

  const useResidence = () => {
    projectPath = getRepresentativeResidencePath();
    projectSlug = getRepresentativeResidenceSlug();
  };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-33-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushCalls = [];
    remembered = undefined;
    conversationCodex = undefined;
    projectMode = 'auto';
    projectPath = 'D:/work';
    projectSlug = 'proj';
    service = new PromptScheduleService({
      chain: {
        push: (_sessionId, _prompts, opts) => {
          pushCalls.push({ ...opts });
          return { ok: true, chainLength: 1 };
        },
      },
      spawn: { run: async () => ({ ok: true, sessionId: 'spawned-1' }) as never },
      runner: { instanceState: () => undefined, instanceRecordExists: () => false, resume: async () => undefined },
      notify: { limitAutoResume: async () => {}, scheduleFailed: async () => {} },
      session: {
        isStreaming: () => false,
        exists: async () => true,
        getLiveMode: () => undefined,
        getRememberedMode: async () => remembered,
        getCodexPolicy: async () => conversationCodex,
      },
      project: {
        resolve: async () => ({ originalPath: projectPath }),
        getEffectivePermissionMode: async () => projectMode,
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

  const sessionInput = (authorityMode: PermissionMode): PromptScheduleCreateInput => ({
    prompt: 'morning status',
    target: { kind: 'session', sessionId: 'hami-1', projectSlug, workingDirectory: projectPath },
    recurrence: { kind: 'once', at: now + 60_000 },
    authorityMode,
    origin: 'user',
  });

  it("creation reads the residence's mode, not the conversation's remembered Bypass", async () => {
    useResidence();
    remembered = 'bypassPermissions';
    projectMode = 'auto';
    expect(await service.sessionAuthorityNow(projectPath, 'hami-1', projectSlug)).toBe('auto');
  });

  it('a Bypass booking is refused at firing once the residence was narrowed to Auto', async () => {
    useResidence();
    expect((await service.create(sessionInput('bypassPermissions'))).ok).toBe(true);
    // The conversation still remembers the Bypass it was last sent under; the person then
    // narrowed Hami's permission to Auto.
    remembered = 'bypassPermissions';
    projectMode = 'auto';
    now += 60_000;
    await service.checkOnce();
    expect(pushCalls).toHaveLength(0);
    const [stored] = await readEntries();
    expect(stored.status).toBe('failed');
    expect(stored.lastError).toContain('fire-time permission clamp refused');
  });

  it("a residence widened to Bypass gives Bypass even though the conversation remembers Auto", async () => {
    useResidence();
    remembered = 'auto';
    projectMode = 'bypassPermissions';
    const authority = await service.sessionAuthorityNow(projectPath, 'hami-1', projectSlug);
    expect(authority).toBe('bypassPermissions');
    expect((await service.create(sessionInput(authority))).ok).toBe(true);
    now += 60_000;
    await service.checkOnce();
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0].permissionMode).toBe('bypassPermissions');
  });

  it("an ordinary project's conversation keeps its remembered mode (SR-B v2 #5)", async () => {
    remembered = 'plan';
    projectMode = 'bypassPermissions';
    expect(await service.sessionAuthorityNow(projectPath, 'sess-1', projectSlug)).toBe('plan');
  });

  it("a Hami Codex conversation's firing is not bounded by its recorded pair (the drain gives the residence's defaults)", async () => {
    useResidence();
    projectMode = 'bypassPermissions';
    expect((await service.create(sessionInput('bypassPermissions'))).ok).toBe(true);
    conversationCodex = { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' };
    now += 60_000;
    await service.checkOnce();
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0].codexPolicyCap).not.toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' });
  });
});
