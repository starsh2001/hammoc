/**
 * Story 66.4 — the chat screen's five history states (AC 6 · 7 · 10 · 11), driven through the
 * real streaming hook by the join answers the server sends, in the order it sends them:
 *  · a status alone never ends loading; an empty history is the new-session view
 *  · an id this tab made opens empty at once — once; opened again it waits for the server
 *  · ④ ⑤ a new conversation whose first turn runs (status with historyPending → replay → empty
 *    history): the running turn, never the new-session view, no error after 10s
 *  · ① ② ③ a running turn's join before its history: the turn under the skeleton, the history
 *    in front of it when it lands
 *  · a shown conversation's re-join (historyPending) does not go back to the skeleton
 *  · QA REL-001: on a shown conversation, the history that follows a running turn's replay keeps
 *    that turn's prompt bubble after it; a turn that ended meanwhile shows once; an idle re-join
 *    still replaces the list
 *  · QA REL-003: that mark lasts as long as the replayed turn — a just-ended turn's join gets its
 *    history as the turn end, after which a branch switch reply replaces the list again; a re-join
 *    while the read is in flight gets the same cut history twice, and the bubble stays
 *  · read progress every 2s keeps the watchdog quiet; once it stops: 5s re-join, 10s error
 *  · after a timeout, the conversation's history recovers the view
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ChatPage } from '../ChatPage';
import { useMessageStore } from '../../stores/messageStore';
import { useChatStore } from '../../stores/chatStore';
import { useChainStore } from '../../stores/chainStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { createNewSessionId } from '../../utils/createdSessions';
import type { HistoryMessage } from '@hammoc/shared';

vi.stubGlobal('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});
Element.prototype.scrollTo = vi.fn();

vi.mock('../../utils/formatters', () => ({
  formatRelativeTime: vi.fn(() => '5분 전'),
}));
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connectionStatus: 'connected', isConnected: true, isReconnecting: false,
    reconnectAttempt: 0, lastError: null, connect: () => {}, disconnect: () => {},
  }),
}));
vi.mock('../../hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({ commands: [], starCommands: {}, isLoading: false }),
}));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
// The input box is not under test here.
vi.mock('../../components/ChatInput', () => ({
  ChatInput: () => <div data-testid="chat-input-stub" />,
}));

const { mockSessionStoreReturnValue, mockUseSessionStoreHook } = vi.hoisted(() => {
  const state = {
    sessions: [] as unknown[],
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.fn((selector?: (s: any) => unknown) => (selector ? selector(state) : state)),
    { getState: () => state },
  );
  return { mockSessionStoreReturnValue: state, mockUseSessionStoreHook: hook };
});
vi.mock('../../stores/sessionStore', () => ({ useSessionStore: mockUseSessionStoreHook }));

// One socket for the page AND the real streaming hook, so a case plays the server's answers to both.
const { fakeSocket, socketHandlers } = vi.hoisted(() => {
  const socketHandlers = new Map<string, Set<(data: unknown) => void>>();
  const on = (event: string, fn: (data: unknown) => void) => {
    if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
    socketHandlers.get(event)!.add(fn);
  };
  const off = (event: string, fn: (data: unknown) => void) => { socketHandlers.get(event)?.delete(fn); };
  const fakeSocket = {
    emit: vi.fn(),
    emitWithAck: vi.fn(() => new Promise(() => {})),
    on,
    off,
    once: (event: string, fn: (data: unknown) => void) => {
      const wrapped = (data: unknown) => { off(event, wrapped); fn(data); };
      on(event, wrapped);
    },
    io: { on: vi.fn(), off: vi.fn() },
    connected: true,
  };
  return { fakeSocket, socketHandlers };
});
vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: () => fakeSocket,
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({
    cliStatus: { cliInstalled: true, authenticated: true, apiKeySet: false },
    isLoading: false, error: null, refetch: vi.fn(), isReady: true,
  }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: { cliInstalled: true, authenticated: true },
    isLoading: false, error: null, refetch: vi.fn(), isReady: true,
  }),
}));
const { mockGetSettings } = vi.hoisted(() => ({ mockGetSettings: vi.fn() }));
vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    getSettings: (...args: unknown[]) => mockGetSettings(...args),
    updateSettings: vi.fn(),
    getSessionPermissionExternalChange: vi.fn().mockResolvedValue({ pending: null }),
  },
}));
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

const SID = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac';
const PROJECT = {
  projectSlug: 'test-project', originalPath: '/test/path', sessionCount: 1,
  lastModified: '2026-01-01T00:00:00Z', isBmadProject: false,
};
const history: HistoryMessage[] = [
  { id: 'h1', type: 'user', content: 'Hello earlier', timestamp: '2026-12-31T00:00:00Z' },
  { id: 'h2', type: 'assistant', content: 'Earlier answer', timestamp: '2026-12-31T00:00:05Z' },
];

/** A server event, as the socket delivers it to every subscriber. */
function serverSends(event: string, data: unknown) {
  act(() => {
    for (const fn of [...(socketHandlers.get(event) ?? [])]) fn(data);
  });
}

