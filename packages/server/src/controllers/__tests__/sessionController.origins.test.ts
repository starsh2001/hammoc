/**
 * The dashboard's button-start records: PUT …/sessions/:id/origin validates and
 * records the action id; GET …/session-origins lists the records whose
 * conversation still exists (a Claude session file, a Codex index entry, or a
 * running stream), newest first, with the live state.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const {
  mockIsValidPathParam,
  mockSessionFileExists,
  mockListFilelessSessionIds,
  mockReadSessionOriginsBySlug,
  mockRecordSessionOrigin,
  mockForgetSessionOrigin,
  mockIsSessionStreaming,
  mockSessionHasPendingQuestion,
} = vi.hoisted(() => ({
  mockForgetSessionOrigin: vi.fn(),
  mockIsValidPathParam: vi.fn(() => true),
  mockSessionFileExists: vi.fn((_slug: string, _id: string) => false),
  mockListFilelessSessionIds: vi.fn(),
  mockReadSessionOriginsBySlug: vi.fn(),
  mockRecordSessionOrigin: vi.fn(),
  mockIsSessionStreaming: vi.fn((_id: string) => false),
  mockSessionHasPendingQuestion: vi.fn((_id: string) => false),
}));

vi.mock('../../services/sessionService', () => ({
  sessionService: {
    isValidPathParam: mockIsValidPathParam,
    sessionFileExists: mockSessionFileExists,
    listFilelessSessionIds: mockListFilelessSessionIds,
  },
}));

vi.mock('../../services/projectService', () => ({
  projectService: {
    readSessionOriginsBySlug: mockReadSessionOriginsBySlug,
    recordSessionOrigin: mockRecordSessionOrigin,
    forgetSessionOrigin: mockForgetSessionOrigin,
  },
}));

vi.mock('../../handlers/websocket', () => ({
  isSessionStreaming: mockIsSessionStreaming,
  sessionHasPendingQuestion: mockSessionHasPendingQuestion,
}));

import { sessionController } from '../sessionController';

function makeRes() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response & {
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
}

const req = (over: Partial<Request> = {}) =>
  ({ params: { projectSlug: 'p', sessionId: 's1' }, body: {}, t: (key: string) => key, ...over }) as unknown as Request;

beforeEach(() => {
  vi.clearAllMocks();
  mockIsValidPathParam.mockReturnValue(true);
  mockSessionFileExists.mockReturnValue(false);
  mockListFilelessSessionIds.mockResolvedValue(new Set<string>());
  mockIsSessionStreaming.mockReturnValue(false);
  mockSessionHasPendingQuestion.mockReturnValue(false);
  mockRecordSessionOrigin.mockResolvedValue(undefined);
});

describe('recordOrigin', () => {
  it('records the action id', async () => {
    const res = makeRes();
    await sessionController.recordOrigin(req({ body: { origin: 'bmad:start-dev:5.8' } }), res);
    expect(mockRecordSessionOrigin).toHaveBeenCalledWith('p', 's1', 'bmad:start-dev:5.8', undefined);
    expect(res.json).toHaveBeenCalledWith({ sessionId: 's1', origin: 'bmad:start-dev:5.8' });
  });

  it.each([[undefined], [''], ['  '], ['a\nb'], ['x'.repeat(201)], [42]])('refuses origin %j', async (origin) => {
    const res = makeRes();
    await sessionController.recordOrigin(req({ body: { origin } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockRecordSessionOrigin).not.toHaveBeenCalled();
  });

  it('refuses an unsafe path before writing', async () => {
    mockIsValidPathParam.mockReturnValue(false);
    const res = makeRes();
    await sessionController.recordOrigin(req({ body: { origin: 'bmad:x' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockRecordSessionOrigin).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown project', async () => {
    mockRecordSessionOrigin.mockRejectedValue(Object.assign(new Error('nope'), { code: 'PROJECT_NOT_FOUND' }));
    const res = makeRes();
    await sessionController.recordOrigin(req({ body: { origin: 'bmad:x' } }), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('forgetOrigin', () => {
  it('stops tracking the conversation', async () => {
    mockForgetSessionOrigin.mockResolvedValue(undefined);
    const res = makeRes();
    await sessionController.forgetOrigin(req(), res);
    expect(mockForgetSessionOrigin).toHaveBeenCalledWith('p', 's1');
    expect(res.json).toHaveBeenCalledWith({ sessionId: 's1' });
  });

  it('refuses an unsafe path before writing', async () => {
    mockIsValidPathParam.mockReturnValue(false);
    const res = makeRes();
    await sessionController.forgetOrigin(req(), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockForgetSessionOrigin).not.toHaveBeenCalled();
  });
});

describe('listOrigins', () => {
  it('keeps conversations that still exist, newest first, with their live state', async () => {
    mockReadSessionOriginsBySlug.mockResolvedValue({
      claude: { origin: 'bmad:review-story:5.8', startedAt: '2026-10-01T00:00:00.000Z' },
      codex: { origin: 'grovespec:implement:T1', startedAt: '2026-10-03T00:00:00.000Z' },
      booting: { origin: 'weavedoc-offer:write', startedAt: '2026-10-04T00:00:00.000Z' },
      deleted: { origin: 'bmad:create-story:5.9', startedAt: '2026-10-05T00:00:00.000Z' },
    });
    mockSessionFileExists.mockImplementation((_slug, id) => id === 'claude');
    mockListFilelessSessionIds.mockResolvedValue(new Set(['codex']));
    mockIsSessionStreaming.mockImplementation((id) => id === 'booting');
    mockSessionHasPendingQuestion.mockImplementation((id) => id === 'booting');

    const res = makeRes();
    await sessionController.listOrigins(req(), res);

    expect(res.json).toHaveBeenCalledWith({
      sessions: [
        { sessionId: 'booting', origin: 'weavedoc-offer:write', startedAt: '2026-10-04T00:00:00.000Z', isStreaming: true, hasPendingQuestion: true },
        { sessionId: 'codex', origin: 'grovespec:implement:T1', startedAt: '2026-10-03T00:00:00.000Z' },
        { sessionId: 'claude', origin: 'bmad:review-story:5.8', startedAt: '2026-10-01T00:00:00.000Z' },
      ],
    });
  });

  it('skips the Codex index read when nothing is recorded', async () => {
    mockReadSessionOriginsBySlug.mockResolvedValue({});
    const res = makeRes();
    await sessionController.listOrigins(req(), res);
    expect(mockListFilelessSessionIds).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ sessions: [] });
  });
});

describe('RU-04.2.1 v2 #10 — the round of a repeating step', () => {
  it('records the round with the action id', async () => {
    const res = makeRes();
    await sessionController.recordOrigin(req({ body: { origin: 'grovespec:review:TASK-4', round: 'fixed|3,in-progress' } }), res);
    expect(mockRecordSessionOrigin).toHaveBeenCalledWith('p', 's1', 'grovespec:review:TASK-4', 'fixed|3,in-progress');
  });

  it.each([[''], ['a\nb'], ['x'.repeat(201)], [42]])('refuses round %j', async (round) => {
    const res = makeRes();
    await sessionController.recordOrigin(req({ body: { origin: 'bmad:x', round } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockRecordSessionOrigin).not.toHaveBeenCalled();
  });

  it('lists the round back with the record', async () => {
    mockReadSessionOriginsBySlug.mockResolvedValue({
      qa: { origin: 'bmad:review-fixed:5.8', round: 'rev:abc', startedAt: '2026-10-01T00:00:00.000Z' },
    });
    mockSessionFileExists.mockReturnValue(true);
    const res = makeRes();
    await sessionController.listOrigins(req(), res);
    expect(res.json).toHaveBeenCalledWith({
      sessions: [{ sessionId: 'qa', origin: 'bmad:review-fixed:5.8', round: 'rev:abc', startedAt: '2026-10-01T00:00:00.000Z' }],
    });
  });
});
