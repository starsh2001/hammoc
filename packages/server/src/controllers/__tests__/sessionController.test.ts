/**
 * Session Controller Tests
 * [Source: Story 3.3 - Task 3]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Request, Response } from 'express';
import { SESSION_ERRORS } from '@hammoc/shared';

// Create hoisted mocks
const {
  mockListSessionsBySlug,
  mockIsValidPathParam,
  mockSessionFileExists,
  mockReadSessionNamesBySlug,
  mockReadPinnedSessionsBySlug,
  mockGetActiveStreamStartTimes,
  mockGetJoinedSessionIdsByProject,
  mockGetActiveStreamMetaByProject,
  mockTruncateFirstPrompt,
  mockListFilelessSessionIds,
  mockReadUnreadSessionsBySlug,
  mockClearAllUnreadSessions,
  mockBroadcastSessionsRead,
  mockKickSessionViewers,
  mockKickAllSessionViewers,
  mockSessionHasPendingQuestion,
} = vi.hoisted(() => ({
  mockReadUnreadSessionsBySlug: vi.fn(),
  mockClearAllUnreadSessions: vi.fn(),
  mockBroadcastSessionsRead: vi.fn(),
  mockKickSessionViewers: vi.fn(),
  mockKickAllSessionViewers: vi.fn(),
  mockListSessionsBySlug: vi.fn(),
  mockIsValidPathParam: vi.fn(() => true),
  mockSessionFileExists: vi.fn(() => false),
  mockListFilelessSessionIds: vi.fn(),
  mockReadSessionNamesBySlug: vi.fn(),
  mockReadPinnedSessionsBySlug: vi.fn(),
  mockGetActiveStreamStartTimes: vi.fn(),
  mockGetJoinedSessionIdsByProject: vi.fn(),
  mockGetActiveStreamMetaByProject: vi.fn(),
  mockTruncateFirstPrompt: vi.fn((s: string) => s),
  mockSessionHasPendingQuestion: vi.fn(() => false),
}));

// Mock sessionService
vi.mock('../../services/sessionService', () => ({
  sessionService: {
    listSessionsBySlug: mockListSessionsBySlug,
    isValidPathParam: mockIsValidPathParam,
    sessionFileExists: mockSessionFileExists,
    listFilelessSessionIds: mockListFilelessSessionIds,
    truncateFirstPrompt: mockTruncateFirstPrompt,
  },
}));

// Mock projectService
vi.mock('../../services/projectService', () => ({
  projectService: {
    readSessionNamesBySlug: mockReadSessionNamesBySlug,
    readPinnedSessionsBySlug: mockReadPinnedSessionsBySlug,
    readUnreadSessionsBySlug: mockReadUnreadSessionsBySlug,
    setSessionUnread: vi.fn().mockResolvedValue(false),
    clearAllUnreadSessions: mockClearAllUnreadSessions,
  },
}));

// Mock websocket handler
vi.mock('../../handlers/websocket', () => ({
  getActiveStreamStartTimes: mockGetActiveStreamStartTimes,
  getJoinedSessionIdsByProject: mockGetJoinedSessionIdsByProject,
  getActiveStreamMetaByProject: mockGetActiveStreamMetaByProject,
  // list() consults the pending-question badge for every row; leaving this export off the
  // mock made the whole happy path 500 (TypeError swallowed by the list error handler).
  sessionHasPendingQuestion: mockSessionHasPendingQuestion,
  // RU-09.1.2 v2 #46: the awaiting-answer row mark (and the delete judgment).
  isSessionAwaitingAnswer: vi.fn(() => false),
  broadcastSessionsRead: mockBroadcastSessionsRead,
  kickSessionViewers: mockKickSessionViewers,
  kickAllSessionViewers: mockKickAllSessionViewers,
}));

import { sessionController } from '../sessionController';

describe('sessionController', () => {
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockReq = {
      params: { projectSlug: 'test-project' },
      query: {},
      t: vi.fn((key: string) => key),
      language: 'en',
    };

    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    // Default mocks for supporting services (after clearAllMocks)
    mockIsValidPathParam.mockReturnValue(true);
    mockSessionFileExists.mockReturnValue(false);
    mockListFilelessSessionIds.mockResolvedValue(new Set<string>());
    mockGetActiveStreamStartTimes.mockReturnValue(new Map());
    mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>());
    mockGetActiveStreamMetaByProject.mockReturnValue([]);
    mockTruncateFirstPrompt.mockImplementation((s: string) => s);
    mockReadSessionNamesBySlug.mockResolvedValue({});
    mockReadPinnedSessionsBySlug.mockResolvedValue([]);
    mockReadUnreadSessionsBySlug.mockResolvedValue([]);
    mockClearAllUnreadSessions.mockResolvedValue([]);
    mockSessionHasPendingQuestion.mockReturnValue(false);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('list', () => {
    it('should return 200 with session list on success', async () => {
      const mockSessions = [
        {
          sessionId: 's1',
          firstPrompt: 'Test prompt',
          messageCount: 5,
          created: '2026-01-15T09:30:00Z',
          modified: '2026-01-31T14:22:00Z',
        },
      ];
      mockListSessionsBySlug.mockResolvedValue({ sessions: mockSessions, total: 1 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('test-project', expect.objectContaining({
        includeEmpty: false,
        limit: 0,
        offset: 0,
      }));
      expect(mockRes.json).toHaveBeenCalledWith({
        sessions: mockSessions,
        total: 1,
        hasMore: false,
      });
    });

    it('should return 200 with empty session list', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({
        sessions: [],
        total: 0,
        hasMore: false,
      });
    });

    it('should return 404 for non-existent project', async () => {
      mockListSessionsBySlug.mockResolvedValue(null);

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(SESSION_ERRORS.PROJECT_NOT_FOUND.httpStatus);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: SESSION_ERRORS.PROJECT_NOT_FOUND.code,
          message: 'session.error.projectNotFound',
        },
      });
    });

    it('should return 500 on service error', async () => {
      mockListSessionsBySlug.mockRejectedValue(new Error('Database error'));

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(SESSION_ERRORS.SESSION_LIST_ERROR.httpStatus);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: SESSION_ERRORS.SESSION_LIST_ERROR.code,
          message: 'session.error.listError',
        },
      });
    });

    it('should use projectSlug from request params', async () => {
      mockReq.params = { projectSlug: 'my-custom-project-slug' };
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('my-custom-project-slug', expect.objectContaining({
        includeEmpty: false,
      }));
    });

    it('should pass query and searchContent to service', async () => {
      mockReq.query = { query: '  hello  ', searchContent: 'true' };
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({ s1: 'My Session' });

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('test-project', expect.objectContaining({
        query: 'hello',
        searchContent: true,
        sessionNames: { s1: 'My Session' },
      }));
    });

    it('should truncate query to 200 chars', async () => {
      mockReq.query = { query: 'A'.repeat(250) };
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('test-project', expect.objectContaining({
        query: 'A'.repeat(200),
      }));
    });

    it('should treat empty query as undefined', async () => {
      mockReq.query = { query: '   ' };
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('test-project', expect.objectContaining({
        query: undefined,
      }));
    });

    it('should parse contentScanLimit and surface contentScan in the response', async () => {
      mockReq.query = { query: 'x', searchContent: 'true', contentScanLimit: '200' };
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0, contentScan: { scanned: 200, scannable: 340 } });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('test-project', expect.objectContaining({
        contentScanLimit: 200,
      }));
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        contentScan: { scanned: 200, scannable: 340 },
      }));
    });

    it('should floor contentScanLimit at 100 and ignore malformed values', async () => {
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockReadSessionNamesBySlug.mockResolvedValue({});
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });

      // Below the floor → clamped up to 100
      mockReq.query = { query: 'x', searchContent: 'true', contentScanLimit: '40' };
      await sessionController.list(mockReq as Request, mockRes as Response);
      expect(mockListSessionsBySlug).toHaveBeenLastCalledWith('test-project', expect.objectContaining({
        contentScanLimit: 100,
      }));

      // Non-numeric → undefined (service applies its default)
      mockReq.query = { query: 'x', searchContent: 'true', contentScanLimit: 'abc' };
      await sessionController.list(mockReq as Request, mockRes as Response);
      expect(mockListSessionsBySlug).toHaveBeenLastCalledWith('test-project', expect.objectContaining({
        contentScanLimit: undefined,
      }));
    });

    it('should reject invalid projectSlug with INVALID_PATH', async () => {
      mockReq.params = { projectSlug: '../malicious' };
      mockIsValidPathParam.mockReturnValueOnce(false);

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(SESSION_ERRORS.INVALID_PATH.httpStatus);
      expect(mockListSessionsBySlug).not.toHaveBeenCalled();
    });

    // Waiting-session merge (CLI boot window): a running background stream whose JSONL
    // file does not exist yet must appear in the list even after the client left the
    // session view (so it is NOT in joinedIds). Regression guard for the disappearing
    // just-started CLI session.
    it('should merge a file-less running stream as a waiting session even when not joined', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>()); // client navigated away
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['cli-1', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'cli-1', firstPrompt: 'review story 1.7' }]);
      mockSessionFileExists.mockReturnValue(false); // JSONL not written yet

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions).toHaveLength(1);
      expect(arg.sessions[0]).toMatchObject({
        sessionId: 'cli-1',
        firstPrompt: 'review story 1.7',
        isWaiting: true,
        isStreaming: true,
      });
      // Waiting rows are excluded from pagination totals
      expect(arg.total).toBe(0);
      expect(arg.hasMore).toBe(false);
    });

    it('should not duplicate a session that is both joined and an active stream', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>(['cli-1']));
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['cli-1', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'cli-1', firstPrompt: 'hello' }]);
      mockSessionFileExists.mockReturnValue(false);

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions.filter((s: { sessionId: string }) => s.sessionId === 'cli-1')).toHaveLength(1);
      expect(arg.sessions[0].firstPrompt).toBe('hello');
    });

    it('should not merge an active stream once its JSONL file exists', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['cli-1', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'cli-1', firstPrompt: 'hi' }]);
      mockSessionFileExists.mockReturnValue(true); // file now on disk → real list owns it

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions).toHaveLength(0);
    });

    // Epic 41: a codex session has NO JSONL by design — its sessions-index entry is the
    // record and the list already carries its row. File existence alone would report it
    // as record-less mid-turn, adding a second (provider-less) row for the same session.
    it('should not merge a streaming codex session that already has an index record', async () => {
      const codexId = '019fb6e3-5d0f-71b3-bcd3-6b28e0ba3056';
      mockListSessionsBySlug.mockResolvedValue({
        sessions: [{
          sessionId: codexId,
          firstPrompt: 'analyze this project',
          messageCount: 3,
          created: '2026-07-30T09:00:00Z',
          modified: '2026-07-31T10:00:00Z',
          provider: 'codex',
        }],
        total: 1,
      });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([[codexId, 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: codexId, firstPrompt: 'analyze this project' }]);
      mockSessionFileExists.mockReturnValue(false); // fileless by design, never becomes true
      mockListFilelessSessionIds.mockResolvedValue(new Set([codexId]));

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions).toHaveLength(1);
      expect(arg.sessions[0]).toMatchObject({ sessionId: codexId, provider: 'codex', isStreaming: true });
      expect(arg.sessions[0].isWaiting).toBeUndefined();
    });

    it('should still merge a codex session that has no index record yet', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['codex-boot', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'codex-boot', firstPrompt: 'hello codex' }]);
      mockSessionFileExists.mockReturnValue(false);
      mockListFilelessSessionIds.mockResolvedValue(new Set<string>()); // upsert has not landed yet

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions).toHaveLength(1);
      expect(arg.sessions[0]).toMatchObject({ sessionId: 'codex-boot', isWaiting: true, isStreaming: true });
    });

    // RU-09.1.2 v2 verify21 신규-B (#48): a record-less waiting row says only what is known of its
    // engine — the running turn's, or "undecided" when the conversation is only open (not the
    // absent-provider ⇒ Claude rule of pre-41.3 records).
    describe("RU-09.1.2 v2 verify21 신규-B — the engine of a record-less waiting row", () => {
      const waitingRow = async () => {
        await sessionController.list(mockReq as Request, mockRes as Response);
        const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(arg.sessions).toHaveLength(1);
        return arg.sessions[0];
      };
      beforeEach(() => {
        mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
        mockSessionFileExists.mockReturnValue(false);
        mockListFilelessSessionIds.mockResolvedValue(new Set<string>());
      });

      it("only open (a socket joined, no turn): engine undecided, no provider", async () => {
        mockGetJoinedSessionIdsByProject.mockReturnValue(new Set(["opened"]));
        mockGetActiveStreamStartTimes.mockReturnValue(new Map());
        mockGetActiveStreamMetaByProject.mockReturnValue([]);
        const row = await waitingRow();
        expect(row).toMatchObject({ sessionId: "opened", isWaiting: true, providerUnknown: true });
        expect(row.provider).toBeUndefined();
      });

      it.each(["codex", "claude"] as const)("first %s turn running: the stream's engine", async (provider) => {
        mockGetJoinedSessionIdsByProject.mockReturnValue(new Set(["boot"]));
        mockGetActiveStreamStartTimes.mockReturnValue(new Map([["boot", 1700000000000]]));
        mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: "boot", firstPrompt: "hi", provider }]);
        const row = await waitingRow();
        expect(row).toMatchObject({ sessionId: "boot", isWaiting: true, isStreaming: true, provider });
        expect(row.providerUnknown).toBeUndefined();
      });

      it("a recorded row is as before (an old record carries no provider and no undecided mark)", async () => {
        mockListSessionsBySlug.mockResolvedValue({
          sessions: [{ sessionId: "old", firstPrompt: "x", messageCount: 2, created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z" }],
          total: 1,
        });
        mockGetJoinedSessionIdsByProject.mockReturnValue(new Set(["old"]));
        mockGetActiveStreamStartTimes.mockReturnValue(new Map());
        mockGetActiveStreamMetaByProject.mockReturnValue([]);
        mockSessionFileExists.mockReturnValue(true);
        const row = await waitingRow();
        expect(row.provider).toBeUndefined();
        expect(row.providerUnknown).toBeUndefined();
      });
    });

    it('should not read the index when there are no waiting candidates', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map());
      mockGetActiveStreamMetaByProject.mockReturnValue([]);
      mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>());

      await sessionController.list(mockReq as Request, mockRes as Response);

      expect(mockListFilelessSessionIds).not.toHaveBeenCalled();
    });

    it('should not merge waiting sessions on later pages (offset>0)', async () => {
      mockReq.query = { limit: '20', offset: '20' };
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 50 });
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['cli-1', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'cli-1', firstPrompt: 'hi' }]);
      mockSessionFileExists.mockReturnValue(false);

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions).toHaveLength(0); // waiting merge only on first page
    });

    it('marks unread sessions from the sidecar list', async () => {
      mockListSessionsBySlug.mockResolvedValue({
        sessions: [{ sessionId: 'a' }, { sessionId: 'b' }],
        total: 2,
      });
      mockReadUnreadSessionsBySlug.mockResolvedValue(['b']);

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions[0].unread).toBeUndefined();
      expect(arg.sessions[1].unread).toBe(true);
    });

    // BS-25 (AC3): the list badge is a pull path — the row reads the live parked-question
    // probe at request time, so a question that parked while NO socket was open (no tab
    // received session:question-change) still surfaces on the next list fetch. The
    // session is a background stream nobody is viewing (not in joinedIds).
    it('flags hasPendingQuestion on an unviewed streaming session whose question parked with no socket open', async () => {
      mockListSessionsBySlug.mockResolvedValue({
        sessions: [{ sessionId: 'parked' }, { sessionId: 'idle' }],
        total: 2,
      });
      mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>()); // no viewer at all
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['parked', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'parked', firstPrompt: 'run the suite' }]);
      mockSessionFileExists.mockReturnValue(true);
      mockSessionHasPendingQuestion.mockImplementation((id: string) => id === 'parked');

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions[0]).toMatchObject({ sessionId: 'parked', isStreaming: true, hasPendingQuestion: true });
      expect(arg.sessions[0].isWaiting).toBeUndefined();
      expect(arg.sessions[1].hasPendingQuestion).toBeUndefined();
    });

    it('flags hasPendingQuestion on a file-less waiting row too (question parked before the JSONL landed)', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
      mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>());
      mockGetActiveStreamStartTimes.mockReturnValue(new Map([['boot', 1700000000000]]));
      mockGetActiveStreamMetaByProject.mockReturnValue([{ sessionId: 'boot', firstPrompt: 'hi' }]);
      mockSessionFileExists.mockReturnValue(false);
      mockSessionHasPendingQuestion.mockImplementation((id: string) => id === 'boot');

      await sessionController.list(mockReq as Request, mockRes as Response);

      const arg = (mockRes.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(arg.sessions[0]).toMatchObject({ sessionId: 'boot', isWaiting: true, hasPendingQuestion: true });
    });
  });

  describe('kickViewers / kickAllViewers', () => {
    it('kicks one session room, sparing the requester socket from the header', async () => {
      mockReq.params = { projectSlug: 'test-project', sessionId: 'sess-1' };
      mockReq.get = vi.fn((name: string) => (name === 'X-Hammoc-Socket-Id' ? 'sock-me' : undefined)) as never;
      mockKickSessionViewers.mockReturnValue(2);

      await sessionController.kickViewers(mockReq as Request, mockRes as Response);

      expect(mockKickSessionViewers).toHaveBeenCalledWith('sess-1', 'sock-me');
      expect(mockRes.json).toHaveBeenCalledWith({ kicked: 2 });
    });

    it('kicks every session room in the project', async () => {
      mockReq.get = vi.fn(() => undefined) as never;
      mockKickAllSessionViewers.mockReturnValue(3);

      await sessionController.kickAllViewers(mockReq as Request, mockRes as Response);

      expect(mockKickAllSessionViewers).toHaveBeenCalledWith('test-project', undefined);
      expect(mockRes.json).toHaveBeenCalledWith({ kicked: 3 });
    });

    it('rejects an invalid path param without kicking', async () => {
      mockIsValidPathParam.mockReturnValue(false);
      mockReq.params = { projectSlug: 'bad..slug', sessionId: 's' };

      await sessionController.kickViewers(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockKickSessionViewers).not.toHaveBeenCalled();
    });
  });

  describe('markAllRead', () => {
    it('clears every mark and broadcasts the cleared sessions', async () => {
      mockClearAllUnreadSessions.mockResolvedValue(['a', 'b']);

      await sessionController.markAllRead(mockReq as Request, mockRes as Response);

      expect(mockClearAllUnreadSessions).toHaveBeenCalledWith('test-project');
      expect(mockBroadcastSessionsRead).toHaveBeenCalledWith('test-project', ['a', 'b']);
      expect(mockRes.json).toHaveBeenCalledWith({ cleared: 2 });
    });

    it('reports zero cleared when nothing was unread', async () => {
      mockClearAllUnreadSessions.mockResolvedValue([]);

      await sessionController.markAllRead(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ cleared: 0 });
    });

    it('rejects an invalid project slug before touching the sidecar', async () => {
      mockIsValidPathParam.mockReturnValue(false);

      await sessionController.markAllRead(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockClearAllUnreadSessions).not.toHaveBeenCalled();
    });
  });

});
