/**
 * Story BS-29: harness onboarding four-axis verdict.
 *
 * CLAUDE.md / `.gitignore` are real files in a temp project root; the git
 * probe and the hook enumeration are mocked so each axis can be driven
 * independently (including the "one axis throws" isolation case).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { HarnessHookCard, HarnessHookListResponse } from '@hammoc/shared';

vi.mock('../projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn(), getEffectiveProvider: vi.fn() },
}));
vi.mock('../gitService.js', () => ({
  gitService: { isRepository: vi.fn() },
}));
vi.mock('../harnessHookService.js', () => ({
  harnessHookService: { listCards: vi.fn(), hasProjectLocalHooks: vi.fn() },
}));
vi.mock('../codexHookTrustService.js', () => ({
  codexHookTrustService: { getState: vi.fn() },
}));

import type { CodexHookState } from '@hammoc/shared';
import { harnessOnboardingService } from '../harnessOnboardingService.js';
import { projectService } from '../projectService.js';
import { gitService } from '../gitService.js';
import { harnessHookService } from '../harnessHookService.js';
import { codexHookTrustService } from '../codexHookTrustService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);
const mockProvider = vi.mocked(projectService.getEffectiveProvider);
const mockIsRepo = vi.mocked(gitService.isRepository);
const mockListCards = vi.mocked(harnessHookService.listCards);
const mockLocalHooks = vi.mocked(harnessHookService.hasProjectLocalHooks);
const mockCodexState = vi.mocked(codexHookTrustService.getState);

function codexState(over: Partial<CodexHookState> = {}): CodexHookState {
  return {
    availability: 'ok',
    hasProjectHookFiles: true,
    hookFiles: [],
    projectTrust: 'trusted',
    hooks: [],
    warnings: [],
    errors: [],
    pendingCount: 0,
    needsAttention: false,
    signature: null,
    ...over,
  };
}

function hookList(cards: Array<Pick<HarnessHookCard, 'scope' | 'enabled'>>): HarnessHookListResponse {
  return {
    cardsByEvent: { PreToolUse: [], Stop: cards as HarnessHookCard[] } as HarnessHookListResponse['cardsByEvent'],
    malformed: [],
    promptTypeSupport: 'unknown',
    backupMtimeByScope: {},
  };
}

describe('harnessOnboardingService.getStatus', () => {
  let projectRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'onboarding-'));
    mockResolve.mockResolvedValue(projectRoot);
    mockProvider.mockResolvedValue('claude');
    mockIsRepo.mockResolvedValue(true);
    mockListCards.mockResolvedValue(hookList([{ scope: 'project', enabled: true }]));
    mockLocalHooks.mockResolvedValue(false);
    mockCodexState.mockResolvedValue(codexState());
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('all four axes satisfied → ok everywhere, anyMissing false', async () => {
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '');
    await fs.writeFile(path.join(projectRoot, 'CLAUDE.md'), '# rules');

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status).toEqual({
      engine: 'claude', gitRepo: 'ok', gitignore: 'ok', rulesFile: 'ok', projectHooks: 'ok', anyMissing: false,
    });
    expect(mockIsRepo).toHaveBeenCalledWith(path.resolve(projectRoot));
    expect(mockListCards).toHaveBeenCalledWith('slug');
  });

  it('empty project → every axis missing, anyMissing true', async () => {
    mockIsRepo.mockResolvedValue(false);
    mockListCards.mockResolvedValue(hookList([]));

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status).toEqual({
      engine: 'claude', gitRepo: 'missing', gitignore: 'missing', rulesFile: 'missing', projectHooks: 'missing', anyMissing: true,
    });
  });

  it('a directory named CLAUDE.md does not satisfy the rules-file axis', async () => {
    await fs.mkdir(path.join(projectRoot, 'CLAUDE.md'));
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '');

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status.rulesFile).toBe('missing');
    expect(status.gitignore).toBe('ok');
  });

  it('user / plugin hooks only → project hooks missing', async () => {
    mockListCards.mockResolvedValue(hookList([
      { scope: 'user', enabled: true },
      { scope: 'plugin', enabled: true },
    ]));

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status.projectHooks).toBe('missing');
  });

  it('RU-10.1.2 #9: hooks only in .claude/settings.local.json satisfy the hooks axis (the engine runs them)', async () => {
    mockListCards.mockResolvedValue(hookList([{ scope: 'user', enabled: true }]));
    mockLocalHooks.mockResolvedValue(true);

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status.projectHooks).toBe('ok');
    expect(mockLocalHooks).toHaveBeenCalledWith('slug');
  });

  it('a disabled project hook alone still satisfies the hooks axis', async () => {
    mockListCards.mockResolvedValue(hookList([{ scope: 'project', enabled: false }]));

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status.projectHooks).toBe('ok');
  });

  it('one axis throwing → that axis unknown, the others still answered, unknown not counted as missing', async () => {
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '');
    await fs.writeFile(path.join(projectRoot, 'CLAUDE.md'), '');
    mockIsRepo.mockRejectedValue(new Error('git exploded'));

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status).toEqual({
      engine: 'claude', gitRepo: 'unknown', gitignore: 'ok', rulesFile: 'ok', projectHooks: 'ok', anyMissing: false,
    });
  });

  it('hook enumeration throwing → projectHooks unknown', async () => {
    mockListCards.mockRejectedValue(new Error('bad settings.json'));

    const status = await harnessOnboardingService.getStatus('slug');

    expect(status.projectHooks).toBe('unknown');
    expect(status.gitRepo).toBe('ok');
  });

  it('project path resolution failure propagates as HARNESS_ROOT_MISSING (not four unknown axes)', async () => {
    mockResolve.mockRejectedValue(new Error('gone'));

    await expect(harnessOnboardingService.getStatus('slug')).rejects.toMatchObject({
      code: 'HARNESS_ROOT_MISSING',
    });
    expect(mockIsRepo).not.toHaveBeenCalled();
    expect(mockListCards).not.toHaveBeenCalled();
  });

  it('is read-only — the project root is left untouched', async () => {
    mockIsRepo.mockResolvedValue(false);
    mockListCards.mockResolvedValue(hookList([]));

    await harnessOnboardingService.getStatus('slug');

    expect(await fs.readdir(projectRoot)).toEqual([]);
  });

  describe('engine axis (Story BS-33)', () => {
    async function writeCodexFile(name: string, content: string): Promise<void> {
      await fs.mkdir(path.join(projectRoot, '.codex'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.codex', name), content);
    }

    it('engine omitted → judged for the project default engine', async () => {
      mockProvider.mockResolvedValue('codex');
      await fs.writeFile(path.join(projectRoot, 'AGENTS.md'), '# rules');

      const status = await harnessOnboardingService.getStatus('slug');

      expect(mockProvider).toHaveBeenCalledWith(path.resolve(projectRoot));
      expect(status.engine).toBe('codex');
      expect(status.rulesFile).toBe('ok');
    });

    it('an explicit engine beats the project default', async () => {
      mockProvider.mockResolvedValue('codex');
      await fs.writeFile(path.join(projectRoot, 'CLAUDE.md'), '# rules');

      const status = await harnessOnboardingService.getStatus('slug', 'claude');

      expect(mockProvider).not.toHaveBeenCalled();
      expect(status.engine).toBe('claude');
      expect(status.rulesFile).toBe('ok');
    });

    it('codex: CLAUDE.md does not satisfy the rules file, AGENTS.md does', async () => {
      await fs.writeFile(path.join(projectRoot, 'CLAUDE.md'), '# rules');
      expect((await harnessOnboardingService.getStatus('slug', 'codex')).rulesFile).toBe('missing');

      await fs.writeFile(path.join(projectRoot, 'AGENTS.md'), '# rules');
      expect((await harnessOnboardingService.getStatus('slug', 'codex')).rulesFile).toBe('ok');
    });

    it('codex: Claude project hooks do not count; .codex/hooks.json does', async () => {
      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('missing');
      expect(mockListCards).not.toHaveBeenCalled();

      await writeCodexFile(
        'hooks.json',
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'guard' }] }] } }),
      );
      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('ok');
    });

    it('codex: a hooks.json with no handlers is missing', async () => {
      await writeCodexFile('hooks.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [] }] } }));

      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('missing');
    });

    it('codex: a hooks table in .codex/config.toml counts, a commented one does not', async () => {
      await writeCodexFile('config.toml', 'model = "x"\n# [[hooks.PreToolUse]]\n');
      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('missing');

      await writeCodexFile('config.toml', 'model = "x"\n\n[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n');
      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('ok');
    });

    it('codex: a malformed hooks.json reads unknown, not missing', async () => {
      await writeCodexFile('hooks.json', '{ not json');

      const status = await harnessOnboardingService.getStatus('slug', 'codex');

      expect(status.projectHooks).toBe('unknown');
      expect(mockCodexState).not.toHaveBeenCalled();
    });
  });

  describe('codex hook approval (Story BS-40)', () => {
    const hooksJson = JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'route' }] }] } });

    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.codex'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.codex', 'hooks.json'), hooksJson);
    });

    it('present and approved → ok (summary read)', async () => {
      const status = await harnessOnboardingService.getStatus('slug', 'codex');

      expect(status.projectHooks).toBe('ok');
      expect(mockCodexState).toHaveBeenCalledWith('slug', { summary: true });
    });

    it('present but awaiting approval → unapproved, which is not missing', async () => {
      await fs.writeFile(path.join(projectRoot, 'AGENTS.md'), '# rules');
      await fs.writeFile(path.join(projectRoot, '.gitignore'), 'node_modules\n');
      mockCodexState.mockResolvedValue(codexState({ pendingCount: 2, needsAttention: true, signature: 'sig' }));

      const status = await harnessOnboardingService.getStatus('slug', 'codex');

      expect(status.projectHooks).toBe('unapproved');
      expect(status.anyMissing).toBe(false);
    });

    it.each([
      ['cli-missing' as const],
      ['unsupported' as const],
      ['probe-failed' as const],
    ])('approval state unreadable (%s) → presence alone decides', async (availability) => {
      mockCodexState.mockResolvedValue(codexState({ availability, needsAttention: false }));

      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('ok');
    });

    it('a throwing approval read falls back to presence', async () => {
      mockCodexState.mockRejectedValue(new Error('boom'));

      expect((await harnessOnboardingService.getStatus('slug', 'codex')).projectHooks).toBe('ok');
    });

    it('the claude axis never asks Codex', async () => {
      await harnessOnboardingService.getStatus('slug', 'claude');

      expect(mockCodexState).not.toHaveBeenCalled();
    });
  });
});
