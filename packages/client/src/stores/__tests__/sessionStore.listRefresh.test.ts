/**
 * RU-03.1 v2 #5 — the debounced list refresh a turn end schedules is for the list
 * on screen. fetchSessions(slug) adopts slug as the current project, so a refresh
 * for a project the screen no longer (or never) shows must not run: it would swap
 * the shown list for that project's.
 * Sibling of sessionStore.ownership.test.ts (same socket mock idiom).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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

async function streamChangeListenerReady(): Promise<(data: unknown) => void> {
  // Module-level registration runs on a 0ms timer after import.
  for (let i = 0; i < 50 && !socketHandlers.has('session:stream-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const handler = socketHandlers.get('session:stream-change');
  expect(handler).toBeDefined();
  return handler!;
}

describe('sessionStore — scheduled list refresh follows the shown project', () => {
  let handler: (data: unknown) => void;

  beforeEach(async () => {
    handler = await streamChangeListenerReady();
    vi.useFakeTimers();
    vi.mocked(sessionsApi.list).mockReset();
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], total: 0, hasMore: false });
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: 'proj-a',
      isLoading: false,
      isRefreshing: false,
      error: null,
      errorType: 'none',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes the shown project when its turn ends', async () => {
    handler({ sessionId: 's1', active: false, projectSlug: 'proj-a' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).toHaveBeenCalledWith('proj-a', expect.anything());
  });

  it('drops a refresh scheduled for a project the screen left during the debounce', async () => {
    handler({ sessionId: 's1', active: false, projectSlug: 'proj-a' });
    useSessionStore.setState({ currentProjectSlug: 'proj-b' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).not.toHaveBeenCalled();
    expect(useSessionStore.getState().currentProjectSlug).toBe('proj-b');
  });

  it("ignores another project room's turn end", async () => {
    handler({ sessionId: 's9', active: false, projectSlug: 'proj-other' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).not.toHaveBeenCalled();
    expect(useSessionStore.getState().currentProjectSlug).toBe('proj-a');
  });

  // RU-09.1.2 v2 verify21 신규-B (#48): an opened-not-sent row has no engine yet; its first
  // turn starting is when the server's row learns it, so the list re-reads then.
  const row = (sessionId: string, extra: Record<string, unknown> = {}) =>
    ({ sessionId, firstPrompt: '', messageCount: 0, created: '', modified: '', isWaiting: true, ...extra });

  it("re-reads the list when an undecided row's first turn starts", async () => {
    useSessionStore.setState({ sessions: [row('new', { providerUnknown: true })] });
    handler({ sessionId: 'new', active: true, projectSlug: 'proj-a' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).toHaveBeenCalledWith('proj-a', expect.anything());
  });

  // RU-03.1 v2 verify19 신규-A: a waiting signal for a session not in the list makes a
  // placeholder row that knows only "someone opened it" — not its engine. It was drawn
  // as an old Claude conversation, and its first turn did not re-read the list.
  it('a waiting placeholder row is engine-undecided, and its first turn re-reads the list', async () => {
    const waiting = socketHandlers.get('session:waiting-change');
    expect(waiting).toBeDefined();
    waiting!({ sessionId: 'opened-elsewhere', waiting: true, projectSlug: 'proj-a' });

    const placeholder = useSessionStore.getState().sessions.find((s) => s.sessionId === 'opened-elsewhere');
    expect(placeholder?.providerUnknown).toBe(true);
    expect(placeholder?.provider).toBeUndefined();

    handler({ sessionId: 'opened-elsewhere', active: true, projectSlug: 'proj-a' });
    await vi.advanceTimersByTimeAsync(500);
    expect(sessionsApi.list).toHaveBeenCalledWith('proj-a', expect.anything());
  });

  it('a waiting signal for a listed row keeps its engine', () => {
    useSessionStore.setState({ sessions: [row('listed-codex', { isWaiting: undefined, provider: 'codex', firstPrompt: 'hi', messageCount: 2 })] });
    socketHandlers.get('session:waiting-change')!({ sessionId: 'listed-codex', waiting: true, projectSlug: 'proj-a' });

    const listed = useSessionStore.getState().sessions[0];
    expect(listed.isWaiting).toBe(true);
    expect(listed.provider).toBe('codex');
    expect(listed.providerUnknown).toBeUndefined();
  });

  it('a known row with its engine starting a turn moves in place, no re-read', async () => {
    useSessionStore.setState({ sessions: [row('known', { provider: 'codex' })] });
    handler({ sessionId: 'known', active: true, projectSlug: 'proj-a' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).not.toHaveBeenCalled();
  });

  // RU-09.1.2 v2 #52: the turn-end re-read keeps the window on screen, as the reconnect one
  // does — it went out without a limit, swapping a paged list for the whole project's.
  const listed = (n: number) =>
    Array.from({ length: n }, (_, i) => row(`r${i}`, { isWaiting: undefined, firstPrompt: `p${i}`, messageCount: 2 }));

  it('a paged list grown by "load more" is re-read at its grown size when a turn ends — "load more" stays', async () => {
    useSessionStore.setState({ sessions: listed(25), _listLimit: 20, hasMore: true });
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: listed(25), total: 40, hasMore: true } as never);
    handler({ sessionId: 'r3', active: false, projectSlug: 'proj-a' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledWith('proj-a', expect.objectContaining({ limit: 25 }));
    expect(useSessionStore.getState()._listLimit).toBe(25);
    expect(useSessionStore.getState().hasMore).toBe(true);
  });

  it('a list read without a limit (the overview) is re-read without one when a turn ends', async () => {
    useSessionStore.setState({ sessions: listed(3), _listLimit: undefined });
    handler({ sessionId: 'r1', active: false, projectSlug: 'proj-a' });
    await vi.advanceTimersByTimeAsync(500);

    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sessionsApi.list).mock.calls[0][1]?.limit).toBeUndefined();
  });
});
