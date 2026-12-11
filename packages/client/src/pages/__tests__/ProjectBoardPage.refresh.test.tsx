/**
 * ProjectBoardPage — RU-09.2.2 v2 #1·#3·#4·#8: the real board store under the page.
 *
 * Pins that a refresh after a card action keeps the board (and an open dialog)
 * mounted, that a failed create on an empty board keeps the typed form, that
 * edit attachments upload before the board re-reads the issue, that attachment
 * upload failures are reported, and that page state from one project does not
 * carry over to the next.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Link } from 'react-router-dom';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem, BoardResponse } from '@hammoc/shared';
import { ProjectBoardPage } from '../ProjectBoardPage';
import { useBoardStore } from '../../stores/boardStore';

const api = vi.hoisted(() => ({
  getBoard: vi.fn(),
  createIssue: vi.fn(),
  updateIssue: vi.fn(),
  deleteIssue: vi.fn(),
  updateStoryStatus: vi.fn(),
  uploadAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
  legacyIssueCount: vi.fn(),
  migrateIssues: vi.fn(),
  getAttachmentUrl: vi.fn(() => '/x'),
}));

vi.mock('../../services/api/board', () => ({ boardApi: api }));
vi.mock('../../services/api/board.js', () => ({ boardApi: api }));
vi.mock('../../services/api/projects', () => ({ projectsApi: { updateSettings: vi.fn() } }));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => vi.fn() };
});
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ isAvailable: true, isLoading: false }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    isReady: true,
    codexStatus: { cliInstalled: true, authenticated: true },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../utils/startSessionWithPrompt', () => ({ startSessionWithPrompt: vi.fn(() => 'sid') }));
vi.mock('../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ openFileInEditor: vi.fn() }) },
}));

const openIssue: BoardItem = { id: 'ISSUE-7', type: 'issue', title: 'Fix the widget', status: 'Open' };

function boardOf(items: BoardItem[]): BoardResponse {
  return { items, config: DEFAULT_BOARD_CONFIG };
}

function renderAt(slug: string) {
  return render(
    <MemoryRouter initialEntries={[`/project/${slug}/board`]}>
      <Routes>
        <Route
          path="/project/:projectSlug/board"
          element={
            <>
              <Link to="/project/proj-b/board">to-b</Link>
              <ProjectBoardPage />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useBoardStore.setState({ items: [], error: null, isLoading: false, cardOrder: {}, boardSlug: null, loadedSlug: null });
  api.legacyIssueCount.mockResolvedValue({ count: 0 });
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});

describe('ProjectBoardPage — refresh and dialogs (RU-09.2.2 v2)', () => {
  it('#1 keeps the board on screen while a card action refreshes it', async () => {
    api.getBoard.mockResolvedValueOnce(boardOf([openIssue]));
    renderAt('proj-a');
    await screen.findByText('Fix the widget');

    api.updateIssue.mockResolvedValue({});
    api.getBoard.mockReturnValueOnce(new Promise(() => {})); // the refresh never settles
    fireEvent.click(screen.getByLabelText('카드 메뉴'));
    fireEvent.click(screen.getByRole('menuitem', { name: '닫기' }));

    await waitFor(() => expect(api.getBoard).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Fix the widget')).toBeInTheDocument();
    expect(document.querySelector('.animate-pulse')).toBeNull();
  });

  it('#1 keeps the typed form when a create fails on an empty board', async () => {
    api.getBoard.mockResolvedValueOnce(boardOf([]));
    renderAt('proj-a');
    await waitFor(() => expect(useBoardStore.getState().loadedSlug).toBe('proj-a'));

    fireEvent.click(screen.getByRole('button', { name: '이슈 추가' }));
    fireEvent.change(screen.getByLabelText(/제목/), { target: { value: 'Typed title' } });
    api.createIssue.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.submit(screen.getByLabelText(/제목/).closest('form')!);

    await waitFor(() => expect(api.createIssue).toHaveBeenCalled());
    await waitFor(() => expect(useBoardStore.getState().error).toBeTruthy());
    expect(screen.getByLabelText(/제목/)).toHaveValue('Typed title');
  });

  it('#3 uploads the added attachments before the board re-reads the issue', async () => {
    const order: string[] = [];
    api.getBoard.mockResolvedValueOnce(boardOf([openIssue]));
    renderAt('proj-a');
    fireEvent.click(await screen.findByText('Fix the widget'));

    api.updateIssue.mockImplementation(async () => { order.push('update'); return {}; });
    api.uploadAttachment.mockImplementation(async () => { order.push('upload'); return {}; });
    api.getBoard.mockImplementation(async () => { order.push('refresh'); return boardOf([openIssue]); });
    const input = document.querySelector('[role="dialog"] input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['x'], 'shot.png', { type: 'image/png' })] } });
    fireEvent.click(screen.getByText('저장'));

    await waitFor(() => expect(order).toEqual(['update', 'upload', 'refresh']));
    await waitFor(() => expect(screen.queryByText('이슈 편집')).not.toBeInTheDocument());
  });

  it('#4 reports a failed attachment upload after creating the issue', async () => {
    api.getBoard.mockResolvedValue(boardOf([]));
    renderAt('proj-a');
    await waitFor(() => expect(useBoardStore.getState().loadedSlug).toBe('proj-a'));

    fireEvent.click(screen.getByRole('button', { name: '이슈 추가' }));
    fireEvent.change(screen.getByLabelText(/제목/), { target: { value: 'With picture' } });
    const input = document.querySelector('[role="dialog"] input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
    api.createIssue.mockResolvedValueOnce({ ...openIssue, id: 'ISSUE-8' });
    api.uploadAttachment.mockRejectedValueOnce(new Error('too big'));
    fireEvent.submit(screen.getByLabelText(/제목/).closest('form')!);

    expect(await screen.findByText('이슈는 저장했지만 첨부 1개를 올리지 못했습니다: a.png')).toBeInTheDocument();
  });

  it("#8 drops the previous project's legacy-issue banner on a project switch", async () => {
    api.getBoard.mockResolvedValue(boardOf([]));
    api.legacyIssueCount.mockResolvedValueOnce({ count: 3 }).mockRejectedValueOnce(new Error('offline'));
    renderAt('proj-a');
    expect(await screen.findByText(/레거시 형식의 이슈가 3개/)).toBeInTheDocument();

    fireEvent.click(screen.getByText('to-b'));

    await waitFor(() => expect(api.legacyIssueCount).toHaveBeenCalledWith('proj-b'));
    await waitFor(() => expect(useBoardStore.getState().loadedSlug).toBe('proj-b'));
    expect(screen.queryByText(/레거시 형식의 이슈가 3개/)).not.toBeInTheDocument();
  });
});

describe('ProjectBoardPage — unreadable story side (RU-09.1.2 v2 #32)', () => {
  it('shows the issues with a notice when the story scan failed', async () => {
    api.getBoard.mockResolvedValueOnce({ ...boardOf([openIssue]), storyScanError: { code: 'ELOOP' } });
    renderAt('proj-a');
    await screen.findByText('Fix the widget');
    expect(screen.getByTestId('board-story-scan-error')).toHaveTextContent('ELOOP');
  });

  it('shows no notice when the stories were read', async () => {
    api.getBoard.mockResolvedValueOnce(boardOf([openIssue]));
    renderAt('proj-a');
    await screen.findByText('Fix the widget');
    expect(screen.queryByTestId('board-story-scan-error')).toBeNull();
  });
});
