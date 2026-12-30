/**
 * RU-03.2.1 v2 verdict fixes — the page's send paths and session switch
 * (real page render; the input box is a stand-in that exposes the page's props):
 *  · #1  a chain-mode send carries its attachments
 *  · #2  switching conversations releases a summary in progress
 *  · #4  picking an agent mid-turn leaves the running turn alone
 *  · #5  an unborn conversation's chain item carries the picked engine
 *  · #7  the fork dialog does not send while a turn runs
 *  · verify10 #22 the fork dialog is a named dialog that Escape closes (not the running turn)
 *  · verify10 #20 an address whose id is no conversation id goes back to the session list
 *  · #11 a first send waits for the engine decision
 *  · #12 a send (and the URL auto-send) waits for the working directory
 *  · #13 the input's chain cap counts queued work only
 *  · RU-03.3 v2 #28 the chain banner's "send again" asks the server for chain:retry
 *  · verify4 #18 (+ its no-memory and model items) — a conversation opened from any screen
 *    starts on the project → global chain, not on the previous conversation's picks
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { ChatPage } from '../ChatPage';
import { useMessageStore } from '../../stores/messageStore';
import { useChatStore } from '../../stores/chatStore';
import { useChainStore } from '../../stores/chainStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import type { Attachment, HistoryMessage, PromptChainItem } from '@hammoc/shared';
import { resolveChainMaxItems } from '@hammoc/shared';
import { toast } from 'sonner';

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
vi.mock('../../hooks/useStreaming', () => ({ useStreaming: vi.fn() }));

// The input box as a stand-in: the test drives the page through the props it hands down.
const { inputProps } = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputProps: { current: null as any },
}));
vi.mock('../../components/ChatInput', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ChatInput: (props: any) => {
    if (!props.disabled) inputProps.current = props;
    return <div data-testid="chat-input-stub" />;
  },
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

const { mockSocketEmit, socketHandlers, pendingAcks } = vi.hoisted(() => ({
  mockSocketEmit: vi.fn(),
  // The answers the page awaits (emitWithAck), in send order, for a case to settle.
  pendingAcks: [] as Array<{ resolve: (value: unknown) => void; reject: (err: Error) => void }>,
  // The page's own socket listeners, so a case can play a server event to it.
  socketHandlers: new Map<string, Set<(data: unknown) => void>>(),
}));
vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: () => ({
    emit: mockSocketEmit,
    emitWithAck: (...args: unknown[]) => {
      mockSocketEmit(...args);
      return new Promise((resolve, reject) => { pendingAcks.push({ resolve, reject }); });
    },
    on: (event: string, fn: (data: unknown) => void) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event)!.add(fn);
    },
    off: (event: string, fn: (data: unknown) => void) => { socketHandlers.get(event)?.delete(fn); },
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

const SESSION_ID = 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac';
const PROJECT = {
  projectSlug: 'test-project', originalPath: '/test/path', sessionCount: 1,
  lastModified: '2026-01-01T00:00:00Z', isBmadProject: false,
};
const messages: HistoryMessage[] = [
  { id: 'msg-1', type: 'user', content: 'Hello', timestamp: '2026-01-15T10:00:00Z' },
  { id: 'msg-2', type: 'assistant', content: 'Hi!', timestamp: '2026-01-15T10:00:05Z' },
];
const attachment: Attachment = { id: 'att-1', type: 'image', name: 'shot.png', size: 4, mimeType: 'image/png', data: 'iVBORw0KGgo=' };

/** The join answered (the streaming hook is mocked): `born` = the history came back with messages. */
function settle(born: boolean, sessionId = SESSION_ID) {
  useMessageStore.setState({
    messages: born ? messages : [],
    currentProjectSlug: 'test-project',
    currentSessionId: sessionId,
    isLoading: false,
    error: null,
  });
}

