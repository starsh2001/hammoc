/**
 * RU-03.2.1 v2 verify16 #23 — a submit made before the page can send.
 *
 * The input used to hand such a submit to the page and empty itself: the page kept it
 * in a queue nothing showed, and a conversation switch threw the queue away — the
 * person's text was gone with no trace. Now the input holds it (text kept, editing
 * locked, a waiting send button) and sends it itself once the page is ready, and only
 * in the conversation it was written in. A send the page refuses keeps the text too.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';

const h = vi.hoisted(() => ({ addToHistory: vi.fn(), clearDraft: vi.fn() }));

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
vi.mock('../../hooks/useSpeechRecognition', () => ({
  getSpeechLang: () => 'ko-KR',
  useSpeechRecognition: () => ({ isSupported: false, isListening: false, error: null, toggle: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: h.addToHistory,
    navigateUp: vi.fn().mockReturnValue(null),
    navigateDown: vi.fn().mockReturnValue(null),
    resetNavigation: vi.fn(),
    getHistory: vi.fn().mockReturnValue([]),
    hasHistory: false,
    isNavigating: false,
    saveDraft: vi.fn(),
    clearDraft: h.clearDraft,
  }),
}));
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

const textarea = () => document.querySelector('textarea')!;
const type = (value: string) => fireEvent.change(textarea(), { target: { value } });
const pressEnter = () => fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });

let goTo: (path: string) => void = () => {};
function Navigator() {
  const navigate = useNavigate();
  goTo = (path) => navigate(path);
  return null;
}

function renderInput(props: { onSend: (c: string) => boolean | void; sendReady: boolean; sendBlocked?: boolean; controlsPending?: boolean }) {
  const tree = (p: typeof props) => (
    <MemoryRouter initialEntries={['/project/p/session/s1']}>
      <Navigator />
      <Routes>
        <Route path="/project/:projectSlug/session/:sessionId" element={<ChatInput onSend={p.onSend} sendReady={p.sendReady} sendBlocked={p.sendBlocked} controlsPending={p.controlsPending} />} />
      </Routes>
    </MemoryRouter>
  );
  const utils = render(tree(props));
  return { ...utils, rerenderWith: (p: typeof props) => utils.rerender(tree(p)) };
}

describe('ChatInput — held submit before the page can send (RU-03.2.1 v2 verify16 #23)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null });
  });

  it('keeps the text, locked, with a waiting send button — and sends it exactly once when ready', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: false });
    type('first message');
    pressEnter();

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue('first message');
    expect(textarea()).toHaveAttribute('readonly');
    expect(screen.getByTestId('send-waiting')).toBeDisabled();
    expect(h.clearDraft).not.toHaveBeenCalled();

    rerenderWith({ onSend, sendReady: true });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('first message', undefined);
    expect(textarea()).toHaveValue('');
    expect(h.clearDraft).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('send-waiting')).toBeNull();
  });

  it('does not send a held submit into another conversation — the text stays the draft it was', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: false });
    type('do not lose me');
    pressEnter();

    act(() => goTo('/project/p/session/s2'));
    rerenderWith({ onSend, sendReady: true });

    expect(onSend).not.toHaveBeenCalled();
    // Never cleared: the draft of the conversation it was written in still holds it.
    expect(h.clearDraft).not.toHaveBeenCalled();
    expect(screen.queryByTestId('send-waiting')).toBeNull();
  });

  it('keeps the text when the page refuses the send', () => {
    const onSend = vi.fn(() => false);
    renderInput({ onSend, sendReady: true });
    type('refused');
    pressEnter();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(textarea()).toHaveValue('refused');
    expect(h.clearDraft).not.toHaveBeenCalled();
    expect(h.addToHistory).not.toHaveBeenCalled();
  });
});

// RU-03.2.1 v2 verify51 #49: the page cannot send and no wait will change that (the
// project list read failed). The input held such a submit for good — editing locked, a
// waiting button, no way out but leaving. A hold is only for a wait that ends.
describe('ChatInput — a send the page cannot take for now (RU-03.2.1 v2 verify51 #49)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null });
  });

  it('does not hold a submit while sends are blocked — the text stays editable, nothing goes out', () => {
    const onSend = vi.fn(() => true);
    renderInput({ onSend, sendReady: false, sendBlocked: true });
    type('cannot go yet');
    pressEnter();

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue('cannot go yet');
    expect(textarea()).not.toHaveAttribute('readonly');
    expect(screen.queryByTestId('send-waiting')).toBeNull();
    expect(h.clearDraft).not.toHaveBeenCalled();
  });

  it('lets a held submit go when the wait ends in a block — the text back, editable, unsent', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: false });
    type('held then blocked');
    pressEnter();
    expect(textarea()).toHaveAttribute('readonly');

    rerenderWith({ onSend, sendReady: false, sendBlocked: true });

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue('held then blocked');
    expect(textarea()).not.toHaveAttribute('readonly');
    expect(screen.queryByTestId('send-waiting')).toBeNull();

    // The block lifts (the list read again) — the person sends it again, once.
    rerenderWith({ onSend, sendReady: true, sendBlocked: false });
    expect(onSend).not.toHaveBeenCalled();
    pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('held then blocked', undefined);
  });

  it('keeps the control row in place but hidden while the conversation kind is not known', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: true, controlsPending: true });
    const row = screen.getByTestId('input-controls-row');
    expect(row.className.split(/\s+/)).toContain('invisible');
    expect(row).toHaveAttribute('aria-hidden', 'true');

    rerenderWith({ onSend, sendReady: true, controlsPending: false });
    expect(screen.getByTestId('input-controls-row').className.split(/\s+/)).not.toContain('invisible');
  });
});
