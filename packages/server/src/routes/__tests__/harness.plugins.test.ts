/**
 * Story 28.1: supertest integration for /api/harness/plugins routes.
 * Covers the 200 / 404 / 403 / 409 response envelopes.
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
const MARKET = 'claude-plugins-official';
const SAMPLE_PROJECT_PATH = 'C:\\work\\my-app';

async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf-8');
}

async function writeBundle(root: string, manifestName: string): Promise<void> {
  await fs.mkdir(root, { recursive: true });
  await writeJson(path.join(root, '.claude-plugin', 'plugin.json'), { name: manifestName });
}

async function writeSampleCatalog(tmpHome: string): Promise<void> {
  const paths = {
    frontend: path.join(tmpHome, 'plugins', 'cache', MARKET, 'frontend-design', 'aa296ec'),
    context7: path.join(tmpHome, 'plugins', 'cache', MARKET, 'context7', 'aaa1111'),
  };
  await writeJson(path.join(tmpHome, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      [`frontend-design@${MARKET}`]: [{
        scope: 'project', installPath: paths.frontend, version: 'aa296ec',
        gitCommitSha: 'aa296ec81e8c', installedAt: '2026-04-01T00:00:00Z',
        lastUpdated: '2026-04-01T00:00:00Z', projectPath: SAMPLE_PROJECT_PATH,
      }],
      [`context7@${MARKET}`]: [{
        scope: 'user', installPath: paths.context7, version: 'aaa1111',
        gitCommitSha: 'aaa1111aaaa', installedAt: '2026-04-01T00:00:00Z',
        lastUpdated: '2026-04-01T00:00:00Z',
      }],
    },
  });
  await writeBundle(paths.frontend, 'frontend-design');
  await writeBundle(paths.context7, 'context7');
}

describe('Harness plugin routes (supertest)', () => {
  let app: express.Application;
  let tmpHome: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-plugin-home-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    mockResolve.mockResolvedValue(SAMPLE_PROJECT_PATH);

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
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('GET /plugins returns HarnessPluginListResponse schema', async () => {
    await writeSampleCatalog(tmpHome);
    await writeJson(path.join(tmpHome, 'settings.json'), {
      enabledPlugins: { [`context7@${MARKET}`]: true },
    });

    const res = await request(app).get('/api/harness/plugins');
    expect(res.status).toBe(200);
    expect(res.body.enabledPluginsFormat).toBe('object');
    expect(Array.isArray(res.body.cards)).toBe(true);
    expect(res.body.cards.length).toBe(2);
    const enabled = res.body.cards.find((c: { name: string }) => c.name === 'context7');
    expect(enabled.enabled).toBe(true);
  });

  it('POST /plugins/toggle returns success envelope', async () => {
    await writeSampleCatalog(tmpHome);
    await writeJson(path.join(tmpHome, 'settings.json'), { enabledPlugins: {} });

    const res = await request(app)
      .post('/api/harness/plugins/toggle')
      .send({ key: `context7@${MARKET}`, enabled: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.appliedFormat).toBe('object');
    expect(typeof res.body.mtime).toBe('string');
  });

  it('POST /plugins/toggle → 404 for unknown key', async () => {
    await writeSampleCatalog(tmpHome);
    await writeJson(path.join(tmpHome, 'settings.json'), { enabledPlugins: {} });

    const res = await request(app)
      .post('/api/harness/plugins/toggle')
      .send({ key: `ghost@${MARKET}`, enabled: true });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_PLUGIN_NOT_FOUND');
  });

  it('POST /plugins/toggle → 403 on scope mismatch', async () => {
    await writeSampleCatalog(tmpHome);
    await writeJson(path.join(tmpHome, 'settings.json'), { enabledPlugins: {} });
    mockResolve.mockResolvedValue('D:\\other-project');

    const res = await request(app)
      .post('/api/harness/plugins/toggle')
      .query({ projectSlug: 'other' })
      .send({ key: `frontend-design@${MARKET}`, enabled: true });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_PLUGIN_SCOPE_DENIED');
  });

  it('POST /plugins/toggle → 409 on STALE_WRITE with details.currentMtime', async () => {
    await writeSampleCatalog(tmpHome);
    await writeJson(path.join(tmpHome, 'settings.json'), { enabledPlugins: {} });

    const res = await request(app)
      .post('/api/harness/plugins/toggle')
      .send({
        key: `context7@${MARKET}`,
        enabled: true,
        expectedMtime: '1999-01-01T00:00:00.000Z',
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(typeof res.body.error.details.currentMtime).toBe('string');
  });

  it('RU-10.1.2 v2 verify25 #32: a card the local settings decide toggles through the route, off and back on', async () => {
    await writeSampleCatalog(tmpHome);
    await writeJson(path.join(tmpHome, 'settings.json'), { enabledPlugins: { [`context7@${MARKET}`]: true } });
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-plugin-project-'));
    try {
      mockResolve.mockResolvedValue(project);
      const local = path.join(project, '.claude', 'settings.local.json');
      await writeJson(local, { enabledPlugins: { [`context7@${MARKET}`]: true } });
      const localCard = async () => {
        const list = await request(app).get('/api/harness/plugins').query({ projectSlug: 'p' });
        expect(list.status).toBe(200);
        return list.body.cards.find((c: { key: string }) => c.key === `context7@${MARKET}`);
      };

      // The request the panel sends: the card's own key, mtime, version and layer.
      const on = await localCard();
      expect(on).toMatchObject({ enabled: true, settingsScope: 'local' });
      const off = await request(app)
        .post('/api/harness/plugins/toggle')
        .query({ projectSlug: 'p' })
        .send({ key: on.key, enabled: false, expectedMtime: on.settingsMtime, expectedVersion: on.settingsVersion, settingsScope: on.settingsScope });
      expect(off.status).toBe(200);
      // The user file still turns it on, so the local file says false.
      expect(JSON.parse(await fs.readFile(local, 'utf-8')).enabledPlugins).toEqual({ [`context7@${MARKET}`]: false });

      const offCard = await localCard();
      expect(offCard).toMatchObject({ enabled: false, settingsScope: 'local' });
      const back = await request(app)
        .post('/api/harness/plugins/toggle')
        .query({ projectSlug: 'p' })
        .send({ key: offCard.key, enabled: true, expectedMtime: offCard.settingsMtime, expectedVersion: offCard.settingsVersion, settingsScope: offCard.settingsScope });
      expect(back.status).toBe(200);
      expect(JSON.parse(await fs.readFile(local, 'utf-8')).enabledPlugins).toEqual({ [`context7@${MARKET}`]: true });
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it('RU-15.1 v2 #3: GET carries settingsVersion; a toggle with a stale version answers 409 with details.currentVersion', async () => {
    await writeSampleCatalog(tmpHome);
    const settings = path.join(tmpHome, 'settings.json');
    await writeJson(settings, { enabledPlugins: {} });
    const list = await request(app).get('/api/harness/plugins');
    const card = list.body.cards.find((c: { key: string }) => c.key === `context7@${MARKET}`);
    expect(typeof card.settingsVersion).toBe('string');

    // An outside write that keeps the mtime (coarse-mtime volume).
    const before = await fs.stat(settings);
    await writeJson(settings, { enabledPlugins: {}, model: 'opus' });
    await fs.utimes(settings, before.atime, before.mtime);

    const res = await request(app)
      .post('/api/harness/plugins/toggle')
      .send({ key: `context7@${MARKET}`, enabled: true, expectedMtime: card.settingsMtime, expectedVersion: card.settingsVersion });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(res.body.error.details.currentMtime).toBe(card.settingsMtime);
    expect(typeof res.body.error.details.currentVersion).toBe('string');
    expect(JSON.parse(await fs.readFile(settings, 'utf-8'))).toEqual({ enabledPlugins: {}, model: 'opus' });
  });
});
