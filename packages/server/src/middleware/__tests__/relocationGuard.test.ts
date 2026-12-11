/**
 * Story BS-35 (AC10): HTTP side of the relocation window — the `/api/projects/:slug`
 * guard (write methods + git routes refused, reads and the relocation endpoints pass)
 * and the route-level write guard harness/snippet writes run after their body parser.
 */
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { relocationProcessGuard, relocationProjectRouteGuard, relocationWriteGuard } from '../relocationGuard.js';
import { relocationGate } from '../../services/projectRelocationGate.js';

function projectApp() {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { t: (k: string) => string }).t = (k) => k;
    next();
  });
  app.use('/api/projects/:projectSlug', relocationProjectRouteGuard);
  const ok = (_req: express.Request, res: express.Response) => res.json({ ok: true });
  app.get('/api/projects/:projectSlug/files', ok);
  app.post('/api/projects/:projectSlug/files', ok);
  app.delete('/api/projects/:projectSlug', ok);
  app.get('/api/projects/:projectSlug/git/status', ok);
  app.post('/api/projects/:projectSlug/relocate/plan', ok);
  app.post('/api/projects/:projectSlug/relocate', ok);
  return app;
}

function writeApp() {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { t: (k: string) => string }).t = (k) => k;
    next();
  });
  const ok = (_req: express.Request, res: express.Response) => res.json({ ok: true });
  app.put('/write', [express.json(), relocationWriteGuard], ok);
  app.post('/copy', [express.json(), relocationWriteGuard], ok);
  app.put('/bmad-config/:projectSlug/raw', [express.json(), relocationWriteGuard], ok);
  app.get('/read', relocationWriteGuard, ok);
  return app;
}

afterEach(() => relocationGate.resetForTests());

describe('relocationProjectRouteGuard', () => {
  it('passes everything when no move is running', async () => {
    const app = projectApp();
    await request(app).post('/api/projects/D--p/files').expect(200);
    await request(app).get('/api/projects/D--p/git/status').expect(200);
  });

  it('refuses writes and git (any method) for the moving project only; reads and relocation pass', async () => {
    relocationGate.enter({ relocationId: 'r', slugs: ['D--p'], paths: [] });
    const app = projectApp();
    const refused = await request(app).post('/api/projects/D--p/files').expect(409);
    expect(refused.body.error).toEqual({ code: 'PROJECT_RELOCATING', message: 'project.error.relocating' });
    await request(app).delete('/api/projects/D--p').expect(409);
    await request(app).get('/api/projects/D--p/git/status').expect(409);
    await request(app).get('/api/projects/D--p/files').expect(200);
    await request(app).post('/api/projects/D--p/relocate/plan').expect(200);
    await request(app).post('/api/projects/D--p/relocate').expect(200);
    await request(app).post('/api/projects/D--other/files').expect(200);
  });
});

describe('relocationWriteGuard', () => {
  it('refuses project-scope writes naming the moving project in params, query or body', async () => {
    relocationGate.enter({ relocationId: 'r', slugs: ['D--p'], paths: [] });
    const app = writeApp();
    await request(app).put('/write').send({ scope: 'project', projectSlug: 'D--p' }).expect(409);
    await request(app).post('/copy').send({ targetProjectSlug: 'D--p' }).expect(409);
    await request(app).put('/bmad-config/D--p/raw').send({}).expect(409);
    await request(app).put('/write?projectSlug=D--p').send({}).expect(409);
    await request(app).put('/write').send({ scope: 'user' }).expect(200);
    await request(app).post('/copy').send({ sourceProjectSlug: 'D--p', targetProjectSlug: 'D--q' }).expect(200);
    await request(app).get('/read?projectSlug=D--p').expect(200);
  });
});

describe('RU-09.1.1 v2', () => {
  it('#20 the process guard refuses even a GET naming the moving project (onboarding git axis)', async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { t: (k: string) => string }).t = (k) => k;
      next();
    });
    app.get('/onboarding-status', relocationProcessGuard, (_req, res) => res.json({ ok: true }));
    await request(app).get('/onboarding-status?projectSlug=D--p').expect(200);
    relocationGate.enter({ relocationId: 'r', slugs: ['D--p'], paths: [] });
    await request(app).get('/onboarding-status?projectSlug=D--p').expect(409);
    await request(app).get('/onboarding-status?projectSlug=D--q').expect(200);
  });

  it('#21 a write that passed before the window holds the move until its response ends', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => { entered = resolve; });
    const app = express();
    app.use('/api/projects/:projectSlug', relocationProjectRouteGuard);
    app.patch('/api/projects/:projectSlug/settings', async (_req, res) => {
      entered();
      await held;
      res.json({ ok: true });
    });
    const pending = request(app).patch('/api/projects/D--p/settings').send({}).then((r) => r.status);
    await inHandler;
    relocationGate.enter({ relocationId: 'r', slugs: ['D--p'], paths: [] });
    let settled = false;
    const settling = relocationGate.settleRequests(['d--P']).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    finish();
    expect(await pending).toBe(200);
    await settling;
    expect(settled).toBe(true);
    // Nothing in flight: settles at once; reads were never counted.
    await relocationGate.settleRequests(['D--p']);
  });
});
