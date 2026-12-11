/**
 * Git Service Tests
 * [Source: Story 16.1 - Task 7.1]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock simple-git
const mockCheckIsRepo = vi.fn();
const mockStatus = vi.fn();
const mockLog = vi.fn();
const mockBranchLocal = vi.fn();
const mockBranch = vi.fn();
const mockDiff = vi.fn();
const mockShow = vi.fn();
const mockCatFile = vi.fn();
const mockInit = vi.fn();
const mockAdd = vi.fn();
const mockReset = vi.fn();
const mockCommit = vi.fn();
const mockPush = vi.fn();
const mockPull = vi.fn();
const mockCheckout = vi.fn();
const mockRevparse = vi.fn();
const mockGetConfig = vi.fn();
const mockGetRemotes = vi.fn();
const mockEnv = vi.fn();

vi.mock('simple-git', () => ({
  simpleGit: vi.fn(() => {
    const git = {
    checkIsRepo: mockCheckIsRepo,
    status: mockStatus,
    log: mockLog,
    branchLocal: mockBranchLocal,
    branch: mockBranch,
    diff: mockDiff,
    show: mockShow,
    catFile: mockCatFile,
    init: mockInit,
    add: mockAdd,
    reset: mockReset,
    commit: mockCommit,
    push: mockPush,
    pull: mockPull,
    checkout: mockCheckout,
    revparse: mockRevparse,
    getConfig: mockGetConfig,
    getRemotes: mockGetRemotes,
    env: (...args: unknown[]) => {
      mockEnv(...args);
      return git;
    },
    };
    return git;
  }),
}));

// gitService.getDiff reads the working copy via fs.promises.readFile for the
// unstaged "after" side. Mock it so tests don't depend on a real filesystem.
const mockReadFile = vi.fn();
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: (...args: unknown[]) => mockReadFile(...args),
    },
  };
});

import { simpleGit } from 'simple-git';
import { gitService } from '../gitService.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockRevparse.mockImplementation(async (args: string[]) =>
    args.includes('--show-toplevel') ? '/fake/path\n' : 'main\n');
  mockStatus.mockResolvedValue({ files: [] });
  mockGetConfig.mockResolvedValue({ value: null });
  mockGetRemotes.mockResolvedValue([{ name: 'origin' }]);
  mockCommit.mockResolvedValue({ commit: 'abc1234' });
  mockPush.mockResolvedValue(undefined);
  mockPull.mockResolvedValue(undefined);
  mockCheckout.mockResolvedValue(undefined);
  mockInit.mockResolvedValue(undefined);
});

// Story 61.7: the judgment getStatus and the Git read MCP tools share.
describe('gitService.probeRepository', () => {
  it('answers a repository', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    await expect(gitService.probeRepository('/fake/path')).resolves.toEqual({ gitInstalled: true, initialized: true });
  });

  it('answers a folder that is not a repository', async () => {
    mockCheckIsRepo.mockResolvedValue(false);
    await expect(gitService.probeRepository('/fake/path')).resolves.toEqual({ gitInstalled: true, initialized: false });
  });

  it('answers Git not installed instead of throwing', async () => {
    mockCheckIsRepo.mockRejectedValue(new Error('spawn git ENOENT'));
    await expect(gitService.probeRepository('/fake/path')).resolves.toEqual({ gitInstalled: false, initialized: false });
  });

  it('throws other failures as a status failure', async () => {
    mockCheckIsRepo.mockRejectedValue(new Error('fatal: detected dubious ownership'));
    await expect(gitService.probeRepository('/fake/path')).rejects.toThrow('Git status failed: fatal: detected dubious ownership');
  });
});

describe('gitService.getStatus', () => {
  // TC-GIT-1: Non-git repo returns { initialized: false }
  it('returns { initialized: false } for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const result = await gitService.getStatus('/fake/path');

    // gitInstalled distinguishes "no repo here" from "git binary missing" for the client hint.
    expect(result).toEqual({ initialized: false, gitInstalled: true });
    expect(mockStatus).not.toHaveBeenCalled();
  });

  // TC-GIT-2: Returns branch, staged, unstaged, untracked files
  it('returns branch, staged, unstaged, untracked files for git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockStatus.mockResolvedValue({
      current: 'main',
      ahead: 0,
      behind: 0,
      staged: ['file1.ts'],
      modified: ['file2.ts'],
      deleted: [],
      not_added: ['file3.ts'],
      files: [
        { path: 'file1.ts', index: 'M', working_dir: ' ' },
        { path: 'file2.ts', index: ' ', working_dir: 'M' },
      ],
    });

    const result = await gitService.getStatus('/fake/path');

    expect(result.initialized).toBe(true);
    expect(result.branch).toBe('main');
    expect(result.staged).toEqual([{ path: 'file1.ts', index: 'M', working_dir: ' ' }]);
    expect(result.unstaged).toEqual([{ path: 'file2.ts', index: ' ', working_dir: 'M' }]);
    expect(result.untracked).toEqual(['file3.ts']);
  });

  // TC-GIT-3: Returns ahead/behind counts
  it('returns ahead/behind counts', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockStatus.mockResolvedValue({
      current: 'feature',
      ahead: 3,
      behind: 1,
      staged: [],
      modified: [],
      deleted: [],
      not_added: [],
      files: [],
    });

    const result = await gitService.getStatus('/fake/path');

    expect(result.ahead).toBe(3);
    expect(result.behind).toBe(1);
  });
});

describe('gitService.getLog', () => {
  // TC-GIT-4: Returns commit history with default limit 20
  it('returns commit history with default limit 20', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockLog.mockResolvedValue({
      all: [
        { hash: 'abc123', message: 'Initial commit', body: '', author_name: 'Dev', date: '2026-01-01T00:00:00Z' },
        { hash: 'def456', message: 'Second commit', body: 'Detailed body', author_name: 'Dev', date: '2026-01-02T00:00:00Z' },
      ],
    });

    const result = await gitService.getLog('/fake/path');

    expect(result.commits).toHaveLength(2);
    expect(result.commits[0]).toEqual({
      hash: 'abc123',
      message: 'Initial commit',
      author: 'Dev',
      date: '2026-01-01T00:00:00Z',
    });
    // message field is always used (body is not mapped)
    expect(result.commits[1].message).toBe('Second commit');
    expect(mockLog).toHaveBeenCalledWith({ maxCount: 20 });
  });

  // TC-GIT-5: Respects limit and offset parameters
  it('respects limit and offset parameters', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockLog.mockResolvedValue({ all: [] });

    await gitService.getLog('/fake/path', 10, 5);

    expect(mockLog).toHaveBeenCalledWith({ maxCount: 10, '--skip': 5 });
  });

  // TC-GIT-6: Non-git repo returns { commits: [] }
  it('returns { commits: [] } for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const result = await gitService.getLog('/fake/path');

    expect(result).toEqual({ commits: [] });
    expect(mockLog).not.toHaveBeenCalled();
  });
});

describe('gitService.getBranches', () => {
  // TC-GIT-7: Returns current, local, remote branches
  it('returns current, local, remote branches', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockBranchLocal.mockResolvedValue({
      current: 'main',
      all: ['main', 'feature/test'],
    });
    mockBranch.mockResolvedValue({
      all: ['origin/main', 'origin/feature/test'],
    });

    const result = await gitService.getBranches('/fake/path');

    expect(result.current).toBe('main');
    expect(result.local).toEqual(['main', 'feature/test']);
    expect(result.remote).toEqual(['origin/main', 'origin/feature/test']);
  });

  // TC-GIT-10b: Non-git repo returns empty result
  it('returns empty result for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const result = await gitService.getBranches('/fake/path');

    expect(result).toEqual({ current: '', local: [], remote: [] });
    expect(mockBranchLocal).not.toHaveBeenCalled();
    expect(mockBranch).not.toHaveBeenCalled();
  });
});

describe('gitService.getDiff', () => {
  // TC-GIT-8: Returns unstaged before/after by default (index blob vs working copy)
  it('returns unstaged before/after by default', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockDiff.mockResolvedValue('diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts');
    mockShow.mockResolvedValue('index-side content');
    mockReadFile.mockResolvedValue('working-copy content');

    const result = await gitService.getDiff('/fake/path', 'file.ts');

    expect(result.initialized).toBe(true);
    expect(result.before).toBe('index-side content');
    expect(result.after).toBe('working-copy content');
    expect(result.file).toBe('file.ts');
    expect(result.staged).toBe(false);
    expect(mockDiff).toHaveBeenCalledWith(['--', ':(literal)file.ts']);
    expect(mockShow).toHaveBeenCalledWith([':file.ts']);
    expect(result.isBinary).toBe(false);
  });

  // TC-GIT-9: Returns staged before/after (HEAD blob vs index blob)
  it('returns staged before/after when staged=true', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockDiff.mockResolvedValue('staged diff content');
    mockShow
      .mockResolvedValueOnce('head-blob content')
      .mockResolvedValueOnce('index-blob content');

    const result = await gitService.getDiff('/fake/path', 'file.ts', true);

    expect(result.staged).toBe(true);
    expect(result.before).toBe('head-blob content');
    expect(result.after).toBe('index-blob content');
    expect(mockDiff).toHaveBeenCalledWith(['--cached', '--', ':(literal)file.ts']);
    expect(mockShow).toHaveBeenNthCalledWith(1, ['HEAD:file.ts']);
    expect(mockShow).toHaveBeenNthCalledWith(2, [':file.ts']);
  });

  // Binary file detection via "Binary files … differ" marker — skips show/readFile.
  it('sets isBinary=true when git emits the binary marker and leaves before/after empty', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockDiff.mockResolvedValue('Binary files a/archive.zip and b/archive.zip differ');

    const result = await gitService.getDiff('/fake/path', 'archive.zip');

    expect(result.isBinary).toBe(true);
    expect(result.before).toBe('');
    expect(result.after).toBe('');
    expect(mockShow).not.toHaveBeenCalled();
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  // TC-GIT-10: Empty diff still resolves before/after from the filesystem so the
  // panel can render identical content (no change highlight) instead of blanks.
  it('returns empty before/after when the file is unchanged and matches on both sides', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockDiff.mockResolvedValue('');
    mockShow.mockResolvedValue('shared content');
    mockReadFile.mockResolvedValue('shared content');

    const result = await gitService.getDiff('/fake/path', 'unchanged.ts');

    expect(result.before).toBe('shared content');
    expect(result.after).toBe('shared content');
  });

  // RU-12.1.2 v2 #9: a side over the file viewer's 1MB limit is measured, never diffed or read.
  it('RU-12.1.2 v2 #9 — returns tooLarge without diffing or reading a side over the size limit', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCatFile.mockResolvedValue(`${1024 * 1024 + 1}\n`);

    const result = await gitService.getDiff('/fake/path', 'huge.log', true);

    expect(result).toMatchObject({ initialized: true, tooLarge: true, before: '', after: '' });
    expect(mockCatFile).toHaveBeenCalledWith(['-s', 'HEAD:huge.log']);
    expect(mockDiff).not.toHaveBeenCalled();
    expect(mockShow).not.toHaveBeenCalled();
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  // TC-GIT-10a: Non-git repo returns { initialized: false }
  it('returns { initialized: false } for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const result = await gitService.getDiff('/fake/path', 'file.ts');

    expect(result).toEqual({ initialized: false });
    expect(mockDiff).not.toHaveBeenCalled();
  });
});

// ── Write operation tests (Story 16.2) ──

describe('gitService.init', () => {
  // TC-GIT-W1: init calls git.init() successfully
  it('calls git.init() successfully', async () => {
    mockInit.mockResolvedValue(undefined);

    await gitService.init('/fake/path');

    expect(mockInit).toHaveBeenCalled();
  });

  // TC-GIT-W2: init does NOT call checkIsRepo()
  it('does not call checkIsRepo()', async () => {
    mockInit.mockResolvedValue(undefined);

    await gitService.init('/fake/path');

    expect(mockCheckIsRepo).not.toHaveBeenCalled();
  });
});

describe('gitService.stage', () => {
  // TC-GIT-W3: stage calls git.add with the files pinned as literal paths
  it('calls git.add(files) with file array', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockAdd.mockResolvedValue(undefined);

    await gitService.stage('/fake/path', ['file1.ts', 'file2.ts']);

    expect(mockAdd).toHaveBeenCalledWith(['--', ':(literal)file1.ts', ':(literal)file2.ts']);
  });

  // TC-GIT-W4: stage throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    await expect(gitService.stage('/fake/path', ['file.ts'])).rejects.toThrow('Project is not a Git repository');
    const error = await gitService.stage('/fake/path', ['file.ts']).catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });
});

describe('gitService.unstage', () => {
  // TC-GIT-W5: unstage calls git.reset(['--', ...files])
  it('calls git.reset with correct arguments', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockReset.mockResolvedValue(undefined);

    await gitService.unstage('/fake/path', ['file1.ts', 'file2.ts']);

    expect(mockReset).toHaveBeenCalledWith(['--', ':(literal)file1.ts', ':(literal)file2.ts']);
  });

  // TC-GIT-W6: unstage throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const error = await gitService.unstage('/fake/path', ['file.ts']).catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });
});

describe('gitService.commit', () => {
  // TC-GIT-W7: commit calls git.commit(message) successfully
  it('calls git.commit(message) successfully', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    await gitService.commit('/fake/path', 'test commit message');

    expect(mockCommit).toHaveBeenCalledWith('test commit message');
  });

  // TC-GIT-W8: commit throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const error = await gitService.commit('/fake/path', 'msg').catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });

  // TC-GIT-W20: commit wraps "nothing to commit" error appropriately
  it('wraps "nothing to commit" error with GIT_NOTHING_TO_COMMIT code', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCommit.mockRejectedValue(new Error('nothing to commit, working tree clean'));

    const error = await gitService.commit('/fake/path', 'msg').catch((e) => e);
    expect(error.code).toBe('GIT_NOTHING_TO_COMMIT');
  });
});

describe('gitService.push', () => {
  // TC-GIT-W9: a branch that tracks nothing yet is published to origin and tracked
  it('calls git.push([--set-upstream, origin, branch]) for a branch with no upstream', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockPush.mockResolvedValue(undefined);

    await gitService.push('/fake/path');

    expect(mockPush).toHaveBeenCalledWith(['--set-upstream', 'origin', 'main', '--progress']);
  });

  // TC-GIT-W10: push throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const error = await gitService.push('/fake/path').catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });

  // TC-GIT-W18: push wraps error with descriptive message on failure
  it('wraps error with descriptive message on failure', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockPush.mockRejectedValue(new Error('push rejected'));

    await expect(gitService.push('/fake/path')).rejects.toThrow('Git push failed');
  });
});

describe('gitService.pull', () => {
  // TC-GIT-W11: pull calls git.pull() successfully
  it('calls git.pull() successfully', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockPull.mockResolvedValue(undefined);

    await gitService.pull('/fake/path');

    expect(mockPull).toHaveBeenCalledWith(['--progress']);
  });

  // TC-GIT-W12: pull throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const error = await gitService.pull('/fake/path').catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });

  // TC-GIT-W19: pull wraps error with descriptive message on failure
  it('wraps error with descriptive message on failure', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockPull.mockRejectedValue(new Error('CONFLICT in file.ts'));

    await expect(gitService.pull('/fake/path')).rejects.toThrow('Git pull failed');
  });
});

describe('gitService.checkout', () => {
  // TC-GIT-W13: checkout calls git.checkout with the ref pinned by `--`
  it('calls git.checkout(branch) successfully', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCheckout.mockResolvedValue(undefined);

    await gitService.checkout('/fake/path', 'feature-branch');

    // The trailing `--` pins the argument as a REF: a branch name that is
    // also a directory ("docs") must error instead of degrading into a
    // working-tree file restore.
    expect(mockCheckout).toHaveBeenCalledWith(['feature-branch', '--']);
  });

  // RU-13 fix: flag-shaped names are rejected before git is invoked.
  it('rejects a flag-shaped branch name outright', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCheckout.mockResolvedValue(undefined);

    await expect(gitService.checkout('/fake/path', '-f')).rejects.toMatchObject({
      code: 'GIT_INVALID_BRANCH',
    });
    expect(mockCheckout).not.toHaveBeenCalled();
  });

  // TC-GIT-W14: checkout throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const error = await gitService.checkout('/fake/path', 'main').catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });
});

describe('gitService.createBranch', () => {
  // TC-GIT-W15: createBranch calls git.checkout(['-b', name]) for new branch
  it('calls git.checkout([\'-b\', name]) for new branch', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCheckout.mockResolvedValue(undefined);

    await gitService.createBranch('/fake/path', 'new-branch');

    expect(mockCheckout).toHaveBeenCalledWith(['-b', 'new-branch']);
  });

  // TC-GIT-W16: createBranch with startPoint calls git.checkout(['-b', name, startPoint])
  it('calls git.checkout([\'-b\', name, startPoint]) with startPoint', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCheckout.mockResolvedValue(undefined);

    await gitService.createBranch('/fake/path', 'new-branch', 'main');

    expect(mockCheckout).toHaveBeenCalledWith(['-b', 'new-branch', 'main']);
  });

  // TC-GIT-W17: createBranch throws GIT_NOT_INITIALIZED for non-git repo
  it('throws GIT_NOT_INITIALIZED for non-git repo', async () => {
    mockCheckIsRepo.mockResolvedValue(false);

    const error = await gitService.createBranch('/fake/path', 'new-branch').catch((e) => e);
    expect(error.code).toBe('GIT_NOT_INITIALIZED');
  });

  it('throws GIT_BRANCH_EXISTS when branch already exists', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCheckout.mockRejectedValue(new Error("fatal: a branch named 'main' already exists"));

    const error = await gitService.createBranch('/fake/path', 'main').catch((e) => e);
    expect(error.code).toBe('GIT_BRANCH_EXISTS');
  });
});

// ── RU-12.1.2 v2 verdict regressions (Story 65.4) ──

describe('RU-12.1.2 v2 #3 — git never waits on a prompt', () => {
  const lastOptions = () => vi.mocked(simpleGit).mock.calls.at(-1)?.[0] as Record<string, unknown>;
  const lastEnv = () => mockEnv.mock.calls.at(-1)?.[0] as Record<string, string>;

  it('runs every command with prompts and optional locks switched off', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    await gitService.getStatus('/fake/path');

    expect(lastEnv()).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_OPTIONAL_LOCKS: '0',
    });
  });

  it('drops inherited prompt programs but keeps the operator SSH setup', async () => {
    const saved = { ...process.env };
    process.env.GIT_ASKPASS = '/usr/bin/askpass-gui';
    process.env.EDITOR = 'vim';
    process.env.GIT_SSH_COMMAND = 'ssh -i key';
    try {
      mockCheckIsRepo.mockResolvedValue(true);
      await gitService.getStatus('/fake/path');
    } finally {
      process.env = saved;
    }

    expect(lastEnv().GIT_ASKPASS).toBeUndefined();
    expect(lastEnv().EDITOR).toBeUndefined();
    expect(lastEnv().GIT_SSH_COMMAND).toBe('ssh -i key');
    expect(lastOptions().unsafe).toMatchObject({ allowUnsafeSshCommand: true });
  });

  it('allows config keys the operator injects through GIT_CONFIG_KEY_<n> (verify v2 new-B)', async () => {
    const saved = { ...process.env };
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_0 = 'credential.helper';
    process.env.GIT_CONFIG_VALUE_0 = 'store';
    process.env.GIT_CONFIG_KEY_1 = 'core.sshCommand';
    process.env.GIT_CONFIG_VALUE_1 = 'ssh -i key';
    try {
      mockCheckIsRepo.mockResolvedValue(true);
      await gitService.getStatus('/fake/path');
    } finally {
      process.env = saved;
    }

    expect(lastOptions().unsafe).toMatchObject({
      allowUnsafeConfigEnvCount: true,
      allowUnsafeCredentialHelper: true,
      allowUnsafeSshCommand: true,
    });
  });

  it('treats VISUAL like EDITOR: dropped, and never switches the editor guard off (RU-16 verify6 new-B)', async () => {
    const saved = { ...process.env };
    process.env.VISUAL = 'vim';
    try {
      mockCheckIsRepo.mockResolvedValue(true);
      await gitService.getStatus('/fake/path');
    } finally {
      process.env = saved;
    }

    expect(lastEnv().VISUAL).toBeUndefined();
    expect(lastOptions().unsafe).not.toHaveProperty('allowUnsafeEditor');
  });

  it('lists every variable it passes in allowEnvironment, so simple-git 4 refuses none (RU-16 verify6 new-B)', async () => {
    const saved = { ...process.env };
    process.env.GIT_SSH_COMMAND = 'ssh -i key';
    process.env.GIT_CONFIG_GLOBAL = '/home/op/.gitconfig';
    try {
      mockCheckIsRepo.mockResolvedValue(true);
      await gitService.getStatus('/fake/path');
    } finally {
      process.env = saved;
    }

    const allowed = lastOptions().allowEnvironment as string[];
    expect(allowed).toEqual(expect.arrayContaining(Object.keys(lastEnv())));
    expect(allowed).toEqual(expect.arrayContaining([
      'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL',
    ]));
  });

  it('gives push and pull a stall timeout', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    await gitService.push('/fake/path');
    expect(lastOptions().timeout).toEqual({ block: expect.any(Number) });

    await gitService.pull('/fake/path');
    expect(lastOptions().timeout).toEqual({ block: expect.any(Number) });
  });
});

describe('RU-12.1.2 v2 #5 — push target', () => {
  it('leaves the destination of a tracking branch to git push settings, without --set-upstream', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockGetConfig.mockImplementation(async (key: string) => ({
      value: key === 'branch.main.remote' ? 'work' : key === 'branch.main.merge' ? 'refs/heads/trunk' : null,
    }));

    await gitService.push('/fake/path');

    expect(mockPush).toHaveBeenCalledWith(['--progress']);
  });

  it('refuses a detached HEAD instead of pushing a non-branch', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockRevparse.mockResolvedValue('HEAD\n');

    await expect(gitService.push('/fake/path')).rejects.toThrow('detached HEAD');
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('refuses to guess among several remotes when none is origin', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockGetRemotes.mockResolvedValue([{ name: 'a' }, { name: 'b' }]);

    await expect(gitService.push('/fake/path')).rejects.toThrow('Git push failed');
    expect(mockPush).not.toHaveBeenCalled();
  });
});

describe('RU-12.1.2 v2 #14 — error classification', () => {
  it('reads a remote "Repository not found" as a plain push failure, not Git missing', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockPush.mockRejectedValue(new Error("remote: Repository not found.\nfatal: repository 'https://x/y.git/' not found"));

    const error = await gitService.push('/fake/path').catch((e) => e);
    expect(error.code).toBeUndefined();
    expect(error.message).toContain('Git push failed');
  });

  it('reads a hook "command not found" as a commit failure, not Git missing', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCommit.mockRejectedValue(new Error('.husky/pre-commit: line 4: eslint: command not found'));

    const error = await gitService.commit('/fake/path', 'msg').catch((e) => e);
    expect(error.code).toBeUndefined();
    expect(error.message).toContain('Git commit failed');
  });

  it('reads a local file "Permission denied" as a checkout failure, not an auth failure', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockCheckout.mockRejectedValue(new Error("error: unable to unlink old 'a.dll': Permission denied"));

    const error = await gitService.checkout('/fake/path', 'other').catch((e) => e);
    expect(error.code).toBeUndefined();
  });

  it('still reads SSH and forge refusals as auth failures', async () => {
    mockCheckIsRepo.mockResolvedValue(true);
    mockPush.mockRejectedValueOnce(new Error('git@github.com: Permission denied (publickey).'));
    expect((await gitService.push('/fake/path').catch((e) => e)).code).toBe('GIT_AUTH_FAILED');

    mockPush.mockRejectedValueOnce(new Error('remote: Permission to me/repo.git denied to other.'));
    expect((await gitService.push('/fake/path').catch((e) => e)).code).toBe('GIT_AUTH_FAILED');
  });

  it('still reads a missing git binary as not installed', async () => {
    mockInit.mockRejectedValue(new Error('spawn git ENOENT'));
    expect((await gitService.init('/fake/path').catch((e) => e)).code).toBe('GIT_NOT_INSTALLED');
  });
});

describe('RU-12.1.2 v2 #18 — Git missing on log, branches and diff', () => {
  it.each([
    ['getLog', () => gitService.getLog('/fake/path')],
    ['getBranches', () => gitService.getBranches('/fake/path')],
    ['getDiff', () => gitService.getDiff('/fake/path', 'a.ts')],
  ])('%s reports GIT_NOT_INSTALLED', async (_name, call) => {
    mockCheckIsRepo.mockRejectedValue(new Error('spawn git ENOENT'));

    await expect(call()).rejects.toMatchObject({ code: 'GIT_NOT_INSTALLED' });
  });
});
