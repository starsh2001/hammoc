/**
 * ChatInput Component Tests
 * [Source: Story 4.2 - Task 8.1, Story 4.7 - Task 8, Story 5.1 - Task 4]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatInput } from '../ChatInput';
import type { SlashCommand, StarCommand } from '@hammoc/shared';

// Mock useWebSocket hook
vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: vi.fn(() => ({
    connectionStatus: 'connected',
    isConnected: true,
    isReconnecting: false,
    reconnectAttempt: 0,
    lastError: null,
    connect: vi.fn(),
    disconnect: vi.fn(),
  })),
}));

// Mock useIsMobile for BmadAgentButton (Story 8.3)
vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

// Story 41.4: CodexModelSelector fetches /codex-models on mount — stub the api
// client so the codex accessory-row tests stay network-free (the endpoint
// behavior is covered by the server's codexCliService/cliController tests).
vi.mock('../../services/api/client', () => ({
  // `patch` is reached by the preferences store's debounced flush: picking a
  // codex policy in the input row now remembers it as the 'latest' restore
  // source, and that write fires after the test body has returned. The resolved
  // value lives in the vi.fn CONSTRUCTOR implementation (not mockResolvedValue)
  // so the restoreAllMocks() calls in this file cannot strip it — a flush timer
  // landing after a restore used to hit `undefined.catch` as an unhandled error.
  api: { get: vi.fn(), patch: vi.fn(async () => ({})) },
}));

// Import after mock
import { useWebSocket } from '../../hooks/useWebSocket';
import { useChatStore } from '../../stores/chatStore';
import { PERMISSION_CYCLE } from '../PermissionModeSelector';
import { api } from '../../services/api/client';
import { IMAGE_CONSTRAINTS, ATTACHMENT_ACCEPT_STRING, DEFAULT_CODEX_APPROVAL_POLICY } from '@hammoc/shared';

const mockCommands: SlashCommand[] = [
  {
    command: '/BMad:agents:pm',
    name: 'PM (Product Manager)',
    description: 'Product Manager',
    category: 'agent',
    icon: '\uD83D\uDCCB',
  },
  {
    command: '/BMad:agents:sm',
    name: 'SM (Scrum Master)',
    description: 'Scrum Master',
    category: 'agent',
    icon: '\uD83C\uDFC3',
  },
  {
    command: '/BMad:tasks:create-doc',
    name: 'create-doc',
    description: 'Create document task',
    category: 'task',
  },
];

describe('ChatInput', () => {
  const mockOnSend = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks only clears call records — a mockReturnValue set by one test survives
    // into every later test. Re-pin the connected default here so the connection-warning
    // tests (which flip it to disconnected) cannot leak that state file-wide.
    vi.mocked(useWebSocket).mockReturnValue({
      connectionStatus: 'connected',
      isConnected: true,
      isReconnecting: false,
      reconnectAttempt: 0,
      lastError: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    });
  });

  describe('rendering', () => {
    it('renders textarea and send button', () => {
      render(<ChatInput onSend={mockOnSend} />);

      expect(screen.getByRole('textbox')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /전송/i })).toBeInTheDocument();
    });

    it('shows default placeholder text', () => {
      render(<ChatInput onSend={mockOnSend} />);

      expect(screen.getByPlaceholderText('메시지를 입력하세요...')).toBeInTheDocument();
    });

    it('shows custom placeholder when provided', () => {
      render(<ChatInput onSend={mockOnSend} placeholder="응답 중..." />);

      expect(screen.getByPlaceholderText('응답 중...')).toBeInTheDocument();
    });
  });

  describe('text input', () => {
    it('updates content on typing', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Hello Claude');

      expect(textarea).toHaveValue('Hello Claude');
    });
  });

  describe('message sending', () => {
    it('sends message on Enter key', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Hello Claude');
      await user.keyboard('{Enter}');

      expect(mockOnSend).toHaveBeenCalledWith('Hello Claude', undefined);
      expect(textarea).toHaveValue('');
    });

    it('sends message on button click', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Hello Claude');

      const sendButton = screen.getByRole('button', { name: /전송/i });
      await user.click(sendButton);

      expect(mockOnSend).toHaveBeenCalledWith('Hello Claude', undefined);
      expect(textarea).toHaveValue('');
    });

    it('trims whitespace before sending', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '  Hello Claude  ');
      await user.keyboard('{Enter}');

      expect(mockOnSend).toHaveBeenCalledWith('Hello Claude', undefined);
    });
  });

  describe('newline handling', () => {
    it('adds newline on Shift+Enter', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Line 1');
      await user.keyboard('{Shift>}{Enter}{/Shift}');
      await user.type(textarea, 'Line 2');

      expect(textarea).toHaveValue('Line 1\nLine 2');
      expect(mockOnSend).not.toHaveBeenCalled();
    });
  });

  describe('empty message prevention', () => {
    it('prevents empty message submission', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      // Try to send without typing anything
      await user.keyboard('{Enter}');

      expect(mockOnSend).not.toHaveBeenCalled();
    });

    it('prevents whitespace-only message submission', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '   ');
      await user.keyboard('{Enter}');

      expect(mockOnSend).not.toHaveBeenCalled();
    });

    it('disables send button when empty', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const sendButton = screen.getByRole('button', { name: /전송/i });
      expect(sendButton).toBeDisabled();
    });

    it('enables send button when content exists', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Hello');

      const sendButton = screen.getByRole('button', { name: /전송/i });
      expect(sendButton).not.toBeDisabled();
    });
  });

  describe('IME composition handling', () => {
    // Note: IME composition tests use fireEvent because userEvent cannot simulate
    // the isComposing state. We set isComposing directly on the event object
    // since fireEvent merges these properties into the synthetic event.
    it('ignores Enter key during IME composition (Korean input)', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');

      // Simulate typing Korean text with IME
      fireEvent.change(textarea, { target: { value: '안녕' } });

      // Simulate Enter key during IME composition
      // Set isComposing directly on the event (KeyboardEvent property)
      fireEvent.keyDown(textarea, {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
      });

      // Should NOT send message while composing
      expect(mockOnSend).not.toHaveBeenCalled();
      expect(textarea).toHaveValue('안녕');
    });

    it('sends message after IME composition ends', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');

      // Simulate typing Korean text
      fireEvent.change(textarea, { target: { value: '안녕' } });

      // After composition ends, Enter should send
      fireEvent.keyDown(textarea, {
        key: 'Enter',
        code: 'Enter',
        isComposing: false,
      });

      expect(mockOnSend).toHaveBeenCalledWith('안녕', undefined);
    });
  });

  describe('auto height adjustment', () => {
    it('textarea has minHeight and maxHeight styles', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      // Inline style sets minHeight: 22px, maxHeight: 120px
      expect(textarea).toHaveStyle({ minHeight: '22px', maxHeight: '120px' });
    });

    it('has resize-none class to prevent manual resize', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      expect(textarea.className).toContain('resize-none');
    });
  });

  describe('accessibility', () => {
    it('has aria-label on textarea', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      expect(textarea).toHaveAttribute('aria-label', '메시지 입력');
    });

    it('has aria-describedby pointing to hint', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      expect(textarea).toHaveAttribute('aria-describedby', 'input-hint');
    });

    it('has hidden hint text for screen readers', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const hint = document.getElementById('input-hint');
      expect(hint).toBeInTheDocument();
      expect(hint).toHaveTextContent('Enter로 전송, Shift+Enter로 줄바꿈');
      expect(hint).toHaveClass('sr-only');
    });

    it('send button has aria-label', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const button = screen.getByRole('button', { name: /전송/i });
      expect(button).toHaveAttribute('aria-label', '전송');
    });
  });

  describe('dark mode styles', () => {
    it('textarea has dark mode classes', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      expect(textarea.className).toContain('bg-transparent');
      expect(textarea.className).toContain('dark:text-gray-100');
      expect(textarea.className).toContain('dark:placeholder-gray-400');
    });

    it('button has dark mode classes', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const button = screen.getByRole('button', { name: /전송/i });
      // Default mode (without permissionMode) uses orange color scheme
      expect(button.className).toContain('dark:bg-orange-500');
    });
  });

  // Story 4.7 - Task 8: Connection warning tests
  describe('connection warning', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    });

    it('shows warning when trying to send message while disconnected', async () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: 'Connection failed',
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });

      expect(screen.getByRole('button', { name: /전송/i })).toBeDisabled();
      // The send button is hard-disabled while disconnected — the desktop Enter path is
      // the only remaining way to ATTEMPT a send, which is what surfaces the warning.
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(screen.getByTestId('connection-warning')).toBeInTheDocument();
      expect(screen.getByText('서버와 연결이 끊어졌습니다. 재연결 후 다시 시도해주세요.')).toBeInTheDocument();
    });

    it('does not send message when disconnected', async () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).not.toHaveBeenCalled();
      // Message should remain in textarea
      expect(textarea).toHaveValue('Hello');
    });

    it('sends message normally when connected', async () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'connected',
        isConnected: true,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).toHaveBeenCalledWith('Hello', undefined);
      expect(screen.queryByTestId('connection-warning')).not.toBeInTheDocument();
    });

    it('warning disappears after 3 seconds', async () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });

      // The send button is hard-disabled while disconnected — the desktop Enter path is
      // the only remaining way to ATTEMPT a send, which is what surfaces the warning.
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(screen.getByTestId('connection-warning')).toBeInTheDocument();

      // Fast-forward 3 seconds
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(screen.queryByTestId('connection-warning')).not.toBeInTheDocument();
    });

    it('warning has correct accessibility attributes', async () => {
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });

      // The send button is hard-disabled while disconnected — the desktop Enter path is
      // the only remaining way to ATTEMPT a send, which is what surfaces the warning.
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      const warning = screen.getByTestId('connection-warning');
      expect(warning).toHaveAttribute('role', 'alert');
      expect(warning).toHaveAttribute('aria-live', 'assertive');
    });

    it('warning disappears when connection is restored', async () => {
      const mockUseWebSocket = vi.mocked(useWebSocket);
      mockUseWebSocket.mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      const { rerender } = render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });

      // The send button is hard-disabled while disconnected — the desktop Enter path is
      // the only remaining way to ATTEMPT a send, which is what surfaces the warning.
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(screen.getByTestId('connection-warning')).toBeInTheDocument();

      // Simulate connection restored
      mockUseWebSocket.mockReturnValue({
        connectionStatus: 'connected',
        isConnected: true,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });

      rerender(<ChatInput onSend={mockOnSend} />);

      expect(screen.queryByTestId('connection-warning')).not.toBeInTheDocument();
    });
  });

  // Story 5.1 - Task 4: Slash command autocomplete tests
  describe('slash command autocomplete', () => {
    it('shows CommandPalette when "/" is typed', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    });

    it('does not show CommandPalette without "/"', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'hello' } });

      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    it('does not show CommandPalette when no commands provided', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    it('filters commands as user types', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/pm' } });

      expect(screen.getByText('/BMad:agents:pm')).toBeInTheDocument();
      expect(screen.queryByText('/BMad:agents:sm')).not.toBeInTheDocument();
    });

    it('inserts full command on Enter when palette is open', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      // Press Enter to select first command
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(textarea).toHaveValue('/BMad:agents:pm ');
      expect(mockOnSend).not.toHaveBeenCalled();
    });

    it('inserts full command on Tab when palette is open', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      // Press Tab to select first command
      fireEvent.keyDown(textarea, { key: 'Tab', code: 'Tab' });

      expect(textarea).toHaveValue('/BMad:agents:pm ');
    });

    it('closes palette on Escape', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      expect(screen.getByTestId('command-palette')).toBeInTheDocument();

      fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' });

      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    it('navigates down with ArrowDown', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      // First item is selected by default
      const options = screen.getAllByRole('option');
      expect(options[0]).toHaveAttribute('aria-selected', 'true');

      // Navigate down
      fireEvent.keyDown(textarea, { key: 'ArrowDown', code: 'ArrowDown' });

      const optionsAfter = screen.getAllByRole('option');
      expect(optionsAfter[1]).toHaveAttribute('aria-selected', 'true');
    });

    it('navigates up with ArrowUp', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      // Navigate up from first item wraps to last
      fireEvent.keyDown(textarea, { key: 'ArrowUp', code: 'ArrowUp' });

      const options = screen.getAllByRole('option');
      expect(options[options.length - 1]).toHaveAttribute('aria-selected', 'true');
    });

    it('sends message on Enter when palette is closed', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Hello' } });

      // Palette not shown (no "/"), Enter should send
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).toHaveBeenCalledWith('Hello', undefined);
    });

    it('sets aria-expanded based on palette visibility', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');

      // Initially no aria-expanded (not in combobox mode)
      expect(textarea).not.toHaveAttribute('aria-expanded');

      // Show palette - becomes combobox
      fireEvent.change(textarea, { target: { value: '/' } });
      const combobox = screen.getByRole('combobox');
      expect(combobox).toHaveAttribute('aria-expanded', 'true');

      // Hide palette - reverts to textbox
      fireEvent.change(textarea, { target: { value: '' } });
      expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-expanded');
    });

    it('selects command on click in palette', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      fireEvent.click(screen.getByText('/BMad:tasks:create-doc'));

      expect(textarea).toHaveValue('/BMad:tasks:create-doc ');
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });
  });

  // Story 8.3 - Agent select pass-through
  describe('BMad agent select pass-through', () => {
    it('calls onAgentSelect without modifying textarea content', () => {
      const mockOnAgentSelect = vi.fn();

      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          isBmadProject
          onAgentSelect={mockOnAgentSelect}
        />
      );

      // Verify textarea is initially empty
      const textarea = screen.getByRole('textbox');
      expect(textarea).toHaveValue('');

      // Open agent popup
      const agentButton = screen.getByTestId('bmad-agent-button');
      fireEvent.click(agentButton);

      // Click an agent
      const agentItem = screen.getByTestId('bmad-agent-item-0');
      fireEvent.click(agentItem);

      // onAgentSelect should be called with the command
      expect(mockOnAgentSelect).toHaveBeenCalledWith('/BMad:agents:pm');
      // Textarea should NOT have the command inserted (pass-through only)
      expect(textarea).toHaveValue('');
    });
  });

  // Story 5.4 - Task 4: Abort button toggle tests
  describe('abort button', () => {
    const mockOnAbort = vi.fn();

    beforeEach(() => {
      mockOnAbort.mockClear();
    });

    it('renders abort button (Square icon) when isStreaming and onAbort provided', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} />);

      const abortButton = screen.getByRole('button', { name: /중단/i });
      expect(abortButton).toBeInTheDocument();
      // Send button should NOT be present
      expect(screen.queryByRole('button', { name: /전송/i })).not.toBeInTheDocument();
    });

    it('renders send button when not streaming', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming={false} onAbort={mockOnAbort} />);

      expect(screen.getByRole('button', { name: /전송/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /중단/i })).not.toBeInTheDocument();
    });

    it('calls onAbort when abort button is clicked', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} />);

      const abortButton = screen.getByRole('button', { name: /중단/i });
      fireEvent.click(abortButton);

      expect(mockOnAbort).toHaveBeenCalledTimes(1);
    });

    it('abort button has aria-label="중단"', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} />);

      const abortButton = screen.getByRole('button', { name: /중단/i });
      expect(abortButton).toHaveAttribute('aria-label', '중단');
    });

    it('abort button has red background styles', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} />);

      const abortButton = screen.getByRole('button', { name: /중단/i });
      expect(abortButton.className).toContain('bg-red-600');
      expect(abortButton.className).toContain('hover:bg-red-700');
    });

    it('shows send button when isStreaming but onAbort is not provided', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming />);

      expect(screen.getByRole('button', { name: /전송/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /중단/i })).not.toBeInTheDocument();
    });
  });

  describe('mid-turn steering (canSteer)', () => {
    const mockOnAbort = vi.fn();
    const steerLabel = /진행 중인 턴에 끼어들기/i;

    beforeEach(() => {
      mockOnAbort.mockClear();
    });

    it('keeps the stop button while the input is empty', () => {
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer />);

      expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: steerLabel })).not.toBeInTheDocument();
    });

    it('morphs the stop button into a steer-send button once text is typed', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer />);

      await user.type(screen.getByRole('textbox'), '방향 바꿔줘');

      expect(screen.getByRole('button', { name: steerLabel })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /중단/i })).not.toBeInTheDocument();
    });

    it('uses a distinct icon from the ordinary send button', async () => {
      const user = userEvent.setup();
      const { unmount } = render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer />);
      await user.type(screen.getByRole('textbox'), '방향 바꿔줘');
      const steerIcon = screen.getByRole('button', { name: steerLabel }).querySelector('svg')?.getAttribute('class');
      unmount();

      render(<ChatInput onSend={mockOnSend} isStreaming={false} />);
      await user.type(screen.getByRole('textbox'), '평범한 전송');
      const sendIcon = screen.getByRole('button', { name: /전송/i }).querySelector('svg')?.getAttribute('class');

      expect(steerIcon).toBeTruthy();
      expect(sendIcon).toBeTruthy();
      // Up-arrow (push into the running turn) vs paper plane (open a new turn).
      expect(steerIcon).not.toBe(sendIcon);
      expect(steerIcon).toContain('arrow-up');
      expect(sendIcon).toContain('send');
    });

    it('submits the steer through onSend (button click and Enter)', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '방향 바꿔줘');
      await user.click(screen.getByRole('button', { name: steerLabel }));
      expect(mockOnSend).toHaveBeenCalledWith('방향 바꿔줘', undefined);
      expect(textarea).toHaveValue('');

      await user.type(textarea, '테스트도 실행해');
      await user.keyboard('{Enter}');
      expect(mockOnSend).toHaveBeenCalledWith('테스트도 실행해', undefined);
    });

    it('keeps the old hard block when the engine cannot steer', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer={false} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '이건 막혀야 함');
      await user.keyboard('{Enter}');

      expect(mockOnSend).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
    });

    it('does not morph the button in chain mode (chain add keeps priority)', async () => {
      const user = userEvent.setup();
      render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer chainMode />);

      await user.type(screen.getByRole('textbox'), '체인으로 가야 함');

      expect(screen.queryByRole('button', { name: steerLabel })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /체인에 추가/i })).toBeInTheDocument();
    });

    // RU-03.3 v2 #38: chain mode keeps the same slot rule as chain off — something
    // to add makes the chain-add button, an empty input keeps the stop button.
    describe('stop button in chain mode', () => {
      it('shows the stop button on an empty input and aborts on click', async () => {
        const user = userEvent.setup();
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer chainMode />);

        expect(screen.queryByRole('button', { name: /체인에 추가/i })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /중단/i }));
        expect(mockOnAbort).toHaveBeenCalledTimes(1);
      });

      it('turns into chain add when text is typed, and back to stop when cleared', async () => {
        const user = userEvent.setup();
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer chainMode />);

        const textarea = screen.getByRole('textbox');
        await user.type(textarea, '다음 지시');
        expect(screen.getByRole('button', { name: /체인에 추가/i })).not.toBeDisabled();
        expect(screen.queryByRole('button', { name: /중단/i })).not.toBeInTheDocument();

        await user.clear(textarea);
        expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
      });

      it('turns into chain add when only an attachment is staged', async () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer chainMode />);
        const file = new File([new Uint8Array(16)], 'shot.png', { type: 'image/png' });
        fireEvent.change(screen.getByTestId('file-input'), { target: { files: [file] } });
        await screen.findByRole('button', { name: /첨부 제거/ });

        expect(screen.getByRole('button', { name: /체인에 추가/i })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /중단/i })).not.toBeInTheDocument();
      });

      it('shows the stop button on an empty input even when the chain is full', () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer chainMode chainCount={10} chainMax={10} />);
        expect(screen.getByRole('button', { name: /중단/i })).toBeInTheDocument();
      });
    });

    // RU-03.3 v2 #23: the empty input tells a steerable stream apart — the same
    // verdict as the submit gate, so the hint never promises a send it refuses.
    describe('placeholder while streaming', () => {
      const pageHint = '응답 중...';
      const steerHint = '응답 중에도 메시지를 보내면 지금 턴에 반영됩니다...';

      it('shows the steer hint instead of the page hint when a send would steer', () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer placeholder={pageHint} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', steerHint);
      });

      it('keeps the page hint when the engine cannot steer', () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer={false} placeholder={pageHint} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', pageHint);
      });

      it('keeps the chain hint in chain mode', () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer chainMode placeholder={pageHint} />);
        const placeholder = screen.getByRole('textbox').getAttribute('placeholder');
        expect(placeholder).not.toBe(steerHint);
        expect(placeholder).not.toBe(pageHint);
      });

      it('keeps the lock hint when the session is locked', () => {
        useChatStore.setState({ isSessionLocked: true });
        try {
          render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer placeholder={pageHint} />);
          expect(screen.getByRole('textbox').getAttribute('placeholder')).not.toBe(steerHint);
        } finally {
          useChatStore.setState({ isSessionLocked: false });
        }
      });

      it('keeps the page hint on a disabled branch (every send is refused there)', () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer actionsDisabled placeholder={pageHint} />);
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', pageHint);
      });

      it('keeps the page hint while an attachment is staged (a steer carries text only)', async () => {
        render(<ChatInput onSend={mockOnSend} isStreaming onAbort={mockOnAbort} canSteer placeholder={pageHint} />);
        const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
        const file = new File([new Uint8Array(16)], 'shot.png', { type: 'image/png' });
        fireEvent.change(fileInput, { target: { files: [file] } });
        await screen.findByRole('button', { name: /첨부 제거/ });
        expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', pageHint);
      });
    });
  });

  // Story 5.5 - Image attachment tests
  describe('image attachment', () => {
    const createImageFile = (name: string, type: string, sizeKB = 10) => {
      const content = new Uint8Array(sizeKB * 1024);
      return new File([content], name, { type });
    };

    // Mock FileReader
    let mockFileReaderResult: string;
    beforeEach(() => {
      mockFileReaderResult = 'data:image/png;base64,iVBORw0KGgo=';
      vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
        const reader = {
          readAsDataURL: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: mockFileReaderResult, configurable: true });
              this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
            }, 0);
          }),
          onload: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          onerror: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          result: null,
        } as unknown as FileReader;
        return reader;
      });
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid-1234' as `${string}-${string}-${string}-${string}-${string}`);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('renders attach button', () => {
      render(<ChatInput onSend={mockOnSend} />);

      expect(screen.getByRole('button', { name: /파일 첨부/i })).toBeInTheDocument();
    });

    it('triggers file input on attach button click', async () => {
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
      const clickSpy = vi.spyOn(fileInput, 'click');

      const attachButton = screen.getByRole('button', { name: /파일 첨부/i });
      fireEvent.click(attachButton);

      expect(clickSpy).toHaveBeenCalled();
    });

    it('shows preview after file selection', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createImageFile('test.png', 'image/png');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      expect(screen.getByAltText('test.png')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('removes attachment on X button click', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createImageFile('test.png', 'image/png');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      const removeButton = screen.getByRole('button', { name: /첨부 제거: test.png/i });
      fireEvent.click(removeButton);

      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('rejects files exceeding 10MB', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const largeFile = createImageFile('large.png', 'image/png', 11 * 1024); // 11MB

      // processFiles is async - trigger and flush microtasks
      fireEvent.change(fileInput, { target: { files: [largeFile] } });
      // Flush the promise microtasks from async processFiles
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('10MB를 초과하는 이미지는 첨부할 수 없습니다')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('rejects unsupported file formats', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const pdfFile = createImageFile('doc.pdf', 'image/svg+xml'); // SVG not supported

      fireEvent.change(fileInput, { target: { files: [pdfFile] } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('지원되지 않는 이미지 형식입니다')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('validation error auto-dismisses after 3 seconds', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const largeFile = createImageFile('large.png', 'image/png', 11 * 1024);

      fireEvent.change(fileInput, { target: { files: [largeFile] } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('sends attachments with message', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createImageFile('test.png', 'image/png');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Check this image' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).toHaveBeenCalledWith('Check this image', expect.arrayContaining([
        expect.objectContaining({
          type: 'image',
          name: 'test.png',
          mimeType: 'image/png',
        }),
      ]));
      vi.useRealTimers();
    });

    it('sends attachments with no text — Enter and an enabled send button (RU-03.3 v2 #27)', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [createImageFile('shot.png', 'image/png')] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByRole('button', { name: /전송/i })).not.toBeDisabled();
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).toHaveBeenCalledWith('', [expect.objectContaining({ type: 'image', name: 'shot.png' })]);
      vi.useRealTimers();
    });

    it('clears attachments after send', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createImageFile('test.png', 'image/png');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'msg' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    // Drag and drop tests
    it('shows visual feedback on drag over', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const inputArea = screen.getByTestId('chat-input-area');
      fireEvent.dragOver(inputArea);

      expect(inputArea.className).toContain('border-dashed');
      expect(inputArea.className).toContain('border-blue-500');
    });

    it('removes visual feedback on drag leave', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const inputArea = screen.getByTestId('chat-input-area');
      fireEvent.dragOver(inputArea);

      expect(inputArea.className).toContain('border-dashed');

      fireEvent.dragLeave(inputArea);

      expect(inputArea.className).not.toContain('border-dashed');
    });

    it('attaches image on drop', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const inputArea = screen.getByTestId('chat-input-area');
      const file = createImageFile('dropped.png', 'image/png');

      await act(async () => {
        fireEvent.drop(inputArea, {
          dataTransfer: { files: [file] },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      expect(screen.getByAltText('dropped.png')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('ignores non-image files on drop', async () => {
      render(<ChatInput onSend={mockOnSend} />);

      const inputArea = screen.getByTestId('chat-input-area');
      const textFile = new File(['content'], 'doc.txt', { type: 'text/plain' });

      await act(async () => {
        fireEvent.drop(inputArea, {
          dataTransfer: { files: [textFile] },
        });
      });

      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
    });

    // Clipboard paste tests
    it('attaches image on paste', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      const file = createImageFile('clipboard-image.png', 'image/png');

      await act(async () => {
        fireEvent.paste(textarea, {
          clipboardData: {
            getData: () => '',
            items: [
              {
                type: 'image/png',
                getAsFile: () => file,
              },
            ],
          },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      vi.useRealTimers();
    });

    // RU-03.3 #22: Excel/Word copies carry text plus a picture rendering —
    // the text must paste (default paste not prevented) and the picture attach.
    it('pastes the text and attaches the image when the clipboard carries both', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      const file = createImageFile('clipboard-image.png', 'image/png');

      let notPrevented = false;
      await act(async () => {
        notPrevented = fireEvent.paste(textarea, {
          clipboardData: {
            getData: (type: string) => (type === 'text/plain' ? 'A1\tB1\n' : ''),
            items: [
              { kind: 'string', type: 'text/plain', getAsFile: () => null },
              { kind: 'string', type: 'text/html', getAsFile: () => null },
              { kind: 'file', type: 'image/png', getAsFile: () => file },
            ],
          },
        });
        await vi.runAllTimersAsync();
      });

      expect(notPrevented).toBe(true);
      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('attaches only the image when the clipboard text is whitespace', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      const file = createImageFile('clipboard-image.png', 'image/png');

      let notPrevented = true;
      await act(async () => {
        notPrevented = fireEvent.paste(textarea, {
          clipboardData: {
            getData: (type: string) => (type === 'text/plain' ? ' \n\t' : ''),
            items: [
              { kind: 'string', type: 'text/plain', getAsFile: () => null },
              { kind: 'file', type: 'image/png', getAsFile: () => file },
            ],
          },
        });
        await vi.runAllTimersAsync();
      });

      expect(notPrevented).toBe(false);
      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('allows text paste without interference', () => {
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');

      // Paste with no image items
      const preventDefault = vi.fn();
      fireEvent.paste(textarea, {
        preventDefault,
        clipboardData: {
          items: [
            {
              type: 'text/plain',
              getAsFile: () => null,
            },
          ],
        },
      });

      // preventDefault should NOT have been called (no image items)
      // The default paste behavior should proceed
    });

    it('disables attach button when 5 images are already attached', async () => {
      vi.useFakeTimers();
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce('uuid-1' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-2' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-3' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-4' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-5' as `${string}-${string}-${string}-${string}-${string}`);

      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');

      // Add 5 images one by one
      for (let i = 0; i < 5; i++) {
        const file = createImageFile(`img${i}.png`, 'image/png');
        await act(async () => {
          fireEvent.change(fileInput, { target: { files: [file] } });
          await vi.runAllTimersAsync();
        });
      }

      // Attach button should be disabled at 5 images
      expect(screen.getByRole('button', { name: /파일 첨부/i })).toBeDisabled();
      vi.useRealTimers();
    });

    // Keyboard accessibility for X button
    it('removes attachment on Enter key press on X button', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createImageFile('test.png', 'image/png');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      const removeButton = screen.getByRole('button', { name: /첨부 제거: test.png/i });
      fireEvent.keyDown(removeButton, { key: 'Enter' });

      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('removes attachment on Space key press on X button', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createImageFile('test.png', 'image/png');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      const removeButton = screen.getByRole('button', { name: /첨부 제거: test.png/i });
      fireEvent.keyDown(removeButton, { key: ' ' });

      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
      vi.useRealTimers();
    });
  });

  // Story BS-11 - PDF attachment tests
  describe('PDF attachment (Story BS-11)', () => {
    const createFile = (name: string, type: string, sizeKB = 10) => {
      const content = new Uint8Array(sizeKB * 1024);
      return new File([content], name, { type });
    };

    let mockFileReaderResult: string;
    beforeEach(() => {
      mockFileReaderResult = 'data:application/pdf;base64,JVBERi0=';
      vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
        const reader = {
          readAsDataURL: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: mockFileReaderResult, configurable: true });
              this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
            }, 0);
          }),
          onload: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          onerror: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          result: null,
        } as unknown as FileReader;
        return reader;
      });
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid-pdf' as `${string}-${string}-${string}-${string}-${string}`);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('attaches a PDF file and shows icon preview with size (no <img>)', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createFile('report.pdf', 'application/pdf', 2048); // 2MB

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      expect(screen.getByTestId('pdf-attachment-preview')).toBeInTheDocument();
      // Human-readable size shown on the tile
      expect(screen.getByText('2.0 MB')).toBeInTheDocument();
      // Filename below the tile
      expect(screen.getByText('report.pdf')).toBeInTheDocument();
      // No <img> is rendered for the PDF
      expect(screen.queryByAltText('report.pdf')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('accept attribute includes application/pdf', () => {
      render(<ChatInput onSend={mockOnSend} />);
      const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
      expect(fileInput.accept).toContain('application/pdf');
      expect(fileInput.accept).toContain('image/png');
    });

    it('sends PDF attachment with type pdf and mimeType application/pdf', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createFile('doc.pdf', 'application/pdf');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'Read this PDF' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).toHaveBeenCalledWith('Read this PDF', expect.arrayContaining([
        expect.objectContaining({
          type: 'pdf',
          name: 'doc.pdf',
          mimeType: 'application/pdf',
        }),
      ]));
      vi.useRealTimers();
    });

    it('rejects PDF files exceeding 20MB', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const largePdf = createFile('large.pdf', 'application/pdf', 21 * 1024); // 21MB

      fireEvent.change(fileInput, { target: { files: [largePdf] } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('20MB를 초과하는 PDF는 첨부할 수 없습니다')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('accepts a PDF between 10MB and 20MB (PDF cap, not the image cap)', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const pdf = createFile('mid.pdf', 'application/pdf', 15 * 1024); // 15MB — over image 10MB cap

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('pdf-attachment-preview')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('rejects when combined attachment size exceeds 20MB (AC 9)', async () => {
      vi.useFakeTimers();
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce('uuid-a' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-b' as `${string}-${string}-${string}-${string}-${string}`);
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');

      // First: a 12MB PDF (within per-file cap)
      const first = createFile('first.pdf', 'application/pdf', 12 * 1024);
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [first] } });
        await vi.runAllTimersAsync();
      });
      expect(screen.getByTestId('pdf-attachment-preview')).toBeInTheDocument();

      // Second: a 9MB image — combined 21MB exceeds the 20MB total cap.
      // Only flush microtasks (0ms) — running ALL timers would also fire the
      // 3s auto-dismiss and remove the validation error before the assertion.
      const second = createFile('big.png', 'image/png', 9 * 1024);
      fireEvent.change(fileInput, { target: { files: [second] } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('첨부 파일의 총 용량은 20MB를 초과할 수 없습니다')).toBeInTheDocument();
      // The second file was NOT added
      expect(screen.queryByAltText('big.png')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('rejects combined size for images alone (no PDF, AC 9 intended change)', async () => {
      vi.useFakeTimers();
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce('uuid-i1' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-i2' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-i3' as `${string}-${string}-${string}-${string}-${string}`);
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');

      // 8MB x 2 images pass (16MB total)
      for (const name of ['a.png', 'b.png']) {
        await act(async () => {
          fireEvent.change(fileInput, { target: { files: [createFile(name, 'image/png', 8 * 1024)] } });
          await vi.runAllTimersAsync();
        });
      }
      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();

      // Third 8MB image → 24MB total exceeds cap. Only flush microtasks (0ms) —
      // running ALL timers would also fire the 3s auto-dismiss and remove the
      // validation error before the assertion.
      fireEvent.change(fileInput, { target: { files: [createFile('c.png', 'image/png', 8 * 1024)] } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('첨부 파일의 총 용량은 20MB를 초과할 수 없습니다')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('attaches PDF on drop', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const inputArea = screen.getByTestId('chat-input-area');
      const file = createFile('dropped.pdf', 'application/pdf');

      await act(async () => {
        fireEvent.drop(inputArea, {
          dataTransfer: { files: [file] },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('pdf-attachment-preview')).toBeInTheDocument();
      expect(screen.getByText('dropped.pdf')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('attaches PDF on paste keeping its own name (RU-03.3 #29)', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const textarea = screen.getByRole('textbox');
      const file = createFile('report.pdf', 'application/pdf');

      await act(async () => {
        fireEvent.paste(textarea, {
          clipboardData: {
            getData: () => '',
            items: [
              { type: 'application/pdf', getAsFile: () => file },
            ],
          },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('pdf-attachment-preview')).toBeInTheDocument();
      expect(screen.getByText('report.pdf')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('removes PDF attachment via X button', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const fileInput = screen.getByTestId('file-input');
      const file = createFile('trash.pdf', 'application/pdf');

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      const removeButton = screen.getByRole('button', { name: /첨부 제거: trash.pdf/i });
      fireEvent.click(removeButton);

      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
      vi.useRealTimers();
    });
  });

  // Story BS-16 - text/code attachment ingestion.
  // Two measured browser realities drive this path: Windows reports an EMPTY MIME for
  // .md and most code extensions (so recognition must be extension-first), and the
  // bytes read here are the exact bytes the server writes into the project (so the
  // decode must be lossless or REFUSED — never silently mangled by a lossy decode).
  describe('text/code attachment (Story BS-16)', () => {
    // The text reader uses readAsArrayBuffer (not readAsDataURL), so this mock feeds
    // raw bytes; images/PDFs in the same test still go through readAsDataURL.
    let arrayBufferResult: ArrayBuffer;
    const dataUrlResult = 'data:image/png;base64,iVBORw0KGgo=';

    const createTextFile = (name: string, bytes: Uint8Array, type = '') =>
      new File([bytes], name, { type });

    beforeEach(() => {
      arrayBufferResult = new TextEncoder().encode('hello world').buffer as ArrayBuffer;
      vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
        const reader = {
          readAsArrayBuffer: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: arrayBufferResult, configurable: true });
              this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
            }, 0);
          }),
          readAsDataURL: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: dataUrlResult, configurable: true });
              this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
            }, 0);
          }),
          onload: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          onerror: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          result: null,
        } as unknown as FileReader;
        return reader;
      });
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid-text' as `${string}-${string}-${string}-${string}-${string}`);
      useChatStore.setState({ currentSessionProvider: 'claude' });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      // The codex case below flips the shared store — put it back so later suites
      // start from the claude default they assume.
      useChatStore.setState({ currentSessionProvider: 'claude' });
    });

    it('accepts a .md file the browser reports with an EMPTY MIME (extension-based recognition)', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const file = createTextFile('notes.md', new TextEncoder().encode('hello world'), '');

      await act(async () => {
        fireEvent.change(screen.getByTestId('file-input'), { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('text-attachment-preview')).toBeInTheDocument();
      expect(screen.getByText('notes.md')).toBeInTheDocument();
      // Icon tile, never an <img>
      expect(screen.queryByAltText('notes.md')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('accept attribute lists text/code extensions explicitly (empty-MIME pickers)', () => {
      render(<ChatInput onSend={mockOnSend} />);
      const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
      expect(fileInput.accept).toContain('.md');
      expect(fileInput.accept).toContain('.py');
      expect(fileInput.accept).toContain('.gitignore');
    });

    it('rejects a file carrying a NUL byte in the first 8KB as binary', async () => {
      vi.useFakeTimers();
      // 'PK\0\0' — a zip/binary header masquerading behind a text extension
      const binary = Uint8Array.from([0x50, 0x4b, 0x00, 0x00, 0x41, 0x42]);
      arrayBufferResult = binary.buffer as ArrayBuffer;
      render(<ChatInput onSend={mockOnSend} />);

      fireEvent.change(screen.getByTestId('file-input'), {
        target: { files: [createTextFile('archive.txt', binary)] },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('archive.txt은(는) 바이너리 파일로 보여 텍스트로 첨부할 수 없습니다')).toBeInTheDocument();
      expect(screen.queryByTestId('text-attachment-preview')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('falls back to EUC-KR when strict UTF-8 decoding fails, and re-encodes as UTF-8', async () => {
      vi.useFakeTimers();
      // 한글 in EUC-KR (legacy Korean Windows file) — invalid as UTF-8
      const eucKr = Uint8Array.from([0xc7, 0xd1, 0xb1, 0xdb]);
      arrayBufferResult = eucKr.buffer as ArrayBuffer;
      render(<ChatInput onSend={mockOnSend} />);

      await act(async () => {
        fireEvent.change(screen.getByTestId('file-input'), {
          target: { files: [createTextFile('legacy.txt', eucKr, 'text/plain')] },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('text-attachment-preview')).toBeInTheDocument();

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'read this' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      // '7ZWc6riA' is base64 of the UTF-8 bytes for 한글 — the EUC-KR bytes were
      // decoded and re-encoded, not passed through raw.
      expect(mockOnSend).toHaveBeenCalledWith('read this', [
        expect.objectContaining({
          type: 'text',
          name: 'legacy.txt',
          mimeType: 'text/plain',
          data: '7ZWc6riA',
          size: 6,
        }),
      ]);
      vi.useRealTimers();
    });

    it('rejects a file decodable as neither UTF-8 nor EUC-KR instead of mangling it', async () => {
      vi.useFakeTimers();
      const undecodable = Uint8Array.from([0xff, 0xfe, 0xfd, 0xfc]);
      arrayBufferResult = undecodable.buffer as ArrayBuffer;
      render(<ChatInput onSend={mockOnSend} />);

      fireEvent.change(screen.getByTestId('file-input'), {
        target: { files: [createTextFile('broken.txt', undecodable)] },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText('broken.txt을(를) UTF-8 또는 EUC-KR 텍스트로 해석할 수 없습니다')).toBeInTheDocument();
      expect(screen.queryByTestId('text-attachment-preview')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('normalizes the wire MIME to text/plain regardless of what the browser reported', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      await act(async () => {
        fireEvent.change(screen.getByTestId('file-input'), {
          target: { files: [createTextFile('README.md', new TextEncoder().encode('hello world'), 'text/markdown')] },
        });
        await vi.runAllTimersAsync();
      });

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'summarize' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(mockOnSend).toHaveBeenCalledWith('summarize', [
        expect.objectContaining({
          type: 'text',
          name: 'README.md',
          mimeType: 'text/plain',
          data: 'aGVsbG8gd29ybGQ=',
        }),
      ]);
      vi.useRealTimers();
    });

    it('attaches a text file on drop', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      await act(async () => {
        fireEvent.drop(screen.getByTestId('chat-input-area'), {
          dataTransfer: { files: [createTextFile('main.py', new TextEncoder().encode('hello world'))] },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('text-attachment-preview')).toBeInTheDocument();
      expect(screen.getByText('main.py')).toBeInTheDocument();
      vi.useRealTimers();
    });

    // RU-03.3 #29: paste takes files by the same rule as drop and keeps their names.
    const pasteFiles = async (files: File[]) => {
      await act(async () => {
        fireEvent.paste(screen.getByRole('textbox'), {
          clipboardData: {
            getData: () => '',
            items: files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })),
          },
        });
        await vi.runAllTimersAsync();
      });
    };

    it('keeps the names of pasted text files', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const bytes = new TextEncoder().encode('hello world');
      await pasteFiles([createTextFile('notes.txt', bytes, 'text/plain'), createTextFile('main.py', bytes, 'text/x-python')]);

      expect(screen.getAllByTestId('text-attachment-preview')).toHaveLength(2);
      expect(screen.getByText('notes.txt')).toBeInTheDocument();
      expect(screen.getByText('main.py')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('attaches pasted code files whose MIME is not text/* (by name, like a drop)', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const bytes = new TextEncoder().encode('hello world');
      await pasteFiles([
        createTextFile('main.ts', bytes, 'video/mp2t'),
        createTextFile('notes.md', bytes, ''),
        createTextFile('data.json', bytes, 'application/json'),
      ]);

      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();
      expect(screen.getAllByTestId('text-attachment-preview')).toHaveLength(3);
      expect(screen.getByText('main.ts')).toBeInTheDocument();
      expect(screen.getByText('notes.md')).toBeInTheDocument();
      expect(screen.getByText('data.json')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('keeps the name of a pasted image file', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      await pasteFiles([createTextFile('photo.jpg', new Uint8Array([1, 2, 3]), 'image/jpeg')]);

      expect(screen.getByAltText('photo.jpg')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('names nameless pasted files by MIME, distinct per file', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      const bytes = new TextEncoder().encode('hello world');
      await pasteFiles([createTextFile('', bytes, 'text/plain'), createTextFile('', bytes, 'text/plain')]);

      expect(screen.getByText(/^clipboard-file-\d+-1\.txt$/)).toBeInTheDocument();
      expect(screen.getByText(/^clipboard-file-\d+-2\.txt$/)).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('names a single nameless pasted image with its MIME extension', async () => {
      vi.useFakeTimers();
      render(<ChatInput onSend={mockOnSend} />);

      await pasteFiles([createTextFile('', new Uint8Array([1, 2, 3]), 'image/png')]);

      expect(screen.getByAltText(/^clipboard-file-\d+\.png$/)).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('allows text attachments on a codex session (v2 is engine-agnostic)', async () => {
      vi.useFakeTimers();
      // The codex accessory row mounts CodexModelSelector, which fetches on mount —
      // pin the stubbed client so the render stays network-free (Story 41.4 precedent).
      vi.mocked(api.get).mockResolvedValue({ models: [] });
      useChatStore.setState({ currentSessionProvider: 'codex' });
      render(<ChatInput onSend={mockOnSend} />);

      await act(async () => {
        fireEvent.change(screen.getByTestId('file-input'), {
          target: { files: [createTextFile('notes.md', new TextEncoder().encode('hello world'))] },
        });
        await vi.runAllTimersAsync();
      });

      expect(screen.queryByTestId('validation-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('text-attachment-preview')).toBeInTheDocument();
      vi.useRealTimers();
    });
  });

  // Story 9.6/9.7 - Favorites quick access tests (updated for chip bar)
  describe('favorites quick access', () => {
    const favoritesProps = {
      favoriteCommands: [
        { command: '/BMad:agents:pm', scope: 'project' as const },
        { command: '/BMad:tasks:create-doc', scope: 'project' as const },
      ],
      onReorderFavorites: vi.fn(),
      onRemoveFavorite: vi.fn(),
    };

    // TC10: FavoritesChipBar renders when favoriteCommands has items
    it('renders FavoritesChipBar when favoriteCommands has items', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      expect(screen.getByTestId('favorites-chip-bar')).toBeInTheDocument();
    });

    // TC11: FavoritesChipBar does not render when favoriteCommands is empty
    it('does not render FavoritesChipBar when favoriteCommands is empty', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          favoriteCommands={[]}
          onReorderFavorites={vi.fn()}
          onRemoveFavorite={vi.fn()}
        />
      );

      expect(screen.queryByTestId('favorites-chip-bar')).not.toBeInTheDocument();
    });

    // TC12: Chip bar star button click shows FavoritesPopup
    it('shows FavoritesPopup when chip bar star button is clicked', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      fireEvent.click(screen.getByTestId('chip-bar-star-button'));

      expect(screen.getByTestId('favorites-popup')).toBeInTheDocument();
    });

    // TC13: Button row no longer has the old star button (9.6 → 9.7 migration)
    it('does not have star button in the button row', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      // Old button row star button should be gone
      expect(screen.queryByTestId('favorites-button')).not.toBeInTheDocument();
    });

    // TC14: Clicking a chip inserts command into textarea
    it('inserts command into textarea when a chip is clicked', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      // Click the PM chip (name from mockCommands is 'PM (Product Manager)')
      fireEvent.click(screen.getByText('PM (Product Manager)'));

      const textarea = screen.getByRole('textbox');
      expect(textarea).toHaveValue('/BMad:agents:pm ');
    });

    // Selecting a command from FavoritesPopup inserts it into textarea
    it('inserts command into textarea when selected from FavoritesPopup', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      // Open favorites popup via chip bar star button
      fireEvent.click(screen.getByTestId('chip-bar-star-button'));

      // Click first favorite item
      fireEvent.click(screen.getByTestId('favorite-item-0'));

      const textarea = screen.getByRole('textbox');
      expect(textarea).toHaveValue('/BMad:agents:pm ');
      // Popup should close
      expect(screen.queryByTestId('favorites-popup')).not.toBeInTheDocument();
    });

    // CommandPalette and FavoritesPopup are mutually exclusive
    it('closes FavoritesPopup when CommandPalette opens', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      // Open favorites popup
      fireEvent.click(screen.getByTestId('chip-bar-star-button'));
      expect(screen.getByTestId('favorites-popup')).toBeInTheDocument();

      // Type "/" to trigger command palette
      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      // CommandPalette should show, FavoritesPopup should close
      expect(screen.getByTestId('command-palette')).toBeInTheDocument();
      expect(screen.queryByTestId('favorites-popup')).not.toBeInTheDocument();
    });

    it('closes CommandPalette when chip bar star button is clicked', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      // Open command palette by typing "/"
      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });
      expect(screen.getByTestId('command-palette')).toBeInTheDocument();

      // Click chip bar star button
      fireEvent.click(screen.getByTestId('chip-bar-star-button'));

      // FavoritesPopup should show, CommandPalette should close
      expect(screen.getByTestId('favorites-popup')).toBeInTheDocument();
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    it('closes FavoritesPopup on Escape key', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          {...favoritesProps}
        />
      );

      fireEvent.click(screen.getByTestId('chip-bar-star-button'));
      expect(screen.getByTestId('favorites-popup')).toBeInTheDocument();

      const textarea = screen.getByRole('textbox');
      fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' });

      expect(screen.queryByTestId('favorites-popup')).not.toBeInTheDocument();
    });

    it('does not render chip bar when favoriteCommands prop is absent', () => {
      render(<ChatInput onSend={mockOnSend} commands={mockCommands} />);

      expect(screen.queryByTestId('favorites-chip-bar')).not.toBeInTheDocument();
    });
  });

  // Story 9.9 - Star Command Palette integration tests
  describe('star command palette', () => {
    const mockStarCommands: StarCommand[] = [
      { agentId: 'sm', command: 'help', description: 'Show numbered list of commands' },
      { agentId: 'sm', command: 'draft', description: 'Execute task create-next-story.md' },
      { agentId: 'sm', command: 'exit', description: 'Say goodbye as the Scrum Master' },
    ];

    const mockActiveAgent: SlashCommand = {
      command: '/BMad:agents:sm',
      name: 'SM (Bob)',
      description: 'Scrum Master',
      category: 'agent',
      icon: '\uD83C\uDFC3',
    };

    // TC15: * input + activeAgent + starCommands shows StarCommandPalette
    it('shows StarCommandPalette when * is typed with activeAgent and starCommands', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*' } });

      expect(screen.getByTestId('star-command-palette')).toBeInTheDocument();
    });

    // TC16: * input without activeAgent does not show StarCommandPalette
    it('does not show StarCommandPalette when activeAgent is null', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={null}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*' } });

      expect(screen.queryByTestId('star-command-palette')).not.toBeInTheDocument();
    });

    // TC17: CommandPalette and StarCommandPalette are mutually exclusive
    it('CommandPalette and StarCommandPalette are mutually exclusive', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');

      // Type "/" to show CommandPalette
      fireEvent.change(textarea, { target: { value: '/' } });
      expect(screen.getByTestId('command-palette')).toBeInTheDocument();
      expect(screen.queryByTestId('star-command-palette')).not.toBeInTheDocument();

      // Type "*" to show StarCommandPalette
      fireEvent.change(textarea, { target: { value: '*' } });
      expect(screen.getByTestId('star-command-palette')).toBeInTheDocument();
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    // TC18: filter text is passed to StarCommandPalette
    it('passes filter text to StarCommandPalette', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*hel' } });

      expect(screen.getByTestId('star-command-palette')).toBeInTheDocument();
      expect(screen.getByText('*help')).toBeInTheDocument();
      expect(screen.queryByText('*draft')).not.toBeInTheDocument();
    });

    // TC19: Escape closes StarCommandPalette
    it('closes StarCommandPalette on Escape key', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*' } });

      expect(screen.getByTestId('star-command-palette')).toBeInTheDocument();

      fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' });

      expect(screen.queryByTestId('star-command-palette')).not.toBeInTheDocument();
    });

    // TC: Enter selects star command
    it('selects star command on Enter and inserts into textarea', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*' } });

      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      expect(textarea).toHaveValue('*help ');
      expect(mockOnSend).not.toHaveBeenCalled();
    });

    // TC: ArrowDown navigates
    it('navigates star commands with ArrowDown', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*' } });

      const options = screen.getAllByRole('option');
      expect(options[0]).toHaveAttribute('aria-selected', 'true');

      fireEvent.keyDown(textarea, { key: 'ArrowDown', code: 'ArrowDown' });

      const optionsAfter = screen.getAllByRole('option');
      expect(optionsAfter[1]).toHaveAttribute('aria-selected', 'true');
    });

    // TC: does not show when * has space
    it('does not show StarCommandPalette when * input has a space', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*help text' } });

      expect(screen.queryByTestId('star-command-palette')).not.toBeInTheDocument();
    });

    // TC: ARIA combobox mode when star palette shown
    it('sets combobox role when star command palette is shown', () => {
      render(
        <ChatInput
          onSend={mockOnSend}
          commands={mockCommands}
          starCommands={mockStarCommands}
          activeAgent={mockActiveAgent}
        />
      );

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '*' } });

      const combobox = screen.getByRole('combobox');
      expect(combobox).toHaveAttribute('aria-expanded', 'true');
      expect(combobox).toHaveAttribute('aria-controls', 'star-command-palette');
    });
  });

  describe('codex session accessory row (Story 41.4)', () => {
    // Props that make the FULL Claude control trio render on a claude session —
    // the strongest possible absence assertion on codex (everything offered,
    // nothing rendered).
    const rowProps = {
      onSend: mockOnSend,
      permissionMode: 'default' as const,
      selectedModel: '',
      isBmadProject: true,
      commands: mockCommands,
    };

    beforeEach(() => {
      // Re-pin after the file-wide mock clearing (same discipline as useWebSocket above)
      vi.mocked(api.get).mockResolvedValue({ models: [] });
      useChatStore.setState({ currentSessionProvider: 'codex' });
    });

    afterEach(() => {
      act(() => {
        useChatStore.getState().resetCodexSessionState();
      });
    });

    it('swaps the Claude control trio for the Codex accessory row', () => {
      render(
        <ChatInput
          {...rowProps}
          onPermissionModeChange={vi.fn()}
          onModelChange={vi.fn()}
          onAgentSelect={vi.fn()}
        />
      );

      expect(screen.getByTestId('codex-model-selector')).toBeInTheDocument();
      expect(screen.getByTestId('codex-sandbox-selector')).toBeInTheDocument();
      expect(screen.getByTestId('codex-approval-selector')).toBeInTheDocument();

      expect(screen.queryByRole('button', { name: /권한 모드/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^모델:/ })).not.toBeInTheDocument();
      expect(screen.queryByTestId('bmad-agent-button')).not.toBeInTheDocument();
    });

    it('keeps the Claude control trio and renders no codex controls on a claude session (regression pin)', () => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      render(
        <ChatInput
          {...rowProps}
          onPermissionModeChange={vi.fn()}
          onModelChange={vi.fn()}
          onAgentSelect={vi.fn()}
        />
      );

      expect(screen.getByRole('button', { name: /권한 모드/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^모델:/ })).toBeInTheDocument();
      expect(screen.getByTestId('bmad-agent-button')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '파일 첨부' })).toBeInTheDocument();

      expect(screen.queryByTestId('codex-model-selector')).not.toBeInTheDocument();
      expect(screen.queryByTestId('codex-sandbox-selector')).not.toBeInTheDocument();
      expect(screen.queryByTestId('codex-approval-selector')).not.toBeInTheDocument();
    });

    it('shows the codex usage face (not the Claude bar) on a codex session with data (Story 44.5)', () => {
      useChatStore.setState({
        providerResolved: true,
        codexRateLimit: {
          primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1785284347 },
          secondary: { usedPercent: 3, windowMinutes: 10080 },
        },
        subscriptionRateLimit: { fiveHour: { utilization: 0.5, reset: null, status: 'normal' } },
      });
      render(
        <ChatInput
          {...rowProps}
          onPermissionModeChange={vi.fn()}
          onModelChange={vi.fn()}
          onAgentSelect={vi.fn()}
        />
      );

      expect(screen.getByTestId('codex-usage-status-bar')).toBeInTheDocument();
      expect(screen.queryByTestId('usage-status-bar')).not.toBeInTheDocument();

      useChatStore.setState({ codexRateLimit: null, subscriptionRateLimit: null });
    });

    it('renders NO usage face on a codex session before the first observation (no auto-read)', () => {
      useChatStore.setState({ codexRateLimit: null });
      render(
        <ChatInput
          {...rowProps}
          onPermissionModeChange={vi.fn()}
          onModelChange={vi.fn()}
          onAgentSelect={vi.fn()}
        />
      );

      expect(screen.queryByTestId('codex-usage-status-bar')).not.toBeInTheDocument();
      expect(screen.queryByTestId('usage-status-bar')).not.toBeInTheDocument();
    });

    it('keeps the Claude usage bar untouched on a claude session (Story 44.5 regression pin)', () => {
      useChatStore.setState({
        currentSessionProvider: 'claude',
        providerResolved: true,
        subscriptionRateLimit: { fiveHour: { utilization: 0.5, reset: null, status: 'normal' } },
        codexRateLimit: { primary: { usedPercent: 12, windowMinutes: 300 } },
      });
      render(
        <ChatInput
          {...rowProps}
          onPermissionModeChange={vi.fn()}
          onModelChange={vi.fn()}
          onAgentSelect={vi.fn()}
        />
      );

      expect(screen.getByTestId('usage-status-bar')).toBeInTheDocument();
      expect(screen.queryByTestId('codex-usage-status-bar')).not.toBeInTheDocument();

      useChatStore.setState({ codexRateLimit: null, subscriptionRateLimit: null });
    });

    it('shows NO usage bar while the provider is unresolved, even with Claude data on hand', () => {
      // The reset default is 'claude', so a codex session whose history payload
      // has not landed would otherwise render Claude's windows — at 0% when
      // that engine has been idle, which reads as "you have used nothing" about
      // an engine the session is not even on.
      useChatStore.setState({
        currentSessionProvider: 'claude',
        providerResolved: false,
        subscriptionRateLimit: {
          fiveHour: { utilization: 0, reset: null, status: 'normal' },
          sevenDay: { utilization: 0, reset: null, status: 'normal' },
        },
        codexRateLimit: { primary: { usedPercent: 12, windowMinutes: 300 } },
      });
      render(
        <ChatInput
          {...rowProps}
          onPermissionModeChange={vi.fn()}
          onModelChange={vi.fn()}
          onAgentSelect={vi.fn()}
        />
      );

      expect(screen.queryByTestId('usage-status-bar')).not.toBeInTheDocument();
      expect(screen.queryByTestId('codex-usage-status-bar')).not.toBeInTheDocument();

      useChatStore.setState({ codexRateLimit: null, subscriptionRateLimit: null });
    });

    it('wires the effort control to the store: pick updates selectedCodexEffort, click-again clears (BS-13)', async () => {
      vi.mocked(api.get).mockResolvedValue({
        models: [
          {
            id: 'gpt-5.6-sol',
            displayName: 'GPT-5.6-Sol',
            supportedReasoningEfforts: ['low', 'medium', 'xhigh'],
            defaultReasoningEffort: 'low',
          },
        ],
      });
      useChatStore.setState({ currentSessionProvider: 'codex', selectedCodexModel: 'gpt-5.6-sol' });
      render(<ChatInput {...rowProps} />);

      fireEvent.click(screen.getByTestId('codex-model-selector'));
      const control = await screen.findByTestId('codex-effort-control');
      expect(control).toBeInTheDocument();

      const xhigh = screen.getAllByRole('radio').find((r) => r.textContent === 'xhigh')!;
      fireEvent.click(xhigh);
      expect(useChatStore.getState().selectedCodexEffort).toBe('xhigh');

      fireEvent.click(xhigh);
      expect(useChatStore.getState().selectedCodexEffort).toBe('');
    });

    it('wires the speed control to the store: pick sets the catalog id, 기본 clears it (BS-31)', async () => {
      vi.mocked(api.get).mockResolvedValue({
        models: [
          {
            id: 'gpt-6-astra',
            displayName: 'GPT-6-Astra',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }],
          },
        ],
      });
      useChatStore.setState({ currentSessionProvider: 'codex', selectedCodexModel: 'gpt-6-astra', selectedCodexServiceTier: '' });
      render(<ChatInput {...rowProps} />);

      fireEvent.click(screen.getByTestId('codex-model-selector'));
      const control = await screen.findByTestId('codex-speed-control');
      const [defaultOption, fast] = Array.from(control.querySelectorAll('[role="radio"]')) as HTMLElement[];

      fireEvent.click(fast);
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('priority');
      expect(useChatStore.getState().codexControlTouches).toMatchObject({ serviceTier: true });

      fireEvent.click(defaultOption);
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('');
      useChatStore.setState({ selectedCodexModel: '', codexControlTouches: {} });
    });

    // RU-08 v2 #48: the engine re-asserts the config default on a thread an earlier pick
    // pinned, so an unselected level shows the config level, not the last turn's echo.
    it('shows the level a Default turn runs, not the engine echo of an earlier pick, when nothing is selected', async () => {
      vi.mocked(api.get).mockResolvedValue({
        models: [
          {
            id: 'gpt-5.4',
            displayName: 'GPT-5.4',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultReasoningEffort: 'medium',
          },
        ],
        configModel: 'gpt-5.4',
        configEffort: 'xhigh',
      });
      useChatStore.setState({
        currentSessionProvider: 'codex',
        selectedCodexModel: '',
        selectedCodexEffort: '',
        // The engine's usage echo: thread effectively runs 'low' (sticky)
        contextUsage: {
          inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
          totalCostUSD: 0, contextWindow: 258400, model: 'gpt-5.4', codexEffort: 'low',
        },
      });
      render(<ChatInput {...rowProps} />);

      fireEvent.click(screen.getByTestId('codex-model-selector'));
      await screen.findByTestId('codex-effort-control');

      // Status shows the config level a Default turn runs — not the echoed earlier pick (low)
      expect(screen.getByTestId('codex-effort-status').textContent).toBe('기본값: xhigh');
    });

    it('renders the attach button (BS-14) but still suppresses the slash command palette on codex', () => {
      render(<ChatInput {...rowProps} />);

      // BS-14: image attachments are measured-supported on codex — the button
      // renders on every provider now (the 41.4 hide is lifted).
      expect(screen.getByRole('button', { name: '파일 첨부' })).toBeInTheDocument();

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    it('Shift+Tab cycles the codex approval policy, never the Claude permission mode', () => {
      const onPermissionModeChange = vi.fn();
      // BS-44: the cycle runs through Auto — on-request → auto → never
      useChatStore.setState({ codexApprovalPolicy: 'on-request' });
      render(<ChatInput {...rowProps} onPermissionModeChange={onPermissionModeChange} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true });
      expect(useChatStore.getState().codexApprovalPolicy).toBe('auto');
      fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true });
      expect(useChatStore.getState().codexApprovalPolicy).toBe('never');
      expect(onPermissionModeChange).not.toHaveBeenCalled();
      useChatStore.setState({ codexApprovalPolicy: DEFAULT_CODEX_APPROVAL_POLICY });
    });

    it('Shift+Tab still cycles the permission mode on a claude session (regression pin)', () => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      const onPermissionModeChange = vi.fn();
      render(<ChatInput {...rowProps} onPermissionModeChange={onPermissionModeChange} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true });

      const expectedNext = PERMISSION_CYCLE[(PERMISSION_CYCLE.indexOf('default') + 1) % PERMISSION_CYCLE.length];
      expect(onPermissionModeChange).toHaveBeenCalledWith(expectedNext, 'shift-tab');
      expect(useChatStore.getState().codexApprovalPolicy).toBe(DEFAULT_CODEX_APPROVAL_POLICY);
    });
  });

  describe('codex attachment funnel (BS-14)', () => {
    const rowProps = {
      onSend: mockOnSend,
      permissionMode: 'default' as const,
      selectedModel: '',
      commands: mockCommands,
    };
    let mockFileReaderResult: string;

    beforeEach(() => {
      vi.mocked(api.get).mockResolvedValue({ models: [] });
      useChatStore.setState({ currentSessionProvider: 'codex' });
      mockFileReaderResult = 'data:image/png;base64,iVBORw0KGgo=';
      vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
        const reader = {
          readAsDataURL: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: mockFileReaderResult, configurable: true });
              this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
            }, 0);
          }),
          onload: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          onerror: null as ((ev: ProgressEvent<FileReader>) => void) | null,
          result: null,
        } as unknown as FileReader;
        return reader;
      });
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid-bs14' as `${string}-${string}-${string}-${string}-${string}`);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      act(() => {
        useChatStore.getState().resetCodexSessionState();
      });
    });

    it('offers images and text/code on codex while excluding PDF from the picker', () => {
      render(<ChatInput {...rowProps} />);

      const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
      expect(fileInput.accept).toContain(IMAGE_CONSTRAINTS.ACCEPT_STRING);
      expect(fileInput.accept).toContain('.txt');
      expect(fileInput.accept).toContain('.ts');
      expect(fileInput.accept).not.toContain('application/pdf');
    });

    it('keeps the full Claude accept list incl. PDF on a claude session (regression pin)', () => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
      render(<ChatInput {...rowProps} />);

      const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
      expect(fileInput.accept).toBe(ATTACHMENT_ACCEPT_STRING);
      expect(fileInput.accept).toContain('application/pdf');
    });

    it('stages an image on codex and renders the preview area', async () => {
      vi.useFakeTimers();
      render(<ChatInput {...rowProps} />);

      const fileInput = screen.getByTestId('file-input');
      const file = new File([new Uint8Array(10 * 1024)], 'shot.png', { type: 'image/png' });
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await vi.runAllTimersAsync();
      });

      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      expect(screen.getByAltText('shot.png')).toBeInTheDocument();
      vi.useRealTimers();
    });

    it('rejects a PDF at ingestion on codex with the specific reason (nothing staged)', async () => {
      vi.useFakeTimers();
      render(<ChatInput {...rowProps} />);

      const fileInput = screen.getByTestId('file-input');
      const pdf = new File([new Uint8Array(1024)], 'doc.pdf', { type: 'application/pdf' });
      fireEvent.change(fileInput, { target: { files: [pdf] } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
      expect(screen.getByText(/Codex 세션은 PDF 첨부를 지원하지 않습니다/)).toBeInTheDocument();
      expect(screen.queryByTestId('image-preview-area')).not.toBeInTheDocument();
      vi.useRealTimers();
    });

    it('blocks a Claude-staged PDF at send after a pre-birth engine flip to codex (flip edge)', async () => {
      vi.useFakeTimers();
      useChatStore.setState({ currentSessionProvider: 'claude' });
      render(<ChatInput {...rowProps} />);

      // Stage a PDF while the unborn session is Claude — fully legal there
      const fileInput = screen.getByTestId('file-input');
      const pdf = new File([new Uint8Array(1024)], 'doc.pdf', { type: 'application/pdf' });
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [pdf] } });
        await vi.runAllTimersAsync();
      });
      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();

      // Flip the engine selector to codex — the staged item survives in state
      act(() => {
        useChatStore.setState({ currentSessionProvider: 'codex' });
      });

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: 'read the doc' } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

      // Send is refused with the specific reason; the attachment stays staged
      // so the user can remove it or flip back to Claude.
      expect(mockOnSend).not.toHaveBeenCalled();
      expect(screen.getByText(/Codex 세션은 PDF 첨부를 지원하지 않습니다/)).toBeInTheDocument();
      expect(screen.getByTestId('image-preview-area')).toBeInTheDocument();
      vi.useRealTimers();
    });
  });
  /**
   * Story BS-19 — the palette SHOWS the list but the chat input owns keyboard
   * selection, so the two only agree because they run the same filter over the same
   * array. Both guards below are written against what Enter actually types, not
   * against what is rendered: a render-only assertion passes while the mismatch
   * survives.
   */
  describe('BS-19: hidden commands and display order', () => {
    it('Enter types the first VISIBLE row, not the hidden built-in in front of it', () => {
      const withHidden: SlashCommand[] = [
        // The built-in seed is first in the server list, so `/` alone puts a hidden
        // command at index 0 — the default state, not a corner case.
        { command: '/compact', name: 'compact', description: 'Compact context', category: 'builtin', hiddenFromPalette: true },
        ...mockCommands,
      ];
      render(<ChatInput onSend={mockOnSend} commands={withHidden} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });

      const options = screen.getAllByRole('option');
      expect(options[0]).toHaveAttribute('aria-selected', 'true');
      expect(options[0].textContent).toContain('/BMad:agents:pm');

      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
      expect(textarea).toHaveValue('/BMad:agents:pm ');
    });

    it('Enter past a category boundary types the row that was highlighted', () => {
      // Categories interleaved, which is what the engine roster hands over. The
      // palette numbers rows AFTER grouping; the input numbers the flat array. Index
      // 0 agrees under any order, so only an index past a category boundary tests it.
      const interleaved: SlashCommand[] = [
        { command: '/skill-a', name: 'skill-a', category: 'skill' },
        { command: '/security-review', name: 'security-review', category: 'builtin' },
        { command: '/skill-b', name: 'skill-b', category: 'skill' },
      ];
      render(<ChatInput onSend={mockOnSend} commands={interleaved} />);

      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value: '/' } });
      fireEvent.keyDown(textarea, { key: 'ArrowDown', code: 'ArrowDown' });
      fireEvent.keyDown(textarea, { key: 'ArrowDown', code: 'ArrowDown' });

      const highlighted = screen.getAllByRole('option').find(
        (o) => o.getAttribute('aria-selected') === 'true',
      );
      expect(highlighted?.textContent).toContain('/security-review');

      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
      expect(textarea).toHaveValue('/security-review ');
    });

    // RU-03.3 v2 #24: an exactly typed hidden command is what the user meant — the
    // palette must not swap in a visible command that merely contains its name.
    describe('exactly typed hidden command', () => {
      const roster: SlashCommand[] = [
        { command: '/compact', name: 'compact', category: 'builtin', hiddenFromPalette: true },
        { command: '/usage', name: 'usage', category: 'builtin', hiddenFromPalette: true, aliases: ['cost', 'stats'] },
        { command: '/agents', name: 'agents', category: 'builtin', hiddenFromPalette: true },
        { command: '/autocompact', name: 'autocompact', category: 'builtin' },
        { command: '/costly-report', name: 'costly-report', category: 'skill' },
        ...mockCommands,
      ];

      it('Enter on `/compact` sends `/compact`, not the `/autocompact` row', () => {
        render(<ChatInput onSend={mockOnSend} commands={roster} />);
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: '/compact' } });

        expect(screen.queryByRole('option')).not.toBeInTheDocument();
        fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
        expect(mockOnSend).toHaveBeenCalledWith('/compact', undefined);
      });

      it('Tab on `/compact` does not complete to `/autocompact`', () => {
        render(<ChatInput onSend={mockOnSend} commands={roster} />);
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: '/compact' } });
        fireEvent.keyDown(textarea, { key: 'Tab', code: 'Tab' });
        expect(textarea).toHaveValue('/compact');
      });

      it('a partial name still completes to the visible row (`/comp` → `/autocompact `)', () => {
        render(<ChatInput onSend={mockOnSend} commands={roster} />);
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: '/comp' } });
        fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
        expect(textarea).toHaveValue('/autocompact ');
        expect(mockOnSend).not.toHaveBeenCalled();
      });

      it('an exactly typed alias of a hidden command (`/cost`) is sent as typed', () => {
        render(<ChatInput onSend={mockOnSend} commands={roster} />);
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: '/cost' } });
        fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
        expect(mockOnSend).toHaveBeenCalledWith('/cost', undefined);
      });

      it('`/agents` is sent as typed, not swapped for a BMad agent command', () => {
        const withAgentNames: SlashCommand[] = [
          ...roster,
          { command: '/BMad:agents:dev', name: 'Dev', category: 'agent' },
        ];
        render(<ChatInput onSend={mockOnSend} commands={withAgentNames} />);
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: '/agents' } });
        fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
        expect(mockOnSend).toHaveBeenCalledWith('/agents', undefined);
      });

      it('`/` alone still types the first visible row (BS-19 guard unchanged)', () => {
        render(<ChatInput onSend={mockOnSend} commands={roster} />);
        const textarea = screen.getByRole('textbox');
        fireEvent.change(textarea, { target: { value: '/' } });
        fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
        expect((textarea as HTMLTextAreaElement).value).toMatch(/^\/\S+ $/);
        expect(mockOnSend).not.toHaveBeenCalled();
      });
    });
  });

  /**
   * Story BS-19 (AC9/AC10) — side-effect and billing commands are confirmed before
   * they leave the composer. The list is matched by NAME with arguments ignored,
   * which is what stops `/design consent` from walking past the guard on
   * `/design-consent`.
   */
  describe('BS-19: side-effect confirmation', () => {
    const send = (value: string) => {
      const textarea = screen.getByRole('textbox');
      fireEvent.change(textarea, { target: { value } });
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    };

    it('holds an argument-form permission change until confirmed', () => {
      render(<ChatInput onSend={mockOnSend} />);
      send('/design consent');

      expect(mockOnSend).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '실행' }));
      expect(mockOnSend).toHaveBeenCalledWith('/design consent', undefined);
    });

    it('holds /code-review ultra and explains which levels are billed', () => {
      render(<ChatInput onSend={mockOnSend} />);
      send('/code-review ultra');

      expect(mockOnSend).not.toHaveBeenCalled();
      // Dedicated copy: matching ignores arguments, so the free levels get the modal
      // too — the wording is what stops a free run reading as a paid one.
      const message = screen.getByRole('dialog').querySelector('#confirm-modal-message');
      expect(message?.textContent).toMatch(/ultra/);
      expect(message?.textContent).toMatch(/무료/);
    });

    it('cancelling keeps the text and sends nothing', () => {
      render(<ChatInput onSend={mockOnSend} />);
      send('/ultrareview');

      fireEvent.click(screen.getByRole('button', { name: '취소' }));
      expect(mockOnSend).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox')).toHaveValue('/ultrareview');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('lets an unlisted command through untouched', () => {
      render(<ChatInput onSend={mockOnSend} />);
      send('/security-review');

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(mockOnSend).toHaveBeenCalledWith('/security-review', undefined);
    });

    it('re-prompts after a confirmed send is bounced — the gate never stays armed', () => {
      const { rerender } = render(<ChatInput onSend={mockOnSend} />);
      send('/code-review');
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      // The socket drops while the modal is open — routine on mobile. The confirmed
      // re-submit is then bounced by the connection guard, which sits BEFORE the
      // match, so nothing is sent and the gate has been spent on nothing.
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'disconnected',
        isConnected: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      rerender(<ChatInput onSend={mockOnSend} />);
      fireEvent.click(screen.getByRole('button', { name: '실행' }));
      expect(mockOnSend).not.toHaveBeenCalled();

      // Reconnected, and the user now sends a DIFFERENT listed command. A gate left
      // armed by the bounced attempt would push this account-level permission change
      // out with no modal — confirmation for one command silently authorising another.
      vi.mocked(useWebSocket).mockReturnValue({
        connectionStatus: 'connected',
        isConnected: true,
        isReconnecting: false,
        reconnectAttempt: 0,
        lastError: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      rerender(<ChatInput onSend={mockOnSend} />);
      send('/design consent');

      expect(mockOnSend).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });
});
