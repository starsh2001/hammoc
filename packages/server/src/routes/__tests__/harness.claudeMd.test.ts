/**
 * Story 29.1: supertest integration for /api/harness/claude-md routes.
 * Covers AC1 (read/write happy path + STALE_WRITE), AC4 (POST create-empty
 * with HARNESS_FILE_EXISTS guard), and AC6 (project-root path is sibling of
 * `.claude/`, not inside it).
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
  },
}));

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import harnessRoutes from '../harness.js';
import { projectService } from '../../services/projectService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);

describe('CLAUDE.md routes (Story 29.1, supertest)', () => {
  let app: express.Application;
  let tmpProject: string;
  let tmpHome: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'claudemd-route-proj-'));
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'claudemd-route-home-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    mockResolve.mockResolvedValue(tmpProject);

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

  // ─────────── GET /claude-md ───────────

  // RU-10.2.2 v2 #32: no file yet is the empty state, not an error — a 404 here
  // logged a failed request per missing column each time the workbench opened.
  it('GET answers a missing file as 200 exists:false with the absolute path and no generation', async () => {
    const res = await request(app)
      .get('/api/harness/claude-md')
      .query({ scope: 'project', projectSlug: 'any' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      exists: false,
      scope: 'project',
      projectSlug: 'any',
      path: 'CLAUDE.md',
      // AC4.c — the create-confirm dialog shows where the file will be created.
      absolutePath: path.join(tmpProject, 'CLAUDE.md'),
    });
    // No mtime / version / content: an old client that ignores `exists` must not
    // send a guard the server can only refuse as stale.
    expect(res.body).not.toHaveProperty('mtime');
    expect(res.body).not.toHaveProperty('version');
    expect(res.body).not.toHaveProperty('content');
  });

  it('GET answers a missing user-scope file as 200 exists:false', async () => {
    const res = await request(app).get('/api/harness/claude-md').query({ scope: 'user' });
    expect(res.status).toBe(200);
    expect(res.body.exists).toBe(false);
    expect(res.body.scope).toBe('user');
    expect(res.body).not.toHaveProperty('projectSlug');
    expect(res.body.absolutePath).toBe(path.join(tmpHome, 'CLAUDE.md'));
  });

  it('GET marks a present file exists:true', async () => {
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), 'x');
    const res = await request(app)
      .get('/api/harness/claude-md')
      .query({ scope: 'project', projectSlug: 'any' });
    expect(res.status).toBe(200);
    expect(res.body.exists).toBe(true);
    expect(res.body.content).toBe('x');
  });

  it('GET reads project-root CLAUDE.md (sibling of .claude/)', async () => {
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), '# project\n');
    const res = await request(app)
      .get('/api/harness/claude-md')
      .query({ scope: 'project', projectSlug: 'any' });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('# project\n');
    expect(res.body.path).toBe('CLAUDE.md');
    expect(typeof res.body.mtime).toBe('string');
    expect(res.body.absolutePath).toBe(path.join(tmpProject, 'CLAUDE.md'));
  });

  it('GET reads global CLAUDE.md from ~/.claude/CLAUDE.md', async () => {
    await fs.writeFile(path.join(tmpHome, 'CLAUDE.md'), '# global\n');
    const res = await request(app)
      .get('/api/harness/claude-md')
      .query({ scope: 'user' });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('# global\n');
  });

  it('GET requires projectSlug when scope is project (400)', async () => {
    const res = await request(app)
      .get('/api/harness/claude-md')
      .query({ scope: 'project' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  // ─────────── PUT /claude-md ───────────

  it('PUT writes content with no expectedMtime (force-create)', async () => {
    const res = await request(app)
      .put('/api/harness/claude-md')
      .send({ scope: 'project', projectSlug: 'any', content: 'hello' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const onDisk = await fs.readFile(path.join(tmpProject, 'CLAUDE.md'), 'utf-8');
    expect(onDisk).toBe('hello');
  });

  it('PUT returns 409 STALE_WRITE with currentMtime when mtime mismatches', async () => {
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), 'before');
    const stale = new Date(Date.now() - 60_000).toISOString();
    const res = await request(app)
      .put('/api/harness/claude-md')
      .send({ scope: 'project', projectSlug: 'any', content: 'after', expectedMtime: stale });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(typeof res.body.error.details.currentMtime).toBe('string');
  });

  // ─────────── POST /claude-md ───────────

  it('POST creates an empty file when none exists (201)', async () => {
    const res = await request(app)
      .post('/api/harness/claude-md')
      .send({ scope: 'project', projectSlug: 'any' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const onDisk = await fs.readFile(path.join(tmpProject, 'CLAUDE.md'), 'utf-8');
    expect(onDisk).toBe('');
  });

  it('POST returns 409 HARNESS_FILE_EXISTS when the file already exists (no overwrite)', async () => {
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), 'existing');
    const res = await request(app)
      .post('/api/harness/claude-md')
      .send({ scope: 'project', projectSlug: 'any' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_FILE_EXISTS');
    const onDisk = await fs.readFile(path.join(tmpProject, 'CLAUDE.md'), 'utf-8');
    expect(onDisk).toBe('existing');
  });

  it('POST auto-mkdirs ~/.claude/ for user scope on a fresh machine', async () => {
    // Move HOME_OVERRIDE to a path whose parent exists but `.claude` does not.
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'claudemd-route-empty-home-'));
    const fakeHome = path.join(parent, '.claude'); // does not exist
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = fakeHome;
    try {
      const res = await request(app)
        .post('/api/harness/claude-md')
        .send({ scope: 'user' });
      expect(res.status).toBe(201);
      const stat = await fs.stat(fakeHome);
      expect(stat.isDirectory()).toBe(true);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  it('POST/PUT 400 when scope=project but projectSlug missing', async () => {
    const post = await request(app).post('/api/harness/claude-md').send({ scope: 'project' });
    const put = await request(app)
      .put('/api/harness/claude-md')
      .send({ scope: 'project', content: 'x' });
    expect(post.status).toBe(400);
    expect(put.status).toBe(400);
  });

  // RU-15.1 v2 #3 hole 2: a same-mtime external write (coarse-mtime volume)
  // passed the mtime-only check and was overwritten.
  it('RU-15.1 v2 #3: PUT with the read version is refused (409, currentVersion) after a same-mtime external write; overwrite resends both', async () => {
    const abs = path.join(tmpProject, 'CLAUDE.md');
    await fs.writeFile(abs, '# mine\n');
    const read = await request(app).get('/api/harness/claude-md').query({ scope: 'project', projectSlug: 'any' });
    expect(read.status).toBe(200);
    expect(typeof read.body.version).toBe('string');
    const before = await fs.stat(abs);
    await fs.writeFile(abs, '# external\n');
    await fs.utimes(abs, before.atime, new Date(read.body.mtime));

    const stale = await request(app)
      .put('/api/harness/claude-md')
      .send({ scope: 'project', projectSlug: 'any', content: '# editor\n', expectedMtime: read.body.mtime, expectedVersion: read.body.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(stale.body.error.details.currentMtime).toBe(read.body.mtime);
    expect(typeof stale.body.error.details.currentVersion).toBe('string');
    expect(stale.body.error.details.currentVersion).not.toBe(read.body.version);
    expect(await fs.readFile(abs, 'utf-8')).toBe('# external\n');

    // "Overwrite" sends what the conflict named — both halves — and goes through.
    const over = await request(app)
      .put('/api/harness/claude-md')
      .send({
        scope: 'project',
        projectSlug: 'any',
        content: '# editor\n',
        expectedMtime: stale.body.error.details.currentMtime,
        expectedVersion: stale.body.error.details.currentVersion,
      });
    expect(over.status).toBe(200);
    expect(typeof over.body.version).toBe('string');
    expect(await fs.readFile(abs, 'utf-8')).toBe('# editor\n');
  });
});
