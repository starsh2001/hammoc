/**
 * ProjectBoardPage — GroveSpec issue link (Story BS-42).
 *
 * The "GroveSpec 작업으로 진행" entry exists only on GroveSpec projects: it
 * marks the issue In Progress and opens `%grovespec-issue <file>` on the
 * selected engine. A linked In Progress issue resumes in the same snippet; an
 * unlinked one keeps `%quick-fix-issue`. GroveSpec status is fetched only on
 * GroveSpec boards, without polling, and drives the "linked work done" state.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem, GrovespecStatusResponse, ProjectInfo } from '@hammoc/shared';
import { ProjectBoardPage } from '../ProjectBoardPage';
import { useProjectStore } from '../../stores/projectStore';
import { boardApi } from '../../services/api/board.js';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';

const navigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => navigate,
    useParams: () => ({ projectSlug: 'proj-1' }),
  };
});

const board = vi.hoisted(() => ({ items: [] as BoardItem[], packageScanFailed: false }));
vi.mock('../../hooks/useBoard', () => ({
  useBoard: () => ({
    viewMode: 'kanban',
    visibleColumns: 5,
    isLoading: false,
    error: null,
    itemsByColumn: { Open: board.items },
    items: board.items,
    packageScanFailed: board.packageScanFailed,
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
  boardApi: {
    updateIssue: vi.fn().mockResolvedValue({}),
    legacyIssueCount: vi.fn().mockResolvedValue({ count: 0 }),
  },
}));
vi.mock('../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'sess-1'),
}));
const openFileInEditor = vi.hoisted(() => vi.fn());
vi.mock('../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ openFileInEditor }) },
}));

const openIssue: BoardItem = {
  id: 'ISSUE-7',
  type: 'issue',
  title: 'Fix the widget',
  status: 'Open',
  externalRef: 'docs/issues/ISSUE-7.md',
};
const linkedInProgress: BoardItem = { ...openIssue, status: 'In Progress', linkedGrovespecNodes: ['TASK-2'] };

const statusPayload = (taskStatus: string): GrovespecStatusResponse =>
  ({
    formatVersion: { state: 'supported', declared: '1' },
    tree: [{ id: 'TASK-2', name: 'Widget', status: taskStatus, blockedBy: [], children: [], filePath: 'tasks/TASK-2.md' }],
    recheck: { state: 'empty', path: 'c.yaml', open: [], armed: [], waiting: [], broken: null },
  }) as unknown as GrovespecStatusResponse;

const mockStatus = vi.mocked(useMethodologyStatus);
function statusHook(over: Partial<ReturnType<typeof useMethodologyStatus>> = {}) {
  mockStatus.mockReturnValue({
    data: null, methodology: null, status: null, isLoading: false, isRefreshing: false, error: null, retry: vi.fn(),
    ...over,
  });
}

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

function renderBoard(methodology: ProjectInfo['methodology'], items: BoardItem[], packageScanFailed = false) {
  board.items = items;
  board.packageScanFailed = packageScanFailed;
  useProjectStore.setState({ projects: [makeProject(methodology)] });
  return render(
    <MemoryRouter initialEntries={['/project/proj-1/board']}>
      <ProjectBoardPage />
    </MemoryRouter>,
  );
}

const openMenu = () => fireEvent.click(screen.getByLabelText('카드 메뉴'));

describe('ProjectBoardPage — GroveSpec issue link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    statusHook();
  });

  it('GroveSpec entry: In Progress first, then %grovespec-issue session, then navigate', async () => {
    renderBoard('grovespec', [openIssue]);
    openMenu();
    fireEvent.click(screen.getByText('GroveSpec 작업으로 진행'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/project/proj-1/session/sess-1'));
    expect(boardApi.updateIssue).toHaveBeenCalledWith('proj-1', 'ISSUE-7', { status: 'In Progress' });
    expect(startSessionWithPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ projectSlug: 'proj-1', prompt: '%grovespec-issue docs/issues/ISSUE-7.md' }),
    );
  });

  it('status update failure: no session, existing error banner', async () => {
    vi.mocked(boardApi.updateIssue).mockRejectedValueOnce(new Error('boom'));
    renderBoard('grovespec', [openIssue]);
    openMenu();
    fireEvent.click(screen.getByText('GroveSpec 작업으로 진행'));

    expect(await screen.findByText('이슈 상태 변경에 실패했습니다.')).toBeInTheDocument();
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
  });

  it.each(['bmad', 'weavedoc', 'none'] as const)('%s project: no entry, no GroveSpec status fetch', (m) => {
    renderBoard(m, [openIssue]);
    openMenu();
    expect(screen.queryByText('GroveSpec 작업으로 진행')).not.toBeInTheDocument();
    expect(screen.getByText('바로 작업하기')).toBeInTheDocument();
    expect(mockStatus).toHaveBeenCalled();
    for (const call of mockStatus.mock.calls) expect(call[0]).toBeUndefined();
  });

  it('GroveSpec project: status fetched for the slug without polling', () => {
    renderBoard('grovespec', [openIssue]);
    expect(mockStatus).toHaveBeenCalledWith('proj-1');
  });

  it('resume: linked In Progress issue reopens %grovespec-issue', () => {
    renderBoard('grovespec', [linkedInProgress]);
    openMenu();
    fireEvent.click(screen.getByText('개발 이어가기'));
    expect(startSessionWithPrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompt: '%grovespec-issue docs/issues/ISSUE-7.md' }),
    );
  });

  it('resume: unlinked In Progress issue keeps %quick-fix-issue', () => {
    renderBoard('grovespec', [{ ...openIssue, status: 'In Progress' }]);
    openMenu();
    fireEvent.click(screen.getByText('개발 이어가기'));
    expect(startSessionWithPrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompt: '%quick-fix-issue docs/issues/ISSUE-7.md' }),
    );
  });

  it('all linked nodes done → "연결 작업 완료" and a manual "이슈 완료" that sets Done', async () => {
    statusHook({ methodology: 'grovespec', status: statusPayload('done') });
    renderBoard('grovespec', [linkedInProgress]);
    expect(screen.getByText('연결 작업 완료')).toBeInTheDocument();
    openMenu();
    fireEvent.click(screen.getByText('이슈 완료'));
    await waitFor(() =>
      expect(boardApi.updateIssue).toHaveBeenCalledWith('proj-1', 'ISSUE-7', { status: 'Done' }),
    );
  });

  it('linked node still in progress → no completion', () => {
    statusHook({ methodology: 'grovespec', status: statusPayload('implemented') });
    renderBoard('grovespec', [linkedInProgress]);
    expect(screen.queryByText('연결 작업 완료')).not.toBeInTheDocument();
    openMenu();
    expect(screen.queryByText('이슈 완료')).not.toBeInTheDocument();
  });

  it('fetch error (even with a cached done payload) → no completion', () => {
    statusHook({ methodology: 'grovespec', status: statusPayload('done'), error: 'network' });
    renderBoard('grovespec', [linkedInProgress]);
    expect(screen.queryByText('연결 작업 완료')).not.toBeInTheDocument();
  });

  it('envelope of another methodology → no completion', () => {
    statusHook({ methodology: 'bmad', status: statusPayload('done') });
    renderBoard('grovespec', [linkedInProgress]);
    expect(screen.queryByText('연결 작업 완료')).not.toBeInTheDocument();
  });
});

// Story BS-55: GroveSpec 1.0 work packages and works on the board
describe('ProjectBoardPage — GroveSpec work packages', () => {
  const pkg: BoardItem = {
    id: 'WP-3',
    type: 'package',
    title: 'the totals row',
    status: 'closed',
    filePath: 'docs/packages/WP-3.md',
    storyProgress: { total: 2, done: 2 },
    works: [
      { id: 'W1', title: 'Sum', status: 'Done' },
      { id: 'W2', title: 'Round', status: 'Done' },
    ],
  };
  const work: BoardItem = { id: 'WP-4/W1', type: 'work', title: 'Export', status: 'In Progress', filePath: 'docs/packages/WP-4.md' };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    statusHook();
  });

  it("a package card opens its works — a closed one's too — and the dialog opens the package file", () => {
    renderBoard('grovespec', [pkg]);
    fireEvent.click(screen.getByText('the totals row'));
    const dialog = screen.getByRole('dialog', { name: '패키지 작업 항목' });
    expect(dialog).toHaveTextContent('Sum');
    expect(dialog).toHaveTextContent('Round');
    fireEvent.click(screen.getByRole('button', { name: '패키지 파일 열기' }));
    expect(openFileInEditor).toHaveBeenCalledWith('proj-1', 'docs/packages/WP-3.md');
    expect(screen.queryByRole('dialog', { name: '패키지 작업 항목' })).not.toBeInTheDocument();
  });

  it('a work card opens its package file', () => {
    renderBoard('grovespec', [work]);
    fireEvent.click(screen.getByText('Export'));
    expect(openFileInEditor).toHaveBeenCalledWith('proj-1', 'docs/packages/WP-4.md');
  });

  it('says so when the packages could not be read, and only then', () => {
    const { unmount } = renderBoard('grovespec', [openIssue], true);
    expect(screen.getByTestId('board-package-scan-error')).toHaveTextContent('작업 패키지를 읽지 못해 이슈만 표시합니다.');
    unmount();
    renderBoard('grovespec', [openIssue]);
    expect(screen.queryByTestId('board-package-scan-error')).not.toBeInTheDocument();
  });
});
