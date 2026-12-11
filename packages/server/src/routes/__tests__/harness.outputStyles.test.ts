/**
 * Story BS-27: supertest integration for /api/harness/output-styles routes.
 * Covers the 200 / 400 / 404 / 409 response envelopes.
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
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    initializationResult: async () => ({
      output_style: 'Concise',
      available_output_styles: ['default', 'Concise', 'Learning'],
    }),
    return: async () => undefined,
  })),
}));

import harnessRoutes from '../harness.js';
import { projectService } from '../../services/projectService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);

describe('Harness output style routes (supertest)', () => {
  let app: express.Application;
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-os-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-os-project-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    mockResolve.mockResolvedValue(tmpProject);
    app = express();
    app.use(express.json());
    app.use('/api/harness', harnessRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('GET /output-styles returns cards, settings and the engine value', async () => {
    await fs.writeFile(path.join(tmpHome, 'settings.json'), JSON.stringify({ outputStyle: 'Concise' }));
    const res = await request(app).get('/api/harness/output-styles').query({ projectSlug: 'p' });
    expect(res.status).toBe(200);
    expect(res.body.cards.map((c: { name: string }) => c.name)).toEqual(['default', 'Concise', 'Learning']);
    expect(res.body.configured).toEqual({ value: 'Concise', target: 'user' });
    expect(res.body.settings).toHaveLength(3);
  });

  it('GET /output-styles without projectSlug → 400', async () => {
    const res = await request(app).get('/api/harness/output-styles');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('GET /output-styles for an unknown project → 404 ROOT_MISSING', async () => {
    mockResolve.mockRejectedValueOnce(new Error('unknown slug'));
    const res = await request(app).get('/api/harness/output-styles').query({ projectSlug: 'ghost' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_ROOT_MISSING');
  });

  it('PUT /output-styles/active writes the target file', async () => {
    const res = await request(app)
      .put('/api/harness/output-styles/active')
      .query({ projectSlug: 'p' })
      .send({ target: 'local', style: 'Learning', expectedMtime: '' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, target: 'local' });
    const written = JSON.parse(await fs.readFile(path.join(tmpProject, '.claude', 'settings.local.json'), 'utf-8'));
    expect(written.outputStyle).toBe('Learning');
  });

  it('PUT /output-styles/active with a stale mtime → 409 with currentMtime', async () => {
    await fs.writeFile(path.join(tmpHome, 'settings.json'), '{}');
    const res = await request(app)
      .put('/api/harness/output-styles/active')
      .query({ projectSlug: 'p' })
      .send({ target: 'user', style: 'Concise', expectedMtime: '2000-01-01T00:00:00.000Z' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(res.body.error.details.currentMtime).not.toBe('');
  });

  // RU-15.1 v2 #3: a same-tick external write on a coarse-mtime volume keeps the mtime.
  it('RU-15.1 v2 #3: PUT /output-styles/active refuses a same-mtime external write by expectedVersion', async () => {
    const file = path.join(tmpHome, 'settings.json');
    await fs.writeFile(file, '{ "outputStyle": "Concise" }');
    const list = await request(app).get('/api/harness/output-styles').query({ projectSlug: 'p' });
    const user = list.body.settings.find((s: { target: string }) => s.target === 'user');
    expect(user.version).toMatch(/^\d+:[0-9a-f]{32}$/);
    await fs.writeFile(file, '{ "outputStyle": "Learning" }');
    await fs.utimes(file, new Date(user.mtime), new Date(user.mtime)); // the coarse clock shows the same tick
    const res = await request(app)
      .put('/api/harness/output-styles/active')
      .query({ projectSlug: 'p' })
      .send({ target: 'user', style: 'Concise', expectedMtime: user.mtime, expectedVersion: user.version });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ currentMtime: user.mtime, currentVersion: expect.stringMatching(/^\d+:/) });
    expect(res.body.error.details.currentVersion).not.toBe(user.version);
    expect(await fs.readFile(file, 'utf-8')).toBe('{ "outputStyle": "Learning" }');
  });

  it('PUT /output-styles/active rejects an unknown target → 400', async () => {
    const res = await request(app)
      .put('/api/harness/output-styles/active')
      .query({ projectSlug: 'p' })
      .send({ target: 'managed', style: 'Concise' });
    expect(res.status).toBe(400);
  });
});
