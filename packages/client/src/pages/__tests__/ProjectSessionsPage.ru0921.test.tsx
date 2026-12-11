/**
 * RU-09.2.1 v2 — the sessions page: "delete empty sessions" picks only rows with nothing in
 * them (#4), a failed plain list load says so and can be retried (#5), and "mark all read"
 * is not ruled out by the first page alone (#6), and a delete that was refused, skipped or
 * failed says so instead of vanishing into the list's error slot (#17), and an open card
 * ⋮ menu follows its card when a turn moves it to another section (#38).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from '../../services/api/client';

const { listMock, deleteMock, deleteBatchMock, markAllReadMock, toastMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  markAllReadMock: vi.fn(),
  deleteMock: vi.fn(),
  deleteBatchMock: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('sonner', () => ({ toast: toastMock }));

vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: listMock, delete: deleteMock, deleteBatch: deleteBatchMock, markAllRead: markAllReadMock },
}));

import { ProjectSessionsPage } from '../ProjectSessionsPage';
import { useSessionStore } from '../../stores/sessionStore';

const row = (sessionId: string, over: Record<string, unknown> = {}) => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 1,
  created: '2026-10-01T00:00:00Z',
  modified: '2026-10-01T00:00:00Z',
  ...over,
});

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/project/p1/sessions']}>
      <Routes>
        <Route path="/project/:projectSlug/sessions" element={<ProjectSessionsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectSessionsPage (RU-09.2.1 v2)', () => {
  beforeEach(() => {
    listMock.mockReset();
    deleteMock.mockReset();
    deleteBatchMock.mockReset();
    markAllReadMock.mockReset();
    Object.values(toastMock).forEach((f) => f.mockReset());
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: null,
      hasMore: false,
      isLoading: false,
      isLoadingMore: false,
      searchQuery: '',
      error: null,
      includeEmpty: false,
    });
  });

  it('#4: a conversation with messages but no first prompt is not offered as empty', async () => {
    useSessionStore.setState({ includeEmpty: true });
    listMock.mockResolvedValue({
      sessions: [
        row('truly-empty', { firstPrompt: '', messageCount: 0 }),
        row('untitled', { firstPrompt: '', messageCount: 12 }),
        row('normal'),
      ],
      hasMore: false,
      total: 3,
    });
    renderPage();
    await screen.findAllByText('(빈 세션)');
    fireEvent.click(screen.getByText('빈 세션 삭제'));

    expect(await screen.findByText(/빈 세션 1개를 삭제하시겠습니까/)).toBeInTheDocument();
  });

  it('#5: a failed plain list load shows why, with a retry that loads the list', async () => {
    listMock.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', 'boom'));
    renderPage();

    const failure = await screen.findByTestId('session-list-error');
    expect(failure).toHaveTextContent(/./);

    listMock.mockResolvedValueOnce({ sessions: [row('back')], hasMore: false, total: 1 });
    fireEvent.click(within(failure).getByRole('button', { name: '새로고침' }));
    expect(await screen.findByText('prompt back')).toBeInTheDocument();
  });

  it('#6: "mark all read" stays available while more pages are unloaded', async () => {
    listMock.mockResolvedValue({ sessions: [row('read-1'), row('read-2')], hasMore: true, total: 30 });
    renderPage();
    await screen.findByText('prompt read-1');
    fireEvent.click(screen.getByTestId('session-bulk-menu'));

    expect(screen.getByTestId('mark-all-read-button')).toBeEnabled();
  });

  it('#6: with the whole project loaded and nothing unread it is still ruled out', async () => {
    listMock.mockResolvedValue({ sessions: [row('read-1')], hasMore: false, total: 1 });
    renderPage();
    await screen.findByText('prompt read-1');
    fireEvent.click(screen.getByTestId('session-bulk-menu'));

    expect(screen.getByTestId('mark-all-read-button')).toBeDisabled();
  });
  it('RU-03.1 verify12 #25: with more pages unloaded and nothing unread loaded, the click reaches the server', async () => {
    listMock.mockResolvedValue({ sessions: [row('read-1'), row('read-2')], hasMore: true, total: 30 });
    markAllReadMock.mockResolvedValue({ cleared: 3 });
    renderPage();
    await screen.findByText('prompt read-1');
    fireEvent.click(screen.getByTestId('session-bulk-menu'));
    await act(async () => { fireEvent.click(screen.getByTestId('mark-all-read-button')); });

    expect(markAllReadMock).toHaveBeenCalledTimes(1);
    expect(markAllReadMock).toHaveBeenCalledWith('p1');
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('RU-03.1 verify12 #25: a failed whole-project request says so', async () => {
    listMock.mockResolvedValue({ sessions: [row('read-1')], hasMore: true, total: 30 });
    markAllReadMock.mockRejectedValue(new Error('network'));
    renderPage();
    await screen.findByText('prompt read-1');
    fireEvent.click(screen.getByTestId('session-bulk-menu'));
    await act(async () => { fireEvent.click(screen.getByTestId('mark-all-read-button')); });

    expect(markAllReadMock).toHaveBeenCalledWith('p1');
    expect(toastMock.error).toHaveBeenCalledTimes(1);
  });

  it('verify18 #27: Escape closes the toolbar bulk-actions menu', async () => {
    listMock.mockResolvedValue({ sessions: [row('read-1')], hasMore: false, total: 1 });
    renderPage();
    await screen.findByText('prompt read-1');
    fireEvent.click(screen.getByTestId('session-bulk-menu'));
    expect(screen.getByTestId('mark-all-read-button')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('mark-all-read-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('session-bulk-menu')).toHaveAttribute('aria-expanded', 'false');
  });

  describe('#17 session delete outcomes', () => {
    const held = 'A script run holds this session. Stop the run first.';
    const confirm = async () => {
      await act(async () => {
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
      });
    };
    const deleteOne = async (index: number) => {
      fireEvent.click(screen.getAllByRole('button', { name: '세션 메뉴' })[index]);
      fireEvent.click(screen.getByRole('menuitem', { name: '세션 삭제' }));
      await confirm();
    };
    const deleteAllSelected = async () => {
      fireEvent.click(screen.getByRole('button', { name: '선택 모드' }));
      fireEvent.click(screen.getByRole('button', { name: '모두 선택' }));
      fireEvent.click(screen.getByRole('button', { name: '삭제' }));
      await confirm();
    };

    it('a refused single delete toasts the reason and keeps the card, with no list error', async () => {
      listMock.mockResolvedValue({ sessions: [row('A'), row('B')], hasMore: false, total: 2 });
      deleteMock.mockRejectedValueOnce(new ApiError(409, 'SESSION_RUNNER_HELD', held));
      renderPage();
      await screen.findByText('prompt A');

      await deleteOne(0);

      expect(toastMock.error).toHaveBeenCalledWith(held);
      expect(screen.getByText('prompt A')).toBeInTheDocument();
      expect(screen.queryByTestId('session-list-error')).not.toBeInTheDocument();
    });

    it('a refusal does not linger: once the list empties it shows the empty state, not the old reason', async () => {
      listMock.mockResolvedValue({ sessions: [row('A')], hasMore: false, total: 1 });
      deleteMock.mockRejectedValueOnce(new ApiError(409, 'SESSION_RUNNER_HELD', held));
      renderPage();
      await screen.findByText('prompt A');
      await deleteOne(0);

      // The run let go — the same delete now goes through and the list is empty.
      deleteMock.mockResolvedValue({ success: true });
      await deleteOne(0);
      expect(screen.queryByText('prompt A')).not.toBeInTheDocument();
      expect(screen.queryByTestId('session-list-error')).not.toBeInTheDocument();
    });

    it('a batch with a skipped session takes out only the deleted one and says what it skipped', async () => {
      listMock.mockResolvedValue({ sessions: [row('A'), row('B')], hasMore: false, total: 2 });
      deleteBatchMock.mockResolvedValueOnce({ deleted: 1, failed: 0, skipped: ['A'] });
      renderPage();
      await screen.findByText('prompt A');

      await deleteAllSelected();

      expect(screen.getByText('prompt A')).toBeInTheDocument();
      expect(screen.queryByText('prompt B')).not.toBeInTheDocument();
      expect(toastMock.warning).toHaveBeenCalledTimes(1);
      expect(toastMock.warning.mock.calls[0][0]).toContain('1개');
      expect(toastMock.warning.mock.calls[0][0]).toContain('건너뛰었습니다');
    });

    it('a batch that deleted nothing keeps the list and says it failed', async () => {
      listMock.mockResolvedValue({ sessions: [row('A'), row('B')], hasMore: false, total: 2 });
      deleteBatchMock.mockResolvedValueOnce({ deleted: 0, failed: 2 });
      renderPage();
      await screen.findByText('prompt A');

      await deleteAllSelected();

      expect(screen.getByText('prompt A')).toBeInTheDocument();
      expect(screen.getByText('prompt B')).toBeInTheDocument();
      expect(toastMock.warning).toHaveBeenCalledWith(expect.stringContaining('삭제하지 못했습니다'));
    });

    it('a refused batch toasts the reason', async () => {
      listMock.mockResolvedValue({ sessions: [row('A')], hasMore: false, total: 1 });
      deleteBatchMock.mockRejectedValueOnce(new ApiError(409, 'SESSION_RUNNER_HELD', held));
      renderPage();
      await screen.findByText('prompt A');

      await deleteAllSelected();

      expect(toastMock.error).toHaveBeenCalledWith(held);
      expect(screen.getByText('prompt A')).toBeInTheDocument();
      expect(screen.queryByTestId('session-list-error')).not.toBeInTheDocument();
    });
  });

  describe('#38 an open card menu follows its card across sections', () => {
    const cardOf = (prompt: string) => screen.getByText(prompt).closest('[data-testid="session-card"]') as HTMLElement;
    const kebabOf = (prompt: string) => within(cardOf(prompt)).getByRole('button', { name: '세션 메뉴' });
    const endTurn = (sessionId: string) => act(() => { useSessionStore.getState().updateSessionStreaming(sessionId, false); });
    const openWithA = async () => {
      listMock.mockResolvedValue({ sessions: [row('A', { isStreaming: true }), row('B')], hasMore: false, total: 2 });
      renderPage();
      await screen.findByText('prompt A');
      expect(screen.getByTestId('active-sessions-section')).toContainElement(cardOf('prompt A'));
    };

    beforeEach(() => localStorage.clear());

    it('a turn ending moves the card out of "Active" and its menu stays open beside it', async () => {
      await openWithA();
      fireEvent.click(kebabOf('prompt A'));
      expect(screen.getAllByRole('menuitem')).toHaveLength(4);

      // Before: the card was re-created under the next section's box and the menu,
      // the old card's own state, vanished with it.
      endTurn('A');
      expect(screen.getByTestId('rest-sessions-section')).toContainElement(cardOf('prompt A'));
      expect(screen.getAllByRole('menuitem')).toHaveLength(4);
      expect(kebabOf('prompt A')).toHaveAttribute('aria-expanded', 'true');
      expect(kebabOf('prompt B')).toHaveAttribute('aria-expanded', 'false');
      // Still one menu, still acting on A.
      expect(screen.getAllByRole('menu')).toHaveLength(1);
    });

    it('focus moved inside the menu stays on the same item across the move', async () => {
      await openWithA();
      fireEvent.click(kebabOf('prompt A'));
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '이름 변경' }));

      endTurn('A');
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '이름 변경' }));
    });

    it('moving into a collapsed section closes it for good — expanding the section does not reopen it', async () => {
      await openWithA();
      fireEvent.click(screen.getByTestId('rest-sessions-toggle'));
      fireEvent.click(kebabOf('prompt A'));
      expect(screen.getByRole('menu')).toBeInTheDocument();

      endTurn('A');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('rest-sessions-toggle'));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(kebabOf('prompt A')).toHaveAttribute('aria-expanded', 'false');
    });

    it('a session leaving the list closes it, and it does not come back with the session', async () => {
      await openWithA();
      fireEvent.click(kebabOf('prompt A'));
      const rows = useSessionStore.getState().sessions;

      act(() => { useSessionStore.setState({ sessions: rows.filter((r) => r.sessionId !== 'A') }); });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      act(() => { useSessionStore.setState({ sessions: rows }); });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(kebabOf('prompt A')).toHaveAttribute('aria-expanded', 'false');
    });
  });
});
