/**
 * RU-13.3 v2 #41 (docs/code-review/RU-13.3.verify26.v2.md 신규-C): a resting Codex
 * conversation's authority now is its own approval × sandbox pair (the residence's Codex
 * defaults for a Hami one, the project's when the pair is unreadable), read onto the mode scale
 * by `codexPermissionCap` — the reading a live Codex stream gets. A new conversation in a Codex
 * project is judged by the project's Codex defaults. Claude conversations keep their ladder.
 * Same isolation as promptScheduleService.ru133v2-33.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EngineProvider, PermissionMode, PromptScheduleEntry } from '@hammoc/shared';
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

describe('RU-13.3 v2 #41 — a Codex target is judged by its Codex settings', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushes: number;
  let spawns: number;
  let live: PermissionMode | undefined;
  let remembered: PermissionMode | undefined;
  let pair: CodexPolicyCap | undefined;
  let provider: EngineProvider | undefined;
  let projectProvider: EngineProvider;
  let projectMode: PermissionMode;
  let projectCodex: CodexPolicyCap;
  let slugsAsked: string[];
  let projectPath: string;
  let projectSlug: string;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-41-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushes = 0;
    spawns = 0;
    live = undefined;
    remembered = undefined;
    pair = undefined;
    provider = 'codex';
    projectProvider = 'claude';
    projectMode = 'auto';
    projectCodex = { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' };
    slugsAsked = [];
    projectPath = 'D:/work';
    projectSlug = 'D--work';
    service = new PromptScheduleService({
      chain: {
        push: () => {
          pushes += 1;
          return { ok: true, chainLength: 1 };
        },
      },
      spawn: {
        run: async () => {
          spawns += 1;
          return { ok: true, sessionId: 'spawned-1' };
        },
      },
      runner: { instanceState: () => undefined, instanceRecordExists: () => false, resume: async () => undefined },
      notify: { limitAutoResume: async () => {}, scheduleFailed: async () => {} },
      session: {
        isStreaming: () => false,
        exists: async () => true,
        getLiveMode: () => live,
        getRememberedMode: async () => remembered,
        getCodexPolicy: async (slug) => {
          slugsAsked.push(slug);
          return provider === 'codex' ? pair : undefined;
        },
        getProvider: async () => provider,
      },
      project: {
        resolve: async () => ({ originalPath: projectPath }),
        getEffectivePermissionMode: async () => projectMode,
        getEffectiveProvider: async () => projectProvider,
        getEffectiveCodexDefaults: async () => projectCodex,
      },
      now: () => now,
    });
  });

  afterEach(async () => {
    service.resetForTests();
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(home, { recursive: true, force: true });
  });

  const input = (authorityMode: PermissionMode, kind: 'session' | 'new-session' = 'session'): PromptScheduleCreateInput => ({
    prompt: 'check the build',
    target:
      kind === 'session'
        ? { kind: 'session', sessionId: 'sess-b', projectSlug, workingDirectory: projectPath }
        : { kind: 'new-session', projectSlug, workingDirectory: projectPath },
    recurrence: { kind: 'once', at: now + 60_000 },
    authorityMode,
    origin: 'user',
  });

  it("a resting Codex conversation narrowed to Ask reads Ask, not the project's Auto", async () => {
    pair = { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' };
    remembered = 'bypassPermissions'; // the Claude-axis memory never speaks for a Codex conversation
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('default');
    expect(slugsAsked).toEqual([projectSlug]);
  });

  it('a Codex conversation on Auto × workspace-write reads Auto; never × workspace-write reads Edit', async () => {
    pair = { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' };
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('auto');
    pair = { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' };
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('acceptEdits');
  });

  it("a Codex conversation whose pair is unreadable reads the project's Codex defaults", async () => {
    projectCodex = { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' };
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('default');
  });

  it('a live stream still answers first; a Claude conversation keeps memory → project', async () => {
    pair = { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' };
    live = 'auto';
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('auto');
    live = undefined;
    provider = 'claude';
    remembered = 'plan';
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('plan');
    remembered = undefined;
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('auto');
  });

  it("a Hami Codex conversation reads the residence's Codex defaults, not its recorded pair or Claude mode", async () => {
    projectPath = getRepresentativeResidencePath();
    projectSlug = getRepresentativeResidenceSlug();
    pair = { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' };
    projectMode = 'bypassPermissions';
    projectCodex = { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' };
    expect(await service.sessionAuthorityNow(projectPath, 'sess-b', projectSlug)).toBe('default');
  });

  it('an Auto reservation booked before the Codex conversation was narrowed is refused at firing', async () => {
    pair = { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' };
    expect((await service.create(input('auto'))).ok).toBe(true);
    pair = { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' };
    now += 60_000;
    await service.checkOnce();
    expect(pushes).toBe(0);
    const [stored] = await readEntries();
    expect(stored.status).toBe('failed');
    expect(stored.lastError).toContain('fire-time permission clamp refused');
  });

  it("a new conversation in a Codex project is judged by the project's Codex defaults", async () => {
    projectProvider = 'codex';
    projectMode = 'bypassPermissions';
    projectCodex = { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' };
    expect(await service.newSessionAuthorityNow(projectPath)).toBe('default');
    // A Bypass booking (made under the Claude reading) is refused at firing, not spawned.
    expect((await service.create(input('bypassPermissions', 'new-session'))).ok).toBe(true);
    now += 60_000;
    await service.checkOnce();
    expect(spawns).toBe(0);
    projectProvider = 'claude';
    expect(await service.newSessionAuthorityNow(projectPath)).toBe('bypassPermissions');
  });
});
