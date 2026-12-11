/**
 * Story 53.3, Task 7.2-⑷ — ChatPage runner-ownership composition (real page
 * render, ChatPage.test.tsx harness):
 *  · runner ownership and the current conversation's turn stay distinct
 *  · runnerOwner absent → no surface (hard constraint 2)
 *  · ISSUE-161: ownership locks nothing a person types — the input stays
 *    free; a steer the runner's turn refuses is queued behind it
 *  · approval/question responses emit permission:respond through the store
 *    cards path
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ChatPage } from '../ChatPage';
import { useMessageStore } from '../../stores/messageStore';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import type { HistoryMessage, PaginationInfo } from '@hammoc/shared';
import { toast } from 'sonner';

// jsdom shims (ChatPage.test.tsx idiom)
vi.stubGlobal('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});
Element.prototype.scrollTo = vi.fn();

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../utils/formatters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/formatters')>()),
  formatRelativeTime: vi.fn(() => '5분 전'),
}));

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

vi.mock('../../hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({ commands: [], starCommands: {}, isLoading: false }),
}));

vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

vi.mock('../../hooks/useStreaming', () => ({
  useStreaming: vi.fn(),
}));

// sessionStore mock — the page reads this session's runnerOwner off the list
// (SM Decision 2). Tests mutate `sessions` per case.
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
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: mockUseSessionStoreHook,
}));

// Socket mock — emit is a shared spy; `on` handlers are captured so the
// steer:unavailable server answer can be driven directly.
const { mockSocketEmit, socketHandlers } = vi.hoisted(() => ({
  mockSocketEmit: vi.fn(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  socketHandlers: new Map<string, (data: any) => void>(),
}));
vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: () => ({
    emit: mockSocketEmit,
    // A chain add awaits its answer (RU-03.2.1 v2 verify48 #47) — recorded like an emit.
    emitWithAck: (...args: unknown[]) => { mockSocketEmit(...args); return new Promise(() => {}); },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on: (event: string, cb: (data: any) => void) => { socketHandlers.set(event, cb); },
    off: vi.fn(),
    connected: true,
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));


vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({
    cliStatus: { cliInstalled: true, authenticated: true, apiKeySet: false },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
    isReady: true,
  }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: { cliInstalled: true, authenticated: true },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
    isReady: true,
  }),
}));
vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    getSettings: vi.fn().mockRejectedValue(new Error('no settings')),
    updateSettings: vi.fn(),
    // Story 62.2: the remembered-permission notice above the input asks on open.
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

const runnerApi = vi.hoisted(() => ({ getInstance: vi.fn(), listInstances: vi.fn(), pause: vi.fn(), resume: vi.fn() }));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: runnerApi }));

const SESSION_ID = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac';
const OWNER = { instanceId: 'inst-1', displayName: 'my-script #3' };

const mockMessages: HistoryMessage[] = [
  { id: 'msg-1', type: 'user', content: 'Hello', timestamp: '2026-01-15T10:00:00Z' },
  { id: 'msg-2', type: 'assistant', content: 'Hi!', timestamp: '2026-01-15T10:00:05Z' },
];
const mockPagination: PaginationInfo = { total: 2, limit: 50, offset: 0, hasMore: false };
const mockClearMessages = vi.fn();

function settleStore() {
  useMessageStore.setState({
    messages: mockMessages,
    currentProjectSlug: 'test-project',
    currentSessionId: SESSION_ID,
    isLoading: false,
    isLoadingMore: false,
    error: null,
    pagination: mockPagination,
    clearMessages: mockClearMessages,
  });
}

function renderChatPage() {
  return render(
    <MemoryRouter initialEntries={[`/project/test-project/session/${SESSION_ID}`]}>
      <Routes>
        <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>
  );
}

function ownSessionRow(extra: Record<string, unknown> = {}) {
  mockSessionStoreReturnValue.sessions = [
    { sessionId: SESSION_ID, firstPrompt: 'p', messageCount: 2, created: '', modified: '', ...extra },
  ];
}

describe('ChatPage runner lock (Story 53.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runnerApi.getInstance.mockRejectedValue(new Error('task detail unavailable'));
    runnerApi.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
    socketHandlers.clear();
    mockSessionStoreReturnValue.sessions = [];
    mockSessionStoreReturnValue.viewedRunnerOwner = null;
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      isStreaming: false,
      streamingSessionId: null,
      streamingMessageId: null,
      streamingSegments: [],
      streamingStartedAt: null,
      permissionMode: 'default',
      isSessionLocked: false,
    });
    useProjectStore.setState({
      projects: [{
        projectSlug: 'test-project',
        originalPath: '/test/path',
        sessionCount: 1,
        lastModified: '2026-01-01T00:00:00Z',
        isBmadProject: false,
      }],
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

  // RU-09.1.2 v2 verify21 신규-A (#47): the conversation on screen was deleted elsewhere — the
  // server put this socket out of its room; the screen leaves for the list with a notice.
  it("a delete of this conversation: notice and back to the session list; another conversation's is ignored", () => {
    const info = vi.spyOn(toast, "info");
    renderChatPage();
    act(() => { settleStore(); });
    const handler = socketHandlers.get("session:deleted");
    expect(handler).toBeDefined();

    act(() => { handler!({ sessionId: "another-session" }); });
    expect(mockNavigate).not.toHaveBeenCalledWith("/project/test-project/sessions");

    act(() => { handler!({ sessionId: SESSION_ID }); });
    expect(info).toHaveBeenCalledWith("이 대화는 삭제되었습니다.");
    expect(mockNavigate).toHaveBeenCalledWith("/project/test-project/sessions");
    info.mockRestore();
  });

  it("disconnect other devices keeps its own notice", () => {
    const info = vi.spyOn(toast, "info");
    renderChatPage();
    act(() => { settleStore(); });
    act(() => { socketHandlers.get("session:kicked")!({ sessionId: SESSION_ID }); });
    expect(info).toHaveBeenCalledWith("다른 기기에서 이 세션의 연결을 해제했습니다.");
    expect(mockNavigate).toHaveBeenCalledWith("/project/test-project/sessions");
    info.mockRestore();
  });

  it('holding (not streaming) shows the compact bar and leaves the input free (ISSUE-161)', async () => {
    ownSessionRow({ runnerOwner: OWNER });
    renderChatPage();
    await act(async () => { settleStore(); });

    expect(screen.getByTestId('runner-ownership-lockbar')).toBeInTheDocument();
    expect(screen.queryByTestId('runner-ownership-banner')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '메시지 입력' })).not.toBeDisabled();
  });

  it('driving (streaming) renders the banner variant', async () => {
    ownSessionRow({ runnerOwner: OWNER });
    renderChatPage();
    await act(async () => {
      settleStore();
      useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID });
    });

    expect(screen.getByTestId('runner-ownership-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('runner-ownership-lockbar')).not.toBeInTheDocument();
  });

  it('no ownership → no banner, no lock bar, input free (hard constraint 2)', () => {
    ownSessionRow();
    renderChatPage();
    act(() => { settleStore(); });

    expect(screen.queryByTestId('runner-ownership-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-ownership-lockbar')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '메시지 입력' })).not.toBeDisabled();
  });

  // RU-03.2.1 v2 verify23 #29: the list holds only the newest sessions — a runner
  // conversation pushed out of it read as unowned (no banner, edit-into-a-branch open). The
  // join's answer decides once it has come. A second turn, so a user message can be edited.
  const withEditableTurn = () => {
    settleStore();
    useMessageStore.setState({
      messages: [
        ...mockMessages,
        { id: 'msg-3', type: 'user', content: 'Again', timestamp: '2026-01-15T10:01:00Z', parentId: 'msg-2' },
        { id: 'msg-4', type: 'assistant', content: 'Sure.', timestamp: '2026-01-15T10:01:05Z', parentId: 'msg-3' },
      ],
    });
  };
  it("a conversation outside the list window: the join answer's owner shows the bar and closes the edit", async () => {
    mockSessionStoreReturnValue.viewedRunnerOwner = { sessionId: SESSION_ID, owner: OWNER };
    renderChatPage();
    await act(async () => { withEditableTurn(); });

    expect(screen.getByTestId('runner-ownership-lockbar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '편집' })).not.toBeInTheDocument();
  });

  it("an unowned join answer wins over the list's stale owner", async () => {
    ownSessionRow({ runnerOwner: OWNER });
    mockSessionStoreReturnValue.viewedRunnerOwner = { sessionId: SESSION_ID, owner: null };
    renderChatPage();
    await act(async () => { withEditableTurn(); });

    expect(screen.queryByTestId('runner-ownership-lockbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-ownership-banner')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '편집' })).toBeInTheDocument();
  });

  it("another conversation's answer is not this one's: the list value stands until the join answers", async () => {
    ownSessionRow({ runnerOwner: OWNER });
    mockSessionStoreReturnValue.viewedRunnerOwner = { sessionId: 'another-session', owner: null };
    renderChatPage();
    await act(async () => { settleStore(); });

    expect(screen.getByTestId('runner-ownership-lockbar')).toBeInTheDocument();
  });

  it('messages render normally on a runner-owned session (AC4)', async () => {
    ownSessionRow({ runnerOwner: OWNER });
    renderChatPage();
    await act(async () => { settleStore(); });

    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(screen.getByText('Hi!')).toBeInTheDocument();
    expect(screen.getByRole('log')).toBeInTheDocument();
  });

  it("pauses the whole run from the banner, and shows a person's own turn as theirs", async () => {
    ownSessionRow({ runnerOwner: OWNER });
    runnerApi.getInstance.mockResolvedValue({
      instance: { instanceId: OWNER.instanceId, displayName: OWNER.displayName, scriptName: 'stories.hm.js', state: 'running', createdAt: '2026-10-05T04:00:00Z' },
      sessions: [{ sessionId: SESSION_ID, title: '기능 검토', ownerInstanceId: OWNER.instanceId, owned: true, runnerTurn: false, isStreaming: false, isWaiting: false, hasPendingQuestion: false }],
      ownedSessionIds: [SESSION_ID], children: [], trace: [], traceAvailable: true, hasFinalValue: false,
    });
    runnerApi.pause.mockResolvedValue({ instance: { instanceId: OWNER.instanceId, state: 'paused' } });
    renderChatPage();
    await act(async () => { settleStore(); });
    expect(screen.queryByTestId('runner-banner-primary')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('runner-banner-toggle'));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    await waitFor(() => expect(runnerApi.pause).toHaveBeenCalledWith('test-project', OWNER.instanceId));
    expect(screen.getByRole('textbox', { name: '메시지 입력' })).not.toBeDisabled();
    // A person's turn streams in the held conversation (the summary says it
    // is not the run's turn) — it is never shown as automatic execution.
    await act(async () => {
      useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID });
    });
    expect(screen.queryByTestId('runner-ownership-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('내 메시지에 답변 중');
  });

  it('approval/question responses emit permission:respond on a runner-owned session (Task 4.4)', async () => {
    ownSessionRow({ runnerOwner: OWNER });
    renderChatPage();
    await act(async () => { settleStore(); });

    // The response cards path (chatStore → permission:respond).
    act(() => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: SESSION_ID,
        streamingSegments: [
          {
            type: 'tool',
            toolCall: { id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
            permissionId: 'req-perm-1',
            permissionStatus: 'waiting',
          },
        ] as never,
      });
      useChatStore.getState().respondToolPermission('tool-1', true);
    });
    expect(mockSocketEmit).toHaveBeenCalledWith('permission:respond', {
      requestId: 'req-perm-1',
      approved: true,
      interactionType: 'permission',
    });

    mockSocketEmit.mockClear();
    act(() => {
      useChatStore.getState().addInteractiveSegment({
        id: 'ask-1',
        interactionType: 'question',
        choices: [{ label: 'A', value: 'A' }],
      });
      useChatStore.getState().respondToInteractive('ask-1', { approved: true, value: 'A' });
    });
    expect(mockSocketEmit).toHaveBeenCalledWith('permission:respond', expect.objectContaining({
      requestId: 'ask-1',
      approved: true,
      response: 'A',
    }));
  });

  it('re-routes other steer:unavailable reasons through the chain (regression pin)', () => {
    ownSessionRow();
    renderChatPage();
    act(() => { settleStore(); });

    act(() => { useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID }); });
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
    fireEvent.change(textarea, { target: { value: 'steer me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    const steerId = mockSocketEmit.mock.calls.find((c) => c[0] === 'chat:steer')?.[1].steerId;

    mockSocketEmit.mockClear();
    const handler = socketHandlers.get('steer:unavailable');
    act(() => { handler!({ sessionId: SESSION_ID, reason: 'no-active-turn', steerId }); });

    expect(mockSocketEmit).toHaveBeenCalledWith('chain:add', expect.objectContaining({
      sessionId: SESSION_ID,
      content: 'steer me',
    }));
  });

  it("a steer whose interjection could not be recorded goes back to the input box — never re-routed (Story 59.2)", () => {
    const sendMessageSpy = vi.fn();
    useChatStore.setState({ sendMessage: sendMessageSpy });
    ownSessionRow();
    renderChatPage();
    act(() => { settleStore(); });

    act(() => { useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID }); });
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
    fireEvent.change(textarea, { target: { value: 'wrong, again' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    const steerId = mockSocketEmit.mock.calls.find((c) => c[0] === 'chat:steer')?.[1].steerId;
    expect(steerId).toBeTruthy();

    mockSocketEmit.mockClear();
    act(() => { socketHandlers.get('steer:unavailable')!({ sessionId: SESSION_ID, reason: 'interjection-unrecorded', steerId }); });

    expect(mockSocketEmit).not.toHaveBeenCalledWith('chain:add', expect.anything());
    expect(sendMessageSpy).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('wrong, again');
  });

  it.each([
    { projectModel: undefined, expectedModel: 'sonnet' },
    { projectModel: 'haiku', expectedModel: 'haiku' },
  ])('resolves the Default model for a Claude chain item ($expectedModel)', ({ projectModel, expectedModel }) => {
    ownSessionRow();
    renderChatPage();
    act(() => {
      settleStore();
      usePreferencesStore.setState({ preferences: { defaultModel: 'sonnet' }, loaded: true });
      useChatStore.setState({ projectSettings: projectModel ? { modelOverride: projectModel } : null });
      useChatStore.getState().setSelectedModel('');
    });

    fireEvent.keyDown(window, { key: 'Control' });
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
    fireEvent.change(textarea, { target: { value: 'use my default model' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(mockSocketEmit).toHaveBeenCalledWith('chain:add', expect.objectContaining({
      sessionId: SESSION_ID,
      model: expectedModel,
    }));
    const chainPayload = mockSocketEmit.mock.calls.find((c) => c[0] === 'chain:add')?.[1];
    expect(chainPayload.modelExplicit).toBeUndefined();
    // RU-01.2.1 v2 #58: Default was picked here — the item clears the recorded pick when it runs.
    expect(chainPayload.modelDefault).toBe(true);
  });

  // RU-08 v2 verify48 신규-A: a Codex item with no model runs on the conversation's recorded
  // pick when it drains — Default picked here must ride the item, as for Claude.
  it('a Codex chain item carries the Default marker of an axis set back to Default', () => {
    ownSessionRow({ provider: 'codex' });
    renderChatPage();
    act(() => {
      settleStore();
      useChatStore.getState().setCurrentSessionProvider('codex');
      useChatStore.getState().setSelectedCodexModel('gpt-6.1-sol');
      useChatStore.getState().setSelectedCodexModel('');
    });

    fireEvent.keyDown(window, { key: 'Control' });
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
    fireEvent.change(textarea, { target: { value: 'back to the config model' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    const chainPayload = mockSocketEmit.mock.calls.find((c) => c[0] === 'chain:add')?.[1];
    expect(chainPayload).toMatchObject({ sessionId: SESSION_ID, modelDefault: true });
    expect(chainPayload.model).toBeUndefined();
    expect(chainPayload.effortDefault).toBeUndefined();
  });

  it.each(['claude', 'codex'] as const)('re-routes every outstanding %s steer exactly once when failures arrive out of order', (provider) => {
    ownSessionRow({ provider });
    renderChatPage();
    act(() => {
      settleStore();
      useChatStore.getState().setCurrentSessionProvider(provider);
      useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID });
    });
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
    for (const content of ['A', 'B']) {
      fireEvent.change(textarea, { target: { value: content } });
      fireEvent.keyDown(textarea, { key: 'Enter' });
    }
    const steers = mockSocketEmit.mock.calls.filter((c) => c[0] === 'chat:steer').map((c) => c[1]);
    expect(steers).toHaveLength(2);
    mockSocketEmit.mockClear();

    const handler = socketHandlers.get('steer:unavailable');
    act(() => {
      for (const steer of [steers[1], steers[1], steers[0], steers[0]]) {
        handler!({ sessionId: SESSION_ID, reason: 'steer-failed', steerId: steer.steerId });
      }
    });

    const fallbacks = mockSocketEmit.mock.calls.filter((c) => c[0] === 'chain:add').map((c) => c[1].content);
    expect(fallbacks).toEqual(['B', 'A']);
  });

  it('does not re-route a steer already acknowledged as delivered', () => {
    ownSessionRow();
    renderChatPage();
    act(() => {
      settleStore();
      useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID });
    });
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });
    fireEvent.change(textarea, { target: { value: 'already delivered' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    const steerId = mockSocketEmit.mock.calls.find((c) => c[0] === 'chat:steer')?.[1].steerId;
    mockSocketEmit.mockClear();

    act(() => {
      socketHandlers.get('user:steered')?.({ sessionId: SESSION_ID, steerId });
      socketHandlers.get('steer:unavailable')!({ sessionId: SESSION_ID, reason: 'steer-failed', steerId });
    });

    expect(mockSocketEmit).not.toHaveBeenCalledWith('chain:add', expect.anything());
  });
});
