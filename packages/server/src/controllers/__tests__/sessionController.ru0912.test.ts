/**
 * RU-09.1.2 v2 — the session controller: a search keeps only the waiting rows it matches
 * (#11), a delete refuses a session a script run holds (#17) and judges again after the
 * engine release (#12), a failed delete logs its cause (#42), and an export name cut never splits
 * a surrogate pair (#25), and a conversation waiting for an answer is told apart, stopped and
 * deleted only on the person's confirmation (#46).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const m = vi.hoisted(() => ({
  listSessionsBySlug: vi.fn(),
  isSessionStreaming: vi.fn((_id: string) => false),
  isSessionAwaitingAnswer: vi.fn((_id: string) => false),
  stopConversationsAndAwaitTurnEnd: vi.fn(async (_ids: string[]) => ({ stoppedTurns: 1, unfinished: [] as string[] })),
  order: [] as string[],
  getSessionRunnerOwner: vi.fn((_id: string): unknown => undefined),
  deleteSessionWithCleanup: vi.fn(),
  deleteSessionsWithCleanup: vi.fn(),
  exportSessionMarkdown: vi.fn(),
  getActiveStreamMetaByProject: vi.fn((): Array<{ sessionId: string; firstPrompt: string }> => []),
  warn: vi.fn(),
}));

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({ warn: m.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../services/sessionService', () => ({
  sessionService: {
    listSessionsBySlug: m.listSessionsBySlug,
    isValidPathParam: vi.fn(() => true),
    sessionFileExists: vi.fn(() => false),
    listFilelessSessionIds: vi.fn(async () => new Set<string>()),
    truncateFirstPrompt: vi.fn((s: string) => s),
    matchesMetadata: (id: string, prompt: string, q: string, names?: Record<string, string>) =>
      id.toLowerCase().includes(q) || prompt.toLowerCase().includes(q) || !!names?.[id]?.toLowerCase().includes(q),
  },
}));
vi.mock('../../services/projectService', () => ({
  projectService: {
    readSessionNamesBySlug: vi.fn(async () => ({})),
    readPinnedSessionsBySlug: vi.fn(async () => []),
    readUnreadSessionsBySlug: vi.fn(async () => []),
  },
}));
vi.mock('../../services/backgroundTaskService', () => ({
  backgroundTaskService: { countsForSessions: vi.fn(async () => new Map()) },
}));
vi.mock('../../services/sessionTidyService', () => ({
  deleteSessionWithCleanup: m.deleteSessionWithCleanup,
  deleteSessionsWithCleanup: m.deleteSessionsWithCleanup,
  exportSessionMarkdown: m.exportSessionMarkdown,
  markAllSessionsRead: vi.fn(),
  normalizeSessionName: vi.fn(),
}));
vi.mock('../../handlers/websocket', () => ({
  getActiveStreamStartTimes: vi.fn(() => new Map()),
  getJoinedSessionIdsByProject: vi.fn(() => new Set<string>()),
  getActiveStreamMetaByProject: m.getActiveStreamMetaByProject,
  sessionHasPendingQuestion: vi.fn(() => false),
  isSessionStreaming: m.isSessionStreaming,
  isSessionAwaitingAnswer: m.isSessionAwaitingAnswer,
  stopConversationsAndAwaitTurnEnd: m.stopConversationsAndAwaitTurnEnd,
  kickSessionViewers: vi.fn(),
  kickAllSessionViewers: vi.fn(),
}));
vi.mock('../../services/runnerOwnerSurface', () => ({ getSessionRunnerOwner: m.getSessionRunnerOwner }));
vi.mock('../../services/scriptRunnerHubService', () => ({ scriptRunnerHub: { sessionGroupOf: vi.fn(() => undefined) } }));

import { sessionController } from '../sessionController';

function makeRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
    send: vi.fn(),
  };
  return res as typeof res & Response;
}
const makeReq = (over: Partial<Request>) => ({ params: { projectSlug: 'p' }, query: {}, body: {}, t: (k: string) => k, ...over }) as unknown as Request;

beforeEach(() => {
  vi.clearAllMocks();
  m.isSessionStreaming.mockReturnValue(false);
  m.isSessionAwaitingAnswer.mockReturnValue(false);
  m.getSessionRunnerOwner.mockReturnValue(undefined);
  m.order.length = 0;
  m.getActiveStreamMetaByProject.mockReturnValue([]);
});

describe('sessionController — RU-09.1.2 v2', () => {
  it('a search keeps only the waiting rows it matches (#11)', async () => {
    m.listSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
    m.getActiveStreamMetaByProject.mockReturnValue([
      { sessionId: 'w-coffee', firstPrompt: 'coffee' },
      { sessionId: 'w-needle', firstPrompt: 'find the needle' },
    ]);
    const res = makeRes();
    await sessionController.list(makeReq({ query: { query: 'needle', limit: '20' } }), res);
    const body = res.json.mock.calls[0][0] as { sessions: Array<{ sessionId: string }> };
    expect(body.sessions.map((s) => s.sessionId)).toEqual(['w-needle']);
  });

  it('a delete refuses a session a script run holds — single and batch (#17)', async () => {
    m.getSessionRunnerOwner.mockImplementation((id: string) => (id === 'held' ? { instanceId: 'run-1' } : undefined));

    const single = makeRes();
    await sessionController.delete(makeReq({ params: { projectSlug: 'p', sessionId: 'held' } }), single);
    expect(single.status).toHaveBeenCalledWith(409);
    expect(single.json).toHaveBeenCalledWith({ error: { code: 'SESSION_RUNNER_HELD', message: 'session.error.runnerHeldDelete' } });
    expect(m.deleteSessionWithCleanup).not.toHaveBeenCalled();

    m.deleteSessionsWithCleanup.mockResolvedValue({ deleted: 1, failed: 0, skipped: [] });
    const batch = makeRes();
    await sessionController.deleteBatch(makeReq({ body: { sessionIds: ['held', 'free'] } }), batch);
    expect(m.deleteSessionsWithCleanup).toHaveBeenCalledWith('p', ['free'], expect.any(Function));
    expect(batch.json).toHaveBeenCalledWith({ deleted: 1, failed: 0, skipped: ['held'] });
  });

  it('a turn that starts during the engine release keeps its session (#12)', async () => {
    // Not running at the check; running by the time the release returns.
    m.isSessionStreaming.mockReturnValueOnce(false).mockReturnValue(true);
    m.deleteSessionWithCleanup.mockImplementation(async (_slug: string, id: string, stillDeletable?: (id: string) => boolean) => {
      if (stillDeletable && !stillDeletable(id)) throw Object.assign(new Error('busy'), { code: 'SESSION_BUSY' });
    });
    const res = makeRes();
    await sessionController.delete(makeReq({ params: { projectSlug: 'p', sessionId: 's1' } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: { code: 'SESSION_STREAMING', message: 'session.error.streamingDelete' } });
  });

  it('a delete that fails answers 500 and leaves its cause in the server log — single and batch (#42)', async () => {
    m.deleteSessionWithCleanup.mockRejectedValue(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }));
    const single = makeRes();
    await sessionController.delete(makeReq({ params: { projectSlug: 'p', sessionId: 's1' } }), single);
    expect(single.status).toHaveBeenCalledWith(500);
    expect(single.json).toHaveBeenCalledWith({ error: { code: 'SESSION_DELETE_ERROR', message: 'session.error.deleteError' } });
    expect(m.warn).toHaveBeenCalledWith(expect.stringContaining('p/s1 (EPERM)'), 'EPERM: operation not permitted');

    m.warn.mockClear();
    m.deleteSessionsWithCleanup.mockRejectedValue(new Error('index unreadable'));
    const batch = makeRes();
    await sessionController.deleteBatch(makeReq({ body: { sessionIds: ['s1'] } }), batch);
    expect(batch.status).toHaveBeenCalledWith(500);
    expect(m.warn).toHaveBeenCalledWith(expect.stringContaining('batch delete failed for p'), 'index unreadable');
  });

  it('an export name cut at 80 never splits an emoji (#25)', async () => {
    m.exportSessionMarkdown.mockResolvedValue({ markdown: '# s', sessionName: `${'a'.repeat(79)}😀tail`, provider: 'claude' });
    const res = makeRes();
    await sessionController.export(makeReq({ params: { projectSlug: 'p', sessionId: 's1' } }), res);
    expect(res.send).toHaveBeenCalledWith('# s');
    const disposition = res.setHeader.mock.calls.find(([name]) => name === 'Content-Disposition')![1] as string;
    expect(disposition).toContain(encodeURIComponent(`${'a'.repeat(79)}😀.md`));
  });
});

describe('sessionController — a conversation waiting for an answer (RU-09.1.2 v2 #46)', () => {
  /** 'ask'/'ask2' wait for an answer (their turns run), 'gen' generates, 'held' is a script run's and waits too. */
  function states() {
    m.isSessionStreaming.mockImplementation((id: string) => ['ask', 'ask2', 'gen', 'held'].includes(id));
    m.isSessionAwaitingAnswer.mockImplementation((id: string) => ['ask', 'ask2', 'held'].includes(id));
    m.getSessionRunnerOwner.mockImplementation((id: string) => (id === 'held' ? { instanceId: 'run-1' } : undefined));
  }
  const del = (sessionId: string, query: Record<string, string> = {}) =>
    makeReq({ params: { projectSlug: 'p', sessionId }, query });

  it('without the confirmation, refuses with its own code — not "streaming"', async () => {
    states();
    const res = makeRes();
    await sessionController.delete(del('ask'), res);
    // Before: 409 SESSION_STREAMING, the same as a generating turn.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: { code: 'SESSION_AWAITING_ANSWER', message: 'session.error.awaitingAnswerDelete' } });
    expect(m.stopConversationsAndAwaitTurnEnd).not.toHaveBeenCalled();
    expect(m.deleteSessionWithCleanup).not.toHaveBeenCalled();
  });

  it('with the confirmation, stops it in the judgment step and deletes only after the stopped turn ended', async () => {
    states();
    let endTurn!: () => void;
    m.stopConversationsAndAwaitTurnEnd.mockImplementation(async (ids: string[]) => {
      m.order.push(`stop:${ids.join(',')}`);
      await new Promise<void>((resolve) => { endTurn = resolve; });
      m.isSessionStreaming.mockReturnValue(false);
      m.isSessionAwaitingAnswer.mockReturnValue(false);
      m.order.push('ended');
      return { stoppedTurns: 1, unfinished: [] };
    });
    m.deleteSessionWithCleanup.mockImplementation(async (_slug: string, id: string, stillDeletable: (id: string) => boolean) => {
      m.order.push(`delete:${id}:${stillDeletable(id)}`);
    });
    const res = makeRes();
    const pending = sessionController.delete(del('ask', { stopAwaiting: '1' }), res);
    // The stop started synchronously with the judgment — nothing deleted yet.
    expect(m.order).toEqual(['stop:ask']);
    await Promise.resolve();
    expect(m.deleteSessionWithCleanup).not.toHaveBeenCalled();
    endTurn();
    await pending;
    expect(m.order).toEqual(['stop:ask', 'ended', 'delete:ask:true']);
    expect(res.json).toHaveBeenCalledWith({ success: true });
  });

  it("with the confirmation, still refuses a generating turn and a script run's turn parked on a card", async () => {
    states();
    const gen = makeRes();
    await sessionController.delete(del('gen', { stopAwaiting: '1' }), gen);
    expect(gen.json).toHaveBeenCalledWith({ error: { code: 'SESSION_STREAMING', message: 'session.error.streamingDelete' } });
    const held = makeRes();
    await sessionController.delete(del('held', { stopAwaiting: '1' }), held);
    // Before: the streaming refusal came first, so a run's waiting turn read "streaming".
    expect(held.json).toHaveBeenCalledWith({ error: { code: 'SESSION_RUNNER_HELD', message: 'session.error.runnerHeldDelete' } });
    expect(m.stopConversationsAndAwaitTurnEnd).not.toHaveBeenCalled();
    expect(m.deleteSessionWithCleanup).not.toHaveBeenCalled();
  });

  it('does not delete when the stopped turn outlasts the wait', async () => {
    states();
    m.stopConversationsAndAwaitTurnEnd.mockResolvedValue({ stoppedTurns: 1, unfinished: ['ask'] });
    const res = makeRes();
    await sessionController.delete(del('ask', { stopAwaiting: '1' }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: { code: 'SESSION_STOP_TIMEOUT', message: 'session.error.stopTimeoutDelete' } });
    expect(m.deleteSessionWithCleanup).not.toHaveBeenCalled();
  });

  it('a batch stops and deletes the waiting ones only with the confirmation; generating and held ones are skipped', async () => {
    states();
    m.stopConversationsAndAwaitTurnEnd.mockImplementation(async () => {
      m.isSessionStreaming.mockImplementation((id: string) => ['ask2', 'gen', 'held'].includes(id));
      m.isSessionAwaitingAnswer.mockImplementation((id: string) => id === 'held');
      return { stoppedTurns: 2, unfinished: ['ask2'] };
    });
    m.deleteSessionsWithCleanup.mockResolvedValue({ deleted: 2, failed: 0, skipped: [] });
    const res = makeRes();
    await sessionController.deleteBatch(makeReq({ body: { sessionIds: ['ask', 'ask2', 'gen', 'held', 'free'], stopAwaiting: true } }), res);
    expect(m.stopConversationsAndAwaitTurnEnd).toHaveBeenCalledWith(['ask', 'ask2']);
    expect(m.deleteSessionsWithCleanup).toHaveBeenCalledWith('p', ['ask', 'free'], expect.any(Function));
    expect(res.json).toHaveBeenCalledWith({ deleted: 2, failed: 0, skipped: ['ask2', 'gen', 'held'] });

    vi.clearAllMocks();
    states();
    m.deleteSessionsWithCleanup.mockResolvedValue({ deleted: 1, failed: 0, skipped: [] });
    const plain = makeRes();
    await sessionController.deleteBatch(makeReq({ body: { sessionIds: ['ask', 'free'] } }), plain);
    expect(m.stopConversationsAndAwaitTurnEnd).not.toHaveBeenCalled();
    expect(m.deleteSessionsWithCleanup).toHaveBeenCalledWith('p', ['free'], expect.any(Function));
    expect(plain.json).toHaveBeenCalledWith({ deleted: 1, failed: 0, skipped: ['ask'] });
  });

  it('marks a waiting row in the list', async () => {
    m.listSessionsBySlug.mockResolvedValue({
      sessions: [
        { sessionId: 'ask', firstPrompt: 'q', messageCount: 1, created: '', modified: '' },
        { sessionId: 'gen', firstPrompt: 'g', messageCount: 1, created: '', modified: '' },
      ],
      total: 2,
    });
    m.isSessionAwaitingAnswer.mockImplementation((id: string) => id === 'ask');
    const res = makeRes();
    await sessionController.list(makeReq({ query: {} }), res);
    const body = res.json.mock.calls[0][0] as { sessions: Array<{ sessionId: string; isAwaitingAnswer?: boolean }> };
    expect(body.sessions.find((s) => s.sessionId === 'ask')?.isAwaitingAnswer).toBe(true);
    expect(body.sessions.find((s) => s.sessionId === 'gen')?.isAwaitingAnswer).toBeUndefined();
  });
});
