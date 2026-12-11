/**
 * Git Store - Zustand store for Git repository state
 * [Source: Story 16.3 - Task 2]
 */

import { create } from 'zustand';
import type {
  GitStatusResponse,
  GitCommitInfo,
  GitBranchesResponse,
} from '@hammoc/shared';
import { gitApi } from '../services/api/git';
import { ApiError } from '../services/api/client';
import i18n from '../i18n';

interface GitStore {
  // State
  status: GitStatusResponse | null;
  commits: GitCommitInfo[];
  branches: GitBranchesResponse | null;
  isLoading: boolean;
  error: string | null;
  errorCode: string | null;
  /** What git said when it refused (hook output, push rejection), shown under the error. */
  errorDetails: string | null;
  /**
   * Why the last status read failed, kept until a status read succeeds. With no status yet the
   * Git tab shows it in place of the loading spinner — the error banner's notice clears itself
   * after 5 seconds and would leave the spinner turning until the next poll.
   */
  statusError: string | null;
  // Actions
  fetchStatus: (projectSlug: string) => Promise<void>;
  fetchLog: (projectSlug: string, limit?: number) => Promise<void>;
  fetchBranches: (projectSlug: string) => Promise<void>;
  fetchDiff: (projectSlug: string, file: string, staged?: boolean) => Promise<{ before: string; after: string; isBinary: boolean; tooLarge: boolean }>;
  /** Write actions resolve true when the operation succeeded, false when it failed (error state set). */
  stageFiles: (projectSlug: string, files: string[]) => Promise<boolean>;
  unstageFiles: (projectSlug: string, files: string[]) => Promise<boolean>;
  commit: (projectSlug: string, message: string) => Promise<boolean>;
  push: (projectSlug: string) => Promise<boolean>;
  pull: (projectSlug: string) => Promise<boolean>;
  checkout: (projectSlug: string, branch: string) => Promise<boolean>;
  createBranch: (projectSlug: string, name: string, startPoint?: string) => Promise<boolean>;
  initRepo: (projectSlug: string) => Promise<boolean>;
  refreshAll: (projectSlug: string) => Promise<void>;
  /** Point the store at a project. Clears the previous project's data only when the project changes. */
  setProject: (projectSlug: string) => void;
  resetData: () => void;
  clearError: () => void;
}

let _errorTimerId: ReturnType<typeof setTimeout> | null = null;

/**
 * Which request raised the error on display. Starting any write retires the previous error
 * (the user has moved on; the write's own outcome replaces it), and a read that succeeds
 * retires an error that the same read raised — so a banner never outlives the failure it reports.
 * A failed write's error outranks read errors: a read failing while it is on display (the refresh
 * that follows the failed write, or polling) does not replace git's reason for the refusal.
 */
type ErrorSource = 'write' | 'status' | 'log' | 'branches' | 'diff';
let _errorSource: ErrorSource | null = null;

/**
 * The project the store currently shows, and a counter bumped whenever its data is
 * dropped. A request remembers the generation it started in; a response that arrives
 * after a project switch belongs to the old project and is discarded instead of
 * overwriting the new project's state.
 */
let _projectSlug: string | null = null;
let _generation = 0;

function getErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) return err.code;
  return null;
}

function getErrorDetails(err: unknown): string | null {
  if (err instanceof ApiError && typeof err.details === 'string' && err.details) return err.details;
  return null;
}

/**
 * Shows an error. A plain notice clears itself after 5 seconds; the auth guide and an error
 * carrying git's own reason (a hook's lint output takes longer than that to read) stay until
 * dismissed or retired (see ErrorSource).
 */
function setErrorWithAutoClear(
  set: (partial: Partial<GitStore>) => void,
  source: ErrorSource,
  message: string,
  code: string | null = null,
  details: string | null = null,
) {
  if (_errorTimerId) clearTimeout(_errorTimerId);
  _errorTimerId = null;
  _errorSource = source;
  const isAuthError = code === 'GIT_AUTH_FAILED';
  set({ error: message, errorCode: code, errorDetails: details });
  if (!isAuthError && !details) {
    _errorTimerId = setTimeout(() => {
      _errorSource = null;
      set({ error: null, errorCode: null, errorDetails: null });
      _errorTimerId = null;
    }, 5000);
  }
}

/** Removes the error on display, if any (and its auto-clear timer). */
function clearErrorState(set: (partial: Partial<GitStore>) => void) {
  if (_errorTimerId) {
    clearTimeout(_errorTimerId);
    _errorTimerId = null;
  }
  _errorSource = null;
  set({ error: null, errorCode: null, errorDetails: null });
}

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return i18n.t('notification:git.operationError');
}

