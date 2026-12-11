/**
 * BS-47 — the Hami input bar: with pinned run settings the input keeps only attach,
 * voice and send inside its box and a read-only line under it (no permission,
 * model, agent or chain controls); a picked suggestion replaces the input text.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));
vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: vi.fn(),
    navigateUp: vi.fn().mockReturnValue(null),
    navigateDown: vi.fn().mockReturnValue(null),
    resetNavigation: vi.fn(),
    getHistory: () => [],
    hasHistory: false,
    isNavigating: false,
    saveDraft: vi.fn(),
    clearDraft: vi.fn(),
  }),
}));

const controls = {
  permissionMode: 'default' as const,
  onPermissionModeChange: vi.fn(),
  selectedModel: '',
  onModelChange: vi.fn(),
  isBmadProject: true,
  onAgentSelect: vi.fn(),
  onChainModeToggle: vi.fn(),
};

describe('ChatInput — pinned run settings (BS-47)', () => {
  beforeEach(() => {
    useChatStore.setState({ currentSessionProvider: 'claude', inputRestore: null, isSessionLocked: false });
  });

  it('shows the read-only line in place of the control row, and opens the settings from it', () => {
    const onOpen = vi.fn();
    render(<ChatInput onSend={vi.fn()} {...controls} runSettingsLine={{ label: 'Claude Haiku · 권한 Auto', actionLabel: 'Hami 설정', onOpen }} />);
    expect(screen.queryByRole('button', { name: /권한 모드/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /프롬프트 체인/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /첨부/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '전송' })).toBeInTheDocument();
    const line = screen.getByTestId('run-settings-line');
    expect(line).toHaveTextContent('Claude Haiku · 권한 Auto');
    expect(line).toHaveTextContent('Hami 설정');
    fireEvent.click(line);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('without it, the control row is unchanged', () => {
    render(<ChatInput onSend={vi.fn()} {...controls} />);
    expect(screen.getByRole('button', { name: /권한 모드/ })).toBeInTheDocument();
    expect(screen.queryByTestId('run-settings-line')).not.toBeInTheDocument();
  });

  it('a picked suggestion replaces the text rather than appending to it', () => {
    render(<ChatInput onSend={vi.fn()} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'half typed' } });
    act(() => { useChatStore.getState().fillInput('전체 상황 알려줘'); });
    expect(textarea.value).toBe('전체 상황 알려줘');
  });
});
