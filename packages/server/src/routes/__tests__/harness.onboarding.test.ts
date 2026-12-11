/**
 * Story BS-29: supertest integration for `GET /api/harness/onboarding-status`.
 *
 * Same setup as harness.lint.test.ts (project mock + temp home override) so the
 * hook axis is read off real disk; the git probe is mocked to keep the test
 * independent of whether the OS temp dir sits inside a repository.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveOriginalPath: vi.fn(),
    getEffectiveProvider: vi.fn(),
  },
}));

vi.mock('../../services/gitService.js', () => ({
  gitService: { isRepository: vi.fn() },
}));

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

// Story BS-40: the Codex axis asks Codex for the approval state — never spawn it here.
vi.mock('../../services/codexHookTrustService.js', () => ({
  codexHookTrustService: { getState: vi.fn() },
}));

import harnessRoutes from '../harness.js';
import { projectService } from '../../services/projectService.js';
import { gitService } from '../../services/gitService.js';
import { codexHookTrustService } from '../../services/codexHookTrustService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);
const mockProvider = vi.mocked(projectService.getEffectiveProvider);
const mockIsRepo = vi.mocked(gitService.isRepository);
const mockCodexState = vi.mocked(codexHookTrustService.getState);
const codexState = (needsAttention: boolean) => ({
  availability: 'ok' as const,
  hasProjectHookFiles: true,
  hookFiles: [],
  projectTrust: 'trusted' as const,
  hooks: [],
  warnings: [],
  errors: [],
  pendingCount: needsAttention ? 1 : 0,
  needsAttention,
  signature: needsAttention ? 'sig' : null,
});

describe('GET /api/harness/onboarding-status', () => {
  let app: express.Application;
  let tmpProject: string;
  let tmpHome: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'onboarding-route-proj-'));
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'onboarding-route-home-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    mockResolve.mockResolvedValue(tmpProject);
    mockProvider.mockResolvedValue('claude');
    mockIsRepo.mockResolvedValue(false);
    mockCodexState.mockResolvedValue(codexState(false));

    app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      req.language = 'en';
      next();
    });
    app.use('/api/harness', harnessRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('200: empty project reports every axis missing', async () => {
    const res = await request(app)
      .get('/api/harness/onboarding-status')
      .query({ projectSlug: 'any' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      engine: 'claude', gitRepo: 'missing', gitignore: 'missing', rulesFile: 'missing', projectHooks: 'missing', anyMissing: true,
    });
  });

  it('200: a project hook in .claude/settings.json satisfies the hooks axis', async () => {
    mockIsRepo.mockResolvedValue(true);
    await fs.writeFile(path.join(tmpProject, '.gitignore'), 'node_modules\n');
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), '# rules\n');
    await fs.mkdir(path.join(tmpProject, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(tmpProject, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }),
    );

    const res = await request(app)
      .get('/api/harness/onboarding-status')
      .query({ projectSlug: 'any' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      engine: 'claude', gitRepo: 'ok', gitignore: 'ok', rulesFile: 'ok', projectHooks: 'ok', anyMissing: false,
    });
  });

  it('200: engine=codex judges AGENTS.md and .codex/hooks.json', async () => {
    mockIsRepo.mockResolvedValue(true);
    await fs.writeFile(path.join(tmpProject, '.gitignore'), 'node_modules\n');
    await fs.writeFile(path.join(tmpProject, 'AGENTS.md'), '# rules\n');
    await fs.mkdir(path.join(tmpProject, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(tmpProject, '.codex', 'hooks.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }),
    );

    const res = await request(app)
      .get('/api/harness/onboarding-status')
      .query({ projectSlug: 'any', engine: 'codex' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      engine: 'codex', gitRepo: 'ok', gitignore: 'ok', rulesFile: 'ok', projectHooks: 'ok', anyMissing: false,
    });
  });

  it('200: engine=codex with hooks awaiting approval reads unapproved, not missing (Story BS-40)', async () => {
    mockIsRepo.mockResolvedValue(true);
    mockCodexState.mockResolvedValue(codexState(true));
    await fs.writeFile(path.join(tmpProject, '.gitignore'), 'node_modules\n');
    await fs.writeFile(path.join(tmpProject, 'AGENTS.md'), '# rules\n');
    await fs.mkdir(path.join(tmpProject, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(tmpProject, '.codex', 'hooks.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }),
    );

    const res = await request(app)
      .get('/api/harness/onboarding-status')
      .query({ projectSlug: 'any', engine: 'codex' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      engine: 'codex', gitRepo: 'ok', gitignore: 'ok', rulesFile: 'ok', projectHooks: 'unapproved', anyMissing: false,
    });
  });

  it('400: unknown engine', async () => {
    const res = await request(app)
      .get('/api/harness/onboarding-status')
      .query({ projectSlug: 'any', engine: 'gpt' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('400: projectSlug missing', async () => {
    const res = await request(app).get('/api/harness/onboarding-status');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('404: unresolvable project maps to HARNESS_ROOT_MISSING', async () => {
    mockResolve.mockRejectedValue(new Error('gone'));

    const res = await request(app)
      .get('/api/harness/onboarding-status')
      .query({ projectSlug: 'any' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_ROOT_MISSING');
  });
});
