/**
 * RU-03.3 v2 verdict fixes — the composer's palette refresh, draft path,
 * attachment caps / reads in flight, send button and confirmed re-submit.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { SlashCommand, StarCommand } from '@hammoc/shared';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';
import { hasUnsavedEdits } from '../../utils/unsavedEdits';

const h = vi.hoisted(() => ({
  onTranscript: undefined as ((text: string) => void) | undefined,
  saveDraft: vi.fn(),
  clearDraft: vi.fn(),
  toastWarning: vi.fn(),
  /** The tab's saved draft the prompt-history hook puts in a box drawn (undefined: none). */
  draft: undefined as string | undefined,
  /** A box with no copy of the draft in this tab: it fills from the server's read, later. */
  serverDraftLater: false,
  deliverServerDraft: undefined as ((draft: string | undefined) => void) | undefined,
}));

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { warning: h.toastWarning, error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
vi.mock('../../hooks/useSpeechRecognition', () => ({
  getSpeechLang: () => 'ko-KR',
  useSpeechRecognition: (opts: { onTranscript: (text: string) => void }) => {
    h.onTranscript = opts.onTranscript;
    return { isSupported: false, isListening: false, error: null, toggle: vi.fn(), stop: vi.fn() };
  },
}));
vi.mock('../../hooks/usePromptHistory', async () => {
  const { useEffect, useState } = await import('react');
  return {
    usePromptHistory: (setContent?: (value: string) => void) => {
      const [draftSettled, setDraftSettled] = useState(false);
      // As the real hook: the saved draft goes into the box in an effect after it is drawn —
      // the tab's copy at once, the server's saved draft when its read comes back
      // (`h.serverDraftLater`: the test hands it in by `h.deliverServerDraft`).
      useEffect(() => {
        if (h.serverDraftLater) {
          h.deliverServerDraft = (draft) => {
            if (draft !== undefined) setContent?.(draft);
            setDraftSettled(true);
          };
          return;
        }
        if (h.draft !== undefined) setContent?.(h.draft);
        setDraftSettled(true);
      }, [setContent]);
      return {
        addToHistory: vi.fn(),
        navigateUp: vi.fn().mockReturnValue(null),
        navigateDown: vi.fn().mockReturnValue(null),
        resetNavigation: vi.fn(),
        getHistory: vi.fn().mockReturnValue([]),
        hasHistory: false,
        isNavigating: false,
        saveDraft: h.saveDraft,
        clearDraft: h.clearDraft,
        draftSettled,
      };
    },
  };
});
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

const commands: SlashCommand[] = [
  { command: '/BMad:agents:pm', name: 'PM', description: 'Product Manager', category: 'agent' },
  { command: '/BMad:tasks:create-doc', name: 'create-doc', description: 'Create document task', category: 'task' },
];

// The textarea turns into a combobox while a palette is open — find it by tag.
const textarea = () => document.querySelector('textarea')!;
const type = (value: string) => fireEvent.change(textarea(), { target: { value } });

// The server's `codex:writer-lock:resent` as the screen hands it to the store — a new resend
// per call unless `id` names one again (RU-01.2.1 v2 verify40: delivered again on a join,
// and with `back` when the resend was refused again).
let resendSeq = 0;
function resend(content: string, opts: { id?: string; back?: boolean } = {}): string {
  const id = opts.id ?? `resend-${++resendSeq}`;
  useChatStore.getState().noteRefusedInputResent({ sessionId: 's1', id, content, ...(opts.back ? { back: true as const } : {}) });
  return id;
}

describe('ChatInput — RU-03.3 v2 composer guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.draft = undefined;
    h.serverDraftLater = false;
    h.deliverServerDraft = undefined;
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null, refusedInputResent: null });
  });

  describe('palette list refresh (#2·#13)', () => {
    it('refreshes the command list once per palette opening, not per keystroke', () => {
      const onCommandRefresh = vi.fn();
      render(<ChatInput onSend={vi.fn()} commands={commands} onCommandRefresh={onCommandRefresh} />);

      type('/');
      type('/B');
      type('/BM');
      type('/BMa');
      expect(onCommandRefresh).toHaveBeenCalledTimes(1);

      // Closing (a space ends the command word) and reopening asks again.
      type('/BMa ');
      type('/');
      expect(onCommandRefresh).toHaveBeenCalledTimes(2);
    });

    it('does not refetch when a list reply rebuilds the active agent and its star commands', () => {
      const onCommandRefresh = vi.fn();
      const agent = (): SlashCommand => ({ ...commands[0] });
      const stars = (): StarCommand[] => [{ agentId: 'pm', command: 'help', description: 'Help' }];
      const { rerender } = render(
        <ChatInput onSend={vi.fn()} commands={[...commands]} onCommandRefresh={onCommandRefresh} activeAgent={agent()} starCommands={stars()} />,
      );
      type('/');
      // Each reply hands down fresh array / object references — the shape of the
      // endless refetch loop in an agent session.
      for (let i = 0; i < 3; i++) {
        rerender(
          <ChatInput onSend={vi.fn()} commands={[...commands]} onCommandRefresh={onCommandRefresh} activeAgent={agent()} starCommands={stars()} />,
        );
      }
      expect(onCommandRefresh).toHaveBeenCalledTimes(1);
    });

    it('asks for the list when typing "/" even while it is empty (a failed first fetch recovers)', () => {
      const onCommandRefresh = vi.fn();
      render(<ChatInput onSend={vi.fn()} commands={[]} onCommandRefresh={onCommandRefresh} />);

      type('/');
      expect(onCommandRefresh).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    });

    it('refreshes the snippet list once per palette opening', () => {
      const onSnippetRefresh = vi.fn();
      render(<ChatInput onSend={vi.fn()} onSnippetRefresh={onSnippetRefresh} />);

      type('%');
      type('%r');
      type('%re');
      expect(onSnippetRefresh).toHaveBeenCalledTimes(1);
    });
  });

  describe('draft path (#3)', () => {
    it('saves a voice transcript as the draft', () => {
      render(<ChatInput onSend={vi.fn()} />);
      type('hello');
      act(() => { h.onTranscript?.('world'); });

      expect(textarea()).toHaveValue('hello world');
      expect(h.saveDraft).toHaveBeenLastCalledWith('hello world');
    });

    it('two transcripts before a re-render still append to each other', () => {
      render(<ChatInput onSend={vi.fn()} />);
      act(() => {
        h.onTranscript?.('one');
        h.onTranscript?.('two');
      });
      expect(textarea()).toHaveValue('one two');
      expect(h.saveDraft).toHaveBeenLastCalledWith('one two');
    });

    it('saves a command palette pick as the draft', () => {
      render(<ChatInput onSend={vi.fn()} commands={commands} />);
      type('/');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });

      expect(textarea()).toHaveValue('/BMad:agents:pm ');
      expect(h.saveDraft).toHaveBeenLastCalledWith('/BMad:agents:pm ');
    });

    it('saves a snippet palette pick as the draft', () => {
      render(<ChatInput onSend={vi.fn()} snippets={[{ name: 'review', source: 'project' }]} />);
      type('%');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });

      expect(textarea()).toHaveValue('%review ');
      expect(h.saveDraft).toHaveBeenLastCalledWith('%review ');
    });
  });

  describe('attachments (#4·#5·#21)', () => {
    let textBytes: ArrayBuffer;
    beforeEach(() => {
      textBytes = new TextEncoder().encode('hello').buffer as ArrayBuffer;
      vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
        const reader = {
          readAsDataURL: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: 'data:image/png;base64,iVBORw0KGgo=', configurable: true });
              this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
            }, 10);
          }),
          readAsArrayBuffer: vi.fn(function (this: FileReader) {
            setTimeout(() => {
              Object.defineProperty(this, 'result', { value: textBytes, configurable: true });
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
      vi.restoreAllMocks();
    });

    const image = (name: string, bytes = 1024) => new File([new Uint8Array(bytes)], name, { type: 'image/png' });
    const attach = (files: File[]) => fireEvent.change(screen.getByTestId('file-input'), { target: { files } });

    it('holds the count cap when two batches are read at the same time', async () => {
      render(<ChatInput onSend={vi.fn()} />);
      await act(async () => {
        attach([image('a1.png'), image('a2.png'), image('a3.png')]);
        attach([image('b1.png'), image('b2.png'), image('b3.png')]);
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(screen.getAllByRole('img')).toHaveLength(5);
      expect(screen.getByTestId('validation-error')).toBeInTheDocument();
    });

    it('holds the total size cap on the size AFTER the UTF-8 re-encode', async () => {
      // 8 MiB of EUC-KR Hangul (2 bytes per syllable) re-encodes to 12 MiB of UTF-8
      // (3 bytes): 9 MiB image + 8 MiB raw passes the early check, 9 + 12 does not.
      const MiB = 1024 * 1024;
      const euc = new Uint8Array(8 * MiB);
      for (let i = 0; i < euc.length; i += 2) { euc[i] = 0xc7; euc[i + 1] = 0xd1; }
      textBytes = euc.buffer as ArrayBuffer;
      const onSend = vi.fn();
      render(<ChatInput onSend={onSend} />);

      await act(async () => {
        attach([image('big.png', 9 * MiB), new File([euc], 'legacy.txt', { type: 'text/plain' })]);
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(screen.getByTestId('validation-error')).toHaveTextContent(/20MB/);
      expect(screen.queryByTestId('text-attachment-preview')).not.toBeInTheDocument();
      expect(screen.getAllByRole('img')).toHaveLength(1);
    });

    it('does not send while a file is still being read', async () => {
      const onSend = vi.fn();
      render(<ChatInput onSend={onSend} />);
      await act(async () => {
        attach([image('late.png')]);
      });
      type('see attached');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });

      expect(onSend).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: '전송' })).toBeDisabled();

      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('see attached', [expect.objectContaining({ name: 'late.png' })]);
    });

    it('RU-01.2.1 v2 verify2 #34 a send the server refused gets its attachment back with its text', async () => {
      const onSend = vi.fn();
      render(<ChatInput onSend={onSend} />);
      await act(async () => {
        attach([image('shot.png')]);
        await vi.advanceTimersByTimeAsync(50);
      });
      type('look at this');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('look at this', [expect.objectContaining({ name: 'shot.png' })]);
      expect(screen.queryAllByRole('img')).toHaveLength(0);

      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      expect(textarea()).toHaveValue('look at this');
      expect(screen.getAllByRole('img')).toHaveLength(1);
    });

    it('RU-03.3 v2 #31 a refused send of attachments alone gets them back, leaving the text typed since', async () => {
      const onSend = vi.fn();
      render(<ChatInput onSend={onSend} />);
      await act(async () => {
        attach([image('shot.png')]);
        await vi.advanceTimersByTimeAsync(50);
      });
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'shot.png' })]);
      expect(screen.queryAllByRole('img')).toHaveLength(0);
      type('meanwhile');

      // The server hands back the text it was sent — empty here.
      act(() => { useChatStore.getState().restoreInput('', { refused: true }); });
      expect(screen.getAllByRole('img')).toHaveLength(1);
      expect(textarea()).toHaveValue('meanwhile');
      expect(useChatStore.getState().inputRestore).toBeNull();
    });

    it('RU-03.3 v2 #31 an empty hand-back that is not a refusal brings nothing back', async () => {
      render(<ChatInput onSend={vi.fn()} />);
      await act(async () => {
        attach([image('shot.png')]);
        await vi.advanceTimersByTimeAsync(50);
      });
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });

      act(() => { useChatStore.getState().restoreInput(''); });
      expect(useChatStore.getState().inputRestore).toBeNull();
      expect(screen.queryAllByRole('img')).toHaveLength(0);
    });

    // RU-01.2.1 v2 verify38 #52: the Codex writer-lock card resends the refused message.
    async function sendRefused() {
      render(<ChatInput onSend={vi.fn()} />);
      await act(async () => {
        attach([image('shot.png')]);
        await vi.advanceTimersByTimeAsync(50);
      });
      type('look at this');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      expect(textarea()).toHaveValue('look at this');
      expect(screen.getAllByRole('img')).toHaveLength(1);
    }

    it('RU-01.2.1 v2 verify38 #52 the card\'s resend takes the returned copy out of the box; a second refusal brings it back once', async () => {
      await sendRefused();
      act(() => { resend('look at this'); });
      expect(textarea()).toHaveValue('');
      expect(screen.queryAllByRole('img')).toHaveLength(0);

      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      expect(textarea()).toHaveValue('look at this');
      expect(screen.getAllByRole('img')).toHaveLength(1);
    });

    it('RU-01.2.1 v2 verify38 #52 a returned copy the person changed stays, and a refused resend adds no second copy', async () => {
      await sendRefused();
      type('look at this, the left half');
      act(() => { resend('look at this'); });
      expect(textarea()).toHaveValue('look at this, the left half');
      expect(screen.getAllByRole('img')).toHaveLength(1);

      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      expect(textarea()).toHaveValue('look at this, the left half');
      expect(screen.getAllByRole('img')).toHaveLength(1);
      expect(useChatStore.getState().inputRestore).toBeNull();
    });

    // RU-01.2.1 v2 verify39 #52: the box that got the copy back is drawn again (a reload,
    // another screen) and filled from its saved draft, or another tab or device holds the
    // copy through that draft — neither remembers the return.
    it('RU-01.2.1 v2 verify39 #52 a box drawn again takes back the copy its draft holds; a second refusal brings it back once', () => {
      const { unmount } = render(<ChatInput onSend={vi.fn()} />);
      type('look at this');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      unmount();

      render(<ChatInput onSend={vi.fn()} />);
      type('look at this'); // the saved draft fills the new box
      h.clearDraft.mockClear();
      act(() => { resend('look at this'); });
      expect(textarea()).toHaveValue('');
      expect(h.clearDraft).toHaveBeenCalled();

      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      expect(textarea()).toHaveValue('look at this');
    });

    it('RU-01.2.1 v2 verify39 #52 a box that never saw the return takes back only the copy as a refusal puts it', () => {
      render(<ChatInput onSend={vi.fn()} />);
      type('my notes\n\nlook at this');
      act(() => { resend('look at this'); });
      expect(textarea()).toHaveValue('my notes');
      expect(h.saveDraft).toHaveBeenLastCalledWith('my notes');

      // A changed copy, or other text, is the person's — it stays.
      type('look at this, the left half');
      act(() => { resend('look at this'); });
      expect(textarea()).toHaveValue('look at this, the left half');
      type('something else');
      act(() => { resend(''); });
      expect(textarea()).toHaveValue('something else');
    });

    it('RU-01.2.1 v2 verify39 #52 a resend and its refusal drawn in one render leave one copy and its attachment', async () => {
      await sendRefused();
      act(() => {
        resend('look at this');
        useChatStore.getState().restoreInput('look at this', { refused: true });
      });
      expect(textarea()).toHaveValue('look at this');
      expect(screen.getAllByRole('img')).toHaveLength(1);
    });

    // RU-01.2.1 v2 verify40 #52: the tab was on another screen or offline when the resend
    // went — opening the conversation hands it the kept resend with the join, while the
    // loading stand-in is up, and the box drawn after it fills from the tab's draft.
    it('RU-01.2.1 v2 verify40 #52 a resend that went before the box was drawn takes back the copy its draft puts in', () => {
      act(() => { resend('look at this'); });
      const standIn = render(<ChatInput onSend={vi.fn()} disabled promptHistoryEnabled={false} actionsDisabled />);
      standIn.unmount();

      h.draft = 'look at this';
      render(<ChatInput onSend={vi.fn()} />);
      expect(textarea()).toHaveValue('');
      expect(h.clearDraft).toHaveBeenCalled();
    });

    // RU-01.2.1 v2 verify41 #52: a box with no copy of the draft in this tab (a reload, a
    // reopened browser, another device) is filled from the server's saved draft when its
    // read comes back — after the kept resend is already here.
    it('RU-01.2.1 v2 verify41 #52 a kept resend waits for the server draft of a box with no copy, then takes it back', () => {
      act(() => { resend('look at this'); });
      h.serverDraftLater = true;
      render(<ChatInput onSend={vi.fn()} />);
      expect(textarea()).toHaveValue('');
      expect(h.clearDraft).not.toHaveBeenCalled();

      act(() => { h.deliverServerDraft!('look at this'); });
      expect(textarea()).toHaveValue('');
      expect(h.clearDraft).toHaveBeenCalled();
    });

    it('RU-01.2.1 v2 verify41 #52 a server draft changed since stays when it arrives after the kept resend', () => {
      act(() => { resend('look at this'); });
      h.serverDraftLater = true;
      render(<ChatInput onSend={vi.fn()} />);
      act(() => { h.deliverServerDraft!('my notes\n\nlook at this, the left half'); });
      expect(textarea()).toHaveValue('my notes\n\nlook at this, the left half');
    });

    it('RU-01.2.1 v2 verify40 #52 a draft changed since stays; a resend handled once is not handled again', () => {
      h.draft = 'look at this, the left half';
      const first = render(<ChatInput onSend={vi.fn()} />);
      let id = '';
      act(() => { id = resend('look at this'); });
      expect(textarea()).toHaveValue('look at this, the left half');
      first.unmount();

      h.draft = 'look at this';
      const second = render(<ChatInput onSend={vi.fn()} />);
      act(() => { resend('look at this', { id: 'resend-taken' }); });
      expect(textarea()).toHaveValue('');
      second.unmount();

      // The person types the same text again; a later join hands the same resends again.
      h.draft = 'look at this';
      render(<ChatInput onSend={vi.fn()} />);
      act(() => { resend('look at this', { id: 'resend-taken' }); });
      act(() => { resend('look at this', { id }); });
      expect(textarea()).toHaveValue('look at this');
    });

    // RU-01.2.1 v2 verify40 신규-A: the resend was pressed in another tab and refused again —
    // the refusal goes to that tab only; this box is told and puts back what it took.
    it('RU-01.2.1 v2 verify40 신규-A a resend refused elsewhere gives this box back its text and attachment, once', async () => {
      await sendRefused();
      let id = '';
      act(() => { id = resend('look at this'); });
      expect(textarea()).toHaveValue('');
      expect(screen.queryAllByRole('img')).toHaveLength(0);

      act(() => { resend('look at this', { id, back: true }); });
      expect(textarea()).toHaveValue('look at this');
      expect(screen.getAllByRole('img')).toHaveLength(1);
      expect(h.saveDraft).toHaveBeenLastCalledWith('look at this');

      // Delivered again (a reconnect's join) — no second copy.
      act(() => { resend('look at this', { id, back: true }); });
      expect(textarea()).toHaveValue('look at this');
      expect(screen.getAllByRole('img')).toHaveLength(1);

      // The next resend takes it out again, attachment included.
      act(() => { resend('look at this'); });
      expect(textarea()).toHaveValue('');
      expect(screen.queryAllByRole('img')).toHaveLength(0);
    });

    it('RU-01.2.1 v2 verify40 신규-A a copy taken back from below typed text comes back below what is typed since', () => {
      render(<ChatInput onSend={vi.fn()} />);
      type('my notes\n\nlook at this');
      let id = '';
      act(() => { id = resend('look at this'); });
      expect(textarea()).toHaveValue('my notes');
      type('my notes, more');
      act(() => { resend('look at this', { id, back: true }); });
      expect(textarea()).toHaveValue('my notes, more\n\nlook at this');
    });

    it('RU-01.2.1 v2 verify40 신규-A the tab that pressed the button gets its copy back by the refusal; a later back adds none', () => {
      render(<ChatInput onSend={vi.fn()} />);
      type('look at this');
      let id = '';
      act(() => { id = resend('look at this'); });
      expect(textarea()).toHaveValue('');
      act(() => { useChatStore.getState().restoreInput('look at this', { refused: true }); });
      expect(textarea()).toHaveValue('look at this');

      act(() => { resend('look at this', { id, back: true }); });
      expect(textarea()).toHaveValue('look at this');
    });

    it('RU-01.2.1 v2 verify2 #34 text handed back for another reason does not bring the last send\'s attachment', async () => {
      render(<ChatInput onSend={vi.fn()} />);
      await act(async () => {
        attach([image('shot.png')]);
        await vi.advanceTimersByTimeAsync(50);
      });
      type('look at this');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });

      act(() => { useChatStore.getState().restoreInput('a dropped steer'); });
      act(() => { useChatStore.getState().restoreInput('another refused message', { refused: true }); });
      expect(screen.queryAllByRole('img')).toHaveLength(0);
    });

    it('SR-D v2 #22 an attachment not sent yet holds back the new-version reload', async () => {
      // The attachments live only in this component — a reload onto a new build would drop them.
      const onSend = vi.fn();
      render(<ChatInput onSend={onSend} />);
      expect(hasUnsavedEdits()).toBe(false);

      await act(async () => {
        attach([image('shot.png')]);
      });
      expect(hasUnsavedEdits()).toBe(true); // still being read
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(hasUnsavedEdits()).toBe(true);

      type('see attached');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      expect(onSend).toHaveBeenCalled();
      expect(hasUnsavedEdits()).toBe(false);
    });

    it('refuses a Latin-1 file that merely happens to decode as EUC-KR', async () => {
      // "Größe" in Windows-1252: F6 DF is a valid EUC-KR pair (秤).
      textBytes = Uint8Array.from([0x47, 0x72, 0xf6, 0xdf, 0x65]).buffer as ArrayBuffer;
      render(<ChatInput onSend={vi.fn()} />);
      await act(async () => {
        attach([new File([new Uint8Array(textBytes)], 'de.txt', { type: 'text/plain' })]);
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(screen.getByText('de.txt을(를) UTF-8 또는 EUC-KR 텍스트로 해석할 수 없습니다')).toBeInTheDocument();
      expect(screen.queryByTestId('text-attachment-preview')).not.toBeInTheDocument();
    });
  });

  describe('send button and confirmed re-submit (#14·#15)', () => {
    it('the send button is disabled while viewing a non-active branch', () => {
      const { rerender } = render(<ChatInput onSend={vi.fn()} />);
      type('draft');
      expect(screen.getByRole('button', { name: '전송' })).toBeEnabled();

      rerender(<ChatInput onSend={vi.fn()} actionsDisabled />);
      expect(screen.getByRole('button', { name: '전송' })).toBeDisabled();
    });

    it('reports a confirmed command that a turn started meanwhile refused', () => {
      const onSend = vi.fn();
      const { rerender } = render(<ChatInput onSend={onSend} />);
      type('/code-review');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      // Another tab / a runner starts a turn in this session while the modal is open.
      rerender(<ChatInput onSend={onSend} isStreaming onAbort={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: '실행' }));

      expect(onSend).not.toHaveBeenCalled();
      expect(h.toastWarning).toHaveBeenCalledWith(expect.stringContaining('전송하지 못했습니다'));
      expect(textarea()).toHaveValue('/code-review');
    });

    it('does not report a confirmed command that was sent', () => {
      const onSend = vi.fn();
      render(<ChatInput onSend={onSend} />);
      type('/code-review');
      fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: '실행' }));

      expect(onSend).toHaveBeenCalledWith('/code-review', undefined);
      expect(h.toastWarning).not.toHaveBeenCalled();
    });
  });
});
