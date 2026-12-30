/**
 * ProjectBoardPage — Commit & Done snippet split by item type.
 *
 * The story action stays on the BMad dev-agent snippet (%commit-and-done),
 * while the issue action is methodology-neutral and takes the agent-free
 * issue variant (%commit-and-done-issue) keyed by the issue file path.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem } from '@hammoc/shared';
import { ProjectBoardPage } from '../ProjectBoardPage';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
    useParams: () => ({ projectSlug: 'proj-1' }),
  };
});

const readyForDoneIssue: BoardItem = {
  id: 'ISSUE-7',
  type: 'issue',
  title: 'Fix the widget',
  status: 'Ready for Done',
  severity: 'medium',
  issueType: 'bug',
  externalRef: 'custom/issues/ISSUE-7.md',
};

const qaPassedStory: BoardItem = {
  id: 'story-21.3',
  type: 'story',
  title: 'Story 21.3',
  status: 'Ready for Review',
  gateResult: 'PASS',
};

vi.mock('../../hooks/useBoard', () => ({
  useBoard: () => ({
    viewMode: 'kanban',
    visibleColumns: 5,
    isLoading: false,
    error: null,
    itemsByColumn: { Open: [readyForDoneIssue, qaPassedStory] },
    items: [readyForDoneIssue, qaPassedStory],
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

vi.mock('../../services/api/board.js', () => ({
  boardApi: {
    updateIssue: vi.fn().mockResolvedValue({}),
    updateStoryStatus: vi.fn().mockResolvedValue({}),
    legacyIssueCount: vi.fn().mockResolvedValue({ count: 0 }),
  },
}));

vi.mock('../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'fixed-session-uuid'),
}));

vi.mock('../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ openFileInEditor: vi.fn() }) },
}));

function renderBoard() {
  return render(
    <MemoryRouter initialEntries={['/project/proj-1/board']}>
      <ProjectBoardPage />
    </MemoryRouter>
  );
}

describe('ProjectBoardPage — Commit & Done snippet split (issue vs story)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('sends the agent-free issue variant with the issue file path', async () => {
    renderBoard();
    fireEvent.click(screen.getAllByLabelText('카드 메뉴')[0]);
    fireEvent.click(screen.getByText('커밋 후 이슈 완료'));

    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalled());
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'proj-1',
      prompt: '%commit-and-done-issue custom/issues/ISSUE-7.md',
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/proj-1/session/fixed-session-uuid');
  });

  it('keeps the story action on the BMad dev-agent snippet (regression pin)', async () => {
    renderBoard();
    fireEvent.click(screen.getAllByLabelText('카드 메뉴')[1]);
    fireEvent.click(screen.getByText('커밋 후 스토리 완료'));

    await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalled());
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'proj-1',
      prompt: '%commit-and-done 21.3',
    });
  });
});
