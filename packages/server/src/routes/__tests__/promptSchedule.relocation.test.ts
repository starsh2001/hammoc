/**
 * Story BS-35 (AC10): the REST schedule controller maps the ledger's `relocating`
 * refusal to 409 PROJECT_RELOCATING — for create and for cancel.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';

const stub = vi.hoisted(() => ({
  createResult: { ok: false, kind: 'relocating' } as Record<string, unknown>,
  cancelResult: { ok: false, kind: 'relocating' } as Record<string, unknown>,
}));

vi.mock('../../services/promptScheduleService.js', () => ({
  promptScheduleService: {
    list: vi.fn(async () => ({ entries: [], maxActiveEntries: 20 })),
    create: vi.fn(async () => stub.createResult),
    newSessionAuthorityNow: vi.fn(async () => 'default'),
    cancel: vi.fn(async () => stub.cancelResult),
  },
}));
vi.mock('../../services/limitAutoResumeService.js', () => ({ limitAutoResumeService: { getLastDecision: vi.fn() } }));
vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveProjectInfo: vi.fn(async () => ({ originalPath: 'D:/proj/alpha' })),
    getEffectivePermissionMode: vi.fn(async () => 'default'),
  },
}));
vi.mock('../../handlers/websocket.js', () => ({ getSessionPermissionMode: vi.fn(() => undefined) }));

import promptScheduleRoutes from '../promptSchedule.js';

function app(): express.Application {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { t: (k: string) => string }).t = (k: string) => k;
    next();
  });
  a.use('/api/prompt-schedules', promptScheduleRoutes);
  return a;
}

describe('prompt schedule routes × relocation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('create → 409 PROJECT_RELOCATING', async () => {
    const res = await request(app())
      .post('/api/prompt-schedules')
      .send({ prompt: 'x', target: { kind: 'new-session', projectSlug: 'alpha' }, recurrence: { kind: 'once', at: 1_900_000_000_000 } })
      .expect(409);
    expect(res.body.error).toEqual({ code: 'PROJECT_RELOCATING', message: 'promptSchedule.projectRelocating' });
  });

  it('cancel → 409 PROJECT_RELOCATING', async () => {
    const res = await request(app()).post('/api/prompt-schedules/e1/cancel').expect(409);
    expect(res.body.error.code).toBe('PROJECT_RELOCATING');
  });
});
