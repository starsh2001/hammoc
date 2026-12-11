/**
 * RU-15.1 v2 #3: supertest integration for /api/harness/bmad-config routes —
 * the content version beside the mtime on GET / PATCH / PUT raw, so a
 * same-mtime external write (coarse-mtime volume) is refused instead of
 * overwritten, and callers without a version keep the mtime comparison.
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

const CONFIG = 'devStoryLocation: docs/stories\nslashPrefix: BMad\n';
const EXTERNAL = 'devStoryLocation: docs/stories\nslashPrefix: External\n';

describe('BMad core-config routes (RU-15.1 v2 #3, supertest)', () => {
  let app: express.Application;
  let tmpProject: string;
  let configPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'bmadcfg-route-'));
    await fs.mkdir(path.join(tmpProject, '.bmad-core'), { recursive: true });
    configPath = path.join(tmpProject, '.bmad-core', 'core-config.yaml');
    await fs.writeFile(configPath, CONFIG, 'utf-8');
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
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  /** GET, then an external write that keeps the mtime (the coarse clock shows the same tick). */
  async function readThenExternalWrite(): Promise<{ mtime: string; version: string }> {
    const read = await request(app).get('/api/harness/bmad-config/proj');
    expect(read.status).toBe(200);
    expect(typeof read.body.version).toBe('string');
    const before = await fs.stat(configPath);
    await fs.writeFile(configPath, EXTERNAL, 'utf-8');
    await fs.utimes(configPath, before.atime, new Date(read.body.mtime));
    return { mtime: read.body.mtime, version: read.body.version };
  }

  it('RU-15.1 v2 #3: PATCH with the read version is refused (409, currentVersion) after a same-mtime external write', async () => {
    const read = await readThenExternalWrite();
    const res = await request(app)
      .patch('/api/harness/bmad-config/proj')
      .send({ ops: [{ path: ['devStoryLocation'], value: 'docs/x' }], expectedMtime: read.mtime, expectedVersion: read.version });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(res.body.error.details.currentMtime).toBe(read.mtime);
    expect(typeof res.body.error.details.currentVersion).toBe('string');
    expect(res.body.error.details.currentVersion).not.toBe(read.version);
    expect(await fs.readFile(configPath, 'utf-8')).toBe(EXTERNAL);
  });

  it('RU-15.1 v2 #3: PUT raw with the read version is refused after a same-mtime external write; overwrite resends both', async () => {
    const read = await readThenExternalWrite();
    const stale = await request(app)
      .put('/api/harness/bmad-config/proj/raw')
      .send({ content: 'slashPrefix: Raw\n', expectedMtime: read.mtime, expectedVersion: read.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.currentMtime).toBe(read.mtime);
    expect(await fs.readFile(configPath, 'utf-8')).toBe(EXTERNAL);

    const over = await request(app)
      .put('/api/harness/bmad-config/proj/raw')
      .send({
        content: 'slashPrefix: Raw\n',
        expectedMtime: stale.body.error.details.currentMtime,
        expectedVersion: stale.body.error.details.currentVersion,
      });
    expect(over.status).toBe(200);
    expect(typeof over.body.version).toBe('string');
    expect(await fs.readFile(configPath, 'utf-8')).toBe('slashPrefix: Raw\n');
  });

  it('RU-15.1 v2 #3: a caller without a version keeps the mtime comparison', async () => {
    const read = await request(app).get('/api/harness/bmad-config/proj');
    const ok = await request(app)
      .patch('/api/harness/bmad-config/proj')
      .send({ ops: [{ path: ['slashPrefix'], value: 'X' }], expectedMtime: read.body.mtime });
    expect(ok.status).toBe(200);
    const stale = await request(app)
      .put('/api/harness/bmad-config/proj/raw')
      .send({ content: 'slashPrefix: Y\n', expectedMtime: '1999-01-01T00:00:00.000Z' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('HARNESS_STALE_WRITE');
  });
});
