/**
 * Board Store - Zustand store for Project Board state
 * [Source: Story 21.2 - Task 2]
 */

import { create } from 'zustand';
import type {
  BoardItem,
  BoardConfig,
  BoardGrouping,
  BoardSortMode,
  CreateIssueRequest,
  UpdateIssueRequest,
} from '@hammoc/shared';
import { DEFAULT_BOARD_CONFIG, BOARD_GROUPINGS, BOARD_SORT_MODES } from '@hammoc/shared';
import { boardApi } from '../services/api/board';
import { projectsApi } from '../services/api/projects';
import { ApiError } from '../services/api/client';
import i18n from '../i18n';

interface BoardStore {
  // State
  items: BoardItem[];
  boardConfig: BoardConfig;
  viewMode: 'kanban' | 'list';
  visibleColumns: number;
  // Sort mode is a per-device display preference (localStorage, like viewMode);
  // cardOrder is project data persisted server-side (.hammoc/settings.json).
  sortMode: BoardSortMode;
  cardOrder: Record<string, string[]>;
  /**
   * Status or category columns, per project — the projects someone picked a grouping for
   * (Story BS-56). A display preference of this device (localStorage), like the view and sort
   * mode; a project missing here opens on its methodology's default.
   */
  groupingByProject: Record<string, BoardGrouping>;
  /** The BMad story scan failed (code) — the board shows its issues only. */
  storyScanError: string | null;
  /** A GroveSpec 1.0 project's work packages could not be read (Story BS-55). */
  packageScanFailed: boolean;
  /** A WeaveDoc project's items could not be read — why (Story BS-57). */
  weavedocScanError: string | null;
  /** A WeaveDoc mine's conflicts.json could not be read: the conflict count is unknown, not zero. */
  weavedocConflictsUnknown: boolean;
  /**
   * The project whose board this (global) store represents — set by a load
   * (`fetchBoard`). Follow-up refreshes and late responses for any other
   * project are dropped, so leaving a board mid-request can never paint the
   * previous project's cards onto the next one.
   */
  boardSlug: string | null;
  /** The project the current `items` were loaded for (null = nothing loaded yet). */
  loadedSlug: string | null;
  isLoading: boolean;
  error: string | null;
  // Actions
  /** Load a project's board: it becomes the store's project. Same project → the cards stay while it reloads. */
  fetchBoard: (projectSlug: string) => Promise<void>;
  /** Re-read the board after a change — a no-op once the store has moved to another project. */
  refreshBoard: (projectSlug: string) => Promise<void>;
  createIssue: (projectSlug: string, data: CreateIssueRequest) => Promise<BoardItem>;
  updateIssue: (projectSlug: string, issueId: string, data: UpdateIssueRequest) => Promise<void>;
  deleteIssue: (projectSlug: string, issueId: string) => Promise<void>;
  setViewMode: (mode: 'kanban' | 'list') => void;
  setVisibleColumns: (count: number) => void;
  setSortMode: (mode: BoardSortMode) => void;
  setGrouping: (projectSlug: string, grouping: BoardGrouping) => void;
  updateCardOrder: (projectSlug: string, columnId: string, orderedIds: string[]) => Promise<void>;
  setBoardConfig: (config: BoardConfig) => void;
  clearError: () => void;
}

let _errorTimerId: ReturnType<typeof setTimeout> | null = null;
let _fetchId = 0;
// Card-order saves run one after another so they reach the server in drag order.
let _cardOrderSave: Promise<void> = Promise.resolve();

function clearErrorTimer() {
  if (_errorTimerId) {
    clearTimeout(_errorTimerId);
    _errorTimerId = null;
  }
}

function setErrorWithAutoClear(set: (partial: Partial<BoardStore>) => void, message: string) {
  clearErrorTimer();
  set({ error: message, isLoading: false });
  _errorTimerId = setTimeout(() => {
    set({ error: null });
    _errorTimerId = null;
  }, 5000);
}

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return i18n.t('notification:board.loadError');
}

function getInitialViewMode(): 'kanban' | 'list' {
  if (typeof window === 'undefined') return 'kanban';
  const stored = localStorage.getItem('bmad-board-viewMode');
  if (stored === 'kanban' || stored === 'list') return stored;
  return window.matchMedia('(max-width: 767px)').matches ? 'list' : 'kanban';
}

function getInitialVisibleColumns(): number {
  if (typeof window === 'undefined') return 4;
  const stored = localStorage.getItem('bmad-board-visibleColumns');
  if (stored) {
    const num = parseInt(stored, 10);
    if (num >= 2 && num <= 10) return num;
  }
  return 4;
}

function getInitialSortMode(): BoardSortMode {
  if (typeof window === 'undefined') return 'updated-desc';
  const stored = localStorage.getItem('bmad-board-sortMode');
  if (stored && (BOARD_SORT_MODES as readonly string[]).includes(stored)) {
    return stored as BoardSortMode;
  }
  return 'updated-desc';
}

const GROUPING_KEY = 'bmad-board-groupingByProject';

function getInitialGroupings(): Record<string, BoardGrouping> {
  if (typeof window === 'undefined') return {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GROUPING_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    // A value this build does not know is dropped: the project opens on its default.
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => (BOARD_GROUPINGS as readonly unknown[]).includes(v)),
    ) as Record<string, BoardGrouping>;
  } catch {
    return {};
  }
}

