/**
 * RU-09.1.2 v2 #46 (owner answer Q45 ⓐ) — the sessions page: a conversation waiting for a
 * person's answer offers its delete, asks once "stop and delete?" and sends the delete with
 * that intent; a generating row and a script run's row stay blocked, each with its reason; a
 * list that had not heard the row waits gets the same question from the server's refusal; a
 * batch names the waiting ones and carries the intent. Harness of ProjectSessionsPage.ru0921.test.tsx.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from '../../services/api/client';

const { listMock, deleteMock, deleteBatchMock, toastMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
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
  sessionsApi: { list: listMock, delete: deleteMock, deleteBatch: deleteBatchMock, markAllRead: vi.fn() },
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

/** Open the ⋮ menu of the card showing `prompt` and return its delete item. */
const menuItemOf = (prompt: string) => {
  const cardOf = (el: Element) => {
    let node: Element | null = el;
    while (node && !node.textContent?.includes('prompt ')) node = node.parentElement;
    return node;
  };
  const button = screen.getAllByRole('button', { name: '세션 메뉴' }).find((b) => cardOf(b)?.textContent?.includes(prompt));
  fireEvent.click(button!);
  return screen.getByRole('menuitem', { name: '세션 삭제' });
};

describe('ProjectSessionsPage — a conversation waiting for an answer (RU-09.1.2 v2 #46)', () => {
  beforeEach(() => {
    listMock.mockReset();
    deleteMock.mockReset();
    deleteBatchMock.mockReset();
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

  it('a waiting row offers its delete, asks "stop and delete?" once and sends the intent', async () => {
    listMock.mockResolvedValue({ sessions: [row('W', { isStreaming: true, isAwaitingAnswer: true })], hasMore: false, total: 1 });
    deleteMock.mockResolvedValue({ success: true });
    renderPage();
    await screen.findByText('prompt W');

    const item = menuItemOf('prompt W');
    // Before: disabled with "cannot delete while streaming".
    expect(item).toBeEnabled();
    expect(item).toHaveAttribute('title', '답을 기다리는 중 — 삭제하면 먼저 중단합니다');
    fireEvent.click(item);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('답을 기다리는 중입니다. 중단하고 삭제할까요?');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '중단하고 삭제' }));
    });
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith('p1', 'W', { stopAwaiting: true });
    expect(screen.queryByText('prompt W')).not.toBeInTheDocument();
  });

  it('a generating row and a script run\'s row stay blocked, each with its reason', async () => {
    listMock.mockResolvedValue({
      sessions: [
        row('G', { isStreaming: true }),
        row('H', { isStreaming: true, isAwaitingAnswer: true, runnerOwner: { instanceId: 'run-1' } }),
      ],
      hasMore: false,
      total: 2,
    });
    renderPage();
    await screen.findByText('prompt G');

    const generating = menuItemOf('prompt G');
    expect(generating).toBeDisabled();
    expect(generating).toHaveAttribute('title', '응답을 생성 중에는 삭제할 수 없습니다');
    fireEvent.keyDown(document, { key: 'Escape' });

    const held = menuItemOf('prompt H');
    expect(held).toBeDisabled();
    expect(held).toHaveAttribute('title', '스크립트 실행이 쥐고 있어 삭제할 수 없습니다');
  });

  it('a list that had not heard the row waits gets the same question from the server\'s refusal', async () => {
    listMock.mockResolvedValue({ sessions: [row('S')], hasMore: false, total: 1 });
    deleteMock
      .mockRejectedValueOnce(new ApiError(409, 'SESSION_AWAITING_ANSWER', 'waiting'))
      .mockResolvedValueOnce({ success: true });
    renderPage();
    await screen.findByText('prompt S');

    fireEvent.click(menuItemOf('prompt S'));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    });
    expect(deleteMock).toHaveBeenLastCalledWith('p1', 'S', { stopAwaiting: false });
    expect(toastMock.error).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('답을 기다리는 중입니다. 중단하고 삭제할까요?');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '중단하고 삭제' }));
    });
    expect(deleteMock).toHaveBeenLastCalledWith('p1', 'S', { stopAwaiting: true });
    expect(screen.queryByText('prompt S')).not.toBeInTheDocument();
  });

  it('a batch names the waiting ones and carries the intent; the generating one is left out', async () => {
    listMock.mockResolvedValue({
      sessions: [row('W', { isStreaming: true, isAwaitingAnswer: true }), row('G', { isStreaming: true }), row('F')],
      hasMore: false,
      total: 3,
    });
    deleteBatchMock.mockResolvedValue({ deleted: 2, failed: 0, skipped: [] });
    renderPage();
    await screen.findByText('prompt W');

    fireEvent.click(screen.getByRole('button', { name: '선택 모드' }));
    fireEvent.click(screen.getByRole('button', { name: '모두 선택' }));
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('그중 1개는 답을 기다리는 중입니다. 중단하고 함께 삭제합니다.');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '삭제' }));
    });
    expect(deleteBatchMock).toHaveBeenCalledWith('p1', expect.arrayContaining(['W', 'F']), { stopAwaiting: true });
    expect(deleteBatchMock.mock.calls[0][1]).not.toContain('G');
  });
});
