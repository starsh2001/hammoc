/**
 * startSessionWithPrompt against the real project store (RU-03.2.2 v2 #11).
 *
 * A run fired before the project list arrives reads the list first. The caller
 * navigates to the new conversation at once, and that page reads the list again
 * when it is still empty — so the helper's read is overtaken by a newer one whose
 * answer the store keeps instead. The helper must still send once the list is in.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startSessionWithPrompt } from '../startSessionWithPrompt';
import { useProjectStore } from '../../stores/projectStore';

const mockEmit = vi.fn();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({ emit: mockEmit, on: vi.fn(), off: vi.fn() }),
}));

vi.mock('../uuid', () => ({
  generateUUID: () => 'test-session-id',
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { recordOrigin: vi.fn(() => Promise.resolve({})) },
}));

const mockList = vi.fn();
vi.mock('../../services/api/projects', () => ({
  projectsApi: { list: (...args: unknown[]) => mockList(...args) },
}));

vi.mock('../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

const mockToastError = vi.fn();
vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args), success: vi.fn() } }));

const project = { originalPath: '/abs/path/proj-1', projectSlug: 'proj-1', sessionCount: 0, lastModified: '2026-01-01T00:00:00Z', isBmadProject: false };

function deferredList() {
  let resolve!: (value: { projects: (typeof project)[] }) => void;
  const promise = new Promise<{ projects: (typeof project)[] }>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('startSessionWithPrompt — overlapping project-list reads', () => {
  beforeEach(() => {
    mockEmit.mockClear();
    mockToastError.mockClear();
    mockList.mockReset();
    useProjectStore.setState({ projects: [], isLoading: false, isRefreshing: false, error: null });
  });

  it('sends with the folder when the conversation page reads the list again before the helper\'s read answers', async () => {
    const layoutRead = deferredList();
    const helperRead = deferredList();
    const pageRead = deferredList();
    mockList
      .mockReturnValueOnce(layoutRead.promise)
      .mockReturnValueOnce(helperRead.promise)
      .mockReturnValueOnce(pageRead.promise);

    // ① the page opened by its address starts reading the list
    void useProjectStore.getState().fetchProjects();
    // ② the run fires before the list arrived — the helper reads it first
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'hi' });
    // ③ the conversation page it navigated to sees an empty list and reads again
    void useProjectStore.getState().fetchProjects();

    layoutRead.resolve({ projects: [project] });
    helperRead.resolve({ projects: [project] });
    await new Promise((r) => setTimeout(r, 0));
    pageRead.resolve({ projects: [project] });

    await vi.waitFor(() => expect(mockEmit).toHaveBeenCalledTimes(1));
    expect(mockEmit).toHaveBeenCalledWith('chat:send', expect.objectContaining({ workingDirectory: '/abs/path/proj-1', sessionId: 'test-session-id' }));
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
