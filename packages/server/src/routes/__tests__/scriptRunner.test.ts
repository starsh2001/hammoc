/**
 * Story 54.3 Task 4.4: supertest for /api/projects/:projectSlug/runner/* —
 * each endpoint's normal path and the 400 / 404 / 409 mapping. The hub
 * service is mocked (its behavior has its own suite); the error classes are
 * the real ones so the controller's mapping is what is under test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { HARNESS_ERRORS } from '@hammoc/shared';

const hub = vi.hoisted(() => ({
  list: vi.fn(),
  listRuns: vi.fn(),
  lastLogs: vi.fn(),
  detail: vi.fn(),
  instanceSource: vi.fn(),
  // The project setting already is a run level unless a test says otherwise.
  resolveLaunchRunLevel: vi.fn(async (_slug: string, requested?: string) => requested ?? 'auto'),
  create: vi.fn(),
  dryRun: vi.fn(),
  pause: vi.fn(),
  resumeDetailed: vi.fn(),
  abort: vi.fn(),
  deleteInstance: vi.fn(),
  releaseSession: vi.fn(),
  releaseRestoreFailureLocks: vi.fn(),
  listScripts: vi.fn(),
  readScript: vi.fn(),
  createScript: vi.fn(),
  updateScript: vi.fn(),
  deleteScript: vi.fn(),
}));

vi.mock('../../services/scriptRunnerHubService.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/scriptRunnerHubService.js')>(
    '../../services/scriptRunnerHubService.js',
  );
  return { HUB_ERRORS: actual.HUB_ERRORS, HubError: actual.HubError, scriptRunnerHub: hub };
});

import scriptRunnerRoutes from '../scriptRunner.js';
import scriptRunnerGlobalRoutes from '../scriptRunnerGlobal.js';
import { HUB_ERRORS, HubError } from '../../services/scriptRunnerHubService.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../../services/scriptRunner/errors.js';

const BASE = '/api/projects/proj/runner';
const ROW = { instanceId: 'i1', scriptName: null, displayName: 'ad-hoc #1', createdAt: '2026-09-27T00:00:00.000Z', state: 'running' };

function assetError(code: string, extras: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(code), { code }, extras);
}

describe('script-runner hub routes (Story 54.3, supertest)', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      next();
    });
    app.use('/api/projects', scriptRunnerRoutes);
    app.use('/api/runner', scriptRunnerGlobalRoutes);
  });

  it('GET instances → list; unknown project → 404 PROJECT_NOT_FOUND', async () => {
    hub.list.mockResolvedValueOnce({ instances: [ROW], restoreFailures: [], isolation: { available: true } });
    const ok = await request(app).get(`${BASE}/instances`);
    expect(ok.status).toBe(200);
    expect(ok.body.instances).toEqual([ROW]);
    expect(hub.list).toHaveBeenCalledWith('proj');

    hub.list.mockRejectedValueOnce(new HubError(HUB_ERRORS.PROJECT_NOT_FOUND, 'x'));
    const missing = await request(app).get(`${BASE}/instances`);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toEqual({ code: 'PROJECT_NOT_FOUND', message: 'runner.error.projectNotFound' });
  });

  it('GET last-logs → the per-instance latest log lines', async () => {
    hub.lastLogs.mockResolvedValueOnce({ i1: 'story 2/5' });
    const res = await request(app).get(`${BASE}/last-logs`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lastLogs: { i1: 'story 2/5' } });
    expect(hub.lastLogs).toHaveBeenCalledWith('proj');
  });

  it('GET instance → detail; unknown id → 404', async () => {
    hub.detail.mockResolvedValueOnce({ instance: ROW, trace: [] });
    expect((await request(app).get(`${BASE}/instances/i1`)).status).toBe(200);
    hub.detail.mockRejectedValueOnce(new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, 'x'));
    const res = await request(app).get(`${BASE}/instances/nope`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe(HUB_ERRORS.INSTANCE_NOT_FOUND);
  });

  it('POST instances → 201; exactly one of scriptName/source (400 INVALID_REQUEST); invalid args → 400', async () => {
    hub.create.mockResolvedValueOnce(ROW);
    const ok = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;', args: { a: 1 } });
    expect(ok.status).toBe(201);
    expect(ok.body.instance).toEqual(ROW);
    expect(hub.create).toHaveBeenCalledWith('proj', {
      source: 'return 1;',
      args: { a: 1 },
      runLevel: 'auto',
      permissionModeCeiling: 'auto',
    });

    for (const body of [{}, { source: 'x', scriptName: 'y' }, { source: '' }]) {
      const bad = await request(app).post(`${BASE}/instances`).send(body);
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_REQUEST');
    }

    hub.create.mockRejectedValueOnce(new HubError(HUB_ERRORS.INVALID_ARGS, 'missing required parameter "who"'));
    const args = await request(app).post(`${BASE}/instances`).send({ scriptName: 'greet' });
    expect(args.status).toBe(400);
    expect(args.body.error.code).toBe(HUB_ERRORS.INVALID_ARGS);
  });

  it('run level: a picked level rides to the hub as the run level and ceiling; none needed → 409 with the current mode', async () => {
    hub.create.mockResolvedValue(ROW);
    const picked = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;', runLevel: 'bypassPermissions' });
    expect(picked.status).toBe(201);
    expect(hub.resolveLaunchRunLevel).toHaveBeenCalledWith('proj', 'bypassPermissions');
    expect(hub.create).toHaveBeenCalledWith('proj', {
      source: 'return 1;',
      runLevel: 'bypassPermissions',
      permissionModeCeiling: 'bypassPermissions',
    });
    hub.create.mockClear();

    hub.resolveLaunchRunLevel.mockRejectedValueOnce(
      new HubError(HUB_ERRORS.RUN_LEVEL_REQUIRED, 'would wait', { effectivePermissionMode: 'default' }),
    );
    const asks = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;' });
    expect(asks.status).toBe(409);
    expect(asks.body.error.code).toBe(HUB_ERRORS.RUN_LEVEL_REQUIRED);
    expect(asks.body.error.details).toEqual({ effectivePermissionMode: 'default' });
    expect(hub.create).not.toHaveBeenCalled();

    const bad = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;', runLevel: 'default' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_REQUEST');
  });

  it('Story 58.2: the unattended flag is not settable over REST (strict schema → 400)', async () => {
    const res = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;', unattended: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
    expect(hub.create).not.toHaveBeenCalled();
  });

  it('a label rides with a source on create only; the hub label refusal → 400 with its code', async () => {
    hub.create.mockResolvedValue(ROW);
    const ok = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;', label: 'bmad-auto' });
    expect(ok.status).toBe(201);
    expect(hub.create).toHaveBeenCalledWith('proj', {
      source: 'return 1;',
      label: 'bmad-auto',
      runLevel: 'auto',
      permissionModeCeiling: 'auto',
    });
    hub.create.mockClear();

    // A saved script is named by its file; a label must be a string; a dry run names nothing.
    for (const body of [{ scriptName: 'greet', label: 'x' }, { source: 'return 1;', label: 3 }]) {
      const bad = await request(app).post(`${BASE}/instances`).send(body);
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_REQUEST');
    }
    const dry = await request(app).post(`${BASE}/dry-run`).send({ source: 'return 1;', label: 'x' });
    expect(dry.status).toBe(400);
    expect(hub.create).not.toHaveBeenCalled();
    expect(hub.dryRun).not.toHaveBeenCalled();

    hub.create.mockRejectedValueOnce(new HubError(HUB_ERRORS.INVALID_LABEL, 'label is empty'));
    const refused = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;', label: ' ' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toEqual({ code: HUB_ERRORS.INVALID_LABEL, message: 'runner.error.invalidRequest' });
  });

  it('isolation refusal keeps its code (400); other runner codes → 400 with the code', async () => {
    hub.create.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE, 'no isolated-vm'));
    const res = await request(app).post(`${BASE}/instances`).send({ source: 'return 1;' });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE, message: 'runner.error.isolationUnavailable' });

    hub.dryRun.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.UNKNOWN_SCRIPT_NAME, 'x'));
    const other = await request(app).post(`${BASE}/dry-run`).send({ source: 'return 1;' });
    expect(other.status).toBe(400);
    expect(other.body.error.code).toBe(SCRIPT_RUNNER_ERRORS.UNKNOWN_SCRIPT_NAME);
  });

  it('POST dry-run → result; object args are passed to the hub, ad-hoc non-object args → 400 (Story 54.5)', async () => {
    hub.dryRun.mockResolvedValue({ outcome: { status: 'completed', value: 1 }, trace: [] });
    const ok = await request(app).post(`${BASE}/dry-run`).send({ scriptName: 'greet' });
    expect(ok.status).toBe(200);
    expect(ok.body.outcome.status).toBe('completed');
    const withArgs = await request(app).post(`${BASE}/dry-run`).send({ source: 'x', args: { a: 1 } });
    expect(withArgs.status).toBe(200);
    expect(hub.dryRun).toHaveBeenLastCalledWith('proj', { source: 'x', args: { a: 1 } });
    hub.dryRun.mockClear();
    for (const args of [[1], 'text', 3, null]) {
      const bad = await request(app).post(`${BASE}/dry-run`).send({ source: 'x', args });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_REQUEST');
      const create = await request(app).post(`${BASE}/instances`).send({ source: 'x', args });
      expect(create.status).toBe(400);
      expect(create.body.error.code).toBe('INVALID_REQUEST');
    }
    expect(hub.dryRun).not.toHaveBeenCalled();
    expect(hub.create).not.toHaveBeenCalled();
  });

  it('GET instance source → 200; unknown id → 404 (Story 54.5)', async () => {
    const pair = { originalSource: 'a', currentSource: 'b', modified: true, scriptName: null };
    hub.instanceSource.mockResolvedValueOnce(pair);
    const ok = await request(app).get(`${BASE}/instances/i1/source`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(pair);
    expect(hub.instanceSource).toHaveBeenCalledWith('proj', 'i1');
    hub.instanceSource.mockRejectedValueOnce(new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, 'x'));
    expect((await request(app).get(`${BASE}/instances/nope/source`)).status).toBe(404);
  });

  it('POST resume: no body = plain resume; { source } = edited resume; empty source / extra keys → 400 (Story 54.5)', async () => {
    hub.resumeDetailed.mockResolvedValue({ row: ROW, skippedHeld: [] });
    expect((await request(app).post(`${BASE}/instances/i1/resume`)).status).toBe(200);
    expect(hub.resumeDetailed).toHaveBeenLastCalledWith('proj', 'i1', {});
    expect((await request(app).post(`${BASE}/instances/i1/resume`).send({ source: 'return 2;' })).status).toBe(200);
    expect(hub.resumeDetailed).toHaveBeenLastCalledWith('proj', 'i1', { source: 'return 2;' });
    hub.resumeDetailed.mockClear();
    for (const body of [{ source: '' }, { source: 'x', other: 1 }]) {
      const bad = await request(app).post(`${BASE}/instances/i1/resume`).send(body);
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_REQUEST');
    }
    expect(hub.resumeDetailed).not.toHaveBeenCalled();
  });

  it('POST resume answers the members it left held by an interjection (Story 59.2)', async () => {
    const skippedHeld = [{ instanceId: 'c1', displayName: 'child one' }];
    hub.resumeDetailed.mockResolvedValue({ row: ROW, skippedHeld });
    const res = await request(app).post(`${BASE}/instances/i1/resume`);
    expect(res.status).toBe(200);
    expect(res.body.instance).toEqual(ROW);
    expect(res.body.skippedHeld).toEqual(skippedHeld);
  });

  it('lifecycle: pause / resume / abort; INVALID_STATE → 409', async () => {
    hub.pause.mockResolvedValue(ROW);
    hub.resumeDetailed.mockResolvedValue({ row: ROW, skippedHeld: [] });
    hub.abort.mockResolvedValue({ ...ROW, state: 'aborted' });
    expect((await request(app).post(`${BASE}/instances/i1/pause`)).status).toBe(200);
    expect(hub.pause).toHaveBeenLastCalledWith('proj', 'i1');
    expect((await request(app).post(`${BASE}/instances/i1/resume`)).status).toBe(200);
    expect((await request(app).post(`${BASE}/instances/i1/abort`)).body.instance.state).toBe('aborted');

    hub.resumeDetailed.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'resume() in state completed'));
    const conflict = await request(app).post(`${BASE}/instances/i1/resume`);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe(SCRIPT_RUNNER_ERRORS.INVALID_STATE);
  });

  it('DELETE instance → success; a tree not yet deletable → 409; unknown id → 404', async () => {
    hub.deleteInstance.mockResolvedValueOnce(undefined);
    const ok = await request(app).delete(`${BASE}/instances/i1`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ success: true });
    expect(hub.deleteInstance).toHaveBeenCalledWith('proj', 'i1');
    hub.deleteInstance.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'not ended'));
    expect((await request(app).delete(`${BASE}/instances/i1`)).status).toBe(409);
    hub.deleteInstance.mockRejectedValueOnce(new HubError(HUB_ERRORS.INSTANCE_NOT_FOUND, 'x'));
    expect((await request(app).delete(`${BASE}/instances/nope`)).status).toBe(404);
  });

  it('release-session requires sessionId; restore-failure release returns the released ids or 409', async () => {
    hub.releaseSession.mockResolvedValueOnce(undefined);
    expect((await request(app).post(`${BASE}/instances/i1/release-session`).send({ sessionId: 's1' })).status).toBe(200);
    expect((await request(app).post(`${BASE}/instances/i1/release-session`).send({})).status).toBe(400);

    hub.releaseRestoreFailureLocks.mockResolvedValueOnce(['s1', 's2']);
    const ok = await request(app).post(`${BASE}/restore-failures/bad-1/release`);
    expect(ok.body).toEqual({ releasedSessionIds: ['s1', 's2'] });
    hub.releaseRestoreFailureLocks.mockRejectedValueOnce(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.INVALID_STATE, 'x'));
    expect((await request(app).post(`${BASE}/restore-failures/bad-1/release`)).status).toBe(409);
  });

  it('scripts CRUD with the harness code→HTTP mapping (STALE_WRITE carries currentMtime)', async () => {
    hub.listScripts.mockResolvedValueOnce([{ name: 'a', size: 1, mtime: 'm', params: {} }]);
    expect((await request(app).get(`${BASE}/scripts`)).body.scripts).toHaveLength(1);

    hub.readScript.mockRejectedValueOnce(assetError(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code));
    const missing = await request(app).get(`${BASE}/scripts/nope`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('runner.error.scriptNotFound');

    hub.createScript.mockResolvedValueOnce({ mtime: 'm1' });
    expect((await request(app).post(`${BASE}/scripts`).send({ name: 'a', source: 'x' })).status).toBe(201);
    hub.createScript.mockRejectedValueOnce(assetError(HARNESS_ERRORS.HARNESS_FILE_EXISTS.code));
    expect((await request(app).post(`${BASE}/scripts`).send({ name: 'a', source: 'x' })).status).toBe(409);
    hub.createScript.mockRejectedValueOnce(assetError(HARNESS_ERRORS.HARNESS_PATH_DENIED.code));
    expect((await request(app).post(`${BASE}/scripts`).send({ name: '../x', source: 'x' })).status).toBe(403);

    hub.updateScript.mockRejectedValueOnce(assetError(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, { currentMtime: 'm2' }));
    const stale = await request(app).put(`${BASE}/scripts/a`).send({ source: 'y', expectedMtime: 'm1' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ currentMtime: 'm2' });
    expect(hub.updateScript).toHaveBeenLastCalledWith('proj', 'a', 'y', { expectedMtime: 'm1' });

    // RU-15.1 v2 #3: the content version travels both ways.
    hub.updateScript.mockRejectedValueOnce(
      assetError(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, { currentMtime: 'm1', currentVersion: '3:abc' }),
    );
    const sameTick = await request(app).put(`${BASE}/scripts/a`).send({ source: 'y', expectedMtime: 'm1', expectedVersion: '3:old' });
    expect(sameTick.status).toBe(409);
    expect(sameTick.body.error.details).toEqual({ currentMtime: 'm1', currentVersion: '3:abc' });
    expect(hub.updateScript).toHaveBeenLastCalledWith('proj', 'a', 'y', { expectedMtime: 'm1', expectedVersion: '3:old' });

    hub.deleteScript.mockResolvedValueOnce({ affectedInstances: [] });
    expect((await request(app).delete(`${BASE}/scripts/a`)).body).toEqual({ affectedInstances: [] });
  });

  it('an unexpected failure → 500 INTERNAL_ERROR', async () => {
    hub.list.mockRejectedValueOnce(new Error('boom'));
    const res = await request(app).get(`${BASE}/instances`);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('the retired app-wide error-stop list is gone (2026-10-21)', async () => {
    const res = await request(app).get('/api/runner/error-stops');
    expect(res.status).toBe(404);
  });

  it("GET /api/runner/runs → every project's runs in three groups; a failure → 500", async () => {
    const runs = {
      stopped: [{ projectSlug: 'proj', instanceId: 'i1', scriptName: null, displayName: 'ad-hoc #1', createdAt: '2026-10-21T00:00:00Z', state: 'paused' }],
      running: [],
      ended: [],
      endedOmitted: 0,
    };
    hub.listRuns.mockResolvedValueOnce(runs);
    const ok = await request(app).get('/api/runner/runs');
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(runs);

    hub.listRuns.mockRejectedValueOnce(new Error('boom'));
    const failed = await request(app).get('/api/runner/runs');
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');
  });
});
