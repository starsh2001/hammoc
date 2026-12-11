/**
 * Story 53.3, Task 4.6 — REST race correction for runnerOwner.
 * Sibling of sessionStore.ownership.test.ts (same socket-capture idiom).
 * A list fetch that was already in flight when a session:ownership-change
 * arrived must NOT overwrite the fresher socket value with its stale row —
 * the same fresh-socket-beats-stale-fetch ledger isStreaming already uses.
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
  created: '2026-09-25T00:00:00Z',
  modified: '2026-09-25T00:00:00Z',
  ...extra,
});

async function ownershipListenerReady(): Promise<(data: unknown) => void> {
  for (let i = 0; i < 50 && !socketHandlers.has('session:ownership-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const handler = socketHandlers.get('session:ownership-change');
  expect(handler).toBeDefined();
  return handler!;
}

describe('sessionStore — runnerOwner REST race correction (Story 53.3)', () => {
  beforeEach(() => {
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

  it('a release arriving during an in-flight fetch is not overwritten by the stale row', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({
      sessions: [row('owned', { runnerOwner: { instanceId: 'inst-1' } })],
    });

    // Fetch starts; its (stale) response still carries the owner.
    let resolveList!: (v: unknown) => void;
    vi.mocked(sessionsApi.list).mockReturnValue(
      new Promise((resolve) => { resolveList = resolve; }) as never
    );
    const fetching = useSessionStore.getState().fetchSessions('proj');

    // Ownership released via socket AFTER the fetch started.
    await new Promise((r) => setTimeout(r, 5));
    handler({ sessionId: 'owned', projectSlug: 'proj', owner: null });
    expect(useSessionStore.getState().sessions[0].runnerOwner).toBeUndefined();

    // Stale response lands with the owner still decorated.
    resolveList({
      sessions: [row('owned', { runnerOwner: { instanceId: 'inst-1' } })],
      total: 1,
      hasMore: false,
    });
    await fetching;

    // The socket release wins — no false lock survives the fetch window.
    expect(useSessionStore.getState().sessions[0].runnerOwner).toBeUndefined();
  });

  it('an acquisition (with steerable) arriving during an in-flight fetch survives an undecorated stale row', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({ sessions: [row('fresh')] });

    let resolveList!: (v: unknown) => void;
    vi.mocked(sessionsApi.list).mockReturnValue(
      new Promise((resolve) => { resolveList = resolve; }) as never
    );
    const fetching = useSessionStore.getState().fetchSessions('proj');

    await new Promise((r) => setTimeout(r, 5));
    const owner = { instanceId: 'inst-1', displayName: 'my-script #3', steerable: true };
    handler({ sessionId: 'fresh', projectSlug: 'proj', owner });

    resolveList({ sessions: [row('fresh')], total: 1, hasMore: false });
    await fetching;

    expect(useSessionStore.getState().sessions[0].runnerOwner).toEqual(owner);
  });

  it('a fetch started AFTER the ownership change applies the server row as authoritative', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({ sessions: [row('owned', { runnerOwner: { instanceId: 'inst-1' } })] });

    handler({ sessionId: 'owned', projectSlug: 'proj', owner: null });
    // Let the change timestamp fall strictly before the next fetch start.
    await new Promise((r) => setTimeout(r, 15));

    vi.mocked(sessionsApi.list).mockResolvedValue({
      sessions: [row('owned', { runnerOwner: { instanceId: 'inst-2' } })],
      total: 1,
      hasMore: false,
    } as never);
    await useSessionStore.getState().fetchSessions('proj');

    // Newer fetch (started after the socket change) is fresher — it wins.
    expect(useSessionStore.getState().sessions[0].runnerOwner).toEqual({ instanceId: 'inst-2' });
  });
});
