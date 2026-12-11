/**
 * RU-03.1 v2 #26 — the session list follows project-room broadcasts, and a reconnect is a
 * gap in them. The store re-reads the list on screen on every reconnect (not on the first
 * connection), so the chat screen's quick panel catches up like the sessions page did.
 * Socket mock keeps every handler per event (the page and the store both listen).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { socketHandlers, fakeSocket } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const socketHandlers = new Map<string, Array<(data?: any) => void>>();
  const fakeSocket = {
    connected: false,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on: (event: string, cb: (data?: any) => void) => {
      socketHandlers.set(event, [...(socketHandlers.get(event) ?? []), cb]);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    off: (event: string, cb: (data?: any) => void) => {
      socketHandlers.set(event, (socketHandlers.get(event) ?? []).filter((h) => h !== cb));
    },
  };
  return { socketHandlers, fakeSocket };
});

vi.mock('../../services/socket', () => ({
  getSocket: () => fakeSocket,
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: vi.fn() },
}));

import { useSessionStore } from '../sessionStore';
import { sessionsApi } from '../../services/api/sessions';
import { ProjectSessionsPage } from '../../pages/ProjectSessionsPage';

async function listenersReady(): Promise<void> {
  // Module-level registration runs on a 0ms timer after import.
  for (let i = 0; i < 50 && !socketHandlers.has('session:unread-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(socketHandlers.has('session:unread-change')).toBe(true);
}

function fireConnect() {
  fakeSocket.connected = true;
  for (const h of socketHandlers.get('connect') ?? []) h();
}

describe('sessionStore — reconnect catch-up (RU-03.1 v2 #26)', () => {
  beforeEach(async () => {
    await listenersReady();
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

  it('the first connection does not re-read; each reconnect re-reads the list on screen once', async () => {
    // The socket was not connected when the store registered: this is the first connection.
    fireConnect();
    expect(sessionsApi.list).not.toHaveBeenCalled();

    // The paged screens read the first page. A stale dot (the clear was broadcast while
    // this socket was outside the room).
    vi.mocked(sessionsApi.list).mockResolvedValueOnce({
      sessions: [{ sessionId: 's1', firstPrompt: 'p', messageCount: 1, created: '', modified: '', unread: true }],
      total: 1,
      hasMore: false,
    } as never);
    await useSessionStore.getState().fetchSessions('proj-a', { limit: 20 });
    expect(useSessionStore.getState().sessions[0]?.unread).toBe(true);
    vi.mocked(sessionsApi.list).mockClear();
    vi.mocked(sessionsApi.list).mockResolvedValue({
      sessions: [{ sessionId: 's1', firstPrompt: 'p', messageCount: 1, created: '', modified: '', unread: false }],
      total: 1,
      hasMore: false,
    } as never);

    fireConnect();
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledWith('proj-a', expect.objectContaining({ limit: 20 }));
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0]?.unread).toBe(false));
  });

  // RU-03.1 v2 verify15 신규-A: the re-read keeps the window on screen.
  const rows = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      sessionId: `s${from + i}`, firstPrompt: 'p', messageCount: 3, created: '', modified: '',
    }));

  it('a list read without a limit (the overview) is re-read without one — its totals stay whole', async () => {
    fireConnect(); // past the first connection
    vi.mocked(sessionsApi.list).mockImplementation(async (_slug, opts) =>
      (opts?.limit
        ? { sessions: rows(0, opts.limit), total: 30, hasMore: true }
        : { sessions: rows(0, 30), total: 30, hasMore: false }) as never);
    await useSessionStore.getState().fetchSessions('proj-a');
    expect(useSessionStore.getState().sessions).toHaveLength(30);
    vi.mocked(sessionsApi.list).mockClear();

    fireConnect();
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sessionsApi.list).mock.calls[0][1]?.limit).toBeUndefined();
    await vi.waitFor(() => expect(useSessionStore.getState().isRefreshing).toBe(false));
    const after = useSessionStore.getState().sessions;
    expect(after).toHaveLength(30);
    expect(after.reduce((sum, s) => sum + s.messageCount, 0)).toBe(90);
  });

  it('a paged list grown by "load more" is re-read at its grown size — the loaded rows stay', async () => {
    fireConnect(); // past the first connection
    vi.mocked(sessionsApi.list).mockImplementation(async (_slug, opts) => {
      const offset = opts?.offset ?? 0;
      const limit = opts?.limit ?? 60;
      return { sessions: rows(offset, Math.min(limit, 60 - offset)), total: 60, hasMore: offset + limit < 60 } as never;
    });
    await useSessionStore.getState().fetchSessions('proj-a', { limit: 20 });
    await useSessionStore.getState().loadMoreSessions('proj-a');
    expect(useSessionStore.getState().sessions).toHaveLength(40);
    vi.mocked(sessionsApi.list).mockClear();

    fireConnect();
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledWith('proj-a', expect.objectContaining({ limit: 40 }));
    await vi.waitFor(() => expect(useSessionStore.getState().isRefreshing).toBe(false));
    expect(useSessionStore.getState().sessions).toHaveLength(40);
    expect(useSessionStore.getState().hasMore).toBe(true);
  });

  it('a reconnect with no list on screen reads nothing', async () => {
    fireConnect(); // past the first connection (idempotent if an earlier test did it)
    vi.mocked(sessionsApi.list).mockClear();
    useSessionStore.setState({ currentProjectSlug: null });

    fireConnect();
    expect(sessionsApi.list).not.toHaveBeenCalled();
  });

  it('the sessions page re-reads once on reconnect — the store does it, the page no longer repeats it', async () => {
    fireConnect(); // past the first connection
    render(
      <MemoryRouter initialEntries={['/project/proj-a/sessions']}>
        <Routes>
          <Route path="/project/:projectSlug/sessions" element={<ProjectSessionsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() => expect(sessionsApi.list).toHaveBeenCalled());
    await vi.waitFor(() => expect(useSessionStore.getState().isLoading).toBe(false));
    vi.mocked(sessionsApi.list).mockClear();

    fireConnect();
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
    cleanup();
  });
});
