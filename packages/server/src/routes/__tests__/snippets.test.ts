/**
 * Story 29.2: supertest integration for /api/snippets routes.
 * Covers list/read/create/update/delete/copy + STALE_WRITE + bundled
 * read-only + path traversal rejection.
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
  broadcastSnippetList: vi.fn().mockResolvedValue(undefined),
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import snippetsRoutes from '../snippets.js';
import { projectService } from '../../services/projectService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);

describe('Snippet routes (Story 29.2, supertest)', () => {
  let app: express.Application;
  let tmpProject: string;
  let tmpHome: string;
  let tmpBundled: string;

  const userDir = () => path.join(tmpHome, '.hammoc', 'snippets');
  const projectDir = () => path.join(tmpProject, '.hammoc', 'snippets');

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-route-proj-'));
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-route-home-'));
    tmpBundled = await fs.mkdtemp(path.join(os.tmpdir(), 'snip-route-bundle-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_BUNDLED_SNIPPETS_DIR = tmpBundled;
    mockResolve.mockResolvedValue(tmpProject);

    app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      req.language = 'en';
      next();
    });
    app.use('/api/snippets', snippetsRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    delete process.env.HAMMOC_BUNDLED_SNIPPETS_DIR;
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpBundled, { recursive: true, force: true });
  });

  it('GET / lists snippets across scopes', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    await fs.mkdir(projectDir(), { recursive: true });
    await fs.writeFile(path.join(userDir(), 'g.md'), 'g');
    await fs.writeFile(path.join(projectDir(), 'p.md'), 'p');
    await fs.writeFile(path.join(tmpBundled, 'b'), 'b');

    const res = await request(app).get('/api/snippets').query({ projectSlug: 'any' });
    expect(res.status).toBe(200);
    const names = res.body.snippets.map((s: { scope: string; name: string }) => `${s.scope}:${s.name}`);
    expect(names.sort()).toEqual(['bundled:b', 'project:p', 'user:g']);
  });

  it('GET /:scope/:name reads a snippet', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    await fs.writeFile(path.join(userDir(), 'hi.md'), 'hello');
    const res = await request(app).get('/api/snippets/user/hi');
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('hello');
    expect(res.body.absolutePath).toContain('hi.md');
  });

  it('GET /:scope/:name returns 404 for missing snippet', async () => {
    const res = await request(app).get('/api/snippets/user/missing');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_FILE_NOT_FOUND');
  });

  it('POST creates a new snippet (201)', async () => {
    const res = await request(app)
      .post('/api/snippets/user/new')
      .send({ content: 'fresh' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(await fs.readFile(path.join(userDir(), 'new.md'), 'utf-8')).toBe('fresh');
  });

  it('POST returns 409 HARNESS_FILE_EXISTS on duplicate', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    await fs.writeFile(path.join(userDir(), 'dup.md'), 'x');
    const res = await request(app)
      .post('/api/snippets/user/dup')
      .send({ content: 'y' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_FILE_EXISTS');
  });

  it('POST against bundled returns 409 HARNESS_BUNDLED_READONLY', async () => {
    const res = await request(app)
      .post('/api/snippets/bundled/foo')
      .send({ content: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_BUNDLED_READONLY');
  });

  it('PUT enforces STALE_WRITE with 409 + currentMtime detail', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    await fs.writeFile(path.join(userDir(), 's.md'), 'v1');
    const res = await request(app)
      .put('/api/snippets/user/s')
      .send({ content: 'v2', expectedMtime: '1970-01-01T00:00:00.000Z' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(typeof res.body.error.details.currentMtime).toBe('string');
  });

  it('PUT updates existing snippet content', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    await fs.writeFile(path.join(userDir(), 's.md'), 'v1');
    const stat = await fs.stat(path.join(userDir(), 's.md'));
    const res = await request(app)
      .put('/api/snippets/user/s')
      .send({ content: 'v2', expectedMtime: stat.mtime.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(await fs.readFile(path.join(userDir(), 's.md'), 'utf-8')).toBe('v2');
  });

  // RU-15.1 v2 #3 (hole 2): a same-mtime outside write (coarse-mtime volume) is
  // refused by the content version the editor read; the version travels both ways.
  it('RU-15.1 v2 #3 PUT and DELETE carrying the read version are refused after a same-mtime outside write', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    const abs = path.join(userDir(), 's.md');
    await fs.writeFile(abs, 'v1');
    const read = await request(app).get('/api/snippets/user/s');
    expect(read.body.version).toEqual(expect.any(String));

    const before = await fs.stat(abs);
    await fs.writeFile(abs, 'outside edit');
    await fs.utimes(abs, before.atime, before.mtime);
    const theirs = (await request(app).get('/api/snippets/user/s')).body.version;

    const put = await request(app)
      .put('/api/snippets/user/s')
      .send({ content: 'v2', expectedMtime: read.body.mtime, expectedVersion: read.body.version });
    expect(put.status).toBe(409);
    expect(put.body.error.details).toEqual({ currentMtime: read.body.mtime, currentVersion: theirs });

    const del = await request(app)
      .delete('/api/snippets/user/s')
      .send({ expectedMtime: read.body.mtime, expectedVersion: read.body.version });
    expect(del.status).toBe(409);
    expect(await fs.readFile(abs, 'utf-8')).toBe('outside edit');

    // "Overwrite" resends the generation the conflict reported, and goes through.
    const overwrite = await request(app)
      .put('/api/snippets/user/s')
      .send({ content: 'v2', expectedMtime: put.body.error.details.currentMtime, expectedVersion: theirs });
    expect(overwrite.status).toBe(200);
    expect(overwrite.body.version).toEqual(expect.any(String));
    expect(await fs.readFile(abs, 'utf-8')).toBe('v2');
  });

  it('DELETE removes the snippet', async () => {
    await fs.mkdir(userDir(), { recursive: true });
    await fs.writeFile(path.join(userDir(), 's.md'), 'x');
    const res = await request(app)
      .delete('/api/snippets/user/s')
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('POST /copy with conflict returns 409 HARNESS_FILE_EXISTS', async () => {
    await fs.mkdir(projectDir(), { recursive: true });
    await fs.mkdir(userDir(), { recursive: true });
    await fs.writeFile(path.join(projectDir(), 'c.md'), 'p');
    await fs.writeFile(path.join(userDir(), 'c.md'), 'u');
    const res = await request(app)
      .post('/api/snippets/copy')
      .send({
        sourceScope: 'project',
        sourceName: 'c',
        sourceProjectSlug: 'any',
        targetScope: 'user',
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_FILE_EXISTS');
  });

  // RU-10.2.2 v2 verify22 new-A: the 100KB cap is refused as a size refusal — its own
  // code, 413, a snippet size message and the cap — never as a YAML/JSONC parse failure.
  it('a snippet over 100KB is refused as too large (create, update, read, copy) — 413', async () => {
    const big = 'a'.repeat(102_401);
    const expectTooLarge = (res: request.Response) => {
      expect(res.status).toBe(413);
      expect(res.body.error).toEqual({
        code: 'HARNESS_FILE_TOO_LARGE',
        message: 'harness.snippets.error.tooLarge',
        details: { limitBytes: 102_400 },
      });
    };
    expectTooLarge(await request(app).post('/api/snippets/user/big').send({ content: big }));
    expectTooLarge(await request(app).put('/api/snippets/user/big').send({ content: big }));
    await expect(fs.stat(path.join(userDir(), 'big.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.mkdir(projectDir(), { recursive: true });
    await fs.writeFile(path.join(projectDir(), 'huge.md'), big);
    expectTooLarge(await request(app).get('/api/snippets/project/huge').query({ projectSlug: 'any' }));
    expectTooLarge(await request(app).post('/api/snippets/copy').send({
      sourceScope: 'project',
      sourceName: 'huge',
      sourceProjectSlug: 'any',
      targetScope: 'user',
    }));
  });

  it('POST /copy bundled→project succeeds (one-way clone)', async () => {
    await fs.writeFile(path.join(tmpBundled, 'std'), 'bundled body');
    const res = await request(app)
      .post('/api/snippets/copy')
      .send({
        sourceScope: 'bundled',
        sourceName: 'std',
        targetScope: 'project',
        targetProjectSlug: 'any',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(await fs.readFile(path.join(projectDir(), 'std.md'), 'utf-8')).toBe('bundled body');
  });

  it('rejects names with disallowed characters via NAME_RE (403)', async () => {
    // `+` is not in the NAME_RE char class. URL-encoded so the `+` survives
    // form-encoding decoding (where `+` would otherwise become a space).
    const res = await request(app).get('/api/snippets/user/foo%2Bbar');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_PATH_DENIED');
  });

  // ---- Story 55.2: POST /resolve — generation-time expansion for the loop cards ----

  describe('POST /resolve', () => {
    it('expands through the single resolver: precedence, args, multi-prompt split', async () => {
      await fs.mkdir(projectDir(), { recursive: true });
      await fs.writeFile(
        path.join(projectDir(), 'loop.md'),
        'first {arg1}\n---\nsecond prompt',
      );
      const res = await request(app)
        .post('/api/snippets/resolve')
        .send({ projectSlug: 'any', text: '%loop hello' });
      expect(res.status).toBe(200);
      expect(res.body.prompts).toEqual(['first hello', 'second prompt']);
    });

    it('returns a DEFINED 404 for a missing snippet (no silent empty expansion)', async () => {
      const res = await request(app)
        .post('/api/snippets/resolve')
        .send({ projectSlug: 'any', text: '%nope' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('SNIPPET_NOT_FOUND');
    });

    it('rejects a non-snippet reference as a parse error (400)', async () => {
      const res = await request(app)
        .post('/api/snippets/resolve')
        .send({ projectSlug: 'any', text: 'not a snippet ref' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('SNIPPET_PARSE_ERROR');
    });

    it('returns 404 PROJECT_NOT_FOUND for an unknown project', async () => {
      mockResolve.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'PROJECT_NOT_FOUND' }));
      const res = await request(app)
        .post('/api/snippets/resolve')
        .send({ projectSlug: 'ghost', text: '%loop' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('validates the body (400 INVALID_REQUEST)', async () => {
      const res = await request(app).post('/api/snippets/resolve').send({ projectSlug: 'any' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });
  });
});
