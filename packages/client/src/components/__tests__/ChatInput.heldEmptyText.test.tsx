/**
 * RU-03.2.1 v2 verify18 신규-보류중음성 — a held submit of attachments alone.
 *
 * Its text is empty, and two writers that fill only an empty input took that for an
 * input with nothing in it: the touch history palette (swipe up on the empty input,
 * tap an entry) and a late new-conversation server draft. Either text went out with
 * the photo once the page was ready. A held submit is the message as it was sent —
 * neither writes into it. Real draft hook, server mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

const h = vi.hoisted(() => ({
  params: { projectSlug: 'p', sessionId: 's1' } as { projectSlug?: string; sessionId?: string },
  getPromptHistory: vi.fn(),
  savePromptHistory: vi.fn(),
}));

vi.mock('react-router-dom', () => ({ useParams: () => h.params }));
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { getPromptHistory: h.getPromptHistory, savePromptHistory: h.savePromptHistory },
}));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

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

const textarea = () => screen.getByRole('textbox', { name: '메시지 입력' });
const image = () => new File([new Uint8Array(64)], 'photo.png', { type: 'image/png' });

async function attachPhoto() {
  await act(async () => {
    fireEvent.change(screen.getByTestId('file-input'), { target: { files: [image()] } });
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(screen.getAllByRole('img')).toHaveLength(1);
}

function swipeUp(el: Element) {
  fireEvent.touchStart(el, { touches: [{ identifier: 1, clientX: 100, clientY: 300 }] });
  fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 240 }] });
}

let readerSpy: { mockRestore: () => void } | null = null;

describe('ChatInput — a held submit of attachments alone keeps its empty text (RU-03.2.1 v2 verify18)', () => {
  beforeEach(() => {
    h.getPromptHistory.mockReset();
    h.savePromptHistory.mockReset().mockResolvedValue(undefined);
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null, isStreaming: false });
    readerSpy = vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
      const reader = {
        readAsDataURL: vi.fn(function (this: FileReader) {
          setTimeout(() => {
            Object.defineProperty(this, 'result', { value: 'data:image/png;base64,iVBORw0KGgo=', configurable: true });
            this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
          }, 10);
        }),
        onload: null as ((ev: ProgressEvent<FileReader>) => void) | null,
        onerror: null as ((ev: ProgressEvent<FileReader>) => void) | null,
        result: null,
      } as unknown as FileReader;
      return reader;
    });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    readerSpy?.mockRestore();
    mockMatchMedia([]);
  });

  it('the touch history palette does not open on the held message, nor fill it', async () => {
    mockMatchMedia(['(pointer: coarse)']);
    h.params = { projectSlug: 'p-touch', sessionId: 's-touch' };
    h.getPromptHistory.mockResolvedValue({ history: ['an older prompt'], draft: '' });
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await attachPhoto();

    // Touch: the send button submits. The page is not ready — the submit is held.
    fireEvent.click(screen.getByRole('button', { name: '전송' }));
    expect(onSend).not.toHaveBeenCalled();

    swipeUp(textarea());
    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
    expect(textarea()).toHaveValue('');

    rerender(<ChatInput onSend={onSend} sendReady />);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'photo.png' })]);
  });

  it('a palette already open closes at the hold, so no entry tap reaches the message', async () => {
    mockMatchMedia(['(pointer: coarse)']);
    h.params = { projectSlug: 'p-open', sessionId: 's-open' };
    h.getPromptHistory.mockResolvedValue({ history: ['an older prompt'], draft: '' });
    const onSend = vi.fn(() => true);
    render(<ChatInput onSend={onSend} sendReady={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await attachPhoto();

    swipeUp(textarea());
    expect(screen.getByTestId('prompt-history-palette')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '전송' }));
    expect(screen.queryByTestId('prompt-history-palette')).not.toBeInTheDocument();
    expect(textarea()).toHaveValue('');
  });

  it('a late new-conversation server draft does not land in the held message', async () => {
    h.params = { projectSlug: 'p-late', sessionId: 'new-late' };
    let resolveDraft!: (data: { history: string[]; draft: string }) => void;
    h.getPromptHistory.mockImplementation(() => new Promise((resolve) => { resolveDraft = resolve; }));
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} isUnbornSession />);
    await attachPhoto();

    fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => { resolveDraft({ history: [], draft: 'an older new-conversation draft' }); });
    expect(textarea()).toHaveValue('');

    rerender(<ChatInput onSend={onSend} sendReady isUnbornSession />);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'photo.png' })]);
  });
});
