/**
 * GitTab - Main Git repository tab component
 * [Source: Story 16.3 - Task 5]
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { GitFileStatus } from '@hammoc/shared';
import {
  GitBranch,
  ArrowUp,
  ArrowDown,
  Loader2,
  Check,
  CheckCircle,
  AlertCircle,
  KeyRound,
  Plus,
  X,
  Columns2,
  AlignJustify,
  Sparkles,
  ChevronRight,
  Download,
} from 'lucide-react';

import { useGitStatus } from '../../hooks/useGitStatus';
import { useGitStore } from '../../stores/gitStore';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { GitFileList } from './GitFileList';
import { LazyDiffViewer } from '../LazyDiffViewer';
import { ConfirmModal } from '../ConfirmModal';
import { createNewSessionId } from '../../utils/createdSessions';
import { formatDate } from '../../utils/formatters';

export function GitTab() {
  const { t } = useTranslation('common');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const navigate = useNavigate();
  const { status, isLoading: _statusLoading } = useGitStatus(projectSlug);

  const commits = useGitStore((s) => s.commits);
  const branches = useGitStore((s) => s.branches);
  const isLoading = useGitStore((s) => s.isLoading);
  const error = useGitStore((s) => s.error);
  const errorCode = useGitStore((s) => s.errorCode);
  const errorDetails = useGitStore((s) => s.errorDetails);
  const statusError = useGitStore((s) => s.statusError);
  const fetchLog = useGitStore((s) => s.fetchLog);
  const fetchBranches = useGitStore((s) => s.fetchBranches);
  const stageFiles = useGitStore((s) => s.stageFiles);
  const unstageFiles = useGitStore((s) => s.unstageFiles);
  const commitAction = useGitStore((s) => s.commit);
  const pushAction = useGitStore((s) => s.push);
  const pullAction = useGitStore((s) => s.pull);
  const checkoutAction = useGitStore((s) => s.checkout);
  const createBranchAction = useGitStore((s) => s.createBranch);
  const initRepoAction = useGitStore((s) => s.initRepo);
  const fetchDiff = useGitStore((s) => s.fetchDiff);
  const clearError = useGitStore((s) => s.clearError);

  // Local state
  const [commitMessage, setCommitMessage] = useState('');
  const [branchDropdownOpen, setBranchDropdownOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [activeBranchIndex, setActiveBranchIndex] = useState(-1);
  const [pendingCheckout, setPendingCheckout] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<{ path: string; staged: boolean } | null>(null);
  const [diffBefore, setDiffBefore] = useState('');
  const [diffAfter, setDiffAfter] = useState('');
  const [diffIsBinary, setDiffIsBinary] = useState(false);
  const [diffTooLarge, setDiffTooLarge] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  // Diff layout persists in localStorage so the user's pick survives reloads.
  // Default stays 'inline' because the slide panel is narrow (600px / 80vw).
  const [diffLayout, setDiffLayout] = useState<'side-by-side' | 'inline'>(() => {
    const stored = typeof window !== 'undefined' ? window.localStorage.getItem('git-diff-layout') : null;
    return stored === 'side-by-side' ? 'side-by-side' : 'inline';
  });
  const changeDiffLayout = useCallback((layout: 'side-by-side' | 'inline') => {
    setDiffLayout(layout);
    try { window.localStorage.setItem('git-diff-layout', layout); } catch { /* quota/privacy */ }
  }, []);
  const [panelVisible, setPanelVisible] = useState(false);
  const [panelAnimating, setPanelAnimating] = useState(false);

  const branchDropdownRef = useRef<HTMLDivElement>(null);

  // Load branches and log on mount
  useEffect(() => {
    if (!projectSlug) return;
    fetchBranches(projectSlug);
    fetchLog(projectSlug, 20);
  }, [projectSlug, fetchBranches, fetchLog]);

  // Branch select with dirty check
  const handleBranchSelect = useCallback((branch: string) => {
    setBranchDropdownOpen(false);
    setActiveBranchIndex(-1);
    if (branch === status?.branch) return;

    const hasChanges =
      (status?.staged?.length ?? 0) > 0 ||
      (status?.unstaged?.length ?? 0) > 0 ||
      (status?.untracked?.length ?? 0) > 0;

    if (hasChanges) {
      setPendingCheckout(branch);
    } else if (projectSlug) {
      checkoutAction(projectSlug, branch);
    }
  }, [status, projectSlug, checkoutAction]);

  // Branch dropdown outside click
  useEffect(() => {
    if (!branchDropdownOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (branchDropdownRef.current && !branchDropdownRef.current.contains(e.target as Node)) {
        setBranchDropdownOpen(false);
        setActiveBranchIndex(-1);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [branchDropdownOpen]);

  const closeBranchDropdown = useCallback(() => {
    setBranchDropdownOpen(false);
    setActiveBranchIndex(-1);
  }, []);
  useOverlayEscape(branchDropdownOpen, closeBranchDropdown);

  // Branch dropdown keyboard
  useEffect(() => {
    if (!branchDropdownOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      // A control inside the dropdown already handled this key (the new-branch input's
      // Enter creates a branch) — acting on it here too would also check out the
      // highlighted branch.
      if (e.defaultPrevented) return;
      const branchList = branches?.local ?? [];
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveBranchIndex((prev) => Math.min(prev + 1, branchList.length - 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveBranchIndex((prev) => Math.max(prev - 1, 0));
      } else if (e.key === 'Enter' && activeBranchIndex >= 0 && activeBranchIndex < branchList.length) {
        e.preventDefault();
        handleBranchSelect(branchList[activeBranchIndex]);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [branchDropdownOpen, activeBranchIndex, branches, handleBranchSelect]);

  // Slide panel open/close. Every open or close starts a new panel request; a diff response
  // or close timer left over from an earlier one must not land on the panel now showing.
  const diffRequestRef = useRef(0);
  const diffCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openDiffPanel = useCallback(async (path: string, staged: boolean) => {
    if (!projectSlug) return;
    const request = ++diffRequestRef.current;
    if (diffCloseTimerRef.current) {
      clearTimeout(diffCloseTimerRef.current);
      diffCloseTimerRef.current = null;
    }
    setSelectedFile({ path, staged });
    setDiffLoading(true);
    setPanelVisible(true);
    requestAnimationFrame(() => setPanelAnimating(true));
    const { before, after, isBinary, tooLarge } = await fetchDiff(projectSlug, path, staged);
    if (request !== diffRequestRef.current) return;
    setDiffBefore(before);
    setDiffAfter(after);
    setDiffIsBinary(isBinary);
    setDiffTooLarge(tooLarge);
    setDiffLoading(false);
  }, [projectSlug, fetchDiff]);

  const closeDiffPanel = useCallback(() => {
    diffRequestRef.current++;
    setPanelAnimating(false);
    if (diffCloseTimerRef.current) clearTimeout(diffCloseTimerRef.current);
    diffCloseTimerRef.current = setTimeout(() => {
      diffCloseTimerRef.current = null;
      setPanelVisible(false);
      setSelectedFile(null);
      setDiffBefore('');
      setDiffAfter('');
      setDiffIsBinary(false);
      setDiffTooLarge(false);
    }, 350);
  }, []);

  useEffect(() => () => {
    if (diffCloseTimerRef.current) clearTimeout(diffCloseTimerRef.current);
  }, []);

  // Escape key for diff panel
  useOverlayEscape(panelVisible, closeDiffPanel);

  // Handlers
  // Keep what the user typed when the operation fails, so it can be retried as-is.
  const handleCommit = useCallback(async () => {
    if (!projectSlug || !commitMessage.trim()) return;
    if (!(await commitAction(projectSlug, commitMessage.trim()))) return;
    setCommitMessage('');
  }, [projectSlug, commitMessage, commitAction]);

  const handleCreateBranch = useCallback(async () => {
    if (!projectSlug || !newBranchName.trim()) return;
    if (!(await createBranchAction(projectSlug, newBranchName.trim()))) return;
    setNewBranchName('');
    setBranchDropdownOpen(false);
  }, [projectSlug, newBranchName, createBranchAction]);

  // Delegate "split into logical commits" to Claude in a fresh session.
  // Navigates to a new session with the %split-commit snippet auto-sent via ChatPage's
  // task search-param handler; ChatPage resolves it server-side.
  const handleSplitCommit = useCallback(() => {
    if (!projectSlug) return;
    const newSessionId = createNewSessionId();
    const params = new URLSearchParams({ task: '%split-commit' });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(newSessionId)}?${params.toString()}`);
  }, [projectSlug, navigate]);

  if (!projectSlug) return null;

  const staged: GitFileStatus[] = status?.staged ?? [];
  const unstaged: GitFileStatus[] = status?.unstaged ?? [];
  const untracked: string[] = status?.untracked ?? [];
  const allEmpty = staged.length === 0 && unstaged.length === 0 && untracked.length === 0;
  const commitDisabled = staged.length === 0 || !commitMessage.trim() || isLoading;

  // Git not installed on the server — initializing a repository cannot help
  if (status && status.gitInstalled === false) {
    return (
      <div data-testid="git-not-installed" className="flex flex-col items-center justify-center h-full p-8 text-center gap-4">
        <p className="text-sm text-gray-500 dark:text-gray-300">{t('git.notInstalled')}</p>
        <a
          href="https://git-scm.com/downloads"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm"
        >
          <Download className="w-4 h-4" />
          {t('git.installButton')}
        </a>
      </div>
    );
  }

  // Git not initialized
  if (status && status.initialized === false) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-8 text-center">
        <div className="p-4 bg-purple-100 dark:bg-purple-900/30 rounded-2xl mb-4">
          <GitBranch className="w-10 h-10 text-purple-600 dark:text-purple-400" />
        </div>
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-2">
          {t('git.initTitle')}
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-300 mb-4">
          {t('git.initMessage')}
        </p>
        <button
          type="button"
          onClick={() => initRepoAction(projectSlug)}
          disabled={isLoading}
          className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg disabled:opacity-50 flex items-center gap-2"
        >
          {isLoading && <Loader2 className="w-4 h-4 animate-spin" />}
          <span>{t('git.initButton')}</span>
        </button>
      </div>
    );
  }

  // Before the first status: loading, or why the status could not be read (a project whose
  // folder is gone) — polling keeps trying and the next successful read shows the tab.
  if (!status) {
    return (
      <div className="flex items-center gap-2 justify-center h-full text-sm text-gray-500 dark:text-gray-300">
        {statusError ? (
          <>
            <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0" />
            <span role="alert" className="text-red-700 dark:text-red-400">{statusError}</span>
          </>
        ) : (
          <>
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t('loadingStatus')}</span>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto">
      {/* Auth error guide */}
      {errorCode === 'GIT_AUTH_FAILED' && (
        <div className="px-4 py-3 bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-800">
          <div className="flex items-center gap-2 mb-2">
            <KeyRound className="w-4 h-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
            <span className="text-sm font-medium text-amber-800 dark:text-amber-200">{t('git.authFailed.title')}</span>
            <button type="button" onClick={clearError} aria-label={t('button.close')} className="ml-auto text-amber-500 hover:text-amber-700">
              <X className="w-4 h-4" />
            </button>
          </div>
          <p className="text-xs text-amber-700 dark:text-amber-300 mb-2">{t('git.authFailed.description')}</p>
          <div className="space-y-1.5">
            <div className="text-xs text-amber-700 dark:text-amber-300">
              <span className="font-medium">SSH:</span>{' '}
              <code className="bg-amber-100 dark:bg-amber-900/40 px-1.5 py-0.5 rounded font-mono text-[11px]">ssh-keygen -t ed25519</code>
            </div>
            <div className="text-xs text-amber-700 dark:text-amber-300">
              <span className="font-medium">HTTPS:</span>{' '}
              <code className="bg-amber-100 dark:bg-amber-900/40 px-1.5 py-0.5 rounded font-mono text-[11px]">git config --global credential.helper store</code>
            </div>
          </div>
          <a
            href="https://docs.github.com/en/authentication"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block mt-2 text-xs text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 underline"
          >
            {t('git.authFailed.docsLink')}
          </a>
        </div>
      )}

      {/* Error banner (non-auth errors) */}
      {error && errorCode !== 'GIT_AUTH_FAILED' && (
        <div className="flex items-start gap-2 px-4 py-2 bg-red-50 dark:bg-red-900/20 border-b border-red-200 dark:border-red-800">
          <AlertCircle className="w-4 h-4 mt-0.5 text-red-500 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <span className="text-sm text-red-700 dark:text-red-400">{error}</span>
            {errorDetails && (
              <pre
                data-testid="git-error-details"
                className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-red-700 dark:text-red-300"
              >
                {errorDetails}
              </pre>
            )}
          </div>
          <button type="button" onClick={clearError} aria-label={t('button.close')} className="mt-0.5 text-red-500 hover:text-red-700">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Top Bar: Branch selector + Pull/Push */}
      <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-300 dark:border-surface-line">
        {/* Branch selector */}
        <div className="relative flex-1 min-w-0" ref={branchDropdownRef}>
          <button
            type="button"
            onClick={() => { setBranchDropdownOpen((o) => !o); setActiveBranchIndex(-1); }}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised text-sm w-full max-w-xs"
            role="combobox"
            aria-expanded={branchDropdownOpen}
            aria-haspopup="listbox"
            disabled={isLoading}
          >
            <GitBranch className="w-4 h-4 text-gray-500" />
            <span className="truncate text-gray-700 dark:text-gray-200">
              {status?.branch ?? 'main'}
            </span>
          </button>

          {branchDropdownOpen && (
            <div className="absolute top-full left-0 mt-1 w-64 bg-white dark:bg-surface-page border border-gray-300 dark:border-surface-line rounded-lg shadow-lg z-40 max-h-64 overflow-y-auto">
              <ul role="listbox" aria-label={t('git.branchList')}>
                {(branches?.local ?? []).map((branch, index) => (
                  <li
                    key={branch}
                    role="option"
                    aria-selected={branch === status?.branch}
                    id={`branch-option-${index}`}
                    className={`flex items-center gap-2 px-3 py-2 text-sm cursor-pointer ${
                      branch === status?.branch
                        ? 'bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300'
                        : activeBranchIndex === index
                          ? 'bg-gray-100 dark:bg-surface-raised'
                          : 'hover:bg-gray-50 dark:hover:bg-surface-raised'
                    } text-gray-700 dark:text-gray-200`}
                    onClick={() => handleBranchSelect(branch)}
                  >
                    {branch === status?.branch && <Check className="w-4 h-4 text-blue-500 flex-shrink-0" />}
                    <span className={`truncate ${branch === status?.branch ? '' : 'ml-6'}`}>{branch}</span>
                  </li>
                ))}
              </ul>
              {/* New branch input */}
              <div className="border-t border-gray-300 dark:border-surface-line px-3 py-2">
                <div className="flex items-center gap-1">
                  <Plus className="w-4 h-4 text-gray-400 flex-shrink-0" />
                  <input
                    type="text"
                    value={newBranchName}
                    onChange={(e) => setNewBranchName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCreateBranch();
                      }
                    }}
                    placeholder={t('git.newBranchPlaceholder')}
                    className="flex-1 text-sm bg-transparent border-none outline-none text-gray-700 dark:text-gray-200 placeholder-gray-400"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Pull/Push buttons */}
        <button
          type="button"
          onClick={() => pullAction(projectSlug)}
          disabled={isLoading}
          className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised text-sm disabled:opacity-50"
          title={t('git.pull')}
        >
          <ArrowDown className="w-4 h-4 text-gray-600 dark:text-gray-300" />
          {status?.behind !== undefined && (
            <span className="text-xs font-mono text-gray-600 dark:text-gray-300">{status.behind}</span>
          )}
        </button>
        <button
          type="button"
          onClick={() => pushAction(projectSlug)}
          disabled={isLoading}
          className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised text-sm disabled:opacity-50"
          title={t('git.push')}
        >
          <ArrowUp className="w-4 h-4 text-gray-600 dark:text-gray-300" />
          {status?.ahead !== undefined && (
            <span className="text-xs font-mono text-gray-600 dark:text-gray-300">{status.ahead}</span>
          )}
        </button>

        {isLoading && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
      </div>

      {/* File list section */}
      <div className="flex-1 overflow-y-auto">
        <div className="p-4 space-y-3">
          {/* AI assist: delegate split commit to Claude in a new session.
              Only visible when there are actual changes to commit. */}
          {!allEmpty && (
            <button
              type="button"
              onClick={handleSplitCommit}
              data-testid="git-split-commit-chip"
              className="group w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border border-dashed border-purple-300/80 dark:border-purple-400/30 bg-purple-50/40 dark:bg-purple-500/[0.06] hover:bg-purple-50 dark:hover:bg-purple-500/10 hover:border-purple-400 dark:hover:border-purple-400/60 transition-colors text-left"
            >
              <Sparkles className="w-4 h-4 text-purple-600 dark:text-purple-400 flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm text-gray-800 dark:text-gray-100 truncate">
                  {t('git.splitCommitTitle')}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                  {t('git.splitCommitSubtitle')}
                </p>
              </div>
              <ChevronRight className="w-4 h-4 text-purple-500 dark:text-purple-400 flex-shrink-0 transition-transform group-hover:translate-x-0.5" />
            </button>
          )}

          {allEmpty && status?.initialized !== false ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <CheckCircle className="w-10 h-10 text-green-400 mb-3" />
              <p className="text-sm text-gray-500 dark:text-gray-300">{t('git.noChanges')}</p>
            </div>
          ) : (
            <>
              <GitFileList
                title={t('git.stagedChanges')}
                files={staged}
                type="staged"
                onUnstageAll={() => unstageFiles(projectSlug, staged.map((f) => f.path))}
                onUnstageFile={(path) => unstageFiles(projectSlug, [path])}
                onFileClick={openDiffPanel}
                isLoading={isLoading}
              />
              <GitFileList
                title={t('git.changes')}
                files={unstaged}
                type="unstaged"
                onStageAll={() => stageFiles(projectSlug, unstaged.map((f) => f.path))}
                onStageFile={(path) => stageFiles(projectSlug, [path])}
                onFileClick={openDiffPanel}
                isLoading={isLoading}
              />
              <GitFileList
                title={t('git.untracked')}
                files={untracked}
                type="untracked"
                onStageAll={() => stageFiles(projectSlug, untracked)}
                onStageFile={(path) => stageFiles(projectSlug, [path])}
                onFileClick={openDiffPanel}
                isLoading={isLoading}
              />
            </>
          )}

          {/* Commit area */}
          <div className="border border-gray-300 dark:border-surface-line rounded-lg p-3 space-y-2">
            <textarea
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder={t('git.commitPlaceholder')}
              rows={3}
              className="w-full text-sm bg-transparent border border-gray-300 dark:border-surface-line rounded-lg px-3 py-2 text-gray-700 dark:text-gray-200 placeholder-gray-400 resize-none focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button
              type="button"
              onClick={handleCommit}
              disabled={commitDisabled}
              className="w-full px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {isLoading && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{t('git.commit')}</span>
            </button>
          </div>

          {/* History section */}
          <div>
            <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">{t('git.commitHistory')}</h3>
            {commits.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">{t('git.noCommitHistory')}</p>
            ) : (
              <ul className="space-y-1">
                {commits.map((c) => (
                  <li
                    key={c.hash}
                    className="flex items-start gap-2 px-3 py-2 rounded-lg hover:bg-gray-50 dark:hover:bg-surface-raised/30"
                  >
                    <span className="text-xs font-mono text-blue-500 dark:text-blue-400 pt-0.5 flex-shrink-0">
                      {c.hash.slice(0, 7)}
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-gray-700 dark:text-gray-200 truncate">{c.message}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        {c.author} · {formatRelativeDate(c.date, t)}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Branch checkout confirmation */}
      <ConfirmModal
        isOpen={pendingCheckout !== null}
        title={t('git.switchBranchTitle')}
        message={t('git.switchBranchMessage')}
        confirmText={t('git.switchButton')}
        cancelText={t('button.cancel')}
        variant="danger"
        onConfirm={() => {
          if (pendingCheckout && projectSlug) {
            checkoutAction(projectSlug, pendingCheckout);
          }
          setPendingCheckout(null);
        }}
        onCancel={() => setPendingCheckout(null)}
      />

      {/* Diff viewer slide panel */}
      {panelVisible && (
        <>
          {/* Backdrop */}
          <div
            className={`fixed inset-0 bg-black/30 transition-opacity duration-300 z-40 ${
              panelAnimating ? 'opacity-100' : 'opacity-0'
            }`}
            onClick={closeDiffPanel}
          />
          {/* Panel */}
          <div
            className={`fixed top-0 right-0 h-full w-[600px] max-w-[80vw] bg-white dark:bg-surface-page shadow-xl z-50 transition-transform duration-300 ease-in-out flex flex-col ${
              panelAnimating ? 'translate-x-0' : 'translate-x-full'
            }`}
          >
            {/* Panel header */}
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-gray-300 dark:border-surface-line">
              <span className="text-sm font-mono text-gray-700 dark:text-gray-200 truncate flex-1 min-w-0">
                {selectedFile?.path}
              </span>
              {!diffIsBinary && !diffTooLarge && (
                <div
                  role="group"
                  aria-label={t('diff.layoutGroup', 'Diff layout')}
                  className="flex items-center rounded border border-gray-300 dark:border-surface-line overflow-hidden shrink-0"
                >
                  <button
                    type="button"
                    onClick={() => changeDiffLayout('inline')}
                    aria-pressed={diffLayout === 'inline'}
                    aria-label={t('diff.switchToInline')}
                    title={t('diff.switchToInline')}
                    className={`p-1 ${
                      diffLayout === 'inline'
                        ? 'bg-gray-200 dark:bg-surface-subtle text-gray-700 dark:text-gray-100'
                        : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                    }`}
                  >
                    <AlignJustify className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => changeDiffLayout('side-by-side')}
                    aria-pressed={diffLayout === 'side-by-side'}
                    aria-label={t('diff.switchToSideBySide')}
                    title={t('diff.switchToSideBySide')}
                    className={`p-1 ${
                      diffLayout === 'side-by-side'
                        ? 'bg-gray-200 dark:bg-surface-subtle text-gray-700 dark:text-gray-100'
                        : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-surface-subtle'
                    }`}
                  >
                    <Columns2 className="w-4 h-4" />
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={closeDiffPanel}
                aria-label={t('diff.closeDiffViewer')}
                className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle shrink-0"
              >
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>
            {/* Panel content */}
            <div className="flex-1 min-h-0 overflow-hidden">
              {diffLoading ? (
                <div className="flex items-center gap-2 justify-center h-full text-sm text-gray-500 dark:text-gray-300">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{t('loadingStatus')}</span>
                </div>
              ) : diffIsBinary ? (
                <div
                  data-testid="git-diff-binary-notice"
                  className="flex flex-col items-center justify-center h-full gap-2 text-sm text-gray-500 dark:text-gray-300"
                >
                  <span className="font-medium">{t('git.binaryFileDiffers')}</span>
                  <span className="text-xs text-gray-400 dark:text-gray-500 break-all text-center">
                    {selectedFile?.path}
                  </span>
                </div>
              ) : diffTooLarge ? (
                <div
                  data-testid="git-diff-too-large-notice"
                  className="flex flex-col items-center justify-center h-full gap-2 text-sm text-gray-500 dark:text-gray-300"
                >
                  <span className="font-medium">{t('git.diffTooLarge')}</span>
                  <span className="text-xs text-gray-400 dark:text-gray-500 break-all text-center">
                    {selectedFile?.path}
                  </span>
                </div>
              ) : (
                <LazyDiffViewer
                  filePath={selectedFile?.path ?? ''}
                  original={diffBefore}
                  modified={diffAfter}
                  layout={diffLayout}
                  responsiveLayout={false}
                />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function formatRelativeDate(dateStr: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  const diffHour = Math.floor(diffMs / 3_600_000);
  const diffDay = Math.floor(diffMs / 86_400_000);

  if (diffMin < 1) return t('git.justNow');
  if (diffMin < 60) return t('git.minutesAgo', { count: diffMin });
  if (diffHour < 24) return t('git.hoursAgo', { count: diffHour });
  if (diffDay < 30) return t('git.daysAgo', { count: diffDay });
  return formatDate(date);
}
