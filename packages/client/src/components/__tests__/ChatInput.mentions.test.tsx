/**
 * Story 63.4 — the `@` project reference in the Hami input: the list at an `@`
 * token (also mid-sentence), keyboard and touch picks, chips that follow the text,
 * the reference line on send, and nothing of it on an ordinary input.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';

vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

const h = vi.hoisted(() => ({ addToHistory: vi.fn(), saveDraft: vi.fn() }));
vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: h.addToHistory,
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

const project = (slug: string, originalPath: string, extra: Partial<ProjectInfo> = {}): ProjectInfo => ({
  projectSlug: slug, originalPath, sessionCount: 0, lastModified: '2026-10-20T00:00:00.000Z', isBmadProject: false, ...extra,
} as ProjectInfo);

const PROJECTS = [
  project('slug-web', 'D:/work/web'),
  project('slug-app-a', 'D:/a/app'),
  project('slug-app-b', '/home/me/b/app'),
  project('slug-home', 'C:/Users/me/.hammoc/representative', { isRepresentativeResidence: true }),
];

const type = (textarea: HTMLTextAreaElement, value: string, caret = value.length) => {
  fireEvent.change(textarea, { target: { value } });
  textarea.setSelectionRange(caret, caret);
  fireEvent.select(textarea);
};

describe('ChatInput — @ project reference (Story 63.4)', () => {
  beforeEach(() => {
    h.addToHistory.mockClear();
    h.saveDraft.mockClear();
    useChatStore.setState({ currentSessionProvider: 'claude', inputRestore: null, isSessionLocked: false, isStreaming: false });
    useProjectStore.setState({ projects: PROJECTS, showHidden: false, isLoading: false });
  });

  it('opens mid-sentence after a space, lists projects (no residence) with their paths, and filters by name or path', () => {
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    type(textarea, 'please check @');
    const list = screen.getByRole('listbox', { name: '프로젝트' });
    const options = within(list).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['webD:/work/web', 'appD:/a/app', 'app/home/me/b/app']);
    expect(textarea).toHaveAttribute('aria-controls', 'project-mention-palette');

    type(textarea, 'please check @home');
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['app/home/me/b/app']);

    type(textarea, 'please check @zzz');
    expect(screen.getByTestId('project-mention-palette')).toHaveTextContent('맞는 프로젝트 없음');
  });

  it('stays closed for name@host, closes on a space and when the caret leaves the token', () => {
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'mail me@host');
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    type(textarea, 'ask @we');
    expect(screen.getByTestId('project-mention-palette')).toBeInTheDocument();
    type(textarea, 'ask @we ');
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    type(textarea, 'ask @we', 2);
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
  });

  it('↑↓ cycle, Enter picks: the token becomes `@name `, a chip shows with the path on hover', () => {
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'look @ap');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(within(screen.getByRole('listbox')).getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(within(screen.getByRole('listbox')).getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(textarea.value).toBe('look @app ');
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    const chip = screen.getByTestId('project-mention-chip');
    expect(chip).toHaveTextContent('app');
    expect(chip).toHaveAttribute('title', '/home/me/b/app');
    expect(h.saveDraft).toHaveBeenLastCalledWith('look @app ');
    expect(textarea.selectionStart).toBe('look @app '.length);
  });

  it('a click pick mid-sentence puts the caret after the name at once — the next keys land there', () => {
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'ask @we about it', 7);
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0]);
    expect(textarea.value).toBe('ask @web about it');
    // No frame passes before the caret is in place (a real-app race, Story 63.4).
    expect(textarea.selectionStart).toBe('ask @web '.length);
  });

  it('Tab picks, Escape closes; a click (touch) picks too', () => {
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, '@w');
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    // The dismissed `@` stays shut (RU-03.2.2 v2 #28) — a new `@` opens.
    type(textarea, '');
    type(textarea, '@we');
    fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(textarea.value).toBe('@web ');

    type(textarea, '@web and @a');
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0]);
    expect(textarea.value).toBe('@web and @app ');
    expect(screen.getAllByTestId('project-mention-chip').map((c) => c.textContent)).toEqual(['web', 'app']);
  });

  it('an `@` dismissed with Escape stays shut as letters follow, and Enter sends (RU-03.2.2 v2 #28)', () => {
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'see @');
    expect(screen.getByTestId('project-mention-palette')).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Escape' });
    // `work` is in web's path — an open list would take the Enter as a pick.
    type(textarea, 'see @w');
    type(textarea, 'see @work');
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('see @work', undefined);
    expect(screen.queryAllByTestId('project-mention-chip')).toHaveLength(0);
  });

  it('sends the reference line after a blank line, keeps it in history, then clears the chips', () => {
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'compare @ap');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    type(textarea, 'compare @app with @ap');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(screen.getAllByTestId('project-mention-chip')).toHaveLength(2);

    fireEvent.keyDown(textarea, { key: 'Enter' });
    const sent = 'compare @app with @app\n\nProjects: @app = slug-app-a, @app = slug-app-b';
    expect(onSend).toHaveBeenCalledWith(sent, undefined);
    expect(h.addToHistory).toHaveBeenCalledWith(sent);
    expect(textarea.value).toBe('');
    expect(screen.queryByTestId('project-mention-chip')).not.toBeInTheDocument();
  });

  it("a chip's × removes the pick and its token; deleting the token removes the chip; a hand-typed @name sends no line", () => {
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'ship @we');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    type(textarea, 'ship @web today');
    fireEvent.click(screen.getByRole('button', { name: 'web 참조 지우기' }));
    expect(textarea.value).toBe('ship today');
    expect(screen.queryByTestId('project-mention-chip')).not.toBeInTheDocument();

    type(textarea, 'ship @we');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    type(textarea, 'ship ');
    expect(screen.queryByTestId('project-mention-chip')).not.toBeInTheDocument();
    type(textarea, 'ship @web');
    expect(screen.queryByTestId('project-mention-chip')).not.toBeInTheDocument();
    type(textarea, 'ship @web now');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('ship @web now', undefined);
  });

  it('loads the project list when the store has none', () => {
    const fetchProjects = vi.fn(async () => {});
    useProjectStore.setState({ projects: [], fetchProjects });
    render(<ChatInput onSend={vi.fn()} projectMentions />);
    type(screen.getByRole('textbox') as HTMLTextAreaElement, '@');
    expect(fetchProjects).toHaveBeenCalledTimes(1);
  });

  it('one popup at a time — a slash command with a space hands over to the project list', () => {
    const commands = [{ command: '/review', name: 'review', description: 'r', category: 'command' as const }];
    render(<ChatInput onSend={vi.fn()} projectMentions commands={commands} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, '/rev');
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    type(textarea, '/review @');
    expect(screen.getByTestId('project-mention-palette')).toBeInTheDocument();
    expect(screen.queryByRole('listbox', { name: /command/i })).not.toBeInTheDocument();
  });

  it('an ordinary input keeps @ as plain text — no list, no chips, no line', () => {
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    type(textarea, 'ask @we');
    expect(screen.queryByTestId('project-mention-palette')).not.toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('ask @we', undefined);
  });
});
