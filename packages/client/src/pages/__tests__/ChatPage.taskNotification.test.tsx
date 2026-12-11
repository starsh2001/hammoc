/**
 * ChatPage — the history render gate for task notifications.
 * [Source: Story 47.4 AC2/AC5 table cell (5)/②a — QA fix 47.4-DISPLAY-001]
 *
 * The rule under test is not "which card is drawn" but "is anything drawn at
 * all": a notification carrying no `<status>` is a progress report, not a
 * completion, and the transcript must not show it.
 *
 * That claim is about the SCREEN, and the parser-layer assertions could not see
 * it — `taskStatus === undefined` and "no user-type message" were both true
 * while the message was rendering as an ASSISTANT bubble (icon, name, the
 * notification's own summary as body, timestamp, action bar), because the card
 * branch was written as "type AND status" and a false condition fell through to
 * the unconditional MessageBubble return. Nothing upstream filters it:
 * `useMessageTree` passes messages through verbatim.
 *
 * So this suite asserts at the render layer, where restoring the fall-through
 * goes red.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ChatPage } from '../ChatPage';
import { useMessageStore } from '../../stores/messageStore';
import type { HistoryMessage } from '@hammoc/shared';

// Mock Element.scrollTo (not available in jsdom)
Element.prototype.scrollTo = vi.fn();

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../utils/formatters', () => ({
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

vi.mock('../../hooks/useStreaming', () => ({ useStreaming: vi.fn() }));

const { mockNotifSessionStoreHook } = vi.hoisted(() => {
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
  return { mockNotifSessionStoreHook: Object.assign(vi.fn(() => state), { getState: () => state }) };
});
vi.mock('../../stores/sessionStore', () => ({ useSessionStore: mockNotifSessionStoreHook }));

vi.mock('../../services/socket', () => ({
  setSocketSessionRefusedHandler: vi.fn(),
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));


describe('ChatPage — task notification render gate (Story 47.4)', () => {
  // The real shape of the biggest id-less group in the corpus: a Monitor
  // progress event. It carries a <summary> (206 of 226 such records do), which
  // is what made the phantom a bubble WITH TEXT rather than an empty one.
  const PROGRESS_SUMMARY = 'MonitorProgressSentinel step docker daemon boot wait';

  const notification = (overrides: Partial<HistoryMessage>): HistoryMessage => ({
    id: 'notif-1',
    type: 'task_notification',
    content: PROGRESS_SUMMARY,
    timestamp: '2026-08-18T10:00:00Z',
    taskSummary: PROGRESS_SUMMARY,
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: null,
      currentSessionId: null,
      isLoading: false,
      error: null,
    });
  });

  const renderWith = (messages: HistoryMessage[]) => {
    const utils = render(
      <MemoryRouter initialEntries={['/project/test-project/session/fdabaf39-2eca-4d78-8e5e-86ae056d9dac']}>
        <Routes>
          <Route path="/project/:projectSlug/session/:sessionId" element={<ChatPage />} />
        </Routes>
      </MemoryRouter>,
    );
    act(() => {
      useMessageStore.setState({
        messages,
        currentProjectSlug: 'test-project',
        currentSessionId: 'fdabaf39-2eca-4d78-8e5e-86ae056d9dac',
        isLoading: false,
        isLoadingMore: false,
        error: null,
        pagination: { total: messages.length, limit: 50, offset: 0, hasMore: false },
      });
    });
    return utils;
  };

  it('AC5 (5)/②a — a status-less notification is absent from the transcript, not turned into an assistant bubble', () => {
    const { container } = renderWith([notification({ taskStatus: undefined })]);

    // The claim, asserted where it lives: nothing on screen.
    expect(screen.queryByText(new RegExp(PROGRESS_SUMMARY))).not.toBeInTheDocument();
    // …and specifically no message bubble. This is the assertion that goes red
    // if the card branch is folded back into "type AND status": the fall-through
    // produced a MessageBubble, which is the only listitem a lone history
    // message can render.
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(0);
  });

  it('AC5 (5)/②a — absence means no empty wrappers either: the dropped notification leaves no blank gap in the list', () => {
    const userMsg: HistoryMessage = {
      id: 'user-1',
      type: 'user',
      content: 'run the monitor',
      timestamp: '2026-08-18T09:59:00Z',
    };
    const { container } = renderWith([userMsg, notification({ taskStatus: undefined })]);

    // The per-message wrapper is gone entirely — not an empty <div data-message-id>.
    expect(container.querySelector('[data-message-id="notif-1"]')).toBeNull();
    // …and so is the turn-group wrapper. The history list holds ONLY turn
    // groups (MessageArea renders children into a dedicated space-y div), so
    // one visible turn must mean exactly one child: an empty sibling here is
    // the very div the space-y styling turns into a visible blank gap.
    const historyList = container.querySelector('[data-message-id="user-1"]')!
      .parentElement!.parentElement!;
    expect(historyList.children).toHaveLength(1);
  });

  it('AC5 (2)/②a — a notification WITH an unknown status still renders its card (the gate subtracts only the status-less case)', () => {
    renderWith([notification({ id: 'notif-2', taskStatus: 'killed' })]);

    // `killed` lands in the neutral bucket and the status word is interpolated
    // as-is — no new translation key, and no silent disappearance either.
    expect(screen.getByText(/killed/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(PROGRESS_SUMMARY))).toBeInTheDocument();
  });
});
