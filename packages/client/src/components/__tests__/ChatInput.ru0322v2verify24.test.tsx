/**
 * RU-03.2.2 v2 verify24 신규-A — a fill that replaces the input (the Hami chat's
 * hand-off) takes the old text's picks away with it. Kept, a pick of the same folder
 * name took the new `@app` token (the earlier pick keeps a shared token, #26) and the
 * project handed off left the chip row and the reference line. A restore added below
 * the text keeps the text, so its picks stay.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';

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

const project = (slug: string, originalPath: string): ProjectInfo => ({
  projectSlug: slug, originalPath, sessionCount: 0, lastModified: '2026-12-05T00:00:00.000Z', isBmadProject: false,
} as ProjectInfo);

const type = (textarea: HTMLTextAreaElement, value: string, caret = value.length) => {
  fireEvent.change(textarea, { target: { value } });
  textarea.setSelectionRange(caret, caret);
  fireEvent.select(textarea);
};

/** Type `@ap` and pick the project at `index` of the list (d1 first, d2 second). */
function pickApp(textarea: HTMLTextAreaElement, before: string, index: number) {
  type(textarea, `${before}@ap`);
  for (let i = 0; i < index; i += 1) fireEvent.keyDown(textarea, { key: 'ArrowDown' });
  fireEvent.keyDown(textarea, { key: 'Enter' });
}

describe('ChatInput — a replacing fill over a same-name chip (RU-03.2.2 v2 verify24 신규-A)', () => {
  beforeEach(() => {
    useChatStore.setState({ currentSessionProvider: 'claude', inputRestore: null, isSessionLocked: false, isStreaming: false });
    useProjectStore.setState({ projects: [project('slug-app-d1', 'D:/d1/app'), project('slug-app-d2', 'D:/d2/app')], showHidden: false, isLoading: false });
  });

  it('the handed-off project is the chip and the only reference', () => {
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    pickApp(textarea, '', 0);
    type(textarea, '@app check this ');
    expect(screen.getByTestId('project-mention-chip')).toHaveAttribute('title', 'D:/d1/app');

    act(() => { useChatStore.getState().fillInput('@app Conversation x (s-2) ', [{ slug: 'slug-app-d2', name: 'app' }]); });
    expect(textarea.value).toBe('@app Conversation x (s-2) ');
    const chips = screen.getAllByTestId('project-mention-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveAttribute('title', 'D:/d2/app');

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('@app Conversation x (s-2)\n\nProjects: @app = slug-app-d2', undefined);
  });

  it('a restore added below the text keeps the picks of the text that stays', () => {
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} projectMentions />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    pickApp(textarea, '', 0);
    type(textarea, '@app check this ');

    act(() => { useChatStore.getState().restoreInput('and this too'); });
    expect(textarea.value).toBe('@app check this\n\nand this too');
    expect(screen.getByTestId('project-mention-chip')).toHaveAttribute('title', 'D:/d1/app');

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('@app check this\n\nand this too\n\nProjects: @app = slug-app-d1', undefined);
  });
});
