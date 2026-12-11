/**
 * Story 28.5: supertest integration for /api/harness/commands routes.
 * Covers the 200 / 400 / 403 / 404 / 409 envelopes for the 7-endpoint family.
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

async function writeProjectCommand(
  projectRoot: string,
  rel: string,
  body: string,
): Promise<void> {
  const abs = path.join(projectRoot, '.claude', 'commands', rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, body, 'utf-8');
}

describe('Harness command routes (supertest)', () => {
  let app: express.Application;
  let userRoot: string;
  let projectRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-cmd-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-cmd-proj-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    mockResolve.mockResolvedValue(projectRoot);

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
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('GET /commands returns paletteVisibleCount + cards', async () => {
    await writeProjectCommand(projectRoot, 'foo.md', '---\ndescription: x\n---\n\nbody\n');
    const res = await request(app).get('/api/harness/commands?projectSlug=slug');
    expect(res.status).toBe(200);
    expect(res.body.cards).toBeDefined();
    expect(res.body.paletteVisibleCount).toBeGreaterThanOrEqual(1);
  });

  it('GET /commands/* 200 for an existing command', async () => {
    await writeProjectCommand(projectRoot, 'foo.md', '---\ndescription: x\n---\n\nbody\n');
    const res = await request(app)
      .get('/api/harness/commands/foo.md?scope=project&projectSlug=slug');
    expect(res.status).toBe(200);
    expect(res.body.frontmatter.description).toBe('x');
  });

  it('GET /commands/* 404 for missing path', async () => {
    const res = await request(app)
      .get('/api/harness/commands/missing.md?scope=project&projectSlug=slug');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_COMMAND_NOT_FOUND');
  });

  it('POST /commands 200 creates a new file', async () => {
    const res = await request(app)
      .post('/api/harness/commands')
      .send({
        scope: 'project',
        projectSlug: 'slug',
        relativePath: 'created.md',
        body: '# new\n',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('POST /commands 400 on OS-reserved characters in relativePath', async () => {
    const res = await request(app)
      .post('/api/harness/commands')
      .send({
        scope: 'project',
        projectSlug: 'slug',
        relativePath: 'has*star.md',
      });
    expect(res.status).toBe(400);
  });

  it('POST /commands 409 when target file already exists', async () => {
    await writeProjectCommand(projectRoot, 'dup.md', '# original\n');
    const res = await request(app)
      .post('/api/harness/commands')
      .send({
        scope: 'project',
        projectSlug: 'slug',
        relativePath: 'dup.md',
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_COMMAND_NAME_CONFLICT');
  });

  it('PUT /commands/* 200 frontmatter update', async () => {
    await writeProjectCommand(projectRoot, 'edit.md', '---\ndescription: old\n---\n\nbody\n');
    const list = await request(app).get('/api/harness/commands?projectSlug=slug');
    const card = list.body.cards.find((c: { relativePath: string }) => c.relativePath === 'edit.md');
    const res = await request(app)
      .put('/api/harness/commands/edit.md?scope=project&projectSlug=slug')
      .send({ frontmatter: { description: 'new' }, expectedMtime: card.mtime });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('POST /commands/copy 403 when secrets present without ack', async () => {
    await writeProjectCommand(projectRoot, 'sec.md', '# leak\n\nBearer abcdef0123456789abcdef\n');
    const res = await request(app)
      .post('/api/harness/commands/copy')
      .send({
        sourceScope: 'project',
        sourceProjectSlug: 'slug',
        sourceRelativePath: 'sec.md',
        targetScope: 'user',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_FORBIDDEN');
    expect(res.body.error.details?.cause).toBe('secret-not-acknowledged');
  });

  it('POST /commands/copy 200 when ack is provided', async () => {
    await writeProjectCommand(projectRoot, 'plain.md', '# hi\n');
    const res = await request(app)
      .post('/api/harness/commands/copy')
      .send({
        sourceScope: 'project',
        sourceProjectSlug: 'slug',
        sourceRelativePath: 'plain.md',
        targetScope: 'user',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(200);
    expect(res.body.target.scope).toBe('user');
  });

  it('DELETE /commands/* 200 removes the file', async () => {
    await writeProjectCommand(projectRoot, 'gone.md', '# bye\n');
    const list = await request(app).get('/api/harness/commands?projectSlug=slug');
    const card = list.body.cards.find((c: { relativePath: string }) => c.relativePath === 'gone.md');
    const res = await request(app)
      .delete('/api/harness/commands/gone.md?scope=project&projectSlug=slug')
      .send({ expectedMtime: card.mtime });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  // RU-15.1 v2 #3: a same-tick external write on a coarse-mtime volume keeps the mtime.
  it('RU-15.1 v2 #3: PUT, replace-secret and DELETE refuse a same-mtime external write by expectedVersion', async () => {
    await writeProjectCommand(projectRoot, 'same.md', '---\ndescription: v1\n---\n\nbody\n');
    const abs = path.join(projectRoot, '.claude', 'commands', 'same.md');
    const read = await request(app).get('/api/harness/commands/same.md?scope=project&projectSlug=slug');
    expect(read.body.version).toMatch(/^\d+:[0-9a-f]{32}$/);
    const external = '---\ndescription: external\n---\n\nexternal\n';
    await fs.writeFile(abs, external, 'utf-8');
    await fs.utimes(abs, new Date(read.body.mtime), new Date(read.body.mtime)); // the coarse clock shows the same tick
    const now = await request(app).get('/api/harness/commands/same.md?scope=project&projectSlug=slug');
    expect(now.body.mtime).toBe(read.body.mtime);
    const guard = { expectedMtime: read.body.mtime, expectedVersion: read.body.version };
    const details = { currentMtime: read.body.mtime, currentVersion: now.body.version };

    const put = await request(app).put('/api/harness/commands/same.md?scope=project&projectSlug=slug')
      .send({ frontmatter: { description: 'mine' }, ...guard });
    expect(put.status).toBe(409);
    expect(put.body.error.details).toEqual(details);

    const envRef = await request(app).post('/api/harness/commands/replace-secret-with-env-ref')
      .send({ scope: 'project', projectSlug: 'slug', relativePath: 'same.md', ...guard });
    expect(envRef.status).toBe(409);
    expect(envRef.body.error.details).toEqual(details);

    const del = await request(app).delete('/api/harness/commands/same.md?scope=project&projectSlug=slug').send(guard);
    expect(del.status).toBe(409);
    expect(del.body.error.details).toEqual(details);
    expect(await fs.readFile(abs, 'utf-8')).toBe(external);

    const saved = await request(app).put('/api/harness/commands/same.md?scope=project&projectSlug=slug')
      .send({ frontmatter: { description: 'mine' }, expectedMtime: now.body.mtime, expectedVersion: now.body.version });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe((await request(app).get('/api/harness/commands/same.md?scope=project&projectSlug=slug')).body.version);
  });

  // RU-11.3 v2 #3: the dialog opens on a refused save — the disk holds neither
  // that edit nor its secret, so the substitution must run on the edit.
  it('POST /commands/replace-secret-with-env-ref substitutes the refused edit, not the disk text', async () => {
    await writeProjectCommand(projectRoot, 'deploy.md', '---\ndescription: old\n---\n\n# old body\n');
    const read = await request(app).get('/api/harness/commands/deploy.md?scope=project&projectSlug=slug');
    const res = await request(app).post('/api/harness/commands/replace-secret-with-env-ref').send({
      scope: 'project',
      projectSlug: 'slug',
      relativePath: 'deploy.md',
      expectedMtime: read.body.mtime,
      expectedVersion: read.body.version,
      edit: { body: '# new body\nAuthorization: Bearer ghp_AbcdefghIJKLMNOP1234\n' },
    });
    expect(res.status).toBe(200);
    expect(res.body.replacedCount).toBe(1);
    const onDisk = await fs.readFile(path.join(projectRoot, '.claude', 'commands', 'deploy.md'), 'utf-8');
    expect(onDisk).toContain('description: old');
    expect(onDisk).toContain('# new body');
    expect(onDisk).not.toContain('# old body');
    expect(onDisk).not.toContain('ghp_AbcdefghIJKLMNOP1234');
    expect(onDisk).toMatch(/\$\{[A-Z0-9_]+\}/);

    const frontmatterEdit = await request(app).post('/api/harness/commands/replace-secret-with-env-ref').send({
      scope: 'project',
      projectSlug: 'slug',
      relativePath: 'deploy.md',
      edit: { frontmatter: { description: 'renamed' } },
    });
    expect(frontmatterEdit.status).toBe(200);
    expect(await fs.readFile(path.join(projectRoot, '.claude', 'commands', 'deploy.md'), 'utf-8')).toContain('description: renamed');

    const twoEdits = await request(app).post('/api/harness/commands/replace-secret-with-env-ref').send({
      scope: 'project', projectSlug: 'slug', relativePath: 'deploy.md', edit: { body: 'a', raw: 'b' },
    });
    expect(twoEdits.status).toBe(400);
  });

  // RU-11.1.1 v2 verify6 new-E: one editor save is one request — the frontmatter and
  // the body go out together, so no part of a save can be refused while the rest waits.
  it('verify6 new-E: PUT and replace-secret take frontmatter and body together as one write', async () => {
    await writeProjectCommand(projectRoot, 'both.md', '---\ndescription: old\nmodel: opus\n---\n\n# old body\n');
    const read = await request(app).get('/api/harness/commands/both.md?scope=project&projectSlug=slug');
    const abs = path.join(projectRoot, '.claude', 'commands', 'both.md');
    const res = await request(app)
      .put('/api/harness/commands/both.md?scope=project&projectSlug=slug')
      .send({
        frontmatter: { description: 'new', model: 'opus' },
        body: '# new body\n',
        expectedMtime: read.body.mtime,
        expectedVersion: read.body.version,
      });
    expect(res.status).toBe(200);
    expect(await fs.readFile(abs, 'utf-8')).toBe('---\ndescription: new\nmodel: opus\n---\n# new body\n');

    const replaced = await request(app).post('/api/harness/commands/replace-secret-with-env-ref').send({
      scope: 'project',
      projectSlug: 'slug',
      relativePath: 'both.md',
      expectedMtime: res.body.mtime,
      expectedVersion: res.body.version,
      edit: { frontmatter: { description: 'renamed' }, body: 'Authorization: Bearer ghp_AbcdefghIJKLMNOP1234\n' },
    });
    expect(replaced.status).toBe(200);
    const onDisk = await fs.readFile(abs, 'utf-8');
    expect(onDisk).toContain('description: renamed');
    expect(onDisk).not.toContain('ghp_AbcdefghIJKLMNOP1234');
    expect(onDisk).toMatch(/Bearer \$\{[A-Z0-9_]+\}/);

    const rawAndBody = await request(app)
      .put('/api/harness/commands/both.md?scope=project&projectSlug=slug')
      .send({ raw: '# r\n', body: 'b' });
    expect(rawAndBody.status).toBe(400);
  });

  it('DELETE /commands/* 404 when path is missing', async () => {
    const res = await request(app)
      .delete('/api/harness/commands/never.md?scope=project&projectSlug=slug')
      .send({});
    expect(res.status).toBe(404);
  });
});