/** The join answers of a running turn, in the server's order (SM decision 7 ⓑ ⓒ ⓓ). */
function runningTurnJoin(sessionId: string, text: string) {
  serverSends('stream:status', { active: true, sessionId, historyPending: true });
  serverSends('stream:buffer-replay', {
    sessionId,
    events: [{ event: 'message:chunk', data: { sessionId, messageId: 'm-live', content: text } }],
  });
}

function openPage(sessionId = SID) {
  return render(
    <MemoryRouter initialEntries={[`/project/test-project/session/${sessionId}`]}>
      <Routes>
        <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const welcomeShown = () => screen.queryByTestId('new-session-welcome') !== null;
const skeletonShown = () => screen.queryAllByRole('status', { name: '메시지 로딩 중' }).length > 0;
const forcedJoins = () => fakeSocket.emit.mock.calls.filter((c) => c[0] === 'session:join' && c[3]?.forceReplay === true).length;

// Replayed turns and what the list holds (QA REL-001 · REL-003).
const at = (second: number) => new Date(Date.UTC(2026, 11, 31, 1, 0, second)).toISOString();
const echo = (sessionId: string, content: string, timestamp: string) =>
  ({ event: 'user:message', data: { content, sessionId, timestamp } });
const chunk = (sessionId: string, content: string) =>
  ({ event: 'message:chunk', data: { sessionId, messageId: 'm-live', content } });
const listed = () => useMessageStore.getState().messages.map((m) => m.content);

describe('ChatPage — the five history states (Story 66.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, permissionMode: 'default',
      isSessionLocked: false, isSummarizing: false, summarizingMessageUuid: null, rekeyedSessionId: null,
    });
    useChainStore.setState({ chainItems: [] });
    // The project list is read, so the page decides what the conversation is (verify51 #49).
    useProjectStore.setState({ projects: [PROJECT], hasListed: true, error: null, fetchProjects: vi.fn() } as never);
    useMessageStore.getState().clearMessages();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  it('a status alone does not end loading; an empty history is the new-session view', () => {
    openPage();
    expect(fakeSocket.emit).toHaveBeenCalledWith('session:join', SID, 'test-project');
    expect(useMessageStore.getState().loadState).toBe('loading');

    serverSends('stream:status', { active: false, sessionId: SID });
    expect(skeletonShown()).toBe(true);
    expect(welcomeShown()).toBe(false);

    serverSends('stream:history', { sessionId: SID, messages: [], edition: 1 });
    expect(useMessageStore.getState().loadState).toBe('empty');
    expect(welcomeShown()).toBe(true);
  });

  it('an id this tab just made opens on the new-session view at once — once; opened again it waits', () => {
    const id = createNewSessionId();
    const first = openPage(id);
    expect(useMessageStore.getState().loadState).toBe('empty');
    expect(welcomeShown()).toBe(true);
    first.unmount();

    openPage(id);
    expect(welcomeShown()).toBe(false);
    expect(skeletonShown()).toBe(true);
    serverSends('stream:history', { sessionId: id, messages: history, edition: 2 });
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();
  });

  it('④ ⑤ a new conversation whose first turn runs: the running turn under loading, then without the new-session view — no error after 10s', () => {
    vi.useFakeTimers();
    // A prompt-first start (startSessionWithPrompt) or a server-started conversation: not this tab's empty id.
    const id = '6a6b6c6d-0000-4000-8000-000000000004';
    openPage(id);

    runningTurnJoin(id, 'first turn output');
    expect(screen.getByText('first turn output')).toBeInTheDocument();
    expect(screen.getByTestId('history-loading-skeleton')).toBeInTheDocument();
    expect(welcomeShown()).toBe(false);

    serverSends('stream:history', { sessionId: id, messages: [], edition: 1 });
    expect(useMessageStore.getState().loadState).toBe('empty');
    expect(screen.getByText('first turn output')).toBeInTheDocument();
    expect(welcomeShown()).toBe(false);
    expect(skeletonShown()).toBe(false);

    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(welcomeShown()).toBe(false);
  });

  it('① ② ③ a running turn\'s join before its history: the turn under the skeleton, the history in front of it', () => {
    openPage();

    runningTurnJoin(SID, 'still running');
    expect(useMessageStore.getState().isLoading).toBe(true);
    expect(screen.getByTestId('history-loading-skeleton')).toBeInTheDocument();
    expect(screen.getByText('still running')).toBeInTheDocument();
    expect(welcomeShown()).toBe(false);

    serverSends('stream:history', { sessionId: SID, messages: history, edition: 3 });
    expect(useMessageStore.getState().loadState).toBe('loaded');
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();
    expect(screen.getByText('still running')).toBeInTheDocument();
    expect(screen.queryByTestId('history-loading-skeleton')).not.toBeInTheDocument();
  });

  it('a shown conversation\'s re-join that says the history follows does not go back to the skeleton', () => {
    openPage();
    serverSends('stream:history', { sessionId: SID, messages: history, edition: 1 });
    serverSends('stream:status', { active: false, sessionId: SID });
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();

    runningTurnJoin(SID, 'a new turn');
    expect(useMessageStore.getState().loadState).toBe('loaded');
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();
    expect(screen.queryByTestId('history-loading-skeleton')).not.toBeInTheDocument();
  });

  // QA REL-001: a screen that already shows the conversation re-joins it while a turn runs (66.1's
  // reconnect re-join). The answer is status (history pending) → replay → the history, cut at the
  // turn's start. The replay finds the turn's prompt bubble on screen and does not add it again,
  // so the history replaces the earlier entries only — the bubble stays after it.
  describe('a re-join while a turn runs, on a screen that already shows the conversation (QA REL-001)', () => {
    function showConversation() {
      openPage();
      serverSends('stream:history', { sessionId: SID, messages: history, edition: 1 });
      serverSends('stream:status', { active: false, sessionId: SID });
    }

    function rejoinWhileRunning(sessionId: string, replay: Array<{ event: string; data: unknown }>, historyNow: HistoryMessage[]) {
      serverSends('stream:status', { active: true, sessionId, historyPending: true });
      serverSends('stream:buffer-replay', { sessionId, events: replay });
      serverSends('stream:history', { sessionId, messages: historyNow, edition: 7 });
    }

    beforeEach(() => { vi.useFakeTimers(); });

    it("a new conversation's first turn: its empty history keeps the prompt bubble", () => {
      const id = createNewSessionId();
      openPage(id);
      serverSends('user:message', { content: 'first prompt', sessionId: id, timestamp: at(10) });

      rejoinWhileRunning(id, [echo(id, 'first prompt', at(10)), chunk(id, 'first answer so far')], []);

      expect(listed()).toEqual(['first prompt']);
      expect(screen.getByText('first prompt')).toBeInTheDocument();
      expect(screen.getByText('first answer so far')).toBeInTheDocument();
      expect(welcomeShown()).toBe(false);
    });

    it('a shown conversation: the history cut at the turn\'s start goes in front of the running prompt', () => {
      showConversation();
      serverSends('user:message', { content: 'next question', sessionId: SID, timestamp: at(10) });

      rejoinWhileRunning(SID, [echo(SID, 'next question', at(10)), chunk(SID, 'still answering')], history);

      expect(listed()).toEqual(['Hello earlier', 'Earlier answer', 'next question']);
      expect(screen.getByText('next question')).toBeInTheDocument();
      expect(screen.getByText('still answering')).toBeInTheDocument();
    });

    it('a turn that ended while the screen was away shows once — from the history', () => {
      showConversation();
      serverSends('user:message', { content: 'question A', sessionId: SID, timestamp: at(10) });
      // Away: A ends on the server and B starts. The re-join replays B; the history now holds A.
      const historyWithA: HistoryMessage[] = [
        ...history,
        { id: 'a1', type: 'user', content: 'question A', timestamp: at(10) },
        { id: 'a2', type: 'assistant', content: 'answer A', timestamp: at(20) },
      ];

      rejoinWhileRunning(SID, [echo(SID, 'question B', at(30)), chunk(SID, 'answering B')], historyWithA);

      expect(listed()).toEqual(['Hello earlier', 'Earlier answer', 'question A', 'answer A', 'question B']);
      expect(screen.getAllByText('question A')).toHaveLength(1);
      expect(screen.getByText('question B')).toBeInTheDocument();
    });

    it('an idle re-join (the history first, nothing pending) still replaces the list', () => {
      showConversation();
      serverSends('user:message', { content: 'not in the record', sessionId: SID, timestamp: at(10) });

      serverSends('stream:history', { sessionId: SID, messages: history, edition: 2 });
      serverSends('stream:status', { active: false, sessionId: SID });

      expect(listed()).toEqual(['Hello earlier', 'Earlier answer']);
      expect(screen.queryByText('not in the record')).not.toBeInTheDocument();
    });

    it("a dropped socket's pending history is not waited for: the next connection's history replaces", () => {
      showConversation();
      serverSends('user:message', { content: 'not in the record', sessionId: SID, timestamp: at(10) });
      serverSends('stream:status', { active: true, sessionId: SID, historyPending: true });
      serverSends('disconnect', 'transport close');

      // The new connection's join finds the turn over: the history first.
      serverSends('stream:history', { sessionId: SID, messages: history, edition: 2 });

      expect(listed()).toEqual(['Hello earlier', 'Earlier answer']);
    });
  });

  // QA REL-003: the "history follows the replay" mark belongs to the replayed turn, not to the
  // next history. A just-ended turn's join gets its history as the turn end — the mark has to end
  // there, or a later branch switch reply is merged instead of replacing the list. A re-join while
  // the read is in flight (the watchdog's, or leaving and coming back) gets the same cut history
  // twice — the mark has to outlast the first, or the second drops the running turn's bubble.
  describe('the mark lasts as long as the replayed turn (QA REL-003)', () => {
    const turnEnd: HistoryMessage[] = [
      ...history,
      { id: 'c1', type: 'user', content: 'question C', timestamp: at(10) },
      { id: 'c2', type: 'assistant', content: 'answer C', timestamp: at(20) },
    ];
    // The branch viewer's reply: another branch from the first prompt.
    const otherBranch: HistoryMessage[] = [
      history[0],
      { id: 'b2', type: 'assistant', content: 'Other branch answer', timestamp: '2026-12-31T00:00:06Z' },
    ];

    beforeEach(() => { vi.useFakeTimers(); });

    it("a just-ended turn's join: the turn end is its history — a branch switch reply after it replaces the list", () => {
      openPage();
      // The turn is over, its turn-end messages are not out yet, and the buffer holds no history.
      serverSends('stream:status', { active: true, sessionId: SID, historyPending: true });
      serverSends('stream:buffer-replay', { sessionId: SID, events: [echo(SID, 'question C', at(10)), chunk(SID, 'answer C')] });
      serverSends('stream:complete-messages', { sessionId: SID, messages: turnEnd, edition: 8 });
      expect(listed()).toEqual(['Hello earlier', 'Earlier answer', 'question C', 'answer C']);

      serverSends('stream:history', { sessionId: SID, messages: otherBranch, edition: 9 });

      expect(listed()).toEqual(['Hello earlier', 'Other branch answer']);
      expect(screen.queryByText('question C')).not.toBeInTheDocument();
    });

    it("a running turn's join: once that turn ends, a branch switch reply replaces the list", () => {
      openPage();
      serverSends('stream:status', { active: true, sessionId: SID, historyPending: true });
      serverSends('stream:buffer-replay', { sessionId: SID, events: [echo(SID, 'question C', at(10)), chunk(SID, 'answering C')] });
      serverSends('stream:history', { sessionId: SID, messages: history, edition: 7 });
      expect(listed()).toEqual(['Hello earlier', 'Earlier answer', 'question C']);
      serverSends('stream:complete-messages', { sessionId: SID, messages: turnEnd, edition: 8 });

      serverSends('stream:history', { sessionId: SID, messages: otherBranch, edition: 9 });

      expect(listed()).toEqual(['Hello earlier', 'Other branch answer']);
    });

    it('a re-join while the read is in flight gets the same cut history twice — the prompt bubble stays', () => {
      openPage();
      const replay = [echo(SID, 'question C', at(10)), chunk(SID, 'answering C')];
      serverSends('stream:status', { active: true, sessionId: SID, historyPending: true });
      serverSends('stream:buffer-replay', { sessionId: SID, events: replay });
      // No progress for 5s: the watchdog re-joins, and the server answers that join too.
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(forcedJoins()).toBe(1);
      serverSends('stream:status', { active: true, sessionId: SID, historyPending: true });
      serverSends('stream:buffer-replay', { sessionId: SID, events: replay });

      // The one read lands: each join gets its history.
      serverSends('stream:history', { sessionId: SID, messages: history, edition: 7 });
      serverSends('stream:history', { sessionId: SID, messages: history, edition: 7 });

      expect(listed()).toEqual(['Hello earlier', 'Earlier answer', 'question C']);
      expect(screen.getAllByText('question C')).toHaveLength(1);
      expect(screen.getByText('answering C')).toBeInTheDocument();
    });
  });

  it('read progress every 2s keeps the watchdog quiet; once it stops — a re-join at 5s, the error at 10s', () => {
    vi.useFakeTimers();
    openPage();

    for (let i = 0; i < 10; i++) {
      act(() => { vi.advanceTimersByTime(2_000); });
      serverSends('session:history-progress', { sessionId: SID, bytesRead: (i + 1) * 8_388_608 });
    }
    expect(forcedJoins()).toBe(0);
    expect(useMessageStore.getState().error).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(5_000); });
    expect(forcedJoins()).toBe(1);
    expect(useMessageStore.getState().isLoading).toBe(true);

    act(() => { vi.advanceTimersByTime(5_000); });
    expect(useMessageStore.getState().error).toBe('timeout');
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('another conversation\'s progress does not hold this one\'s watchdog', () => {
    vi.useFakeTimers();
    openPage();

    for (let i = 0; i < 5; i++) {
      act(() => { vi.advanceTimersByTime(2_000); });
      serverSends('session:history-progress', { sessionId: 'another-conversation', bytesRead: (i + 1) * 1024 });
    }
    expect(useMessageStore.getState().error).toBe('timeout');
  });

  it('after a timeout, the conversation\'s history recovers the view', () => {
    vi.useFakeTimers();
    openPage();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByRole('alert')).toBeInTheDocument();

    serverSends('stream:history', { sessionId: SID, messages: history, edition: 4 });
    expect(useMessageStore.getState().loadState).toBe('loaded');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();
  });

  it('a failed read the join waited for is the error state; a late failure leaves a shown conversation alone', () => {
    openPage();
    serverSends('stream:history', { sessionId: SID, messages: [], historyLoadFailed: true });
    expect(screen.getByRole('alert')).toBeInTheDocument();

    serverSends('stream:history', { sessionId: SID, messages: history, edition: 5 });
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();
    serverSends('stream:status', { active: false, sessionId: SID, historyLoadFailed: true });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Hello earlier')).toBeInTheDocument();
  });
});
