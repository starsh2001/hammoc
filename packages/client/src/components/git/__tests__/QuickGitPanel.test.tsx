/**
 * QuickGitPanel Component Tests (Content-only, post-refactor)
 * [Source: Story 16.4 - Task 4, Story 19.1 - Task 9.3]
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QuickGitPanel } from '../QuickGitPanel';
import type { GitStatusResponse, GitCommitInfo } from '@hammoc/shared';

// Mock useNavigate (QuickGitPanel navigates to a new session for AI split commit)
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// Mock formatRelativeTime
vi.mock('../../../utils/formatters', () => ({
  formatRelativeTime: (_date: string) => '1일 전',
}));

// Store mocks
const mockStageFiles = vi.fn().mockResolvedValue(true);
const mockCommit = vi.fn().mockResolvedValue(true);
const mockInitRepo = vi.fn().mockResolvedValue(undefined);
const mockFetchLog = vi.fn().mockResolvedValue(undefined);
const mockRefresh = vi.fn().mockResolvedValue(undefined);
const mockClearError = vi.fn();

const mockStatus: GitStatusResponse = {
  initialized: true,
  branch: 'main',
  ahead: 2,
  behind: 1,
  staged: [
    { path: 'src/index.ts', index: 'M', working_dir: ' ' },
  ],
  unstaged: [
    { path: 'src/utils.ts', index: ' ', working_dir: 'M' },
  ],
  untracked: ['src/temp.ts'],
};

const mockUninitializedStatus: GitStatusResponse = {
  initialized: false,
};

const mockCommits: GitCommitInfo[] = [
  { hash: 'abc1234567890', message: 'feat: add git tab', author: 'dev', date: '2026-02-25T10:00:00Z' },
  { hash: 'def4567890123', message: 'fix: resolve merge conflict', author: 'dev', date: '2026-02-24T15:30:00Z' },
  { hash: 'ghi7890123456', message: 'chore: update deps', author: 'dev', date: '2026-02-23T09:00:00Z' },
];

let storeState = {
  status: mockStatus as GitStatusResponse | null,
  commits: mockCommits as GitCommitInfo[],
  isLoading: false,
  error: null as string | null,
};

// Mock useGitStatus hook
vi.mock('../../../hooks/useGitStatus', () => ({
  useGitStatus: () => ({
    status: storeState.status,
    isLoading: storeState.isLoading,
    refresh: mockRefresh,
    changedFileCount:
      (storeState.status?.staged?.length ?? 0) +
      (storeState.status?.unstaged?.length ?? 0) +
      (storeState.status?.untracked?.length ?? 0),
  }),
}));

// Mock useGitStore
const mockGetState = vi.fn(() => ({ error: null }));

vi.mock('../../../stores/gitStore', () => ({
  useGitStore: Object.assign(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (selector: (state: any) => any) =>
      selector({
        ...storeState,
        stageFiles: mockStageFiles,
        commit: mockCommit,
        initRepo: mockInitRepo,
        fetchLog: mockFetchLog,
        clearError: mockClearError,
      }),
    { getState: () => mockGetState() },
  ),
}));

const defaultProps = {
  projectSlug: 'test-project',
};

function renderPanel(props = {}) {
  return render(<QuickGitPanel {...defaultProps} {...props} />);
}

describe('QuickGitPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeState = {
      status: mockStatus,
      commits: mockCommits,
      isLoading: false,
      error: null,
    };
    mockGetState.mockReturnValue({ error: null });
    mockStageFiles.mockResolvedValue(true);
    mockCommit.mockResolvedValue(true);
  });

  it('renders panel with status summary', () => {
    renderPanel();
    expect(screen.getByTestId('current-branch')).toHaveTextContent('main');
  });

  it('shows current branch name', () => {
    renderPanel();
    expect(screen.getByTestId('current-branch')).toHaveTextContent('main');
  });

  it('shows changed file count badge', () => {
    renderPanel();
    expect(screen.getByTestId('changed-file-badge')).toHaveTextContent('3 변경');
  });

  it('shows recent 3 commits', () => {
    renderPanel();
    expect(screen.getByText('abc1234')).toBeInTheDocument();
    expect(screen.getByText('def4567')).toBeInTheDocument();
    expect(screen.getByText('ghi7890')).toBeInTheDocument();
    expect(screen.getByText('feat: add git tab')).toBeInTheDocument();
  });

  it('shows commit message textarea and "Stage All & Commit" button', () => {
    renderPanel();
    expect(screen.getByTestId('commit-message-input')).toBeInTheDocument();
    expect(screen.getByTestId('stage-commit-button')).toBeInTheDocument();
    expect(screen.getByText('전체 스테이지 & 커밋')).toBeInTheDocument();
  });

  it('disables commit button when message is empty', () => {
    renderPanel();
    expect(screen.getByTestId('stage-commit-button')).toBeDisabled();
  });

  it('disables commit button when no changed files', () => {
    storeState.status = {
      initialized: true,
      branch: 'main',
      staged: [],
      unstaged: [],
      untracked: [],
    };
    renderPanel();
    const textarea = screen.getByTestId('commit-message-input');
    fireEvent.change(textarea, { target: { value: 'test commit' } });
    expect(screen.getByTestId('stage-commit-button')).toBeDisabled();
  });

  it('calls stageFiles then commit on button click', async () => {
    renderPanel();
    const textarea = screen.getByTestId('commit-message-input');
    fireEvent.change(textarea, { target: { value: 'test commit message' } });

    const button = screen.getByTestId('stage-commit-button');
    expect(button).not.toBeDisabled();
    fireEvent.click(button);

    await waitFor(() => {
      expect(mockStageFiles).toHaveBeenCalledWith('test-project', ['src/utils.ts', 'src/temp.ts']);
      expect(mockCommit).toHaveBeenCalledWith('test-project', 'test commit message');
    });
  });

  it('shows Git Init button when not initialized', () => {
    storeState.status = mockUninitializedStatus;
    renderPanel();
    expect(screen.getByText('Git 저장소가 초기화되지 않았습니다')).toBeInTheDocument();
    expect(screen.getByText('Git Init')).toBeInTheDocument();
  });

  it('shows error banner when error is set', () => {
    storeState.error = 'Git 작업 중 오류가 발생했습니다.';
    renderPanel();
    expect(screen.getByTestId('git-error-banner')).toHaveTextContent('Git 작업 중 오류가 발생했습니다.');
  });

  // RU-12.1.2 v2 verify4 #19
  it("#19 shows git's reason in the banner and can be dismissed", () => {
    Object.assign(storeState, { error: 'Git 작업이 실패했습니다.', errorDetails: 'Author identity unknown' });
    renderPanel();
    expect(screen.getByTestId('git-error-details')).toHaveTextContent('Author identity unknown');

    fireEvent.click(screen.getByRole('button', { name: /닫기|Close/ }));
    expect(mockClearError).toHaveBeenCalled();
  });

  it('clears commit message and shows success on successful commit', async () => {
    renderPanel();
    const textarea = screen.getByTestId('commit-message-input');
    fireEvent.change(textarea, { target: { value: 'my commit' } });
    fireEvent.click(screen.getByTestId('stage-commit-button'));

    await waitFor(() => {
      expect(mockCommit).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(screen.getByTestId('commit-success')).toHaveTextContent('커밋 완료');
    });
  });

  // RU-12.1.2 v2 #2: a failed stage must not go on to commit only what was already staged.
  it('does not commit when staging fails', async () => {
    mockStageFiles.mockResolvedValue(false);
    renderPanel();
    fireEvent.change(screen.getByTestId('commit-message-input'), { target: { value: 'msg' } });
    fireEvent.click(screen.getByTestId('stage-commit-button'));

    await waitFor(() => expect(mockStageFiles).toHaveBeenCalled());
    expect(mockCommit).not.toHaveBeenCalled();
    expect(screen.getByTestId('commit-message-input')).toHaveValue('msg');
  });

  // RU-12.1.2 v2 #15: an error left over from an earlier action says nothing about this commit.
  it('treats a successful commit as success even with a leftover error in the store', async () => {
    mockGetState.mockReturnValue({ error: 'earlier push failed' });
    renderPanel();
    fireEvent.change(screen.getByTestId('commit-message-input'), { target: { value: 'msg' } });
    fireEvent.click(screen.getByTestId('stage-commit-button'));

    await waitFor(() => expect(screen.getByTestId('commit-success')).toBeInTheDocument());
    expect(screen.getByTestId('commit-message-input')).toHaveValue('');
  });

  it('keeps the message and shows no success when the commit fails', async () => {
    mockCommit.mockResolvedValue(false);
    mockGetState.mockReturnValue({ error: null });
    renderPanel();
    fireEvent.change(screen.getByTestId('commit-message-input'), { target: { value: 'msg' } });
    fireEvent.click(screen.getByTestId('stage-commit-button'));

    await waitFor(() => expect(mockCommit).toHaveBeenCalled());
    expect(screen.queryByTestId('commit-success')).not.toBeInTheDocument();
    expect(screen.getByTestId('commit-message-input')).toHaveValue('msg');
  });

  it('fetches log with limit 3 on mount', () => {
    renderPanel();
    expect(mockFetchLog).toHaveBeenCalledWith('test-project', 3);
  });

  it('navigates to a new session with the %split-commit task on AI split commit click', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('quick-git-split-commit'));
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    const target = mockNavigate.mock.calls[0][0] as string;
    const url = new URL(target, 'http://localhost');
    expect(url.pathname).toMatch(/^\/project\/test-project\/session\/.+/);
    expect(url.searchParams.get('task')).toBe('%split-commit');
  });

  it('hides the AI split commit button when there are no changed files', () => {
    storeState.status = {
      initialized: true,
      branch: 'main',
      staged: [],
      unstaged: [],
      untracked: [],
    };
    renderPanel();
    expect(screen.queryByTestId('quick-git-split-commit')).toBeNull();
  });

  it('closes the panel before navigating when shown as an overlay', () => {
    const onClose = vi.fn();
    renderPanel({ isOverlay: true, onClose });
    fireEvent.click(screen.getByTestId('quick-git-split-commit'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });

  it('keeps the panel open (side-by-side) when not an overlay', () => {
    const onClose = vi.fn();
    renderPanel({ isOverlay: false, onClose });
    fireEvent.click(screen.getByTestId('quick-git-split-commit'));
    expect(onClose).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });
});
