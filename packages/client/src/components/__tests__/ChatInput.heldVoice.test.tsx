/**
 * RU-03.2.1 v2 verify17 신규-보류중음성 — a held submit is the message as it was sent.
 *
 * The hold (verify16 #23) locked only typing: voice input kept listening and appended
 * what was said after the submit to the "locked" text, and ArrowUp history recall
 * replaced it — the message that went out once the page was ready was not the one
 * the person sent. Now the hold stops the voice input as a send does, every writer of
 * the message respects it, and a transcript of words heard before the submit lands
 * after the message (in the emptied input), not inside it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

const h = vi.hoisted(() => ({
  stop: vi.fn(),
  onTranscript: null as ((text: string) => void) | null,
  navigateUp: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
vi.mock('../../hooks/useSpeechRecognition', () => ({
  getSpeechLang: () => 'ko-KR',
  useSpeechRecognition: ({ onTranscript }: { onTranscript: (text: string) => void }) => {
    h.onTranscript = onTranscript;
    return { isSupported: true, isListening: true, error: null, toggle: vi.fn(), stop: h.stop };
  },
}));
vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: vi.fn(),
    navigateUp: h.navigateUp,
    navigateDown: vi.fn().mockReturnValue(null),
    resetNavigation: vi.fn(),
    getHistory: vi.fn().mockReturnValue([]),
    hasHistory: true,
    isNavigating: false,
    saveDraft: vi.fn(),
    clearDraft: vi.fn(),
  }),
}));
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

const textarea = () => document.querySelector('textarea')!;
const pressEnter = () => fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
const transcribe = (text: string) => act(() => h.onTranscript!(text));

function renderInput(props: { onSend: (c: string) => boolean | void; sendReady: boolean }) {
  const tree = (p: typeof props) => (
    <MemoryRouter initialEntries={['/project/p/session/s1']}>
      <Routes>
        <Route path="/project/:projectSlug/session/:sessionId" element={<ChatInput onSend={p.onSend} sendReady={p.sendReady} />} />
      </Routes>
    </MemoryRouter>
  );
  const utils = render(tree(props));
  return { ...utils, rerenderWith: (p: typeof props) => utils.rerender(tree(p)) };
}

describe('ChatInput — nothing changes a held submit (RU-03.2.1 v2 verify17 신규-보류중음성)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.navigateUp.mockReturnValue('an older prompt');
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null });
  });

  it('stops the voice input at the hold, keeps later transcripts out of the message, and lands them after it', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: false });
    transcribe('dictated message');
    expect(textarea()).toHaveValue('dictated message');

    pressEnter();
    expect(onSend).not.toHaveBeenCalled();
    expect(h.stop).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /voice|음성/i })).toBeDisabled();

    // The recognizer finishes what it heard: the held text does not change.
    transcribe('words heard late');
    expect(textarea()).toHaveValue('dictated message');

    rerenderWith({ onSend, sendReady: true });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('dictated message', undefined);
    // Where an immediate send would have put it: the input after the message.
    expect(textarea()).toHaveValue('words heard late');
  });

  it('does not let ArrowUp history recall replace the held text', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: false });
    fireEvent.change(textarea(), { target: { value: 'typed message' } });
    pressEnter();

    textarea().setSelectionRange(0, 0);
    fireEvent.keyDown(textarea(), { key: 'ArrowUp', code: 'ArrowUp' });
    expect(h.navigateUp).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue('typed message');

    rerenderWith({ onSend, sendReady: true });
    expect(onSend).toHaveBeenCalledWith('typed message', undefined);
  });
});
