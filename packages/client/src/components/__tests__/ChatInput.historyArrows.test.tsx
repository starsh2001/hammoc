/**
 * ChatInput keyboard prompt history — ArrowUp/Down stepping (RU-03.3 v2 #25).
 *
 * A recalled entry lands with the cursor at its end, so the old "cursor at the
 * very start" rule made every further step cost a second ArrowUp. While stepping
 * through unedited recalled entries, Up steps from the first line and Down from
 * the last; entering history still needs the cursor at the very start.
 *
 * The history hook is replaced by a small stateful stand-in with the real hook's
 * index rules, so these tests pin ChatInput's key handling, not the hook.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChatInput } from '../ChatInput';

const hist = vi.hoisted(() => ({ entries: [] as string[] }));

vi.mock('../../hooks/useSpeechRecognition', () => ({
  getSpeechLang: () => 'ko-KR',
  useSpeechRecognition: () => ({ isSupported: false, isListening: false, error: null, toggle: vi.fn(), stop: vi.fn() }),
}));

vi.mock('../../stores/chatStore', () => ({
  useChatStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({ isSessionLocked: false }),
    { getState: () => ({ isSessionLocked: false }) },
  ),
}));

vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ isConnected: true }),
}));

vi.mock('../../hooks/useClickOutside', () => ({
  useClickOutside: vi.fn(),
}));

vi.mock('../../hooks/usePromptHistory', async () => {
  const React = await import('react');
  return {
    usePromptHistory: () => {
      const [index, setIndex] = React.useState(-1);
      const draft = React.useRef('');
      const history = hist.entries;
      return {
        addToHistory: vi.fn(),
        navigateUp: (current: string): string | null => {
          if (history.length === 0) return null;
          if (index === -1) {
            draft.current = current;
            setIndex(history.length - 1);
            return history[history.length - 1];
          }
          if (index > 0) {
            setIndex(index - 1);
            return history[index - 1];
          }
          return null;
        },
        navigateDown: (): string | null => {
          if (index === -1) return null;
          if (index < history.length - 1) {
            setIndex(index + 1);
            return history[index + 1];
          }
          setIndex(-1);
          return draft.current;
        },
        resetNavigation: () => setIndex(-1),
        getHistory: () => history.slice(),
        hasHistory: history.length > 0,
        isNavigating: index !== -1,
        saveDraft: vi.fn(),
        clearDraft: vi.fn(),
      };
    },
  };
});

function textbox(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: '메시지 입력' }) as HTMLTextAreaElement;
}

function up(el: HTMLTextAreaElement) {
  fireEvent.keyDown(el, { key: 'ArrowUp', code: 'ArrowUp' });
}

function down(el: HTMLTextAreaElement) {
  fireEvent.keyDown(el, { key: 'ArrowDown', code: 'ArrowDown' });
}

/** Where a real caret lands after the value is replaced: the end. */
function caretToEnd(el: HTMLTextAreaElement) {
  el.setSelectionRange(el.value.length, el.value.length);
}

describe('ChatInput keyboard prompt history (RU-03.3 v2 #25)', () => {
  beforeEach(() => {
    hist.entries = ['first history entry', 'second history entry'];
  });

  it('one ArrowUp per step: Up, Up reaches the older entry', () => {
    render(<ChatInput onSend={vi.fn()} />);
    const el = textbox();

    up(el);
    expect(el).toHaveValue('second history entry');
    caretToEnd(el);

    up(el);
    expect(el).toHaveValue('first history entry');
  });

  it('Up, Up, Down returns to the newer entry, and one more Down restores the draft', () => {
    render(<ChatInput onSend={vi.fn()} />);
    const el = textbox();

    up(el);
    caretToEnd(el);
    up(el);
    expect(el).toHaveValue('first history entry');

    // A caret left at the start of the entry (e.g. by the browser) must not cost
    // Down an extra press either — a one-line entry is its own last line.
    el.setSelectionRange(0, 0);
    down(el);
    expect(el).toHaveValue('second history entry');

    caretToEnd(el);
    down(el);
    expect(el).toHaveValue('');
  });

  it('a multi-line entry moves between lines first, then steps from its first line', () => {
    hist.entries = ['older entry', 'line one\nline two'];
    render(<ChatInput onSend={vi.fn()} />);
    const el = textbox();

    up(el);
    expect(el).toHaveValue('line one\nline two');
    caretToEnd(el); // caret on the second line

    up(el);
    expect(el).toHaveValue('line one\nline two'); // native line move, no step

    el.setSelectionRange(3, 3); // caret on the first line, not at its start
    up(el);
    expect(el).toHaveValue('older entry');
  });

  it('outside history, ArrowUp with the caret at the end does not enter history', () => {
    render(<ChatInput onSend={vi.fn()} />);
    const el = textbox();

    fireEvent.change(el, { target: { value: 'my own text' } });
    caretToEnd(el);
    up(el);
    expect(el).toHaveValue('my own text');
  });

  it('after editing a recalled entry, the entry rule (caret at the very start) is back', () => {
    render(<ChatInput onSend={vi.fn()} />);
    const el = textbox();

    up(el);
    fireEvent.change(el, { target: { value: 'second history entry!' } });
    caretToEnd(el);
    up(el);
    expect(el).toHaveValue('second history entry!');
  });
});