export const useGitStore = create<GitStore>((set, get) => {
  /** Applies a response's state change only while the generation it started in is still current. */
  const apply = (generation: number, partial: Partial<GitStore>) => {
    if (generation === _generation) set(partial);
  };

  /**
   * Shows a request's failure — unless the request belongs to a project the store has left, or it
   * is a read failing while a write's error is on display (see ErrorSource).
   */
  const reportError = (generation: number, source: ErrorSource, err: unknown) => {
    if (generation !== _generation) return;
    if (source !== 'write' && _errorSource === 'write') return;
    setErrorWithAutoClear(set, source, getErrorMessage(err), getErrorCode(err), getErrorDetails(err));
  };

  /** A read succeeded: the error it raised earlier, if that is the one on display, no longer holds. */
  const retireReadError = (generation: number, source: ErrorSource) => {
    if (generation === _generation && _errorSource === source) clearErrorState(set);
  };

  /**
   * Shared body of every write action: run it, report a failure, refresh, resolve the outcome.
   * The refresh runs after a failure too — git can fail and still change the repository (a pull
   * stopped by a conflict leaves the conflicted files, a refused fast-forward pull has already
   * fetched, a pre-commit hook can rewrite files before refusing). The lock (isLoading) lifts
   * when the refresh ends.
   */
  const runWrite = async (projectSlug: string, operation: () => Promise<unknown>): Promise<boolean> => {
    const generation = _generation;
    clearErrorState(set);
    set({ isLoading: true });
    let succeeded = true;
    try {
      await operation();
    } catch (err) {
      reportError(generation, 'write', err);
      succeeded = false;
    }
    if (generation === _generation) {
      await get().refreshAll(projectSlug);
    }
    return succeeded;
  };

  return {
    // State
    status: null,
    commits: [],
    branches: null,
    isLoading: false,
    error: null,
    errorCode: null,
    errorDetails: null,
    statusError: null,

    // Actions
    fetchStatus: async (projectSlug: string) => {
      const generation = _generation;
      try {
        const status = await gitApi.getStatus(projectSlug);
        apply(generation, { status, statusError: null });
        retireReadError(generation, 'status');
      } catch (err) {
        apply(generation, { statusError: getErrorMessage(err) });
        reportError(generation, 'status', err);
      }
    },

    fetchLog: async (projectSlug: string, limit = 20) => {
      const generation = _generation;
      try {
        const response = await gitApi.getLog(projectSlug, limit);
        apply(generation, { commits: response.commits });
        retireReadError(generation, 'log');
      } catch (err) {
        reportError(generation, 'log', err);
      }
    },

    fetchBranches: async (projectSlug: string) => {
      const generation = _generation;
      try {
        const branches = await gitApi.getBranches(projectSlug);
        apply(generation, { branches });
        retireReadError(generation, 'branches');
      } catch (err) {
        reportError(generation, 'branches', err);
      }
    },

    fetchDiff: async (projectSlug: string, file: string, staged = false) => {
      const generation = _generation;
      try {
        const response = await gitApi.getDiff(projectSlug, file, staged);
        retireReadError(generation, 'diff');
        return {
          before: response.before ?? '',
          after: response.after ?? '',
          isBinary: response.isBinary ?? false,
          tooLarge: response.tooLarge ?? false,
        };
      } catch (err) {
        reportError(generation, 'diff', err);
        return { before: '', after: '', isBinary: false, tooLarge: false };
      }
    },

    stageFiles: (projectSlug: string, files: string[]) =>
      runWrite(projectSlug, () => gitApi.stage(projectSlug, files)),

    unstageFiles: (projectSlug: string, files: string[]) =>
      runWrite(projectSlug, () => gitApi.unstage(projectSlug, files)),

    commit: (projectSlug: string, message: string) =>
      runWrite(projectSlug, () => gitApi.commit(projectSlug, message)),

    push: (projectSlug: string) =>
      runWrite(projectSlug, () => gitApi.push(projectSlug)),

    pull: (projectSlug: string) =>
      runWrite(projectSlug, () => gitApi.pull(projectSlug)),

    checkout: (projectSlug: string, branch: string) =>
      runWrite(projectSlug, () => gitApi.checkout(projectSlug, branch)),

    createBranch: (projectSlug: string, name: string, startPoint?: string) =>
      runWrite(projectSlug, () => gitApi.createBranch(projectSlug, name, startPoint)),

    initRepo: (projectSlug: string) =>
      runWrite(projectSlug, () => gitApi.init(projectSlug)),

    refreshAll: async (projectSlug: string) => {
      const generation = _generation;
      try {
        await Promise.all([
          get().fetchStatus(projectSlug),
          get().fetchBranches(projectSlug),
          get().fetchLog(projectSlug),
        ]);
      } finally {
        apply(generation, { isLoading: false });
      }
    },

    setProject: (projectSlug: string) => {
      if (projectSlug === _projectSlug) return;
      get().resetData();
      _projectSlug = projectSlug;
    },

    resetData: () => {
      _generation++;
      _projectSlug = null;
      clearErrorState(set);
      set({ status: null, statusError: null, commits: [], branches: null, isLoading: false });
    },

    clearError: () => clearErrorState(set),
  };
});
