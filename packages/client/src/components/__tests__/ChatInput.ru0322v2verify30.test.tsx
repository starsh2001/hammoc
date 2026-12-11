/**
 * RU-03.2.2 v2 verify30 #30 — the conversation input before the project list is read.
 *
 * The page could not tell a Hami conversation before the project list arrived and
 * handed the input "not Hami": `@` was plain text, and Enter right after `@app2` was a
 * send — held while the page was not ready, then sent as typed, without the reference
 * line. Now the page says "not known yet" on its own signal: the `@` list runs and
 * shows that it is loading, Enter neither sends nor holds, and once the conversation
 * turns out to be Hami's, Enter picks and the next Enter sends with the reference line.
 * If it turns out to be an ordinary conversation, the list goes and Enter sends.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ProjectInfo } from '@hammoc/shared';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';
import { useProjectStore } from '../../stores/projectStore';

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
vi.mock('../../hooks/useSpeechRecognition', () => ({
  getSpeechLang: () => 'ko-KR',
  useSpeechRecognition: () => ({ isSupported: false, isListening: false, error: null, toggle: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../../hooks/usePromptHistory', () => ({
  usePromptHistory: () => ({
    addToHistory: vi.fn(),
    navigateUp: vi.fn().mockReturnValue(null),
    navigateDown: vi.fn().mockReturnValue(null),
    resetNavigation: vi.fn(),
    getHistory: vi.fn().mockReturnValue([]),
    hasHistory: false,
    isNavigating: false,
    saveDraft: vi.fn(),
    clearDraft: vi.fn(),
  }),
}));
vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

const app2 = { projectSlug: 'slug-app2', originalPath: 'D:/repo/app2', sessionCount: 0, lastModified: '', isBmadProject: false } as ProjectInfo;

const textarea = () => document.querySelector('textarea')!;
const type = (value: string) => {
  fireEvent.change(textarea(), { target: { value } });
  textarea().setSelectionRange(value.length, value.length);
  fireEvent.select(textarea());
};
const pressEnter = () => fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
const palette = () => screen.queryByTestId('project-mention-palette');

interface Props { onSend: (c: string) => boolean | void; sendReady: boolean; projectMentions: boolean; projectMentionsPending: boolean }
function renderInput(props: Props) {
  const tree = (p: Props) => (
    <MemoryRouter initialEntries={['/project/p/session/s1']}>
      <Routes>
        <Route
          path="/project/:projectSlug/session/:sessionId"
          element={<ChatInput onSend={p.onSend} sendReady={p.sendReady} projectMentions={p.projectMentions} projectMentionsPending={p.projectMentionsPending} />}
        />
      </Routes>
    </MemoryRouter>
  );
  const utils = render(tree(props));
  return { ...utils, rerenderWith: (p: Props) => utils.rerender(tree(p)) };
}

describe('ChatInput — `@` before the page knows whether the conversation is Hami\'s (RU-03.2.2 v2 verify30 #30)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null });
    // Right after a reload: nothing read yet, the read in flight (a stand-in that never answers).
    useProjectStore.setState({
      projects: [], hasListed: false, error: null, showHidden: false, isLoading: true,
      fetchProjects: vi.fn(() => new Promise<void>(() => {})),
    } as never);
  });

  it('Enter waits while loading (no hold, no send); a Hami conversation then picks and sends with the reference line', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: false, projectMentions: false, projectMentionsPending: true });
    type('look at @app2');
    expect(palette()).toHaveTextContent('프로젝트 목록을 불러오는 중…');

    pressEnter();
    expect(screen.queryByTestId('send-waiting')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue('look at @app2');

    // The list arrives: the conversation is Hami's, and the page is ready.
    useProjectStore.setState({ projects: [app2], hasListed: true, isLoading: false });
    rerenderWith({ onSend, sendReady: true, projectMentions: true, projectMentionsPending: false });
    expect(screen.getAllByRole('option')).toHaveLength(1);

    pressEnter();
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue('look at @app2 ');
    pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('look at @app2\n\nProjects: @app2 = slug-app2', undefined);
  });

  it('an ordinary conversation drops the list once known, and Enter sends as typed', () => {
    const onSend = vi.fn(() => true);
    const { rerenderWith } = renderInput({ onSend, sendReady: true, projectMentions: false, projectMentionsPending: true });
    type('see @foo');
    expect(palette()).not.toBeNull();

    useProjectStore.setState({ projects: [app2], hasListed: true, isLoading: false });
    rerenderWith({ onSend, sendReady: true, projectMentions: false, projectMentionsPending: false });
    expect(palette()).toBeNull();

    pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('see @foo', undefined);
  });

  it('"not known yet" keeps the ordinary input layout (only `projectMentions` sets it)', () => {
    renderInput({ onSend: vi.fn(), sendReady: true, projectMentions: false, projectMentionsPending: true });
    expect(textarea().className).toContain('w-full');
    expect(textarea().className).not.toContain('flex-1');
  });
});
