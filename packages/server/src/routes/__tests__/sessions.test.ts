/**
 * Sessions Routes Unit Tests
 * [Source: Story 3.3 - Task 4, Story 3.5 - Task 3]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import type { SessionListItem } from '@hammoc/shared';

// Create hoisted mocks for sessionService
const { mockListSessionsBySlug, mockIsValidPathParam, mockSessionFileExists, mockReadSessionNamesBySlug, mockGetActiveStreamStartTimes, mockGetJoinedSessionIdsByProject, mockGetActiveStreamMetaByProject } = vi.hoisted(() => ({
  mockListSessionsBySlug: vi.fn(),
  mockIsValidPathParam: vi.fn(),
  mockSessionFileExists: vi.fn().mockReturnValue(false),
  mockReadSessionNamesBySlug: vi.fn().mockResolvedValue({}),
  mockGetActiveStreamStartTimes: vi.fn().mockReturnValue(new Map()),
  mockGetJoinedSessionIdsByProject: vi.fn().mockReturnValue(new Set<string>()),
  mockGetActiveStreamMetaByProject: vi.fn().mockReturnValue([]),
}));

// Mock sessionService
vi.mock('../../services/sessionService', () => ({
  sessionService: {
    listSessionsBySlug: mockListSessionsBySlug,
    isValidPathParam: mockIsValidPathParam,
    sessionFileExists: mockSessionFileExists,
  },
}));

// Mock projectService (needed by sessionController for search params)
vi.mock('../../services/projectService', () => ({
  projectService: {
    readSessionNamesBySlug: mockReadSessionNamesBySlug,
    readPinnedSessionsBySlug: vi.fn().mockResolvedValue([]),
    readUnreadSessionsBySlug: vi.fn().mockResolvedValue([]),
    setSessionUnread: vi.fn().mockResolvedValue(false),
    clearAllUnreadSessions: vi.fn().mockResolvedValue([]),
    readPromptHistoryBySlug: vi.fn().mockResolvedValue({ entries: [] }),
    writePromptHistoryBySlug: vi.fn().mockResolvedValue(undefined),
  },
}));

// Mock websocket handler
vi.mock('../../handlers/websocket', () => ({
  getActiveStreamStartTimes: mockGetActiveStreamStartTimes,
  getJoinedSessionIdsByProject: mockGetJoinedSessionIdsByProject,
  getActiveStreamMetaByProject: mockGetActiveStreamMetaByProject,
  // list() consults the pending-question badge per row — a missing export TypeErrors the
  // happy path into the 500 handler.
  sessionHasPendingQuestion: vi.fn(() => false),
  // RU-09.1.2 v2 #46: the awaiting-answer row mark (and the delete judgment).
  isSessionAwaitingAnswer: vi.fn(() => false),
  broadcastSessionsRead: vi.fn(),
  kickSessionViewers: vi.fn(() => 0),
  kickAllSessionViewers: vi.fn(() => 0),
}));

import sessionsRoutes from '../sessions';
import { projectService } from '../../services/projectService';

describe('Sessions Routes', () => {
  let app: express.Express;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/projects', sessionsRoutes);
    vi.clearAllMocks();
    // Default: path params are valid
    mockIsValidPathParam.mockReturnValue(true);
    mockSessionFileExists.mockReturnValue(false);
    mockReadSessionNamesBySlug.mockResolvedValue({});
    mockGetActiveStreamStartTimes.mockReturnValue(new Map());
    mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>());
    mockGetActiveStreamMetaByProject.mockReturnValue([]);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('prompt history endpoints', () => {
    const url = '/api/projects/test-project/sessions/_new/prompt-history';

    it('reads and saves the reserved draft without consulting session existence', async () => {
      vi.mocked(projectService.readPromptHistoryBySlug).mockResolvedValue({ history: [], draft: 'draft' });
      vi.mocked(projectService.writePromptHistoryBySlug).mockResolvedValue(undefined);
      const response = await request(app).get(url).expect(200);
      expect(response.body).toEqual({ history: [], draft: 'draft' });
      await request(app).put(url).send({ history: [], draft: 'draft' }).expect(200, { ok: true });
      expect(projectService.readPromptHistoryBySlug).toHaveBeenCalledWith('test-project', '_new');
      expect(projectService.writePromptHistoryBySlug).toHaveBeenCalledWith('test-project', '_new', { history: [], draft: 'draft' });
      expect(mockSessionFileExists).not.toHaveBeenCalled();
    });

    it.each([
      ['INVALID_SESSION_ID', 400],
      ['PROJECT_NOT_FOUND', 404],
    ] as const)('maps %s to %s for both reads and writes', async (code, status) => {
      const error = Object.assign(new Error(code), { code });
      vi.mocked(projectService.readPromptHistoryBySlug).mockRejectedValue(error);
      vi.mocked(projectService.writePromptHistoryBySlug).mockRejectedValue(error);
      const read = await request(app).get(url).expect(status);
      const write = await request(app).put(url).send({ history: [] }).expect(status);
      expect(read.body.error.code).toBe(code);
      expect(write.body.error.code).toBe(code);
    });

    it('keeps corrupt records and filesystem failures visible as 500 errors', async () => {
      vi.mocked(projectService.readPromptHistoryBySlug).mockRejectedValue(new SyntaxError('invalid JSON'));
      vi.mocked(projectService.writePromptHistoryBySlug).mockRejectedValue(Object.assign(new Error('access denied'), { code: 'EACCES' }));
      const read = await request(app).get(url).expect(500);
      const write = await request(app).put(url).send({ history: [] }).expect(500);
      expect(read.body.error.code).toBe('PROMPT_HISTORY_READ_ERROR');
      expect(write.body.error.code).toBe('PROMPT_HISTORY_WRITE_ERROR');
    });
  });

  describe('GET /api/projects/:projectSlug/sessions', () => {
    it('should return 200 with sessions array', async () => {
      const mockSessions: SessionListItem[] = [
        {
          sessionId: 's1',
          firstPrompt: 'Test prompt',
          messageCount: 5,
          created: '2026-01-15T09:30:00Z',
          modified: '2026-01-31T14:22:00Z',
        },
      ];
      mockListSessionsBySlug.mockResolvedValue({ sessions: mockSessions, total: 1 });

      const response = await request(app)
        .get('/api/projects/test-project/sessions')
        .expect(200);

      expect(response.body.sessions).toEqual(mockSessions);
      expect(mockListSessionsBySlug).toHaveBeenCalledWith('test-project', expect.objectContaining({
        includeEmpty: false,
        limit: 0,
        offset: 0,
      }));
    });

    it('should return 200 with empty array when no sessions', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });

      const response = await request(app)
        .get('/api/projects/empty-project/sessions')
        .expect(200);

      expect(response.body.sessions).toEqual([]);
    });

    it('should return 404 for non-existent project', async () => {
      mockListSessionsBySlug.mockResolvedValue(null);

      const response = await request(app)
        .get('/api/projects/nonexistent/sessions')
        .expect(404);

      expect(response.body).toEqual({
        error: {
          code: 'PROJECT_NOT_FOUND',
          message: 'session.error.projectNotFound',
        },
      });
    });

    it('should return 500 on service error', async () => {
      mockListSessionsBySlug.mockRejectedValue(new Error('Unknown error'));

      const response = await request(app)
        .get('/api/projects/error-project/sessions')
        .expect(500);

      expect(response.body).toEqual({
        error: {
          code: 'SESSION_LIST_ERROR',
          message: 'session.error.listError',
        },
      });
    });

    it('should handle projectSlug with special characters', async () => {
      mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });

      await request(app)
        .get('/api/projects/D--repo-my-project/sessions')
        .expect(200);

      expect(mockListSessionsBySlug).toHaveBeenCalledWith('D--repo-my-project', expect.objectContaining({
        includeEmpty: false,
      }));
    });
  });

});
