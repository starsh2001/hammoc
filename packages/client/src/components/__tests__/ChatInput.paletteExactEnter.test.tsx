/**
 * RU-03.3 v2 #40 (verify28) — a name typed out in full in an open palette. The
 * highlight sits on the row the input names exactly (not an earlier partial or
 * preview / description match), and desktop Enter on a row the input already is
 * sends it in one press. Tab still completes, Enter on a row arrowed to still picks
 * it, and touch Enter still picks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { SlashCommand, StarCommand, SnippetItem } from '@hammoc/shared';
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

const snippets: SnippetItem[] = [
  { name: 'r10fast', preview: 'fast reply', source: 'global' },
  { name: 'r10fast-x', preview: 'x', source: 'global' },
  { name: 'r10fast-long', preview: 'long reply', source: 'project' },
  { name: 'daily', preview: 'Daily standup', source: 'bundled' },
  { name: 'a', preview: 'one letter', source: 'global' },
];

const commands: SlashCommand[] = [
  { command: '/review', name: 'review', category: 'builtin' },
  { command: '/rev', name: 'rev', category: 'builtin' },
  { command: '/compactor', name: 'compactor', category: 'builtin' },
  { command: '/usage', name: 'usage', category: 'builtin', aliases: ['stats'] },
];

const starCommands: StarCommand[] = [
  { agentId: 'sm', command: 'draft', description: 'Draft a story, see help' },
  { agentId: 'sm', command: 'help', description: 'Show numbered list of commands' },
];
const activeAgent: SlashCommand = { command: '/BMad:agents:sm', name: 'SM', category: 'agent' };

const realMatchMedia = window.matchMedia;

function setup(extra: Partial<Parameters<typeof ChatInput>[0]> = {}) {
  const onSend = vi.fn();
  render(
    <ChatInput
      onSend={onSend}
      snippets={snippets}
      commands={commands}
      starCommands={starCommands}
      activeAgent={activeAgent}
      {...extra}
    />,
  );
  const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
  return { onSend, textarea };
}

const type = (textarea: HTMLTextAreaElement, value: string) => fireEvent.change(textarea, { target: { value } });
const selectedRow = () => screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true');

describe('ChatInput — Enter on a name typed out in full in an open palette (RU-03.3 v2 #40)', () => {
  beforeEach(() => {
    useChatStore.setState({ currentSessionProvider: 'claude', inputRestore: null, isSessionLocked: false, isStreaming: false });
  });
  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });

  describe('snippets', () => {
    it('highlights the exact row over an earlier project row and sends it in one Enter', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%r10fast');
      // The project group draws first; the exact global row is highlighted and is
      // the row Enter acts on.
      expect(within(selectedRow()!).getByText('r10fast')).toBeInTheDocument();
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith('%r10fast', undefined);
    });

    it('a one-letter name beats rows that only contain it in their name or preview', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%a');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('%a', undefined);
    });

    it('the only matching snippet, typed in full, sends in one Enter', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%daily');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('%daily', undefined);
    });

    it('a partial name still only picks the first row', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%r10');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(textarea.value).toBe('%r10fast-long ');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('Tab on an exact name completes with a space and does not send', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%r10fast');
      fireEvent.keyDown(textarea, { key: 'Tab' });
      expect(textarea.value).toBe('%r10fast ');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('Enter after arrowing to another row picks that row', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%r10fast');
      fireEvent.keyDown(textarea, { key: 'ArrowDown' });
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(textarea.value).toBe('%r10fast-x ');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('a case-only difference moves the highlight but Enter picks (fixing the case)', () => {
      const { onSend, textarea } = setup();
      type(textarea, '%R10FAST');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(textarea.value).toBe('%r10fast ');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('the highlight moves to the exact row when the list arrives after the text', () => {
      const onSend = vi.fn();
      const { rerender } = render(<ChatInput onSend={onSend} snippets={[snippets[2]]} />);
      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
      type(textarea, '%r10fast');
      rerender(<ChatInput onSend={onSend} snippets={snippets} />);
      expect(within(selectedRow()!).getByText('r10fast')).toBeInTheDocument();
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('%r10fast', undefined);
    });

    it('touch Enter on an exact name still picks (Enter is a newline there)', () => {
      window.matchMedia = ((query: string) => ({
        ...realMatchMedia(query),
        matches: query === '(pointer: coarse)',
      })) as typeof window.matchMedia;
      const { onSend, textarea } = setup();
      type(textarea, '%daily');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(textarea.value).toBe('%daily ');
      expect(onSend).not.toHaveBeenCalled();
    });
  });

  describe('slash commands', () => {
    it('`/rev` sends as typed though `/review` is listed first', () => {
      const { onSend, textarea } = setup();
      type(textarea, '/rev');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('/rev', undefined);
    });

    it('`/re` still picks the first row', () => {
      const { onSend, textarea } = setup();
      type(textarea, '/re');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(textarea.value).toBe('/review ');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('a highlighted exact command sends in one Enter', () => {
      const { onSend, textarea } = setup();
      type(textarea, '/compactor');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('/compactor', undefined);
    });

    it('an exact alias of a listed command sends as typed', () => {
      const { onSend, textarea } = setup();
      type(textarea, '/stats');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('/stats', undefined);
    });
  });

  describe('star commands', () => {
    it('`*help` sends as typed though a description match is listed first', () => {
      const { onSend, textarea } = setup();
      type(textarea, '*help');
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('*help', undefined);
    });

    it('Tab on `*help` completes and does not send', () => {
      const { onSend, textarea } = setup();
      type(textarea, '*help');
      fireEvent.keyDown(textarea, { key: 'Tab' });
      expect(textarea.value).toBe('*help ');
      expect(onSend).not.toHaveBeenCalled();
    });
  });
});
