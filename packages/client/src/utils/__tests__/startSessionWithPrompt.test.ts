/**
 * startSessionWithPrompt tests
 *
 * The helper dispatches a brand-new session's first turn to the server the
 * moment a Board / Overview action fires (so pressing Back during navigation
 * can't cancel it), then returns the session id for the caller to navigate to.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startSessionWithPrompt } from '../startSessionWithPrompt';
import { consumeStartedSend } from '../startedSends';

const mockEmit = vi.fn();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({ emit: mockEmit }),
}));

vi.mock('../uuid', () => ({
  generateUUID: () => 'test-session-id',
}));

const mockRecordOrigin = vi.fn((..._args: unknown[]) => Promise.resolve({ sessionId: 'test-session-id', origin: 'x' }));
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { recordOrigin: (...args: unknown[]) => mockRecordOrigin(...args) },
}));

const listed = { projectSlug: 'proj-1', originalPath: '/abs/path/proj-1' };
let mockProjects = [listed];
/** The project list read — what it brings, once it resolves. */
let fetched: Array<typeof listed> = [];
const mockFetchProjects = vi.fn(async () => { mockProjects = fetched; });
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: {
    getState: () => ({ projects: mockProjects, fetchProjects: mockFetchProjects }),
  },
}));

const mockToastError = vi.fn();
vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }));

describe('startSessionWithPrompt', () => {
  beforeEach(() => {
    mockEmit.mockClear();
    mockRecordOrigin.mockClear();
    mockFetchProjects.mockClear();
    mockToastError.mockClear();
    mockProjects = [listed];
    fetched = [];
  });

  // RU-03.2.1 v2 #36: the screen the caller opens next may mount after an engine
  // handoff was announced; the mark lets it follow the recorded move once.
  it('marks the new conversation as started by this tab', () => {
    const id = startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'go' });
    expect(consumeStartedSend(id)).toBe(true);
    expect(consumeStartedSend(id)).toBe(false);
  });

  it('records the dashboard action with the new session, and nothing without one', () => {
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: '%develop-story 5.8', origin: 'bmad:start-dev:5.8' });
    expect(mockRecordOrigin).toHaveBeenCalledWith('proj-1', 'test-session-id', 'bmad:start-dev:5.8');
    mockRecordOrigin.mockClear();
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'hi' });
    expect(mockRecordOrigin).not.toHaveBeenCalled();
  });

  it('passes the round only when the step has one', () => {
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'p', origin: 'bmad:review-fixed:5.2', originRound: 'rev:r2' });
    expect(mockRecordOrigin).toHaveBeenCalledWith('proj-1', 'test-session-id', 'bmad:review-fixed:5.2', 'rev:r2');
    mockRecordOrigin.mockClear();
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'p', origin: 'bmad:start-dev:5.8' });
    expect(mockRecordOrigin.mock.calls[0]).toHaveLength(3);
  });

  it('dispatches chat:send for the new session and returns its id', () => {
    const id = startSessionWithPrompt({
      projectSlug: 'proj-1',
      prompt: '%quick-fix-issue docs/issues/ISSUE-7.md',
    });

    expect(id).toBe('test-session-id');
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith('chat:send', {
      content: '%quick-fix-issue docs/issues/ISSUE-7.md',
      workingDirectory: '/abs/path/proj-1',
      sessionId: 'test-session-id',
      resume: false,
    });
  });

  it('omits provider by default so the server applies the project default', () => {
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'hi' });
    const payload = mockEmit.mock.calls[0][1];
    expect(payload).not.toHaveProperty('provider');
  });

  it('carries an explicit engine as provider when the action chose one', () => {
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'hi', engine: 'codex' });
    expect(mockEmit).toHaveBeenCalledWith(
      'chat:send',
      expect.objectContaining({ provider: 'codex' }),
    );
  });

  it('queues follow-up prompts as chain:add turns after the first', () => {
    startSessionWithPrompt({
      projectSlug: 'proj-1',
      prompt: 'agent',
      followUps: ['task-1', 'task-2'],
    });

    expect(mockEmit).toHaveBeenNthCalledWith(1, 'chat:send', expect.objectContaining({ content: 'agent' }));
    expect(mockEmit).toHaveBeenNthCalledWith(2, 'chain:add', {
      sessionId: 'test-session-id',
      content: 'task-1',
      workingDirectory: '/abs/path/proj-1',
    });
    expect(mockEmit).toHaveBeenNthCalledWith(3, 'chain:add', {
      sessionId: 'test-session-id',
      content: 'task-2',
      workingDirectory: '/abs/path/proj-1',
    });
  });

  it('skips empty follow-ups', () => {
    startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'agent', followUps: ['', 'real'] });
    const chainCalls = mockEmit.mock.calls.filter((c) => c[0] === 'chain:add');
    expect(chainCalls).toHaveLength(1);
    expect(chainCalls[0][1].content).toBe('real');
  });

  // RU-03.2.2 v2 #11: the list not loaded yet used to send an empty working folder.
  it('reads the project list first when the project is not listed yet, then sends with its folder', async () => {
    mockProjects = [];
    fetched = [listed];
    const id = startSessionWithPrompt({ projectSlug: 'proj-1', prompt: 'hi', followUps: ['next'], origin: 'o' });
    expect(id).toBe('test-session-id');
    expect(mockEmit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mockEmit).toHaveBeenCalledTimes(2));
    expect(mockFetchProjects).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenNthCalledWith(1, 'chat:send', expect.objectContaining({ workingDirectory: '/abs/path/proj-1', sessionId: 'test-session-id' }));
    expect(mockEmit).toHaveBeenNthCalledWith(2, 'chain:add', expect.objectContaining({ workingDirectory: '/abs/path/proj-1' }));
    expect(mockRecordOrigin).toHaveBeenCalledWith('proj-1', 'test-session-id', 'o');
  });

  it('sends nothing and says so when the project is still unknown after the read', async () => {
    startSessionWithPrompt({ projectSlug: 'does-not-exist', prompt: 'hi', origin: 'o' });
    await vi.waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    expect(mockEmit).not.toHaveBeenCalled();
    expect(mockRecordOrigin).not.toHaveBeenCalled();
  });
});
