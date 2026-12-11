/**
 * RU-10.2.1 v2 #17 regressions: every bundle error a user can reach is worded
 * in the request's language. The client shows the server's `message` as-is in
 * the import / export dialogs, so an English constant here meant English text
 * on a Korean screen. Runs the real i18n middleware against the real server
 * locales; only the user preference read is stubbed so Accept-Language wins.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import JSZip from 'jszip';
import { SUPPORTED_LANGUAGES, type BundleManifest } from '@hammoc/shared';

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    readPreferences: vi.fn().mockResolvedValue({ language: null }),
  },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import harnessRoutes from '../../routes/harness.js';
import { i18nMiddleware, invalidateI18nCache } from '../../middleware/i18n.js';
import { projectService } from '../../services/projectService.js';
import { harnessPluginService } from '../../services/harnessPluginService.js';
import { harnessBundleService } from '../../services/harnessBundleService.js';

const LOCALES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'locales');

async function bundleErrors(lang: string): Promise<Record<string, string>> {
  const raw = JSON.parse(await fs.readFile(path.join(LOCALES_DIR, lang, 'server.json'), 'utf-8'));
  return raw.harness.bundle.error;
}

describe('harnessBundleController — RU-10.2.1 v2 #17 localized errors', () => {
  let app: express.Application;
  let tmpProject: string;
  let tmpHome: string;
  let ko: Record<string, string>;
  let en: Record<string, string>;

  beforeEach(async () => {
    invalidateI18nCache();
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'bundle-i18n-proj-'));
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bundle-i18n-home-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    vi.spyOn(harnessPluginService, 'listCards').mockResolvedValue({
      cards: [],
      enabledPluginsFormat: 'object',
      settingsMtime: '',
    });
    app = express();
    app.use(express.json());
    app.use(i18nMiddleware);
    app.use('/api/harness', harnessRoutes);
    ko = await bundleErrors('ko');
    en = await bundleErrors('en');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('every supported language carries the same non-empty bundle error keys', async () => {
    const keys = Object.keys(en).sort();
    expect(keys.length).toBeGreaterThan(0);
    for (const lang of SUPPORTED_LANGUAGES) {
      const table = await bundleErrors(lang);
      expect(Object.keys(table).sort(), lang).toEqual(keys);
      for (const key of keys) expect(table[key], `${lang}.${key}`).toMatch(/\S/);
    }
  });

  it('apply with an expired token answers in the request language and keeps the code', async () => {
    const body = { projectSlug: 'p', bundleToken: '00000000-0000-0000-0000-000000000000', itemActions: {} };
    const resKo = await request(app)
      .post('/api/harness/bundle/import/apply')
      .set('Accept-Language', 'ko')
      .send(body);
    expect(resKo.status).toBe(404);
    expect(resKo.body.error).toEqual({ code: 'HARNESS_BUNDLE_TOKEN_NOT_FOUND', message: ko.tokenNotFound });

    const resEn = await request(app)
      .post('/api/harness/bundle/import/apply')
      .set('Accept-Language', 'en')
      .send(body);
    expect(resEn.status).toBe(404);
    expect(resEn.body.error.message).toBe(en.tokenNotFound);
    expect(en.tokenNotFound).not.toBe(ko.tokenNotFound);
  });

  it('an export failure is worded in Korean and keeps the internal cause in details', async () => {
    vi.spyOn(harnessBundleService, 'export').mockRejectedValue(new Error('disk on fire'));
    const res = await request(app)
      .post('/api/harness/bundle/export')
      .set('Accept-Language', 'ko')
      .send({ projectSlug: 'p', includes: ['claude-md'], secretsPolicy: 'excluded' });
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({
      code: 'HARNESS_BUNDLE_EXPORT_ERROR',
      message: ko.exportFailed,
      details: { cause: 'disk on fire' },
    });
  });

  it('a plugin dependency failure is worded in Korean', async () => {
    vi.spyOn(harnessBundleService, 'collectPluginDependencies').mockRejectedValue(new Error('boom'));
    const res = await request(app)
      .get('/api/harness/bundle/plugin-deps')
      .query({ projectSlug: 'p' })
      .set('Accept-Language', 'ko');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('HARNESS_BUNDLE_PLUGIN_DEPS_ERROR');
    expect(res.body.error.message).toBe(ko.pluginDepsFailed);
  });

  it('an apply into a settings file that is not JSONC names the file in Korean', async () => {
    await fs.writeFile(path.join(tmpProject, '.mcp.json'), '{ "mcpServers": { "old": ');
    const manifest: BundleManifest = {
      bundleVersion: 1,
      hammocVersion: '0.0.0',
      claudeCodeSpecVersion: null,
      createdAt: new Date().toISOString(),
      sourceProjectSlug: 'src',
      includes: ['mcp'],
      secretsPolicy: 'excluded',
      pluginDependencies: [],
      items: [{ domain: 'mcp', identity: 'neu', relativePath: '.mcp.json', sourceShareScope: 'shared' }],
    };
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify(manifest));
    zip.file('.mcp.json', JSON.stringify({ mcpServers: { neu: { command: 'x' } } }));
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    const preview = await request(app)
      .post('/api/harness/bundle/import/preview')
      .set('Accept-Language', 'ko')
      .field('projectSlug', 'p')
      .attach('file', buf, 'bundle.zip');
    expect(preview.status).toBe(200);

    const res = await request(app)
      .post('/api/harness/bundle/import/apply')
      .set('Accept-Language', 'ko')
      .send({ projectSlug: 'p', bundleToken: preview.body.bundleToken, itemActions: { 'mcp:neu': 'overwrite' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({
      code: 'HARNESS_PARSE_ERROR',
      message: ko.settingsParse.replace('{{file}}', '.mcp.json'),
      details: { fileName: '.mcp.json' },
    });
  });

  it('a stale apply names the changed file in Korean', async () => {
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), '# memory\n');
    const exp = await harnessBundleService.export({ projectSlug: 'p', includes: ['claude-md'], secretsPolicy: 'excluded' });
    const preview = await request(app)
      .post('/api/harness/bundle/import/preview')
      .set('Accept-Language', 'ko')
      .field('projectSlug', 'p')
      .attach('file', exp.zipBuffer, 'bundle.zip');
    expect(preview.status).toBe(200);
    await fs.writeFile(path.join(tmpProject, 'CLAUDE.md'), '# changed meanwhile\n');

    const res = await request(app)
      .post('/api/harness/bundle/import/apply')
      .set('Accept-Language', 'ko')
      .send({ projectSlug: 'p', bundleToken: preview.body.bundleToken, itemActions: { 'claude-md:CLAUDE.md': 'overwrite' } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_BUNDLE_STALE');
    expect(res.body.error.message).toBe(ko.stale.replace('{{path}}', res.body.error.details.relativePath));
  });
});
