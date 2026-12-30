/**
 * ProjectBoardPage — promote menu methodology gating.
 *
 * Issues are methodology-neutral, but promote targets (story/epic) are BMad
 * artifacts: the promote menu items appear only on BMad projects, while the
 * methodology-agnostic issue actions (Quick Fix) stay everywhere.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem, ProjectInfo } from '@hammoc/shared';
import { ProjectBoardPage } from '../ProjectBoardPage';
import { useProjectStore } from '../../stores/projectStore';

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    useParams: () => ({ projectSlug: 'proj-1' }),
  };
});

const openIssue: BoardItem = {
  id: 'ISSUE-7',
  type: 'issue',
  title: 'Fix the widget',
  status: 'Open',
  severity: 'medium',
  issueType: 'bug',
};

vi.mock('../../hooks/useBoard', () => ({
  useBoard: () => ({
    viewMode: 'kanban',
    visibleColumns: 5,
    isLoading: false,
    error: null,
    itemsByColumn: { Open: [openIssue] },
    items: [openIssue],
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

vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ isAvailable: true, isLoading: false }),
}));

vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ isReady: false, codexStatus: null, isLoading: false, error: null, refetch: vi.fn() }),
}));

vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

// GroveSpec boards read node state for linked issues (Story BS-42).
vi.mock('../../hooks/useMethodologyStatus', () => ({
  useMethodologyStatus: () => ({ data: null, methodology: null, status: null, isLoading: false, isRefreshing: false, error: null, retry: vi.fn() }),
}));

vi.mock('../../services/api/board.js', () => ({
  boardApi: {
    updateIssue: vi.fn().mockResolvedValue({}),
    legacyIssueCount: vi.fn().mockResolvedValue({ count: 0 }),
  },
}));

vi.mock('../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'fixed-session-uuid'),
}));

vi.mock('../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ openFileInEditor: vi.fn() }) },
}));

function makeProject(methodology: ProjectInfo['methodology']): ProjectInfo {
  return {
    originalPath: '/work/proj-1',
    projectSlug: 'proj-1',
    sessionCount: 0,
    lastModified: '2026-01-01T00:00:00.000Z',
    methodology,
    isBmadProject: methodology === 'bmad',
  };
}

function renderBoard() {
  return render(
    <MemoryRouter initialEntries={['/project/proj-1/board']}>
      <ProjectBoardPage />
    </MemoryRouter>
  );
}

function openCardMenu() {
  fireEvent.click(screen.getByLabelText('카드 메뉴'));
}

describe('ProjectBoardPage — promote menu methodology gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useProjectStore.setState({ projects: [] });
  });

  it('shows promote items on a BMad project', () => {
    useProjectStore.setState({ projects: [makeProject('bmad')] });
    renderBoard();
    openCardMenu();

    expect(screen.getByText('스토리로 승격')).toBeInTheDocument();
    expect(screen.getByText('에픽으로 승격')).toBeInTheDocument();
  });

  it('hides promote items on a non-BMad project but keeps Quick Fix', () => {
    useProjectStore.setState({ projects: [makeProject('grovespec')] });
    renderBoard();
    openCardMenu();

    expect(screen.queryByText('스토리로 승격')).not.toBeInTheDocument();
    expect(screen.queryByText('에픽으로 승격')).not.toBeInTheDocument();
    expect(screen.getByText('바로 작업하기')).toBeInTheDocument();
  });

  it('hides promote items while the project list has not loaded', () => {
    renderBoard();
    openCardMenu();

    expect(screen.queryByText('스토리로 승격')).not.toBeInTheDocument();
    expect(screen.getByText('바로 작업하기')).toBeInTheDocument();
  });
});
