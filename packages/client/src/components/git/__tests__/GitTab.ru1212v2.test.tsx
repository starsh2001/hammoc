/**
 * RU-12.1.2 v2 regressions for the Git tab driven by the real Git store (Story 65.6).
 * Only the HTTP layer and the diff viewer are mocked.
 */

import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { GitStatusResponse } from '@hammoc/shared';
import { GitTab } from '../GitTab';
import { useGitStore } from '../../../stores/gitStore';
import { ApiError } from '../../../services/api/client';

vi.mock('../../LazyDiffViewer', () => ({
  LazyDiffViewer: () => <div data-testid="diff-viewer" />,
}));

vi.mock('../../../services/api/git', () => ({
  gitApi: {
    getStatus: vi.fn(),
    getLog: vi.fn(),
    getBranches: vi.fn(),
    getDiff: vi.fn(),
    init: vi.fn(),
    stage: vi.fn(),
    unstage: vi.fn(),
    commit: vi.fn(),
    push: vi.fn(),
    pull: vi.fn(),
    checkout: vi.fn(),
    createBranch: vi.fn(),
  },
}));

import { gitApi } from '../../../services/api/git';

const api = vi.mocked(gitApi);

const status: GitStatusResponse = {
  initialized: true,
  branch: 'main',
  staged: [{ path: 'src/x.ts', index: 'M', working_dir: ' ' }],
  unstaged: [],
  untracked: [],
};

function renderGitTab() {
  return render(
    <MemoryRouter initialEntries={['/project/test-project/git']}>
      <Routes>
        <Route path="/project/:projectSlug/git" element={<GitTab />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useGitStore.getState().resetData();
  api.getStatus.mockResolvedValue(status);
  api.getLog.mockResolvedValue({ commits: [] });
  api.getBranches.mockResolvedValue({ current: 'main', local: ['main'], remote: [] });
});

describe('GitTab — RU-12.1.2 v2 verify5', () => {
  it('new-D removes the failure banner once the retried commit succeeds', async () => {
    api.commit.mockRejectedValueOnce(
      new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.', 'eslint: src/x.ts:3 no-unused-vars'),
    );
    renderGitTab();

    const textarea = await screen.findByPlaceholderText('커밋 메시지를 입력하세요...');
    fireEvent.change(textarea, { target: { value: 'fix lint' } });
    fireEvent.click(screen.getByRole('button', { name: '커밋' }));
    expect(await screen.findByTestId('git-error-details')).toHaveTextContent('eslint: src/x.ts:3 no-unused-vars');

    // The user fixes the lint and commits again; this time it goes through.
    api.commit.mockResolvedValueOnce({ success: true, message: 'ok' });
    fireEvent.click(screen.getByRole('button', { name: '커밋' }));

    await waitFor(() => expect(api.commit).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Git 작업이 실패했습니다.')).toBeNull());
    expect(screen.queryByTestId('git-error-details')).toBeNull();
  });
});

describe('GitTab — RU-12.1.2 v2 verify7', () => {
  it('#20 the diff panel close button is named and closes the panel', async () => {
    api.getDiff.mockResolvedValue({ before: 'b', after: 'a', isBinary: false });
    renderGitTab();

    fireEvent.click(await screen.findByText('src/x.ts'));
    await screen.findByTestId('diff-viewer');

    fireEvent.click(screen.getByRole('button', { name: 'Diff 뷰어 닫기' }));
    await waitFor(() => expect(screen.queryByTestId('diff-viewer')).toBeNull());
  });

  it('new-A the auth guide banner close button is named and dismisses the banner', async () => {
    api.push.mockRejectedValueOnce(new ApiError(403, 'GIT_AUTH_FAILED', 'Git 인증에 실패했습니다.'));
    renderGitTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Push' }));
    const title = await screen.findByText('Git 인증 실패');
    const banner = title.closest('div')!.parentElement!;

    fireEvent.click(within(banner).getByRole('button', { name: '닫기' }));
    await waitFor(() => expect(screen.queryByText('Git 인증 실패')).toBeNull());
  });
});

describe('GitTab — RU-12.1.2 v2 verify10', () => {
  it('new-A lists the conflicted file right after a pull stopped by a conflict, without waiting for polling', async () => {
    api.getStatus.mockResolvedValue({ initialized: true, branch: 'main', staged: [], unstaged: [], untracked: [] });
    api.pull.mockImplementationOnce(async () => {
      api.getStatus.mockResolvedValue({
        initialized: true,
        branch: 'main',
        staged: [],
        unstaged: [{ path: 'README.md', index: 'U', working_dir: 'U' }],
        untracked: [],
      });
      throw new ApiError(409, 'GIT_CONFLICT', 'Git 충돌이 감지되었습니다.', 'CONFLICT (content): Merge conflict in README.md');
    });
    renderGitTab();

    await waitFor(() => expect(api.getStatus).toHaveBeenCalled());
    expect(screen.queryByText('README.md')).toBeNull();

    fireEvent.click(screen.getByTitle('Pull'));
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(screen.getByTestId('git-error-details')).toHaveTextContent('Merge conflict in README.md');
  });
});

describe('GitTab — RU-12.1.2 v2 verify12', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('new-A shows why the first status read failed instead of loading forever, and recovers on the next poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.getStatus.mockRejectedValue(new ApiError(404, 'DIRECTORY_NOT_FOUND', '디렉토리를 찾을 수 없습니다.'));
    renderGitTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('디렉토리를 찾을 수 없습니다.');
    expect(screen.queryByText('로딩 중...')).toBeNull();

    // The error banner's notice clears itself after 5 seconds; the failure stays on screen.
    await act(async () => {
      vi.advanceTimersByTime(6_000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('디렉토리를 찾을 수 없습니다.');

    // The folder is back (the relocation finished cleaning up): the next poll shows the tab.
    api.getStatus.mockResolvedValue(status);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(await screen.findByText('src/x.ts')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
