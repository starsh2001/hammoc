/**
 * ProjectBoardPage — Story BS-36 board run-engine selector.
 *
 * Pins that every session-starting card action dispatches with the selector's
 * effective engine (the per-project pick shared with the overview dashboard):
 * Default omits the provider so the server resolves its default-engine chain,
 * Claude / Codex pin it explicitly, and a stored pick whose engine is
 * unavailable degrades to Default (provider omitted) with a visible notice.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem, ProjectInfo } from '@hammoc/shared';
import { ProjectBoardPage } from '../ProjectBoardPage';
import { startSessionWithPrompt } from '../../utils/startSessionWithPrompt';
import { useProjectStore } from '../../stores/projectStore';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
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

const approvedStory: BoardItem = {
  id: 'story-21.3',
  type: 'story',
  title: 'Story 21.3',
  status: 'Approved',
  epicNumber: 21,
};

const inProgressIssue: BoardItem = { ...openIssue, status: 'In Progress' };
const readyForDoneIssue: BoardItem = { ...openIssue, status: 'Ready for Done' };
const draftStory: BoardItem = { ...approvedStory, status: 'Draft' };
const qaPassedStory: BoardItem = { ...approvedStory, status: 'Ready for Review', gateResult: 'PASS' };

const epicItem: BoardItem = {
  id: 'epic-21',
  type: 'epic',
  title: 'Project Board',
  status: 'In Progress',
  epicNumber: 21,
  storyProgress: { total: 3, done: 1 },
};

const board = vi.hoisted(() => ({ items: [] as BoardItem[] }));

vi.mock('../../hooks/useBoard', () => ({
  useBoard: () => ({
    viewMode: 'kanban',
    visibleColumns: 5,
    isLoading: false,
    error: null,
    itemsByColumn: { Open: board.items },
    items: board.items,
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

const codex = vi.hoisted(() => ({ ready: true }));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    isReady: codex.ready,
    codexStatus: { cliInstalled: codex.ready, authenticated: codex.ready },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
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

const bmadProject: ProjectInfo = {
  originalPath: '/work/proj-1',
  projectSlug: 'proj-1',
  sessionCount: 0,
  lastModified: '2026-01-01T00:00:00.000Z',
  methodology: 'bmad',
  isBmadProject: true,
};

function renderBoard(items: BoardItem[]) {
  board.items = items;
  return render(
    <MemoryRouter initialEntries={['/project/proj-1/board']}>
      <ProjectBoardPage />
    </MemoryRouter>
  );
}

async function runMenuAction(label: string) {
  fireEvent.click(screen.getByLabelText('카드 메뉴'));
  fireEvent.click(screen.getByText(label));
  await waitFor(() => expect(startSessionWithPrompt).toHaveBeenCalledTimes(1));
  return vi.mocked(startSessionWithPrompt).mock.calls[0][0];
}

// One row per session-starting handler — each must take the same `engine`
// from the selector.
const ACTIONS: Array<{ name: string; item: BoardItem; label: string; prompt: string }> = [
  { name: 'issue quick action', item: openIssue, label: '바로 작업하기', prompt: '%quick-fix-issue docs/issues/ISSUE-7.md' },
  { name: 'issue promote to story', item: openIssue, label: '스토리로 승격', prompt: '%promote-to-story docs/issues/ISSUE-7.md' },
  { name: 'issue resume development', item: inProgressIssue, label: '개발 이어가기', prompt: '%quick-fix-issue docs/issues/ISSUE-7.md' },
  { name: 'issue commit and done', item: readyForDoneIssue, label: '커밋 후 이슈 완료', prompt: '%commit-and-done-issue docs/issues/ISSUE-7.md' },
  { name: 'story validate and fix', item: draftStory, label: '스토리 검증 및 수정', prompt: '%validate-and-fix 21.3' },
  { name: 'story validate only', item: draftStory, label: '스토리 검증', prompt: '%validate-story 21.3' },
  { name: 'story start development', item: approvedStory, label: '개발 시작', prompt: '%develop-story 21.3' },
  { name: 'story QA re-request', item: qaPassedStory, label: 'QA 재요청', prompt: '%qa-review 21.3' },
  { name: 'epic create next story', item: epicItem, label: '다음 스토리 생성', prompt: '%draft-story 21' },
];

describe('ProjectBoardPage — run-engine selector (Story BS-36)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    codex.ready = true;
    useProjectStore.setState({ projects: [bmadProject] });
  });

  it('renders the run-engine selector under the toolbar', () => {
    renderBoard([openIssue]);
    expect(screen.getByTestId('methodology-engine-select')).toBeInTheDocument();
    expect(screen.getByTestId('methodology-engine-default')).toHaveAttribute('aria-checked', 'true');
  });

  it.each(ACTIONS)('Default selection: $name omits the engine (server chain)', async ({ item, label, prompt }) => {
    renderBoard([item]);
    const opts = await runMenuAction(label);
    expect(opts.prompt).toBe(prompt);
    expect(opts.engine).toBeUndefined();
  });

  it.each(ACTIONS.flatMap((a) => (['claude', 'codex'] as const).map((engine) => ({ ...a, engine }))))(
    'stored $engine pick: $name dispatches with engine=$engine',
    async ({ item, label, prompt, engine }) => {
      localStorage.setItem('hammoc.methodology-engine.proj-1', engine);
      renderBoard([item]);
      const opts = await runMenuAction(label);
      expect(opts).toMatchObject({ projectSlug: 'proj-1', prompt, engine });
      expect(mockNavigate).toHaveBeenCalledWith('/project/proj-1/session/fixed-session-uuid');
    },
  );

  it('a pick made in the board selector applies to the next card action', async () => {
    renderBoard([openIssue]);
    fireEvent.click(screen.getByTestId('methodology-engine-codex'));
    const opts = await runMenuAction('바로 작업하기');
    expect(opts.engine).toBe('codex');
    expect(localStorage.getItem('hammoc.methodology-engine.proj-1')).toBe('codex');
  });

  it('stored Codex pick with Codex unavailable degrades to Default (engine omitted) with a notice', async () => {
    codex.ready = false;
    localStorage.setItem('hammoc.methodology-engine.proj-1', 'codex');
    renderBoard([openIssue]);
    expect(screen.getByTestId('methodology-engine-degraded')).toBeInTheDocument();
    const opts = await runMenuAction('바로 작업하기');
    expect(opts.engine).toBeUndefined();
  });

  it('the card menu has no "(Codex)" action variants', () => {
    renderBoard([openIssue]);
    fireEvent.click(screen.getByLabelText('카드 메뉴'));
    expect(screen.queryByText(/\(Codex\)/)).not.toBeInTheDocument();
  });
});

// Story 61.3: the card actions run the shared plan — the same messages, the same status-first rule.
describe('ProjectBoardPage — shared card action plan (Story 61.3)', () => {
  const qaFailedStory: BoardItem = { ...approvedStory, status: 'Ready for Review', gateResult: 'FAIL' };
  const inProgressStory: BoardItem = { ...approvedStory, status: 'In Progress' };
  const reviewStory: BoardItem = { ...approvedStory, status: 'Ready for Review' };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useProjectStore.setState({ projects: [bmadProject] });
  });

  it.each([
    { name: 'story resume development', item: inProgressStory, label: '개발 이어가기', prompt: '%develop-story 21.3' },
    { name: 'story complete', item: qaPassedStory, label: '스토리 완료', prompt: '%mark-done 21.3' },
    { name: 'story commit and complete', item: qaPassedStory, label: '커밋 후 스토리 완료', prompt: '%commit-and-done 21.3' },
    { name: 'story apply QA fixes', item: qaFailedStory, label: 'QA 반영', prompt: '%apply-qa-fixes 21.3' },
    { name: 'story QA review (failed gate, no marker)', item: qaFailedStory, label: 'QA 리뷰 요청', prompt: '%qa-review 21.3' },
    { name: 'story QA review (no gate)', item: reviewStory, label: 'QA 리뷰 요청', prompt: '%qa-review 21.3' },
  ])('$name sends $prompt', async ({ item, label, prompt }) => {
    renderBoard([item]);
    expect((await runMenuAction(label)).prompt).toBe(prompt);
  });

  it('start development sets the story In Progress first; a failed change sends nothing', async () => {
    const { boardApi } = await import('../../services/api/board.js');
    vi.mocked(boardApi.updateStoryStatus).mockRejectedValueOnce(new Error('write failed'));
    renderBoard([approvedStory]);
    fireEvent.click(screen.getByLabelText('카드 메뉴'));
    fireEvent.click(screen.getByText('개발 시작'));
    await waitFor(() => expect(boardApi.updateStoryStatus).toHaveBeenCalledWith('proj-1', 'story-21.3', 'In Progress'));
    await waitFor(() => expect(screen.getByText('이슈 상태 변경에 실패했습니다.')).toBeInTheDocument());
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
  });

  it('a done epic offers no "create next story"', () => {
    renderBoard([{ ...epicItem, status: 'Done' }]);
    fireEvent.click(screen.getByLabelText('카드 메뉴'));
    expect(screen.queryByText('다음 스토리 생성')).not.toBeInTheDocument();
  });
});
