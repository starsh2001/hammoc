/**
 * ProjectBoardPage - Board tab main page with kanban/list views
 * [Source: Story 21.2 - Task 5, Story 21.3 - Task 5]
 */

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { LayoutList, Kanban, Plus, RefreshCw, AlertCircle, Settings, Minus, ArrowUpDown, Columns3, Tags } from 'lucide-react';
import type { BoardCardActionId, BoardItem, BoardSortMode, CreateIssueRequest, GrovespecAnyStatusResponse, UpdateIssueRequest } from '@hammoc/shared';
import { BOARD_SORT_MODES, boardCardActionPlan, boardCardActionsFor, isGrovespecV2 } from '@hammoc/shared';
import { useBoard } from '../hooks/useBoard';
import { useIsMobile } from '../hooks/useIsMobile';
import { useMethodologyStatus } from '../hooks/useMethodologyStatus';
import { useFileStore } from '../stores/fileStore';
import { useProjectStore } from '../stores/projectStore';
import { KanbanBoard } from '../components/board/KanbanBoard';
import { MobileKanbanBoard } from '../components/board/MobileKanbanBoard';
import { BoardListView } from '../components/board/BoardListView';
import { IssueFormDialog } from '../components/board/IssueFormDialog';
import { IssueEditDialog } from '../components/board/IssueEditDialog';
import { EpicStoriesDialog } from '../components/board/EpicStoriesDialog';
import { BoardConfigDialog } from '../components/board/BoardConfigDialog';
import { WeavedocItemDialog } from '../components/board/WeavedocItemDialog';
import { boardApi } from '../services/api/board.js';
import { startSessionWithPrompt } from '../utils/startSessionWithPrompt';
import { workflowCardAction } from '../components/board/constants';
import { buildGrovespecLinkIndex, resolveIssueLinks } from '../utils/grovespecIssueLink';
import {
  MethodologyEngineSelect,
  useMethodologyEngineChoice,
} from '../components/overview/MethodologyEngineSelect.js';

/**
 * The board route keeps one element across projects, so the view is keyed by
 * project: page state (the legacy-issue count, an open dialog, the mobile
 * column) belongs to one project and starts over on the next.
 */
export function ProjectBoardPage() {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  return <ProjectBoardView key={projectSlug ?? ''} />;
}

/** Upload files one by one; an individual failure never blocks the rest. Returns the failed names. */
async function uploadAttachments(projectSlug: string, issueId: string, files: File[]): Promise<string[]> {
  const failed: string[] = [];
  for (const file of files) {
    try {
      await boardApi.uploadAttachment(projectSlug, issueId, file);
    } catch {
      failed.push(file.name);
    }
  }
  return failed;
}

