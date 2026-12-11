/**
 * Story 53.2, Task 4.1 — session:ownership-change reception in sessionStore.
 * Sibling of sessionStore.test.ts. The socket module is mocked so the suite
 * captures the module-level listener registration and drives events directly:
 * in-list sessions update runnerOwner in place; an acquisition for an
 * UNLISTED session follows the stream-change refetch idiom (debounced list
 * fetch); releases of unlisted sessions trigger nothing.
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
  // Module-level registration runs on a 0ms timer after import.
  for (let i = 0; i < 50 && !socketHandlers.has('session:ownership-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const handler = socketHandlers.get('session:ownership-change');
  expect(handler).toBeDefined();
  return handler!;
}

describe('sessionStore — session:ownership-change (Story 53.2)', () => {
  beforeEach(() => {
    vi.mocked(sessionsApi.list).mockReset();
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: 'proj',
      isLoading: false,
      isRefreshing: false,
      error: null,
      errorType: 'none',
    });
  });

  it('updates runnerOwner in place for an in-list session (acquire, then release → cleared)', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({ sessions: [row('owned'), row('other')] });

    handler({
      sessionId: 'owned',
      projectSlug: 'proj',
      owner: { instanceId: 'inst-1', displayName: 'my-script #3' },
    });
    let sessions = useSessionStore.getState().sessions;
    expect(sessions[0].runnerOwner).toEqual({ instanceId: 'inst-1', displayName: 'my-script #3' });
    expect(sessions[1].runnerOwner).toBeUndefined();
    // An in-list acquisition updates in place — no refetch.
    await new Promise((r) => setTimeout(r, 700));
    expect(sessionsApi.list).not.toHaveBeenCalled();

    handler({ sessionId: 'owned', projectSlug: 'proj', owner: null });
    sessions = useSessionStore.getState().sessions;
    // The hold clears at once, before any re-read; the release then re-reads the list.
    expect(sessions[0].runnerOwner).toBeUndefined();
    expect(sessionsApi.list).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 700));
    expect(sessionsApi.list).toHaveBeenCalledWith('proj', expect.anything());
  });

  // RU-03.1 v2 verify19 신규-B: after a release the membership is the server's judgement
  // (a recorded trace keeps the tree's group, none leaves the row alone) — the list re-reads
  // it rather than keeping the released holder's group card.
  it('a release of a listed session re-reads the list; the server decides the membership', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({
      sessions: [
        row('debug-held', { runnerOwner: { instanceId: 'dbg-1' }, groups: [{ kind: 'runner', id: 'dbg-1', label: 'y-runner-01' }] }),
        row('child-held', { runnerOwner: { instanceId: 'child-1' }, groups: [{ kind: 'runner', id: 'child-1', label: 'child #1' }] }),
      ],
    });
    vi.mocked(sessionsApi.list).mockResolvedValue({
      sessions: [row('debug-held'), row('child-held', { groups: [{ kind: 'runner', id: 'root-1', label: 'root #1' }] })],
      total: 2,
      hasMore: false,
    });

    handler({ sessionId: 'debug-held', projectSlug: 'proj', owner: null });
    handler({ sessionId: 'child-held', projectSlug: 'proj', owner: null });
    expect(useSessionStore.getState().sessions.every((s) => s.runnerOwner === undefined)).toBe(true);

    await new Promise((r) => setTimeout(r, 800));
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledWith('proj', expect.anything());
    const sessions = useSessionStore.getState().sessions;
    // No trace: back to a lone card. A child's recorded trace: the tree root's group.
    expect(sessions.find((s) => s.sessionId === 'debug-held')?.groups).toBeUndefined();
    expect(sessions.find((s) => s.sessionId === 'child-held')?.groups).toEqual([{ kind: 'runner', id: 'root-1', label: 'root #1' }]);
    expect(sessions.every((s) => s.runnerOwner === undefined)).toBe(true);
  });

  it('BS-34: an acquisition joins the acquiring tree group; a release keeps the membership', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({
      sessions: [row('joined'), row('recorded', { groups: [{ kind: 'runner', id: 'old-tree', label: 'old #1' }] })],
    });

    handler({ sessionId: 'joined', projectSlug: 'proj', owner: { instanceId: 'inst-2', displayName: 'batch #2' } });
    handler({ sessionId: 'recorded', projectSlug: 'proj', owner: { instanceId: 'inst-2' } });
    let sessions = useSessionStore.getState().sessions;
    expect(sessions[0].groups).toEqual([{ kind: 'runner', id: 'inst-2', label: 'batch #2' }]);
    // The live hold replaces the recorded runner group (one per axis).
    expect(sessions[1].groups).toEqual([{ kind: 'runner', id: 'inst-2', label: 'inst-2' }]);

    handler({ sessionId: 'joined', projectSlug: 'proj', owner: null });
    sessions = useSessionStore.getState().sessions;
    expect(sessions[0].runnerOwner).toBeUndefined();
    expect(sessions[0].groups).toEqual([{ kind: 'runner', id: 'inst-2', label: 'batch #2' }]);
  });

  it('refetches the list when an UNLISTED session is acquired (stream-change idiom)', async () => {
    const handler = await ownershipListenerReady();

    handler({
      sessionId: 'not-in-list',
      projectSlug: 'proj',
      owner: { instanceId: 'inst-1' },
    });
    // scheduleListRefresh debounces 500ms before fetching.
    await new Promise((r) => setTimeout(r, 800));
    expect(sessionsApi.list).toHaveBeenCalledWith('proj', expect.anything());
  });

  it('ignores a release for an unlisted session (nothing to undecorate, no refetch)', async () => {
    const handler = await ownershipListenerReady();

    handler({ sessionId: 'not-in-list', projectSlug: 'proj', owner: null });
    await new Promise((r) => setTimeout(r, 700));
    expect(sessionsApi.list).not.toHaveBeenCalled();
  });

  // RU-03.2.1 v2 verify23 #29: the viewed conversation's owner (from its join answer) follows
  // its ownership changes whether it is in the list or not — a release outside the list was
  // dropped, and the banner stayed.
  it('the viewed conversation outside the list: its release and acquisition update the viewed owner', async () => {
    const handler = await ownershipListenerReady();
    useSessionStore.setState({ sessions: [row('listed')], viewedRunnerOwner: { sessionId: 'viewed', owner: { instanceId: 'inst-1' } } });

    handler({ sessionId: 'viewed', projectSlug: 'proj', owner: null });
    expect(useSessionStore.getState().viewedRunnerOwner).toEqual({ sessionId: 'viewed', owner: null });

    handler({ sessionId: 'viewed', projectSlug: 'proj', owner: { instanceId: 'inst-2', displayName: 'batch #2' } });
    expect(useSessionStore.getState().viewedRunnerOwner).toEqual({ sessionId: 'viewed', owner: { instanceId: 'inst-2', displayName: 'batch #2' } });

    // Another session's change leaves it alone.
    handler({ sessionId: 'listed', projectSlug: 'proj', owner: null });
    expect(useSessionStore.getState().viewedRunnerOwner?.owner).toEqual({ instanceId: 'inst-2', displayName: 'batch #2' });
  });
});
