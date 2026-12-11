/**
 * debug runner-own / runner-release hook tests (Story 53.4 Task 2.3)
 *
 * The hooks consume ONLY the ledger's public API (own/release) — owning a
 * session here must fire the whole existing chain: ledger registration,
 * ownership-change notification (the websocket broadcast source), and
 * judgeSessionInput denial. scriptRunner internals stay untouched.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../handlers/websocket.js', () => ({
  getIO: vi.fn(() => ({ emit: vi.fn() })),
  setChainDrainFailureInjection: vi.fn(),
}));

import debugRoutes from '../debug.js';
import {
  sharedSessionOwnershipLedger,
  judgeSessionInput,
  type SessionOwnershipChange,
} from '../../services/scriptRunner/sessionOwnership.js';
import { SCRIPT_RUNNER_ERRORS } from '../../services/scriptRunner/errors.js';

const PROJECT = 'debug-hook-test-project';

const SUITE_SESSIONS = ['sess-400', 'sess-own-1', 'sess-owned-twice', 'sess-rel-1'];

describe('POST /api/debug/runner-own & runner-release (Story 53.4)', () => {
  let app: express.Application;
  const changes: SessionOwnershipChange[] = [];
  let unsubscribe: (() => void) | null = null;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/debug', debugRoutes);
    changes.length = 0;
    unsubscribe = sharedSessionOwnershipLedger.subscribe((c) => changes.push(c));
  });

  afterEach(() => {
    // Shared ledger — release everything this suite owned so state never
    // leaks across suites (53.1~53.3 discipline).
    for (const sessionId of SUITE_SESSIONS) sharedSessionOwnershipLedger.release(sessionId);
    unsubscribe?.();
    unsubscribe = null;
  });

  it('own registers the session on the ledger, notifies subscribers, and judge denies a turn', async () => {
    const res = await request(app)
      .post('/api/debug/runner-own')
      .send({ sessionId: 'sess-own-1', projectSlug: PROJECT, displayName: 'my-script #3' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.instanceId).toMatch(/^debug-/);

    expect(sharedSessionOwnershipLedger.isOwned('sess-own-1')).toBe(true);
    expect(sharedSessionOwnershipLedger.ownerOf('sess-own-1')?.displayName).toBe('my-script #3');

    // Subscription notification (the websocket broadcast source) fired once
    expect(changes).toEqual([
      {
        sessionId: 'sess-own-1',
        projectSlug: PROJECT,
        owner: { instanceId: res.body.instanceId, displayName: 'my-script #3' },
      },
    ]);

    // The real admission judgment denies a new turn on the owned session
    const verdict = judgeSessionInput({ sessionId: 'sess-own-1', kind: 'turn' });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.code).toBe(SCRIPT_RUNNER_ERRORS.SESSION_LOCKED);
    }
  });

  it('release removes ownership, notifies with owner=null, and judge allows again', async () => {
    await request(app)
      .post('/api/debug/runner-own')
      .send({ sessionId: 'sess-rel-1', projectSlug: PROJECT });
    expect(judgeSessionInput({ sessionId: 'sess-rel-1', kind: 'turn' }).allowed).toBe(false);
    changes.length = 0;

    const res = await request(app)
      .post('/api/debug/runner-release')
      .send({ sessionId: 'sess-rel-1' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, sessionId: 'sess-rel-1' });
    expect(sharedSessionOwnershipLedger.isOwned('sess-rel-1')).toBe(false);
    expect(changes).toEqual([
      { sessionId: 'sess-rel-1', projectSlug: PROJECT, owner: null },
    ]);
    expect(judgeSessionInput({ sessionId: 'sess-rel-1', kind: 'turn' }).allowed).toBe(true);
  });

  it('rejects missing required fields with 400', async () => {
    const noSession = await request(app)
      .post('/api/debug/runner-own')
      .send({ projectSlug: PROJECT });
    expect(noSession.status).toBe(400);

    const noProject = await request(app)
      .post('/api/debug/runner-own')
      .send({ sessionId: 'sess-400' });
    expect(noProject.status).toBe(400);

    const releaseNoSession = await request(app)
      .post('/api/debug/runner-release')
      .send({});
    expect(releaseNoSession.status).toBe(400);

    expect(sharedSessionOwnershipLedger.isOwned('sess-400')).toBe(false);
  });

  it('returns 404 when releasing an unowned session', async () => {
    const res = await request(app)
      .post('/api/debug/runner-release')
      .send({ sessionId: 'sess-never-owned' });
    expect(res.status).toBe(404);
  });
  it('refuses to own an already-owned session with 409 and leaves the ledger untouched (Story 54.3 AC7)', async () => {
    const first = await request(app)
      .post('/api/debug/runner-own')
      .send({ sessionId: 'sess-owned-twice', projectSlug: PROJECT, displayName: 'real-runner #1' });
    expect(first.status).toBe(200);
    const ownerBefore = sharedSessionOwnershipLedger.ownerOf('sess-owned-twice');
    changes.length = 0;

    const second = await request(app)
      .post('/api/debug/runner-own')
      .send({ sessionId: 'sess-owned-twice', projectSlug: PROJECT, displayName: 'intruder' });
    expect(second.status).toBe(409);
    expect(second.body.instanceId).toBe(first.body.instanceId);
    expect(sharedSessionOwnershipLedger.ownerOf('sess-owned-twice')).toBe(ownerBefore);
    expect(changes).toEqual([]);
  });
});
