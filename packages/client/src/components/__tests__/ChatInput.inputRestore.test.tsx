/**
 * Story BS-32 — text a stop hands back (steers the turn dropped unexecuted) lands
 * in the input box without ever overwriting what is being typed, and is saved
 * through the same draft path as typing.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ isConnected: true }),
}));

vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

vi.mock('../../services/api/client', () => ({
  api: { get: vi.fn(), patch: vi.fn(async () => ({})) },
}));

const h = vi.hoisted(() => ({ saveDraft: vi.fn() }));

vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: vi.fn(),
    navigateUp: vi.fn().mockReturnValue(null),
    navigateDown: vi.fn().mockReturnValue(null),
    resetNavigation: vi.fn(),
    getHistory: () => [],
    hasHistory: false,
    isNavigating: false,
    saveDraft: h.saveDraft,
    clearDraft: vi.fn(),
  }),
}));

describe('ChatInput — dropped-steer restore (Story BS-32)', () => {
  beforeEach(() => {
    h.saveDraft.mockClear();
    useChatStore.setState({ inputRestore: null, isStreaming: false, isSessionLocked: false });
  });

  const restore = (text: string, seq = 1) => act(() => { useChatStore.setState({ inputRestore: { text, seq } }); });

  it('fills an empty input with the restored text, saves it as the draft, and consumes the request', () => {
    render(<ChatInput onSend={vi.fn()} />);
    restore('stop me');

    expect(screen.getByRole('textbox')).toHaveValue('stop me');
    expect(h.saveDraft).toHaveBeenCalledWith('stop me');
    expect(useChatStore.getState().inputRestore).toBeNull();
  });

  it('appends after a blank line when the user is already typing — never overwrites', () => {
    render(<ChatInput onSend={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new idea' } });
    restore('first\n\nsecond');

    expect(screen.getByRole('textbox')).toHaveValue('new idea\n\nfirst\n\nsecond');
    expect(h.saveDraft).toHaveBeenLastCalledWith('new idea\n\nfirst\n\nsecond');
  });

  it('does nothing without a request', () => {
    render(<ChatInput onSend={vi.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(h.saveDraft).not.toHaveBeenCalled();
  });
});

describe('ChatInput — filling with project chips (Story 63.4)', () => {
  const seed = { text: '@web "Fix login"에 이어서: ', mentions: [{ slug: 'slug-web', name: 'web' }] };

  beforeEach(() => {
    h.saveDraft.mockClear();
    useChatStore.setState({ inputRestore: null, isStreaming: false, isSessionLocked: false });
  });

  it('a fill with picks puts the text and its chips in a Hami input, caret at the end', async () => {
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    act(() => { useChatStore.getState().fillInput(seed.text, seed.mentions); });
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea).toHaveValue(seed.text);
    expect(screen.getByTestId('project-mention-chip')).toHaveTextContent('web');
    expect(h.saveDraft).toHaveBeenCalledWith(seed.text);
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); });
    expect(textarea.selectionStart).toBe(seed.text.length);
  });

  it('an input without the @ reference keeps the text only', () => {
    render(<ChatInput onSend={vi.fn()} />);
    act(() => { useChatStore.getState().fillInput(seed.text, seed.mentions); });
    expect(screen.getByRole('textbox')).toHaveValue(seed.text);
    expect(screen.queryByTestId('project-mention-chip')).not.toBeInTheDocument();
  });

  it("the chat screen's disabled loading input leaves the fill for the real input that replaces it (AC 10)", () => {
    act(() => { useChatStore.getState().fillInput(seed.text, seed.mentions); });
    const { unmount } = render(<ChatInput onSend={vi.fn()} projectMentions actionsDisabled promptHistoryEnabled={false} />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(useChatStore.getState().inputRestore?.text).toBe(seed.text);
    unmount();

    render(<ChatInput onSend={vi.fn()} projectMentions />);
    expect(screen.getByRole('textbox')).toHaveValue(seed.text);
    expect(screen.getByTestId('project-mention-chip')).toBeInTheDocument();
    expect(useChatStore.getState().inputRestore).toBeNull();
  });

  it('a stop-restore is held the same way while the input is disabled', () => {
    const { rerender } = render(<ChatInput onSend={vi.fn()} actionsDisabled promptHistoryEnabled={false} />);
    act(() => { useChatStore.getState().restoreInput('stop me'); });
    expect(screen.getByRole('textbox')).toHaveValue('');
    rerender(<ChatInput onSend={vi.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('stop me');
  });
});
