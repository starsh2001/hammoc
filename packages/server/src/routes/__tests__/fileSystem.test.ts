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

describe('file system routes — BS-48 raw file ranges and media types', () => {
  let app: express.Application;
  let tmpProject: string;
  const bytes = Buffer.from('0123456789');

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-route-raw-'));
    await fs.writeFile(path.join(tmpProject, 'clip.mp4'), bytes);
    await fs.writeFile(path.join(tmpProject, 'song.mp3'), bytes);
    await fs.writeFile(path.join(tmpProject, 'empty.wav'), '');
    mockResolve.mockResolvedValue(tmpProject);
    app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      next();
    });
    app.use('/api/projects', fileSystemRoutes);
  });

  afterEach(async () => {
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  const raw = (file: string) => `/api/projects/proj/fs/raw?path=${file}`;
  const body = (res: request.Response) => Buffer.from(res.body as Buffer).toString();
  const binary = (req: request.Test) =>
    req.buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

  it('labels media with its audio/video type and announces byte ranges on a full answer', async () => {
    const video = await binary(request(app).get(raw('clip.mp4')));
    expect(video.status).toBe(200);
    expect(video.headers['content-type']).toBe('video/mp4');
    expect(video.headers['accept-ranges']).toBe('bytes');
    expect(video.headers['content-length']).toBe('10');
    expect(body(video)).toBe('0123456789');

    const audio = await binary(request(app).get(raw('song.mp3')));
    expect(audio.headers['content-type']).toBe('audio/mpeg');
  });

  it.each([
    ['bytes=2-5', '2-5', '2345'],
    ['bytes=7-', '7-9', '789'],
    ['bytes=-3', '7-9', '789'],
    ['bytes=8-100', '8-9', '89'],
  ])('answers a single range %s with 206 and just those bytes', async (header, span, expected) => {
    const res = await binary(request(app).get(raw('clip.mp4')).set('Range', header));
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes ${span}/10`);
    expect(res.headers['content-length']).toBe(String(expected.length));
    expect(body(res)).toBe(expected);
  });

  it('refuses a range past the end with 416 and the full size', async () => {
    const res = await request(app).get(raw('clip.mp4')).set('Range', 'bytes=20-30');
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */10');
  });

  it.each(['bytes=0-1,5-6', 'chars=0-3', 'nonsense'])('ignores a %s header and sends the whole file', async (header) => {
    const res = await binary(request(app).get(raw('clip.mp4')).set('Range', header));
    expect(res.status).toBe(200);
    expect(res.headers['content-range']).toBeUndefined();
    expect(body(res)).toBe('0123456789');
  });

  it('locates a link path: relative, absolute, home, missing; refuses a network share', async () => {
    await fs.mkdir(path.join(tmpProject, 'media'));
    const loc = (p: string) => request(app).get(`/api/projects/proj/fs/locate?path=${encodeURIComponent(p)}`);

    const folder = await loc('media');
    expect(folder.body).toEqual({ kind: 'directory', path: path.join(tmpProject, 'media') });
    expect((await loc('clip.mp4')).body.kind).toBe('file');
    expect((await loc(path.join(tmpProject, 'clip.mp4'))).body).toEqual({ kind: 'file', path: path.join(tmpProject, 'clip.mp4') });
    expect((await loc('nope/x.md')).body).toEqual({ kind: 'missing', path: path.join(tmpProject, 'nope', 'x.md') });
    // A case-insensitive disk (Windows, macOS) answers with its own spelling of the entry.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      expect((await loc('MEDIA')).body).toEqual({ kind: 'directory', path: path.join(tmpProject, 'media') });
    }
    expect((await loc('~')).body.kind).toBe('directory');
    expect((await loc('~')).body.path.toLowerCase()).toBe(path.resolve(os.homedir()).toLowerCase());
    expect((await loc('~/')).body.path.toLowerCase()).toBe(path.resolve(os.homedir()).toLowerCase());
    expect((await loc('\\\\server\\share\\a.ts')).status).toBe(403);
    expect((await loc('//server/share/a.ts')).status).toBe(403);
    expect((await request(app).get('/api/projects/proj/fs/locate')).status).toBe(400);
  });

  it('sends an empty file whole whatever range is asked', async () => {
    const res = await binary(request(app).get(raw('empty.wav')).set('Range', 'bytes=0-'));
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe('0');
  });
});
