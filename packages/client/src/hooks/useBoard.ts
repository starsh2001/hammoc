/**
 * useBoard - Board data hook with auto-fetch and grouped items
 * [Source: Story 21.2 - Task 3]
 */

import { useEffect, useMemo, useCallback } from 'react';
import type { BoardItem, BoardConfig, BoardSortMode, CreateIssueRequest, UpdateIssueRequest } from '@hammoc/shared';
import { useBoardStore } from '../stores/boardStore';
import { resolveBadge } from '../components/board/constants';
import { projectsApi } from '../services/api/projects';

interface UseBoardReturn {
  items: BoardItem[];
  boardConfig: BoardConfig;
  viewMode: 'kanban' | 'list';
  visibleColumns: number;
  sortMode: BoardSortMode;
  isLoading: boolean;
  /** This project's board has arrived at least once (refreshes keep it on screen). */
  hasBoard: boolean;
  error: string | null;
  /** The story side could not be read (scan error code) — only the issues are shown. */
  storyScanError: string | null;
  itemsByColumn: Record<string, BoardItem[]>;
  setViewMode: (mode: 'kanban' | 'list') => void;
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

export function useBoard(projectSlug: string | undefined): UseBoardReturn {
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

  const itemsByColumn = useMemo(() => {
    const grouped: Record<string, BoardItem[]> = {};
    for (const col of boardConfig.columns) {
      grouped[col.id] = [];
    }
    for (const item of items) {
      const badge = resolveBadge(item);
      const columnId = boardConfig.badgeToColumn[badge.id] ?? boardConfig.columns[0]?.id;
      if (columnId && grouped[columnId]) {
        grouped[columnId].push(item);
      } else {
        // Fallback to first column
        const fallback = boardConfig.columns[0]?.id;
        if (fallback && grouped[fallback]) {
          grouped[fallback].push(item);
        }
      }
    }
    for (const colId of Object.keys(grouped)) {
      grouped[colId] = sortColumnItems(grouped[colId], sortMode, cardOrder[colId]);
    }
    return grouped;
  }, [items, boardConfig, sortMode, cardOrder]);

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
    viewMode,
    visibleColumns,
    sortMode,
    isLoading,
    hasBoard: !!projectSlug && loadedSlug === projectSlug,
    error,
    storyScanError: !!projectSlug && loadedSlug === projectSlug ? storyScanError : null,
    itemsByColumn,
    setViewMode,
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
