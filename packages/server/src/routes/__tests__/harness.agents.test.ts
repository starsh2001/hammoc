/**
 * Story 28.6: supertest integration for /api/harness/agents routes.
 * Covers the 200 / 400 / 403 / 404 / 409 envelopes for the 6-endpoint family.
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

function buildAgentRaw(name: string): string {
  return `---\nname: ${name}\ndescription: a description\nmodel: sonnet\ncolor: blue\n---\n\nsystem prompt body\n`;
}

async function writeProjectAgent(
  projectRoot: string,
  rel: string,
  body: string,
): Promise<void> {
  const abs = path.join(projectRoot, '.claude', 'agents', rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, body, 'utf-8');
}

describe('Harness agent routes (supertest)', () => {
  let app: express.Application;
  let userRoot: string;
  let projectRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-ag-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-ag-proj-'));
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

  it('GET /agents 200 returns cards + malformed', async () => {
    await writeProjectAgent(projectRoot, 'code-reviewer.md', buildAgentRaw('code-reviewer'));
    const res = await request(app).get('/api/harness/agents?projectSlug=slug');
    expect(res.status).toBe(200);
    expect(res.body.cards).toBeDefined();
    expect(res.body.malformed).toBeDefined();
  });

  it('GET /agents 400 for invalid query (projectSlug empty string)', async () => {
    const res = await request(app).get('/api/harness/agents?projectSlug=');
    // empty string projectSlug — Zod min(1) rejects.
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('GET /agents/:name 200 for existing agent', async () => {
    await writeProjectAgent(projectRoot, 'reader.md', buildAgentRaw('reader'));
    const res = await request(app)
      .get('/api/harness/agents/reader?scope=project&projectSlug=slug');
    expect(res.status).toBe(200);
    expect(res.body.frontmatter.name).toBe('reader');
  });

  it('GET /agents/:name 404 for missing agent', async () => {
    const res = await request(app)
      .get('/api/harness/agents/missing?scope=project&projectSlug=slug');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_AGENT_NOT_FOUND');
  });

  it('POST /agents 200 creates a new agent', async () => {
    const res = await request(app)
      .post('/api/harness/agents')
      .send({
        scope: 'project',
        projectSlug: 'slug',
        name: 'created-agent',
        frontmatter: {
          name: 'created-agent',
          description: 'd',
          model: 'sonnet',
          color: 'blue',
        },
        body: '',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('POST /agents 400 for a name the engine refuses (RU-10.1.1 verify26 new-A)', async () => {
    const res = await request(app)
      .post('/api/harness/agents')
      .send({
        scope: 'project',
        projectSlug: 'slug',
        name: 'a:b',
        frontmatter: {
          name: 'a:b',
          description: 'd',
          model: 'sonnet',
          color: 'blue',
        },
      });
    expect(res.status).toBe(400);
  });

  it('POST /agents 409 on name conflict', async () => {
    await writeProjectAgent(projectRoot, 'duplicate.md', buildAgentRaw('duplicate'));
    const res = await request(app)
      .post('/api/harness/agents')
      .send({
        scope: 'project',
        projectSlug: 'slug',
        name: 'duplicate',
        frontmatter: {
          name: 'duplicate',
          description: 'd',
          model: 'sonnet',
          color: 'blue',
        },
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_AGENT_NAME_CONFLICT');
  });

  it('PUT /agents/:name 200 updates the frontmatter', async () => {
    await writeProjectAgent(projectRoot, 'updateable.md', buildAgentRaw('updateable'));
    const res = await request(app)
      .put('/api/harness/agents/updateable?scope=project&projectSlug=slug')
      .send({
        frontmatter: {
          name: 'updateable',
          description: 'updated',
          model: 'opus',
          color: 'green',
        },
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('PUT /agents/:name 409 on STALE_WRITE', async () => {
    await writeProjectAgent(projectRoot, 'stale.md', buildAgentRaw('stale'));
    const res = await request(app)
      .put('/api/harness/agents/stale?scope=project&projectSlug=slug')
      .send({
        body: 'changed',
        expectedMtime: '1970-01-01T00:00:00Z',
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
  });

  it('POST /agents/copy 200 copies project → user', async () => {
    await writeProjectAgent(projectRoot, 'copyme.md', buildAgentRaw('copyme'));
    const res = await request(app)
      .post('/api/harness/agents/copy')
      .send({
        sourceScope: 'project',
        sourceProjectSlug: 'slug',
        sourceName: 'copyme',
        targetScope: 'user',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('POST /agents/copy 403 when secret without acknowledgedSecret', async () => {
    const body = `---
name: secret-agent
description: do not share Bearer abcdefghijklmnopqrstuv1234567890
model: sonnet
color: blue
---

Body
`;
    await writeProjectAgent(projectRoot, 'secret-agent.md', body);
    const res = await request(app)
      .post('/api/harness/agents/copy')
      .send({
        sourceScope: 'project',
        sourceProjectSlug: 'slug',
        sourceName: 'secret-agent',
        targetScope: 'user',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_FORBIDDEN');
    expect(res.body.error.details?.cause).toBe('secret-not-acknowledged');
  });

  // RU-15.1 v2 #3: a same-tick external write on a coarse-mtime volume keeps the mtime.
  it('RU-15.1 v2 #3: PUT, replace-secret and DELETE refuse a same-mtime external write by expectedVersion', async () => {
    await writeProjectAgent(projectRoot, 'same.md', buildAgentRaw('same'));
    const abs = path.join(projectRoot, '.claude', 'agents', 'same.md');
    const read = await request(app).get('/api/harness/agents/same?scope=project&projectSlug=slug');
    expect(read.body.version).toMatch(/^\d+:[0-9a-f]{32}$/);
    const external = buildAgentRaw('same').replace('system prompt body', 'external body');
    await fs.writeFile(abs, external, 'utf-8');
    await fs.utimes(abs, new Date(read.body.mtime), new Date(read.body.mtime)); // the coarse clock shows the same tick
    const now = await request(app).get('/api/harness/agents/same?scope=project&projectSlug=slug');
    expect(now.body.mtime).toBe(read.body.mtime);
    const guard = { expectedMtime: read.body.mtime, expectedVersion: read.body.version };
    const details = { currentMtime: read.body.mtime, currentVersion: now.body.version };

    const put = await request(app).put('/api/harness/agents/same?scope=project&projectSlug=slug').send({ body: 'mine', ...guard });
    expect(put.status).toBe(409);
    expect(put.body.error.details).toEqual(details);

    const envRef = await request(app).post('/api/harness/agents/replace-secret-with-env-ref')
      .send({ scope: 'project', projectSlug: 'slug', name: 'same', ...guard });
    expect(envRef.status).toBe(409);
    expect(envRef.body.error.details).toEqual(details);

    const del = await request(app).delete('/api/harness/agents/same?scope=project&projectSlug=slug').send(guard);
    expect(del.status).toBe(409);
    expect(del.body.error.details).toEqual(details);
    expect(await fs.readFile(abs, 'utf-8')).toBe(external);

    const saved = await request(app).put('/api/harness/agents/same?scope=project&projectSlug=slug')
      .send({ body: 'mine', expectedMtime: now.body.mtime, expectedVersion: now.body.version });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe((await request(app).get('/api/harness/agents/same?scope=project&projectSlug=slug')).body.version);
  });

  // RU-11.3 v2 #3: the dialog opens on a refused save — the disk holds neither
  // that edit nor its secret, so the substitution must run on the edit.
  it('POST /agents/replace-secret-with-env-ref substitutes the refused edit, not the disk text', async () => {
    await writeProjectAgent(projectRoot, 'ops.md', buildAgentRaw('ops'));
    const abs = path.join(projectRoot, '.claude', 'agents', 'ops.md');
    const read = await request(app).get('/api/harness/agents/ops?scope=project&projectSlug=slug');
    const res = await request(app).post('/api/harness/agents/replace-secret-with-env-ref').send({
      scope: 'project',
      projectSlug: 'slug',
      name: 'ops',
      expectedMtime: read.body.mtime,
      expectedVersion: read.body.version,
      edit: { body: 'new prompt\nAuthorization: Bearer ghp_AbcdefghIJKLMNOP1234\n' },
    });
    expect(res.status).toBe(200);
    expect(res.body.replacedCount).toBe(1);
    const onDisk = await fs.readFile(abs, 'utf-8');
    expect(onDisk).toContain('name: ops');
    expect(onDisk).toContain('new prompt');
    expect(onDisk).not.toContain('system prompt body');
    expect(onDisk).not.toContain('ghp_AbcdefghIJKLMNOP1234');

    const fmEdit = await request(app).post('/api/harness/agents/replace-secret-with-env-ref').send({
      scope: 'project',
      projectSlug: 'slug',
      name: 'ops',
      edit: { frontmatter: { name: 'ops', description: 'edited description', model: 'sonnet', color: 'blue' }, toolsState: 'omitted' },
    });
    expect(fmEdit.status).toBe(200);
    expect(await fs.readFile(abs, 'utf-8')).toContain('description: edited description');
  });

  // RU-11.1.1 v2 verify6 new-E: one editor save is one request — the frontmatter and
  // the body go out together, so no part of a save can be refused while the rest waits.
  it('verify6 new-E: PUT and replace-secret take frontmatter and body together as one write', async () => {
    await writeProjectAgent(projectRoot, 'both.md', buildAgentRaw('both'));
    const abs = path.join(projectRoot, '.claude', 'agents', 'both.md');
    const read = await request(app).get('/api/harness/agents/both?scope=project&projectSlug=slug');
    const fm = { name: 'both', description: 'new description', model: 'opus', color: 'green' };
    const res = await request(app)
      .put('/api/harness/agents/both?scope=project&projectSlug=slug')
      .send({
        frontmatter: fm,
        toolsState: 'omitted',
        body: 'new prompt\n',
        expectedMtime: read.body.mtime,
        expectedVersion: read.body.version,
      });
    expect(res.status).toBe(200);
    const written = await fs.readFile(abs, 'utf-8');
    expect(written).toContain('description: new description');
    expect(written).toContain('color: green');
    expect(written).toMatch(/---\r?\nnew prompt\n$/);
    expect(written).not.toContain('system prompt body');

    const replaced = await request(app).post('/api/harness/agents/replace-secret-with-env-ref').send({
      scope: 'project',
      projectSlug: 'slug',
      name: 'both',
      expectedMtime: res.body.mtime,
      expectedVersion: res.body.version,
      edit: { frontmatter: { ...fm, description: 'renamed' }, toolsState: 'omitted', body: 'Authorization: Bearer ghp_AbcdefghIJKLMNOP1234\n' },
    });
    expect(replaced.status).toBe(200);
    const onDisk = await fs.readFile(abs, 'utf-8');
    expect(onDisk).toContain('description: renamed');
    expect(onDisk).not.toContain('ghp_AbcdefghIJKLMNOP1234');

    const rawAndBody = await request(app)
      .put('/api/harness/agents/both?scope=project&projectSlug=slug')
      .send({ raw: buildAgentRaw('both'), body: 'b' });
    expect(rawAndBody.status).toBe(400);
  });

  it('DELETE /agents/:name 200 deletes the file', async () => {
    await writeProjectAgent(projectRoot, 'deletable.md', buildAgentRaw('deletable'));
    const res = await request(app)
      .delete('/api/harness/agents/deletable?scope=project&projectSlug=slug')
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
