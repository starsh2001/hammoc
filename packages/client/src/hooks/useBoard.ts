/**
 * useBoard - Board data hook with auto-fetch and grouped items
 * [Source: Story 21.2 - Task 3]
 */

import { useEffect, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  BoardCategoryId,
  BoardColumnConfig,
  BoardConfig,
  BoardGrouping,
  BoardItem,
  BoardSortMode,
  CreateIssueRequest,
  UpdateIssueRequest,
} from '@hammoc/shared';
import { boardCategoryColumnId, boardCategoryIds, boardCategoryOf, defaultBoardGrouping } from '@hammoc/shared';
import { useBoardStore } from '../stores/boardStore';
import { resolveBadge } from '../components/board/constants';
import { projectsApi } from '../services/api/projects';

interface UseBoardOptions {
  /** The project's methodology — its category columns and its default grouping (Story BS-56). */
  methodology?: string | null;
  /** The GroveSpec status says format 2 (GroveSpec 1.0): its board has work packages. */
  grovespecV2?: boolean;
}

interface UseBoardReturn {
  items: BoardItem[];
  /** The saved status board (columns and badge mapping) — what the board settings edit. */
  boardConfig: BoardConfig;
  /** The columns on screen: the status columns, or the category columns (Story BS-56). */
  viewConfig: BoardConfig;
  grouping: BoardGrouping;
  /**
   * Category view only: each column's closed items (the ones the status view puts in Close),
   * folded under the column. Undefined in the status view, which has a Close column of its own.
   */
  closedByColumn?: Record<string, BoardItem[]>;
  viewMode: 'kanban' | 'list';
  visibleColumns: number;
  sortMode: BoardSortMode;
  isLoading: boolean;
  /** This project's board has arrived at least once (refreshes keep it on screen). */
  hasBoard: boolean;
  error: string | null;
  /** The story side could not be read (scan error code) — only the issues are shown. */
  storyScanError: string | null;
  /** A GroveSpec 1.0 project's work packages could not be read (Story BS-55). */
  packageScanFailed: boolean;
  /** A WeaveDoc project's items could not be read — why (Story BS-57). */
  weavedocScanError: string | null;
  /** A WeaveDoc mine's conflict count is unknown, not zero (Story BS-57). */
  weavedocConflictsUnknown: boolean;
  itemsByColumn: Record<string, BoardItem[]>;
  setViewMode: (mode: 'kanban' | 'list') => void;
  setGrouping: (grouping: BoardGrouping) => void;
  setVisibleColumns: (count: number) => void;
  setSortMode: (mode: BoardSortMode) => void;
  reorderCard: (columnId: string, fromIndex: number, toIndex: number) => void;
  createIssue: (data: CreateIssueRequest) => Promise<BoardItem | undefined>;
  updateIssue: (issueId: string, data: UpdateIssueRequest) => Promise<void>;
  deleteIssue: (issueId: string) => Promise<void>;
  updateBoardConfig: (config: BoardConfig) => Promise<void>;
  resetBoardConfig: () => Promise<void>;
  refresh: () => Promise<void>;
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const UNRANKED_SEVERITY = 4;

const byUpdatedDesc = (a: BoardItem, b: BoardItem) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

/**
 * Order one column's cards for the given sort mode.
 * Custom mode replays the saved arrangement; cards the arrangement has never
 * seen (created after the last drag) surface at the top, newest first, and
 * stale saved ids simply match nothing. Exported for tests.
 */
export function sortColumnItems(
  items: BoardItem[],
  mode: BoardSortMode,
  savedOrder?: string[],
): BoardItem[] {
  switch (mode) {
    case 'severity':
      return [...items].sort(
        (a, b) =>
          (SEVERITY_RANK[a.severity ?? ''] ?? UNRANKED_SEVERITY) -
            (SEVERITY_RANK[b.severity ?? ''] ?? UNRANKED_SEVERITY) || byUpdatedDesc(a, b),
      );
    case 'updated-asc':
      return [...items].sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
    case 'custom': {
      if (!savedOrder || savedOrder.length === 0) return [...items].sort(byUpdatedDesc);
      const position = new Map(savedOrder.map((id, index) => [id, index]));
      const known: BoardItem[] = [];
      const unknown: BoardItem[] = [];
      for (const item of items) {
        (position.has(item.id) ? known : unknown).push(item);
      }
      known.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
      unknown.sort(byUpdatedDesc);
      return [...unknown, ...known];
    }
    case 'updated-desc':
    default:
      return [...items].sort(byUpdatedDesc);
  }
}

/** The status column a closed item sits in — required, so every board has it. */
const CLOSE_COLUMN_ID = 'Close';

const CATEGORY_COLORS: Record<BoardCategoryId, string> = {
  epic: 'border-t-purple-400',
  story: 'border-t-blue-400',
  package: 'border-t-purple-400',
  work: 'border-t-blue-400',
  // WeaveDoc items (Story BS-57) — the conflict, which blocks shipping, in red.
  conflict: 'border-t-rose-500',
  question: 'border-t-sky-400',
  gap: 'border-t-amber-400',
  humanQueue: 'border-t-indigo-400',
  bug: 'border-t-red-400',
  improvement: 'border-t-teal-400',
  issue: 'border-t-gray-400',
  other: 'border-t-orange-400',
};

/** The status column an item sits in: its badge's column, else the first column. Exported for tests. */
export function statusColumnOf(item: BoardItem, config: BoardConfig): string | undefined {
  const columnId = config.badgeToColumn[resolveBadge(item).id];
  return columnId !== undefined && config.columns.some((c) => c.id === columnId) ? columnId : config.columns[0]?.id;
}

export function useBoard(projectSlug: string | undefined, options: UseBoardOptions = {}): UseBoardReturn {
  const { t } = useTranslation('board');
  const { methodology, grovespecV2 = false } = options;
  const items = useBoardStore((s) => s.items);
  const boardConfig = useBoardStore((s) => s.boardConfig);
  const viewMode = useBoardStore((s) => s.viewMode);
  const visibleColumns = useBoardStore((s) => s.visibleColumns);
  const sortMode = useBoardStore((s) => s.sortMode);
  const cardOrder = useBoardStore((s) => s.cardOrder);
  const isLoading = useBoardStore((s) => s.isLoading);
  const loadedSlug = useBoardStore((s) => s.loadedSlug);
  const error = useBoardStore((s) => s.error);
  const storyScanError = useBoardStore((s) => s.storyScanError);
  const packageScanFailed = useBoardStore((s) => s.packageScanFailed);
  const weavedocScanError = useBoardStore((s) => s.weavedocScanError);
  const weavedocConflictsUnknown = useBoardStore((s) => s.weavedocConflictsUnknown);
  const groupingByProject = useBoardStore((s) => s.groupingByProject);
  const storeSetGrouping = useBoardStore((s) => s.setGrouping);
  const fetchBoard = useBoardStore((s) => s.fetchBoard);
  const refreshBoard = useBoardStore((s) => s.refreshBoard);
  const setViewMode = useBoardStore((s) => s.setViewMode);
  const setVisibleColumns = useBoardStore((s) => s.setVisibleColumns);
  const setSortMode = useBoardStore((s) => s.setSortMode);
  const storeUpdateCardOrder = useBoardStore((s) => s.updateCardOrder);
  const setBoardConfig = useBoardStore((s) => s.setBoardConfig);
  const storeCreateIssue = useBoardStore((s) => s.createIssue);
  const storeUpdateIssue = useBoardStore((s) => s.updateIssue);
  const storeDeleteIssue = useBoardStore((s) => s.deleteIssue);

  useEffect(() => {
    if (projectSlug) {
      fetchBoard(projectSlug);
    }
  }, [projectSlug, fetchBoard]);

  const grouping: BoardGrouping =
    (projectSlug !== undefined ? groupingByProject[projectSlug] : undefined) ?? defaultBoardGrouping(methodology);

  const { viewConfig, itemsByColumn, closedByColumn } = useMemo(() => {
    if (grouping === 'status') {
      const grouped: Record<string, BoardItem[]> = {};
      for (const col of boardConfig.columns) grouped[col.id] = [];
      for (const item of items) {
        const columnId = statusColumnOf(item, boardConfig);
        if (columnId !== undefined) grouped[columnId].push(item);
      }
      for (const colId of Object.keys(grouped)) {
        grouped[colId] = sortColumnItems(grouped[colId], sortMode, cardOrder[colId]);
      }
      return { viewConfig: boardConfig, itemsByColumn: grouped, closedByColumn: undefined };
    }

    // Category view (Story BS-56): the columns come from the methodology, so an empty one stays.
    const grovespecPackages =
      grovespecV2 || packageScanFailed || items.some((i) => i.type === 'package' || i.type === 'work');
    const ids = boardCategoryIds({ methodology, grovespecPackages });
    const categoryOf = (item: BoardItem): BoardCategoryId => {
      const category = boardCategoryOf(item);
      return ids.includes(category) ? category : 'other';
    };
    if (items.some((i) => categoryOf(i) === 'other')) ids.push('other');
    const columns: BoardColumnConfig[] = ids.map((id) => ({
      id: boardCategoryColumnId(id),
      label: t(`category.${id}`),
      colorClass: CATEGORY_COLORS[id],
    }));
    const open: Record<string, BoardItem[]> = {};
    const closed: Record<string, BoardItem[]> = {};
    for (const col of columns) {
      open[col.id] = [];
      closed[col.id] = [];
    }
    for (const item of items) {
      const colId = boardCategoryColumnId(categoryOf(item));
      // Closed = what the status view would put in its Close column — the same judgment, not a second one.
      (statusColumnOf(item, boardConfig) === CLOSE_COLUMN_ID ? closed : open)[colId].push(item);
    }
    for (const col of columns) {
      open[col.id] = sortColumnItems(open[col.id], sortMode, cardOrder[col.id]);
      // The folded items are never dragged, so they have no saved order of their own.
      closed[col.id] = sortColumnItems(closed[col.id], sortMode === 'custom' ? 'updated-desc' : sortMode);
    }
    return {
      viewConfig: { columns, badgeToColumn: boardConfig.badgeToColumn },
      itemsByColumn: open,
      closedByColumn: closed,
    };
  }, [grouping, items, boardConfig, sortMode, cardOrder, methodology, grovespecV2, packageScanFailed, t]);

  const setGrouping = useCallback(
    (next: BoardGrouping) => {
      if (projectSlug) storeSetGrouping(projectSlug, next);
    },
    [projectSlug, storeSetGrouping],
  );

  // Persist a drag within one column: snapshot the rendered order, move the
  // card, and save the full id list — previously unsaved cards become pinned.
  const reorderCard = useCallback(
    (columnId: string, fromIndex: number, toIndex: number) => {
      if (!projectSlug || fromIndex === toIndex) return;
      const column = itemsByColumn[columnId];
      if (!column || fromIndex < 0 || fromIndex >= column.length) return;
      const ids = column.map((item) => item.id);
      const [moved] = ids.splice(fromIndex, 1);
      ids.splice(Math.max(0, Math.min(toIndex, ids.length)), 0, moved);
      void storeUpdateCardOrder(projectSlug, columnId, ids);
    },
    [projectSlug, itemsByColumn, storeUpdateCardOrder],
  );

  const createIssue = useCallback(
    async (data: CreateIssueRequest) => {
      if (projectSlug) return storeCreateIssue(projectSlug, data);
    },
    [projectSlug, storeCreateIssue],
  );

  const updateIssue = useCallback(
    async (issueId: string, data: UpdateIssueRequest) => {
      if (projectSlug) await storeUpdateIssue(projectSlug, issueId, data);
    },
    [projectSlug, storeUpdateIssue],
  );

  const deleteIssue = useCallback(
    async (issueId: string) => {
      if (projectSlug) await storeDeleteIssue(projectSlug, issueId);
    },
    [projectSlug, storeDeleteIssue],
  );

  const updateBoardConfig = useCallback(
    async (config: BoardConfig) => {
      if (!projectSlug) return;
      await projectsApi.updateSettings(projectSlug, { boardConfig: config });
      setBoardConfig(config);
    },
    [projectSlug, setBoardConfig],
  );

  const resetBoardConfig = useCallback(async () => {
    if (!projectSlug) return;
    await projectsApi.updateSettings(projectSlug, { boardConfig: null });
    await refreshBoard(projectSlug);
  }, [projectSlug, refreshBoard]);

  const refresh = useCallback(async () => {
    if (projectSlug) await refreshBoard(projectSlug);
  }, [projectSlug, refreshBoard]);

  return {
    items,
    boardConfig,
    viewConfig,
    grouping,
    closedByColumn,
    viewMode,
    visibleColumns,
    sortMode,
    isLoading,
    hasBoard: !!projectSlug && loadedSlug === projectSlug,
    error,
    storyScanError: !!projectSlug && loadedSlug === projectSlug ? storyScanError : null,
    packageScanFailed: !!projectSlug && loadedSlug === projectSlug && packageScanFailed,
    weavedocScanError: !!projectSlug && loadedSlug === projectSlug ? weavedocScanError : null,
    weavedocConflictsUnknown: !!projectSlug && loadedSlug === projectSlug && weavedocConflictsUnknown,
    itemsByColumn,
    setViewMode,
    setGrouping,
    setVisibleColumns,
    setSortMode,
    reorderCard,
    createIssue,
    updateIssue,
    deleteIssue,
    updateBoardConfig,
    resetBoardConfig,
    refresh,
  };
}
