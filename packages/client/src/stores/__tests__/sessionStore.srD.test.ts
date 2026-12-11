/**
 * SR-D v2 — multi-screen sync of the session list.
 * #14: a pin, rename or delete on another screen (or by an AI tool) re-reads the list here.
 * #19: an unread clear that arrives while a list fetch is in flight is not undone by the
 *      fetch's stale row (same fresh-socket-beats-stale-fetch ledger as streaming/owner).
 * Sibling of sessionStore.ownershipRace.test.ts (same socket-capture idiom).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  sessionsApi: {
    list: vi.fn(),
  },
}));

import { useSessionStore } from '../sessionStore';
import { sessionsApi } from '../../services/api/sessions';

const row = (sessionId: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 1,
  created: '2026-11-01T00:00:00Z',
  modified: '2026-11-01T00:00:00Z',
  ...extra,
});

async function listenersReady(): Promise<void> {
  // Module-level registration runs on a 0ms timer after import.
  for (let i = 0; i < 50 && !socketHandlers.has('session:unread-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(socketHandlers.has('session:unread-change')).toBe(true);
}

beforeEach(async () => {
  await listenersReady();
  vi.mocked(sessionsApi.list).mockReset();
  useSessionStore.setState({
    sessions: [],
    currentProjectSlug: 'proj',
    isLoading: false,
    isRefreshing: false,
    error: null,
    errorType: 'none',
    _lastFetchedAt: 0,
  });
});

describe('SR-D v2 #14: session:list-change re-reads the shown list', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes the list of the project on screen, not another project', async () => {
    vi.useFakeTimers();
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [row('a', { pinned: true })], total: 1, hasMore: false });
    const handler = socketHandlers.get('session:list-change');
    expect(handler).toBeDefined();

    handler!({ projectSlug: 'other' });
    await vi.advanceTimersByTimeAsync(600);
    expect(sessionsApi.list).not.toHaveBeenCalled();

    handler!({ projectSlug: 'proj' });
    await vi.advanceTimersByTimeAsync(600);
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sessionsApi.list).mock.calls[0][0]).toBe('proj');
  });
});

describe('SR-D v2 #19: a stale list fetch does not revive a cleared unread dot', () => {
  it('an unread clear arriving during an in-flight fetch survives the stale row', async () => {
    const handler = socketHandlers.get('session:unread-change')!;
    useSessionStore.setState({ sessions: [row('s1', { unread: true })] });

    let resolveList!: (v: unknown) => void;
    vi.mocked(sessionsApi.list).mockReturnValue(
      new Promise((resolve) => { resolveList = resolve; }) as never,
    );
    const fetching = useSessionStore.getState().fetchSessions('proj');

    // Another screen opened it AFTER the fetch started.
    await new Promise((r) => setTimeout(r, 5));
    handler({ sessionId: 's1', unread: false, projectSlug: 'proj' });
    expect(useSessionStore.getState().sessions[0].unread).toBeUndefined();

    resolveList({ sessions: [row('s1', { unread: true })], total: 1, hasMore: false });
    await fetching;

    expect(useSessionStore.getState().sessions[0].unread).toBeUndefined();
  });

  it('a fetch started AFTER the unread change applies the server row', async () => {
    const handler = socketHandlers.get('session:unread-change')!;
    useSessionStore.setState({ sessions: [row('s1', { unread: true })] });

    handler({ sessionId: 's1', unread: false, projectSlug: 'proj' });
    await new Promise((r) => setTimeout(r, 15));

    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [row('s1', { unread: true })], total: 1, hasMore: false } as never);
    await useSessionStore.getState().fetchSessions('proj');

    // The turn that ended since marked it unread again — the newer fetch is the truth.
    expect(useSessionStore.getState().sessions[0].unread).toBe(true);
  });
});