function renderPage(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/project/test-project/session/${SESSION_ID}${search}`]}>
      <Routes>
        <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const emitted = (event: string) => mockSocketEmit.mock.calls.filter((c) => c[0] === event).map((c) => c[1]);
// Some cases swap these for spies; the verify4 cases read the real send payload.
const realChatActions = {
  sendMessage: useChatStore.getState().sendMessage,
  abortResponse: useChatStore.getState().abortResponse,
};
const holdCtrl = () => fireEvent.keyDown(window, { key: 'Control' });

describe('ChatPage — RU-03.2.1 v2 verdict fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, permissionMode: 'default',
      isSessionLocked: false, isSummarizing: false, summarizingMessageUuid: null,
    });
    useChainStore.setState({ chainItems: [] });
    useProjectStore.setState({ projects: [PROJECT], fetchProjects: vi.fn() } as never);
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });

  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Control' });
    window.history.replaceState(null, '', '/');
  });

  it('#1 a chain-mode send carries its attachments to the item', async () => {
    renderPage();
    act(() => { settle(true); });
    holdCtrl();
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));

    act(() => { inputProps.current.onSend('what is on this screen', [attachment]); });

    const [item] = emitted('chain:add');
    expect(item).toMatchObject({ content: 'what is on this screen', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }] });
  });

  it('#5 an unborn conversation\'s chain item carries the picked engine; a born one\'s does not', async () => {
    renderPage();
    act(() => { settle(false); });
    await waitFor(() => expect(useChatStore.getState().providerResolved).toBe(true));
    act(() => { useChatStore.getState().setCurrentSessionProvider('codex'); });
    holdCtrl();
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));

    act(() => { inputProps.current.onSend('first, on codex'); });
    expect(emitted('chain:add')[0]).toMatchObject({ content: 'first, on codex', provider: 'codex' });

    act(() => { settle(true); });
    act(() => { inputProps.current.onSend('later'); });
    expect(emitted('chain:add')[1]).not.toHaveProperty('provider');
  });

  it('#13 the input\'s chain count and cap read queued work only — failed items are display', () => {
    const item = (id: string, status: PromptChainItem['status']): PromptChainItem => ({ id, content: id, status, createdAt: 0 });
    renderPage();
    act(() => {
      settle(true);
      useChainStore.setState({ chainItems: [item('f1', 'failed'), item('f2', 'failed'), item('f3', 'failed'), item('p1', 'pending')] });
    });

    expect(inputProps.current.chainCount).toBe(1);
    expect(inputProps.current.getChainLength()).toBe(1);
  });

  // RU-03.3 v2 #28: the banner's "send again" asks the server to re-queue the failure (its
  // own text and attachments) with this screen's execution context.
  it('RU-03.3 #28 sending a failed item again emits chain:retry with the execution context', async () => {
    renderPage();
    act(() => {
      settle(true);
      useChainStore.setState({ chainItems: [{ id: 'f1', content: 'lost', status: 'failed', createdAt: 0, attachmentCount: 1 }] });
    });
    await waitFor(() => expect(screen.getByTitle('다시 보내기')).toBeInTheDocument());

    fireEvent.click(screen.getByTitle('다시 보내기'));

    expect(emitted('chain:retry')).toEqual([
      expect.objectContaining({ sessionId: SESSION_ID, id: 'f1', workingDirectory: '/test/path', permissionMode: useChatStore.getState().permissionMode }),
    ]);
  });

  // RU-03.2.3 v2 #5: the send path says when it dropped a send, so an answer card stays answerable
  it('RU-03.2.3 #5 a send dropped at the chain cap reports false; a taken one true', async () => {
    renderPage();
    act(() => { settle(true); });
    holdCtrl();
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));

    let sent: boolean | undefined;
    act(() => { sent = inputProps.current.onSend('queued'); });
    expect(sent).toBe(true);

    const max = resolveChainMaxItems({});
    act(() => {
      useChainStore.setState({
        chainItems: Array.from({ length: max }, (_, i): PromptChainItem => ({ id: `p${i}`, content: `p${i}`, status: 'pending', createdAt: 0 })),
      });
    });
    const before = emitted('chain:add').length;
    act(() => { sent = inputProps.current.onSend('over the cap'); });
    expect(sent).toBe(false);
    expect(emitted('chain:add')).toHaveLength(before);
  });

  it('#2 switching conversations releases a summary in progress', async () => {
    renderPage();
    act(() => { settle(true); });
    act(() => { useChatStore.getState().setSummarizing(true, 'msg-1'); });

    act(() => { inputProps.current.onNewSession(); });

    await waitFor(() => expect(useChatStore.getState().isSummarizing).toBe(false));
    expect(emitted('session:cancel-summary')).toContainEqual({ sessionId: SESSION_ID });
  });

  it('#4 picking an agent mid-turn opens a new conversation and leaves the running turn alone', async () => {
    const abortResponse = vi.fn();
    useChatStore.setState({ abortResponse });
    renderPage();
    act(() => { settle(true); });
    act(() => { useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID }); });

    act(() => { inputProps.current.onAgentSelect('/BMad:agents:dev'); });

    expect(abortResponse).not.toHaveBeenCalled();
    expect(emitted('chat:abort')).toHaveLength(0);
    await waitFor(() => expect(emitted('session:leave')).toContain(SESSION_ID));
  });

  it('#7 the fork dialog does not send while a turn runs — it stays open with its text', async () => {
    const sendMessage = vi.fn();
    useChatStore.setState({ sendMessage });
    renderPage();
    act(() => { settle(true); });

    fireEvent.click(screen.getByLabelText('여기서 새 세션으로 포크'));
    fireEvent.change(screen.getByPlaceholderText(/포크된 세션에서 시작할 메시지/), { target: { value: 'go on from here' } });
    act(() => { useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID }); });

    const confirm = screen.getByRole('button', { name: '포크' });
    expect(confirm).toBeDisabled();
    fireEvent.keyDown(screen.getByPlaceholderText(/포크된 세션에서 시작할 메시지/), { key: 'Enter' });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText(/포크된 세션에서 시작할 메시지/)).toHaveValue('go on from here');

    act(() => { useChatStore.setState({ isStreaming: false, streamingSessionId: null }); });
    fireEvent.click(screen.getByRole('button', { name: '포크' }));
    expect(sendMessage).toHaveBeenCalledWith('go on from here', expect.objectContaining({ forkSession: true }));
  });

  // verify10 #20 — a typed `/session/new` (or any non-UUID id) is no conversation: the page
  // does not open it as an unborn one (its first send would hand the id to the engine).
  it('verify10 #20 a non-UUID conversation address goes back to the session list with a word', async () => {
    const info = vi.spyOn(toast, 'info');
    try {
      render(
        <MemoryRouter initialEntries={['/project/test-project/session/new']}>
          <Routes>
            <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
            <Route path="/project/:projectSlug/sessions" element={<div data-testid="session-list" />} />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByTestId('session-list')).toBeInTheDocument();
      expect(info).toHaveBeenCalledWith('없는 대화 주소라 세션 목록으로 이동했습니다.', expect.anything());
      expect(inputProps.current).toBeNull();
      expect(emitted('session:join')).toHaveLength(0);
    } finally {
      info.mockRestore();
    }
  });

  // verify10 #22 — the fork dialog is a named dialog; Escape closes it and is marked as
  // handled, so the stop-on-Escape shortcut (window, bubble phase — useStreaming) leaves a
  // turn that started elsewhere while the dialog was open running.
  it('verify10 #22 the fork dialog is a named dialog that Escape closes without stopping a running turn', async () => {
    const abortResponse = vi.fn();
    const stopShortcut = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && useChatStore.getState().isStreaming) abortResponse();
    };
    window.addEventListener('keydown', stopShortcut);
    try {
      renderPage();
      act(() => { settle(true); });

      fireEvent.click(screen.getByLabelText('여기서 새 세션으로 포크'));
      const dialog = screen.getByRole('dialog', { name: '세션 포크' });
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      act(() => { useChatStore.setState({ isStreaming: true, streamingSessionId: SESSION_ID }); });

      fireEvent.keyDown(screen.getByPlaceholderText(/포크된 세션에서 시작할 메시지/), { key: 'Escape' });

      expect(screen.queryByRole('dialog', { name: '세션 포크' })).toBeNull();
      expect(abortResponse).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', stopShortcut);
    }
  });

  it('#11 a first send waits for the engine decision, then goes on the decided engine', async () => {
    const sentOn: string[] = [];
    useChatStore.setState({ sendMessage: vi.fn(() => { sentOn.push(useChatStore.getState().currentSessionProvider); }) });
    usePreferencesStore.setState({ preferences: { defaultProvider: 'codex' }, loaded: true });
    let resolveSettings!: (v: unknown) => void;
    mockGetSettings.mockReturnValue(new Promise((r) => { resolveSettings = r; }));
    renderPage();
    act(() => { settle(false); });

    act(() => { inputProps.current.onSend('hello'); });
    expect(sentOn).toEqual([]);

    act(() => { resolveSettings({ effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk', effectiveProvider: 'codex', _overrides: [] }); });
    await waitFor(() => expect(sentOn).toEqual(['codex']));
  });

  it('#12 a send waits for the working directory instead of being dropped', async () => {
    const sendMessage = vi.fn();
    useChatStore.setState({ sendMessage });
    useProjectStore.setState({ projects: [] });
    renderPage();
    act(() => { settle(true); });

    act(() => { inputProps.current.onSend('hello'); });
    expect(sendMessage).not.toHaveBeenCalled();

    act(() => { useProjectStore.setState({ projects: [PROJECT] } as never); });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith('hello', expect.objectContaining({ workingDirectory: '/test/path' })));
  });

  it('#12 the URL auto-send keeps its agent and chain prompts until the working directory is known', async () => {
    const sendMessage = vi.fn();
    useChatStore.setState({ sendMessage });
    useProjectStore.setState({ projects: [] });
    window.history.replaceState(null, '', `/project/test-project/session/${SESSION_ID}?agent=%2FBMad%3Aagents%3Adev&chain=next%20step`);
    renderPage();
    act(() => { settle(false); });

    await new Promise((r) => setTimeout(r, 300));
    expect(sendMessage).not.toHaveBeenCalled();

    act(() => { useProjectStore.setState({ projects: [PROJECT] } as never); });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith('/BMad:agents:dev', expect.objectContaining({ workingDirectory: '/test/path' })));
    expect(emitted('chain:add')).toContainEqual(expect.objectContaining({ content: 'next step', workingDirectory: '/test/path' }));
  });

  // verify16 #23: a person's send before the engine decision is held in the input,
  // where its text stays (the page's hidden queue lost it on a conversation switch).
  it('verify16 #23 tells the input it cannot send until the engine decision is final', async () => {
    let resolveSettings!: (v: unknown) => void;
    mockGetSettings.mockReturnValue(new Promise((r) => { resolveSettings = r; }));
    renderPage();
    act(() => { settle(false); });
    expect(inputProps.current.sendReady).toBe(false);

    act(() => { resolveSettings({ effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk', effectiveProvider: 'claude', _overrides: [] }); });
    await waitFor(() => expect(inputProps.current.sendReady).toBe(true));
  });

  it('verify16 #23 tells the input it cannot send until the working directory is known', async () => {
    useProjectStore.setState({ projects: [] });
    renderPage();
    act(() => { settle(true); });
    expect(inputProps.current.sendReady).toBe(false);

    act(() => { useProjectStore.setState({ projects: [PROJECT] } as never); });
    await waitFor(() => expect(inputProps.current.sendReady).toBe(true));
  });

  // verify16 #24: with the bottom-follow released, a sent message and its answer piled
  // up below the view — only the "scroll to bottom" button could bring them back.
  it('verify16 #24 a send brings a scrolled-up view back to the bottom and follows it again', async () => {
    const sendMessage = vi.fn();
    useChatStore.setState({ sendMessage });
    renderPage();
    act(() => { settle(true); });
    const scroller = screen.getAllByTestId('message-area')
      .map((el) => el.querySelector('[tabindex="0"]'))
      .find(Boolean) as HTMLElement;
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 });
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    scroller.scrollTop = 1500;
    fireEvent.scroll(scroller);
    scroller.scrollTop = 800;
    fireEvent.scroll(scroller);
    expect(await screen.findByLabelText('최신 메시지로 스크롤')).toBeInTheDocument();

    act(() => { inputProps.current.onSend('hello'); });

    expect(sendMessage).toHaveBeenCalledWith('hello', expect.anything());
    expect(scroller.scrollTop).toBe(1500); // the reachable end (jsdom does not clamp)
    await waitFor(() => expect(screen.queryByLabelText('최신 메시지로 스크롤')).toBeNull());
  });
});

// RU-03.2.1 v2 verify4 #18 · no-memory · model: every screen that opens a conversation
// (session list "new session", Git commit split, harness fix, harness panels, a typed
// URL) lands on this page — the page itself starts the conversation on the project →
// global chain, and a mode / model decided for THIS conversation wins over a late
// settings arrival.
describe('ChatPage — RU-03.2.1 v2 verify4: a conversation\'s starting mode and model', () => {
  const NEW_ID = 'f4f079b9-4d76-474b-840d-0ab65efa3d22';
  const OTHER_ID = '005610a9-c0b0-4bd0-812f-7873f75bc4d3';
  const projectSettings = (over: Record<string, unknown> = {}) => ({
    effectiveModel: '', effectivePermissionMode: 'default', effectiveEngineMode: 'sdk',
    effectiveProvider: 'claude', effectiveCodexApprovalPolicy: 'on-request',
    effectiveCodexSandboxPolicy: 'workspace-write', _overrides: [], ...over,
  });
  const nav: { current: ((to: string) => void) | null } = { current: null };
  function NavGrab() {
    nav.current = useNavigate();
    return null;
  }
  function renderAt(sessionId: string) {
    return render(
      <MemoryRouter initialEntries={[`/project/test-project/session/${sessionId}`]}>
        <Routes>
          <Route path="/project/:projectSlug/session/:sessionId" element={<><ChatPage /><NavGrab /></>} />
        </Routes>
      </MemoryRouter>,
    );
  }
  function deferredSettings() {
    let resolve!: (v: unknown) => void;
    mockGetSettings.mockReturnValue(new Promise((r) => { resolve = r; }));
    return (v: unknown) => act(() => { resolve(v); });
  }
  const lastSend = () => emitted('chat:send').at(-1);

  beforeEach(() => {
    vi.clearAllMocks();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockResolvedValue(projectSettings({ permissionModeOverride: 'default' }));
    usePreferencesStore.setState({ preferences: { permissionMode: 'auto' }, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      ...realChatActions,
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, rekeyedSessionId: null,
      isSessionLocked: false, isSummarizing: false, summarizingMessageUuid: null,
      projectSettings: null,
      // The previous conversation's state, left in the store.
      permissionMode: 'bypassPermissions', permissionTouched: true,
      selectedModel: 'haiku', modelTouched: true, selectedEffort: 'low', effortTouched: true,
    });
    useChainStore.setState({ chainItems: [] });
    useProjectStore.setState({ projects: [PROJECT], fetchProjects: vi.fn() } as never);
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('#18 a new conversation opened at its URL starts on the project mode, even when the settings arrive after the join', async () => {
    const resolveSettings = deferredSettings();
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });
    resolveSettings(projectSettings({ permissionModeOverride: 'default' }));

    await waitFor(() => expect(inputProps.current?.permissionMode).toBe('default'));
    act(() => { inputProps.current.onSend('mkdir x'); });
    await waitFor(() => expect(lastSend()).toMatchObject({ content: 'mkdir x', permissionMode: 'default' }));
  });

  it('#18 the previous conversation\'s Bypass does not carry into a new conversation of a Plan project', async () => {
    mockGetSettings.mockResolvedValue(projectSettings({ permissionModeOverride: 'plan' }));
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });

    await waitFor(() => expect(inputProps.current?.permissionMode).toBe('plan'));
    act(() => { inputProps.current.onSend('hello'); });
    await waitFor(() => expect(lastSend()).toMatchObject({ permissionMode: 'plan' }));
  });

  it('#18 the URL auto-send (commit split, lint fix) goes on the project mode', async () => {
    window.history.replaceState(null, '', `/project/test-project/session/${NEW_ID}?task=split%20the%20commit`);
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });

    await waitFor(() => expect(lastSend()).toMatchObject({ content: 'split the commit', permissionMode: 'default' }));
  });

  it('#18 the page switching to a new conversation without the header button starts it on the project mode', async () => {
    renderAt(OTHER_ID);
    act(() => { settle(true, OTHER_ID); });
    await waitFor(() => expect(inputProps.current?.permissionMode).toBe('default'));
    act(() => { inputProps.current.onPermissionModeChange('bypassPermissions'); });

    act(() => { nav.current!(`/project/test-project/session/${NEW_ID}`); });
    act(() => { settle(false, NEW_ID); });

    await waitFor(() => expect(inputProps.current?.permissionMode).toBe('default'));
  });

  it('#18 a damaged guarded record\'s narrowed project mode applies, not the global Bypass', async () => {
    usePreferencesStore.setState({ preferences: { permissionMode: 'bypassPermissions' }, loaded: true });
    mockGetSettings.mockResolvedValue(projectSettings({ permissionModeOverride: 'default', guardedRecordUnreadable: true }));
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });

    await waitFor(() => expect(inputProps.current?.permissionMode).toBe('default'));
    act(() => { inputProps.current.onSend('hello'); });
    await waitFor(() => expect(lastSend()).toMatchObject({ permissionMode: 'default' }));
  });

  it('#18 a remembered mode from the join answer survives a later settings arrival', async () => {
    const resolveSettings = deferredSettings();
    renderAt(NEW_ID);
    act(() => { settle(true, NEW_ID); });
    // What the streaming hook does with the join answer's remembered mode.
    act(() => { useChatStore.setState({ permissionMode: 'plan', permissionTouched: true }); });
    resolveSettings(projectSettings({ permissionModeOverride: 'default' }));

    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    expect(inputProps.current.permissionMode).toBe('plan');
  });

  it('#18 a pick made before the settings arrive survives them', async () => {
    const resolveSettings = deferredSettings();
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });
    act(() => { inputProps.current.onPermissionModeChange('plan'); });
    resolveSettings(projectSettings({ permissionModeOverride: 'default' }));

    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    expect(inputProps.current.permissionMode).toBe('plan');
  });

  it('#18 returning to the running conversation keeps its mode', async () => {
    useChatStore.setState({ isStreaming: true, streamingSessionId: OTHER_ID });
    renderAt(OTHER_ID);
    act(() => { settle(true, OTHER_ID); });

    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    expect(useChatStore.getState().permissionMode).toBe('bypassPermissions');
    expect(useChatStore.getState().selectedModel).toBe('haiku');
  });

  it('#18 the header "new session" path still starts on the project mode', async () => {
    renderAt(OTHER_ID);
    act(() => { settle(true, OTHER_ID); });
    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    act(() => { inputProps.current.onPermissionModeChange('bypassPermissions'); });

    act(() => { inputProps.current.onNewSession(); });

    await waitFor(() => expect(useChatStore.getState().permissionMode).toBe('default'));
  });

  it('no-memory: an existing conversation the join answer brings no mode for runs on the project mode, not the previous one\'s', async () => {
    renderAt(SESSION_ID);
    act(() => { settle(true); });

    await waitFor(() => expect(inputProps.current?.permissionMode).toBe('default'));
    act(() => { inputProps.current.onSend('next'); });
    await waitFor(() => expect(lastSend()).toMatchObject({ resume: true, permissionMode: 'default' }));
  });

  it('model: the previous conversation\'s model / effort picks do not ride a new conversation\'s first send', async () => {
    mockGetSettings.mockResolvedValue(projectSettings({ permissionModeOverride: 'default', modelOverride: 'sonnet' }));
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });

    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    act(() => { inputProps.current.onSend('hello'); });
    await waitFor(() => expect(lastSend()).toBeDefined());
    const sent = lastSend();
    expect(sent.model).toBe('sonnet');
    expect(sent).not.toHaveProperty('modelExplicit');
    expect(sent).not.toHaveProperty('effortExplicit');
    expect(sent.effort).not.toBe('low');
  });

  it('model: an existing conversation opens unpinned so its recorded model can restore, and the restore then sends', async () => {
    renderAt(SESSION_ID);
    // The join restore applies only to an unpinned axis — the previous conversation's
    // pick must not hold the pin.
    expect(useChatStore.getState().modelTouched).toBe(false);
    expect(useChatStore.getState().effortTouched).toBe(false);
    act(() => { settle(true); });
    // What the streaming hook does with the record's claudeModel / claudeEffort.
    act(() => { useChatStore.setState({ selectedModel: 'opus', modelTouched: true, selectedEffort: 'max', effortTouched: true }); });

    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    act(() => { inputProps.current.onSend('next'); });
    await waitFor(() => expect(lastSend()).toMatchObject({ model: 'opus', modelExplicit: true, effort: 'max', effortExplicit: true }));
  });

  it('model: a pick made in this conversation stays for its next send', async () => {
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });
    await waitFor(() => expect(useChatStore.getState().projectSettings).not.toBeNull());
    act(() => { inputProps.current.onModelChange('opus'); });

    act(() => { inputProps.current.onSend('hello'); });
    await waitFor(() => expect(lastSend()).toMatchObject({ model: 'opus', modelExplicit: true }));
  });

  // RU-03.3 v2 verify14 #33: with no model chain, the selector judged the effort bars on an
  // empty model until the first turn reported one — the server's reading of the engine's
  // environment / settings fills that gap, and the model the engine reported still wins.
  it('#33 a Default-model conversation hands the selector the engine default the server named, until the engine reports its own', async () => {
    mockGetSettings.mockResolvedValue(projectSettings({ permissionModeOverride: 'default', engineDefaultModel: 'claude-sonnet-4-5' }));
    renderAt(NEW_ID);
    act(() => { settle(false, NEW_ID); });

    await waitFor(() => expect(inputProps.current?.activeModel).toBe('claude-sonnet-4-5'));
    act(() => { useChatStore.setState({ activeModel: 'claude-opus-5-5' }); });
    await waitFor(() => expect(inputProps.current?.activeModel).toBe('claude-opus-5-5'));
  });
});

// RU-03.2.1 v2 verify23 #28: chain mode is a state of the page, which stays mounted across
// conversations — switched on in one conversation, it was still on in the next, and a send
// there went out as a chain add. A Codex birth (the same conversation under its server id)
// is no switch.
describe('ChatPage — RU-03.2.1 v2 verify23 #28: chain mode is the conversation\'s', () => {
  const OTHER_ID = '005610a9-c0b0-4bd0-812f-7873f75bc4d3';
  const BORN_ID = '7b1c3e55-2f0d-4a8e-9d61-0c5a4b7e9f10';
  const nav: { current: ((to: string, opts?: { replace?: boolean }) => void) | null } = { current: null };
  function NavGrab() {
    nav.current = useNavigate();
    return null;
  }
  function renderAt(sessionId: string) {
    return render(
      <MemoryRouter initialEntries={[`/project/test-project/session/${sessionId}`]}>
        <Routes>
          <Route path="/project/:projectSlug/session/:sessionId" element={<><ChatPage /><NavGrab /></>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      ...realChatActions,
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, rekeyedSessionId: null,
      isSessionLocked: false, isSummarizing: false, summarizingMessageUuid: null,
    });
    useChainStore.setState({ chainItems: [] });
    useProjectStore.setState({ projects: [PROJECT], fetchProjects: vi.fn() } as never);
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });

  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Control' });
    window.history.replaceState(null, '', '/');
  });

  it('switched on, then another conversation opened: off there, and its send is a send', async () => {
    renderAt(SESSION_ID);
    act(() => { settle(true); });
    act(() => { inputProps.current.onChainModeToggle(); });
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));

    act(() => { nav.current!(`/project/test-project/session/${OTHER_ID}`); });
    act(() => { settle(true, OTHER_ID); });

    await waitFor(() => expect(inputProps.current?.chainMode).toBe(false));
    act(() => { inputProps.current.onSend('hello there'); });
    expect(emitted('chain:add')).toHaveLength(0);
    await waitFor(() => expect(emitted('chat:send').at(-1)).toMatchObject({ content: 'hello there' }));
  });

  it('the Ctrl hold\'s mode does not follow the screen either', async () => {
    renderAt(SESSION_ID);
    act(() => { settle(true); });
    holdCtrl();
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));

    act(() => { nav.current!(`/project/test-project/session/${OTHER_ID}`); });
    act(() => { settle(true, OTHER_ID); });
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(false));
    // The hold's mark went with it: the next hold switches it on again.
    fireEvent.keyUp(window, { key: 'Control' });
    holdCtrl();
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));
  });

  it('a Codex birth (the same conversation under its server id) keeps it on', async () => {
    renderAt(SESSION_ID);
    act(() => { settle(false); });
    act(() => { inputProps.current.onChainModeToggle(); });
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));

    act(() => {
      useChatStore.setState({ isStreaming: true, streamingSessionId: BORN_ID, rekeyedSessionId: BORN_ID });
      nav.current!(`/project/test-project/session/${BORN_ID}`, { replace: true });
    });
    act(() => { settle(true, BORN_ID); });

    expect(inputProps.current?.chainMode).toBe(true);
  });

  it('staying in the conversation keeps it on', async () => {
    renderAt(SESSION_ID);
    act(() => { settle(true); });
    act(() => { inputProps.current.onChainModeToggle(); });
    await waitFor(() => expect(inputProps.current?.chainMode).toBe(true));
    act(() => { settle(true); });
    expect(inputProps.current?.chainMode).toBe(true);
  });
});

// RU-03.2.1 v2 #44 — a Hami conversation runs on the Hami settings. Before this project's
// settings read settled, the run settings line drew the defaults (or the last project's
// values) as Hami's, and a conversation with messages sent with them.
describe('ChatPage — RU-03.2.1 v2 #44: Hami run settings wait for the Hami settings', () => {
  const RESIDENCE = { ...PROJECT, isRepresentativeResidence: true as const };
  const hamiSettings = {
    modelOverride: 'claude-haiku-5-5',
    permissionModeOverride: 'bypassPermissions', codexApprovalPolicyOverride: 'never', codexSandboxPolicyOverride: 'danger-full-access',
    effectiveModel: 'claude-haiku-5-5', effectivePermissionMode: 'bypassPermissions', effectiveEngineMode: 'sdk',
    effectiveProvider: 'claude', _overrides: ['modelOverride', 'permissionModeOverride'],
  };
  function deferredSettings() {
    let resolve!: (v: unknown) => void;
    mockGetSettings.mockReturnValue(new Promise((r) => { resolve = r; }));
    return () => act(() => { resolve(hamiSettings); });
  }
  const line = () => inputProps.current.runSettingsLine.label as string;

  beforeEach(() => {
    vi.clearAllMocks();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    usePreferencesStore.setState({ preferences: { defaultModel: 'claude-sonnet-5-5' }, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      ...realChatActions,
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, rekeyedSessionId: null,
      isSessionLocked: false, isSummarizing: false, summarizingMessageUuid: null,
      projectSettings: null, projectSettingsSlug: null,
    } as never);
    useChainStore.setState({ chainItems: [] });
    useProjectStore.setState({ projects: [RESIDENCE], fetchProjects: vi.fn() } as never);
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });
  afterEach(() => { useChatStore.setState({ runSettingsPinned: false, projectSettings: null, projectSettingsSlug: null } as never); });

  it('the line names only the engine until the Hami settings arrive, then their model and permission', async () => {
    const resolve = deferredSettings();
    renderPage();
    act(() => { settle(false); });

    expect(line()).toBe('Claude'); // not the global default model, not "Auto"
    resolve();
    await waitFor(() => expect(line()).toMatch(/Haiku/));
    expect(line()).toMatch(/Bypass/);
  });

  it('a send in a conversation with messages waits for the Hami settings and goes out with them', async () => {
    const resolve = deferredSettings();
    renderPage();
    act(() => { settle(true); });
    expect(inputProps.current.sendReady).toBe(false); // the input holds a person's submit

    act(() => { inputProps.current.onSend('status?'); });
    expect(emitted('chat:send')).toHaveLength(0);

    resolve();
    await waitFor(() => expect(emitted('chat:send')).toHaveLength(1));
    expect(emitted('chat:send')[0]).toMatchObject({
      content: 'status?', model: 'claude-haiku-5-5', permissionMode: 'bypassPermissions',
    });
    expect(inputProps.current.sendReady).toBe(true);
  });

  it("the last project's settings are not read as Hami's while the Hami settings load", async () => {
    // Left by a conversation of another project that overrides model and permission.
    useChatStore.setState({
      projectSettings: { ...hamiSettings, modelOverride: 'claude-opus-5-5' },
      projectSettingsSlug: 'other-project',
    } as never);
    deferredSettings();
    renderPage();
    act(() => { settle(true); });

    expect(line()).toBe('Claude');
    expect(useChatStore.getState().projectSettings).toBeNull();
    expect(inputProps.current.sendReady).toBe(false);
  });
});

// RU-03.2.1 v2 #47: a message sent while chain items wait for the drain (the second
// between a turn's end and the next item) goes behind them — sent order = run order.
describe('ChatPage — RU-03.2.1 v2 #47: a send while chain items wait for the drain', () => {
  const item = (id: string, status: PromptChainItem['status']): PromptChainItem => ({ id, content: id, status, createdAt: 1 });
  const play = (event: string, data: unknown) => act(() => { socketHandlers.get(event)?.forEach((fn) => fn(data)); });

  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      ...realChatActions,
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, permissionMode: 'default',
      isSessionLocked: false, isSummarizing: false, summarizingMessageUuid: null,
    });
    useChainStore.setState({ chainItems: [], halt: null });
    useProjectStore.setState({ projects: [PROJECT], fetchProjects: vi.fn() } as never);
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });

  async function openIdle() {
    renderPage();
    act(() => { settle(true); });
    await waitFor(() => expect(inputProps.current?.sendReady).toBe(true));
    expect(inputProps.current.chainMode).toBe(false);
  }

  it('① a waiting item, no turn, chain mode off → the send queues behind it', async () => {
    await openIdle();
    act(() => { useChainStore.setState({ chainItems: [item('A', 'pending')], halt: null }); });

    act(() => { inputProps.current.onSend('C'); });

    expect(emitted('chain:add')).toEqual([expect.objectContaining({ sessionId: SESSION_ID, content: 'C', workingDirectory: '/test/path' })]);
    expect(emitted('chat:send')).toHaveLength(0);
  });

  it('② a chain stopped on a failure → the new message goes out at once', async () => {
    await openIdle();
    act(() => { useChainStore.setState({ chainItems: [item('A', 'pending')], halt: { cause: 'item' } }); });

    act(() => { inputProps.current.onSend('C'); });

    expect(emitted('chat:send')).toEqual([expect.objectContaining({ content: 'C' })]);
    expect(emitted('chain:add')).toHaveLength(0);
  });

  it('③ only failed items → the send goes out directly', async () => {
    await openIdle();
    act(() => { useChainStore.setState({ chainItems: [item('A', 'failed')], halt: null }); });

    act(() => { inputProps.current.onSend('C'); });

    expect(emitted('chat:send')).toEqual([expect.objectContaining({ content: 'C' })]);
    expect(emitted('chain:add')).toHaveLength(0);
  });

  it('④ two refused steers — A mid-turn, B after the turn ended but before A shows in the list — both queue, A then B', async () => {
    await openIdle();
    act(() => { useChatStore.setState({ isStreaming: true }); });
    act(() => { inputProps.current.onSend('AAA'); });
    act(() => { inputProps.current.onSend('BBB'); });
    const [steerA, steerB] = emitted('chat:steer') as Array<{ steerId: string }>;
    expect(steerA && steerB).toBeTruthy();

    play('steer:unavailable', { sessionId: SESSION_ID, reason: 'turn-ended', steerId: steerA.steerId });
    act(() => { useChatStore.setState({ isStreaming: false }); });
    play('steer:unavailable', { sessionId: SESSION_ID, reason: 'turn-ended', steerId: steerB.steerId });

    expect(emitted('chain:add').map((d) => (d as { content: string }).content)).toEqual(['AAA', 'BBB']);
    expect(emitted('chat:send')).toHaveLength(0);
  });

  // verify48: a list the server built before A's add reached it (the last item's
  // completion, broadcast at its turn's end) must not count as A's confirmation.
  it('a list built before the add reached the server does not release it — B still queues behind A', async () => {
    await openIdle();
    act(() => { useChainStore.setState({ chainItems: [item('X', 'sending')], halt: null }); });
    act(() => { useChatStore.setState({ isStreaming: true }); });
    act(() => { inputProps.current.onSend('AAA'); });
    act(() => { inputProps.current.onSend('BBB'); });
    const [steerA, steerB] = emitted('chat:steer') as Array<{ steerId: string }>;

    play('steer:unavailable', { sessionId: SESSION_ID, reason: 'turn-ended', steerId: steerA.steerId });
    act(() => { useChatStore.setState({ isStreaming: false }); });
    // X done and removed — this list went out before A's add was queued.
    act(() => { useChainStore.setState({ chainItems: [], halt: null }); });
    play('chain:update', { sessionId: SESSION_ID, items: [] });
    play('steer:unavailable', { sessionId: SESSION_ID, reason: 'turn-ended', steerId: steerB.steerId });

    expect(emitted('chain:add').map((d) => (d as { content: string }).content)).toEqual(['AAA', 'BBB']);
    expect(emitted('chat:send')).toHaveLength(0);
  });

  async function queueRefusedSteer() {
    await openIdle();
    act(() => { useChatStore.setState({ isStreaming: true }); });
    act(() => { inputProps.current.onSend('AAA'); });
    const [steerA] = emitted('chat:steer') as Array<{ steerId: string }>;
    play('steer:unavailable', { sessionId: SESSION_ID, reason: 'turn-ended', steerId: steerA.steerId });
    act(() => { useChatStore.setState({ isStreaming: false }); });
    expect(pendingAcks).toHaveLength(1);
  }

  it('the add\'s answer releases it — with the chain empty again, a later send goes out directly', async () => {
    pendingAcks.length = 0;
    await queueRefusedSteer();
    // The drain ran it and the list is empty again; then the answer comes.
    act(() => { useChainStore.setState({ chainItems: [], halt: null }); });
    await act(async () => { pendingAcks[0].resolve({ queued: true }); });

    act(() => { inputProps.current.onSend('C'); });

    expect(emitted('chat:send')).toEqual([expect.objectContaining({ content: 'C' })]);
  });

  it('a refused chain add releases the unconfirmed add too', async () => {
    pendingAcks.length = 0;
    await queueRefusedSteer();
    play('error', { code: 'CHAIN_MAX_EXCEEDED', message: 'full', turnUnaffected: true, restoreContent: 'AAA', restoreSource: 'chain' });
    await act(async () => { pendingAcks[0].resolve({ queued: false }); });

    act(() => { inputProps.current.onSend('C'); });

    expect(emitted('chat:send')).toEqual([expect.objectContaining({ content: 'C' })]);
  });

  it('an answer lost to a disconnect releases the unconfirmed add', async () => {
    pendingAcks.length = 0;
    await queueRefusedSteer();
    await act(async () => { pendingAcks[0].reject(new Error('socket has been disconnected')); });

    act(() => { inputProps.current.onSend('C'); });

    expect(emitted('chat:send')).toEqual([expect.objectContaining({ content: 'C' })]);
  });

  it('a refused steer that would queue behind a full chain goes back to the input box', async () => {
    usePreferencesStore.setState({ preferences: { chainMaxItems: 1 } as never, overrides: [], loaded: true });
    expect(resolveChainMaxItems(usePreferencesStore.getState().preferences)).toBe(1);
    await openIdle();
    act(() => { useChatStore.setState({ isStreaming: true }); });
    act(() => { inputProps.current.onSend('BBB'); });
    const [steerB] = emitted('chat:steer') as Array<{ steerId: string }>;
    act(() => { useChatStore.setState({ isStreaming: false }); });
    act(() => { useChainStore.setState({ chainItems: [item('A', 'pending')], halt: null }); });
    const restoreInput = vi.spyOn(useChatStore.getState(), 'restoreInput');

    play('steer:unavailable', { sessionId: SESSION_ID, reason: 'turn-ended', steerId: steerB.steerId });

    expect(emitted('chain:add')).toHaveLength(0);
    expect(emitted('chat:send')).toHaveLength(0);
    expect(restoreInput).toHaveBeenCalledWith('BBB');
  });
});

// RU-03.2.2 v2 verify30 #30 — before the project list is read, the page cannot tell a
// Hami conversation from another one. It handed the input "not Hami", so `@` was plain
// text and an Enter right after `@name` sent the message without its reference line.
// Now "not known yet" reaches the input on its own signal, apart from "Hami".
describe('ChatPage — RU-03.2.2 v2 verify30 #30: the input hears "not known yet" before the project list', () => {
  const RESIDENCE = { ...PROJECT, isRepresentativeResidence: true as const };

  beforeEach(() => {
    vi.clearAllMocks();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({ ...realChatActions, isStreaming: false, isSessionLocked: false, isSummarizing: false } as never);
    useChainStore.setState({ chainItems: [] });
    useProjectStore.setState({ projects: [], hasListed: false, error: null, isLoading: true, fetchProjects: vi.fn() } as never);
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });
  afterEach(() => {
    useChatStore.setState({ runSettingsPinned: false } as never);
    useProjectStore.setState({ projects: [PROJECT], hasListed: false, error: null, isLoading: false } as never);
  });

  it('turns the `@` list on as pending, then on for a Hami conversation once the list names it', async () => {
    renderPage();
    act(() => { settle(true); });
    await waitFor(() => expect(inputProps.current).not.toBeNull());
    expect(inputProps.current.projectMentions).toBe(false);
    expect(inputProps.current.projectMentionsPending).toBe(true);

    act(() => { useProjectStore.setState({ projects: [RESIDENCE], hasListed: true, isLoading: false }); });
    await waitFor(() => expect(inputProps.current.projectMentions).toBe(true));
    expect(inputProps.current.projectMentionsPending).toBe(false);
  });

  it('turns it off once the list shows an ordinary project — or the read fails', async () => {
    renderPage();
    act(() => { settle(true); });
    await waitFor(() => expect(inputProps.current?.projectMentionsPending).toBe(true));

    act(() => { useProjectStore.setState({ error: 'boom', isLoading: false }); });
    await waitFor(() => expect(inputProps.current.projectMentionsPending).toBe(false));
    expect(inputProps.current.projectMentions).toBe(false);

    act(() => { useProjectStore.setState({ projects: [PROJECT], hasListed: true, error: null }); });
    expect(inputProps.current.projectMentions).toBe(false);
    expect(inputProps.current.projectMentionsPending).toBe(false);
  });
});

// RU-03.2.1 v2 verify51 #49: the page read a failed project list as "not the residence,
// no working directory" — a Hami conversation opened as an ordinary new one (engine
// cards), and in any project a send was held in the input for good: no reason shown, no
// way to read the list again but reloading the page.
describe('ChatPage — RU-03.2.1 v2 verify51 #49: a failed project list read', () => {
  const RESIDENCE = { ...PROJECT, isRepresentativeResidence: true as const };
  const fetchProjects = vi.fn();
  const failedList = () => useProjectStore.setState({ projects: [], hasListed: false, error: 'boom', isLoading: false, fetchProjects } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    inputProps.current = null;
    mockSessionStoreReturnValue.sessions = [];
    mockGetSettings.mockRejectedValue(new Error('no settings'));
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      ...realChatActions,
      isStreaming: false, streamingSessionId: null, streamingMessageId: null,
      streamingSegments: [], streamingStartedAt: null, rekeyedSessionId: null,
      isSessionLocked: false, isSummarizing: false,
    } as never);
    useChainStore.setState({ chainItems: [] });
    useMessageStore.setState({ messages: [], currentProjectSlug: null, currentSessionId: null, isLoading: false, error: null });
  });
  afterEach(() => {
    useChatStore.setState({ runSettingsPinned: false } as never);
    useProjectStore.setState({ projects: [PROJECT], hasListed: false, error: null, isLoading: false } as never);
  });

  it('says the list failed and offers a retry — no ordinary new-conversation screen, no engine pickers', async () => {
    failedList();
    renderPage();
    act(() => { settle(false); });
    await waitFor(() => expect(inputProps.current).not.toBeNull());

    expect(screen.getByTestId('project-list-error-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('new-session-welcome')).toBeNull();
    expect(screen.queryByTestId('hami-welcome')).toBeNull();
    expect(inputProps.current.controlsPending).toBe(true);
    // The input holds no send for a wait that will not end.
    expect(inputProps.current.sendBlocked).toBe(true);
  });

  it('a retry reads the list again; once it names the residence the Hami screen opens and a send goes out', async () => {
    failedList();
    renderPage();
    act(() => { settle(false); });
    await waitFor(() => expect(inputProps.current).not.toBeNull());

    fireEvent.click(screen.getByTestId('project-list-retry'));
    expect(fetchProjects).toHaveBeenCalled();

    act(() => { useProjectStore.setState({ projects: [RESIDENCE], hasListed: true, error: null } as never); });
    await waitFor(() => expect(screen.getByTestId('hami-welcome')).toBeInTheDocument());
    expect(screen.queryByTestId('project-list-error-banner')).toBeNull();
    expect(inputProps.current.sendBlocked).toBe(false);
    expect(inputProps.current.controlsPending).toBe(false);

    await waitFor(() => expect(inputProps.current.sendReady).toBe(true));
    act(() => { inputProps.current.onSend('hello Hami'); });
    expect(emitted('chat:send')).toHaveLength(1);
    expect(emitted('chat:send')[0]).toMatchObject({ content: 'hello Hami', workingDirectory: '/test/path' });
  });

  it('while the list is being read nothing is decided either, and a submit may wait (the read ends)', async () => {
    useProjectStore.setState({ projects: [], hasListed: false, error: null, isLoading: true, fetchProjects } as never);
    renderPage();
    act(() => { settle(false); });
    await waitFor(() => expect(inputProps.current).not.toBeNull());

    expect(screen.queryByTestId('new-session-welcome')).toBeNull();
    expect(screen.getByTestId('welcome-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('project-list-error-banner')).toBeNull();
    expect(inputProps.current.sendReady).toBe(false);
    expect(inputProps.current.sendBlocked).toBe(false);

    // The read fails: the wait ends in a block — the input lets a held submit go.
    act(() => { useProjectStore.setState({ error: 'boom', isLoading: false } as never); });
    await waitFor(() => expect(inputProps.current.sendBlocked).toBe(true));
    expect(screen.getByTestId('project-list-error-banner')).toBeInTheDocument();
  });

  it('an ordinary project\'s existing conversation is blocked the same way, its history still shown', async () => {
    failedList();
    renderPage();
    act(() => { settle(true); });
    await waitFor(() => expect(inputProps.current).not.toBeNull());

    expect(screen.getByTestId('project-list-error-banner')).toBeInTheDocument();
    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(inputProps.current.sendBlocked).toBe(true);

    fireEvent.click(screen.getByTestId('project-list-retry'));
    act(() => { useProjectStore.setState({ projects: [PROJECT], hasListed: true, error: null } as never); });
    await waitFor(() => expect(inputProps.current.sendReady).toBe(true));
    expect(inputProps.current.sendBlocked).toBe(false);
    expect(screen.queryByTestId('project-list-error-banner')).toBeNull();
  });
});
