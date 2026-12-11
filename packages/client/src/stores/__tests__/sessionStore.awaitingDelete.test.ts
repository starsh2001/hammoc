/**
 * RU-09.1.2 v2 #46 — a conversation waiting for a person's answer (a question, plan or tool
 * approval card) in the session list: the row hears the mark live, its delete is offered
 * (generating and script-run rows stay blocked), a confirmed delete carries the intent, and a
 * refusal for the new reason is told apart so the page can ask "stop and delete?".
 * Socket-capture idiom of sessionStore.srD.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SessionListItem } from '@hammoc/shared';

const { socketHandlers } = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  socketHandlers: new Map<string, (data: any) => void>(),
}));

vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on: (event: string, cb: (data: any) => void) => {
      socketHandlers.set(event, cb);
    },
  }),
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: vi.fn(), delete: vi.fn(), deleteBatch: vi.fn() },
}));

import { useSessionStore, sessionDeleteBlock } from '../sessionStore';
import { sessionsApi } from '../../services/api/sessions';
import { ApiError } from '../../services/api/client';

const row = (sessionId: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 1,
  created: '2026-11-01T00:00:00Z',
  modified: '2026-11-01T00:00:00Z',
  ...extra,
});

const rowOf = (id: string) => useSessionStore.getState().sessions.find((s) => s.sessionId === id);

beforeEach(async () => {
  for (let i = 0; i < 50 && !socketHandlers.has('session:stream-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  vi.mocked(sessionsApi.delete).mockReset();
  vi.mocked(sessionsApi.deleteBatch).mockReset();
  useSessionStore.setState({
    sessions: [row('A', { isStreaming: true }), row('B')],
    currentProjectSlug: 'proj',
    error: null,
    errorType: 'none',
  });
});

describe('sessionStore — a conversation waiting for an answer (RU-09.1.2 v2 #46)', () => {
  it('a row takes the awaiting mark live and drops it with its streaming mark', () => {
    // Before: no listener — the row never learned it waits for an answer.
    expect(socketHandlers.has('session:awaiting-change')).toBe(true);
    socketHandlers.get('session:awaiting-change')!({ sessionId: 'A', awaitingAnswer: true, projectSlug: 'proj' });
    expect(rowOf('A')?.isAwaitingAnswer).toBe(true);
    socketHandlers.get('session:awaiting-change')!({ sessionId: 'B', awaitingAnswer: true, projectSlug: 'other' });
    expect(rowOf('B')?.isAwaitingAnswer).toBeUndefined();

    socketHandlers.get('session:stream-change')!({ sessionId: 'A', active: false, projectSlug: 'proj' });
    expect(rowOf('A')?.isAwaitingAnswer).toBeUndefined();
  });

  it('offers the delete of a waiting row; generating and script-run rows stay blocked', () => {
    expect(sessionDeleteBlock(row('w', { isStreaming: true, isAwaitingAnswer: true }))).toBeUndefined();
    expect(sessionDeleteBlock(row('g', { isStreaming: true }))).toBe('generating');
    expect(sessionDeleteBlock(row('h', { isStreaming: true, isAwaitingAnswer: true, runnerOwner: { instanceId: 'r' } }))).toBe('runnerHeld');
    expect(sessionDeleteBlock(row('i'))).toBeUndefined();
  });

  it('a confirmed delete carries the intent; a refusal for the waiting reason is told apart', async () => {
    vi.mocked(sessionsApi.delete).mockResolvedValueOnce({ success: true } as never);
    await useSessionStore.getState().deleteSession('proj', 'A', { stopAwaiting: true });
    expect(sessionsApi.delete).toHaveBeenCalledWith('proj', 'A', { stopAwaiting: true });

    vi.mocked(sessionsApi.delete).mockRejectedValueOnce(new ApiError(409, 'SESSION_AWAITING_ANSWER', 'waiting'));
    const outcome = await useSessionStore.getState().deleteSession('proj', 'B');
    expect(outcome).toMatchObject({ deleted: 0, error: 'waiting', awaitingAnswer: true });

    vi.mocked(sessionsApi.delete).mockRejectedValueOnce(new ApiError(409, 'SESSION_STREAMING', 'generating'));
    expect((await useSessionStore.getState().deleteSession('proj', 'B')).awaitingAnswer).toBeUndefined();

    vi.mocked(sessionsApi.deleteBatch).mockResolvedValueOnce({ deleted: 1, failed: 0, skipped: [] });
    await useSessionStore.getState().deleteSessions('proj', ['B'], { stopAwaiting: true });
    expect(sessionsApi.deleteBatch).toHaveBeenCalledWith('proj', ['B'], { stopAwaiting: true });
  });
});
