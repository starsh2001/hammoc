/**
 * ChatInput prompt-history palette tests (touch swipe-up gesture)
 *
 * Mobile keyboards have no arrow keys, so swiping up on the EMPTY input
 * opens a history palette (touch counterpart of ArrowUp navigation).
 * Covers: gesture thresholds, empty-input guard, touch-only guard,
 * tap-to-fill, and the close paths (typing / Escape).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChatInput } from '../ChatInput';

// Capture the voice-transcript callback so tests can inject content through a
// programmatic path that never fires the textarea's onChange.
const speech = vi.hoisted(() => ({
  onTranscript: undefined as ((text: string) => void) | undefined,
}));

vi.mock('../../hooks/useSpeechRecognition', () => ({
  getSpeechLang: () => 'ko-KR',
  useSpeechRecognition: (opts: { onTranscript: (text: string) => void }) => {
    speech.onTranscript = opts.onTranscript;
    return { isSupported: false, isListening: false, error: null, toggle: vi.fn(), stop: vi.fn() };
  },
}));

vi.mock('../../stores/chatStore', () => ({
  useChatStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({ isSessionLocked: false }),
    {
      getState: () => ({ isSessionLocked: false }),
    }
  ),
}));

vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ isConnected: true }),
}));

vi.mock('../../hooks/useClickOutside', () => ({
  useClickOutside: vi.fn(),
}));

const h = vi.hoisted(() => ({
  getHistory: vi.fn<[], string[]>().mockReturnValue([]),
  hasHistory: true,
  saveDraft: vi.fn(),
}));

vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: vi.fn(),
    navigateUp: vi.fn().mockReturnValue(null),
    navigateDown: vi.fn().mockReturnValue(null),
    resetNavigation: vi.fn(),
    getHistory: h.getHistory,
    hasHistory: h.hasHistory,
    isNavigating: false,
    saveDraft: h.saveDraft,
    clearDraft: vi.fn(),
  }),
}));

/** Replace the setup.ts matchMedia stub — `matches` only for the given queries. */
function mockMatchMedia(matchingQueries: string[]) {
  window.matchMedia = ((query: string) => ({
    matches: matchingQueries.includes(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function swipeUp(el: Element, { from = 300, to = 240, drift = 0 } = {}) {
  fireEvent.touchStart(el, {
    touches: [{ identifier: 1, clientX: 100, clientY: from }],
  });
  fireEvent.touchEnd(el, {
    changedTouches: [{ identifier: 1, clientX: 100 + drift, clientY: to }],
  });
}

describe('ChatInput prompt history palette (mobile swipe-up)', () => {
  const onSend = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    h.getHistory.mockReturnValue(['첫 번째 질문', '두 번째 질문']);
    h.hasHistory = true;
    mockMatchMedia(['(pointer: coarse)']);
  });

  afterEach(() => {
    mockMatchMedia([]);
  });

  it('opens the palette with history entries on swipe-up over the empty input', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);

    expect(screen.getByTestId('prompt-history-palette')).toBeInTheDocument();
    expect(screen.getByText('첫 번째 질문')).toBeInTheDocument();
    expect(screen.getByText('두 번째 질문')).toBeInTheDocument();
  });

  it('fills the input (without sending) and closes on entry tap', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);
    fireEvent.click(screen.getByText('두 번째 질문'));

    expect(textarea).toHaveValue('두 번째 질문');
    expect(h.saveDraft).toHaveBeenCalledWith('두 번째 질문');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('shows the empty message when there is no history yet', () => {
    h.getHistory.mockReturnValue([]);
    render(<ChatInput onSend={onSend} />);

    swipeUp(screen.getByRole('textbox', { name: '메시지 입력' }));

    expect(screen.getByText('이전에 보낸 프롬프트가 없습니다')).toBeInTheDocument();
  });

  it('does not open when the input has content (mirrors desktop cursor-at-start guard)', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    fireEvent.change(textarea, { target: { value: '작성 중인 내용' } });
    swipeUp(textarea);

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('does not open on a short swipe (below the distance threshold)', () => {
    render(<ChatInput onSend={onSend} />);

    swipeUp(screen.getByRole('textbox', { name: '메시지 입력' }), { from: 300, to: 280 });

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('does not open when horizontal drift exceeds the threshold (sideways pan)', () => {
    render(<ChatInput onSend={onSend} />);

    swipeUp(screen.getByRole('textbox', { name: '메시지 입력' }), { drift: 80 });

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('does not open on non-touch devices', () => {
    mockMatchMedia([]); // pointer: coarse → false
    render(<ChatInput onSend={onSend} />);

    swipeUp(screen.getByRole('textbox', { name: '메시지 입력' }));

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('closes when the user starts typing', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);
    expect(screen.getByTestId('prompt-history-palette')).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: '새 입력' } });

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('closes on Escape (mobile back button) without blurring into a send', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);
    fireEvent.keyDown(textarea, { key: 'Escape' });

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('closes when the input is tapped again (tap, not swipe)', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);
    expect(screen.getByTestId('prompt-history-palette')).toBeInTheDocument();

    // A plain tap: touchstart/touchend at the same spot (no vertical travel).
    swipeUp(textarea, { from: 300, to: 300 });

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('closes via the ✕ button in the palette header', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);
    fireEvent.click(screen.getByRole('button', { name: '히스토리 닫기' }));

    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });

  it('closes when content arrives through a programmatic path (voice transcript)', () => {
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: '메시지 입력' });

    swipeUp(textarea);
    expect(screen.getByTestId('prompt-history-palette')).toBeInTheDocument();

    // Voice recognition appends text without going through onChange.
    act(() => { speech.onTranscript?.('음성으로 받아쓴 내용'); });

    expect(textarea).toHaveValue('음성으로 받아쓴 내용');
    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
  });
});

describe('ChatInput swipe-up hint placeholder', () => {
  const onSend = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    h.getHistory.mockReturnValue(['이전 질문']);
    h.hasHistory = true;
  });

  afterEach(() => {
    mockMatchMedia([]);
  });

  it('shows the swipe-up hint on touch devices when history exists', () => {
    mockMatchMedia(['(pointer: coarse)']);
    render(<ChatInput onSend={onSend} />);

    expect(
      screen.getByPlaceholderText('메시지 입력 · ⬆ 제스쳐로 히스토리')
    ).toBeInTheDocument();
  });

  it('shows the default placeholder (no hint) when there is no history yet', () => {
    mockMatchMedia(['(pointer: coarse)']);
    h.hasHistory = false;
    render(<ChatInput onSend={onSend} />);

    expect(screen.getByPlaceholderText('메시지를 입력하세요...')).toBeInTheDocument();
  });

  it('does not show the hint on non-touch devices even with history', () => {
    mockMatchMedia([]); // pointer: coarse → false
    render(<ChatInput onSend={onSend} />);

    expect(screen.getByPlaceholderText('메시지를 입력하세요...')).toBeInTheDocument();
  });

  it('a custom placeholder prop takes precedence over the hint', () => {
    mockMatchMedia(['(pointer: coarse)']);
    render(<ChatInput onSend={onSend} placeholder="커스텀 안내" />);

    expect(screen.getByPlaceholderText('커스텀 안내')).toBeInTheDocument();
  });
});