export const useBoardStore = create<BoardStore>((set, get) => {
  async function loadBoard(projectSlug: string) {
    const currentFetchId = ++_fetchId;
    // The cards on screen stay while reloading: a refresh after every card
    // action must not unmount the board (column position, scroll, open dialogs).
    set({ isLoading: true, error: null });
    try {
      const response = await boardApi.getBoard(projectSlug);
      if (currentFetchId !== _fetchId || get().boardSlug !== projectSlug) return;
      clearErrorTimer();
      set({
        items: response.items,
        boardConfig: response.config ?? DEFAULT_BOARD_CONFIG,
        cardOrder: response.cardOrder ?? {},
        storyScanError: response.storyScanError?.code ?? null,
        packageScanFailed: !!response.packageScanError,
        weavedocScanError: response.weavedocScanError?.message ?? null,
        weavedocConflictsUnknown: !!response.weavedocConflictsUnknown,
        loadedSlug: projectSlug,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      if (currentFetchId !== _fetchId || get().boardSlug !== projectSlug) return;
      setErrorWithAutoClear(set, getErrorMessage(err));
    }
  }

  // A failure belongs on the board it happened on, not the one shown since.
  function failFor(projectSlug: string, err: unknown) {
    const { boardSlug } = get();
    if (boardSlug === null || boardSlug === projectSlug) setErrorWithAutoClear(set, getErrorMessage(err));
  }

  return {
    // State
    items: [],
    boardConfig: DEFAULT_BOARD_CONFIG,
    viewMode: getInitialViewMode(),
    visibleColumns: getInitialVisibleColumns(),
    sortMode: getInitialSortMode(),
    cardOrder: {},
    groupingByProject: getInitialGroupings(),
    storyScanError: null,
    packageScanFailed: false,
    weavedocScanError: null,
    weavedocConflictsUnknown: false,
    boardSlug: null,
    loadedSlug: null,
    isLoading: false,
    error: null,

    // Actions
    fetchBoard: async (projectSlug: string) => {
      // Another project's cards never stay on screen under this one.
      if (get().loadedSlug !== projectSlug) set({
          items: [],
          cardOrder: {},
          storyScanError: null,
          packageScanFailed: false,
          weavedocScanError: null,
          weavedocConflictsUnknown: false,
          loadedSlug: null,
        });
      set({ boardSlug: projectSlug });
      await loadBoard(projectSlug);
    },

    refreshBoard: async (projectSlug: string) => {
      const { boardSlug } = get();
      if (boardSlug !== null && boardSlug !== projectSlug) return;
      if (boardSlug === null) set({ boardSlug: projectSlug });
      await loadBoard(projectSlug);
    },

    createIssue: async (projectSlug: string, data: CreateIssueRequest) => {
      try {
        const item = await boardApi.createIssue(projectSlug, data);
        await get().refreshBoard(projectSlug);
        return item;
      } catch (err) {
        failFor(projectSlug, err);
        throw err;
      }
    },

    updateIssue: async (projectSlug: string, issueId: string, data: UpdateIssueRequest) => {
      try {
        await boardApi.updateIssue(projectSlug, issueId, data);
        await get().refreshBoard(projectSlug);
      } catch (err) {
        failFor(projectSlug, err);
        throw err;
      }
    },

    deleteIssue: async (projectSlug: string, issueId: string) => {
      try {
        await boardApi.deleteIssue(projectSlug, issueId);
        await get().refreshBoard(projectSlug);
      } catch (err) {
        failFor(projectSlug, err);
        throw err;
      }
    },

    setViewMode: (mode: 'kanban' | 'list') => {
      localStorage.setItem('bmad-board-viewMode', mode);
      set({ viewMode: mode });
    },

    setVisibleColumns: (count: number) => {
      const clamped = Math.max(2, Math.min(10, count));
      localStorage.setItem('bmad-board-visibleColumns', String(clamped));
      set({ visibleColumns: clamped });
    },

    setSortMode: (mode: BoardSortMode) => {
      localStorage.setItem('bmad-board-sortMode', mode);
      set({ sortMode: mode });
    },

    setGrouping: (projectSlug: string, grouping: BoardGrouping) => {
      const next = { ...get().groupingByProject, [projectSlug]: grouping };
      localStorage.setItem(GROUPING_KEY, JSON.stringify(next));
      set({ groupingByProject: next });
    },

    updateCardOrder: (projectSlug: string, columnId: string, orderedIds: string[]) => {
      // Optimistic: the dragged card must land where it was dropped, instantly.
      set({ cardOrder: { ...get().cardOrder, [columnId]: orderedIds } });
      // Only the dragged column is sent — the server merges it per column, so
      // another device's arrangement of the other columns is never overwritten
      // with this screen's possibly older copy.
      const save = _cardOrderSave.then(async () => {
        try {
          await projectsApi.updateSettings(projectSlug, { boardCardOrder: { [columnId]: orderedIds } });
        } catch (err) {
          // Resync first (a successful fetch clears the error field), then surface
          // the persist failure so the notice survives the refresh.
          await get().refreshBoard(projectSlug);
          failFor(projectSlug, err);
        }
      });
      _cardOrderSave = save;
      return save;
    },

    setBoardConfig: (config: BoardConfig) => {
      set({ boardConfig: config });
    },

    clearError: () => {
      if (_errorTimerId) {
        clearTimeout(_errorTimerId);
        _errorTimerId = null;
      }
      set({ error: null });
    },
  };
});
