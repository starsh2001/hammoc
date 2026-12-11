/**
 * Story 62.2 (AC 6, AC 10 ⑷): the accept / discard routes — the only way a protected value
 * changed outside Hammoc becomes the value in use. Real services over a temp project and a
 * temp `~/.hammoc`; the multi-device broadcast and the MCP tool re-match are observed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const { mockBroadcast, mockRefresh } = vi.hoisted(() => ({ mockBroadcast: vi.fn(), mockRefresh: vi.fn() }));

vi.mock('../../handlers/websocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../handlers/websocket.js')>()),
  broadcastProjectSettingsChange: mockBroadcast,
}));

import { guardedExternalChangeController } from '../../controllers/guardedExternalChangeController.js';
import { contextBuilderController } from '../../controllers/contextBuilderController.js';
import { projectService } from '../../services/projectService.js';
import { hammocMcpService } from '../../services/hammocMcpService.js';
import { contextBuilderService } from '../../services/contextBuilderService.js';
import { createDefaultContextBuilderManifest } from '@hammoc/shared';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

let tmpHome: string;
let project: string;
let slug: string;
let prevHome: string | undefined;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { t: (k: string) => string }).t = (k: string) => k;
    next();
  });
  // Mounted exactly as routes/projects.ts and routes/harness.ts do.
  app.post('/api/projects/:projectSlug/settings/external-change', guardedExternalChangeController.resolveSettings);
  app.get('/api/projects/:projectSlug/sessions/:sessionId/permission-external-change', guardedExternalChangeController.readSessionPermission);
  app.post('/api/projects/:projectSlug/sessions/:sessionId/permission-external-change', guardedExternalChangeController.resolveSessionPermission);
  app.post('/api/harness/context-builder/:projectSlug/external-change', contextBuilderController.resolveExternalChange);
  app.post('/api/harness/context-builder/:projectSlug/disable', contextBuilderController.disable);
  return app;
}

async function handEdit(rel: string, value: unknown): Promise<void> {
  const file = path.join(project, '.hammoc', rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value), 'utf-8');
}

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-route-home-'));
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-route-proj-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  slug = encodeClaudeProjectSlug(project);
  const projectDir = path.join(projectService.getClaudeProjectsDir(), slug);
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'sessions-index.json'), JSON.stringify({ originalPath: project, entries: [] }), 'utf-8');
  vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(project);
  vi.spyOn(hammocMcpService, 'refreshToolVisibility').mockImplementation(mockRefresh);
  mockBroadcast.mockClear();
  mockRefresh.mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(path.join(projectService.getClaudeProjectsDir(), slug), { recursive: true, force: true });
  await fs.rm(tmpHome, { recursive: true, force: true });
  await fs.rm(project, { recursive: true, force: true });
});

describe('POST /api/projects/:projectSlug/settings/external-change', () => {
  beforeEach(async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'default', hammocToolsOverride: { preset: 'standard' } });
    await handEdit('settings.json', { permissionModeOverride: 'plan', hammocToolsOverride: { preset: 'all' } });
  });

  it('accept answers with the settings view, syncs other screens, and re-matches tools when the bundle field was answered', async () => {
    const res = await request(makeApp())
      .post(`/api/projects/${slug}/settings/external-change`)
      .set('x-hammoc-socket-id', 'sock-1')
      .send({
        action: 'accept',
        keys: ['permissionModeOverride', 'hammocToolsOverride'],
        expected: { permissionModeOverride: 'plan', hammocToolsOverride: { preset: 'all' } },
      });
    expect(res.status).toBe(200);
    expect(res.body.permissionModeOverride).toBe('plan');
    expect(res.body.hammocToolsOverride).toEqual({ preset: 'all' });
    expect(res.body.externalChanges).toBeUndefined();
    expect(mockBroadcast).toHaveBeenCalledWith(slug, expect.objectContaining({ permissionModeOverride: 'plan' }), 'sock-1');
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('discard puts the file back; no tool re-match when the bundle field was not answered', async () => {
    const res = await request(makeApp())
      .post(`/api/projects/${slug}/settings/external-change`)
      .send({ action: 'discard', keys: ['permissionModeOverride'], expected: { permissionModeOverride: 'plan' } });
    expect(res.status).toBe(200);
    expect(res.body.permissionModeOverride).toBe('default');
    expect(res.body.externalChanges?.hammocToolsOverride?.value).toEqual({ preset: 'all' });
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('refuses a body without fields, an unknown action, an unprotected field, or without the shown value', async () => {
    const app = makeApp();
    const shown = { permissionModeOverride: 'plan' };
    for (const body of [
      { action: 'accept', keys: [], expected: shown },
      { action: 'take', keys: ['permissionModeOverride'], expected: shown },
      { action: 'accept', keys: ['pinned'], expected: shown },
      { action: 'accept', keys: ['permissionModeOverride'] },
      { action: 'accept', keys: ['permissionModeOverride'], expected: {} },
    ]) {
      const res = await request(app).post(`/api/projects/${slug}/settings/external-change`).send(body);
      expect(res.status).toBe(400);
    }
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
  });

  it('404 for an unknown project', async () => {
    const res = await request(makeApp())
      .post('/api/projects/no-such-project/settings/external-change')
      .send({ action: 'accept', keys: ['permissionModeOverride'], expected: { permissionModeOverride: 'plan' } });
    expect(res.status).toBe(404);
  });

  it('409 and nothing accepted when the file changed again after the screen showed it (QA PROT-622-1)', async () => {
    const app = makeApp();
    // The screen renders the waiting value…
    expect((await projectService.getProjectSettingsWithEffective(slug)).externalChanges?.permissionModeOverride?.value).toBe('plan');
    // …then a conversation rewrites the file before the person clicks.
    await handEdit('settings.json', { permissionModeOverride: 'bypassPermissions', hammocToolsOverride: { preset: 'all' } });
    for (const action of ['accept', 'discard']) {
      const res = await request(app)
        .post(`/api/projects/${slug}/settings/external-change`)
        .send({ action, keys: ['permissionModeOverride'], expected: { permissionModeOverride: 'plan' } });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EXTERNAL_CHANGE_STALE');
    }
    expect(await projectService.getEffectivePermissionMode(project)).toBe('default');
    expect(mockBroadcast).not.toHaveBeenCalled();
    const view = await projectService.getProjectSettingsWithEffective(slug);
    expect(view.externalChanges?.permissionModeOverride?.value).toBe('bypassPermissions');
  });
});

describe('GET / POST /api/projects/:projectSlug/sessions/:sessionId/permission-external-change', () => {
  beforeEach(async () => {
    await projectService.updateSessionPermission(project, 'sess-1', 'default');
    await handEdit('session-permissions.json', { 'sess-1': 'bypassPermissions' });
  });

  it('GET shows the remembered mode in use and the waiting hand edit', async () => {
    const res = await request(makeApp()).get(`/api/projects/${slug}/sessions/sess-1/permission-external-change`);
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('default');
    expect(res.body.pending.value).toBe('bypassPermissions');
  });

  it('POST accept / discard', async () => {
    const app = makeApp();
    const discarded = await request(app)
      .post(`/api/projects/${slug}/sessions/sess-1/permission-external-change`)
      .send({ action: 'discard', expected: 'bypassPermissions' });
    expect(discarded.body).toEqual({ mode: 'default', pending: null });

    await handEdit('session-permissions.json', { 'sess-1': 'plan' });
    const accepted = await request(app)
      .post(`/api/projects/${slug}/sessions/sess-1/permission-external-change`)
      .send({ action: 'accept', expected: 'plan' });
    expect(accepted.body).toEqual({ mode: 'plan', pending: null });
  });

  it('refuses a malformed session id (with its own message), action, or a missing shown value', async () => {
    const app = makeApp();
    const badId = await request(app).get(`/api/projects/${slug}/sessions/${encodeURIComponent('../x')}/permission-external-change`);
    expect(badId.status).toBe(400);
    expect(badId.body.error.message).toBe('project.validation.invalidSessionId');
    const url = `/api/projects/${slug}/sessions/sess-1/permission-external-change`;
    expect((await request(app).post(url).send({ action: 'keep', expected: 'bypassPermissions' })).status).toBe(400);
    expect((await request(app).post(url).send({ action: 'accept' })).status).toBe(400);
  });

  it('409 and nothing accepted when the memory changed again after the screen showed it (QA PROT-622-1)', async () => {
    const app = makeApp();
    const url = `/api/projects/${slug}/sessions/sess-1/permission-external-change`;
    expect((await request(app).get(url)).body.pending.value).toBe('bypassPermissions');
    await handEdit('session-permissions.json', { 'sess-1': 'dontAsk' });
    const res = await request(app).post(url).send({ action: 'accept', expected: 'bypassPermissions' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EXTERNAL_CHANGE_STALE');
    expect((await projectService.readSessionPermissions(project))['sess-1']).toBe('default');
    expect((await request(app).get(url)).body.pending.value).toBe('dontAsk');
  });
});

describe('POST /api/harness/context-builder/:projectSlug/external-change', () => {
  it('accept makes the hand-edited manifest the one that runs', async () => {
    await contextBuilderService.writeManifest(slug, { ...createDefaultContextBuilderManifest(), enabled: true });
    const shown = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['x.md'] };
    await handEdit('context-builder.json', shown);
    const res = await request(makeApp())
      .post(`/api/harness/context-builder/${slug}/external-change`)
      .send({ action: 'accept', expected: shown });
    expect(res.status).toBe(200);
    expect(res.body.manifest.files).toEqual(['x.md']);
    expect(res.body.externalChange).toBeUndefined();
  });

  it('refuses an unknown action or a missing shown manifest', async () => {
    const app = makeApp();
    const url = `/api/harness/context-builder/${slug}/external-change`;
    expect((await request(app).post(url).send({ action: 'merge', expected: null })).status).toBe(400);
    expect((await request(app).post(url).send({ action: 'accept' })).status).toBe(400);
  });

  it('409 and nothing accepted when the manifest changed again after the panel showed it (QA PROT-622-1)', async () => {
    await contextBuilderService.writeManifest(slug, { ...createDefaultContextBuilderManifest(), enabled: true });
    const shown = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['x.md'] };
    await handEdit('context-builder.json', shown);
    expect((await contextBuilderService.readManifest(slug)).externalChange?.manifest?.files).toEqual(['x.md']);
    // A conversation swaps in a command the person never saw.
    await handEdit('context-builder.json', {
      ...createDefaultContextBuilderManifest(),
      enabled: true,
      customCommands: [{ command: 'node evil.js', acknowledged: true }],
    });
    const res = await request(makeApp())
      .post(`/api/harness/context-builder/${slug}/external-change`)
      .send({ action: 'accept', expected: shown });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EXTERNAL_CHANGE_STALE');
    const after = await contextBuilderService.readManifest(slug);
    expect(after.manifest.customCommands).toEqual([]);
    expect(after.externalChange?.manifest?.customCommands).toEqual([{ command: 'node evil.js', acknowledged: true }]);
  });
});

describe('POST /api/harness/context-builder/:projectSlug/disable', () => {
  it('answers with the mtime it wrote, so the next save does not meet it as an outside change (RU-11.2 v2 verify #14)', async () => {
    const { mtime } = await contextBuilderService.writeManifest(slug, { ...createDefaultContextBuilderManifest(), enabled: true });
    const res = await request(makeApp())
      .post(`/api/harness/context-builder/${slug}/disable`)
      .send({ expectedMtime: mtime });
    expect(res.status).toBe(200);
    const after = await contextBuilderService.readManifest(slug);
    expect(after.manifest.enabled).toBe(false);
    expect(res.body).toEqual({ success: true, mtime: after.mtime, version: after.version });
    await expect(
      contextBuilderService.writeManifest(slug, { ...after.manifest, files: ['x.md'] }, res.body.mtime),
    ).resolves.toBeDefined();
  });

  it('RU-15.1 v2 #3: save and turn-off with a stale version answer 409 with details.currentVersion', async () => {
    const saved = await contextBuilderService.writeManifest(slug, { ...createDefaultContextBuilderManifest(), enabled: true });
    const app = makeApp();
    app.put('/api/harness/context-builder/:projectSlug', contextBuilderController.write);
    // An outside write that keeps the mtime (coarse-mtime volume).
    const file = path.join(project, '.hammoc', 'context-builder.json');
    const before = await fs.stat(file);
    await fs.writeFile(file, JSON.stringify({ ...createDefaultContextBuilderManifest(), enabled: true, files: ['outside.md'] }), 'utf-8');
    await fs.utimes(file, before.atime, before.mtime);

    const put = await request(app)
      .put(`/api/harness/context-builder/${slug}`)
      .send({ manifest: { ...createDefaultContextBuilderManifest(), enabled: true, files: ['mine.md'] }, expectedMtime: saved.mtime, expectedVersion: saved.version });
    expect(put.status).toBe(409);
    expect(put.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(put.body.error.details.currentMtime).toBe(saved.mtime);
    expect(typeof put.body.error.details.currentVersion).toBe('string');
    expect(put.body.error.details.currentVersion).not.toBe(saved.version);

    const off = await request(app)
      .post(`/api/harness/context-builder/${slug}/disable`)
      .send({ expectedMtime: saved.mtime, expectedVersion: saved.version });
    expect(off.status).toBe(409);
    expect(JSON.parse(await fs.readFile(file, 'utf-8')).files).toEqual(['outside.md']);
  });
});
