/**
 * RU-09.2.1 v2 #17 — a session delete reports its own outcome. A refusal is the delete's
 * result (the server's reason), not the list's read error; a batch takes out only the
 * sessions the server actually deleted.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn() }),
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: {
    list: vi.fn(),
    delete: vi.fn(),
    deleteBatch: vi.fn(),
  },
}));

import { useSessionStore } from '../sessionStore';
import { sessionsApi } from '../../services/api/sessions';
import { ApiError } from '../../services/api/client';

const row = (sessionId: string) => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 1,
  created: '2026-10-01T00:00:00Z',
  modified: '2026-10-01T00:00:00Z',
});

const ids = () => useSessionStore.getState().sessions.map((s) => s.sessionId);
const held = () => new ApiError(409, 'SESSION_RUNNER_HELD', 'A script run holds this session. Stop the run first.');

describe('sessionStore — delete outcomes (RU-09.2.1 v2 #17)', () => {
  beforeEach(() => {
    vi.mocked(sessionsApi.list).mockReset();
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });
    vi.mocked(sessionsApi.delete).mockReset();
    vi.mocked(sessionsApi.deleteBatch).mockReset();
    useSessionStore.setState({
      sessions: [row('A'), row('B'), row('C')] as never,
      currentProjectSlug: 'p1',
      error: null,
      errorType: 'none',
      searchQuery: '',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a refused single delete returns the reason and leaves the list and its error alone', async () => {
    vi.mocked(sessionsApi.delete).mockRejectedValueOnce(held());

    const outcome = await useSessionStore.getState().deleteSession('p1', 'A');

    expect(outcome.error).toBe('A script run holds this session. Stop the run first.');
    expect(ids()).toEqual(['A', 'B', 'C']);
    expect(useSessionStore.getState().error).toBeNull();
  });

  it('a single delete that is not an API refusal falls back to the generic reason', async () => {
    vi.mocked(sessionsApi.delete).mockRejectedValueOnce(new Error('offline'));

    const outcome = await useSessionStore.getState().deleteSession('p1', 'A');

    expect(outcome.error).toBeTruthy();
    expect(useSessionStore.getState().error).toBeNull();
  });

  it('a single delete that succeeds takes the row out', async () => {
    vi.mocked(sessionsApi.delete).mockResolvedValueOnce({ success: true } as never);

    const outcome = await useSessionStore.getState().deleteSession('p1', 'A');

    expect(outcome).toEqual({ deleted: 1, skipped: 0, failed: 0 });
    expect(ids()).toEqual(['B', 'C']);
  });

  it('a batch takes out only what the server deleted — a skipped session stays without a re-read', async () => {
    vi.mocked(sessionsApi.deleteBatch).mockResolvedValueOnce({ deleted: 1, failed: 0, skipped: ['A'] });

    const outcome = await useSessionStore.getState().deleteSessions('p1', ['A', 'B']);

    expect(outcome).toEqual({ deleted: 1, skipped: 1, failed: 0 });
    expect(ids()).toEqual(['A', 'C']);
  });

  it('a batch where nothing could be deleted leaves the list as it was', async () => {
    vi.mocked(sessionsApi.deleteBatch).mockResolvedValueOnce({ deleted: 0, failed: 2 });

    const outcome = await useSessionStore.getState().deleteSessions('p1', ['A', 'B']);

    expect(outcome).toEqual({ deleted: 0, skipped: 0, failed: 2 });
    expect(ids()).toEqual(['A', 'B', 'C']);
    expect(useSessionStore.getState().error).toBeNull();
  });

  it('a batch with failures it does not name keeps the rows and re-reads the list', async () => {
    vi.useFakeTimers();
    vi.mocked(sessionsApi.deleteBatch).mockResolvedValueOnce({ deleted: 1, failed: 1 });
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [row('B'), row('C')], total: 2, hasMore: false } as never);

    const outcome = await useSessionStore.getState().deleteSessions('p1', ['A', 'B']);

    expect(outcome).toEqual({ deleted: 1, skipped: 0, failed: 1 });
    expect(ids()).toEqual(['A', 'B', 'C']);
    await vi.advanceTimersByTimeAsync(600);
    expect(sessionsApi.list).toHaveBeenCalled();
    expect(ids()).toEqual(['B', 'C']);
  });

  it('a refused batch returns the reason and leaves the list and its error alone', async () => {
    vi.mocked(sessionsApi.deleteBatch).mockRejectedValueOnce(held());

    const outcome = await useSessionStore.getState().deleteSessions('p1', ['A']);

    expect(outcome.error).toBe('A script run holds this session. Stop the run first.');
    expect(ids()).toEqual(['A', 'B', 'C']);
    expect(useSessionStore.getState().error).toBeNull();
  });
});
