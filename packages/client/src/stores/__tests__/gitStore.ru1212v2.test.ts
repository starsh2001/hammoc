/**
 * RU-12.1.2 v2 verdict regressions for the shared Git store (Story 65.4).
 * Real store and hook; only the HTTP layer is mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { GitStatusResponse } from '@hammoc/shared';
import { useGitStore } from '../gitStore';
import { useGitStatus } from '../../hooks/useGitStatus';
import { ApiError } from '../../services/api/client';

vi.mock('../../services/api/git', () => ({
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

import { gitApi } from '../../services/api/git';

const api = vi.mocked(gitApi);

function status(branch: string): GitStatusResponse {
  return { initialized: true, branch, staged: [], unstaged: [], untracked: [] };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  useGitStore.getState().resetData();
  api.getStatus.mockResolvedValue(status('main'));
  api.getLog.mockResolvedValue({ commits: [] });
  api.getBranches.mockResolvedValue({ current: 'main', local: ['main'], remote: [] });
});

describe('#10 project switch', () => {
  it('drops a late status response from the project it left', async () => {
    const store = useGitStore.getState();
    store.setProject('project-a');
    const late = deferred<GitStatusResponse>();
    api.getStatus.mockReturnValueOnce(late.promise);
    const pendingA = store.fetchStatus('project-a');

    store.setProject('project-b');
    api.getStatus.mockResolvedValueOnce(status('b-branch'));
    await store.fetchStatus('project-b');
    late.resolve(status('a-branch'));
    await pendingA;

    expect(useGitStore.getState().status?.branch).toBe('b-branch');
  });

  it('drops a late error from the project it left', async () => {
    const store = useGitStore.getState();
    store.setProject('project-a');
    const late = deferred<GitStatusResponse>();
    api.getStatus.mockReturnValueOnce(late.promise);
    const pendingA = store.fetchStatus('project-a');

    store.setProject('project-b');
    late.reject(new ApiError(500, 'GIT_ERROR', 'a failed'));
    await pendingA;

    expect(useGitStore.getState().error).toBeNull();
  });
});

describe('#16 a second consumer mounting', () => {
  it('keeps the shared state and a running write intact', async () => {
    const write = deferred<{ success: boolean; message: string }>();
    api.commit.mockReturnValueOnce(write.promise);

    const first = renderHook(() => useGitStatus('project-a'));
    await act(async () => {});
    expect(useGitStore.getState().status?.branch).toBe('main');

    let committing!: Promise<boolean>;
    act(() => { committing = useGitStore.getState().commit('project-a', 'msg'); });
    expect(useGitStore.getState().isLoading).toBe(true);

    // The quick Git panel opens while the commit is still running.
    renderHook(() => useGitStatus('project-a'));
    expect(useGitStore.getState().isLoading).toBe(true);
    expect(useGitStore.getState().status?.branch).toBe('main');

    await act(async () => { write.resolve({ success: true, message: 'ok' }); await committing; });
    expect(useGitStore.getState().isLoading).toBe(false);
    first.unmount();
  });

  it('still clears the data when the project really changes', async () => {
    const hook = renderHook(({ slug }) => useGitStatus(slug), { initialProps: { slug: 'project-a' } });
    await act(async () => {});
    useGitStore.setState({ error: 'from a' });

    api.getStatus.mockReturnValue(new Promise(() => {}));
    hook.rerender({ slug: 'project-b' });

    expect(useGitStore.getState().status).toBeNull();
    expect(useGitStore.getState().error).toBeNull();
    hook.unmount();
  });
});

describe('#2 #11 #15 write actions report their own outcome', () => {
  it('resolves false when the operation fails and true when it succeeds', async () => {
    const store = useGitStore.getState();
    store.setProject('p');

    api.stage.mockRejectedValueOnce(new ApiError(500, 'GIT_ERROR', 'index.lock'));
    await expect(store.stageFiles('p', ['a'])).resolves.toBe(false);

    api.commit.mockResolvedValueOnce({ success: true, message: 'ok' });
    // A leftover error from the failed stage must not turn this success into a failure.
    expect(useGitStore.getState().error).toBe('index.lock');
    await expect(store.commit('p', 'msg')).resolves.toBe(true);

    api.createBranch.mockRejectedValueOnce(new ApiError(409, 'GIT_BRANCH_EXISTS', 'exists'));
    await expect(store.createBranch('p', 'x')).resolves.toBe(false);
  });
});

describe('#9 diff over the size limit', () => {
  it('passes the too-large flag on to the diff panel', async () => {
    api.getDiff.mockResolvedValueOnce({ initialized: true, before: '', after: '', file: 'big.log', staged: false, isBinary: false, tooLarge: true });

    await expect(useGitStore.getState().fetchDiff('p', 'big.log')).resolves.toEqual({
      before: '', after: '', isBinary: false, tooLarge: true,
    });
  });
});

describe("verify4 #19 git's reason on the error", () => {
  it('keeps an error that carries git output until dismissed, with the output alongside', async () => {
    vi.useFakeTimers();
    try {
      const store = useGitStore.getState();
      api.commit.mockRejectedValueOnce(
        new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.', 'eslint: src/x.ts:3 no-unused-vars'),
      );

      await expect(store.commit('p', 'msg')).resolves.toBe(false);
      expect(useGitStore.getState()).toMatchObject({
        error: 'Git 작업이 실패했습니다.',
        errorDetails: 'eslint: src/x.ts:3 no-unused-vars',
      });

      vi.advanceTimersByTime(10_000);
      expect(useGitStore.getState().errorDetails).toBe('eslint: src/x.ts:3 no-unused-vars');

      useGitStore.getState().clearError();
      expect(useGitStore.getState()).toMatchObject({ error: null, errorDetails: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('still clears a plain error after 5 seconds', async () => {
    vi.useFakeTimers();
    try {
      api.push.mockRejectedValueOnce(new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.'));

      await useGitStore.getState().push('p');
      expect(useGitStore.getState()).toMatchObject({ error: 'Git 작업이 실패했습니다.', errorDetails: null });

      vi.advanceTimersByTime(5_000);
      expect(useGitStore.getState().error).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('verify5 new-D a failure banner does not outlive the failure', () => {
  const hookFailure = () =>
    new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.', 'eslint: src/x.ts:3 no-unused-vars');

  it('clears the reasoned error when the next write succeeds', async () => {
    const store = useGitStore.getState();
    api.commit.mockRejectedValueOnce(hookFailure());
    await store.commit('p', 'msg');
    expect(useGitStore.getState().errorDetails).toBe('eslint: src/x.ts:3 no-unused-vars');

    api.commit.mockResolvedValueOnce({ success: true, message: 'ok' });
    await expect(store.commit('p', 'msg')).resolves.toBe(true);
    expect(useGitStore.getState()).toMatchObject({ error: null, errorCode: null, errorDetails: null });
  });

  it('clears a rejected push once pull and push succeed', async () => {
    const store = useGitStore.getState();
    api.push.mockRejectedValueOnce(
      new ApiError(409, 'GIT_CONFLICT', 'Git 충돌이 감지되었습니다.', '! [rejected] main -> main (fetch first)'),
    );
    await store.push('p');
    expect(useGitStore.getState().errorCode).toBe('GIT_CONFLICT');

    api.pull.mockResolvedValueOnce({ success: true, message: 'ok' });
    api.push.mockResolvedValueOnce({ success: true, message: 'ok' });
    await store.pull('p');
    await store.push('p');
    expect(useGitStore.getState()).toMatchObject({ error: null, errorCode: null, errorDetails: null });
  });

  it('replaces the error with the new one when the next write fails too', async () => {
    const store = useGitStore.getState();
    api.commit.mockRejectedValueOnce(hookFailure());
    await store.commit('p', 'msg');

    api.push.mockRejectedValueOnce(new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.', 'remote: Permission denied'));
    await expect(store.push('p')).resolves.toBe(false);
    expect(useGitStore.getState().errorDetails).toBe('remote: Permission denied');
  });

  it('keeps a write failure while only reads succeed (status polling)', async () => {
    const store = useGitStore.getState();
    api.commit.mockRejectedValueOnce(hookFailure());
    await store.commit('p', 'msg');

    await store.fetchStatus('p');
    await store.fetchLog('p');
    expect(useGitStore.getState().errorDetails).toBe('eslint: src/x.ts:3 no-unused-vars');
  });

  it('clears a read failure when the same read succeeds next time', async () => {
    const store = useGitStore.getState();
    api.getStatus.mockRejectedValueOnce(
      new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.', "fatal: Unable to read current working directory"),
    );
    await store.fetchStatus('p');
    expect(useGitStore.getState().errorDetails).toBe('fatal: Unable to read current working directory');

    await store.fetchLog('p');
    expect(useGitStore.getState().errorDetails).toBe('fatal: Unable to read current working directory');

    await store.fetchStatus('p');
    expect(useGitStore.getState()).toMatchObject({ error: null, errorDetails: null });
  });

  it('keeps the auth guide while no write is attempted, and drops it when the retry succeeds', async () => {
    const store = useGitStore.getState();
    api.push.mockRejectedValueOnce(new ApiError(403, 'GIT_AUTH_FAILED', '인증 실패'));
    await store.push('p');
    await store.fetchStatus('p');
    expect(useGitStore.getState().errorCode).toBe('GIT_AUTH_FAILED');

    api.push.mockResolvedValueOnce({ success: true, message: 'ok' });
    await store.push('p');
    expect(useGitStore.getState().errorCode).toBeNull();
  });
});

describe('verify10 new-A a failed write still refreshes the repository state', () => {
  const conflicted: GitStatusResponse = {
    initialized: true,
    branch: 'main',
    staged: [],
    unstaged: [{ path: 'README.md', index: 'U', working_dir: 'U' }],
    untracked: [],
  };
  const conflictError = () =>
    new ApiError(409, 'GIT_CONFLICT', 'Git 충돌이 감지되었습니다.', 'CONFLICT (content): Merge conflict in README.md');

  it('shows the conflicted files right after a pull stopped by a conflict, keeping the banner', async () => {
    const store = useGitStore.getState();
    store.setProject('p');
    await store.fetchStatus('p');
    api.getStatus.mockClear();

    api.pull.mockImplementationOnce(async () => {
      api.getStatus.mockResolvedValue(conflicted);
      throw conflictError();
    });
    await expect(store.pull('p')).resolves.toBe(false);

    expect(api.getStatus).toHaveBeenCalledTimes(1);
    expect(api.getBranches).toHaveBeenCalled();
    expect(api.getLog).toHaveBeenCalled();
    expect(useGitStore.getState()).toMatchObject({
      status: conflicted,
      error: 'Git 충돌이 감지되었습니다.',
      errorCode: 'GIT_CONFLICT',
      errorDetails: 'CONFLICT (content): Merge conflict in README.md',
      isLoading: false,
    });
  });

  it("keeps the hook's output when a read fails during the refresh after a refused commit", async () => {
    const store = useGitStore.getState();
    store.setProject('p');
    api.commit.mockRejectedValueOnce(
      new ApiError(500, 'GIT_ERROR', 'Git 작업이 실패했습니다.', 'prettier rewrote README.md'),
    );
    api.getStatus.mockRejectedValueOnce(new ApiError(500, 'GIT_ERROR', 'status failed', 'fatal: index.lock'));

    await expect(store.commit('p', 'msg')).resolves.toBe(false);
    expect(useGitStore.getState()).toMatchObject({
      error: 'Git 작업이 실패했습니다.',
      errorDetails: 'prettier rewrote README.md',
    });
  });

  it('holds the lock until the refresh after a failed write ends', async () => {
    const store = useGitStore.getState();
    store.setProject('p');
    const refresh = deferred<GitStatusResponse>();
    api.getStatus.mockReturnValueOnce(refresh.promise);
    api.pull.mockRejectedValueOnce(conflictError());

    const pulling = store.pull('p');
    await vi.waitFor(() => expect(api.getStatus).toHaveBeenCalled());
    expect(useGitStore.getState()).toMatchObject({ isLoading: true, errorCode: 'GIT_CONFLICT' });

    refresh.resolve(conflicted);
    await expect(pulling).resolves.toBe(false);
    expect(useGitStore.getState().isLoading).toBe(false);
  });

  it('drops the refresh response when the project changes before it arrives', async () => {
    const store = useGitStore.getState();
    store.setProject('project-a');
    const late = deferred<GitStatusResponse>();
    api.getStatus.mockReturnValueOnce(late.promise);
    api.pull.mockRejectedValueOnce(conflictError());

    const pulling = store.pull('project-a');
    await vi.waitFor(() => expect(api.getStatus).toHaveBeenCalled());
    store.setProject('project-b');
    late.resolve(conflicted);

    await expect(pulling).resolves.toBe(false);
    expect(useGitStore.getState()).toMatchObject({ status: null, error: null, isLoading: false });
  });
});