function ProjectBoardView() {
  const { t } = useTranslation('board');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const navigate = useNavigate();
  // Promote targets (story/epic) are BMad artifacts — a methodology defines its
  // own promotion or has none, so non-BMad projects get no promote menu.
  const methodology = useProjectStore(
    (s) => s.projects.find((p) => p.projectSlug === projectSlug)?.methodology,
  );
  const isGrovespec = methodology === 'grovespec';
  // Story BS-42: GroveSpec boards read node state for linked issues — once on
  // entry plus the hook's push refetches, no polling. Other boards pass no
  // slug, so they issue no request at all.
  const grovespecStatus = useMethodologyStatus(isGrovespec ? projectSlug : undefined);
  // Loading, a failed fetch (even with a cached payload), or an envelope for a
  // different methodology all mean "unknown" — never done, never not-done.
  const grovespecLinkIndex = useMemo(
    () =>
      isGrovespec && !grovespecStatus.error && grovespecStatus.methodology === 'grovespec'
        ? buildGrovespecLinkIndex(grovespecStatus.status as GrovespecAnyStatusResponse | null)
        : null,
    [isGrovespec, grovespecStatus.error, grovespecStatus.methodology, grovespecStatus.status],
  );
  // Story BS-56: a GroveSpec 1.0 board has work packages — the category view gives them columns.
  const grovespecV2 =
    isGrovespec &&
    !grovespecStatus.error &&
    grovespecStatus.methodology === 'grovespec' &&
    grovespecStatus.status !== null &&
    grovespecStatus.status !== undefined &&
    isGrovespecV2(grovespecStatus.status as GrovespecAnyStatusResponse);
  const {
    items,
    viewMode,
    grouping,
    setGrouping,
    viewConfig,
    closedByColumn,
    visibleColumns,
    sortMode,
    isLoading,
    hasBoard,
    error,
    storyScanError,
    packageScanFailed,
    weavedocScanError,
    weavedocConflictsUnknown,
    itemsByColumn,
    boardConfig,
    setViewMode,
    setVisibleColumns,
    setSortMode,
    reorderCard,
    createIssue,
    updateBoardConfig,
    resetBoardConfig,
    refresh,
  } = useBoard(projectSlug, { methodology, grovespecV2 });
  const isMobile = useIsMobile();
  // Story BS-36: every session-starting card action dispatches with the run
  // engine picked in the selector under the toolbar — the same per-project,
  // device-local pick the overview dashboard uses. undefined = omit the
  // provider so the server resolves its default-engine chain.
  const engineState = useMethodologyEngineChoice(projectSlug ?? '');
  const { engine } = engineState;
  const getGrovespecLinks = useCallback(
    (item: BoardItem) => resolveIssueLinks(item.linkedGrovespecNodes, grovespecLinkIndex),
    [grovespecLinkIndex],
  );
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingIssue, setEditingIssue] = useState<BoardItem | null>(null);
  const [epicDialogData, setEpicDialogData] = useState<{ epic: BoardItem; stories: BoardItem[] } | null>(null);
  // Story BS-57: the WeaveDoc card whose processing dialog is open.
  const [weavedocItem, setWeavedocItem] = useState<BoardItem | null>(null);
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  const [legacyCount, setLegacyCount] = useState(0);
  const [isMigrating, setIsMigrating] = useState(false);

  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (projectSlug) {
      boardApi.legacyIssueCount(projectSlug).then((r) => setLegacyCount(r.count)).catch(() => {});
    }
  }, [projectSlug]);

  const handleMigrateIssues = useCallback(async () => {
    if (!projectSlug || isMigrating) return;
    setIsMigrating(true);
    try {
      await boardApi.migrateIssues(projectSlug);
      setLegacyCount(0);
      refresh();
    } catch {
      setActionErrorWithClear(t('errors.migrationFailed'));
    } finally {
      setIsMigrating(false);
    }
  }, [projectSlug, isMigrating, refresh]);

  const setActionErrorWithClear = useCallback((msg: string) => {
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    setActionError(msg);
    errorTimerRef.current = setTimeout(() => setActionError(null), 5000);
  }, []);

  const reportUploadFailures = useCallback((failed: string[]) => {
    if (failed.length > 0) {
      setActionErrorWithClear(t('errors.attachmentUploadFailed', { count: failed.length, names: failed.join(', ') }));
    }
  }, [setActionErrorWithClear, t]);

  const handleCreateIssue = async (data: CreateIssueRequest, files?: File[]) => {
    const item = await createIssue(data);
    if (item && files && files.length > 0 && projectSlug) {
      // Individual upload failures don't block issue creation — but they are reported.
      const failed = await uploadAttachments(projectSlug, item.id, files);
      await refresh();
      reportUploadFailures(failed);
    }
  };

  // Story 61.3: every session-starting card action runs the shared plan — the status it sets
  // first (a failed change sends nothing) and the first message, the same the board tools send.
  const runCardAction = useCallback(async (item: BoardItem, action: BoardCardActionId) => {
    if (!projectSlug) return;
    const plan = boardCardActionPlan(item, action);
    if (!plan) return;
    if (plan.statusChange) {
      try {
        if (item.type === 'story') {
          await boardApi.updateStoryStatus(projectSlug, item.id, plan.statusChange);
        } else {
          await boardApi.updateIssue(projectSlug, item.id, { status: plan.statusChange });
        }
      } catch {
        setActionErrorWithClear(t(action === 'promote-to-story' || action === 'promote-to-epic' ? 'errors.promoteFailed' : 'errors.updateStatusFailed'));
        return;
      }
    }
    const sessionId = startSessionWithPrompt({ projectSlug, prompt: plan.message, engine });
    navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
  }, [projectSlug, engine, navigate, t, setActionErrorWithClear]);

  const cardAction = (action: BoardCardActionId) => (item: BoardItem) => {
    void runCardAction(item, action);
  };

  // The badge-driven workflow item runs the card's workflow action (resume / start dev,
  // complete, apply QA fixes, QA review, a draft's validate-only).
  const handleWorkflowAction = (item: BoardItem) => {
    const action = workflowCardAction(boardCardActionsFor(item, { methodology }));
    if (action) void runCardAction(item, action);
  };

  // Edit issue
  const handleEditIssue = useCallback((item: BoardItem) => {
    setEditingIssue(item);
  }, []);

  // Save → upload the added attachments → refresh → close: the board re-reads
  // the issue only after its attachments are on the server.
  const handleEditSubmit = useCallback(async (issueId: string, data: UpdateIssueRequest, files: File[] = []) => {
    if (!projectSlug) return;
    try {
      await boardApi.updateIssue(projectSlug, issueId, data);
    } catch {
      setActionErrorWithClear(t('errors.editFailed'));
      throw new Error('update failed');
    }
    const failed = files.length > 0 ? await uploadAttachments(projectSlug, issueId, files) : [];
    await refresh();
    setEditingIssue(null);
    reportUploadFailures(failed);
  }, [projectSlug, refresh, setActionErrorWithClear, reportUploadFailures, t]);

  // Close issue
  const handleCloseIssue = useCallback(async (item: BoardItem) => {
    if (!projectSlug) return;
    try {
      await boardApi.updateIssue(projectSlug, item.id, { status: 'Closed' });
      await refresh();
    } catch {
      setActionErrorWithClear(t('errors.closeFailed'));
    }
  }, [projectSlug, refresh, setActionErrorWithClear]);

  // Re-open a closed issue
  const handleReopenIssue = useCallback(async (item: BoardItem) => {
    if (!projectSlug) return;
    try {
      await boardApi.updateIssue(projectSlug, item.id, { status: 'Open' });
      await refresh();
    } catch {
      setActionErrorWithClear(t('errors.reopenFailed'));
    }
  }, [projectSlug, refresh, setActionErrorWithClear]);

  // Change issue/story status (In Progress → Ready for Review, Ready for Done → Done, etc.)
  const handleIssueStatusChange = useCallback(async (item: BoardItem, status: string) => {
    if (!projectSlug) return;
    try {
      if (item.type === 'story') {
        await boardApi.updateStoryStatus(projectSlug, item.id, status);
      } else {
        await boardApi.updateIssue(projectSlug, item.id, { status });
      }
      await refresh();
    } catch {
      setActionErrorWithClear(t('errors.updateStatusFailed'));
    }
  }, [projectSlug, refresh, setActionErrorWithClear]);

  // Delete issue
  const handleDeleteIssue = useCallback(async (item: BoardItem) => {
    if (!projectSlug) return;
    if (!window.confirm(t('issue.deleteConfirm', { title: item.title }))) return;
    try {
      await boardApi.deleteIssue(projectSlug, item.id);
      await refresh();
    } catch {
      setActionErrorWithClear(t('errors.deleteFailed'));
    }
  }, [projectSlug, refresh, setActionErrorWithClear]);

  // View epic stories — or a GroveSpec work package's works, which its card carries (Story BS-55)
  const handleViewEpicStories = useCallback((item: BoardItem) => {
    if (item.type === 'package') {
      const works = (item.works ?? []).map((w): BoardItem => ({ id: w.id, type: 'work', title: w.title, status: w.status }));
      setEpicDialogData({ epic: item, stories: works });
      return;
    }
    // Every item, not the columns on screen: the category view folds done stories away (Story BS-56).
    const epicStories = items.filter(
      (i) => i.type === 'story' && i.epicNumber === item.epicNumber,
    );
    setEpicDialogData({ epic: item, stories: epicStories });
  }, [items]);

  // Card click: issues open edit dialog, epics and packages their list, stories and works their file,
  // a WeaveDoc item its processing dialog (Story BS-57)
  const handleCardClick = useCallback((item: BoardItem) => {
    if (item.type === 'issue') {
      setEditingIssue(item);
      return;
    }
    if (item.type === 'weavedoc') {
      setWeavedocItem(item);
      return;
    }
    if (item.type === 'epic' || item.type === 'package') {
      handleViewEpicStories(item);
      return;
    }
    if (!projectSlug || !item.filePath) return;
    useFileStore.getState().openFileInEditor(projectSlug, item.filePath);
  }, [projectSlug, handleViewEpicStories]);

  // Card action callbacks
  const cardCallbacks = {
    onQuickFix: cardAction('quick-fix'),
    onPromote:
      methodology === 'bmad'
        ? (item: BoardItem, targetType: 'story' | 'epic') =>
            void runCardAction(item, targetType === 'story' ? 'promote-to-story' : 'promote-to-epic')
        : undefined,
    onGrovespecIssue: isGrovespec ? cardAction('grovespec-work') : undefined,
    getGrovespecLinks,
    onOpenWeavedocLedger: (item: BoardItem) => {
      if (projectSlug && item.weavedoc) void useFileStore.getState().openFileInEditor(projectSlug, item.weavedoc.file);
    },
    onEdit: handleEditIssue,
    onClose: handleCloseIssue,
    onReopen: handleReopenIssue,
    onDelete: handleDeleteIssue,
    onWorkflowAction: handleWorkflowAction,
    onValidateAndFixAction: cardAction('validate-and-fix'),
    onValidateOnlyAction: cardAction('validate-only'),
    onViewEpicStories: handleViewEpicStories,
    onCreateNextStory: cardAction('create-next-story'),
    onRequestQAReview: cardAction('qa-review'),
    onIssueStatusChange: handleIssueStatusChange,
    onCommitAndComplete: cardAction('commit-and-done'),
    onCardClick: handleCardClick,
  };

  // Loading skeleton — only until this project's board first arrives; later
  // refreshes keep the board (and any open dialog) on screen.
  if (isLoading && !hasBoard) {
    return (
      <div className="p-4 h-full flex flex-col animate-pulse">
        {/* Toolbar skeleton: view toggle buttons + settings + add button */}
        <div className="flex items-center justify-between mb-4 flex-shrink-0">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 bg-gray-200 dark:bg-surface-subtle rounded-lg" />
            <div className="w-9 h-9 bg-gray-200 dark:bg-surface-subtle rounded-lg" />
          </div>
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 bg-gray-200 dark:bg-surface-subtle rounded-lg" />
            <div className="h-8 w-20 bg-blue-200 dark:bg-blue-900/30 rounded-lg" />
          </div>
        </div>

        {/* Kanban columns skeleton */}
        <div className="flex-1 flex gap-4 overflow-hidden">
          {Array.from({ length: isMobile ? 1 : 4 }).map((_, i) => (
            <div key={i} className="flex-shrink-0 w-72 space-y-3">
              {/* Column header */}
              <div className="flex items-center gap-2 p-2">
                <div className="w-3 h-3 rounded-full bg-gray-300 dark:bg-gray-600" />
                <div className="h-4 w-20 bg-gray-200 dark:bg-surface-subtle rounded" />
                <div className="h-4 w-6 bg-gray-200 dark:bg-surface-subtle rounded-full" />
              </div>
              {/* Cards */}
              {Array.from({ length: 2 }).map((_, j) => (
                <div
                  key={j}
                  className="p-3 bg-gray-50 dark:bg-surface-raised rounded-lg border border-gray-300 dark:border-surface-line space-y-2"
                >
                  <div className="h-4 w-3/4 bg-gray-200 dark:bg-surface-subtle rounded" />
                  <div className="flex items-center gap-2">
                    <div className="h-3 w-12 bg-gray-200 dark:bg-surface-subtle rounded-full" />
                    <div className="h-3 w-16 bg-gray-200 dark:bg-surface-subtle rounded" />
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Error state
  if (error && !hasBoard) {
    return (
      <div className="p-4 flex flex-col items-center justify-center min-h-[300px] text-center">
        <AlertCircle className="w-12 h-12 text-red-400 mb-4" />
        <p className="text-red-600 dark:text-red-400 mb-4">{error}</p>
        <button
          onClick={refresh}
          className="px-4 py-2 bg-blue-500 hover:bg-blue-600 text-white rounded-lg flex items-center gap-2 transition-colors"
        >
          <RefreshCw className="w-4 h-4" />
          {t('common:button.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="p-4 h-full flex flex-col">
      {/* Toolbar — wraps on a narrow screen so the page never scrolls sideways */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4 flex-shrink-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <button
            onClick={() => setViewMode('kanban')}
            className={`p-2 rounded-lg transition-colors ${
              viewMode === 'kanban'
                ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle'
            }`}
            aria-label={t('view.kanban')}
            aria-pressed={viewMode === 'kanban'}
          >
            <Kanban className="w-5 h-5" />
          </button>
          <button
            onClick={() => setViewMode('list')}
            className={`p-2 rounded-lg transition-colors ${
              viewMode === 'list'
                ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle'
            }`}
            aria-label={t('view.list')}
            aria-pressed={viewMode === 'list'}
          >
            <LayoutList className="w-5 h-5" />
          </button>

          {/* Grouping: status columns or category columns (Story BS-56) */}
          <div
            role="group"
            aria-label={t('grouping.label')}
            className="flex items-center gap-1 ml-2 border-l border-gray-300 dark:border-surface-line pl-2"
          >
            {(['status', 'category'] as const).map((g) => {
              const Icon = g === 'status' ? Columns3 : Tags;
              return (
                <button
                  key={g}
                  onClick={() => setGrouping(g)}
                  className={`p-2 rounded-lg transition-colors ${
                    grouping === g
                      ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                      : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle'
                  }`}
                  aria-label={t(`grouping.${g}`)}
                  title={t(`grouping.${g}`)}
                  aria-pressed={grouping === g}
                  data-testid={`board-grouping-${g}`}
                >
                  <Icon className="w-5 h-5" />
                </button>
              );
            })}
          </div>

          {/* Visible columns stepper (kanban mode only) */}
          {viewMode === 'kanban' && !isMobile && (
            <div className="flex items-center gap-1 ml-2 border-l border-gray-300 dark:border-surface-line pl-2">
              <button
                onClick={() => setVisibleColumns(visibleColumns - 1)}
                disabled={visibleColumns <= 2}
                className="p-1 rounded text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                aria-label={t('view.lessColumns')}
              >
                <Minus className="w-4 h-4" />
              </button>
              <span className="text-xs font-medium text-gray-600 dark:text-gray-300 min-w-[1.5rem] text-center tabular-nums">
                {visibleColumns}
              </span>
              <button
                onClick={() => setVisibleColumns(visibleColumns + 1)}
                disabled={visibleColumns >= viewConfig.columns.length}
                className="p-1 rounded text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                aria-label={t('view.moreColumns')}
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Sort mode selector (applies to every view) */}
          <div className="flex items-center gap-1.5 ml-2 border-l border-gray-300 dark:border-surface-line pl-2">
            <ArrowUpDown className="w-4 h-4 text-gray-500 dark:text-gray-300 flex-shrink-0" />
            <select
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as BoardSortMode)}
              aria-label={t('sort.label')}
              className="text-sm py-1 pl-1 pr-6 rounded border border-transparent hover:border-gray-300 dark:hover:border-surface-line-strong bg-transparent dark:bg-transparent text-gray-600 dark:text-gray-300 focus:ring-2 focus:ring-blue-500 focus:border-transparent cursor-pointer [&>option]:bg-white dark:[&>option]:bg-surface-subtle"
            >
              {BOARD_SORT_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {t(`sort.${mode}`)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-2 ml-auto">
          <button
            onClick={() => setIsConfigOpen(true)}
            className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-surface-subtle transition-colors"
            aria-label={t('config.title')}
          >
            <Settings className="w-5 h-5" />
          </button>
          <button
            onClick={() => setIsFormOpen(true)}
            className="px-3 py-1.5 bg-blue-500 hover:bg-blue-600 text-white rounded-lg flex items-center gap-1.5 text-sm whitespace-nowrap transition-colors"
            aria-label={t('issue.add')}
          >
            <Plus className="w-4 h-4" />
            {!isMobile && <span>{t('issue.add')}</span>}
          </button>
        </div>
      </div>

      {/* Run-engine selector — shared with the overview dashboard (Story BS-36) */}
      <div className="mb-4 flex-shrink-0">
        <MethodologyEngineSelect state={engineState} />
      </div>

      {/* Legacy issue migration banner */}
      {legacyCount > 0 && (
        <div className="mb-4 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-700 dark:text-amber-400 text-sm flex items-center justify-between">
          <span>{t('migration.legacyIssues', { count: legacyCount })}</span>
          <button
            onClick={handleMigrateIssues}
            disabled={isMigrating}
            className="px-3 py-1 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white rounded text-xs font-medium transition-colors"
          >
            {isMigrating ? t('migration.migrating') : t('migration.migrate')}
          </button>
        </div>
      )}

      {/* Story side unreadable — the issues are still shown (RU-09.1.2 v2 #32) */}
      {storyScanError && (
        <div
          data-testid="board-story-scan-error"
          className="mb-4 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-700 dark:text-amber-400 text-sm flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span className="min-w-0 break-words">{t('storyScanError', { code: storyScanError })}</span>
        </div>
      )}

      {/* GroveSpec 1.0 work packages unreadable — the issues are still shown (Story BS-55) */}
      {packageScanFailed && (
        <div
          data-testid="board-package-scan-error"
          className="mb-4 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-700 dark:text-amber-400 text-sm flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span className="min-w-0 break-words">{t('packageScanError')}</span>
        </div>
      )}

      {/* WeaveDoc items unreadable — the issues are still shown (Story BS-57) */}
      {weavedocScanError && (
        <div
          data-testid="board-weavedoc-scan-error"
          className="mb-4 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-700 dark:text-amber-400 text-sm flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span className="min-w-0 break-words">{t('weavedoc.scanError', { message: weavedocScanError })}</span>
        </div>
      )}

      {/* conflicts.json unread — no conflict cards means UNKNOWN, not none (Epic 45 fail-closed) */}
      {weavedocConflictsUnknown && (
        <div
          data-testid="board-weavedoc-conflicts-unknown"
          className="mb-4 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-700 dark:text-amber-400 text-sm flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span className="min-w-0 break-words">{t('weavedoc.conflictsUnknown')}</span>
        </div>
      )}

      {/* Error banner (when items exist but refresh fails) */}
      {(error || actionError) && (
        <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-red-600 dark:text-red-400 text-sm flex items-center gap-2">
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span>{actionError || error}</span>
        </div>
      )}

      {/* Board content */}
      <div className="flex-1 min-h-0">
        {viewMode === 'kanban' ? (
          isMobile ? (
            <MobileKanbanBoard
              itemsByColumn={itemsByColumn}
              boardConfig={viewConfig}
              closedByColumn={closedByColumn}
              {...cardCallbacks}
            />
          ) : (
            <KanbanBoard
              itemsByColumn={itemsByColumn}
              boardConfig={viewConfig}
              visibleColumns={visibleColumns}
              onReorder={sortMode === 'custom' ? reorderCard : undefined}
              closedByColumn={closedByColumn}
              {...cardCallbacks}
            />
          )
        ) : (
          <BoardListView
            itemsByColumn={itemsByColumn}
            boardConfig={viewConfig}
            isMobile={isMobile}
            closedByColumn={closedByColumn}
            {...cardCallbacks}
          />
        )}
      </div>

      <IssueFormDialog
        open={isFormOpen}
        onClose={() => setIsFormOpen(false)}
        onSubmit={handleCreateIssue}
      />

      <IssueEditDialog
        open={!!editingIssue}
        issue={editingIssue}
        projectSlug={projectSlug}
        linkStatus={editingIssue ? getGrovespecLinks(editingIssue) : undefined}
        onClose={() => setEditingIssue(null)}
        onSubmit={handleEditSubmit}
        onAttachmentsChange={refresh}
      />

      <EpicStoriesDialog
        open={!!epicDialogData}
        epic={epicDialogData?.epic ?? null}
        stories={epicDialogData?.stories ?? []}
        onClose={() => setEpicDialogData(null)}
        onOpenFile={
          projectSlug && epicDialogData?.epic.type === 'package' && epicDialogData.epic.filePath
            ? () => {
                const file = epicDialogData.epic.filePath!;
                setEpicDialogData(null);
                void useFileStore.getState().openFileInEditor(projectSlug, file);
              }
            : undefined
        }
      />

      <WeavedocItemDialog
        item={weavedocItem}
        projectSlug={projectSlug}
        engine={engine}
        onClose={() => setWeavedocItem(null)}
      />

      <BoardConfigDialog
        open={isConfigOpen}
        config={boardConfig}
        onClose={() => setIsConfigOpen(false)}
        onSave={async (config) => {
          await updateBoardConfig(config);
          setIsConfigOpen(false);
        }}
        onReset={async () => {
          await resetBoardConfig();
          setIsConfigOpen(false);
        }}
      />
    </div>
  );
}
