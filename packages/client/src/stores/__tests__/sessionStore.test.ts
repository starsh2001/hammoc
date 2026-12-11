/**
 * Session Store Tests
 * [Source: Story 3.4 - Task 2]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useSessionStore } from '../sessionStore';
import { ApiError } from '../../services/api/client';
import type { SessionListItem } from '@hammoc/shared';

// Mock the sessions API
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: {
    list: vi.fn(),
    updatePin: vi.fn(),
    markAllRead: vi.fn(),
  },
}));

import { sessionsApi } from '../../services/api/sessions';

describe('useSessionStore', () => {
  beforeEach(() => {
    // Reset store state
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: null,
      isLoading: false,
      isRefreshing: false,
      isLoadingMore: false,
      hasMore: false,
      total: 0,
      error: null,
      errorType: 'none',
      includeEmpty: false,
      searchQuery: '',
      searchContent: false,
      isSearching: false,
      _searchVersion: 0,
      _fetchVersion: 0,
      _lastFetchedAt: 0,
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('initial state', () => {
    it('should have correct initial state', () => {
      const state = useSessionStore.getState();
      expect(state.sessions).toEqual([]);
      expect(state.currentProjectSlug).toBeNull();
      expect(state.isLoading).toBe(false);
      expect(state.isRefreshing).toBe(false);
      expect(state.error).toBeNull();
      expect(state.errorType).toBe('none');
    });
  });

  describe('setSessionPinned', () => {
    const baseSessions: SessionListItem[] = [
      { sessionId: 'streaming', firstPrompt: 'Live', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-04T00:00:00Z', isStreaming: true },
      { sessionId: 'recent', firstPrompt: 'Recent', messageCount: 2, created: '2026-01-01T00:00:00Z', modified: '2026-01-03T00:00:00Z' },
      { sessionId: 'old', firstPrompt: 'Old', messageCount: 3, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
    ];

    beforeEach(() => {
      useSessionStore.setState({ sessions: baseSessions.map(s => ({ ...s })), currentProjectSlug: 'proj' });
    });

    it('pins a session above everything else, streaming sessions included', async () => {
      vi.mocked(sessionsApi.updatePin).mockResolvedValue({ sessionId: 'old', pinned: true });

      const ok = await useSessionStore.getState().setSessionPinned('proj', 'old', true);

      expect(ok).toBe(true);
      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['old', 'streaming', 'recent']);
      expect(sessions[0].pinned).toBe(true);
      expect(sessionsApi.updatePin).toHaveBeenCalledWith('proj', 'old', true);
    });

    it('reverts the pin flag and ordering when the API call fails', async () => {
      vi.mocked(sessionsApi.updatePin).mockRejectedValue(new Error('boom'));

      const ok = await useSessionStore.getState().setSessionPinned('proj', 'old', true);

      expect(ok).toBe(false);
      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['streaming', 'recent', 'old']);
      expect(sessions[2].pinned).toBeUndefined();
    });

    it('only flags without re-sorting while a search is active', async () => {
      vi.mocked(sessionsApi.updatePin).mockResolvedValue({ sessionId: 'old', pinned: true });
      useSessionStore.setState({ searchQuery: 'task' });

      await useSessionStore.getState().setSessionPinned('proj', 'old', true);

      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['streaming', 'recent', 'old']);
      expect(sessions[2].pinned).toBe(true);
    });
  });

  describe('markAllSessionsRead', () => {
    const unreadSessions: SessionListItem[] = [
      { sessionId: 'a', firstPrompt: 'A', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z', unread: true },
      { sessionId: 'b', firstPrompt: 'B', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
    ];

    beforeEach(() => {
      useSessionStore.setState({ sessions: unreadSessions.map(s => ({ ...s })), currentProjectSlug: 'proj' });
    });

    it('clears every unread flag and calls the API', async () => {
      vi.mocked(sessionsApi.markAllRead).mockResolvedValue({ cleared: 1 });

      const ok = await useSessionStore.getState().markAllSessionsRead('proj');

      expect(ok).toBe(true);
      expect(useSessionStore.getState().sessions.every(s => !s.unread)).toBe(true);
      expect(sessionsApi.markAllRead).toHaveBeenCalledWith('proj');
    });

    it('restores the unread flags when the API call fails', async () => {
      vi.mocked(sessionsApi.markAllRead).mockRejectedValue(new Error('boom'));

      const ok = await useSessionStore.getState().markAllSessionsRead('proj');

      expect(ok).toBe(false);
      expect(useSessionStore.getState().sessions[0].unread).toBe(true);
    });

    // RU-03.1 v2 #15: the revert puts back only the marks this call cleared — the list
    // the user moved to (or rows that changed) during the request stays as it is.
    it('a failed request reverts only its own marks, never the list the screen moved to', async () => {
      let reject!: (e: Error) => void;
      vi.mocked(sessionsApi.markAllRead).mockReturnValue(new Promise((_, r) => { reject = r; }));
      const otherProject: SessionListItem[] = [
        { sessionId: 'x', firstPrompt: 'X', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
      ];

      const pending = useSessionStore.getState().markAllSessionsRead('proj');
      useSessionStore.setState({ currentProjectSlug: 'other', sessions: otherProject.map(s => ({ ...s })) });
      reject(new Error('network'));

      expect(await pending).toBe(false);
      expect(useSessionStore.getState().currentProjectSlug).toBe('other');
      expect(useSessionStore.getState().sessions.map(s => s.sessionId)).toEqual(['x']);
    });

    it('a failed request keeps rows added meanwhile and restores the cleared mark', async () => {
      let reject!: (e: Error) => void;
      vi.mocked(sessionsApi.markAllRead).mockReturnValue(new Promise((_, r) => { reject = r; }));

      const pending = useSessionStore.getState().markAllSessionsRead('proj');
      const added: SessionListItem = { sessionId: 'new', firstPrompt: 'N', messageCount: 1, created: '2026-01-03T00:00:00Z', modified: '2026-01-03T00:00:00Z' };
      useSessionStore.setState((s) => ({ sessions: [added, ...s.sessions] }));
      reject(new Error('network'));

      expect(await pending).toBe(false);
      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['new', 'a', 'b']);
      expect(sessions.find(s => s.sessionId === 'a')?.unread).toBe(true);
    });

    it('verify12 #25: still asks the server when the loaded rows have nothing unread', async () => {
      const loaded = [{ ...unreadSessions[1] }];
      useSessionStore.setState({ sessions: loaded });
      vi.mocked(sessionsApi.markAllRead).mockResolvedValue({ cleared: 3 });

      const ok = await useSessionStore.getState().markAllSessionsRead('proj');

      expect(ok).toBe(true);
      expect(sessionsApi.markAllRead).toHaveBeenCalledTimes(1);
      expect(sessionsApi.markAllRead).toHaveBeenCalledWith('proj');
      expect(useSessionStore.getState().sessions).toEqual(loaded);
    });

    it('verify12 #25: a failed request with nothing unread loaded reports failure and leaves rows alone', async () => {
      const loaded = [{ ...unreadSessions[1] }];
      useSessionStore.setState({ sessions: loaded });
      vi.mocked(sessionsApi.markAllRead).mockRejectedValue(new Error('network'));

      const ok = await useSessionStore.getState().markAllSessionsRead('proj');

      expect(ok).toBe(false);
      expect(useSessionStore.getState().sessions).toEqual(loaded);
    });
  });

  describe('updateSessionStreaming', () => {
    const baseSessions: SessionListItem[] = [
      { sessionId: 'top', firstPrompt: 'First', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-03T00:00:00Z' },
      { sessionId: 'mid', firstPrompt: 'Second', messageCount: 2, created: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z' },
      { sessionId: 'bot', firstPrompt: 'Third', messageCount: 3, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
    ];

    beforeEach(() => {
      useSessionStore.setState({ sessions: baseSessions.map(s => ({ ...s })) });
    });

    it('moves a session to the top and refreshes its timestamp on stream start', () => {
      const before = Date.now();
      useSessionStore.getState().updateSessionStreaming('mid', true);

      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['mid', 'top', 'bot']);
      expect(sessions[0].isStreaming).toBe(true);
      expect(new Date(sessions[0].modified).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('refreshes the timestamp on stream start even when already at the top', () => {
      const before = Date.now();
      useSessionStore.getState().updateSessionStreaming('top', true);

      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['top', 'mid', 'bot']);
      expect(sessions[0].isStreaming).toBe(true);
      expect(new Date(sessions[0].modified).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('refreshes the timestamp in place on stream end', () => {
      useSessionStore.setState({
        sessions: [
          { ...baseSessions[0], isStreaming: true, hasPendingQuestion: true },
          ...baseSessions.slice(1).map(s => ({ ...s })),
        ],
      });

      const before = Date.now();
      useSessionStore.getState().updateSessionStreaming('top', false);

      const sessions = useSessionStore.getState().sessions;
      expect(sessions.map(s => s.sessionId)).toEqual(['top', 'mid', 'bot']);
      expect(sessions[0].isStreaming).toBeUndefined();
      expect(sessions[0].hasPendingQuestion).toBeUndefined();
      expect(new Date(sessions[0].modified).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('ignores sessions not present in the list', () => {
      useSessionStore.getState().updateSessionStreaming('unknown', true);
      expect(useSessionStore.getState().sessions).toEqual(baseSessions);
    });
  });

  describe('fetchSessions', () => {
    const mockSessions = [
      {
        sessionId: 'session-123',
        firstPrompt: '프로젝트 구조를 설명해줘',
        messageCount: 15,
        created: '2026-01-15T09:30:00Z',
        modified: '2026-01-31T14:22:00Z',
      },
      {
        sessionId: 'session-456',
        firstPrompt: 'React 컴포넌트를 작성해줘',
        messageCount: 8,
        created: '2026-01-20T10:00:00Z',
        modified: '2026-01-30T12:00:00Z',
      },
    ];

    it('should fetch sessions successfully', async () => {
      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: mockSessions, total: mockSessions.length, hasMore: false });

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().sessions).toEqual(mockSessions);
      expect(useSessionStore.getState().currentProjectSlug).toBe('my-project');
      expect(useSessionStore.getState().isLoading).toBe(false);
      expect(useSessionStore.getState().error).toBeNull();
      expect(useSessionStore.getState().errorType).toBe('none');
    });

    it('should handle empty sessions list', async () => {
      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });

      await useSessionStore.getState().fetchSessions('empty-project');

      expect(useSessionStore.getState().sessions).toEqual([]);
      expect(useSessionStore.getState().isLoading).toBe(false);
      expect(useSessionStore.getState().error).toBeNull();
    });

    it('should set isLoading during fetch', async () => {
      let resolvePromise: (value: { sessions: []; total: number; hasMore: boolean }) => void;
      vi.mocked(sessionsApi.list).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePromise = resolve;
          })
      );

      // Start fetch
      const fetchPromise = useSessionStore.getState().fetchSessions('my-project');

      // Check loading state
      expect(useSessionStore.getState().isLoading).toBe(true);
      expect(useSessionStore.getState().error).toBeNull();
      expect(useSessionStore.getState().errorType).toBe('none');

      // Resolve promise
      resolvePromise!({ sessions: [], total: 0, hasMore: false });
      await fetchPromise;

      // Check state after completion
      expect(useSessionStore.getState().isLoading).toBe(false);
    });

    it('should clear sessions when switching to a different project', async () => {
      // Set initial state with sessions from old project
      useSessionStore.setState({
        sessions: mockSessions,
        currentProjectSlug: 'old-project',
      });

      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });

      await useSessionStore.getState().fetchSessions('new-project');

      expect(useSessionStore.getState().currentProjectSlug).toBe('new-project');
      expect(useSessionStore.getState().sessions).toEqual([]);
    });

    it('should not clear sessions when fetching same project (refresh)', async () => {
      useSessionStore.setState({
        sessions: mockSessions,
        currentProjectSlug: 'my-project',
      });

      const newSessions = [{ ...mockSessions[0], messageCount: 20 }];
      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: newSessions, total: newSessions.length, hasMore: false });

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().sessions).toEqual(newSessions);
    });

    it('should handle 404 error correctly', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(
        new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다.')
      );

      await useSessionStore.getState().fetchSessions('nonexistent');

      expect(useSessionStore.getState().errorType).toBe('not_found');
      expect(useSessionStore.getState().error).toBe('프로젝트를 찾을 수 없습니다.');
      expect(useSessionStore.getState().isLoading).toBe(false);
    });

    it('should handle server error (5xx) correctly', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(
        new ApiError(500, 'INTERNAL_ERROR', '서버 내부 오류')
      );

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().errorType).toBe('server');
      expect(useSessionStore.getState().error).toContain('서버 오류');
      expect(useSessionStore.getState().isLoading).toBe(false);
    });

    it('should handle 503 error as server error', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(
        new ApiError(503, 'SERVICE_UNAVAILABLE', '서비스 이용 불가')
      );

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().errorType).toBe('server');
    });

    it('should handle network error correctly', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(
        new TypeError('Failed to fetch')
      );

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().errorType).toBe('network');
      expect(useSessionStore.getState().error).toBe('네트워크 연결을 확인해주세요.');
      expect(useSessionStore.getState().isLoading).toBe(false);
    });

    it('should handle other ApiError as unknown', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(
        new ApiError(400, 'BAD_REQUEST', '잘못된 요청입니다.')
      );

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().errorType).toBe('unknown');
      expect(useSessionStore.getState().error).toBe('잘못된 요청입니다.');
    });

    it('should handle unexpected errors as unknown', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(new Error('Unexpected error'));

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().errorType).toBe('unknown');
      expect(useSessionStore.getState().error).toBe('세션 목록을 불러오는 중 오류가 발생했습니다.');
    });

    it('should clear previous error on new fetch', async () => {
      useSessionStore.setState({ error: 'Previous error', errorType: 'network' });

      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().error).toBeNull();
      expect(useSessionStore.getState().errorType).toBe('none');
    });

    it('should reset isRefreshing on success', async () => {
      useSessionStore.setState({ isRefreshing: true });

      vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().isRefreshing).toBe(false);
    });

    it('should reset isRefreshing on error', async () => {
      useSessionStore.setState({ isRefreshing: true });

      vi.mocked(sessionsApi.list).mockRejectedValue(new Error('Error'));

      await useSessionStore.getState().fetchSessions('my-project');

      expect(useSessionStore.getState().isRefreshing).toBe(false);
    });
  });

  describe('clearSessions', () => {
    it('should clear sessions and reset state', () => {
      useSessionStore.setState({
        sessions: [{ sessionId: 'test', firstPrompt: '', messageCount: 0, created: '', modified: '' }],
        currentProjectSlug: 'my-project',
        error: 'Some error',
        errorType: 'network',
      });

      useSessionStore.getState().clearSessions();

      expect(useSessionStore.getState().sessions).toEqual([]);
      expect(useSessionStore.getState().currentProjectSlug).toBeNull();
      expect(useSessionStore.getState().error).toBeNull();
      expect(useSessionStore.getState().errorType).toBe('none');
    });
  });

  describe('clearError', () => {
    it('should clear error and errorType', () => {
      useSessionStore.setState({ error: 'Some error', errorType: 'server' });

      useSessionStore.getState().clearError();

      expect(useSessionStore.getState().error).toBeNull();
      expect(useSessionStore.getState().errorType).toBe('none');
    });
  });

  describe('searchSessions', () => {
    const mockSearchResults = [
      {
        sessionId: 'session-789',
        firstPrompt: 'Search result session',
        messageCount: 5,
        created: '2026-02-01T10:00:00Z',
        modified: '2026-02-01T11:00:00Z',
      },
    ];

    beforeEach(() => {
      // searchSessions checks currentProjectSlug to discard stale responses
      useSessionStore.setState({ currentProjectSlug: 'my-project' });
    });

    it('should call API with correct params and replace sessions', async () => {
      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: mockSearchResults,
        total: 1,
        hasMore: false,
      });

      await useSessionStore.getState().searchSessions('my-project', 'test query', false);

      expect(sessionsApi.list).toHaveBeenCalledWith('my-project', {
        query: 'test query',
        searchContent: false,
        includeEmpty: false,
        limit: 20,
        offset: 0,
      });
      expect(useSessionStore.getState().sessions).toEqual(mockSearchResults);
      expect(useSessionStore.getState().hasMore).toBe(false);
      expect(useSessionStore.getState().total).toBe(1);
      expect(useSessionStore.getState().isSearching).toBe(false);
      expect(useSessionStore.getState().searchQuery).toBe('test query');
    });

    it('should set isSearching during search', async () => {
      let resolvePromise: (value: { sessions: []; total: number; hasMore: boolean }) => void;
      vi.mocked(sessionsApi.list).mockImplementation(
        () => new Promise((resolve) => { resolvePromise = resolve; })
      );

      const searchPromise = useSessionStore.getState().searchSessions('my-project', 'query', false);
      expect(useSessionStore.getState().isSearching).toBe(true);

      resolvePromise!({ sessions: [], total: 0, hasMore: false });
      await searchPromise;

      expect(useSessionStore.getState().isSearching).toBe(false);
    });

    it('should call API with searchContent=true when enabled', async () => {
      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: [],
        total: 0,
        hasMore: false,
      });

      await useSessionStore.getState().searchSessions('my-project', 'deep search', true);

      expect(sessionsApi.list).toHaveBeenCalledWith('my-project', expect.objectContaining({
        query: 'deep search',
        searchContent: true,
      }));
    });

    it('should handle error: set error state and clear isSearching', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(new Error('Network error'));

      await useSessionStore.getState().searchSessions('my-project', 'query', false);

      expect(useSessionStore.getState().isSearching).toBe(false);
      expect(useSessionStore.getState().error).toBeTruthy();
      expect(useSessionStore.getState().errorType).toBe('unknown');
      // Search query should NOT be cleared on error
      expect(useSessionStore.getState().searchQuery).toBe('query');
    });

    it('should handle ApiError and use its message', async () => {
      vi.mocked(sessionsApi.list).mockRejectedValue(
        new ApiError(500, 'INTERNAL_ERROR', 'Server exploded')
      );

      await useSessionStore.getState().searchSessions('my-project', 'query', false);

      expect(useSessionStore.getState().error).toBe('Server exploded');
      expect(useSessionStore.getState().isSearching).toBe(false);
    });
  });

  describe('searchMoreContent', () => {
    const firstBatch = [
      { sessionId: 'a', firstPrompt: 'hit', messageCount: 1, created: '2026-02-01T10:00:00Z', modified: '2026-02-01T11:00:00Z' },
    ];
    const widened = [
      ...firstBatch,
      { sessionId: 'b', firstPrompt: 'older hit', messageCount: 1, created: '2026-01-01T10:00:00Z', modified: '2026-01-01T11:00:00Z' },
    ];

    beforeEach(() => {
      useSessionStore.setState({ currentProjectSlug: 'my-project' });
    });

    it('widens the scan window by one step and replaces results', async () => {
      // Seed an active content search that still has older sessions to scan.
      vi.mocked(sessionsApi.list).mockResolvedValueOnce({
        sessions: firstBatch, total: 1, hasMore: false, contentScan: { scanned: 100, scannable: 250 },
      });
      await useSessionStore.getState().searchSessions('my-project', 'hit', true);
      expect(useSessionStore.getState().contentScanLimit).toBe(100);

      // "search more" widens the window to 200 and re-runs the content search.
      vi.mocked(sessionsApi.list).mockResolvedValueOnce({
        sessions: widened, total: 2, hasMore: false, contentScan: { scanned: 200, scannable: 250 },
      });
      await useSessionStore.getState().searchMoreContent('my-project');

      const lastCall = vi.mocked(sessionsApi.list).mock.calls.at(-1)!;
      expect(lastCall[1]).toMatchObject({
        query: 'hit', searchContent: true, contentScanLimit: 200, limit: 200, offset: 0,
      });
      expect(useSessionStore.getState().sessions).toEqual(widened);
      expect(useSessionStore.getState().contentScanLimit).toBe(200);
      expect(useSessionStore.getState().contentScan).toEqual({ scanned: 200, scannable: 250 });
      expect(useSessionStore.getState().isSearchingMore).toBe(false);
    });

    it('is a no-op once the scan is exhausted (scanned === scannable)', async () => {
      vi.mocked(sessionsApi.list).mockResolvedValueOnce({
        sessions: firstBatch, total: 1, hasMore: false, contentScan: { scanned: 40, scannable: 40 },
      });
      await useSessionStore.getState().searchSessions('my-project', 'hit', true);
      vi.mocked(sessionsApi.list).mockClear();

      await useSessionStore.getState().searchMoreContent('my-project');

      expect(sessionsApi.list).not.toHaveBeenCalled();
      expect(useSessionStore.getState().contentScanLimit).toBe(100);
    });

    it('is a no-op when no content search is active', async () => {
      // Metadata search (searchContent=false) leaves contentScan null.
      vi.mocked(sessionsApi.list).mockResolvedValueOnce({
        sessions: firstBatch, total: 1, hasMore: false,
      });
      await useSessionStore.getState().searchSessions('my-project', 'hit', false);
      vi.mocked(sessionsApi.list).mockClear();

      await useSessionStore.getState().searchMoreContent('my-project');

      expect(sessionsApi.list).not.toHaveBeenCalled();
    });
  });

  describe('searchSessions race conditions', () => {
    beforeEach(() => {
      useSessionStore.setState({ currentProjectSlug: 'my-project' });
    });

    it('should discard stale search response when a newer search is issued', async () => {
      let resolveFirst: (value: { sessions: SessionListItem[]; total: number; hasMore: boolean }) => void;
      let resolveSecond: (value: { sessions: SessionListItem[]; total: number; hasMore: boolean }) => void;
      let callCount = 0;

      vi.mocked(sessionsApi.list).mockImplementation(
        () => new Promise((resolve) => {
          callCount++;
          if (callCount === 1) resolveFirst = resolve as typeof resolveFirst;
          else resolveSecond = resolve as typeof resolveSecond;
        })
      );

      const firstResult = { sessionId: 'stale', firstPrompt: 'Stale', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' };
      const secondResult = { sessionId: 'fresh', firstPrompt: 'Fresh', messageCount: 2, created: '2026-01-02T00:00:00Z', modified: '2026-01-02T00:00:00Z' };

      // Start first search
      const p1 = useSessionStore.getState().searchSessions('my-project', 'query1', false);
      // Start second search before first resolves
      const p2 = useSessionStore.getState().searchSessions('my-project', 'query2', false);

      // Resolve first (stale) — should be discarded
      resolveFirst!({ sessions: [firstResult], total: 1, hasMore: false });
      await p1;
      // First response should be discarded, isSearching should still be true
      expect(useSessionStore.getState().isSearching).toBe(true);

      // Resolve second (current) — should be applied
      resolveSecond!({ sessions: [secondResult], total: 1, hasMore: false });
      await p2;
      expect(useSessionStore.getState().sessions[0].sessionId).toBe('fresh');
      expect(useSessionStore.getState().isSearching).toBe(false);
    });

    it('should discard in-flight search response after clearSearch', async () => {
      let resolveSearch: (value: { sessions: SessionListItem[]; total: number; hasMore: boolean }) => void;
      let callCount = 0;

      vi.mocked(sessionsApi.list).mockImplementation(
        () => new Promise((resolve) => {
          callCount++;
          if (callCount === 1) resolveSearch = resolve as typeof resolveSearch;
          else resolve({ sessions: [], total: 0, hasMore: false });
        })
      );

      // Start search
      const searchPromise = useSessionStore.getState().searchSessions('my-project', 'query', false);
      // Clear search while search is in-flight
      await useSessionStore.getState().clearSearch('my-project');

      expect(useSessionStore.getState().searchQuery).toBe('');

      // Resolve the stale search — should be discarded
      resolveSearch!({ sessions: [{ sessionId: 'stale', firstPrompt: 'Stale', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' }], total: 1, hasMore: false });
      await searchPromise;

      // searchQuery should still be empty (not overwritten by stale search)
      expect(useSessionStore.getState().searchQuery).toBe('');
      expect(useSessionStore.getState().isSearching).toBe(false);
    });
  });

  describe('clearSearch', () => {
    it('should reset search state and re-fetch normal list', async () => {
      useSessionStore.setState({
        searchQuery: 'active query',
        searchContent: true,
        isSearching: true,
        currentProjectSlug: 'my-project',
      });

      const normalSessions = [
        { sessionId: 'normal-1', firstPrompt: 'Normal session', messageCount: 3, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
      ];
      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: normalSessions,
        total: 1,
        hasMore: false,
      });

      await useSessionStore.getState().clearSearch('my-project');

      expect(useSessionStore.getState().searchQuery).toBe('');
      expect(useSessionStore.getState().searchContent).toBe(false);
      expect(useSessionStore.getState().isSearching).toBe(false);
      expect(useSessionStore.getState().sessions).toEqual(normalSessions);
      // API should be called without query/searchContent
      expect(sessionsApi.list).toHaveBeenCalledWith('my-project', expect.objectContaining({
        limit: 20,
      }));
      const callArgs = vi.mocked(sessionsApi.list).mock.calls[0][1]!;
      expect(callArgs.query).toBeUndefined();
      expect(callArgs.searchContent).toBeUndefined();
    });
  });

  describe('loadMoreSessions with active search', () => {
    it('should pass query and searchContent to API when search is active', async () => {
      useSessionStore.setState({
        sessions: [
          { sessionId: 's1', firstPrompt: 'First', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
        ],
        hasMore: true,
        currentProjectSlug: 'my-project',
        searchQuery: 'active query',
        searchContent: true,
      });

      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: [
          { sessionId: 's2', firstPrompt: 'Second', messageCount: 2, created: '2026-01-02T00:00:00Z', modified: '2026-01-02T00:00:00Z' },
        ],
        total: 2,
        hasMore: false,
      });

      await useSessionStore.getState().loadMoreSessions('my-project', { limit: 20 });

      expect(sessionsApi.list).toHaveBeenCalledWith('my-project', expect.objectContaining({
        query: 'active query',
        searchContent: true,
        offset: 1,
        limit: 20,
      }));
      expect(useSessionStore.getState().sessions).toHaveLength(2);
    });

    it('should not pass query when search is not active', async () => {
      useSessionStore.setState({
        sessions: [
          { sessionId: 's1', firstPrompt: 'First', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
        ],
        hasMore: true,
        currentProjectSlug: 'my-project',
        searchQuery: '',
      });

      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: [],
        total: 1,
        hasMore: false,
      });

      await useSessionStore.getState().loadMoreSessions('my-project');

      const callArgs = vi.mocked(sessionsApi.list).mock.calls[0][1]!;
      expect(callArgs.query).toBeUndefined();
    });
  });

  describe('setSearchContent', () => {
    it('should update searchContent state', () => {
      useSessionStore.getState().setSearchContent(true);
      expect(useSessionStore.getState().searchContent).toBe(true);
    });
  });

  describe('fetchSessions with active search', () => {
    it('should include searchQuery and searchContent in API call when search is active', async () => {
      useSessionStore.setState({
        searchQuery: 'active query',
        searchContent: true,
        currentProjectSlug: 'my-project',
      });

      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: [],
        total: 0,
        hasMore: false,
      });

      await useSessionStore.getState().fetchSessions('my-project', { limit: 20 });

      expect(sessionsApi.list).toHaveBeenCalledWith('my-project', expect.objectContaining({
        query: 'active query',
        searchContent: true,
      }));
    });

    it('should not include query in API call when search is not active', async () => {
      useSessionStore.setState({
        searchQuery: '',
        currentProjectSlug: 'my-project',
      });

      vi.mocked(sessionsApi.list).mockResolvedValue({
        sessions: [],
        total: 0,
        hasMore: false,
      });

      await useSessionStore.getState().fetchSessions('my-project', { limit: 20 });

      const callArgs = vi.mocked(sessionsApi.list).mock.calls[0][1]!;
      expect(callArgs.query).toBeUndefined();
      expect(callArgs.searchContent).toBeUndefined();
    });

    // RU-03.1 v2 #14: a plain list fetch started before a search must not land on top
    // of the search's (newer) results.
    it('a plain fetch answered after a newer search does not overwrite the search results', async () => {
      useSessionStore.setState({ currentProjectSlug: 'my-project', sessions: [] });
      const full: SessionListItem[] = [
        { sessionId: 'all-1', firstPrompt: 'one', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
        { sessionId: 'all-2', firstPrompt: 'two', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
      ];
      const hit: SessionListItem[] = [full[1]];
      let answerPlain!: (v: { sessions: SessionListItem[]; total: number; hasMore: boolean }) => void;
      vi.mocked(sessionsApi.list)
        .mockReturnValueOnce(new Promise((r) => { answerPlain = r; }))
        .mockResolvedValueOnce({ sessions: hit, total: 1, hasMore: false });

      const plain = useSessionStore.getState().fetchSessions('my-project');
      await useSessionStore.getState().searchSessions('my-project', 'two', false);
      answerPlain({ sessions: full, total: 2, hasMore: false });
      await plain;

      const state = useSessionStore.getState();
      expect(state.searchQuery).toBe('two');
      expect(state.sessions.map((s) => s.sessionId)).toEqual(['all-2']);
      expect(state.isRefreshing).toBe(false);
      expect(state.isLoading).toBe(false);
    });
  });
});
