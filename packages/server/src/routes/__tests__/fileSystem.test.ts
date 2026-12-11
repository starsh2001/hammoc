/**
 * File system routes — supertest over a real temp project.
 * RU-15.1 v2 #3 (hole 2): the editor's read returns the content version and
 * the save carries it back, so a same-mtime external write is refused.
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

import fileSystemRoutes from '../fileSystem.js';
import { projectService } from '../../services/projectService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);

describe('file system routes — RU-15.1 v2 #3 content version guard', () => {
  let app: express.Application;
  let tmpProject: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-route-proj-'));
    await fs.writeFile(path.join(tmpProject, 'notes.md'), 'first');
    mockResolve.mockResolvedValue(tmpProject);

    app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      req.language = 'en';
      next();
    });
    app.use('/api/projects', fileSystemRoutes);
  });

  afterEach(async () => {
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  const url = (op: 'read' | 'write') => `/api/projects/proj/fs/${op}?path=notes.md`;

  it('RU-15.1 v2 #3 a save carrying the read version is refused after a same-mtime external write (409 with currentMtime and currentVersion)', async () => {
    const read = await request(app).get(url('read'));
    expect(read.status).toBe(200);
    expect(read.body.version).toEqual(expect.any(String));

    const target = path.join(tmpProject, 'notes.md');
    const before = await fs.stat(target);
    await fs.writeFile(target, 'written by another tool');
    await fs.utimes(target, before.atime, before.mtime); // the coarse clock shows the same tick

    const stale = await request(app)
      .put(url('write'))
      .send({ content: 'from the editor', expectedMtime: read.body.mtime, expectedVersion: read.body.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_WRITE');
    const now = await request(app).get(url('read'));
    expect(stale.body.error.details).toEqual({ currentMtime: read.body.mtime, currentVersion: now.body.version });
    expect(await fs.readFile(target, 'utf-8')).toBe('written by another tool');

    // "Overwrite" resends the generation the conflict reported, and goes through.
    const overwrite = await request(app)
      .put(url('write'))
      .send({
        content: 'from the editor',
        expectedMtime: stale.body.error.details.currentMtime,
        expectedVersion: stale.body.error.details.currentVersion,
      });
    expect(overwrite.status).toBe(200);
    expect(overwrite.body).toMatchObject({ success: true, version: expect.any(String) });
    expect((await request(app).get(url('read'))).body.version).toBe(overwrite.body.version);
  });

  it('RU-15.1 v2 #3 a save without a version keeps the mtime comparison, and a non-string version is refused', async () => {
    const read = await request(app).get(url('read'));
    const ok = await request(app).put(url('write')).send({ content: 'second', expectedMtime: read.body.mtime });
    expect(ok.status).toBe(200);

    const stale = await request(app).put(url('write')).send({ content: 'third', expectedMtime: '2000-01-01T00:00:00.000Z' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.currentMtime).toBe(ok.body.mtime);

    const bad = await request(app).put(url('write')).send({ content: 'third', expectedVersion: 42 });
    expect(bad.status).toBe(400);
    expect(await fs.readFile(path.join(tmpProject, 'notes.md'), 'utf-8')).toBe('second');
  });

  // RU-16 verify6 new-A (A3) — multer 2.5 decodes the `%22` a browser writes for `"` in a
  // multipart filename. The upload goes under the real name, or is refused where the server's
  // filesystem cannot hold it — never stored as a literal `a%22b.txt`.
  it('uploads a file named with a quote under its real name (refused on a Windows server)', async () => {
    const boundary = 'ru16boundary';
    const body = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a%22b.txt"\r\n`
      + `Content-Type: text/plain\r\n\r\nhello\r\n--${boundary}--\r\n`,
    );
    const res = await request(app)
      .post('/api/projects/proj/fs/upload?path=.')
      .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
      .send(body);

    const names = await fs.readdir(tmpProject);
    expect(names).not.toContain('a%22b.txt');
    if (process.platform === 'win32') {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_FILE_NAME');
    } else {
      expect(res.status).toBe(201);
      expect(names).toContain('a"b.txt');
    }
  });

  // RU-12.1.1 v2 #30 — the name refusal on save and copy answers 400, not a generic 500.
  it.runIf(process.platform === 'win32')('RU-12.1.1 v2 #30 a new file saved or copied under a name Windows tools cannot reach gets 400 INVALID_FILE_NAME', async () => {
    const save = await request(app).put('/api/projects/proj/fs/write?path=wr.').send({ content: 'x' });
    expect(save.status).toBe(400);
    expect(save.body.error).toEqual({ code: 'INVALID_FILE_NAME', message: 'fs.error.invalidFileName' });

    const copy = await request(app).post('/api/projects/proj/fs/copy?sourcePath=notes.md&destinationPath=cp.');
    expect(copy.status).toBe(400);
    expect(copy.body.error).toEqual({ code: 'INVALID_FILE_NAME', message: 'fs.error.invalidFileName' });

    expect(await fs.readdir(tmpProject)).toEqual(['notes.md']);
  });
});
