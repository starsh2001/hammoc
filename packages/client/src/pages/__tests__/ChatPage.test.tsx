/**
 * ChatPage Tests
 * [Source: Story 4.1 - Task 8]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, createMemoryRouter, RouterProvider } from 'react-router-dom';
import { ChatPage } from '../ChatPage';
import { useMessageStore } from '../../stores/messageStore';
import { markStartedSend } from '../../utils/startedSends';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { usePanelStore } from '../../stores/panelStore';
import type { HistoryMessage, PaginationInfo } from '@hammoc/shared';

// Mock ResizeObserver (not available in jsdom)
vi.stubGlobal('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});

// Mock Element.scrollTo (not available in jsdom)
Element.prototype.scrollTo = vi.fn();

// Mock useNavigate
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// Story 63.3: the Hami news bar's own behavior is covered by its suite; here only
// where it is mounted matters.
vi.mock('../../components/representative/HamiNewsBar', () => ({
  HamiNewsBar: ({ projectSlug }: { projectSlug: string }) => (
    <div data-testid="hami-news-bar-mount" data-slug={projectSlug} />
  ),
}));

// Story 60.5's "representative screen was seen" record, retired by Story 63.2 —
// kept as a sentinel that nothing calls it any more.
const mockMarkSeen = vi.fn(() => Promise.resolve({ ok: true }));
// BS-47: the floating Hami button reads the summary and opens the residence.
const mockRepresentativeSummary = vi.fn(() => Promise.resolve({ decisions: 0, inProgress: 0, unread: 0 }));
const mockRepresentativeOpen = vi.fn(() => Promise.resolve({ projectSlug: 'res', projectPath: '/h/.hammoc/representative', latestSessionId: null, created: false }));
vi.mock('../../services/api/representative', () => ({
  representativeApi: {
    markSeen: () => mockMarkSeen(),
    summary: () => mockRepresentativeSummary(),
    open: () => mockRepresentativeOpen(),
    // The Hami tab's notifications list reads the news (2026-12-23).
    news: () => Promise.resolve({ items: [], omitted: 0, asOf: 0 }),
  },
}));

// Mock formatRelativeTime
vi.mock('../../utils/formatters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/formatters')>()),
  formatRelativeTime: vi.fn(() => '5분 전'),
}));

// Mock useWebSocket to control connection state (TEST-001 fix)
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connectionStatus: 'connected',
    isConnected: true,
    isReconnecting: false,
    reconnectAttempt: 0,
    lastError: null,
    connect: () => {},
    disconnect: () => {},
  }),
}));

// Mock useSlashCommands to prevent URL parse and act() warnings (TEST-002 fix)
const mockUseSlashCommands = vi.fn((_projectSlug?: string) => ({
  commands: [] as import('@hammoc/shared').SlashCommand[],
  starCommands: {} as Record<string, import('@hammoc/shared').StarCommand[]>,
  isLoading: false,
}));
vi.mock('../../hooks/useSlashCommands', () => ({
  useSlashCommands: (projectSlug?: string) => mockUseSlashCommands(projectSlug),
}));

// Mock useIsMobile for BmadAgentButton (Story 8.3)
vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

// Mock useStreaming hook (Story 5.4 - avoid real socket connection)
vi.mock('../../hooks/useStreaming', () => ({
  useStreaming: vi.fn(),
}));

// Mock sessionStore for SessionQuickAccessPanel (Story 5.7)
// vi.mock is hoisted — cannot reference top-level variables.
// We create the mock inline and export the reference via a module-level vi.hoisted.
const { mockSessionStoreReturnValue, mockUseSessionStoreHook } = vi.hoisted(() => {
  const state = {
    sessions: [] as never[],
    isLoading: false,
    error: null as string | null,
    errorType: 'none',
    currentProjectSlug: null as string | null,
    isRefreshing: false,
    fetchSessions: vi.fn(),
    clearSessions: vi.fn(),
    clearError: vi.fn(),
    clearSearch: vi.fn(),
    searchQuery: '',
    isSearching: false,
    searchContent: false,
    hasMore: false,
    isLoadingMore: false,
    loadMoreSessions: vi.fn(),
    searchSessions: vi.fn(),
    resetSearchState: vi.fn(),
    renameSession: vi.fn(),
    viewedRunnerOwner: null as unknown,
    setViewedRunnerOwner: vi.fn(),
  };
  const hook = Object.assign(
    vi.fn(() => state),
    { getState: () => state },
  );
  return { mockSessionStoreReturnValue: state, mockUseSessionStoreHook: hook };
});
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: mockUseSessionStoreHook,
}));

// Mock socket service (Story 5.4 - abortResponse calls getSocket).
// emit is a SHARED spy so tests can assert on emitted events (e.g. the
// history watchdog's session:join re-emit); cleared by vi.clearAllMocks().
const { mockSocketEmit, mockSocketOn, mockSocketOff } = vi.hoisted(() => ({ mockSocketEmit: vi.fn(), mockSocketOn: vi.fn(), mockSocketOff: vi.fn() }));
vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: () => ({
    emit: mockSocketEmit,
    // Shared so a test can drive a server event the page subscribed to (BS-46),
    // and tell the handlers still subscribed from the removed ones (Story 66.1).
    on: mockSocketOn,
    off: mockSocketOff,
    connected: false,
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

// Story 44.2: controllable engine-status hooks (the provider seed's availability
// inputs) + projects API (the seed's project-settings input). Defaults mirror the
// pre-44.2 test environment: both hooks settled, claude available, settings fetch
// failing (→ null settings, settled) — existing tests are unaffected.
const { engineStatusState, mockGetSettings } = vi.hoisted(() => ({
  engineStatusState: {
    cli: {
      cliStatus: { cliInstalled: true, authenticated: true, apiKeySet: false } as { cliInstalled: boolean; authenticated: boolean; apiKeySet: boolean } | null,
      isLoading: false,
    },
    codex: {
      codexStatus: { cliInstalled: true, authenticated: true } as { cliInstalled: boolean; authenticated: boolean } | null,
      isLoading: false,
    },
  },
  mockGetSettings: vi.fn(),
}));
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({
    cliStatus: engineStatusState.cli.cliStatus,
    isLoading: engineStatusState.cli.isLoading,
    error: null,
    refetch: vi.fn(),
    isReady: engineStatusState.cli.cliStatus?.cliInstalled === true && engineStatusState.cli.cliStatus?.authenticated === true,
  }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: engineStatusState.codex.codexStatus ? {
      ...engineStatusState.codex.codexStatus,
      pinnedVersion: '0.159.3',
      platformSupported: true,
      install: { phase: 'idle' },
    } : null,
    isLoading: engineStatusState.codex.isLoading,
    error: null,
    refetch: vi.fn(),
    isReady: engineStatusState.codex.codexStatus?.cliInstalled === true && engineStatusState.codex.codexStatus?.authenticated === true,
  }),
}));
vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    getSettings: (...args: unknown[]) => mockGetSettings(...args),
    updateSettings: vi.fn(),
    // Story 62.2: the remembered-permission notice above the input asks on open.
    getSessionPermissionExternalChange: vi.fn().mockResolvedValue({ pending: null }),
  },
}));

// BS-21: the schedule dialog fetches the target project's session list on
// open (target=session prefill) — keep that call off the network in jsdom
// while every other sessionsApi method (prompt history etc.) stays real.
vi.mock('../../services/api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/api/sessions')>();
  return {
    ...actual,
    sessionsApi: {
      ...actual.sessionsApi,
      list: vi.fn().mockResolvedValue({ sessions: [], total: 0, hasMore: false }),
      exportSession: vi.fn(),
    },
  };
});

describe('ChatPage', () => {
  const mockMessages: HistoryMessage[] = [
    {
      id: 'msg-1',
      type: 'user',
      content: 'Hello',
      timestamp: '2026-01-15T10:00:00Z',
    },
    {
      id: 'msg-2',
      type: 'assistant',
      content: 'Hi! How can I help?',
      timestamp: '2026-01-15T10:00:05Z',
    },
  ];

  const mockPagination: PaginationInfo = {
    total: 2,
    limit: 50,
    offset: 0,
    hasMore: false,
  };

  const mockClearMessages = vi.fn();

  /**
   * Set messageStore with matching session context.
   * NOTE: ChatPage's mount useEffect always sets isLoading=true, so to test
   * non-loading states, call this AFTER render inside act() to simulate
   * the stream:history arrival that clears loading.
   */
  const setStoreWithSession = (
    overrides: Record<string, unknown> = {},
    projectSlug = 'test-project',
    sessionId = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac',
  ) => {
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: projectSlug,
      currentSessionId: sessionId,
      isLoading: false,
      isLoadingMore: false,
      error: null,
      pagination: null,
      clearMessages: mockClearMessages,
      ...overrides,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Restore sessionStore mock (reset by vi.clearAllMocks in afterEach)
    mockUseSessionStoreHook.mockReturnValue(mockSessionStoreReturnValue);
    // Story 44.2 defaults: both engines settled + available, settings fetch fails
    // (null settings — same shape the real jsdom environment produced pre-44.2).
    engineStatusState.cli.cliStatus = { cliInstalled: true, authenticated: true, apiKeySet: false };
    engineStatusState.cli.isLoading = false;
    engineStatusState.codex.codexStatus = { cliInstalled: true, authenticated: true };
    engineStatusState.codex.isLoading = false;
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    // The seed's settle gate requires loaded prefs — mirror the app reality
    // (usePreferencesStore.init() completes at startup, before any ChatPage mount).
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      isStreaming: false,
      streamingSessionId: null,
      streamingMessageId: null,
      streamingSegments: [],
      streamingStartedAt: null,
      permissionMode: 'default',
    });
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: null,
      currentSessionId: null,
      isLoading: false,
      isLoadingMore: false,
      error: null,
      pagination: null,
      clearMessages: mockClearMessages,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const renderChatPage = (projectSlug = 'test-project', sessionId = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac') => {
    return render(
      <MemoryRouter initialEntries={[`/project/${projectSlug}/session/${sessionId}`]}>
        <Routes>
          <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          <Route path="/" element={<div>Home</div>} />
        </Routes>
      </MemoryRouter>
    );
  };

  // The streaming hook is mocked, so seed tests explicitly settle the join.
  const renderJoinedChatPage = (projectSlug = 'test-project', sessionId = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac') => {
    const result = renderChatPage(projectSlug, sessionId);
    act(() => { setStoreWithSession({}, projectSlug, sessionId); });
    return result;
  };

  describe('Layout structure', () => {
    it('should render main with chat-page testid', () => {
      renderChatPage();
      // Simulate stream:history arrival
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByTestId('chat-page')).toBeInTheDocument();
    });

    it('should render header, message area, and input area', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByTestId('chat-header')).toBeInTheDocument();
      expect(screen.getByTestId('message-area')).toBeInTheDocument();
      expect(screen.getByTestId('input-area')).toBeInTheDocument();
    });

    it('should have correct ARIA roles', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('main')).toHaveAttribute('aria-label', '채팅 페이지');
      expect(screen.getByTestId('chat-header')).toHaveAttribute('aria-label', '채팅 헤더');
      expect(screen.getByRole('log')).toHaveAttribute('aria-label', '메시지 목록');
      expect(screen.getByTestId('input-area')).toHaveAttribute('aria-label', '메시지 입력');
    });
  });

  describe('Session context setup', () => {
    it('should set session context in messageStore on mount', () => {
      renderChatPage();

      // Story 27.1: ChatPage sets session context via useMessageStore.setState
      const state = useMessageStore.getState();
      expect(state.currentProjectSlug).toBe('test-project');
      expect(state.currentSessionId).toBe('fdabaf39-2eca-4d78-8e5e-86ae056d9dac');
    });

    it('should clear messages on unmount', () => {
      const { unmount } = renderChatPage();

      unmount();

      expect(mockClearMessages).toHaveBeenCalled();
    });

    it('should set session context for new session (sessionId is truthy)', () => {
      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );

      const state = useMessageStore.getState();
      expect(state.currentProjectSlug).toBe('test-project');
      expect(state.currentSessionId).toBe('e601a565-33a5-4d32-8af1-bf2e10c106db');
    });
  });

  // Story 66.1 (SM 결정 6): one session:join per (re)connection, from this screen's connect
  // handler — whether a turn is streaming or not. The streaming hook (mocked here) no longer
  // sends its own (useStreaming.test.ts), nor does the resume (useAppResumeRecovery.test.ts).
  describe('Story 66.1 — the conversation is re-joined once per connection', () => {
    const SID = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac';
    /** The socket (re)connects: `connect` reaches the handlers still subscribed. */
    const connect = () => {
      const removed = new Set(mockSocketOff.mock.calls.filter(([event]) => event === 'connect').map(([, h]) => h));
      const live = mockSocketOn.mock.calls
        .filter(([event, h]) => event === 'connect' && !removed.has(h))
        .map(([, h]) => h as () => void);
      act(() => { for (const handler of live) handler(); });
    };
    const joins = () => mockSocketEmit.mock.calls.filter(([event]) => event === 'session:join');

    it('not streaming: one join on the first connect and one per reconnect', () => {
      renderChatPage();
      connect();
      expect(joins()).toEqual([['session:join', SID, 'test-project']]);

      mockSocketEmit.mockClear();
      connect();
      expect(joins()).toEqual([['session:join', SID, 'test-project']]);
      mockSocketEmit.mockClear();
      connect();
      expect(joins()).toEqual([['session:join', SID, 'test-project']]);
    });

    it('streaming: the reconnect is still one join — its history and buffer replay carry the turn on', () => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: SID,
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'partial' }],
        streamingStartedAt: new Date(),
      });
      renderChatPage();
      connect();
      mockSocketEmit.mockClear();

      connect();

      expect(joins()).toEqual([['session:join', SID, 'test-project']]);
      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('a Codex conversation given its real ID while the connection is down: the reconnect joins the new ID only', async () => {
      const OLD = 'e601a565-33a5-4d32-8af1-bf2e10c106db';
      const NEW = '019b0f3c-7a51-7d22-9e3a-5c1f2a4b6d70';
      const router = createMemoryRouter(
        [{ path: '/project/:projectSlug/session/:sessionId', element: <ChatPage /> }],
        { initialEntries: [`/project/test-project/session/${OLD}`] },
      );
      render(<RouterProvider router={router} />);
      connect();
      expect(joins()).toEqual([['session:join', OLD, 'test-project']]);

      // The server minted the conversation's ID mid-turn (codex birth) — the screen moves to it.
      act(() => {
        useChatStore.setState({
          isStreaming: true,
          streamingSessionId: NEW,
          streamingMessageId: 'msg-1',
          streamingSegments: [{ type: 'text', content: 'partial' }],
          streamingStartedAt: new Date(),
          rekeyedSessionId: NEW,
        });
      });
      expect(mockNavigate).toHaveBeenCalledWith(`/project/test-project/session/${NEW}`, { replace: true });
      await act(async () => { await router.navigate(`/project/test-project/session/${NEW}`, { replace: true }); });
      mockSocketEmit.mockClear();

      connect();

      expect(joins()).toEqual([['session:join', NEW, 'test-project']]);
      expect(useChatStore.getState().isStreaming).toBe(true);
    });
  });

  describe('Loading state', () => {
    it('should show loading skeleton when isLoading is true', () => {
      useMessageStore.setState({ isLoading: true });

      renderChatPage();

      expect(screen.getByRole('status', { name: '메시지 로딩 중' })).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: '메시지 입력' })).toBeDisabled();
    });
  });

  describe('Error state', () => {
    it('should show error state when history load failed', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ error: 'network' }); });

      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText('다시 시도')).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: '메시지 입력' })).toBeDisabled();
    });

    it('should return to the loading state (re-arming the watchdog) when retry is clicked', async () => {
      renderChatPage();
      act(() => { setStoreWithSession({ error: 'server' }); });

      const retryButton = screen.getByText('다시 시도');
      // Story 27.1: Retry re-joins the session via socket, not fetchMessages
      act(() => { fireEvent.click(retryButton); });

      const state = useMessageStore.getState();
      expect(state.error).toBeNull();
      expect(state.isLoading).toBe(true);
    });
  });

  describe('History-delivery watchdog', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('re-joins the session every 5s with forceReplay while history is still undelivered', () => {
      renderChatPage();
      // The mount effect put the store into loading for session-123; no
      // stream:status arrives (socket mock is inert) — the watchdog retries.
      act(() => { vi.advanceTimersByTime(5000); });

      expect(mockSocketEmit).toHaveBeenCalledWith('session:join', 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', 'test-project', { forceReplay: true });
      // Still loading — the retry alone must not settle the view.
      expect(useMessageStore.getState().isLoading).toBe(true);

      // A second unanswered interval fires another forced re-join — the retry
      // is periodic, not one-shot (a single retry lost to the same connection
      // flap left the view stuck before the 2026-09-11 rework).
      const countForcedJoins = () =>
        mockSocketEmit.mock.calls.filter(
          (c) => c[0] === 'session:join' && c[3]?.forceReplay === true
        ).length;
      const afterFirst = countForcedJoins();
      act(() => { vi.advanceTimersByTime(5000); });
      expect(countForcedJoins()).toBeGreaterThan(afterFirst);
    });

    it('surfaces a retryable timeout error state at 10s instead of the empty new-session view', () => {
      renderChatPage();

      act(() => { vi.advanceTimersByTime(10000); });

      const state = useMessageStore.getState();
      expect(state.isLoading).toBe(false);
      expect(state.error).toBe('timeout');
      expect(screen.getByRole('alert')).toBeInTheDocument();
      // The empty-session view must NOT be shown for an undelivered transcript.
      expect(screen.queryByText('새 세션')).not.toBeInTheDocument();
    });

    it('keeps auto-retrying behind the timeout error screen', () => {
      renderChatPage();

      act(() => { vi.advanceTimersByTime(10000); });
      expect(useMessageStore.getState().error).toBe('timeout');
      mockSocketEmit.mockClear();

      // Well past the error surface, forced re-joins keep flowing — the view
      // recovers on its own the moment the server answers.
      act(() => { vi.advanceTimersByTime(15000); });
      expect(mockSocketEmit).toHaveBeenCalledWith('session:join', 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', 'test-project', { forceReplay: true });
    });

    it('stays quiet once history has arrived', () => {
      renderChatPage();
      // Simulate stream:history arrival (empty session settles as truly empty)
      act(() => { setStoreWithSession({ messages: [] }); });

      act(() => { vi.advanceTimersByTime(10000); });

      const state = useMessageStore.getState();
      expect(state.error).toBeNull();
      expect(mockSocketEmit).not.toHaveBeenCalledWith('session:join', 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', 'test-project');
      expect(mockSocketEmit).not.toHaveBeenCalledWith('session:join', 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', 'test-project', { forceReplay: true });
    });
  });

  // RU-03.2.1 v2 verify51 #49: the page draws a conversation's own screen (new-session
  // welcome, engine and permission controls) only once the project list says what it is —
  // these cases open an ordinary project whose list is read.
  const listOrdinaryProject = () => useProjectStore.setState({
    projects: [{ projectSlug: 'test-project', originalPath: '/test/path', sessionCount: 0, lastModified: '2026-01-01T00:00:00Z', isBmadProject: false }],
    hasListed: true,
    error: null,
  });

  describe('Empty state', () => {
    beforeEach(listOrdinaryProject);
    it('should show empty state when no messages', () => {
      renderChatPage();
      // Simulate stream:history arrival with empty messages
      act(() => { setStoreWithSession({ messages: [] }); });

      expect(screen.getByText('새 세션')).toBeInTheDocument();
    });
  });

  describe('New session state', () => {
    beforeEach(listOrdinaryProject);
    it('should show new session state for session/e601a565-33a5-4d32-8af1-bf2e10c106db', () => {
      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      // Simulate stream:history arrival with empty messages
      act(() => { setStoreWithSession({ messages: [] }, 'test-project', 'e601a565-33a5-4d32-8af1-bf2e10c106db'); });

      expect(screen.getByText('새 세션')).toBeInTheDocument();
    });
  });

  describe('Messages rendering', () => {
    it('should render messages when loaded', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByText('Hello')).toBeInTheDocument();
      expect(screen.getByText('Hi! How can I help?')).toBeInTheDocument();
    });

    it('should render tool_use messages as ToolCallCard', () => {
      const toolMessage: HistoryMessage = {
        id: 'msg-tool',
        type: 'tool_use',
        content: 'Calling Read',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Read',
        toolInput: { file_path: '/index.ts' },
      };

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [toolMessage], pagination: mockPagination }); });

      expect(screen.getByText('Read')).toBeInTheDocument();
    });
  });

  describe('Header functionality', () => {
    it('should display project slug in header', () => {
      renderChatPage('my-project');
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }, 'my-project'); });

      expect(screen.getByText('my-project')).toBeInTheDocument();
    });

    it('should navigate back when back button clicked', async () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      const backButton = screen.getByRole('button', { name: '세션 목록으로 돌아가기' });
      fireEvent.click(backButton);

      expect(mockNavigate).toHaveBeenCalledWith('/project/test-project/sessions');
    });

    it('should have refresh button in header when messages are shown', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('button', { name: '새로고침' })).toBeInTheDocument();
    });

  });

  describe('Message delivery (Story 27.1)', () => {
    // Pagination was removed in Story 27.1 — messages are delivered via stream:history.
    it('should render all messages delivered via stream:history', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByText('Hello')).toBeInTheDocument();
      expect(screen.getByText('Hi! How can I help?')).toBeInTheDocument();
    });
  });

  describe('Accessibility', () => {
    it('should have aria-live on message area', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('log')).toHaveAttribute('aria-live', 'polite');
    });
  });

  describe('PermissionModeSelector integration (Story 5.2)', () => {
    // PermissionModeSelector is now a single toggle button that cycles through modes
    // The page starts each conversation on the default chain (RU-03.2.1 v2 verify4 #18) — the global
    // default here is 'default' (label: 'Ask'); clicking cycles: default → acceptEdits → plan → auto → bypassPermissions → default
    beforeEach(() => {
      listOrdinaryProject();
      usePreferencesStore.setState({ preferences: { permissionMode: 'default' }, loaded: true });
    });
    it('should render PermissionModeSelector in new session state', () => {
      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );

      // Default mode is 'default' which shows 'Ask' label
      expect(screen.getByRole('button', { name: /권한 모드/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /권한 모드/i })).toHaveTextContent('Ask');
    });

    it('should render PermissionModeSelector in messages state', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('button', { name: /권한 모드/i })).toBeInTheDocument();
    });

    it('should render PermissionModeSelector in loading state', () => {
      // Loading state is the default on mount — no need to set store after render
      renderChatPage();

      const permissionButton = screen.getByRole('button', { name: /권한 모드/i });
      expect(permissionButton).toBeInTheDocument();
      expect(permissionButton).toBeDisabled();
    });

    it('should render PermissionModeSelector in error state', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ error: 'network' }); });

      const permissionButton = screen.getByRole('button', { name: /권한 모드/i });
      expect(permissionButton).toBeInTheDocument();
      expect(permissionButton).toBeDisabled();
    });

    it('should render PermissionModeSelector in empty state', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      expect(screen.getByRole('button', { name: /권한 모드/i })).toBeInTheDocument();
    });

    it('should cycle permission mode when clicked', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      const permissionButton = screen.getByRole('button', { name: /권한 모드/i });
      // Default mode is 'default' (Ask), clicking cycles to next: acceptEdits (Edits)
      fireEvent.click(permissionButton);
      expect(useChatStore.getState().permissionMode).toBe('acceptEdits');
    });
  });

  describe('New session button (Story 5.3)', () => {
    it('should render new session button in header', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
    });

    it('should render new session button in new session state', () => {
      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      act(() => { setStoreWithSession({ messages: [] }, 'test-project', 'e601a565-33a5-4d32-8af1-bf2e10c106db'); });

      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
    });

    it('should render new session button in loading state', () => {
      // Loading state is the default on mount
      renderChatPage();

      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
    });

    it('should render new session button in error state', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ error: 'network' }); });

      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
    });

    it('should render new session button in empty state', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
    });

    it('should navigate to new session URL when clicked', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      fireEvent.click(screen.getByRole('button', { name: '새 세션 시작' }));

      expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/\/project\/test-project\/session\/.+/));
    });

    it('should call clearMessages when new session button is clicked', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      fireEvent.click(screen.getByRole('button', { name: '새 세션 시작' }));

      expect(mockClearMessages).toHaveBeenCalled();
    });

    it('should navigate to new session directly even when streaming is active', () => {
      useChatStore.setState({ isStreaming: true });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      fireEvent.click(screen.getByRole('button', { name: '새 세션 시작' }));

      // Should navigate without showing a confirm modal
      expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/\/project\/test-project\/session\/.+/));
      expect(mockClearMessages).toHaveBeenCalled();
    });

    it('should pass sessionId and resume false for new session when sending', async () => {
      // Spy on chatStore sendMessage to verify the arguments
      const sendMessageSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendMessageSpy });
      // Set up a project so workingDirectory is available
      useProjectStore.setState({
        projects: [{
          projectSlug: 'test-project',
          originalPath: '/test/path',
          sessionCount: 0,
          lastModified: '2026-01-01T00:00:00Z',
          isBmadProject: false,
        }],
      });

      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      // Simulate stream:history arrival with empty messages for new session
      act(() => { setStoreWithSession({ messages: [] }, 'test-project', 'e601a565-33a5-4d32-8af1-bf2e10c106db'); });

      // With useWebSocket mocked to isConnected:true, ChatInput.onSend fires through
      const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
      fireEvent.change(textarea, { target: { value: 'Test message' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      // Verify sendMessage was called with the unborn id and resume:false — once the
      // new session's engine is decided (RU-03.2.1 v2 #11: a first send waits for it)
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalledWith('Test message', expect.objectContaining({
        sessionId: 'e601a565-33a5-4d32-8af1-bf2e10c106db',
        resume: false,
        workingDirectory: '/test/path',
      })));
    });

    it('should clear messages when clicking new session button on /session/e601a565-33a5-4d32-8af1-bf2e10c106db route', () => {
      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      act(() => { setStoreWithSession({ messages: [] }, 'test-project', 'e601a565-33a5-4d32-8af1-bf2e10c106db'); });

      fireEvent.click(screen.getByRole('button', { name: '새 세션 시작' }));

      expect(mockClearMessages).toHaveBeenCalled();
    });
  });

  describe('Context usage display (Story 5.6)', () => {
    const mockContextUsage = {
      inputTokens: 100000,
      outputTokens: 500,
      cacheReadInputTokens: 50000,
      cacheCreationInputTokens: 3000,
      totalCostUSD: 0.03,
      contextWindow: 200000,
    };

    it('should pass contextUsage to ChatInput when available', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      // Set contextUsage after initial render (resetContextUsage fires on mount)
      act(() => {
        useChatStore.setState({ contextUsage: mockContextUsage });
      });

      // ContextUsageDisplay is rendered inside ChatInput, not ChatHeader
      expect(screen.getByTestId('context-usage-display')).toBeInTheDocument();
    });

    it('a click on the gauge compacts a codex session too (the engine maps /compact)', () => {
      const sendMessageSpy = vi.fn();
      const previousProvider = useChatStore.getState().currentSessionProvider;
      useChatStore.setState({ sendMessage: sendMessageSpy });
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });
      act(() => {
        // Well below critical — at critical the click opens a new session instead.
        useChatStore.setState({
          currentSessionProvider: 'codex',
          contextUsage: { ...mockContextUsage, inputTokens: 40000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
          isStreaming: false,
        });
      });

      fireEvent.click(screen.getByTestId('context-usage-display'));

      expect(sendMessageSpy).toHaveBeenCalledWith('/compact', expect.objectContaining({ workingDirectory: '/test/path', resume: true }));
      useChatStore.setState({ currentSessionProvider: previousProvider });
    });

    it('should not render ContextUsageDisplay when contextUsage is null', () => {
      useChatStore.setState({ contextUsage: null });
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.queryByTestId('context-usage-display')).not.toBeInTheDocument();
    });

    it('should reset contextUsage on session change', () => {
      const mockResetContextUsage = vi.fn();
      useChatStore.setState({ resetContextUsage: mockResetContextUsage });

      renderChatPage();

      expect(mockResetContextUsage).toHaveBeenCalled();
    });
  });

  describe('Session quick access panel (Story 5.7)', () => {
    it('should render panel toggle button in header', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByTestId('panel-toggle-button')).toBeInTheDocument();
    });

    it('should render panel toggle button in all render paths', () => {
      // Loading state (default on mount)
      const { unmount: unmount2 } = renderChatPage();
      expect(screen.getByTestId('panel-toggle-button')).toBeInTheDocument();
      unmount2();

      // Error state
      const { unmount: unmount3 } = renderChatPage();
      act(() => { setStoreWithSession({ error: 'network' }); });
      expect(screen.getByTestId('panel-toggle-button')).toBeInTheDocument();
      unmount3();

      // Empty state
      const { unmount: unmount4 } = renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });
      expect(screen.getByTestId('panel-toggle-button')).toBeInTheDocument();
      unmount4();
    });

    it('should open panel when toggle button is clicked', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      // Open the panel
      fireEvent.click(screen.getByTestId('panel-toggle-button'));

      // QuickPanel should be visible with sessions content (default)
      expect(screen.getByTestId('quick-panel')).toBeInTheDocument();
      expect(screen.getByTestId('quick-panel')).toHaveAttribute('aria-label', '세션 목록');
    });
  });

  describe('Abort response (Story 5.4)', () => {
    it('should show abort button when streaming', () => {
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac' });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
    });

    it('should show send button when not streaming', () => {
      useChatStore.setState({ isStreaming: false });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      expect(screen.getByRole('button', { name: /전송/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /중단/i })).not.toBeInTheDocument();
    });

    it('should show abort button in new session state when streaming', () => {
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'pending' });

      render(
        <MemoryRouter initialEntries={['/project/test-project/session/e601a565-33a5-4d32-8af1-bf2e10c106db']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      act(() => { setStoreWithSession({ messages: [] }, 'test-project', 'e601a565-33a5-4d32-8af1-bf2e10c106db'); });

      expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
    });

    it('should show abort button in empty state when streaming', () => {
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac' });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
    });

    it('should navigate to new session without aborting when streaming is active', () => {
      useChatStore.setState({ isStreaming: true });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      fireEvent.click(screen.getByRole('button', { name: '새 세션 시작' }));

      // Should navigate immediately without showing a modal
      expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/\/project\/test-project\/session\/.+/));
    });
  });

  describe('Agent Quick Launch (Story 8.3)', () => {
    const agentCommands = [
      {
        command: '/BMad:agents:dev',
        name: 'Dev',
        description: 'Full Stack Developer',
        category: 'agent' as const,
        icon: '\uD83D\uDCBB',
      },
    ];

    const setupBmadProject = () => {
      useProjectStore.setState({
        projects: [{
          projectSlug: 'test-project',
          originalPath: '/test/path',
          sessionCount: 0,
          lastModified: '2026-01-01T00:00:00Z',
          isBmadProject: true,
        }],
      });
      mockUseSlashCommands.mockReturnValue({
        commands: agentCommands,
        starCommands: {},
        isLoading: false,
      });
    };

    beforeEach(() => {
      // Reset project store to clean state before each agent test
      useProjectStore.setState({
        projects: [],
        isLoading: false,
        error: null,
      });
    });

    afterEach(() => {
      mockUseSlashCommands.mockReturnValue({
        commands: [],
        starCommands: {},
        isLoading: false,
      });
    });

    it('should call handleSendMessage directly when session is empty', async () => {
      setupBmadProject();
      const sendMessageSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendMessageSpy });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      // Open agent popup
      fireEvent.click(screen.getByTestId('bmad-agent-button'));

      // Click the agent
      fireEvent.click(screen.getByTestId('bmad-agent-item-0'));

      // Should call sendMessage directly (via handleSendMessage) — once the engine is decided
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalledWith('/BMad:agents:dev', expect.objectContaining({
        workingDirectory: '/test/path',
        resume: false,
      })));
    });

    it('should navigate to new session directly when messages exist (no confirm dialog)', () => {
      setupBmadProject();
      const mockAbortResponse = vi.fn();
      useChatStore.setState({ abortResponse: mockAbortResponse });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      // Open agent popup
      fireEvent.click(screen.getByTestId('bmad-agent-button'));

      // Click the agent
      fireEvent.click(screen.getByTestId('bmad-agent-item-0'));

      // Agent select now navigates directly without confirmation — and, like the
      // new-session button, leaves the running turn alone (RU-03.2.1 v2 #4)
      expect(mockAbortResponse).not.toHaveBeenCalled();
      expect(mockClearMessages).toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/\/project\/test-project\/session\/[a-f0-9-]+/));
    });

    it('should allow agent popup during streaming', () => {
      setupBmadProject();
      useChatStore.setState({ isStreaming: true });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      // BmadAgentButton can be opened during streaming
      const agentButton = screen.getByTestId('bmad-agent-button');
      fireEvent.click(agentButton);

      // Agent popup opens and shows items
      expect(screen.getByTestId('bmad-agent-item-0')).toBeInTheDocument();
    });

    it('should navigate to new session and set pending agent command', () => {
      setupBmadProject();
      const mockAbortResponse = vi.fn();
      const mockClearStreamingSegments = vi.fn();
      const mockResetSelectedModel = vi.fn();
      useChatStore.setState({
        abortResponse: mockAbortResponse,
        clearStreamingSegments: mockClearStreamingSegments,
        resetSelectedModel: mockResetSelectedModel,
      });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      // Open agent popup and click agent
      fireEvent.click(screen.getByTestId('bmad-agent-button'));
      fireEvent.click(screen.getByTestId('bmad-agent-item-0'));

      // Verify all handleAgentLaunch preparation steps (no abort — RU-03.2.1 v2 #4)
      expect(mockAbortResponse).not.toHaveBeenCalled();
      expect(mockClearMessages).toHaveBeenCalled();
      expect(mockClearStreamingSegments).toHaveBeenCalled();
      expect(mockResetSelectedModel).toHaveBeenCalled();

      // Navigate directly to new session (UUID-based)
      expect(mockNavigate).toHaveBeenCalledWith(
        expect.stringMatching(/\/project\/test-project\/session\/[a-f0-9-]+/)
      );
    });

    it('should call sendMessage directly when agent is selected in empty session', async () => {
      setupBmadProject();
      const sendMessageSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendMessageSpy });

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      // Open agent popup and click agent
      fireEvent.click(screen.getByTestId('bmad-agent-button'));
      fireEvent.click(screen.getByTestId('bmad-agent-item-0'));

      // In empty sessions, sendMessage is called directly with the agent command
      // (once the engine is decided — RU-03.2.1 v2 #11)
      await waitFor(() => expect(sendMessageSpy).toHaveBeenCalledWith(
        '/BMad:agents:dev',
        expect.objectContaining({
          workingDirectory: '/test/path',
          resume: false,
        })
      ));
      // Should NOT navigate — stays in same session
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('should navigate directly to new session without showing confirm dialog message', () => {
      setupBmadProject();

      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      // Open agent popup and click agent
      fireEvent.click(screen.getByTestId('bmad-agent-button'));
      fireEvent.click(screen.getByTestId('bmad-agent-item-0'));

      // Agent launches immediately without confirm dialog text
      expect(screen.queryByText('진행 중인 대화가 있습니다. 에이전트를 새 세션에서 시작하시겠습니까?')).not.toBeInTheDocument();
      expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/\/project\/test-project\/session\/[a-f0-9-]+/));
    });
  });

  describe('History AskUserQuestion rendering (Story 7.1)', () => {
    it('should render AskUserQuestion as InteractiveResponseCard with responded status', () => {
      // After parser merge, tool_result is merged into tool_use's toolResult field
      const askMessage: HistoryMessage = {
        id: 'msg-ask-1',
        type: 'tool_use',
        content: '',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'AskUserQuestion',
        toolInput: {
          questions: [{
            question: 'Which option do you prefer?',
            header: 'Preference',
            options: [
              { label: 'Option A', description: 'First option' },
              { label: 'Option B' },
            ],
            multiSelect: false,
          }],
        },
        toolResult: { success: true, output: 'Option A' },
      };

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [askMessage], pagination: mockPagination }); });

      // Should render InteractiveResponseCard, not ToolCallCard
      expect(screen.getByTestId('interactive-response-card')).toBeInTheDocument();
      // Should show the response value from tool_result content
      expect(screen.getByText('Option A')).toBeInTheDocument();
    });

    it('should show tool_result output as response value when toolResult.output is available', () => {
      // After parser merge, tool_result is merged into tool_use's toolResult field
      const askMessage: HistoryMessage = {
        id: 'msg-ask-2',
        type: 'tool_use',
        content: '',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'AskUserQuestion',
        toolInput: {
          questions: [{
            question: 'Pick one',
            header: 'Choice',
            options: [{ label: 'X' }, { label: 'Y' }],
          }],
        },
        toolResult: { success: true, output: 'Y' },
      };

      renderChatPage();
      act(() => { setStoreWithSession({ messages: [askMessage], pagination: mockPagination }); });

      expect(screen.getByTestId('interactive-response-card')).toBeInTheDocument();
      expect(screen.getByText('Y')).toBeInTheDocument();
    });
  });

  // BS-21: session-scoped schedule entry — born-only exposure + pre-filled dialog
  describe('session-scoped schedule entry (BS-21)', () => {
    it('shows no schedule entry on an unborn (empty) session', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: [] }); });

      expect(screen.queryByTestId('header-schedule-button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('header-menu-schedule')).not.toBeInTheDocument();
    });

    it('shows the entry on a born session and opens the dialog pre-filled with the current project/session', async () => {
      useProjectStore.setState({
        projects: [{
          projectSlug: 'test-project',
          originalPath: '/test/path',
          sessionCount: 1,
          lastModified: '2026-09-18T00:00:00Z',
          isBmadProject: false,
        }],
      });
      renderChatPage();
      act(() => { setStoreWithSession({ messages: mockMessages, pagination: mockPagination }); });

      fireEvent.click(screen.getByTestId('header-schedule-button'));

      expect(screen.getByTestId('schedule-create-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('schedule-project-select')).toHaveValue('test-project');
      // Target radio pre-set to existing session, current session pinned even
      // though the (mocked) session list comes back empty.
      await waitFor(() => expect(screen.getByTestId('schedule-session-select')).toHaveValue('fdabaf39-2eca-4d78-8e5e-86ae056d9dac'));
    });
  });

  // Story 25.11: Fork session tests
  describe('fork session (Story 25.11)', () => {
    it('navigates to forked session when forkedSessionId is set', async () => {
      renderChatPage();

      // Simulate forkedSessionId being set by useStreaming handler
      act(() => {
        useChatStore.setState({ forkedSessionId: '4a581214-401a-47a2-81ca-1fce11a6c73a' });
      });

      await waitFor(() => {
        expect(mockNavigate).toHaveBeenCalledWith(
          '/project/test-project/session/4a581214-401a-47a2-81ca-1fce11a6c73a'
        );
      });

      // forkedSessionId should be cleared after navigation
      expect(useChatStore.getState().forkedSessionId).toBeNull();
    });
  });

  // Epic 41 (Story 41.5): codex fork affordance — HEAD fork only, so the fork
  // button renders exclusively on the LAST assistant message (never mid-stream).
  describe('codex fork affordance (Story 41.5)', () => {
    const twoTurnMessages: HistoryMessage[] = [
      { id: 'u1', type: 'user', content: 'first question', timestamp: '2026-07-16T10:00:00Z' },
      { id: 'a1', type: 'assistant', content: 'first answer', timestamp: '2026-07-16T10:00:05Z' },
      { id: 'u2', type: 'user', content: 'second question', timestamp: '2026-07-16T10:01:00Z' },
      { id: 'a2', type: 'assistant', content: 'second answer', timestamp: '2026-07-16T10:01:05Z' },
    ];
    const FORK_LABEL = '여기서 새 세션으로 포크';

    afterEach(() => {
      mockSessionStoreReturnValue.sessions = [] as never[];
      useChatStore.setState({ currentSessionProvider: 'claude' });
    });

    it('renders the fork button ONLY on the last assistant message on codex', () => {
      // Session-list cache marks the session codex — the mount effect seeds the provider
      mockSessionStoreReturnValue.sessions = [
        { sessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', provider: 'codex' },
      ] as never[];
      renderChatPage();
      act(() => { setStoreWithSession({ messages: twoTurnMessages, pagination: mockPagination }); });

      const forkButtons = screen.getAllByLabelText(FORK_LABEL);
      expect(forkButtons).toHaveLength(1);
      expect(forkButtons[0].closest('[data-message-id]')?.getAttribute('data-message-id')).toBe('a2');
    });

    it('renders fork buttons on ALL assistant messages on claude (regression pin)', () => {
      renderChatPage();
      act(() => { setStoreWithSession({ messages: twoTurnMessages, pagination: mockPagination }); });

      expect(screen.getAllByLabelText(FORK_LABEL)).toHaveLength(2);
    });

    it('renders NO fork button on codex while streaming', () => {
      mockSessionStoreReturnValue.sessions = [
        { sessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', provider: 'codex' },
      ] as never[];
      renderChatPage();
      act(() => {
        setStoreWithSession({ messages: twoTurnMessages, pagination: mockPagination });
        useChatStore.setState({ isStreaming: true, streamingSessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac' });
      });

      expect(screen.queryAllByLabelText(FORK_LABEL)).toHaveLength(0);
    });
  });

  // Epic 41 (Story 41.5): board codex deep link — ?engine=codex consumption
  // in the task auto-send effect (provider flips BEFORE the first send).
  describe('engine URL param consumption (Story 41.5)', () => {
    const renderChatPage = renderJoinedChatPage;
    afterEach(() => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      window.history.replaceState(null, '', '/');
    });

    it('flips the unborn session provider to codex before the task auto-send', async () => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      window.history.replaceState(
        null, '',
        '/project/test-project/session/299d1b82-8f16-4259-8b63-5255b6ba555a?task=%25quick-fix-issue%20docs%2Fissues%2FISSUE-1.md&engine=codex'
      );
      renderChatPage('test-project', '299d1b82-8f16-4259-8b63-5255b6ba555a');

      await waitFor(() => {
        expect(useChatStore.getState().currentSessionProvider).toBe('codex');
      });
      // The param is stripped with the existing replaceState
      expect(window.location.search).toBe('');
    });

    it('ignores unknown engine values (claude default)', async () => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      window.history.replaceState(
        null, '',
        '/project/test-project/session/d46de92d-c4e4-44e3-88fc-9409fc388e17?task=%25quick-fix-issue%20x.md&engine=gemini'
      );
      renderChatPage('test-project', 'd46de92d-c4e4-44e3-88fc-9409fc388e17');

      // Give the 100ms auto-send window time to fire, then confirm no flip
      await new Promise((r) => setTimeout(r, 300));
      expect(useChatStore.getState().currentSessionProvider).toBe('claude');
      expect(window.location.search).toBe(''); // task consumed either way
    });

    it('keeps claude when the engine param is absent', async () => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      window.history.replaceState(
        null, '',
        '/project/test-project/session/0964d69a-9596-4c65-8090-04ac0e7dda84?task=%25quick-fix-issue%20x.md'
      );
      renderChatPage('test-project', '0964d69a-9596-4c65-8090-04ac0e7dda84');

      await new Promise((r) => setTimeout(r, 300));
      expect(useChatStore.getState().currentSessionProvider).toBe('claude');
    });
  });

  // ── Story 44.2: default-provider chain seed + auto-send settle gate ─────────
  describe('provider seed for unborn sessions (Story 44.2)', () => {
    const renderChatPage = renderJoinedChatPage;
    afterEach(() => {
      useChatStore.getState().resetCodexSessionState();
      mockSessionStoreReturnValue.sessions = [] as never[];
      window.history.replaceState(null, '', '/');
    });

    const chat = () => useChatStore.getState();

    it('no setting → seeds claude with no notice (back-compat)', async () => {
      renderChatPage('test-project', '96a7d033-acbb-4a26-881b-6137e53c5b55');
      await waitFor(() => {
        expect(chat().currentSessionProvider).toBe('claude');
        expect(chat().providerSeedNotice).toBeNull();
        expect(chat().providerSelectionTouched).toBe(false);
      });
    });

    it('global defaultProvider=codex + codex available → seeds codex, no notice', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      renderChatPage('test-project', '017e930d-f29f-46bd-8351-e8ac43305ba8');
      await waitFor(() => {
        expect(chat().currentSessionProvider).toBe('codex');
      });
      expect(chat().providerSeedNotice).toBeNull();
      // Seed path must NOT mark the selection as touched
      expect(chat().providerSelectionTouched).toBe(false);
    });

    it('project providerOverride=claude wins over a global codex default', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      mockGetSettings.mockResolvedValue({
        providerOverride: 'claude',
        effectiveModel: '', effectivePermissionMode: 'default',
        effectiveEngineMode: 'sdk', effectiveProvider: 'claude', _overrides: ['providerOverride'],
      });
      renderChatPage('test-project', 'a654ec40-8d27-4f1f-8942-f7f0619385ca');
      // Must stay claude AFTER the settings arrive (settle includes the fetch)
      await waitFor(() => {
        expect(chat().providerSeedNotice).toBeNull();
        expect(chat().currentSessionProvider).toBe('claude');
      });
    });

    it('default=codex but not authenticated → falls back to claude WITH the reason notice', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      engineStatusState.codex.codexStatus = { cliInstalled: true, authenticated: false };
      renderChatPage('test-project', '4f7f5cec-fb03-49b8-886b-b93cf34c18b6');
      await waitFor(() => {
        expect(chat().currentSessionProvider).toBe('claude');
        expect(chat().providerSeedNotice).toEqual({
          configured: 'codex',
          reason: 'codex-not-authenticated',
        });
      });
    });

    it('default=codex but not installed → reason distinguishes install from login', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      engineStatusState.codex.codexStatus = { cliInstalled: false, authenticated: false };
      renderChatPage('test-project', 'ebffcf35-1ab8-483c-8c10-3e3ff210bb5b');
      await waitFor(() => {
        expect(chat().providerSeedNotice).toEqual({
          configured: 'codex',
          reason: 'codex-not-installed',
        });
      });
    });

    it('default=claude but claude not connected + codex available → falls back to codex with notice (SM Decision 8)', async () => {
      engineStatusState.cli.cliStatus = { cliInstalled: true, authenticated: false, apiKeySet: false };
      renderChatPage('test-project', 'b9784d3a-ae08-47ff-88e6-b0c202ba1151');
      await waitFor(() => {
        expect(chat().currentSessionProvider).toBe('codex');
        expect(chat().providerSeedNotice).toEqual({
          configured: 'claude',
          reason: 'claude-not-connected',
        });
      });
    });

    it('both engines unavailable → keeps the chain value with NO notice (blocking UI is 44.4)', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      engineStatusState.cli.cliStatus = { cliInstalled: false, authenticated: false, apiKeySet: false };
      engineStatusState.codex.codexStatus = { cliInstalled: false, authenticated: false };
      renderChatPage('test-project', '2adfef22-de45-42a4-8ba9-4073389496e2');
      await waitFor(() => {
        expect(chat().currentSessionProvider).toBe('codex');
      });
      expect(chat().providerSeedNotice).toBeNull();
    });

    it('a user touch before settle is never overwritten by the seed', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      // Defer the settings fetch so the seed waits — the user clicks meanwhile
      let resolveSettings!: (v: unknown) => void;
      mockGetSettings.mockReturnValue(new Promise((r) => { resolveSettings = r; }));
      renderChatPage('test-project', 'a08d934e-2dc0-44ff-87bc-919bfc8cc2dd');

      act(() => { useChatStore.getState().setCurrentSessionProvider('claude'); }); // user click
      act(() => { resolveSettings({ effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk', effectiveProvider: 'codex', _overrides: [] }); });

      await new Promise((r) => setTimeout(r, 200));
      expect(chat().currentSessionProvider).toBe('claude');
      expect(chat().providerSelectionTouched).toBe(true);
    });

    it('a BORN session (list-cache entry WITH substance) is never seeded', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      mockSessionStoreReturnValue.sessions = [
        // Born = the cache knows substance (recorded messages); provider absent = claude back-compat
        { sessionId: '450594d1-4b72-42c1-8fc4-609026cb68c3', provider: undefined, messageCount: 5 },
      ] as never[];
      renderChatPage('test-project', '450594d1-4b72-42c1-8fc4-609026cb68c3');
      await new Promise((r) => setTimeout(r, 200));
      // Cache knows this born claude session → no codex seed despite the default
      expect(chat().currentSessionProvider).toBe('claude');
    });

    it('an UNBORN list echo (messageCount 0, no provider) does NOT block the seed (live finding 2026-07-21)', async () => {
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      // The server list can echo an unborn session (join/prompt-history side
      // effects) before its first send — mere presence must not read as "born".
      mockSessionStoreReturnValue.sessions = [
        { sessionId: 'eb48d443-eeca-47ee-8879-46948eeab963', provider: undefined, messageCount: 0 },
        { sessionId: 'other-born', provider: 'codex', messageCount: 3 },
      ] as never[];
      renderChatPage('test-project', 'eb48d443-eeca-47ee-8879-46948eeab963');
      await waitFor(() => {
        expect(chat().currentSessionProvider).toBe('codex');
      });
      expect(chat().providerSeedNotice).toBeNull();
    });

    it('seeds ONCE per session — a later settings change never re-flips (SM Decision 2)', async () => {
      renderChatPage('test-project', '28d2d1e1-24b0-49a1-8e05-ca03829592c8');
      await waitFor(() => expect(chat().currentSessionProvider).toBe('claude'));

      // Default flips to codex AFTER the seed settled — the choice must not move
      act(() => {
        usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      });
      await new Promise((r) => setTimeout(r, 200));
      expect(chat().currentSessionProvider).toBe('claude');
    });

    // The Hami screen has no engine card: the engine follows the Hami settings'
    // order "from the next message you send" (manual §5.8), so an unborn residence
    // conversation's seed follows the order and availability until a send goes out.
    describe('RU-03.2.1 v2 verify33 #40 — an open, empty Hami conversation follows the engine order', () => {
      const residence = {
        projectSlug: 'test-project', originalPath: '/test/path', sessionCount: 0,
        lastModified: '2026-01-01T00:00:00Z', isBmadProject: false, isRepresentativeResidence: true as const,
      };
      const settingsWith = (providerOverride: 'claude' | 'codex') => ({
        providerOverride,
        effectiveModel: '', effectivePermissionMode: 'default',
        effectiveEngineMode: 'sdk', effectiveProvider: providerOverride, _overrides: ['providerOverride'],
      });
      /** What the Hami settings save (or another device's broadcast) does on this screen: the project settings are re-read. */
      const saveOrder = (providerOverride: 'claude' | 'codex') => act(() => {
        useChatStore.setState({ projectSettings: { ...(useChatStore.getState().projectSettings ?? {}), providerOverride } as never });
      });
      const ui = (sessionId: string) => (
        <MemoryRouter initialEntries={[`/project/test-project/session/${sessionId}`]}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      );
      beforeEach(() => { useProjectStore.setState({ projects: [residence as never] }); });
      afterEach(() => { useProjectStore.setState({ projects: [] }); });

      it('a saved order change moves the engine of the conversation that has not sent yet', async () => {
        mockGetSettings.mockResolvedValue(settingsWith('claude'));
        renderChatPage('test-project', 'c0a8e7f2-6b1d-4f3a-9e21-5d7c4b8a1f10');
        act(() => { setStoreWithSession({}, 'test-project', 'c0a8e7f2-6b1d-4f3a-9e21-5d7c4b8a1f10'); });
        await waitFor(() => expect(chat().projectSettings?.providerOverride).toBe('claude'));
        await waitFor(() => expect(chat().currentSessionProvider).toBe('claude'));

        saveOrder('codex');
        await waitFor(() => expect(chat().currentSessionProvider).toBe('codex'));
        expect(chat().providerSeedNotice).toBeNull();
        expect(chat().providerSelectionTouched).toBe(false);
      });

      it('an order whose first engine cannot be used falls back WITH the reason, and the reason follows a later login', async () => {
        mockGetSettings.mockResolvedValue(settingsWith('claude'));
        engineStatusState.codex.codexStatus = { cliInstalled: true, authenticated: false };
        const sessionId = '5e9b2c71-0d4a-4e8f-b3c6-7a1f2d9e8c04';
        const { rerender } = renderChatPage('test-project', sessionId);
        act(() => { setStoreWithSession({}, 'test-project', sessionId); });
        await waitFor(() => expect(chat().projectSettings?.providerOverride).toBe('claude'));

        saveOrder('codex');
        await waitFor(() => {
          expect(chat().currentSessionProvider).toBe('claude');
          expect(chat().providerSeedNotice).toEqual({ configured: 'codex', reason: 'codex-not-authenticated' });
        });

        // Codex logs in while the conversation still waits for its first message.
        engineStatusState.codex.codexStatus = { cliInstalled: true, authenticated: true };
        rerender(ui(sessionId));
        await waitFor(() => expect(chat().currentSessionProvider).toBe('codex'));
        expect(chat().providerSeedNotice).toBeNull();
      });

      it('never moves once the first send has gone out', async () => {
        mockGetSettings.mockResolvedValue(settingsWith('claude'));
        renderChatPage('test-project', '8d3f6a20-4c9e-4b17-a5d2-e1b0c7f94a36');
        act(() => { setStoreWithSession({}, 'test-project', '8d3f6a20-4c9e-4b17-a5d2-e1b0c7f94a36'); });
        await waitFor(() => expect(chat().projectSettings?.providerOverride).toBe('claude'));
        await waitFor(() => expect(chat().currentSessionProvider).toBe('claude'));

        act(() => { useChatStore.setState({ isStreaming: true }); }); // the send went out, server not confirmed yet
        saveOrder('codex');
        await new Promise((r) => setTimeout(r, 200));
        expect(chat().currentSessionProvider).toBe('claude');
      });

      it('a non-residence conversation still seeds ONCE (SM Decision 2 stays for the engine card)', async () => {
        useProjectStore.setState({ projects: [{ ...residence, isRepresentativeResidence: undefined } as never] });
        mockGetSettings.mockResolvedValue(settingsWith('claude'));
        renderChatPage('test-project', 'f47e1b93-2a6c-4d08-8e5f-3c9a0b7d2e61');
        act(() => { setStoreWithSession({}, 'test-project', 'f47e1b93-2a6c-4d08-8e5f-3c9a0b7d2e61'); });
        await waitFor(() => expect(chat().projectSettings?.providerOverride).toBe('claude'));
        await waitFor(() => expect(chat().currentSessionProvider).toBe('claude'));

        saveOrder('codex');
        await new Promise((r) => setTimeout(r, 200));
        expect(chat().currentSessionProvider).toBe('claude');
      });
    });
  });

  describe('Codex defaults wait for the session join', () => {
    it('leaves a cold-cache session unset while history is still loading', async () => {
      usePreferencesStore.setState({
        preferences: { defaultProvider: 'codex', codexDefaultModel: 'gpt-default', codexDefaultServiceTier: 'priority' }, loaded: true,
      });
      renderChatPage('test-project', '705d9329-377a-469f-82a0-11536d595870');
      await act(async () => {});

      expect(useMessageStore.getState().isLoading).toBe(true);
      expect(useChatStore.getState()).toMatchObject({ selectedCodexModel: '', selectedCodexServiceTier: '', providerResolved: false });
    });

    it('does not replace a born session policy snapshot with late project defaults', async () => {
      usePreferencesStore.setState({ preferences: { codexDefaultApprovalPolicy: 'untrusted', codexDefaultSandboxPolicy: 'read-only' }, loaded: true });
      let resolveSettings!: (v: unknown) => void;
      mockGetSettings.mockReturnValue(new Promise((r) => { resolveSettings = r; }));
      renderChatPage('test-project', '1691c864-5b2e-4165-8459-c0f4a2b03713');

      act(() => {
        useChatStore.getState().resolveSessionProvider('codex');
        useChatStore.setState({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
        setStoreWithSession({ messages: mockMessages }, 'test-project', '1691c864-5b2e-4165-8459-c0f4a2b03713');
        resolveSettings({ effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk', effectiveProvider: 'codex', _overrides: [] });
      });
      await act(async () => {});
      expect(useChatStore.getState()).toMatchObject({ currentSessionProvider: 'codex', codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
    });

    it('holds a task auto-send until the empty join is confirmed and the Fast defaults are seeded', async () => {
      const sendSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendSpy });
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex', codexDefaultServiceTier: 'priority' }, loaded: true });
      useProjectStore.setState({ projects: [{ projectSlug: 'test-project', originalPath: '/test/path', methodology: 'none' } as never] });
      window.history.replaceState(null, '', '/project/test-project/session/be8a3af7-f389-42f7-8ac1-ba4b7cbb16ed?task=run%20this');
      renderChatPage('test-project', 'be8a3af7-f389-42f7-8ac1-ba4b7cbb16ed');

      await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
      expect(sendSpy).not.toHaveBeenCalled();
      act(() => { setStoreWithSession({}, 'test-project', 'be8a3af7-f389-42f7-8ac1-ba4b7cbb16ed'); });
      await waitFor(() => { expect(sendSpy).toHaveBeenCalledWith('run this', expect.anything()); });
      expect(useChatStore.getState()).toMatchObject({ currentSessionProvider: 'codex', selectedCodexServiceTier: 'priority' });
      window.history.replaceState(null, '', '/');
    });
  });

  // ── Story 44.3: codex runtime-defaults seed ─────────────────────────────────
  describe('codex defaults seed (Story 44.3)', () => {
    const renderChatPage = renderJoinedChatPage;
    afterEach(() => {
      useChatStore.getState().resetCodexSessionState();
      mockSessionStoreReturnValue.sessions = [] as never[];
      window.history.replaceState(null, '', '/');
    });

    const chat = () => useChatStore.getState();

    it('unborn session: all five axes seed from the global chain, touched stays false', async () => {
      usePreferencesStore.setState({
        preferences: {
          codexDefaultModel: 'gpt-5.6-codex',
          codexDefaultEffort: 'high',
          codexDefaultServiceTier: 'priority',
          codexDefaultApprovalPolicy: 'on-request',
          codexDefaultSandboxPolicy: 'read-only',
        },
        loaded: true,
      });
      renderChatPage('test-project', '9ea65357-6f5b-4f11-8692-e6ddf3fa8308');
      await waitFor(() => {
        expect(chat().selectedCodexModel).toBe('gpt-5.6-codex');
      });
      expect(chat().selectedCodexEffort).toBe('high');
      expect(chat().selectedCodexServiceTier).toBe('priority');
      expect(chat().codexApprovalPolicy).toBe('on-request');
      expect(chat().codexSandboxPolicy).toBe('read-only');
      expect(chat().codexControlTouches).toEqual({});
    });

    it('project codex overrides win over globals on every axis', async () => {
      usePreferencesStore.setState({
        preferences: {
          codexDefaultModel: 'gpt-5.6-codex',
          codexDefaultServiceTier: 'priority',
          codexDefaultApprovalPolicy: 'on-request',
        },
        loaded: true,
      });
      mockGetSettings.mockResolvedValue({
        codexModelOverride: 'gpt-5.6-sol',
        codexServiceTierOverride: 'ultrafast',
        codexSandboxPolicyOverride: 'read-only',
        effectiveModel: '', effectivePermissionMode: 'default',
        effectiveEngineMode: 'sdk', effectiveProvider: 'claude',
        effectiveCodexModel: 'gpt-5.6-sol',
        effectiveCodexApprovalPolicy: 'on-request',
        effectiveCodexSandboxPolicy: 'read-only',
        _overrides: ['codexModelOverride', 'codexSandboxPolicyOverride'],
      });
      renderChatPage('test-project', 'db08e100-1bc2-44b2-84c9-f31e1d1995cb');
      await waitFor(() => {
        expect(chat().selectedCodexModel).toBe('gpt-5.6-sol'); // override wins
      });
      expect(chat().codexApprovalPolicy).toBe('on-request');    // global fills the gap
      expect(chat().codexSandboxPolicy).toBe('read-only');      // override wins
      expect(chat().selectedCodexServiceTier).toBe('ultrafast'); // override wins
      expect(chat().selectedCodexEffort).toBe('');              // unset axis stays absent
    });

    it('nothing configured: the seed is byte-equal to the pinned reset (regression pin)', async () => {
      renderChatPage('test-project', '164c7e8b-761e-4c19-8ed3-0030d605e377');
      await new Promise((r) => setTimeout(r, 200));
      expect(chat().selectedCodexModel).toBe('');
      expect(chat().selectedCodexEffort).toBe('');
      expect(chat().selectedCodexServiceTier).toBe('');
      expect(chat().codexApprovalPolicy).toBe('auto');
      expect(chat().codexSandboxPolicy).toBe('workspace-write');
    });

    it('BORN codex session: all axes belong to the session snapshot', async () => {
      usePreferencesStore.setState({
        preferences: {
          codexDefaultModel: 'gpt-5.6-codex',
          codexDefaultEffort: 'high',
          codexDefaultServiceTier: 'priority',
          codexDefaultApprovalPolicy: 'never',
          codexDefaultSandboxPolicy: 'read-only',
        },
        loaded: true,
      });
      mockSessionStoreReturnValue.sessions = [
        { sessionId: 'a5d0a330-e27b-4fe8-8831-45352a0f52e2', provider: 'codex', messageCount: 3 },
      ] as never[];
      renderChatPage('test-project', 'a5d0a330-e27b-4fe8-8831-45352a0f52e2');
      await act(async () => {});
      expect(chat().codexApprovalPolicy).toBe('auto');
      expect(chat().codexSandboxPolicy).toBe('workspace-write');
      // Global defaults must not replace any of a born session's axes.
      expect(chat().selectedCodexModel).toBe('');
      expect(chat().selectedCodexEffort).toBe('');
      expect(chat().selectedCodexServiceTier).toBe('');
    });

    it('BORN claude session: nothing seeds (codex axes stay pinned)', async () => {
      usePreferencesStore.setState({
        preferences: {
          codexDefaultModel: 'gpt-5.6-codex',
          codexDefaultApprovalPolicy: 'never',
        },
        loaded: true,
      });
      mockSessionStoreReturnValue.sessions = [
        { sessionId: '85e1f8bb-d7a3-46dc-8076-a7b5659ed77c', provider: undefined, messageCount: 5 },
      ] as never[];
      renderChatPage('test-project', '85e1f8bb-d7a3-46dc-8076-a7b5659ed77c');
      await new Promise((r) => setTimeout(r, 200));
      expect(chat().selectedCodexModel).toBe('');
      expect(chat().codexApprovalPolicy).toBe('auto');
      expect(chat().codexSandboxPolicy).toBe('workspace-write');
    });

    // RU-03.2.1 v2 #37: one early pick used to skip the WHOLE seed, so the
    // untouched axes stayed on the Codex config default and the first turn ran
    // on those instead of the chain. Per axis now — same rule as the restore.
    it('a user control touch before settle keeps that axis and seeds the untouched ones', async () => {
      usePreferencesStore.setState({
        preferences: {
          codexDefaultSandboxPolicy: 'read-only', codexDefaultModel: 'gpt-5.6-codex',
          codexDefaultEffort: 'high', codexDefaultServiceTier: 'priority',
        },
        loaded: true,
      });
      let resolveSettings!: (v: unknown) => void;
      mockGetSettings.mockReturnValue(new Promise((r) => { resolveSettings = r; }));
      renderChatPage('test-project', 'a7d30548-b26d-4910-8f24-310636d72c6e');

      // User picks an approval policy while the seed inputs are still in flight
      act(() => { useChatStore.getState().setCodexApprovalPolicy('never'); });
      act(() => { resolveSettings({ effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk', effectiveProvider: 'claude', effectiveCodexApprovalPolicy: 'untrusted', effectiveCodexSandboxPolicy: 'workspace-write', _overrides: [] }); });

      await new Promise((r) => setTimeout(r, 200));
      expect(chat().codexApprovalPolicy).toBe('never');      // the touch stands
      expect(chat().codexSandboxPolicy).toBe('read-only');   // untouched axes get the chain
      expect(chat().selectedCodexModel).toBe('gpt-5.6-codex');
      expect(chat().selectedCodexEffort).toBe('high');
      expect(chat().selectedCodexServiceTier).toBe('priority');
    });

    it('seeds ONCE per session — a later preference change never re-seeds', async () => {
      renderChatPage('test-project', '71679e18-849f-44e3-8831-8bba195913a3');
      await new Promise((r) => setTimeout(r, 200));
      expect(chat().codexSandboxPolicy).toBe('workspace-write');

      act(() => {
        usePreferencesStore.setState({ preferences: { codexDefaultSandboxPolicy: 'read-only' }, loaded: true });
      });
      await new Promise((r) => setTimeout(r, 200));
      expect(chat().codexSandboxPolicy).toBe('workspace-write');
    });

    it('out-of-vocabulary stored policy values fall through per link (server-resolver mirror)', async () => {
      usePreferencesStore.setState({
        preferences: {
          codexDefaultApprovalPolicy: 'garbage' as never,
          codexDefaultSandboxPolicy: 'read-only',
        },
        loaded: true,
      });
      renderChatPage('test-project', 'a7fa5745-ccb2-4813-8842-5fc3f1e49cf5');
      await waitFor(() => {
        expect(chat().codexSandboxPolicy).toBe('read-only');   // valid link applies
      });
      expect(chat().codexApprovalPolicy).toBe('auto');           // invalid link → pinned floor (BS-44)
    });
  });

  describe('auto-send settle gate (Story 44.2)', () => {
    const renderChatPage = renderJoinedChatPage;
    beforeEach(() => {
      useProjectStore.setState({
        projects: [{
          projectSlug: 'test-project', originalPath: '/test/path',
          sessionCount: 0, lastModified: '2026-07-21', isBmadProject: false,
          methodology: 'none',
        } as never],
      });
    });

    afterEach(() => {
      useChatStore.getState().resetCodexSessionState();
      window.history.replaceState(null, '', '/');
    });

    it('holds the task auto-send until the seed settles, then fires with the seeded provider', async () => {
      const sendSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendSpy });
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      // Settle blocker: the settings fetch stays pending
      let resolveSettings!: (v: unknown) => void;
      mockGetSettings.mockReturnValue(new Promise((r) => { resolveSettings = r; }));
      window.history.replaceState(null, '', '/project/test-project/session/953898e8-cc40-42eb-82d7-b9441b975a81?task=run%20this');
      renderChatPage('test-project', '953898e8-cc40-42eb-82d7-b9441b975a81');

      // Well past the 100ms auto-send window — the gate must be holding it
      await new Promise((r) => setTimeout(r, 300));
      expect(sendSpy).not.toHaveBeenCalled();
      expect(window.location.search).toBe(''); // params captured + stripped at the timeout

      // Settle → seed lands codex → the stashed dispatch fires
      act(() => { resolveSettings({ effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk', effectiveProvider: 'codex', _overrides: [] }); });
      await waitFor(() => {
        expect(sendSpy).toHaveBeenCalledWith('run this', expect.anything());
      });
      expect(useChatStore.getState().currentSessionProvider).toBe('codex');
    });

    it('?engine=claude is an EXPLICIT value — wins over a codex seed and marks touched', async () => {
      const sendSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendSpy });
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      window.history.replaceState(null, '', '/project/test-project/session/0d0cbb9f-d19b-41a9-8d56-8b619b250e3d?task=run%20this&engine=claude');
      renderChatPage('test-project', '0d0cbb9f-d19b-41a9-8d56-8b619b250e3d');

      await waitFor(() => {
        expect(sendSpy).toHaveBeenCalledWith('run this', expect.anything());
      });
      expect(useChatStore.getState().currentSessionProvider).toBe('claude');
      expect(useChatStore.getState().providerSelectionTouched).toBe(true);
    });

    it('unknown engine values follow the seed result (default=codex)', async () => {
      const sendSpy = vi.fn();
      useChatStore.setState({ sendMessage: sendSpy });
      usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
      window.history.replaceState(null, '', '/project/test-project/session/e3996d3c-f77c-4c50-8f07-331b916f832b?task=run%20this&engine=gemini');
      renderChatPage('test-project', 'e3996d3c-f77c-4c50-8f07-331b916f832b');

      await waitFor(() => {
        expect(sendSpy).toHaveBeenCalled();
      });
      expect(useChatStore.getState().currentSessionProvider).toBe('codex');
    });
  });

  describe('Story 63.3 — Hami news bar placement', () => {
    const project = (isRepresentativeResidence?: true) => ({
      projectSlug: 'test-project',
      originalPath: '/test/path',
      sessionCount: 0,
      lastModified: '2026-01-01T00:00:00Z',
      isBmadProject: false,
      ...(isRepresentativeResidence ? { isRepresentativeResidence } : {}),
    });

    it('mounts on the residence chat screen in place of the retired decisions panel', () => {
      useProjectStore.setState({ projects: [project(true)] });
      renderJoinedChatPage();
      expect(screen.getByTestId('hami-news-bar-mount')).toHaveAttribute('data-slug', 'test-project');
      expect(screen.queryByTestId('decisions-panel')).not.toBeInTheDocument();
    });

    it("is absent from any other project's chat screen", () => {
      useProjectStore.setState({ projects: [project()] });
      renderJoinedChatPage();
      expect(screen.queryByTestId('hami-news-bar-mount')).not.toBeInTheDocument();
    });

    it('Story 63.2 — opening and leaving the residence chat screen reads nothing as read (the "seen" record is retired)', () => {
      mockMarkSeen.mockClear();
      useProjectStore.setState({ projects: [project(true)] });
      const { unmount } = renderJoinedChatPage();
      unmount();
      expect(mockMarkSeen).not.toHaveBeenCalled();
    });

    describe('BS-46 — engine fallback notice', () => {
      const fire = (event: Record<string, unknown>) => {
        const calls = mockSocketOn.mock.calls.filter(([name]) => name === 'session:engine-fallback');
        const handler = calls[calls.length - 1]?.[1] as ((e: unknown) => void) | undefined;
        expect(handler).toBeDefined();
        act(() => { handler!(event); });
      };

      it("follows this conversation's message to the conversation that now answers it", () => {
        useProjectStore.setState({ projects: [project(true)] });
        renderJoinedChatPage();
        mockNavigate.mockClear();
        fire({ sessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', projectSlug: 'test-project', outcome: 'moved', fromProvider: 'claude', toProvider: 'codex', reason: 'limit', toSessionId: '3dbac825-2a86-4b7c-8b47-e21fb3acf008' });
        expect(mockNavigate).toHaveBeenCalledWith('/project/test-project/session/3dbac825-2a86-4b7c-8b47-e21fb3acf008');
      });

      it("ignores another conversation's notice and does not move when nothing went", () => {
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        mockNavigate.mockClear();
        fire({ sessionId: 'other-session', projectSlug: 'test-project', outcome: 'moved', fromProvider: 'claude', toProvider: 'codex', reason: 'limit', toSessionId: '3dbac825-2a86-4b7c-8b47-e21fb3acf008' });
        fire({ sessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac', projectSlug: 'test-project', outcome: 'skipped', fromProvider: 'claude', toProvider: 'codex', reason: 'error', skipReason: 'tools-ran' });
        expect(mockNavigate).not.toHaveBeenCalled();
      });

      // RU-03.2.1 v2 #36: a send that starts a conversation and takes the person
      // there (Hami card / tab) can arrive after the one-shot notice went out to
      // an empty room. The server records the move on the conversation first, so
      // the history the screen loads carries the "moved" line.
      describe('arriving after the notice went out (#36)', () => {
        const failedId = '6a0a3b38-0f2f-4c8d-9a52-0f5e8f6d7c11';
        const toId = '3dbac825-2a86-4b7c-8b47-e21fb3acf008';
        const handoffHistory = [{
          id: `engine-handoff-2026-11-23T00:00:00.000Z-${toId}`,
          type: 'system', subtype: 'engine-notice', content: '', timestamp: '2026-11-23T00:00:00.000Z',
          notice: { kind: 'engine_handoff', fromProvider: 'codex', toProvider: 'claude', toSessionId: toId, reason: 'error' },
        }];

        it('the screen this tab brought here with its send follows the recorded move', () => {
          useProjectStore.setState({ projects: [project(true)] });
          markStartedSend(failedId);
          renderChatPage('test-project', failedId);
          mockNavigate.mockClear();
          act(() => { setStoreWithSession({ messages: handoffHistory }, 'test-project', failedId); });
          expect(mockNavigate).toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
        });

        it('a screen opened without its own send only shows the line (E7)', () => {
          useProjectStore.setState({ projects: [project(true)] });
          renderChatPage('test-project', failedId);
          mockNavigate.mockClear();
          act(() => { setStoreWithSession({ messages: handoffHistory }, 'test-project', failedId); });
          expect(mockNavigate).not.toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
        });

        it('the mark is used up by the first history, so coming back later does not move again', () => {
          useProjectStore.setState({ projects: [project(true)] });
          markStartedSend(failedId);
          const first = renderChatPage('test-project', failedId);
          act(() => { setStoreWithSession({ messages: [] }, 'test-project', failedId); });
          first.unmount();
          mockNavigate.mockClear();
          renderChatPage('test-project', failedId);
          act(() => { setStoreWithSession({ messages: handoffHistory }, 'test-project', failedId); });
          expect(mockNavigate).not.toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
        });

        // RU-03.2.1 v2 verify29 #38: the screen can join while the failed turn is
        // still being settled — the join ends loading with a history (here none)
        // from before the move was recorded and restores the turn as running. The
        // record arrives with the turn end's settled history, which must still be
        // followed.
        const joinTurnStillOpen = () => {
          act(() => {
            setStoreWithSession({ messages: [] }, 'test-project', failedId);
            useChatStore.setState({ isStreaming: true, streamingSessionId: failedId });
          });
        };

        it('joining a turn still being settled waits for the turn end, then follows the recorded move', () => {
          useProjectStore.setState({ projects: [project(true)] });
          markStartedSend(failedId);
          renderChatPage('test-project', failedId);
          mockNavigate.mockClear();
          joinTurnStillOpen();
          expect(mockNavigate).not.toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
          // Turn end: the settled history lands first, then streaming is released.
          act(() => { useMessageStore.setState({ messages: handoffHistory }); });
          expect(mockNavigate).not.toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
          act(() => { useChatStore.setState({ isStreaming: false, streamingSessionId: null }); });
          expect(mockNavigate).toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
        });

        it('followed by the room notice during the turn, coming back does not move again', () => {
          useProjectStore.setState({ projects: [project(true)] });
          markStartedSend(failedId);
          const first = renderChatPage('test-project', failedId);
          mockNavigate.mockClear();
          joinTurnStillOpen();
          const calls = mockSocketOn.mock.calls.filter(([name]) => name === 'session:engine-fallback');
          const handler = calls[calls.length - 1]?.[1] as (e: unknown) => void;
          act(() => { handler({ sessionId: failedId, projectSlug: 'test-project', outcome: 'moved', fromProvider: 'codex', toProvider: 'claude', reason: 'error', toSessionId: toId }); });
          expect(mockNavigate).toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
          first.unmount();
          act(() => { useChatStore.setState({ isStreaming: false, streamingSessionId: null }); });
          mockNavigate.mockClear();
          renderChatPage('test-project', failedId);
          act(() => { setStoreWithSession({ messages: handoffHistory }, 'test-project', failedId); });
          expect(mockNavigate).not.toHaveBeenCalledWith(`/project/test-project/session/${toId}`);
        });
      });
    });

    // SR-D v2 #10: a Claude send without a pick carries the project's model / effort
    // override — another device's or an AI's change must reach every conversation
    // screen of that project, not only the residence's.
    it("any conversation screen applies another device's project-settings change", () => {
      useProjectStore.setState({ projects: [project()] });
      renderJoinedChatPage();
      const calls = mockSocketOn.mock.calls.filter(([name]) => name === 'project:settings-changed');
      const handler = calls[calls.length - 1]?.[1] as ((e: unknown) => void) | undefined;
      expect(handler).toBeDefined();
      act(() => { handler!({ projectSlug: 'other-project', settings: { modelOverride: 'opus' } }); });
      act(() => { handler!({ projectSlug: 'test-project', settings: { modelOverride: 'sonnet' } }); });
      expect(useChatStore.getState().projectSettings).toMatchObject({ modelOverride: 'sonnet' });
    });

    describe('BS-45 — the Hami screen', () => {
      afterEach(() => {
        usePanelStore.setState({ activePanel: null, lastActivePanel: 'sessions' });
      });

      it('shows the conversation as the assistant, under its name', () => {
        usePreferencesStore.setState({ preferences: { assistantName: 'Momo' } });
        useProjectStore.setState({ projects: [project(true)] });
        renderJoinedChatPage();
        expect(screen.getByTestId('chat-header')).toHaveTextContent('Momo');
        expect(screen.getByTestId('header-assistant-tagline')).toHaveTextContent('Hammoc 비서');
        usePreferencesStore.setState({ preferences: {} });
      });

      it('BS-47: a panel asked for elsewhere opens as the Hami panel (Story 63.3: past conversations only, no tabs), without the quick-panel tabs', async () => {
        usePanelStore.setState({ activePanel: 'files', lastActivePanel: 'files' });
        useProjectStore.setState({ projects: [project(true)] });
        renderJoinedChatPage();
        expect(screen.getByTestId('hami-panel-title')).toHaveTextContent('지난 대화');
        expect(screen.getByTestId('hami-panel-past')).toBeInTheDocument();
        expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
        expect(screen.queryByTestId('panel-tab-files')).not.toBeInTheDocument();
        expect(screen.queryByTestId('panel-open-in-tab')).not.toBeInTheDocument();
        await waitFor(() => expect(usePanelStore.getState().activePanel).toBe('sessions'));
      });

      it("leaves another project's panel alone", () => {
        usePanelStore.setState({ activePanel: 'files', lastActivePanel: 'files' });
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        expect(screen.queryByTestId('hami-panel-title')).not.toBeInTheDocument();
        expect(screen.queryByTestId('header-assistant-tagline')).not.toBeInTheDocument();
        expect(usePanelStore.getState().activePanel).toBe('files');
      });
    });

    describe('BS-47 — the Hami screen surface and Hami from anywhere', () => {
      afterEach(() => {
        usePreferencesStore.setState({ preferences: {}, loaded: false });
        useChatStore.setState({ runSettingsPinned: false });
      });

      it('a new Hami conversation greets with examples instead of the engine cards; an example only fills the input', async () => {
        useProjectStore.setState({ projects: [project(true)] });
        renderJoinedChatPage();
        expect(screen.getByTestId('hami-welcome')).toHaveTextContent('무엇을 맡길까요?');
        expect(screen.queryByTestId('new-session-welcome')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('hami-example-overview'));
        await waitFor(() => expect((screen.getByRole('textbox', { name: /메시지/ }) as HTMLTextAreaElement).value).toBe('모든 프로젝트 지금 어디까지 왔는지 알려줘'));
        expect(mockSocketEmit).not.toHaveBeenCalledWith('chat:send', expect.anything());
      });

      it('the Hami input bar has no pickers — a read-only line opens the Hami settings — and the screen pins its sends', async () => {
        useProjectStore.setState({ projects: [project(true)] });
        renderJoinedChatPage();
        expect(screen.queryByRole('button', { name: /권한 모드/i })).not.toBeInTheDocument();
        const line = screen.getByTestId('run-settings-line');
        // The settings read settles (here: fails — the default chain) before the line names a permission (#44).
        await waitFor(() => expect(line).toHaveTextContent('권한 Auto'));
        expect(useChatStore.getState().runSettingsPinned).toBe(true);
        fireEvent.click(line);
        expect(await screen.findByTestId('hami-settings-dialog')).toBeInTheDocument();
      });

      it('Story 63.4 — only the Hami input opens the @ project list', () => {
        const other = { ...project(), projectSlug: 'other', originalPath: '/work/other-app' };
        const typeAt = () => {
          const textarea = screen.getByRole('textbox', { name: /메시지/ }) as HTMLTextAreaElement;
          fireEvent.change(textarea, { target: { value: 'look at @oth' } });
          textarea.setSelectionRange(12, 12);
          fireEvent.select(textarea);
        };
        useProjectStore.setState({ projects: [project(true), other] });
        const { unmount } = renderJoinedChatPage();
        typeAt();
        expect(screen.getByTestId('project-mention-palette')).toHaveTextContent('other-app');
        unmount();

        useProjectStore.setState({ projects: [project(), other] });
        renderJoinedChatPage();
        typeAt();
        expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
      });

      it("an ordinary project's conversation keeps its controls and shows the floating Hami button", () => {
        usePreferencesStore.setState({ preferences: {}, loaded: true });
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        expect(screen.queryByTestId('run-settings-line')).not.toBeInTheDocument();
        expect(useChatStore.getState().runSettingsPinned).toBe(false);
        expect(screen.getByTestId('hami-fab')).toBeInTheDocument();
      });

      it('the Hami screen has no floating Hami button; with the assistant off neither does any other', () => {
        usePreferencesStore.setState({ preferences: {}, loaded: true });
        useProjectStore.setState({ projects: [project(true)] });
        const { unmount } = renderJoinedChatPage();
        expect(screen.queryByTestId('hami-fab')).not.toBeInTheDocument();
        unmount();
        usePreferencesStore.setState({ preferences: { assistantEnabled: false }, loaded: true });
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        expect(screen.queryByTestId('hami-fab')).not.toBeInTheDocument();
      });

      it('with the assistant off, the Hami screen goes back to the project list', () => {
        usePreferencesStore.setState({ preferences: { assistantEnabled: false }, loaded: true });
        useProjectStore.setState({ projects: [project(true)] });
        mockNavigate.mockClear();
        renderJoinedChatPage();
        expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true });
      });
    });

    describe("Story 63.5 — the quick panel's Hami tab", () => {
      afterEach(() => {
        usePanelStore.setState({ activePanel: null, lastActivePanel: 'sessions', hamiWindowOpen: false });
        usePreferencesStore.setState({ preferences: {}, loaded: false });
      });

      it("the button's menu (and Alt+H) opens and closes the panel's Hami tab — no new conversation", () => {
        usePreferencesStore.setState({ preferences: {}, loaded: true });
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        mockNavigate.mockClear();
        fireEvent.click(screen.getByTestId('hami-fab'));
        fireEvent.click(screen.getByTestId('hami-fab-menu-notifications'));
        expect(usePanelStore.getState().activePanel).toBe('hami');
        expect(screen.getByTestId('quick-panel-content-hami')).toBeInTheDocument();
        expect(usePanelStore.getState().hamiWindowOpen).toBe(false);
        fireEvent.keyDown(document.body, { key: 'h', code: 'KeyH', altKey: true });
        expect(usePanelStore.getState().activePanel).toBeNull();
        expect(mockNavigate).not.toHaveBeenCalled();
      });

      it('with the assistant on, a remembered Hami tab is the last tab', () => {
        usePreferencesStore.setState({ preferences: {}, loaded: true });
        usePanelStore.setState({ activePanel: 'hami', lastActivePanel: 'hami' });
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        expect(usePanelStore.getState().activePanel).toBe('hami');
        expect(screen.getByTestId('panel-tab-hami')).toHaveAttribute('aria-selected', 'true');
      });

      it('with the assistant off, an open or remembered Hami tab reads (and becomes) sessions — a switch from elsewhere too', async () => {
        usePreferencesStore.setState({ preferences: {}, loaded: true });
        usePanelStore.setState({ activePanel: 'hami', lastActivePanel: 'hami' });
        useProjectStore.setState({ projects: [project()] });
        renderJoinedChatPage();
        act(() => usePreferencesStore.setState({ preferences: { assistantEnabled: false }, loaded: true }));
        await waitFor(() => expect(usePanelStore.getState().activePanel).toBe('sessions'));
        expect(usePanelStore.getState().lastActivePanel).toBe('sessions');
        expect(screen.queryByTestId('panel-tab-hami')).not.toBeInTheDocument();
      });

      it("the Hami screen still reads every tab as its past conversations", async () => {
        usePreferencesStore.setState({ preferences: {}, loaded: true });
        usePanelStore.setState({ activePanel: 'hami', lastActivePanel: 'hami' });
        useProjectStore.setState({ projects: [project(true)] });
        renderJoinedChatPage();
        expect(screen.getByTestId('hami-panel-title')).toBeInTheDocument();
        await waitFor(() => expect(usePanelStore.getState().activePanel).toBe('sessions'));
      });
    });
  });

  // RU-03.2.1 v2 verify25 #30: a desktop width where an open panel would leave the chat
  // under 480px (790 - 320) draws the panel as an overlay. That is a property of the
  // width, not of the panel being open — read "only while open", closing it flipped the
  // panel to sidebar mode in the same render, so its back handler ran the mode-switch
  // cleanup (an unchecked history.back()) instead of the normal close.
  describe('RU-03.2.1 v2 verify25 #30 — the quick panel as an overlay on a mid desktop width', () => {
    const realWidth = window.innerWidth;
    const setWidth = (value: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value });

    beforeEach(() => {
      setWidth(790);
      usePanelStore.setState({ activePanel: null, lastActivePanel: 'sessions', panelWidth: 320 });
      window.history.replaceState(null, '');
    });
    afterEach(() => {
      setWidth(realWidth);
      usePanelStore.setState({ activePanel: null, lastActivePanel: 'sessions' });
    });

    it.each([
      ['pushed past its entry (a Hami-tab runner row)', () => window.history.pushState({ idx: 9 }, '')],
      ['replaced its entry (a session-list switch)', () => window.history.replaceState({ idx: 9 }, '')],
    ])('a move from inside the panel that %s is not undone when the panel closes', (_label, move) => {
      renderJoinedChatPage();
      act(() => { usePanelStore.getState().openPanel('sessions'); });
      expect(screen.getByTestId('quick-panel')).toHaveAttribute('role', 'dialog');
      expect(window.history.state?.__overlayId).toEqual(expect.any(Number));
      move();
      const back = vi.spyOn(window.history, 'back');
      act(() => { usePanelStore.getState().closePanel(); });
      expect(back).not.toHaveBeenCalled();
      back.mockRestore();
    });

    it('closed by Back, Forward opens it again', () => {
      renderJoinedChatPage();
      act(() => { usePanelStore.getState().openPanel('sessions'); });
      const entry = window.history.state;
      act(() => { window.dispatchEvent(new PopStateEvent('popstate', { state: null })); });
      expect(usePanelStore.getState().activePanel).toBeNull();
      act(() => { window.dispatchEvent(new PopStateEvent('popstate', { state: entry })); });
      expect(usePanelStore.getState().activePanel).toBe('sessions');
    });
  });
});
