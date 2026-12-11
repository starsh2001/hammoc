/**
 * boardStore Tests
 * [Source: Story 21.2 - Task 12]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useBoardStore } from '../boardStore';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';

vi.mock('../../services/api/board', () => ({
  boardApi: {
    getBoard: vi.fn(),
    createIssue: vi.fn(),
    updateIssue: vi.fn(),
    deleteIssue: vi.fn(),
  },
}));

vi.mock('../../services/api/projects', () => ({
  projectsApi: {
    updateSettings: vi.fn(),
  },
}));

import { boardApi } from '../../services/api/board';
import { projectsApi } from '../../services/api/projects';

const mockItems = [
  { id: 'issue-1', type: 'issue' as const, title: 'Bug fix', status: 'Open' as const },
  { id: 'story-1', type: 'story' as const, title: 'Feature A', status: 'In Progress' as const },
  { id: 'epic-1', type: 'epic' as const, title: 'Epic 1', status: 'Open' as const },
];

describe('boardStore', () => {
  beforeEach(() => {
    useBoardStore.setState({
      items: [],
      isLoading: false,
      error: null,
      sortMode: 'updated-desc',
      cardOrder: {},
      boardSlug: null,
      loadedSlug: null,
    });
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  describe('fetchBoard', () => {
    it('should fetch board items successfully', async () => {
      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });

      await useBoardStore.getState().fetchBoard('test-project');

      expect(boardApi.getBoard).toHaveBeenCalledWith('test-project');
      expect(useBoardStore.getState().items).toEqual(mockItems);
      expect(useBoardStore.getState().isLoading).toBe(false);
    });

    it('should set loading state during fetch', async () => {
      vi.mocked(boardApi.getBoard).mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ items: [], config: DEFAULT_BOARD_CONFIG }), 100)),
      );

      const fetchPromise = useBoardStore.getState().fetchBoard('test-project');
      expect(useBoardStore.getState().isLoading).toBe(true);

      vi.advanceTimersByTime(100);
      await fetchPromise;

      expect(useBoardStore.getState().isLoading).toBe(false);
    });

    it('should set error on fetch failure', async () => {
      vi.mocked(boardApi.getBoard).mockRejectedValue(new Error('Network error'));

      await useBoardStore.getState().fetchBoard('test-project');

      expect(useBoardStore.getState().error).toBeTruthy();
      expect(useBoardStore.getState().isLoading).toBe(false);
    });

    it('should auto-clear error after 5 seconds', async () => {
      vi.mocked(boardApi.getBoard).mockRejectedValue(new Error('Network error'));

      await useBoardStore.getState().fetchBoard('test-project');
      expect(useBoardStore.getState().error).toBeTruthy();

      vi.advanceTimersByTime(5000);
      expect(useBoardStore.getState().error).toBeNull();
    });

    it('should clear previous error on successful fetch', async () => {
      useBoardStore.setState({ error: 'Previous error' });

      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('test-project');

      expect(useBoardStore.getState().error).toBeNull();
    });

    it('should discard stale response when a newer fetch is in progress', async () => {
      let resolveFirst: (value: { items: typeof mockItems; config: typeof DEFAULT_BOARD_CONFIG }) => void;
      const firstPromise = new Promise<{ items: typeof mockItems; config: typeof DEFAULT_BOARD_CONFIG }>((resolve) => {
        resolveFirst = resolve;
      });
      const secondItems = [
        { id: 'new-1', type: 'issue' as const, title: 'New', status: 'Open' as const },
      ];

      vi.mocked(boardApi.getBoard)
        .mockReturnValueOnce(firstPromise)
        .mockResolvedValueOnce({ items: secondItems, config: DEFAULT_BOARD_CONFIG });

      // Start first fetch (slow)
      const fetch1 = useBoardStore.getState().fetchBoard('project-a');
      // Start second fetch (fast) - should supersede the first
      const fetch2 = useBoardStore.getState().fetchBoard('project-b');

      await fetch2;
      expect(useBoardStore.getState().items).toEqual(secondItems);

      // Resolve first fetch (stale) - should be discarded
      resolveFirst!({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await fetch1;

      expect(useBoardStore.getState().items).toEqual(secondItems);
    });
  });

  // RU-09.2.2 v2 #1
  describe('refresh keeps the board on screen', () => {
    it('keeps the loaded cards while the same project reloads', async () => {
      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('test-project');

      let resolve!: (v: { items: typeof mockItems; config: typeof DEFAULT_BOARD_CONFIG }) => void;
      vi.mocked(boardApi.getBoard).mockReturnValueOnce(new Promise((r) => { resolve = r; }));
      const pending = useBoardStore.getState().fetchBoard('test-project');

      expect(useBoardStore.getState().isLoading).toBe(true);
      expect(useBoardStore.getState().items).toEqual(mockItems);
      expect(useBoardStore.getState().loadedSlug).toBe('test-project');
      resolve({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await pending;
    });

    it('keeps the cards when a refresh fails, so the page shows a banner instead of a blank error', async () => {
      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('test-project');
      vi.mocked(boardApi.getBoard).mockRejectedValueOnce(new Error('offline'));

      await useBoardStore.getState().refreshBoard('test-project');

      expect(useBoardStore.getState().error).toBeTruthy();
      expect(useBoardStore.getState().items).toEqual(mockItems);
    });

    it('clears the cards when a different project loads', async () => {
      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('project-a');
      vi.mocked(boardApi.getBoard).mockReturnValueOnce(new Promise(() => {}));

      void useBoardStore.getState().fetchBoard('project-b');

      expect(useBoardStore.getState().items).toEqual([]);
      expect(useBoardStore.getState().loadedSlug).toBeNull();
    });
  });

  // RU-09.2.2 v2 #5
  describe('follow-ups for a project the board has left', () => {
    it("drops a create's refresh that finishes after another project loaded", async () => {
      const itemsB = [{ id: 'b-1', type: 'issue' as const, title: 'B issue', status: 'Open' as const }];
      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('project-a');

      let finishCreate!: (v: (typeof mockItems)[number]) => void;
      vi.mocked(boardApi.createIssue).mockReturnValueOnce(new Promise((r) => { finishCreate = r; }));
      const creating = useBoardStore.getState().createIssue('project-a', { title: 'late' });

      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({ items: itemsB, config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('project-b');

      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });
      finishCreate(mockItems[0]);
      await creating;

      expect(useBoardStore.getState().items).toEqual(itemsB);
      expect(vi.mocked(boardApi.getBoard).mock.calls.map((c) => c[0])).toEqual(['project-a', 'project-b']);
    });

    it("does not put the left project's failure on the current board", async () => {
      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: [], config: DEFAULT_BOARD_CONFIG });
      await useBoardStore.getState().fetchBoard('project-b');
      vi.mocked(boardApi.deleteIssue).mockRejectedValueOnce(new Error('gone'));

      await expect(useBoardStore.getState().deleteIssue('project-a', 'x')).rejects.toThrow('gone');

      expect(useBoardStore.getState().error).toBeNull();
    });
  });

  describe('createIssue', () => {
    it('should create issue and refresh board', async () => {
      vi.mocked(boardApi.createIssue).mockResolvedValue(mockItems[0]);
      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });

      await useBoardStore.getState().createIssue('test-project', { title: 'New issue' });

      expect(boardApi.createIssue).toHaveBeenCalledWith('test-project', { title: 'New issue' });
      expect(boardApi.getBoard).toHaveBeenCalledWith('test-project');
      expect(useBoardStore.getState().items).toEqual(mockItems);
    });

    it('should re-throw error on failure so callers can handle it', async () => {
      vi.mocked(boardApi.createIssue).mockRejectedValue(new Error('Create failed'));

      await expect(
        useBoardStore.getState().createIssue('test-project', { title: 'New issue' }),
      ).rejects.toThrow('Create failed');

      expect(useBoardStore.getState().error).toBeTruthy();
    });
  });

  describe('setViewMode', () => {
    it('should update view mode', () => {
      useBoardStore.getState().setViewMode('list');
      expect(useBoardStore.getState().viewMode).toBe('list');

      useBoardStore.getState().setViewMode('kanban');
      expect(useBoardStore.getState().viewMode).toBe('kanban');
    });

    it('should persist view mode to localStorage', () => {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

      useBoardStore.getState().setViewMode('list');

      expect(setItemSpy).toHaveBeenCalledWith('bmad-board-viewMode', 'list');
      setItemSpy.mockRestore();
    });
  });

  describe('setSortMode', () => {
    it('should update sort mode and persist it to localStorage', () => {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

      useBoardStore.getState().setSortMode('severity');

      expect(useBoardStore.getState().sortMode).toBe('severity');
      expect(setItemSpy).toHaveBeenCalledWith('bmad-board-sortMode', 'severity');
      setItemSpy.mockRestore();
    });
  });

  describe('updateCardOrder', () => {
    it('should apply the new order optimistically and persist only the dragged column', async () => {
      useBoardStore.setState({ cardOrder: { Open: ['a', 'b'] } });
      vi.mocked(projectsApi.updateSettings).mockResolvedValue({} as never);

      await useBoardStore.getState().updateCardOrder('test-project', 'Doing', ['x', 'y']);

      expect(useBoardStore.getState().cardOrder).toEqual({ Open: ['a', 'b'], Doing: ['x', 'y'] });
      // RU-09.2.2 v2 #6: this screen's (possibly stale) copy of Open must not overwrite the server's.
      expect(projectsApi.updateSettings).toHaveBeenCalledWith('test-project', {
        boardCardOrder: { Doing: ['x', 'y'] },
      });
    });

    it('RU-09.2.2 v2 #6: saves one after another, in drag order', async () => {
      const resolvers: Array<() => void> = [];
      vi.mocked(projectsApi.updateSettings).mockImplementation(
        () => new Promise((resolve) => resolvers.push(() => resolve({} as never))),
      );

      const first = useBoardStore.getState().updateCardOrder('test-project', 'Open', ['b', 'a']);
      const second = useBoardStore.getState().updateCardOrder('test-project', 'Open', ['a', 'b']);
      await vi.waitFor(() => expect(projectsApi.updateSettings).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(projectsApi.updateSettings).toHaveBeenCalledTimes(1);

      resolvers[0]();
      await first;
      await vi.waitFor(() => expect(projectsApi.updateSettings).toHaveBeenCalledTimes(2));
      expect(vi.mocked(projectsApi.updateSettings).mock.calls[1][1]).toEqual({ boardCardOrder: { Open: ['a', 'b'] } });
      resolvers[1]();
      await second;
    });

    it('should surface the error and resync from the server on persist failure', async () => {
      vi.mocked(projectsApi.updateSettings).mockRejectedValue(new Error('Persist failed'));
      vi.mocked(boardApi.getBoard).mockResolvedValue({
        items: mockItems,
        config: DEFAULT_BOARD_CONFIG,
        cardOrder: { Open: ['server-truth'] },
      });

      await useBoardStore.getState().updateCardOrder('test-project', 'Open', ['a', 'b']);

      expect(useBoardStore.getState().error).toBeTruthy();
      expect(boardApi.getBoard).toHaveBeenCalledWith('test-project');
      expect(useBoardStore.getState().cardOrder).toEqual({ Open: ['server-truth'] });
    });
  });

  describe('fetchBoard cardOrder', () => {
    it('should hydrate cardOrder from the board response and default to empty', async () => {
      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({
        items: mockItems,
        config: DEFAULT_BOARD_CONFIG,
        cardOrder: { Open: ['issue-1'] },
      });
      await useBoardStore.getState().fetchBoard('test-project');
      expect(useBoardStore.getState().cardOrder).toEqual({ Open: ['issue-1'] });

      vi.mocked(boardApi.getBoard).mockResolvedValueOnce({
        items: mockItems,
        config: DEFAULT_BOARD_CONFIG,
      });
      await useBoardStore.getState().fetchBoard('test-project');
      expect(useBoardStore.getState().cardOrder).toEqual({});
    });
  });

  describe('deleteIssue', () => {
    it('should delete issue and refresh board', async () => {
      vi.mocked(boardApi.deleteIssue).mockResolvedValue({ message: 'Issue deleted' });
      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: [], config: DEFAULT_BOARD_CONFIG });

      await useBoardStore.getState().deleteIssue('test-project', 'issue-1');

      expect(boardApi.deleteIssue).toHaveBeenCalledWith('test-project', 'issue-1');
      expect(boardApi.getBoard).toHaveBeenCalledWith('test-project');
    });
  });

  describe('updateIssue', () => {
    it('should update issue and refresh board', async () => {
      vi.mocked(boardApi.updateIssue).mockResolvedValue(mockItems[0]);
      vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });

      await useBoardStore.getState().updateIssue('test-project', 'issue-1', { title: 'Updated' });

      expect(boardApi.updateIssue).toHaveBeenCalledWith('test-project', 'issue-1', { title: 'Updated' });
      expect(boardApi.getBoard).toHaveBeenCalledWith('test-project');
    });
  });
});
