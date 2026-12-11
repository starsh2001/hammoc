/**
 * Git Controller Tests
 * [Source: Story 16.1 - Task 7.2]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import { GIT_ERRORS, FILE_SYSTEM_ERRORS } from '@hammoc/shared';

// Mock services
const mockResolveOriginalPath = vi.fn();
const mockGetStatus = vi.fn();
const mockGetLog = vi.fn();
const mockGetBranches = vi.fn();
const mockGetDiff = vi.fn();
const mockInit = vi.fn();
const mockStage = vi.fn();
const mockUnstage = vi.fn();
const mockCommit = vi.fn();
const mockPush = vi.fn();
const mockPull = vi.fn();
const mockCheckout = vi.fn();
const mockCreateBranch = vi.fn();

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveOriginalPath: (...args: unknown[]) => mockResolveOriginalPath(...args),
  },
}));

vi.mock('../../services/gitService.js', () => ({
  gitService: {
    getStatus: (...args: unknown[]) => mockGetStatus(...args),
    getLog: (...args: unknown[]) => mockGetLog(...args),
    getBranches: (...args: unknown[]) => mockGetBranches(...args),
    getDiff: (...args: unknown[]) => mockGetDiff(...args),
    init: (...args: unknown[]) => mockInit(...args),
    stage: (...args: unknown[]) => mockStage(...args),
    unstage: (...args: unknown[]) => mockUnstage(...args),
    commit: (...args: unknown[]) => mockCommit(...args),
    push: (...args: unknown[]) => mockPush(...args),
    pull: (...args: unknown[]) => mockPull(...args),
    checkout: (...args: unknown[]) => mockCheckout(...args),
    createBranch: (...args: unknown[]) => mockCreateBranch(...args),
  },
}));

const { mockLogWarn } = vi.hoisted(() => ({ mockLogWarn: vi.fn() }));

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: mockLogWarn, info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

vi.mock('../../middleware/pathGuard.js', () => ({
  validateProjectPath: vi.fn((projectRoot: string, requestedPath: string) => {
    if (requestedPath.includes('..')) {
      const err = new Error('Invalid path: path traversal detected');
      (err as NodeJS.ErrnoException).code = 'PATH_TRAVERSAL';
      throw err;
    }
    return `${projectRoot}/${requestedPath}`;
  }),
}));

import { gitController } from '../gitController.js';

function createMockReq(
  params: Record<string, string> = {},
  query: Record<string, string> = {},
  body: Record<string, unknown> = {},
): Request {
  return { params, query, body, t: (key: string) => key, language: 'en' } as unknown as Request;
}

function createMockRes(): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveOriginalPath.mockResolvedValue('/projects/test');
});

describe('gitController.getStatus', () => {
  // TC-GIT-11: GET /git/status returns 200 with git status
  it('returns 200 with git status', async () => {
    const statusResult = {
      initialized: true,
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
    };
    mockGetStatus.mockResolvedValue(statusResult);

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.getStatus(req, res);

    expect(res.json).toHaveBeenCalledWith(statusResult);
    expect(mockResolveOriginalPath).toHaveBeenCalledWith('test-project');
  });

  // TC-GIT-12: Returns 200 with { initialized: false } for non-git repo
  it('returns 200 with { initialized: false } for non-git repo', async () => {
    mockGetStatus.mockResolvedValue({ initialized: false });

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.getStatus(req, res);

    expect(res.json).toHaveBeenCalledWith({ initialized: false });
  });

  // TC-GIT-13: Returns 404 for unknown project
  it('returns 404 for unknown project', async () => {
    const err = new Error('Project not found');
    (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
    mockResolveOriginalPath.mockRejectedValue(err);

    const req = createMockReq({ projectSlug: 'unknown' });
    const res = createMockRes();

    await gitController.getStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'PROJECT_NOT_FOUND', message: 'project.error.notFound' },
    });
  });

  // TC-GIT-20: Returns 400 when projectSlug missing (defensive guard — Express route
  // pattern /:projectSlug would not match without it, but controller validates anyway)
  it('returns 400 when projectSlug missing (defensive guard)', async () => {
    const req = createMockReq({});
    const res = createMockRes();

    await gitController.getStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.slugRequired' },
    });
  });
});

describe('gitController.getLog', () => {
  // TC-GIT-14: Returns 200 with commits
  it('returns 200 with commits', async () => {
    const logResult = {
      commits: [
        { hash: 'abc123', message: 'test', author: 'Dev', date: '2026-01-01T00:00:00Z' },
      ],
    };
    mockGetLog.mockResolvedValue(logResult);

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.getLog(req, res);

    expect(res.json).toHaveBeenCalledWith(logResult);
    expect(mockGetLog).toHaveBeenCalledWith('/projects/test', 20, 0);
  });

  // TC-GIT-15: Parses limit and offset query params
  it('parses limit and offset query params', async () => {
    mockGetLog.mockResolvedValue({ commits: [] });

    const req = createMockReq({ projectSlug: 'test-project' }, { limit: '10', offset: '5' });
    const res = createMockRes();

    await gitController.getLog(req, res);

    expect(mockGetLog).toHaveBeenCalledWith('/projects/test', 10, 5);
  });
});

describe('gitController.getBranches', () => {
  // TC-GIT-16: Returns 200 with branches
  it('returns 200 with branches', async () => {
    const branchesResult = {
      current: 'main',
      local: ['main', 'feature'],
      remote: ['origin/main'],
    };
    mockGetBranches.mockResolvedValue(branchesResult);

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.getBranches(req, res);

    expect(res.json).toHaveBeenCalledWith(branchesResult);
  });
});

describe('gitController.getDiff', () => {
  // TC-GIT-17: Returns 200 with diff content (before/after blobs)
  it('returns 200 with diff content', async () => {
    const diffResult = {
      initialized: true,
      before: 'before content',
      after: 'after content',
      file: 'src/index.ts',
      staged: false,
      isBinary: false,
    };
    mockGetDiff.mockResolvedValue(diffResult);

    const req = createMockReq({ projectSlug: 'test-project' }, { file: 'src/index.ts' });
    const res = createMockRes();

    await gitController.getDiff(req, res);

    expect(res.json).toHaveBeenCalledWith(diffResult);
    expect(mockGetDiff).toHaveBeenCalledWith('/projects/test', 'src/index.ts', false);
  });

  // TC-GIT-18: Returns 400 when file param missing
  it('returns 400 when file param missing', async () => {
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.getDiff(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.fileRequired' },
    });
  });

  // TC-GIT-19: Returns 403 for path traversal attempt
  it('returns 403 for path traversal attempt', async () => {
    const req = createMockReq(
      { projectSlug: 'test-project' },
      { file: '../../etc/passwd' }
    );
    const res = createMockRes();

    await gitController.getDiff(req, res);

    expect(res.status).toHaveBeenCalledWith(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.code, message: 'fs.error.pathTraversal' },
    });
  });

  // TC-GIT-20a: Returns 200 with { initialized: false } for non-git repo
  it('returns 200 with { initialized: false } for non-git repo', async () => {
    mockGetDiff.mockResolvedValue({ initialized: false });

    const req = createMockReq({ projectSlug: 'test-project' }, { file: 'src/index.ts' });
    const res = createMockRes();

    await gitController.getDiff(req, res);

    expect(res.json).toHaveBeenCalledWith({ initialized: false });
  });

  // TC-GIT-21: Returns 500 with GIT_ERROR on unexpected exception
  it('returns 500 with GIT_ERROR on unexpected exception', async () => {
    mockGetDiff.mockRejectedValue(new Error('Unexpected git failure'));

    const req = createMockReq({ projectSlug: 'test-project' }, { file: 'src/index.ts' });
    const res = createMockRes();

    await gitController.getDiff(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_ERROR.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_ERROR.code, message: 'git.error.operationFailed' },
    });
  });
});

describe('gitController.getBranches - error handling', () => {
  // TC-GIT-22: Returns 404 for unknown project
  it('returns 404 for unknown project', async () => {
    const err = new Error('Project not found');
    (err as NodeJS.ErrnoException).code = 'PROJECT_NOT_FOUND';
    mockResolveOriginalPath.mockRejectedValue(err);

    const req = createMockReq({ projectSlug: 'unknown' });
    const res = createMockRes();

    await gitController.getBranches(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'PROJECT_NOT_FOUND', message: 'project.error.notFound' },
    });
  });

  // TC-GIT-23: Returns 500 with GIT_ERROR on unexpected exception
  it('returns 500 with GIT_ERROR on unexpected exception', async () => {
    mockGetBranches.mockRejectedValue(new Error('Unexpected branch error'));

    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.getBranches(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_ERROR.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_ERROR.code, message: 'git.error.operationFailed' },
    });
  });
});

describe('gitController.getLog - input validation', () => {
  // TC-GIT-24: Clamps negative limit to 1
  it('clamps negative limit to minimum 1', async () => {
    mockGetLog.mockResolvedValue({ commits: [] });

    const req = createMockReq({ projectSlug: 'test-project' }, { limit: '-5', offset: '-3' });
    const res = createMockRes();

    await gitController.getLog(req, res);

    expect(mockGetLog).toHaveBeenCalledWith('/projects/test', 1, 0);
  });
});

// ── Write handler tests (Story 16.2) ──

function makeGitError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('gitController.init', () => {
  // TC-GIT-W21: POST /git/init returns 200 with success response
  it('returns 200 with success response', async () => {
    mockInit.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.init(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.initialized' });
  });

  // TC-GIT-W22: POST /git/init returns 404 for unknown project
  it('returns 404 for unknown project', async () => {
    mockResolveOriginalPath.mockRejectedValue(makeGitError('PROJECT_NOT_FOUND', 'Project not found'));
    const req = createMockReq({ projectSlug: 'unknown' });
    const res = createMockRes();

    await gitController.init(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('gitController.stage', () => {
  // TC-GIT-W23: POST /git/stage returns 200 with success response
  it('returns 200 with success response', async () => {
    mockStage.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: ['src/index.ts'] });
    const res = createMockRes();

    await gitController.stage(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.staged' });
    expect(mockStage).toHaveBeenCalledWith('/projects/test', ['src/index.ts']);
  });

  // TC-GIT-W24: POST /git/stage returns 400 when files missing in body
  it('returns 400 when files missing in body', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, {});
    const res = createMockRes();

    await gitController.stage(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.filesRequired' },
    });
  });

  // TC-GIT-W25: POST /git/stage returns 400 when files is empty array
  it('returns 400 when files is empty array', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: [] });
    const res = createMockRes();

    await gitController.stage(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  // TC-GIT-W26: POST /git/stage returns 403 for path traversal attempt
  it('returns 403 for path traversal attempt', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: ['../../etc/passwd'] });
    const res = createMockRes();

    await gitController.stage(req, res);

    expect(res.status).toHaveBeenCalledWith(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus);
  });

  // TC-GIT-W27: POST /git/stage returns 400 for non-git repo (GIT_NOT_INITIALIZED)
  it('returns 400 for non-git repo', async () => {
    mockStage.mockRejectedValue(makeGitError('GIT_NOT_INITIALIZED', 'Project is not a Git repository'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: ['file.ts'] });
    const res = createMockRes();

    await gitController.stage(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOT_INITIALIZED.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_NOT_INITIALIZED.code, message: 'git.error.notInitialized' },
    });
  });
});

describe('gitController.unstage', () => {
  // TC-GIT-W28: POST /git/unstage returns 200 with success response
  it('returns 200 with success response', async () => {
    mockUnstage.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: ['src/index.ts'] });
    const res = createMockRes();

    await gitController.unstage(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.unstaged' });
  });

  // TC-GIT-W29: POST /git/unstage returns 400 when files missing in body
  it('returns 400 when files missing in body', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, {});
    const res = createMockRes();

    await gitController.unstage(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  // TC-GIT-W29b: POST /git/unstage returns 403 for path traversal attempt
  it('returns 403 for path traversal attempt', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: ['../../etc/passwd'] });
    const res = createMockRes();

    await gitController.unstage(req, res);

    expect(res.status).toHaveBeenCalledWith(FILE_SYSTEM_ERRORS.PATH_TRAVERSAL.httpStatus);
  });
});

describe('gitController.commit', () => {
  // TC-GIT-W30: POST /git/commit returns 200 with success response
  it('returns 200 with success response', async () => {
    mockCommit.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { message: 'test commit' });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.committed' });
    expect(mockCommit).toHaveBeenCalledWith('/projects/test', 'test commit');
  });

  // TC-GIT-W31: POST /git/commit returns 400 when message missing in body
  it('returns 400 when message missing in body', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, {});
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.commitMessageRequired' },
    });
  });

  // TC-GIT-W32: POST /git/commit returns 400 when message is empty string
  it('returns 400 when message is empty string', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { message: '' });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  // TC-GIT-W32b: POST /git/commit returns 400 when message is whitespace-only string
  it('returns 400 when message is whitespace-only', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { message: '   ' });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  // TC-GIT-W44: POST /git/commit returns 400 when message exceeds 10,000 characters
  it('returns 400 when message exceeds 10,000 characters', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { message: 'a'.repeat(10001) });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.commitMessageTooLong' },
    });
  });

  it('returns 400 for nothing to commit error', async () => {
    mockCommit.mockRejectedValue(makeGitError('GIT_NOTHING_TO_COMMIT', 'Nothing to commit'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { message: 'test' });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOTHING_TO_COMMIT.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_NOTHING_TO_COMMIT.code, message: 'git.error.nothingToCommit' },
    });
  });
});

describe('gitController.push', () => {
  // TC-GIT-W33: POST /git/push returns 200 with success response
  it('returns 200 with success response', async () => {
    mockPush.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.push(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.pushed' });
  });

  // TC-GIT-W34: POST /git/push returns 409 on conflict error
  it('returns 409 on conflict error', async () => {
    mockPush.mockRejectedValue(new Error('Git push failed: rejected'));
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.push(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_CONFLICT.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_CONFLICT.code, message: 'git.error.conflict' },
    });
  });
});

describe('gitController.pull', () => {
  // TC-GIT-W35: POST /git/pull returns 200 with success response
  it('returns 200 with success response', async () => {
    mockPull.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.pull(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.pulled' });
  });

  // TC-GIT-W36: POST /git/pull returns 409 on conflict error
  it('returns 409 on conflict error', async () => {
    mockPull.mockRejectedValue(new Error('CONFLICT in src/file.ts'));
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.pull(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_CONFLICT.httpStatus);
  });
});

describe('gitController.checkout', () => {
  // TC-GIT-W37: POST /git/checkout returns 200 with success response
  it('returns 200 with success response', async () => {
    mockCheckout.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { branch: 'feature' });
    const res = createMockRes();

    await gitController.checkout(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.switchedBranch' });
  });

  // TC-GIT-W38: POST /git/checkout returns 400 when branch missing in body
  it('returns 400 when branch missing in body', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, {});
    const res = createMockRes();

    await gitController.checkout(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.branchRequired' },
    });
  });

  // TC-GIT-W39: POST /git/checkout returns 409 on uncommitted changes error
  it('returns 409 on uncommitted changes error', async () => {
    mockCheckout.mockRejectedValue(new Error('error: Your local changes to the following files would be overwritten'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { branch: 'main' });
    const res = createMockRes();

    await gitController.checkout(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_CONFLICT.httpStatus);
  });
});

describe('gitController.createBranch', () => {
  // TC-GIT-W40: POST /git/branch returns 200 with success response
  it('returns 200 with success response', async () => {
    mockCreateBranch.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'new-branch' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'git.success.branchCreated' });
    expect(mockCreateBranch).toHaveBeenCalledWith('/projects/test', 'new-branch', undefined);
  });

  // TC-GIT-W41: POST /git/branch returns 400 when name missing in body
  it('returns 400 when name missing in body', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, {});
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.branchRequired' },
    });
  });

  // TC-GIT-W41b: POST /git/branch returns 400 for invalid branch name
  it('returns 400 for invalid branch name (contains spaces)', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'bad branch' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.invalidBranchName' },
    });
  });

  it('returns 400 for invalid branch name (contains ..)', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'branch..name' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('returns 400 for invalid branch name (contains ~)', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'branch~1' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  // TC-GIT-W41c: POST /git/branch returns 400 for invalid startPoint
  it('returns 400 for invalid startPoint', async () => {
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'new-branch', startPoint: 'bad..ref' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'INVALID_REQUEST', message: 'git.validation.invalidStartPoint' },
    });
  });

  // TC-GIT-W42: POST /git/branch returns 409 when branch already exists
  it('returns 409 when branch already exists', async () => {
    mockCreateBranch.mockRejectedValue(makeGitError('GIT_BRANCH_EXISTS', 'Branch already exists'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'main' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_BRANCH_EXISTS.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_BRANCH_EXISTS.code, message: 'git.error.branchExists' },
    });
  });

  it('passes startPoint to service when provided', async () => {
    mockCreateBranch.mockResolvedValue(undefined);
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'new-branch', startPoint: 'main' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(mockCreateBranch).toHaveBeenCalledWith('/projects/test', 'new-branch', 'main');
  });
});

describe('gitController write handlers - common error handling', () => {
  // TC-GIT-W43: Write handler returns 500 on unexpected gitService error
  it('returns 500 on unexpected gitService error', async () => {
    mockStage.mockRejectedValue(new Error('Unexpected error'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { files: ['file.ts'] });
    const res = createMockRes();

    await gitController.stage(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_ERROR.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_ERROR.code, message: 'git.error.operationFailed' },
    });
  });

  it('push returns 400 for non-git repo', async () => {
    mockPush.mockRejectedValue(makeGitError('GIT_NOT_INITIALIZED', 'Project is not a Git repository'));
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.push(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOT_INITIALIZED.httpStatus);
  });

  it('pull returns 400 for non-git repo', async () => {
    mockPull.mockRejectedValue(makeGitError('GIT_NOT_INITIALIZED', 'Project is not a Git repository'));
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.pull(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOT_INITIALIZED.httpStatus);
  });

  it('checkout returns 400 for non-git repo', async () => {
    mockCheckout.mockRejectedValue(makeGitError('GIT_NOT_INITIALIZED', 'Project is not a Git repository'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { branch: 'main' });
    const res = createMockRes();

    await gitController.checkout(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOT_INITIALIZED.httpStatus);
  });

  it('commit returns 400 for non-git repo', async () => {
    mockCommit.mockRejectedValue(makeGitError('GIT_NOT_INITIALIZED', 'Project is not a Git repository'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { message: 'test' });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOT_INITIALIZED.httpStatus);
  });

  it('createBranch returns 400 for non-git repo', async () => {
    mockCreateBranch.mockRejectedValue(makeGitError('GIT_NOT_INITIALIZED', 'Project is not a Git repository'));
    const req = createMockReq({ projectSlug: 'test-project' }, {}, { name: 'new-branch' });
    const res = createMockRes();

    await gitController.createBranch(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_NOT_INITIALIZED.httpStatus);
  });
});

// ── RU-12.1.2 v2 verdict regressions (Story 65.4) ──

describe('RU-12.1.2 v2', () => {
  function codedError(code: string): NodeJS.ErrnoException {
    const err = new Error(code) as NodeJS.ErrnoException;
    err.code = code;
    return err;
  }

  // #4: a 401 makes the web client drop the Hammoc session and jump to the login screen.
  it('#4 answers a Git remote auth failure without 401', async () => {
    mockPush.mockRejectedValue(codedError('GIT_AUTH_FAILED'));
    const req = createMockReq({ projectSlug: 'test-project' });
    const res = createMockRes();

    await gitController.push(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'GIT_AUTH_FAILED', message: 'git.error.authFailed' },
    });
  });

  // #18: diff went straight to the generic 500 for every service error.
  it('#18 answers diff with 503 when Git is not installed', async () => {
    mockGetDiff.mockRejectedValue(codedError('GIT_NOT_INSTALLED'));
    const req = createMockReq({ projectSlug: 'test-project' }, { file: 'src/index.ts' });
    const res = createMockRes();

    await gitController.getDiff(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'GIT_NOT_INSTALLED', message: 'git.error.notInstalled' },
    });
  });
});

describe("RU-12.1.2 v2 verify4 #19 git's reason reaches the response and the log", () => {
  function gitFailure(message: string, details?: string): Error {
    return Object.assign(new Error(message), details ? { details } : {});
  }

  it('a general failure keeps the translated message and adds git output as details', async () => {
    mockCommit.mockRejectedValue(
      gitFailure('Git commit failed: eslint: src/x.ts:3 no-unused-vars', 'eslint: src/x.ts:3 no-unused-vars'),
    );
    const req = createMockReq({ projectSlug: 'my-proj' }, {}, { message: 'msg' });
    const res = createMockRes();

    await gitController.commit(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_ERROR.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: {
        code: GIT_ERRORS.GIT_ERROR.code,
        message: 'git.error.operationFailed',
        details: 'eslint: src/x.ts:3 no-unused-vars',
      },
    });
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringMatching(/commit failed.*my-proj.*eslint: src\/x\.ts:3/));
  });

  it('a conflict keeps the conflict code and adds git output as details', async () => {
    const reason = 'CONFLICT (content): Merge conflict in f.txt\nAutomatic merge failed; fix conflicts and then commit the result.';
    mockPull.mockRejectedValue(gitFailure(`Git pull failed: ${reason}`, reason));
    const req = createMockReq({ projectSlug: 'my-proj' });
    const res = createMockRes();

    await gitController.pull(req, res);

    expect(res.status).toHaveBeenCalledWith(GIT_ERRORS.GIT_CONFLICT.httpStatus);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_CONFLICT.code, message: 'git.error.conflict', details: reason },
    });
  });

  it('every operation passes the reason on (status, push, checkout, branch)', async () => {
    mockGetStatus.mockRejectedValue(gitFailure('Git status failed: fatal: bad index', 'fatal: bad index'));
    mockPush.mockRejectedValue(gitFailure('Git push failed: No remote is configured', 'No remote is configured'));
    mockCheckout.mockRejectedValue(gitFailure('Git checkout failed: fatal: invalid reference: x', 'fatal: invalid reference: x'));
    mockCreateBranch.mockRejectedValue(gitFailure('Git createBranch failed: fatal: bad ref', 'fatal: bad ref'));
    const cases: Array<[(req: Request, res: Response) => Promise<void>, Record<string, unknown>, string]> = [
      [gitController.getStatus, {}, 'fatal: bad index'],
      [gitController.push, {}, 'No remote is configured'],
      [gitController.checkout, { branch: 'x' }, 'fatal: invalid reference: x'],
      [gitController.createBranch, { name: 'feat' }, 'fatal: bad ref'],
    ];
    for (const [handler, body, details] of cases) {
      const res = createMockRes();
      await handler(createMockReq({ projectSlug: 'p' }, {}, body), res);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: GIT_ERRORS.GIT_ERROR.code, message: 'git.error.operationFailed', details },
      });
    }
  });

  it('a failure without git output answers as before, with no details field', async () => {
    mockCommit.mockRejectedValue(new Error('something else'));
    const res = createMockRes();

    await gitController.commit(createMockReq({ projectSlug: 'p' }, {}, { message: 'msg' }), res);

    expect(res.json).toHaveBeenCalledWith({
      error: { code: GIT_ERRORS.GIT_ERROR.code, message: 'git.error.operationFailed' },
    });
  });
});

describe('RU-12.1.2 v2 verify12 new-A: the project folder is gone', () => {
  function missingFolder(): NodeJS.ErrnoException {
    const err = new Error('Project folder does not exist') as NodeJS.ErrnoException;
    err.code = FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code;
    return err;
  }

  it('answers every read and write with 404 DIRECTORY_NOT_FOUND and logs no git failure', async () => {
    for (const mock of [mockGetStatus, mockGetLog, mockGetBranches, mockGetDiff, mockCommit, mockPull]) {
      mock.mockRejectedValue(missingFolder());
    }
    const cases: Array<[(req: Request, res: Response) => Promise<void>, Record<string, string>, Record<string, unknown>]> = [
      [gitController.getStatus, {}, {}],
      [gitController.getLog, {}, {}],
      [gitController.getBranches, {}, {}],
      [gitController.getDiff, { file: 'src/index.ts' }, {}],
      [gitController.commit, {}, { message: 'msg' }],
      [gitController.pull, {}, {}],
    ];

    for (const [handler, query, body] of cases) {
      const res = createMockRes();
      await handler(createMockReq({ projectSlug: 'moved-away' }, query, body), res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code, message: 'fs.error.directoryNotFound' },
      });
    }
    expect(mockLogWarn).not.toHaveBeenCalled();
  });
});
