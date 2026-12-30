/**
 * ChatHeader Component Tests
 * [Source: Story 4.1 - Task 8, Story 4.7 - Task 7, Story 19.4 - Task 7]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ChatHeader } from '../ChatHeader';

// Mock useWebSocket hook
const mockConnect = vi.fn();
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: vi.fn(() => ({
    connectionStatus: 'connected',
    isConnected: true,
    isReconnecting: false,
    reconnectAttempt: 0,
    lastError: null,
    connect: mockConnect,
    disconnect: vi.fn(),
  })),
}));

// Import after mock
import { useWebSocket } from '../../hooks/useWebSocket';
import { useChatStore } from '../../stores/chatStore';

describe('ChatHeader', () => {
  const mockOnBack = vi.fn();
  const mockOnRefresh = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useChatStore.getState().setCurrentSessionProvider('claude');
  });

  const renderComponent = (props = {}) => {
    return render(
      <MemoryRouter>
        <ChatHeader
          projectSlug="test-project"
          onBack={mockOnBack}
          {...props}
        />
      </MemoryRouter>
    );
  };

  describe('rendering', () => {
    it('should render with data-testid', () => {
      renderComponent();

      expect(screen.getByTestId('chat-header')).toBeInTheDocument();
    });

    it('should render project slug as title', () => {
      renderComponent({ projectSlug: 'my-project' });

      expect(screen.getByText('my-project')).toBeInTheDocument();
    });

    it('should render default title when no project slug', () => {
      renderComponent({ projectSlug: undefined });

      expect(screen.getByText('채팅')).toBeInTheDocument();
    });

    it('should render session title when provided', () => {
      renderComponent({ sessionTitle: 'Session 1' });

      expect(screen.getByText('Session 1')).toBeInTheDocument();
    });

    it('should not render session title when not provided', () => {
      renderComponent();

      expect(screen.queryByText(/Session/)).not.toBeInTheDocument();
    });
  });

  describe('named session breadcrumb', () => {
    it('renders the session name as a breadcrumb segment while keeping the id subline', () => {
      renderComponent({ sessionTitle: 'session-abc', sessionName: '릴리즈 준비' });

      expect(screen.getByTestId('header-session-name')).toHaveTextContent('릴리즈 준비');
      expect(screen.getByText('session-abc')).toBeInTheDocument();
    });

    it('renders no breadcrumb segment when the session is unnamed', () => {
      renderComponent({ sessionTitle: 'session-abc' });

      expect(screen.queryByTestId('header-session-name')).not.toBeInTheDocument();
    });

    it('opens the rename editor when the breadcrumb name is clicked', () => {
      renderComponent({
        sessionTitle: 'session-abc',
        sessionName: '릴리즈 준비',
        onRenameSession: vi.fn(),
      });

      fireEvent.click(screen.getByTestId('header-session-name'));

      expect(screen.getByDisplayValue('릴리즈 준비')).toBeInTheDocument();
    });

    it('shows the set-name ghost segment for unnamed sessions and opens the editor on click', () => {
      renderComponent({ sessionTitle: 'session-abc', onRenameSession: vi.fn() });

      fireEvent.click(screen.getByTestId('header-session-name-add'));

      expect(screen.getByRole('textbox')).toBeInTheDocument();
    });

    it('hides the ghost segment when renaming is unavailable', () => {
      renderComponent({ sessionTitle: 'session-abc' });

      expect(screen.queryByTestId('header-session-name-add')).not.toBeInTheDocument();
    });

    it('keeps the session-id subline display-only (no rename on click)', () => {
      renderComponent({ sessionTitle: 'session-abc', onRenameSession: vi.fn() });

      fireEvent.click(screen.getByText('session-abc'));

      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('keeps the session-id subline visible while the editor is open in the breadcrumb slot', () => {
      renderComponent({ sessionTitle: 'session-abc', onRenameSession: vi.fn() });

      fireEvent.click(screen.getByTestId('header-session-name-add'));

      expect(screen.getByRole('textbox')).toBeInTheDocument();
      expect(screen.getByText('session-abc')).toBeInTheDocument();
    });
  });

  describe('back button', () => {
    it('should render back button when onBack is provided', () => {
      renderComponent();

      expect(screen.getByRole('button', { name: '세션 목록으로 돌아가기' })).toBeInTheDocument();
    });

    it('should not render back button when onBack is not provided', () => {
      renderComponent({ onBack: undefined });

      expect(screen.queryByRole('button', { name: '세션 목록으로 돌아가기' })).not.toBeInTheDocument();
    });

    it('should call onBack when back button clicked', () => {
      renderComponent();

      fireEvent.click(screen.getByRole('button', { name: '세션 목록으로 돌아가기' }));

      expect(mockOnBack).toHaveBeenCalledTimes(1);
    });
  });

  describe('new session button', () => {
    const mockOnNewSession = vi.fn();

    it('should render new session button when onNewSession is provided', () => {
      renderComponent({ onNewSession: mockOnNewSession });

      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
    });

    it('should not render new session button when onNewSession is not provided', () => {
      renderComponent();

      expect(screen.queryByRole('button', { name: '새 세션 시작' })).not.toBeInTheDocument();
    });

    it('should call onNewSession when new session button clicked', () => {
      renderComponent({ onNewSession: mockOnNewSession });

      fireEvent.click(screen.getByRole('button', { name: '새 세션 시작' }));

      expect(mockOnNewSession).toHaveBeenCalledTimes(1);
    });

    it('should have aria-label on new session button', () => {
      renderComponent({ onNewSession: mockOnNewSession });

      const button = screen.getByRole('button', { name: '새 세션 시작' });
      expect(button).toHaveAttribute('aria-label', '새 세션 시작');
    });

    it('should render Plus icon with aria-hidden', () => {
      renderComponent({ onNewSession: mockOnNewSession });

      const button = screen.getByRole('button', { name: '새 세션 시작' });
      const svg = button.querySelector('svg');
      expect(svg).toBeInTheDocument();
      expect(svg).toHaveAttribute('aria-hidden', 'true');
    });
  });

  // Panel toggle button (consolidated from 4 QuickPanelTriggers)
  describe('panel toggle button', () => {
    const mockOnTogglePanel = vi.fn();

    it('should render panel toggle button when onTogglePanel is provided', () => {
      renderComponent({ onTogglePanel: mockOnTogglePanel });

      expect(screen.getByTestId('panel-toggle-button')).toBeInTheDocument();
    });

    it('should not render panel toggle button when onTogglePanel is not provided', () => {
      renderComponent();

      expect(screen.queryByTestId('panel-toggle-button')).not.toBeInTheDocument();
    });

    it('should call onTogglePanel with "sessions" when clicked and no panel is active', () => {
      renderComponent({ onTogglePanel: mockOnTogglePanel, activePanel: null });

      fireEvent.click(screen.getByTestId('panel-toggle-button'));
      expect(mockOnTogglePanel).toHaveBeenCalledWith('sessions');
    });

    it('should call onTogglePanel with active panel type when clicked and a panel is active', () => {
      renderComponent({ onTogglePanel: mockOnTogglePanel, activePanel: 'files' });

      fireEvent.click(screen.getByTestId('panel-toggle-button'));
      expect(mockOnTogglePanel).toHaveBeenCalledWith('files');
    });

    it('should show active style when a panel is open', () => {
      renderComponent({ onTogglePanel: mockOnTogglePanel, activePanel: 'sessions' });

      const button = screen.getByTestId('panel-toggle-button');
      expect(button).toHaveAttribute('aria-pressed', 'true');
    });

    it('should not show git badge on toggle button (badge is in panel tabs)', () => {
      renderComponent({ onTogglePanel: mockOnTogglePanel, gitChangedCount: 5 });

      const button = screen.getByTestId('panel-toggle-button');
      expect(button.querySelector('span')).toBeNull();
    });
  });

  describe('refresh button', () => {
    it('should render refresh button when onRefresh is provided', () => {
      renderComponent({ onRefresh: mockOnRefresh });

      expect(screen.getByRole('button', { name: '새로고침' })).toBeInTheDocument();
    });

    it('should not render refresh button when onRefresh is not provided', () => {
      renderComponent();

      expect(screen.queryByRole('button', { name: '새로고침' })).not.toBeInTheDocument();
    });

    it('should call onRefresh when refresh button clicked', () => {
      renderComponent({ onRefresh: mockOnRefresh });

      fireEvent.click(screen.getByRole('button', { name: '새로고침' }));

      expect(mockOnRefresh).toHaveBeenCalledTimes(1);
    });

    it('should show "새로고침 중" label when isRefreshing is true', () => {
      renderComponent({ onRefresh: mockOnRefresh, isRefreshing: true });

      expect(screen.getByRole('button', { name: '새로고침 중' })).toBeInTheDocument();
    });

    it('should disable refresh button when isRefreshing is true', () => {
      renderComponent({ onRefresh: mockOnRefresh, isRefreshing: true });

      expect(screen.getByRole('button', { name: '새로고침 중' })).toBeDisabled();
    });
  });

  describe('accessibility', () => {
    it('should be rendered as header element', () => {
      renderComponent();

      const header = screen.getByTestId('chat-header');
      expect(header.tagName).toBe('HEADER');
    });

    it('should have aria-label', () => {
      renderComponent();

      expect(screen.getByTestId('chat-header')).toHaveAttribute('aria-label', '채팅 헤더');
    });

    it('should have accessible back button', () => {
      renderComponent();

      const backButton = screen.getByRole('button', { name: '세션 목록으로 돌아가기' });
      expect(backButton).toHaveAttribute('aria-label', '세션 목록으로 돌아가기');
    });
  });

  describe('dark mode', () => {
    it('should have dark mode classes', () => {
      renderComponent();

      const header = screen.getByTestId('chat-header');
      expect(header.className).toContain('dark:bg-surface-chrome');
      expect(header.className).toContain('dark:border-slate-700/50');
    });
  });

  // Story 8.5 - Agent indicator tests
  describe('agent indicator', () => {
    it('should show agent icon and role label when activeAgent is provided (AC 1, 2)', () => {
      renderComponent({
        sessionTitle: 'test-session',
        activeAgent: { name: 'Bob', command: '/BMad:agents:pm', icon: '📋' },
        isBmadProject: true,
      });

      const indicator = screen.getByTestId('agent-indicator');
      expect(indicator).toBeInTheDocument();
      expect(indicator).toHaveTextContent('📋');
      expect(indicator).toHaveTextContent('PM');
    });

    it('should show "Claude" when activeAgent is null and isBmadProject is true (AC 3)', () => {
      renderComponent({
        sessionTitle: 'test-session',
        activeAgent: null,
        isBmadProject: true,
      });

      const indicator = screen.getByTestId('agent-indicator');
      expect(indicator).toHaveTextContent('Claude');
    });

    it('should show "Codex" as the no-agent fallback when the session engine is codex (Story 41.4)', () => {
      useChatStore.getState().setCurrentSessionProvider('codex');
      renderComponent({
        sessionTitle: 'test-session',
        activeAgent: null,
        isBmadProject: true,
      });

      const indicator = screen.getByTestId('agent-indicator');
      expect(indicator).toHaveTextContent('Codex');
    });
  });

  // Codex unborn placeholder id masking — claude keeps its preallocated id,
  // codex discards it at birth (threadId is codex-minted), so the unborn id
  // must not be shown as if it were permanent.
  describe('session id pending (codex unborn)', () => {
    it('should show the pending label instead of the placeholder id when sessionIdPending', () => {
      renderComponent({
        sessionTitle: '87f3fa43-ea1d-40f9-9389-7891c9d42dd5',
        sessionIdPending: true,
      });

      expect(screen.getByTestId('session-id-pending')).toBeInTheDocument();
      expect(screen.queryByText('87f3fa43-ea1d-40f9-9389-7891c9d42dd5')).not.toBeInTheDocument();
    });

    it('should show the session id normally when sessionIdPending is false', () => {
      renderComponent({
        sessionTitle: '87f3fa43-ea1d-40f9-9389-7891c9d42dd5',
        sessionIdPending: false,
      });

      expect(screen.queryByTestId('session-id-pending')).not.toBeInTheDocument();
      expect(screen.getByText('87f3fa43-ea1d-40f9-9389-7891c9d42dd5')).toBeInTheDocument();
    });

    it('should not show indicator when isBmadProject is false', () => {
      renderComponent({
        sessionTitle: 'test-session',
        activeAgent: { name: 'Bob', command: '/BMad:agents:pm', icon: '📋' },
        isBmadProject: false,
      });

      expect(screen.queryByTestId('agent-indicator')).not.toBeInTheDocument();
    });

    it('should call onAgentIndicatorClick when clicked (AC 4)', () => {
      const mockOnAgentIndicatorClick = vi.fn();
      renderComponent({
        sessionTitle: 'test-session',
        activeAgent: { name: 'Bob', command: '/BMad:agents:pm', icon: '📋' },
        isBmadProject: true,
        onAgentIndicatorClick: mockOnAgentIndicatorClick,
      });

      fireEvent.click(screen.getByTestId('agent-indicator'));
      expect(mockOnAgentIndicatorClick).toHaveBeenCalledTimes(1);
    });

    it('should call onAgentIndicatorClick on Enter/Space key (keyboard accessibility)', () => {
      const mockOnAgentIndicatorClick = vi.fn();
      renderComponent({
        sessionTitle: 'test-session',
        activeAgent: { name: 'Bob', command: '/BMad:agents:pm', icon: '📋' },
        isBmadProject: true,
        onAgentIndicatorClick: mockOnAgentIndicatorClick,
      });

      const indicator = screen.getByTestId('agent-indicator');
      fireEvent.keyDown(indicator, { key: 'Enter' });
      expect(mockOnAgentIndicatorClick).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(indicator, { key: ' ' });
      expect(mockOnAgentIndicatorClick).toHaveBeenCalledTimes(2);
    });
  });


  // BS-21: session-scoped schedule entry — the callback IS the gate (the page
  // withholds it for an unborn session; the header renders nothing without it).
  describe('schedule prompt entry (BS-21)', () => {
    it('renders the schedule button when onSchedulePrompt is provided and calls it on click', () => {
      const onSchedulePrompt = vi.fn();
      renderComponent({ onSchedulePrompt });

      const button = screen.getByTestId('header-schedule-button');
      expect(button).toHaveAttribute('aria-label', '이 세션에 예약');

      fireEvent.click(button);
      expect(onSchedulePrompt).toHaveBeenCalledTimes(1);
    });

    it('renders no schedule entry when the callback is absent', () => {
      renderComponent();

      expect(screen.queryByTestId('header-schedule-button')).not.toBeInTheDocument();
    });
  });

  // Story 60.1: the page passes onOpenNote only in the representative's residence.
  describe('representative note entry (Story 60.1)', () => {
    it('renders the note button when onOpenNote is provided and calls it on click', () => {
      const onOpenNote = vi.fn();
      renderComponent({ onOpenNote, assistantName: 'Hami' });

      const button = screen.getByTestId('header-representative-note-button');
      expect(button).toHaveAttribute('aria-label', 'Hami 노트');

      fireEvent.click(button);
      expect(onOpenNote).toHaveBeenCalledTimes(1);
    });

    it('renders no note entry in other projects (callback absent)', () => {
      renderComponent();

      expect(screen.queryByTestId('header-representative-note-button')).not.toBeInTheDocument();
    });
  });

  describe('Hami header (BS-47)', () => {
    const hamiProps = {
      assistantName: 'Hami',
      onNewSession: vi.fn(),
      onOpenNote: vi.fn(),
      onTogglePanel: vi.fn(),
      onToggleIntermediateSteps: vi.fn(),
      onRefresh: vi.fn(),
      onExport: vi.fn(),
      onSchedulePrompt: vi.fn(),
      hasBranches: true,
    };

    it('keeps five inline buttons and moves the rest (refresh, export, schedule, branches, Narrow/Wide) into ⋮', () => {
      renderComponent(hamiProps);
      expect(screen.getByRole('button', { name: '새 세션 시작' })).toBeInTheDocument();
      expect(screen.getByTestId('header-representative-note-button')).toBeInTheDocument();
      expect(screen.getByTestId('panel-toggle-button')).toHaveAccessibleName('지난 대화');
      expect(screen.getByTestId('header-hide-steps-button')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '설정' })).toBeInTheDocument();
      expect(screen.queryByTestId('header-schedule-button')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '내보내기' })).not.toBeInTheDocument();

      const desktopMenu = screen.getByTestId('header-desktop-overflow');
      fireEvent.click(within(desktopMenu).getByRole('button', { name: '더보기 메뉴' }));
      expect(within(desktopMenu).getByTestId('header-menu-layout')).toBeInTheDocument();
      expect(within(desktopMenu).getByTestId('header-menu-schedule')).toBeInTheDocument();
      expect(within(desktopMenu).queryByTestId('header-menu-representative-note')).not.toBeInTheDocument();
    });

    it('draws the cyan line under it; an ordinary header has none', () => {
      const { unmount } = renderComponent(hamiProps);
      expect(screen.getByTestId('hami-line')).toBeInTheDocument();
      unmount();
      renderComponent({ onNewSession: vi.fn() });
      expect(screen.queryByTestId('hami-line')).not.toBeInTheDocument();
      expect(screen.queryByTestId('header-desktop-overflow')).not.toBeInTheDocument();
    });
  });

  describe('assistant display (BS-45)', () => {
    it('shows the assistant name and tagline instead of the folder name and session id', () => {
      renderComponent({ projectSlug: '/home/me/.hammoc/representative', sessionTitle: 'session-123', assistantName: '준' });

      const title = screen.getByRole('heading', { level: 1 });
      expect(title).toHaveTextContent('준');
      expect(title).not.toHaveTextContent('representative');
      expect(title).not.toHaveAttribute('title');
      expect(screen.getByTestId('header-assistant-tagline')).toHaveTextContent('Hammoc 비서 · Claude');
      expect(screen.queryByText('session-123')).not.toBeInTheDocument();
    });

    it('keeps the folder name and session id for an ordinary project', () => {
      renderComponent({ projectSlug: '/repo/my-app', sessionTitle: 'session-123' });

      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('my-app');
      expect(screen.getByText('session-123')).toBeInTheDocument();
      expect(screen.queryByTestId('header-assistant-tagline')).not.toBeInTheDocument();
    });
  });

  describe('hide intermediate steps toggle', () => {
    it('renders a pressed-state toggle that calls the handler', () => {
      const onToggleIntermediateSteps = vi.fn();
      renderComponent({ onToggleIntermediateSteps });

      const button = screen.getByTestId('header-hide-steps-button');
      expect(button).toHaveAttribute('aria-label', '중간 과정 숨기기');
      expect(button).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(button);
      expect(onToggleIntermediateSteps).toHaveBeenCalledTimes(1);
    });

    it('shows the pressed state while steps are hidden', () => {
      renderComponent({ onToggleIntermediateSteps: vi.fn(), intermediateStepsHidden: true });

      expect(screen.getByTestId('header-hide-steps-button')).toHaveAttribute('aria-pressed', 'true');
    });

    it('renders no toggle when the handler is absent', () => {
      renderComponent();

      expect(screen.queryByTestId('header-hide-steps-button')).not.toBeInTheDocument();
    });
  });

  // Story 4.7 - Task 7: Connection status display tests
  describe('connection status', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should render ConnectionStatusIndicator', () => {
      renderComponent();

      expect(screen.getByTestId('connection-status-indicator')).toBeInTheDocument();
    });

    it('should display green icon for connected status', () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'connected',
        isConnected: true,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: mockConnect,
        disconnect: vi.fn(),
      });

      const { container } = renderComponent();

      const svgIcon = container.querySelector('[data-testid="connection-status-indicator"] svg');
      expect(svgIcon?.getAttribute('class')).toContain('text-green-500');
    });

    it('should display red icon for disconnected status', () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: 'Connection failed',
        connect: mockConnect,
        disconnect: vi.fn(),
      });

      const { container } = renderComponent();

      const svgIcon = container.querySelector('[data-testid="connection-status-indicator"] svg');
      expect(svgIcon?.getAttribute('class')).toContain('text-red-500');
    });

    it('should display yellow spinning icon for reconnecting status', () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'reconnecting',
        isConnected: false,
        isReconnecting: true,
        reconnectAttempt: 2,
        lastError: null,
        connect: mockConnect,
        disconnect: vi.fn(),
      });

      const { container } = renderComponent();

      const svgIcon = container.querySelector('[data-testid="connection-status-indicator"] svg');
      expect(svgIcon?.getAttribute('class')).toContain('text-yellow-500');
      expect(svgIcon?.getAttribute('class')).toContain('animate-spin');
    });

    it('should call connect when reconnect button is clicked', () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: 'Connection failed',
        connect: mockConnect,
        disconnect: vi.fn(),
      });

      renderComponent();

      const reconnectButton = screen.getByRole('button', { name: /서버에 다시 연결 시도/i });
      fireEvent.click(reconnectButton);

      expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    it('should show error message in tooltip when lastError is present', () => {
      const errorMessage = 'Connection timeout';
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: errorMessage,
        connect: mockConnect,
        disconnect: vi.fn(),
      });

      renderComponent();

      const statusIndicator = screen.getByTestId('connection-status-indicator');
      expect(statusIndicator).toHaveAttribute('title', errorMessage);
    });

    // RU-13.6 verify7 new-C: the API health probe watches the Claude API only.
    describe('Claude API health', () => {
      beforeEach(() => {
        vi.mocked(useWebSocket).mockReturnValue({
          connectionStatus: 'connected',
          isConnected: true,
          isReconnecting: false,
          reconnectAttempt: 0,
          lastError: null,
          connect: mockConnect,
          disconnect: vi.fn(),
        });
        useChatStore.getState().setApiHealth({ healthy: false, lastCheckedAt: new Date().toISOString() });
      });

      afterEach(() => {
        useChatStore.setState({ apiHealth: null });
      });

      it('marks a Claude conversation when the Claude API is unreachable', () => {
        renderComponent();
        expect(screen.getByTestId('connection-status-indicator')).toHaveAttribute('aria-label', '연결 상태: 서버 연결됨, API 사용 불가');
      });

      it('keeps a Codex conversation "connected" — a Claude outage says nothing about it', () => {
        useChatStore.getState().setCurrentSessionProvider('codex');
        renderComponent();
        expect(screen.getByTestId('connection-status-indicator')).toHaveAttribute('aria-label', 'WebSocket 연결 상태: 연결됨');
      });
    });

    it('should have proper accessibility attributes on connection status', () => {
      renderComponent();

      const statusIndicator = screen.getByTestId('connection-status-indicator');
      expect(statusIndicator).toHaveAttribute('role', 'status');
      expect(statusIndicator).toHaveAttribute('aria-live', 'polite');
    });
  });

  // RU-03.2.1 v2 verify25 #31: the header sits in the chat column, which a sidebar quick
  // panel narrows below the viewport. Wide vs narrow is the header's own width — a
  // container query — not the viewport's (`md:`), or the wide row (logo text, desktop
  // buttons, "+ name") overflows a narrowed column onto the connection icon. jsdom
  // computes no container queries, so the switch is read off the classes.
  describe('wide vs narrow follows the header width', () => {
    const allClassTokens = (root: Element) =>
      [root, ...Array.from(root.querySelectorAll('*'))].flatMap((el) => (el.getAttribute('class') ?? '').split(/\s+/));

    it.each([
      ['an unnamed conversation', {}],
      ['the name being edited', { editing: true }],
      ['a Hami conversation', { assistantName: 'Hami' }],
    ])('%s: the header is the query container and nothing in it switches on the viewport', (_label, opts: { editing?: boolean; assistantName?: string }) => {
      renderComponent({
        sessionTitle: 'abc-123',
        onRenameSession: vi.fn(),
        onNewSession: vi.fn(),
        onTogglePanel: vi.fn(),
        onRefresh: vi.fn(),
        onExport: vi.fn(),
        onSchedulePrompt: vi.fn(),
        onOpenNote: vi.fn(),
        assistantName: opts.assistantName,
      });
      if (opts.editing) fireEvent.click(screen.getByTestId('header-session-name-add'));
      const header = screen.getByTestId('chat-header');
      expect(header.className.split(/\s+/)).toContain('@container');
      const tokens = allClassTokens(header);
      expect(tokens.filter((tok) => /^md:/.test(tok))).toEqual([]);
      expect(tokens.some((tok) => tok.startsWith('@3xl:'))).toBe(true);
    });

    it('the logo and the "+ name" label switch with the header', () => {
      renderComponent({ sessionTitle: 'abc-123', onRenameSession: vi.fn() });
      const [desktopLogo, mobileLogo] = Array.from(screen.getByTestId('brand-logo').querySelectorAll('img'));
      expect(desktopLogo.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', '@3xl:block!']));
      expect(mobileLogo.className.split(/\s+/)).toContain('@3xl:hidden');
      const label = screen.getByTestId('header-session-name-add').querySelector('span')!;
      expect(label.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', '@3xl:inline!']));
    });
  });
  describe('branch viewer button (RU-03.2.1 v2 #35)', () => {
    // The exit handler takes an optional 'skip the latest-branch request' option.
    // Wired straight into onClick, the click event landed in that slot and read
    // as 'skip' — the screen stayed on the old branch the viewer had shown.
    it('calls the exit handler with no arguments, so the click event is never read as an option', () => {
      const onExitBranchViewer = vi.fn();
      renderComponent({ hasBranches: true, isBranchViewerMode: true, onExitBranchViewer, onEnterBranchViewer: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: '분기 뷰어 종료' }));
      expect(onExitBranchViewer).toHaveBeenCalledTimes(1);
      expect(onExitBranchViewer.mock.calls[0]).toEqual([]);
    });

    it('calls the enter handler with no arguments', () => {
      const onEnterBranchViewer = vi.fn();
      renderComponent({ hasBranches: true, isBranchViewerMode: false, onEnterBranchViewer, onExitBranchViewer: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: '분기 기록 보기' }));
      expect(onEnterBranchViewer.mock.calls[0]).toEqual([]);
    });
  });

  describe('engine menu (ISSUE-192)', () => {
    it('gives the wide header a ⋮ holding the engine items only when the page passes them', () => {
      const onReloadMcp = vi.fn();
      const { unmount } = renderComponent({ onReloadMcp, onRestartEngine: vi.fn() });
      const menu = screen.getByTestId('header-desktop-engine-menu');
      fireEvent.click(within(menu).getByRole('button', { name: '더보기 메뉴' }));
      fireEvent.click(within(menu).getByTestId('header-menu-reload-mcp'));
      expect(onReloadMcp).toHaveBeenCalledTimes(1);
      unmount();
      renderComponent({ onNewSession: vi.fn() });
      expect(screen.queryByTestId('header-desktop-engine-menu')).not.toBeInTheDocument();
    });
  });
});
