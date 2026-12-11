/**
 * Story BS-40: supertest integration for `/api/harness/codex-hooks`.
 *
 * The service is mocked — its branches are covered by
 * codexHookTrustService.test.ts. Here: strict query/body validation, the
 * service-error → HTTP mapping table, the always-200 GET, and the relocation
 * guard on every write.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

const gate = vi.hoisted(() => ({ blocked: new Set<string>() }));

vi.mock('../../services/codexHookTrustService.js', () => ({
  codexHookTrustService: {
    getState: vi.fn(),
    approve: vi.fn(),
    revoke: vi.fn(),
    trustProject: vi.fn(),
  },
}));
vi.mock('../../services/projectRelocationGate.js', () => ({
  relocationGate: {
    isActive: () => gate.blocked.size > 0,
    blocksSlug: (slug: string) => gate.blocked.has(slug),
    // RU-09.1.1 v2 #21: passed writes are tracked until their response ends.
    trackRequest: () => () => undefined,
  },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import harnessRoutes from '../harness.js';
import { codexHookTrustService } from '../../services/codexHookTrustService.js';

const svc = vi.mocked(codexHookTrustService);

const STATE = {
  availability: 'cli-missing',
  hasProjectHookFiles: true,
  hookFiles: [],
  projectTrust: 'not-applicable',
  hooks: [],
  warnings: [],
  errors: [],
  pendingCount: null,
  needsAttention: false,
  signature: null,
};

function coded(code: string, extras: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(code), { code }, extras);
}

describe('/api/harness/codex-hooks', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    gate.blocked.clear();
    svc.getState.mockResolvedValue(STATE as never);
    svc.approve.mockResolvedValue(STATE as never);
    svc.revoke.mockResolvedValue(STATE as never);
    svc.trustProject.mockResolvedValue(STATE as never);
    app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      next();
    });
    app.use('/api/harness', harnessRoutes);
  });

  describe('GET', () => {
    it('200 with the state — even when Codex is unavailable', async () => {
      const res = await request(app).get('/api/harness/codex-hooks').query({ projectSlug: 'p' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual(STATE);
      expect(svc.getState).toHaveBeenCalledWith('p', { summary: false });
    });

    it('summary=1 asks for a summary', async () => {
      await request(app).get('/api/harness/codex-hooks').query({ projectSlug: 'p', summary: '1' });

      expect(svc.getState).toHaveBeenCalledWith('p', { summary: true });
    });

    it.each([
      [{}],
      [{ projectSlug: 'p', extra: 'x' }],
      [{ projectSlug: 'p', summary: 'yes' }],
    ])('400 on a bad query %j', async (query) => {
      const res = await request(app).get('/api/harness/codex-hooks').query(query);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it.each([
      ['HARNESS_ROOT_MISSING', 404, 'harness.error.rootMissing'],
      ['HARNESS_PATH_DENIED', 403, 'harness.error.pathDenied'],
    ])('%s → %i', async (code, status, message) => {
      svc.getState.mockRejectedValue(coded(code));

      const res = await request(app).get('/api/harness/codex-hooks').query({ projectSlug: 'p' });

      expect(res.status).toBe(status);
      expect(res.body.error).toEqual({ code, message });
    });

    it('an unexpected throw is a 500 INTERNAL_ERROR', async () => {
      svc.getState.mockRejectedValue(new Error('boom'));

      const res = await request(app).get('/api/harness/codex-hooks').query({ projectSlug: 'p' });

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('POST approve', () => {
    const body = { projectSlug: 'p', key: 'k', expectedHash: 'sha256:a', acknowledged: true };

    it('passes one hook through to the service', async () => {
      const res = await request(app).post('/api/harness/codex-hooks/approve').send(body);

      expect(res.status).toBe(200);
      expect(svc.approve).toHaveBeenCalledWith(body);
    });

    it.each([
      [{ ...body, keys: ['a', 'b'] }],
      [{ projectSlug: 'p', key: 'k', acknowledged: true }],
      [{ ...body, acknowledged: 'yes' }],
      [{ ...body, key: '' }],
    ])('400 on a bad body %j', async (bad) => {
      const res = await request(app).post('/api/harness/codex-hooks/approve').send(bad);

      expect(res.status).toBe(400);
      expect(svc.approve).not.toHaveBeenCalled();
    });

    it.each([
      ['HARNESS_FORBIDDEN', 403, 'harness.error.forbidden'],
      ['HARNESS_HOOK_NOT_FOUND', 404, 'harness.error.codexHookNotFound'],
      ['HARNESS_CODEX_HOOK_CHANGED', 409, 'harness.error.codexHookChanged'],
      ['HARNESS_STALE_WRITE', 409, 'harness.error.codexConfigStale'],
      ['HARNESS_CODEX_UNAVAILABLE', 503, 'harness.error.codexUnavailable'],
      ['HARNESS_WRITE_ERROR', 500, 'harness.error.codexWriteError'],
    ])('%s → %i', async (code, status, message) => {
      svc.approve.mockRejectedValue(coded(code));

      const res = await request(app).post('/api/harness/codex-hooks/approve').send(body);

      expect(res.status).toBe(status);
      expect(res.body.error).toEqual({ code, message });
    });

    it('a missing flag reaches the service (403 not-acknowledged), cause and details are relayed', async () => {
      svc.approve.mockRejectedValue(coded('HARNESS_FORBIDDEN', { cause: 'not-acknowledged' }));

      const res = await request(app)
        .post('/api/harness/codex-hooks/approve')
        .send({ projectSlug: 'p', key: 'k', expectedHash: 'sha256:a' });

      expect(res.status).toBe(403);
      expect(res.body.error.details).toEqual({ cause: 'not-acknowledged' });
    });

    it('CHANGED carries the fresh card', async () => {
      svc.approve.mockRejectedValue(coded('HARNESS_CODEX_HOOK_CHANGED', { details: { hook: { key: 'k', currentHash: 'sha256:b' } } }));

      const res = await request(app).post('/api/harness/codex-hooks/approve').send(body);

      expect(res.body.error.details).toEqual({ hook: { key: 'k', currentHash: 'sha256:b' } });
    });
  });

  describe('POST revoke / trust-project', () => {
    it('revoke validates strictly and passes through', async () => {
      expect((await request(app).post('/api/harness/codex-hooks/revoke').send({ projectSlug: 'p' })).status).toBe(400);
      const res = await request(app).post('/api/harness/codex-hooks/revoke').send({ projectSlug: 'p', key: 'k' });

      expect(res.status).toBe(200);
      expect(svc.revoke).toHaveBeenCalledWith({ projectSlug: 'p', key: 'k' });
    });

    it('trust-project validates strictly and passes through', async () => {
      expect(
        (await request(app).post('/api/harness/codex-hooks/trust-project').send({ projectSlug: 'p', trustTarget: 'c:\\r', x: 1 })).status,
      ).toBe(400);
      const res = await request(app).post('/api/harness/codex-hooks/trust-project').send({ projectSlug: 'p', trustTarget: 'c:\\r' });

      expect(res.status).toBe(200);
      expect(svc.trustProject).toHaveBeenCalledWith({ projectSlug: 'p', trustTarget: 'c:\\r' });
    });
  });

  describe('relocation', () => {
    it.each([
      ['/approve', { projectSlug: 'moving', key: 'k', expectedHash: 'h', acknowledged: true }],
      ['/revoke', { projectSlug: 'moving', key: 'k' }],
      ['/trust-project', { projectSlug: 'moving', trustTarget: 't' }],
    ])('%s on a moving project → 409 PROJECT_RELOCATING', async (sub, body) => {
      gate.blocked.add('moving');

      const res = await request(app).post(`/api/harness/codex-hooks${sub}`).send(body);

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PROJECT_RELOCATING');
      expect(svc.approve).not.toHaveBeenCalled();
      expect(svc.revoke).not.toHaveBeenCalled();
      expect(svc.trustProject).not.toHaveBeenCalled();
    });
  });
});
