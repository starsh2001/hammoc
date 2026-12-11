/**
 * Story 50.4: supertest coverage for /api/prompt-schedules.
 *
 * Everything is mock-injected via vi.mock — the real ledger file, the real
 * project registry and the real websocket layer are never touched (the backup
 * route-test assembly precedent). What is under test is exactly the mapping
 * layer: discriminated service results → HTTP statuses, and the SECURITY axis —
 * the server resolves the authority mode itself and ignores any client claim.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import type { PermissionMode, PromptScheduleEntry } from '@hammoc/shared';

const stub = vi.hoisted(() => ({
  createResult: { ok: true } as Record<string, unknown>,
  cancelResult: { ok: true } as Record<string, unknown>,
  listResult: { entries: [] as PromptScheduleEntry[], maxActiveEntries: 20 },
  createCalls: [] as Array<Record<string, unknown>>,
  cancelCalls: [] as string[],
  sessionAuthority: 'acceptEdits' as PermissionMode,
  sessionAuthorityCalls: [] as Array<[string, string, string]>,
  newSessionAuthority: 'acceptEdits' as PermissionMode,
  newSessionAuthorityCalls: [] as string[],
  effectiveMode: 'acceptEdits' as PermissionMode,
  projectInfo: { projectSlug: 'alpha', originalPath: 'D:/proj/alpha' } as { projectSlug: string; originalPath: string } | null,
  decisions: new Map<string, Record<string, unknown>>(),
}));

vi.mock('../../services/promptScheduleService.js', () => ({
  promptScheduleService: {
    list: vi.fn(async () => stub.listResult),
    create: vi.fn(async (input: Record<string, unknown>) => {
      stub.createCalls.push(input);
      return stub.createResult;
    }),
    cancel: vi.fn(async (id: string) => {
      stub.cancelCalls.push(id);
      return stub.cancelResult;
    }),
    sessionAuthorityNow: vi.fn(async (projectPath: string, sessionId: string, projectSlug: string) => {
      stub.sessionAuthorityCalls.push([projectPath, sessionId, projectSlug]);
      return stub.sessionAuthority;
    }),
    newSessionAuthorityNow: vi.fn(async (projectPath: string) => {
      stub.newSessionAuthorityCalls.push(projectPath);
      return stub.newSessionAuthority;
    }),
  },
}));

vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: {
    getLastDecision: vi.fn((kind: string, key: string) => stub.decisions.get(`${kind}:${key}`)),
  },
}));

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveProjectInfo: vi.fn(async () => stub.projectInfo),
    getEffectivePermissionMode: vi.fn(async () => stub.effectiveMode),
  },
}));

import promptScheduleRoutes from '../promptSchedule.js';
import { promptScheduleService } from '../../services/promptScheduleService.js';

const sampleEntry: PromptScheduleEntry = {
  id: 'e-1',
  prompt: 'run the nightly review',
  target: { kind: 'new-session', projectSlug: 'alpha', workingDirectory: 'D:/proj/alpha' },
  recurrence: { kind: 'daily', hour: 3, minute: 0 },
  nextFireAt: 1_900_000_000_000,
  permissionMode: 'default',
  origin: 'user',
  status: 'active',
  createdAt: 1_890_000_000_000,
  timezone: 'Asia/Seoul',
};

const validCreateBody = {
  prompt: 'do the thing',
  target: { kind: 'new-session', projectSlug: 'alpha' },
  recurrence: { kind: 'once', at: 1_900_000_000_000 },
};

function buildApp(): express.Application {
  const app = express();
  app.use(express.json());
  // The real app's i18n middleware; here the key itself is a good enough message.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { t: (k: string) => string }).t = (k: string) => k;
    next();
  });
  app.use('/api/prompt-schedules', promptScheduleRoutes);
  return app;
}

describe('Prompt schedule routes (Story 50.4, supertest)', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    stub.createResult = { ok: true, entry: sampleEntry };
    stub.cancelResult = { ok: true };
    stub.listResult = { entries: [sampleEntry], maxActiveEntries: 20 };
    stub.createCalls = [];
    stub.cancelCalls = [];
    stub.sessionAuthority = 'acceptEdits';
    stub.sessionAuthorityCalls = [];
    stub.newSessionAuthority = 'acceptEdits';
    stub.newSessionAuthorityCalls = [];
    stub.effectiveMode = 'acceptEdits';
    stub.projectInfo = { projectSlug: 'alpha', originalPath: 'D:/proj/alpha' };
    stub.decisions = new Map();
    app = buildApp();
  });

  describe('GET / (list)', () => {
    it('returns the summary plus the current server timezone', async () => {
      const res = await request(app).get('/api/prompt-schedules').expect(200);
      expect(res.body.entries).toHaveLength(1);
      expect(res.body.entries[0].id).toBe('e-1');
      expect(res.body.maxActiveEntries).toBe(20);
      expect(res.body.serverTimezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    });
  });

  describe('POST / (create)', () => {
    it('creates with origin=user, server-resolved workingDirectory and no createdBySessionId', async () => {
      const res = await request(app)
        .post('/api/prompt-schedules')
        .send(validCreateBody)
        .expect(200);
      expect(res.body.entry.id).toBe('e-1');
      expect(stub.createCalls).toHaveLength(1);
      const input = stub.createCalls[0];
      expect(input.origin).toBe('user');
      expect(input.createdBySessionId).toBeUndefined();
      expect((input.target as Record<string, unknown>).workingDirectory).toBe('D:/proj/alpha');
    });

    it('ignores a client-shipped authorityMode and resolves the authority itself (security axis)', async () => {
      await request(app)
        .post('/api/prompt-schedules')
        // A hostile client self-reporting maximal authority.
        .send({ ...validCreateBody, authorityMode: 'bypassPermissions' })
        .expect(200);
      expect(stub.createCalls[0].authorityMode).toBe('acceptEdits');
    });

    // RU-05.2 v2 verify3 신규-1: an existing conversation's authority is the fire-time
    // ladder's own reading (live → remembered → project), not a two-step copy of it.
    it('session target takes the fire-time ladder reading of that conversation', async () => {
      stub.sessionAuthority = 'plan';
      await request(app)
        .post('/api/prompt-schedules')
        .send({
          ...validCreateBody,
          target: { kind: 'session', sessionId: 's-9', projectSlug: 'alpha' },
        })
        .expect(200);
      expect(stub.createCalls[0].authorityMode).toBe('plan');
      expect(stub.sessionAuthorityCalls).toEqual([['D:/proj/alpha', 's-9', 'alpha']]);
      const target = stub.createCalls[0].target as Record<string, unknown>;
      expect(target.kind).toBe('session');
      expect(target.workingDirectory).toBe('D:/proj/alpha');
    });

    // RU-13.3 v2 #41: a new conversation's authority is what its firing's spawn runs with —
    // the project's Codex defaults in a Codex project, not the project's Claude mode.
    it('new-session target takes the engine-aware new-conversation reading, not the Claude project mode', async () => {
      stub.newSessionAuthority = 'default';
      stub.effectiveMode = 'auto';
      await request(app).post('/api/prompt-schedules').send(validCreateBody).expect(200);
      expect(stub.createCalls[0].authorityMode).toBe('default');
      expect(stub.newSessionAuthorityCalls).toEqual(['D:/proj/alpha']);
    });

    it('a rested conversation narrowed below its project records its remembered mode, not the project mode', async () => {
      stub.sessionAuthority = 'default';
      stub.effectiveMode = 'auto';
      await request(app)
        .post('/api/prompt-schedules')
        .send({
          ...validCreateBody,
          target: { kind: 'session', sessionId: 's-9', projectSlug: 'alpha' },
        })
        .expect(200);
      expect(stub.createCalls[0].authorityMode).toBe('default');
    });

    // RU-03.2.3 v2 verify16 신규-A: the human entrance takes every mode the dialog offers — the
    // classifier `auto` included (the MCP entrance already did) — and still refuses internal dontAsk.
    it('passes a requested classifier auto to the ledger', async () => {
      await request(app)
        .post('/api/prompt-schedules')
        .send({ ...validCreateBody, requestedMode: 'auto' })
        .expect(200);
      expect(stub.createCalls).toHaveLength(1);
      expect(stub.createCalls[0].requestedMode).toBe('auto');
    });

    it('rejects the internal dontAsk mode at the schema', async () => {
      await request(app)
        .post('/api/prompt-schedules')
        .send({ ...validCreateBody, requestedMode: 'dontAsk' })
        .expect(400);
      expect(stub.createCalls).toHaveLength(0);
    });

    it('rejects a queue-resume target at the schema (the sealed entrance)', async () => {
      await request(app)
        .post('/api/prompt-schedules')
        .send({ ...validCreateBody, target: { kind: 'queue-resume', projectSlug: 'alpha' } })
        .expect(400);
      expect(stub.createCalls).toHaveLength(0);
    });

    it('answers 404 when the target project is not registered', async () => {
      stub.projectInfo = null;
      const res = await request(app)
        .post('/api/prompt-schedules')
        .send(validCreateBody)
        .expect(404);
      expect(res.body.error.code).toBe('PROJECT_NOT_FOUND');
      expect(stub.createCalls).toHaveLength(0);
    });

    it('maps cap → 409 with limit and activeCount in details', async () => {
      stub.createResult = { ok: false, kind: 'cap', limit: 20, activeCount: 20 };
      const res = await request(app)
        .post('/api/prompt-schedules')
        .send(validCreateBody)
        .expect(409);
      expect(res.body.error.details).toEqual({ kind: 'cap', limit: 20, activeCount: 20 });
    });

    // RU-13.3 v2 verify28 신규-A: a clamp refusal carries its branch code and both modes
    // (the server-resolved authority and the request) so the dialog can translate it;
    // the English reason stays for older clients and diagnosis.
    it.each([
      ['broader', 'acceptEdits', 'bypassPermissions'],
      ['plan-held', 'plan', 'default'],
      ['dont-ask', 'dontAsk', 'auto'],
    ] as const)('maps clamp-rejected (%s) → 400 with code, both modes and the English reason', async (code, authority, requestedMode) => {
      stub.newSessionAuthority = authority;
      stub.createResult = { ok: false, kind: 'clamp-rejected', reason: 'permission escalation blocked: x', code };
      const res = await request(app)
        .post('/api/prompt-schedules')
        .send({ ...validCreateBody, requestedMode })
        .expect(400);
      expect(res.body.error.details).toEqual({
        kind: 'clamp-rejected',
        reason: 'permission escalation blocked: x',
        code,
        currentMode: authority,
        requestedMode,
      });
    });

    it.each([
      ['invalid-recurrence', 'hour out of range'],
    ] as const)('maps %s → 400 with kind and reason', async (kind, reason) => {
      stub.createResult = { ok: false, kind, reason };
      const res = await request(app)
        .post('/api/prompt-schedules')
        .send(validCreateBody)
        .expect(400);
      expect(res.body.error.details).toEqual({ kind, reason });
    });

    it('maps past-fire-time → 400 with kind alone', async () => {
      stub.createResult = { ok: false, kind: 'past-fire-time' };
      const res = await request(app)
        .post('/api/prompt-schedules')
        .send(validCreateBody)
        .expect(400);
      expect(res.body.error.details).toEqual({ kind: 'past-fire-time' });
    });

    it('rejects a malformed body without touching the service', async () => {
      await request(app)
        .post('/api/prompt-schedules')
        .send({ prompt: '', target: { kind: 'new-session', projectSlug: 'alpha' } })
        .expect(400);
      expect(stub.createCalls).toHaveLength(0);
    });
  });

  describe('POST /:id/cancel', () => {
    it('cancels and answers ok', async () => {
      const res = await request(app).post('/api/prompt-schedules/e-1/cancel').expect(200);
      expect(res.body).toEqual({ ok: true });
      expect(stub.cancelCalls).toEqual(['e-1']);
    });

    it('not-found → 404', async () => {
      stub.cancelResult = { ok: false, kind: 'not-found' };
      const res = await request(app).post('/api/prompt-schedules/ghost/cancel').expect(404);
      expect(res.body.error.code).toBe('SCHEDULE_NOT_FOUND');
    });

    it('not-active → 409', async () => {
      stub.cancelResult = { ok: false, kind: 'not-active' };
      const res = await request(app).post('/api/prompt-schedules/e-1/cancel').expect(409);
      expect(res.body.error.code).toBe('SCHEDULE_NOT_ACTIVE');
    });
  });

  describe('GET /auto-resume-decision', () => {
    it('answers the session-keyed decision (the queue-key fallback retired in 55.5)', async () => {
      stub.listResult = { entries: [{ ...sampleEntry, id: 'e-7' }], maxActiveEntries: 20 };
      stub.decisions.set('session:s-1', { outcome: 'scheduled', fireAt: 123, entryId: 'e-7' });
      // A residual queue-keyed record must never be consulted anymore.
      stub.decisions.set('queue:alpha', { outcome: 'disabled' });
      const res = await request(app)
        .get('/api/prompt-schedules/auto-resume-decision?sessionId=s-1&projectSlug=alpha')
        .expect(200);
      expect(res.body.decision).toEqual({ outcome: 'scheduled', fireAt: 123, entryId: 'e-7' });
      expect(res.body.serverTimezone).toBeTruthy();
    });

    it('answers null for a booked decision whose reservation left the active ledger (cancelled / fired)', async () => {
      // The limit card is drawn again on re-entry — a cancelled reservation must
      // not come back as "scheduled" with a cancel button.
      stub.decisions.set('session:s-1', { outcome: 'already-scheduled', fireAt: 123, entryId: 'e-7' });
      const res = await request(app)
        .get('/api/prompt-schedules/auto-resume-decision?sessionId=s-1&projectSlug=alpha')
        .expect(200);
      expect(res.body.decision).toBeNull();
    });

    it('answers a skipped decision without consulting the ledger', async () => {
      stub.decisions.set('session:s-1', { outcome: 'skipped-unresolved', reason: 'reset time could not be determined' });
      const res = await request(app)
        .get('/api/prompt-schedules/auto-resume-decision?sessionId=s-1&projectSlug=alpha')
        .expect(200);
      expect(res.body.decision).toEqual({ outcome: 'skipped-unresolved', reason: 'reset time could not be determined' });
      expect(promptScheduleService.list).not.toHaveBeenCalled();
    });

    it('answers null when the session key has no record — no queue fallback (55.5)', async () => {
      stub.decisions.set('queue:alpha', {
        outcome: 'skipped-unresolved',
        reason: 'reset time could not be determined',
      });
      const res = await request(app)
        .get('/api/prompt-schedules/auto-resume-decision?sessionId=s-1&projectSlug=alpha')
        .expect(200);
      expect(res.body.decision).toBeNull();
    });

    it('answers null when neither memory nor the ledger holds a booking for the session', async () => {
      const res = await request(app)
        .get('/api/prompt-schedules/auto-resume-decision?sessionId=s-1&projectSlug=alpha')
        .expect(200);
      expect(res.body.decision).toBeNull();
    });

    it('answers a reservation still booked after a restart (judgment forgotten) from the ledger', async () => {
      // The limit card survives a restart in its file — its strip must too.
      stub.listResult = {
        entries: [
          sampleEntry,
          {
            ...sampleEntry,
            id: 'e-9',
            prompt: 'continue',
            target: { kind: 'session', sessionId: 's-1', projectSlug: 'alpha', workingDirectory: 'D:/proj/alpha' },
            recurrence: { kind: 'once', at: 1_900_000_100_000 },
            nextFireAt: 1_900_000_100_000,
            origin: 'limit-auto-resume',
          },
        ],
        maxActiveEntries: 20,
      };
      const res = await request(app)
        .get('/api/prompt-schedules/auto-resume-decision?sessionId=s-1&projectSlug=alpha')
        .expect(200);
      expect(res.body.decision).toEqual({ outcome: 'scheduled', fireAt: 1_900_000_100_000, entryId: 'e-9' });
    });
  });

  it('a throwing service answers 500 through the guard', async () => {
    vi.mocked(promptScheduleService.list).mockRejectedValueOnce(new Error('boom'));
    const res = await request(app).get('/api/prompt-schedules').expect(500);
    expect(res.body.error.code).toBe('PROMPT_SCHEDULE_ERROR');
  });
});
