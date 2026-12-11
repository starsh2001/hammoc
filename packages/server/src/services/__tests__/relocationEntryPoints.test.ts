/**
 * Story BS-35 (AC10): the relocation window's entry points outside the HTTP guard —
 * each refuses (or holds back its write) for the moving project, and behaves exactly as
 * before for every other project:
 *   backup run / restore start, terminal creation, project creation inside the moving
 *   folder, project-scope snippet writes, runner start/resume, the MCP/scheduled session
 *   spawn, the Codex history-cache persist and the session list's sessions-index backfill.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relocationGate } from '../projectRelocationGate.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bs35-entry-'));
const MOVING = path.join(tmp, 'moving');
const MOVING_SLUG = 'D--moving';
fs.mkdirSync(MOVING, { recursive: true });

function enterWindow(slugs: string[] = [MOVING_SLUG], paths: string[] = [MOVING]): void {
  relocationGate.enter({ relocationId: 'r', slugs, paths });
}

afterEach(() => relocationGate.resetForTests());
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('backup', () => {
  it('refuses a backup run and a restore while any relocation runs', async () => {
    const { BackupRunService } = await import('../backupRunService.js');
    const service = new BackupRunService({});
    enterWindow();
    expect(await service.start()).toMatchObject({ started: false, rejected: 'relocating' });
    expect(await service.startRestore({ snapshotId: 'x', mode: 'in-place', confirmOverwrite: true })).toMatchObject({ started: false, rejected: 'relocating' });
    expect(service.isRunningOrPreparing()).toBe(false);
  });
});

describe('terminal', () => {
  it('refuses a shell in the moving folder', async () => {
    const { ptyService } = await import('../ptyService.js');
    enterWindow();
    expect(() => ptyService.createSession(MOVING, MOVING_SLUG)).toThrow(expect.objectContaining({ code: 'PROJECT_RELOCATING' }));
    expect(() => ptyService.createSession(path.join(MOVING, 'sub'), 'D--other')).toThrow(expect.objectContaining({ code: 'PROJECT_RELOCATING' }));
  });
});

describe('project creation', () => {
  it('refuses a project at or inside a moving folder, not beside it', async () => {
    const { projectService } = await import('../projectService.js');
    enterWindow();
    await expect(projectService.createProject({ path: MOVING, methodology: 'none' })).rejects.toMatchObject({ code: 'PROJECT_RELOCATING' });
    await expect(projectService.createProject({ path: path.join(MOVING, 'inner'), methodology: 'none' })).rejects.toMatchObject({ code: 'PROJECT_RELOCATING' });
    const beside = path.join(tmp, 'beside');
    await expect(projectService.createProject({ path: beside, methodology: 'none' })).resolves.toBeDefined();
  });

  it('holds the methodology lock from outside until released', async () => {
    const { projectService } = await import('../projectService.js');
    const release = await projectService.holdMethodologyMutationLock('D--lock-test');
    let second = false;
    const waiter = projectService.holdMethodologyMutationLock('D--lock-test').then((r) => {
      second = true;
      r();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second).toBe(false);
    release();
    await waiter;
    expect(second).toBe(true);
  });
});

describe('snippets', () => {
  it('refuses project-scope writes for the moving project only', async () => {
    const { snippetService } = await import('../snippetService.js');
    enterWindow();
    await expect(snippetService.create({ scope: 'project', projectSlug: MOVING_SLUG, name: 'x' }, { content: 'y' })).rejects.toMatchObject({ code: 'PROJECT_RELOCATING' });
    await expect(snippetService.delete({ scope: 'project', projectSlug: MOVING_SLUG, name: 'x' }, {})).rejects.toMatchObject({ code: 'PROJECT_RELOCATING' });
    await expect(
      snippetService.copy({ sourceScope: 'user', sourceName: 'a', targetScope: 'project', targetProjectSlug: MOVING_SLUG }),
    ).rejects.toMatchObject({ code: 'PROJECT_RELOCATING' });
  });
});

describe('runner hub', () => {
  it('refuses start, resume and abort with PROJECT_RELOCATING', async () => {
    const { scriptRunnerHub, HUB_ERRORS } = await import('../scriptRunnerHubService.js');
    enterWindow();
    await expect(scriptRunnerHub.create(MOVING_SLUG, { source: 'return 1;' })).rejects.toMatchObject({ code: HUB_ERRORS.PROJECT_RELOCATING });
    await expect(scriptRunnerHub.resume(MOVING_SLUG, 'i1')).rejects.toMatchObject({ code: HUB_ERRORS.PROJECT_RELOCATING });
    // MCP runner_stop reaches abort without the REST guard; a paused instance's
    // abort would persist meta.json into the slug folder being moved.
    await expect(scriptRunnerHub.abort(MOVING_SLUG, 'i1')).rejects.toMatchObject({ code: HUB_ERRORS.PROJECT_RELOCATING });
  });
});

describe('session spawn (MCP / schedule)', () => {
  it('answers `relocating` before any stream exists', async () => {
    const ws = await import('../../handlers/websocket.js');
    enterWindow();
    const res = await ws.spawnSessionTurn({ prompt: 'x', workingDirectory: MOVING, projectSlug: MOVING_SLUG, permissionMode: 'default' });
    expect(res).toEqual({ ok: false, kind: 'relocating' });
    expect(ws.getProjectRelocationActivity(MOVING_SLUG)).toEqual({ activeTurns: 0, chainItems: 0 });
  });
});

describe('Codex history cache', () => {
  const projectDir = path.join(tmp, '.claude-projects', MOVING_SLUG);
  const rollout = path.join(tmp, 'rollout.jsonl');

  beforeAll(() => {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(rollout, [
      JSON.stringify({ timestamp: '2026-10-10T00:00:00Z', type: 'session_meta', payload: { id: 't1', cwd: MOVING } }),
      JSON.stringify({ timestamp: '2026-10-10T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } }),
    ].join('\n') + '\n');
  });

  it('holds its persist back while the project moves, and writes it afterwards', async () => {
    const { CodexRolloutCache } = await import('../codexRolloutCache.js');
    const cache = new CodexRolloutCache();
    const cacheFile = path.join(projectDir, 'history-cache', 't1.json');
    enterWindow();
    await cache.getMessages({ sessionId: 't1', rolloutPath: rollout, projectDir });
    await cache.settlePersists();
    expect(fs.existsSync(cacheFile)).toBe(false);
    relocationGate.resetForTests();
    await cache.getMessages({ sessionId: 't1', rolloutPath: rollout, projectDir });
    await cache.settlePersists();
    expect(fs.existsSync(cacheFile)).toBe(true);
  });
});

describe('session list backfill', () => {
  it('does not write sessions-index.json for a moving project', async () => {
    const { SessionService } = await import('../sessionService.js');
    const projectsDir = path.join(tmp, 'claude-projects');
    const dir = path.join(projectsDir, MOVING_SLUG);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '11111111-1111-4111-8111-111111111111.jsonl'), `${JSON.stringify({ type: 'user', cwd: MOVING, message: { role: 'user', content: 'hi' } })}\n`);
    const service = new SessionService({ claudeProjectsDir: projectsDir });
    enterWindow();
    await service.listSessionsBySlug(MOVING_SLUG, { limit: 20 }); // the paged path backfills
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(path.join(dir, 'sessions-index.json'))).toBe(false);
  });

  it('quiesce can wait out a backfill that started before the window', async () => {
    const { SessionService } = await import('../sessionService.js');
    const projectsDir = path.join(tmp, 'claude-projects-settle');
    const slug = 'settle-slug';
    const dir = path.join(projectsDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '22222222-2222-4222-8222-222222222222.jsonl'), `${JSON.stringify({ type: 'user', cwd: '/x', message: { role: 'user', content: 'hi' } })}
`);
    const service = new SessionService({ claudeProjectsDir: projectsDir });
    // The list fires its backfill and returns; the write is still in flight.
    await service.listSessionsBySlug(slug, { limit: 20 });
    await SessionService.settleIndexWrites([slug]);
    expect(fs.existsSync(path.join(dir, 'sessions-index.json'))).toBe(true);
  });
});
