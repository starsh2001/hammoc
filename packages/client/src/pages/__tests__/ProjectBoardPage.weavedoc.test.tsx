/**
 * ProjectBoardPage — WeaveDoc open items (Story BS-57).
 *
 * A WeaveDoc card opens its ruling dialog on a click or from its menu, and its
 * menu opens the ledger file; a read that failed and conflicts that could not be
 * read are said on the board, not shown as an empty mine.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem, ProjectInfo } from '@hammoc/shared';
import { ProjectBoardPage } from '../ProjectBoardPage';
import { useProjectStore } from '../../stores/projectStore';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => vi.fn(), useParams: () => ({ projectSlug: 'proj-1' }) };
});

const board = vi.hoisted(() => ({
  items: [] as BoardItem[],
  weavedocScanError: null as string | null,
  weavedocConflictsUnknown: false,
}));
vi.mock('../../hooks/useBoard', () => ({
  useBoard: () => ({
    viewMode: 'kanban',
    visibleColumns: 5,
    isLoading: false,
    error: null,
    itemsByColumn: { Open: board.items },
    items: board.items,
    packageScanFailed: false,
    weavedocScanError: board.weavedocScanError,
    weavedocConflictsUnknown: board.weavedocConflictsUnknown,
    boardConfig: DEFAULT_BOARD_CONFIG,
    viewConfig: DEFAULT_BOARD_CONFIG,
    grouping: 'status',
    setGrouping: vi.fn(),
    setViewMode: vi.fn(),
    setVisibleColumns: vi.fn(),
    createIssue: vi.fn(),
    updateBoardConfig: vi.fn(),
    resetBoardConfig: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('../../hooks/useMethodologyStatus', () => ({ useMethodologyStatus: vi.fn() }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ isAvailable: true, isLoading: false }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ isReady: false, codexStatus: null, isLoading: false, error: null, refetch: vi.fn() }),
}));
vi.mock('../../services/api/board.js', () => ({
  boardApi: { updateIssue: vi.fn().mockResolvedValue({}), legacyIssueCount: vi.fn().mockResolvedValue({ count: 0 }) },
}));
vi.mock('../../utils/startSessionWithPrompt', () => ({ startSessionWithPrompt: vi.fn(() => 'sess-1') }));
const openFileInEditor = vi.hoisted(() => vi.fn());
vi.mock('../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ openFileInEditor, requestFileNavigation: vi.fn() }) },
}));

const question: BoardItem = {
  id: 'weavedoc-question:q1',
  type: 'weavedoc',
  title: 'Who owns billing?',
  status: 'open',
  weavedoc: { kind: 'question', file: 'questions.md', text: 'Who owns billing?' },
};

function renderBoard(items: BoardItem[], over: Partial<typeof board> = {}) {
  Object.assign(board, { items, weavedocScanError: null, weavedocConflictsUnknown: false, ...over });
  useProjectStore.setState({
    projects: [
      { originalPath: '/work/proj-1', projectSlug: 'proj-1', sessionCount: 0, lastModified: '2026-01-01T00:00:00.000Z', methodology: 'weavedoc', isBmadProject: false } as ProjectInfo,
    ],
  });
  return render(
    <MemoryRouter initialEntries={['/project/proj-1/board']}>
      <ProjectBoardPage />
    </MemoryRouter>,
  );
}

describe('ProjectBoardPage — WeaveDoc open items', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(useMethodologyStatus).mockReturnValue({
      data: null, methodology: null, status: null, isLoading: false, isRefreshing: false, error: null, retry: vi.fn(),
    });
  });

  it('opens the ruling dialog on a card click', () => {
    renderBoard([question]);
    expect(screen.queryByTestId('weavedoc-item-dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Who owns billing?'));

    expect(screen.getByTestId('weavedoc-item-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-question-answer-input')).toBeInTheDocument();
  });

  it('offers the dialog and the ledger file from the card menu, and no issue action', () => {
    renderBoard([question]);
    fireEvent.click(screen.getByLabelText('카드 메뉴'));

    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['처리하기', '장부 파일 열기']);
    fireEvent.click(screen.getByText('장부 파일 열기'));
    expect(openFileInEditor).toHaveBeenCalledWith('proj-1', 'questions.md');

    fireEvent.click(screen.getByLabelText('카드 메뉴'));
    fireEvent.click(screen.getByText('처리하기'));
    expect(screen.getByTestId('weavedoc-item-dialog')).toBeInTheDocument();
  });

  it('says a failed read and unreadable conflicts on the board', () => {
    renderBoard([], { weavedocScanError: 'runtime timed out', weavedocConflictsUnknown: true });

    expect(screen.getByTestId('board-weavedoc-scan-error')).toHaveTextContent('runtime timed out');
    expect(screen.getByTestId('board-weavedoc-conflicts-unknown')).toHaveTextContent('충돌 카드가 없다고 충돌이 없는 것은 아닙니다');
  });

  it('shows neither notice when the read went through', () => {
    renderBoard([question]);

    expect(screen.queryByTestId('board-weavedoc-scan-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('board-weavedoc-conflicts-unknown')).not.toBeInTheDocument();
  });
});
