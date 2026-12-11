/**
 * Story 62.2 (AC 6): the conversation's remembered permission mode edited outside Hammoc —
 * the notice next to the permission picker, shown on open and on a live file change, only
 * while "remember each session's permission mode" is on; apply switches the open
 * conversation to the accepted mode. The answer carries the mode shown (409 → re-read), and a
 * response for a conversation no longer open is dropped (QA PROT-622-1 / -2).
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockGet, mockResolve, socketHandlers, socketEmit, socketState } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockResolve: vi.fn(),
  socketHandlers: new Map<string, (payload: unknown) => void>(),
  socketEmit: vi.fn(),
  socketState: { connected: true },
}));

vi.mock('../../services/api/projects', () => ({
  projectsApi: { getSessionPermissionExternalChange: mockGet, resolveSessionPermissionExternalChange: mockResolve },
}));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    get connected() { return socketState.connected; },
    emit: socketEmit,
    on: (event: string, handler: (payload: unknown) => void) => socketHandlers.set(event, handler),
    off: (event: string) => socketHandlers.delete(event),
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { ApiError } from '../../services/api/client';
import { SessionPermissionExternalChangeNotice } from '../SessionPermissionExternalChangeNotice';
import { usePreferencesStore } from '../../stores/preferencesStore';

const waiting = { mode: 'default', pending: { value: 'bypassPermissions', detectedAt: '2026-10-19T00:00:00.000Z' } };

beforeEach(() => {
  vi.clearAllMocks();
  socketHandlers.clear();
  socketState.connected = true;
  usePreferencesStore.setState({ preferences: { sessionPermissionMemory: true } });
});

describe('SessionPermissionExternalChangeNotice', () => {
  it('shows the waiting mode on open; apply switches the conversation to it', async () => {
    mockGet.mockResolvedValue(waiting);
    mockResolve.mockResolvedValue({ mode: 'bypassPermissions', pending: null });
    const onAccepted = vi.fn();
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={onAccepted} />);
    const notice = await screen.findByTestId('session-permission-external-change');
    // Named as the settings screens name it, not as the raw token (QA PROT-622-4).
    expect(notice.textContent).toContain('Bypass');
    expect(notice.textContent).not.toContain('bypassPermissions');
    expect(mockGet).toHaveBeenCalledWith('p', 's-1');

    fireEvent.click(screen.getByTestId('session-permission-external-change-accept'));
    await waitFor(() => expect(onAccepted).toHaveBeenCalledWith('bypassPermissions'));
    expect(mockResolve).toHaveBeenCalledWith('p', 's-1', 'accept', 'bypassPermissions');
    await waitFor(() => expect(screen.queryByTestId('session-permission-external-change')).toBeNull());
  });

  it('discard leaves the conversation\'s mode alone', async () => {
    mockGet.mockResolvedValue(waiting);
    mockResolve.mockResolvedValue({ mode: 'default', pending: null });
    const onAccepted = vi.fn();
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={onAccepted} />);
    fireEvent.click(await screen.findByTestId('session-permission-external-change-discard'));
    await waitFor(() => expect(mockResolve).toHaveBeenCalledWith('p', 's-1', 'discard', 'bypassPermissions'));
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('a refused answer (the memory changed again since it was shown) re-reads the notice and switches nothing', async () => {
    mockGet
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue({ mode: 'default', pending: { value: 'dontAsk', detectedAt: '2026-10-19T00:00:01.000Z' } });
    mockResolve.mockRejectedValue(new ApiError(409, 'EXTERNAL_CHANGE_STALE', 'changed again'));
    const onAccepted = vi.fn();
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={onAccepted} />);
    fireEvent.click(await screen.findByTestId('session-permission-external-change-accept'));
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('session-permission-external-change').textContent).toContain('dontAsk'));
    expect(onAccepted).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that arrives after switching to another conversation', async () => {
    mockGet.mockImplementation(async (_p: string, sid: string) => (sid === 's-1' ? waiting : { mode: 'plan', pending: null }));
    let answer!: (v: unknown) => void;
    mockResolve.mockImplementation(() => new Promise((r) => { answer = r; }));
    const onAccepted = vi.fn();
    const { rerender } = render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={onAccepted} />);
    fireEvent.click(await screen.findByTestId('session-permission-external-change-accept'));
    rerender(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-2" onAccepted={onAccepted} />);
    await act(async () => { answer({ mode: 'bypassPermissions', pending: null }); });
    // s-1's accepted mode must not become s-2's mode.
    expect(onAccepted).not.toHaveBeenCalled();
    expect(screen.queryByTestId('session-permission-external-change')).toBeNull();
  });

  it('appears while open when the memory file changes (project harness feed)', async () => {
    mockGet.mockResolvedValueOnce({ mode: 'default', pending: null }).mockResolvedValue(waiting);
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={vi.fn()} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'p' });
    expect(screen.queryByTestId('session-permission-external-change')).toBeNull();

    await act(async () => {
      socketHandlers.get('harness:external-change')?.({ scope: 'project', projectSlug: 'p', path: '../.hammoc/session-permissions.json', type: 'modified' });
    });
    expect(await screen.findByTestId('session-permission-external-change')).toBeTruthy();
  });

  it('re-joins the harness feed and re-reads after the socket reconnects (RU-09.2.1 v2 #2)', async () => {
    mockGet.mockResolvedValueOnce({ mode: 'default', pending: null }).mockResolvedValue(waiting);
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={vi.fn()} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    socketEmit.mockClear();

    // The server dropped the old socket's watch; a change made while disconnected shows up.
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'p' });
    expect(await screen.findByTestId('session-permission-external-change')).toBeTruthy();
  });

  it('opened while disconnected, it joins once and leaves once (RU-09.2.1 v2 verify 신규-A)', async () => {
    mockGet.mockResolvedValue({ mode: 'default', pending: null });
    socketState.connected = false;
    const { unmount } = render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={vi.fn()} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    // Every emit reaches the server — one made while disconnected is buffered and flushed on connect.
    socketState.connected = true;
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    unmount();

    const sent = (event: string) => socketEmit.mock.calls.filter(([name]) => name === event).length;
    expect(sent('harness:subscribe')).toBe(1);
    expect(sent('harness:unsubscribe')).toBe(1);
  });

  it('says the remembered mode runs narrower while its protection record cannot be read (RU-09.1.1 v2 #7)', async () => {
    mockGet.mockResolvedValue({ mode: 'plan', pending: null, recordUnreadable: true });
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={vi.fn()} />);
    expect(await screen.findByTestId('session-permission-guarded-unreadable')).toBeTruthy();
    expect(screen.queryByTestId('session-permission-external-change')).toBeNull();
  });

  // RU-09.1.1 v2 #71: held by an unfinished move, the way back is that move's undo — not a backup restore.
  it('says an unfinished move holds the record, not that a backup restore brings it back', async () => {
    mockGet.mockResolvedValue({ mode: 'plan', pending: null, recordUnreadable: true, recordHeldByMove: true });
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={vi.fn()} />);
    const notice = await screen.findByTestId('session-permission-guarded-unreadable');
    expect(notice.textContent).toContain('위치 이동이 끝나지 않아');
    expect(notice.textContent).toContain('그 이동을 되돌리거나');
    expect(notice.textContent).not.toContain('백업에서');
  });

  it('stays out of the way when the memory preference is off', async () => {
    usePreferencesStore.setState({ preferences: { sessionPermissionMemory: false } });
    mockGet.mockResolvedValue(waiting);
    render(<SessionPermissionExternalChangeNotice projectSlug="p" sessionId="s-1" onAccepted={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockGet).not.toHaveBeenCalled();
    expect(screen.queryByTestId('session-permission-external-change')).toBeNull();
  });
});
