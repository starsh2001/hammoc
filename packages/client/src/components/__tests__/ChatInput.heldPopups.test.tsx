/**
 * RU-03.2.1 v2 verify19 신규-보류중음성 — nothing changes a held message.
 *
 * A held submit keeps the message in the input until the page can send it, then the
 * same submit reads the input again. Every write to the input was a way to change the
 * "sent" message, and each fix closed one entry while another stayed open — last, a
 * palette open at the moment of the hold (in the Hami layout the send button sits
 * inside the palette area, so pressing it does not close the list), a `@` list
 * reopened by moving the caret, a palette reopened by a list reply, the favorites
 * popup. Now every write passes one gate that drops it while the message is held,
 * the `@` hook is locked, and no popup is open or opens during the hold.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { ProjectInfo, SlashCommand, SnippetItem, StarCommand } from '@hammoc/shared';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';

const h = vi.hoisted(() => ({
  params: { projectSlug: 'p', sessionId: 's1' } as { projectSlug?: string; sessionId?: string },
  historySetter: null as ((value: string) => void) | null,
  saveDraft: vi.fn(),
}));

vi.mock('react-router-dom', () => ({ useParams: () => h.params }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));
vi.mock('../../hooks/usePromptHistory', async () => {
  const { useEffect, useRef } = await vi.importActual<typeof import('react')>('react');
  return { usePromptHistory: (setContent?: (value: string) => void) => {
    // The setter the input hands the history hook (a late server draft writes through it).
    h.historySetter = setContent ?? null;
    // Like the real hook: a route change restores that conversation's draft from an
    // effect that runs before the input's own effects (where the hold is let go).
    const routeRef = useRef(h.params.sessionId);
    useEffect(() => {
      if (routeRef.current === h.params.sessionId) return;
      routeRef.current = h.params.sessionId;
      setContent?.(`${h.params.sessionId} draft`);
    });
    return {
      addToHistory: vi.fn(),
      navigateUp: vi.fn().mockReturnValue(null),
      navigateDown: vi.fn().mockReturnValue(null),
      resetNavigation: vi.fn(),
      getHistory: () => [],
      hasHistory: false,
      isNavigating: false,
      saveDraft: h.saveDraft,
      clearDraft: vi.fn(),
    };
  } };
});

const project = (slug: string, originalPath: string): ProjectInfo => ({
  projectSlug: slug, originalPath, sessionCount: 0, lastModified: '2026-10-20T00:00:00.000Z', isBmadProject: false,
} as ProjectInfo);

const PROJECTS = [project('slug-web', 'D:/work/web'), project('slug-app', 'D:/a/app')];
// Stable arrays: a fresh array per render re-runs the palette effect (verify19 note).
const SNIPPETS: SnippetItem[] = [
  { name: 'daily', source: 'project' },
  { name: 'daily-report', source: 'project' },
];
const COMMANDS: SlashCommand[] = [
  { command: '/review', name: 'Review', description: 'Review', category: 'command' } as SlashCommand,
  { command: '/rewind', name: 'Rewind', description: 'Rewind', category: 'command' } as SlashCommand,
];
const AGENT: SlashCommand = { command: '/BMad:agents:sm', name: 'SM', description: 'Scrum Master', category: 'agent' } as SlashCommand;
const STARS: StarCommand[] = [
  { agentId: 'sm', command: 'draft', description: 'Draft' },
  { agentId: 'sm', command: 'drop', description: 'Drop' },
];
const HAMI_LINE = { label: 'Claude · Opus', actionLabel: '실행 설정', onOpen: () => {} };

// By label, not role: the textarea is a combobox while a list is open.
const textarea = () => screen.getByLabelText('메시지 입력', { selector: 'textarea' }) as HTMLTextAreaElement;
const type = (value: string, caret = value.length) => {
  const el = textarea();
  // React fires onSelect only for the focused element.
  el.focus();
  fireEvent.change(el, { target: { value } });
  el.setSelectionRange(caret, caret);
  fireEvent.select(el);
};
// A real press: mousedown (where outside-press handlers close popups), mouseup, click.
// (Without the mouseup React keeps treating the mouse as down and skips onSelect.)
const pressSend = () => {
  const button = screen.getByRole('button', { name: '전송' });
  fireEvent.mouseDown(button);
  fireEvent.mouseUp(button);
  fireEvent.click(button);
};

describe('ChatInput — nothing changes a held message (RU-03.2.1 v2 verify19)', () => {
  beforeEach(() => {
    h.params = { projectSlug: 'p', sessionId: 's1' };
    h.historySetter = null;
    h.saveDraft.mockClear();
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null, isStreaming: false });
    useProjectStore.setState({ projects: PROJECTS, showHidden: false, isLoading: false });
  });

  it('Hami: the snippet list open at the hold closes, its keys pick nothing, and the typed snippet goes out', () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} snippets={SNIPPETS} runSettingsLine={HAMI_LINE} />);
    type('%daily');
    expect(screen.getByTestId('snippet-palette')).toBeInTheDocument();

    pressSend();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('send-waiting')).toBeInTheDocument();
    expect(screen.queryByTestId('snippet-palette')).not.toBeInTheDocument();

    fireEvent.keyDown(textarea(), { key: 'ArrowDown' });
    fireEvent.keyDown(textarea(), { key: 'Tab' });
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(textarea()).toHaveValue('%daily');

    rerender(<ChatInput onSend={onSend} sendReady snippets={SNIPPETS} runSettingsLine={HAMI_LINE} />);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('%daily', undefined);
  });

  it('Hami: the slash and star lists close at the hold too', () => {
    const onSend = vi.fn(() => true);
    const props = { onSend, commands: COMMANDS, starCommands: STARS, activeAgent: AGENT, runSettingsLine: HAMI_LINE };
    const { rerender } = render(<ChatInput {...props} sendReady={false} />);
    type('/re');
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    pressSend();
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(textarea()).toHaveValue('/re');
    rerender(<ChatInput {...props} sendReady />);
    expect(onSend).toHaveBeenLastCalledWith('/re', undefined);

    rerender(<ChatInput {...props} sendReady={false} />);
    type('*dr');
    expect(screen.getByTestId('star-command-palette')).toBeInTheDocument();
    pressSend();
    expect(screen.queryByTestId('star-command-palette')).not.toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: 'Tab' });
    expect(textarea()).toHaveValue('*dr');
    rerender(<ChatInput {...props} sendReady />);
    expect(onSend).toHaveBeenLastCalledWith('*dr', undefined);
  });

  it('Hami: the `@` list closes at the hold — no pick by key, and no reference line on a name typed in full', () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} projectMentions runSettingsLine={HAMI_LINE} />);
    type('look at @web');
    expect(screen.getByRole('listbox', { name: '프로젝트' })).toBeInTheDocument();

    pressSend();
    expect(screen.queryByRole('listbox', { name: '프로젝트' })).not.toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    fireEvent.keyDown(textarea(), { key: 'Tab' });

    rerender(<ChatInput onSend={onSend} sendReady projectMentions runSettingsLine={HAMI_LINE} />);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('look at @web', undefined);
  });

  it('Hami: moving the caret onto an `@` token during the hold does not reopen the list', () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} projectMentions runSettingsLine={HAMI_LINE} />);
    type('look at @we and more', 11);
    // The caret on the token opens the list (the premise); at the end it is shut.
    expect(screen.getByRole('listbox', { name: '프로젝트' })).toBeInTheDocument();
    type('look at @we and more');
    expect(screen.queryByRole('listbox', { name: '프로젝트' })).not.toBeInTheDocument();
    pressSend();
    expect(screen.getByTestId('send-waiting')).toBeInTheDocument();

    // A tap in the read-only text still moves the caret; onto the token it is.
    const el = textarea();
    el.setSelectionRange(11, 11);
    fireEvent.select(el);
    expect(screen.queryByRole('listbox', { name: '프로젝트' })).not.toBeInTheDocument();

    rerender(<ChatInput onSend={onSend} sendReady projectMentions runSettingsLine={HAMI_LINE} />);
    expect(onSend).toHaveBeenCalledWith('look at @we and more', undefined);
  });

  it('a list reply during the hold does not reopen the palette the press closed', () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} commands={COMMANDS} />);
    type('/re');
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    pressSend();
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();

    // The reply to the refresh `/` asked for: a fresh list.
    rerender(<ChatInput onSend={onSend} sendReady={false} commands={[...COMMANDS]} />);
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(textarea()).toHaveValue('/re');

    rerender(<ChatInput onSend={onSend} sendReady commands={[...COMMANDS]} />);
    expect(onSend).toHaveBeenCalledWith('/re', undefined);
  });

  it('the favorites popup closes when Enter holds the message', () => {
    const onSend = vi.fn(() => true);
    render(<ChatInput onSend={onSend} sendReady={false} commands={COMMANDS} favoriteCommands={['/review']} />);
    fireEvent.click(screen.getByTestId('chip-bar-star-button'));
    expect(screen.getByTestId('favorites-popup')).toBeInTheDocument();

    type('hello');
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(screen.getByTestId('send-waiting')).toBeInTheDocument();
    expect(screen.queryByTestId('favorites-popup')).not.toBeInTheDocument();
  });

  it('the gate itself: a write through the setter the history hook holds does not change the held text', () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} />);
    type('held words');
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(screen.getByTestId('send-waiting')).toBeInTheDocument();

    act(() => { h.historySetter?.('a late server draft'); });
    expect(textarea()).toHaveValue('held words');

    rerender(<ChatInput onSend={onSend} sendReady />);
    expect(onSend).toHaveBeenCalledWith('held words', undefined);
    // After the send the gate is open again: the input clears and takes writes.
    expect(textarea()).toHaveValue('');
    act(() => { h.historySetter?.('next draft'); });
    expect(textarea()).toHaveValue('next draft');
  });

  it('another conversation opened during the hold: that conversation’s write lands, nothing is sent', () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ChatInput onSend={onSend} sendReady={false} />);
    type('held words');
    fireEvent.keyDown(textarea(), { key: 'Enter' });

    // The history hook restores the new conversation's draft on the route change —
    // before the input lets the hold go. The gate must not drop that write.
    h.params = { projectSlug: 'p', sessionId: 's2' };
    rerender(<ChatInput onSend={onSend} sendReady={false} />);
    expect(textarea()).toHaveValue('s2 draft');
    expect(screen.queryByTestId('send-waiting')).not.toBeInTheDocument();

    rerender(<ChatInput onSend={onSend} sendReady />);
    expect(onSend).not.toHaveBeenCalled();
    expect(within(document.body).getByRole('button', { name: '전송' })).toBeInTheDocument();
  });
});
