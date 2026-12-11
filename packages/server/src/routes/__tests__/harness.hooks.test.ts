/**
 * Story 28.4: supertest integration for /api/harness/hooks routes.
 * Covers the 200 / 400 / 403 / 404 / 409 envelopes for the 6 endpoint family.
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

async function writeProjectSettings(projectRoot: string, content: object): Promise<void> {
  await fs.writeFile(
    path.join(projectRoot, '.claude', 'settings.json'),
    JSON.stringify(content, null, 2),
    'utf-8',
  );
}

async function writeUserSettings(userRoot: string, content: object): Promise<void> {
  await fs.writeFile(
    path.join(userRoot, 'settings.json'),
    JSON.stringify(content, null, 2),
    'utf-8',
  );
}

describe('Harness hook routes (supertest)', () => {
  let app: express.Application;
  let userRoot: string;
  let projectRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-hook-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-hook-proj-'));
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

  it('GET /hooks returns 9-event empty map plus backupMtimeByScope', async () => {
    const res = await request(app).get('/api/harness/hooks');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.cardsByEvent).sort()).toEqual([
      'Notification',
      'PostToolUse',
      'PreCompact',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'SubagentStop',
      'UserPromptSubmit',
    ]);
    expect(res.body.backupMtimeByScope).toBeDefined();
  });

  it('GET /hooks/:event/:groupIndex/:hookIndex 200 for an existing hook', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ matcher: 'X', hooks: [{ type: 'command', command: 'echo' }] }] },
    });
    const res = await request(app)
      .get('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' });
    expect(res.status).toBe(200);
    expect(res.body.matcher).toBe('X');
    expect(res.body.config.command).toBe('echo');
  });

  it('GET on unknown event returns HARNESS_HOOK_INVALID_EVENT 400', async () => {
    const res = await request(app)
      .get('/api/harness/hooks/Bogus/0/0')
      .query({ scope: 'user' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('HARNESS_HOOK_INVALID_EVENT');
  });

  it('GET on missing index returns HARNESS_HOOK_NOT_FOUND 404', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] },
    });
    const res = await request(app)
      .get('/api/harness/hooks/Stop/9/9')
      .query({ scope: 'user' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_HOOK_NOT_FOUND');
  });

  it('POST /hooks creates a new hook and returns its coordinates', async () => {
    const res = await request(app)
      .post('/api/harness/hooks')
      .send({
        scope: 'user',
        event: 'PreToolUse',
        matcher: 'Write',
        config: { type: 'command', command: 'echo' },
      });
    expect(res.status).toBe(200);
    expect(res.body.newGroupIndex).toBe(0);
    expect(res.body.newHookIndex).toBe(0);
  });

  it('POST /hooks rejects an invalid hook config (Zod 400)', async () => {
    const res = await request(app)
      .post('/api/harness/hooks')
      .send({
        scope: 'user',
        event: 'PreToolUse',
        config: { type: 'command' },
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('RU-11.1.2 #11: POST /hooks adds a raw hook to the local file; one of config / raw is required', async () => {
    const raw = JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'b2', async: true }] });
    const res = await request(app)
      .post('/api/harness/hooks')
      .send({ scope: 'local', projectSlug: 'slug', event: 'PreToolUse', raw });
    expect(res.status).toBe(200);
    const local = JSON.parse(await fs.readFile(path.join(projectRoot, '.claude', 'settings.local.json'), 'utf-8'));
    expect(local.hooks.PreToolUse).toEqual([{ matcher: 'Write', hooks: [{ type: 'command', command: 'b2', async: true }] }]);

    const neither = await request(app).post('/api/harness/hooks').send({ scope: 'user', event: 'PreToolUse' });
    expect(neither.status).toBe(400);
    const noSlug = await request(app).post('/api/harness/hooks').send({ scope: 'local', event: 'PreToolUse', raw });
    expect(noSlug.status).toBe(400);
  });

  it('PUT /hooks/:event/:gi/:hi updates the config', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'old' }] }] },
    });
    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({ config: { type: 'command', command: 'new' } });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('PUT returns STALE_WRITE 409 with details.staleFile=main', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'old' }] }] },
    });
    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({
        config: { type: 'command', command: 'new' },
        expectedMtime: '1999-01-01T00:00:00Z',
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(res.body.error.details?.staleFile).toBe('main');
  });

  it('PUT splitFromGroup without matcher 400', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] },
    });
    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({ config: { type: 'command', command: 'b' }, splitFromGroup: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('POST /hooks/copy 200 with acknowledgedWarning=true', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'src' }] }] },
    });
    const res = await request(app).post('/api/harness/hooks/copy').send({
      sourceScope: 'user',
      sourceEvent: 'Stop',
      sourceGroupIndex: 0,
      sourceHookIndex: 0,
      targetScope: 'project',
      targetProjectSlug: 'slug',
      onConflict: 'duplicate',
      acknowledgedWarning: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('POST /hooks/copy with acknowledgedWarning=false → 403 type-warning-not-acknowledged', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'src' }] }] },
    });
    const res = await request(app).post('/api/harness/hooks/copy').send({
      sourceScope: 'user',
      sourceEvent: 'Stop',
      sourceGroupIndex: 0,
      sourceHookIndex: 0,
      targetScope: 'project',
      targetProjectSlug: 'slug',
      onConflict: 'duplicate',
      acknowledgedWarning: false,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_FORBIDDEN');
    expect(res.body.error.details?.cause).toBe('type-warning-not-acknowledged');
  });

  it('DELETE /hooks/:event/:gi/:hi 200', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] },
    });
    const res = await request(app)
      .delete('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  // RU-11.1.2 v2 #25: a turned-off hook is deleted from the backup file, not the live hook at its position.
  it('DELETE ?disabledByBackup=true deletes from hooks.disabled.json', async () => {
    await writeUserSettings(userRoot, {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'live' }] }] },
    });
    await fs.writeFile(
      path.join(userRoot, 'hooks.disabled.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'off' }] }] } }),
      'utf-8',
    );
    const res = await request(app)
      .delete('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user', disabledByBackup: 'true' })
      .send({});
    expect(res.status).toBe(200);
    const backup = JSON.parse(await fs.readFile(path.join(userRoot, 'hooks.disabled.json'), 'utf-8'));
    expect(backup.hooks.Stop ?? []).toEqual([]);
    const live = JSON.parse(await fs.readFile(path.join(userRoot, 'settings.json'), 'utf-8'));
    expect(live.hooks.Stop[0].hooks[0].command).toBe('live');
  });

  it('PUT to plugin scope is rejected via FORBIDDEN', async () => {
    // The route schema doesn't allow scope=plugin in the query — Zod 400 first.
    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'plugin' })
      .send({ config: { type: 'command', command: 'x' } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  // RU-10.1.2 v2 #5: the "move to local" save after a secret block keeps the fields the form does not edit.
  // RU-11.3 v2 #5: and it is a move — the original leaves the shared file, or the engine runs both.
  it('PUT {scope:"local"} moves the hook: saved to the local file with its fields outside the form, removed from the shared one', async () => {
    const entry = { type: 'command', command: 'b', async: true, onFailure: 'block' };
    const other = { type: 'command', command: 'a' };
    await writeProjectSettings(projectRoot, { hooks: { Stop: [{ hooks: [other, entry] }, { matcher: 'm', hooks: [{ ...entry, command: 'r' }] }] } });
    const localFile = path.join(projectRoot, '.claude', 'settings.local.json');
    const sharedFile = path.join(projectRoot, '.claude', 'settings.json');
    const cardAt = async (groupIndex: number, hookIndex: number) => {
      const list = await request(app).get('/api/harness/hooks?projectSlug=slug');
      return (list.body.cardsByEvent.Stop as Array<{ scope: string; groupIndex: number; hookIndex: number; mtime: string; version: string }>)
        .find((c) => c.scope === 'project' && c.groupIndex === groupIndex && c.hookIndex === hookIndex)!;
    };

    let card = await cardAt(0, 1);
    const form = await request(app)
      .put('/api/harness/hooks/Stop/0/1?scope=project&projectSlug=slug')
      .send({ scope: 'local', config: { type: 'command', command: 'c' }, expectedMtime: card.mtime, expectedVersion: card.version });
    expect(form.status).toBe(200);
    // The group keeps its other hook.
    expect(JSON.parse(await fs.readFile(sharedFile, 'utf-8')).hooks.Stop).toEqual([
      { hooks: [other] },
      { matcher: 'm', hooks: [{ ...entry, command: 'r' }] },
    ]);

    card = await cardAt(1, 0);
    const raw = JSON.stringify({ matcher: 'm', hooks: [{ ...entry, command: 'd' }] });
    const rawRes = await request(app)
      .put('/api/harness/hooks/Stop/1/0?scope=project&projectSlug=slug')
      .send({ scope: 'local', raw, expectedMtime: card.mtime, expectedVersion: card.version });
    expect(rawRes.status).toBe(200);

    const local = JSON.parse(await fs.readFile(localFile, 'utf-8'));
    expect(local.hooks.Stop).toEqual([{ hooks: [{ ...entry, command: 'c' }] }, { matcher: 'm', hooks: [{ ...entry, command: 'd' }] }]);
    // A group the move empties goes too.
    expect(JSON.parse(await fs.readFile(sharedFile, 'utf-8')).hooks.Stop).toEqual([{ hooks: [other] }]);
  });

  // RU-11.3 v2 #5: the move removes the original by position — a save without the card file's generation is refused.
  it('PUT {scope:"local"} on a shared card without expectedMtime is refused and writes nothing', async () => {
    await writeProjectSettings(projectRoot, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] } });
    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0?scope=project&projectSlug=slug')
      .send({ scope: 'local', raw: JSON.stringify({ hooks: [{ type: 'command', command: 'b' }] }) });
    expect(res.status).toBe(400);
    await expect(fs.access(path.join(projectRoot, '.claude', 'settings.local.json'))).rejects.toThrow();
  });

  // RU-10.1.2 verify2 new-A: the local form save checks the card's mtime before merging that slot's entry.
  it('PUT {scope:"local"} form save returns STALE_WRITE 409 when the card file changed', async () => {
    await writeProjectSettings(projectRoot, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] } });
    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0?scope=project&projectSlug=slug')
      .send({ scope: 'local', config: { type: 'command', command: 'c' }, expectedMtime: '2000-01-01T00:00:00.000Z' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    await expect(fs.access(path.join(projectRoot, '.claude', 'settings.local.json'))).rejects.toThrow();
  });

  // RU-10.1.2 verify3 #9: a local card is listed, and its "move to local" save stays where it is.
  it('lists .claude/settings.local.json hooks as local cards; PUT ?scope=local {scope:"local"} saves the card in place', async () => {
    const localFile = path.join(projectRoot, '.claude', 'settings.local.json');
    const entry = { type: 'command', command: 'a', async: true };
    await fs.writeFile(localFile, JSON.stringify({ hooks: { Stop: [{ matcher: 'm', hooks: [entry] }] } }), 'utf-8');
    const list = await request(app).get('/api/harness/hooks?projectSlug=slug');
    const card = list.body.cardsByEvent.Stop[0];
    expect(card).toMatchObject({ scope: 'local', groupIndex: 0, hookIndex: 0, matcher: 'm' });

    const res = await request(app)
      .put('/api/harness/hooks/Stop/0/0?scope=local&projectSlug=slug')
      .send({ scope: 'local', config: { type: 'command', command: 'b' }, matcher: 'm', expectedMtime: card.mtime, expectedVersion: card.version });
    expect(res.status).toBe(200);
    expect(JSON.parse(await fs.readFile(localFile, 'utf-8')).hooks.Stop).toEqual([{ matcher: 'm', hooks: [{ ...entry, command: 'b' }] }]);
  });

  it('RU-15.1 v2 #3: GET carries the version; PUT / DELETE with a stale version answer 409 with details.currentVersion', async () => {
    await writeUserSettings(userRoot, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'old' }] }] } });
    const list = await request(app).get('/api/harness/hooks');
    const card = list.body.cardsByEvent.Stop[0];
    expect(typeof card.version).toBe('string');
    const read = await request(app).get('/api/harness/hooks/Stop/0/0').query({ scope: 'user' });
    expect(read.body.version).toBe(card.version);

    // An outside write that keeps the mtime (coarse-mtime volume).
    const file = path.join(userRoot, 'settings.json');
    const before = await fs.stat(file);
    await writeUserSettings(userRoot, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'outside' }] }] } });
    await fs.utimes(file, before.atime, before.mtime);

    const put = await request(app)
      .put('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({ config: { type: 'command', command: 'mine' }, expectedMtime: card.mtime, expectedVersion: card.version });
    expect(put.status).toBe(409);
    expect(put.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(put.body.error.details).toMatchObject({ currentMtime: card.mtime, staleFile: 'main' });
    expect(typeof put.body.error.details.currentVersion).toBe('string');
    expect(put.body.error.details.currentVersion).not.toBe(card.version);

    const del = await request(app)
      .delete('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({ expectedMtime: card.mtime, expectedVersion: card.version });
    expect(del.status).toBe(409);
    expect(await fs.readFile(file, 'utf-8')).toContain('outside');

    // The overwrite resends what the conflict reported.
    const retry = await request(app)
      .put('/api/harness/hooks/Stop/0/0')
      .query({ scope: 'user' })
      .send({ config: { type: 'command', command: 'mine' }, expectedMtime: put.body.error.details.currentMtime, expectedVersion: put.body.error.details.currentVersion });
    expect(retry.status).toBe(200);
    expect(typeof retry.body.version).toBe('string');
  });
});
