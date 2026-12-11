/**
 * useBoard Hook Tests
 * [Source: Story 21.2 - Task 12]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useBoard, sortColumnItems } from '../useBoard';
import { useBoardStore } from '../../stores/boardStore';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import type { BoardItem } from '@hammoc/shared';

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
    updateSettings: vi.fn().mockResolvedValue({}),
  },
}));

import { boardApi } from '../../services/api/board';

const mockItems = [
  { id: 'issue-1', type: 'issue' as const, title: 'Bug', status: 'Open' as const },
  { id: 'story-1', type: 'story' as const, title: 'Feature', status: 'In Progress' as const },
  { id: 'epic-1', type: 'epic' as const, title: 'Epic', status: 'Open' as const },
  { id: 'story-2', type: 'story' as const, title: 'Story 2', status: 'Done' as const },
  { id: 'story-3', type: 'story' as const, title: 'Blocked Story', status: 'Blocked' as const },
];

describe('useBoard', () => {
  beforeEach(() => {
    useBoardStore.setState({
      items: [],
      boardConfig: DEFAULT_BOARD_CONFIG,
      isLoading: false,
      error: null,
      viewMode: 'kanban',
      sortMode: 'updated-desc',
      cardOrder: {},
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should call fetchBoard on mount when projectSlug is provided', async () => {
    vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });

    renderHook(() => useBoard('test-project'));

    await waitFor(() => {
      expect(boardApi.getBoard).toHaveBeenCalledWith('test-project');
    });
  });

  it('should not call fetchBoard when projectSlug is undefined', () => {
    renderHook(() => useBoard(undefined));

    expect(boardApi.getBoard).not.toHaveBeenCalled();
  });

  it('should group items by column in itemsByColumn', async () => {
    vi.mocked(boardApi.getBoard).mockResolvedValue({ items: mockItems, config: DEFAULT_BOARD_CONFIG });

    const { result } = renderHook(() => useBoard('test-project'));

    await waitFor(() => {
      expect(result.current.items).toHaveLength(5);
    });

    expect(result.current.itemsByColumn.Open).toHaveLength(2);       // Open issue + Open epic
    expect(result.current.itemsByColumn.ToDo).toHaveLength(1);       // Blocked story
    expect(result.current.itemsByColumn.Doing).toHaveLength(1);      // InProgress story
    expect(result.current.itemsByColumn.Review).toHaveLength(0);
    expect(result.current.itemsByColumn.Close).toHaveLength(1);      // Done story
  });

  it('should expose viewMode from store', () => {
    const { result } = renderHook(() => useBoard(undefined));
    expect(result.current.viewMode).toBe('kanban');
  });

  it('should apply custom order from store cardOrder in itemsByColumn', async () => {
    vi.mocked(boardApi.getBoard).mockResolvedValue({
      items: mockItems,
      config: DEFAULT_BOARD_CONFIG,
      cardOrder: { Open: ['epic-1', 'issue-1'] },
    });
    useBoardStore.setState({ sortMode: 'custom' });

    const { result } = renderHook(() => useBoard('test-project'));

    await waitFor(() => {
      expect(result.current.items).toHaveLength(5);
    });

    expect(result.current.itemsByColumn.Open.map((i) => i.id)).toEqual(['epic-1', 'issue-1']);
  });
});

describe('sortColumnItems', () => {
  const item = (id: string, severity?: BoardItem['severity'], updatedAt?: number): BoardItem => ({
    id,
    type: 'issue',
    title: id,
    status: 'Open',
    ...(severity && { severity }),
    ...(updatedAt !== undefined && { updatedAt }),
  });

  it('severity mode ranks critical > high > medium > low > unset, ties by newest', () => {
    const items = [
      item('low', 'low', 10),
      item('none', undefined, 99),
      item('crit', 'critical', 1),
      item('high-old', 'high', 5),
      item('high-new', 'high', 50),
      item('med', 'medium', 30),
    ];
    expect(sortColumnItems(items, 'severity').map((i) => i.id)).toEqual([
      'crit', 'high-new', 'high-old', 'med', 'low', 'none',
    ]);
  });

  it('updated-desc puts most recently updated first', () => {
    const items = [item('a', undefined, 1), item('c', undefined, 3), item('b', undefined, 2)];
    expect(sortColumnItems(items, 'updated-desc').map((i) => i.id)).toEqual(['c', 'b', 'a']);
  });

  it('updated-asc puts oldest first', () => {
    const items = [item('b', undefined, 2), item('a', undefined, 1), item('c', undefined, 3)];
    expect(sortColumnItems(items, 'updated-asc').map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('custom mode replays the saved order and ignores stale saved ids', () => {
    const items = [item('a', undefined, 1), item('b', undefined, 2), item('c', undefined, 3)];
    const result = sortColumnItems(items, 'custom', ['c', 'ghost', 'a', 'b']);
    expect(result.map((i) => i.id)).toEqual(['c', 'a', 'b']);
  });

  it('custom mode surfaces unsaved (new) cards at the top, newest first', () => {
    const items = [
      item('saved-1', undefined, 1),
      item('new-old', undefined, 10),
      item('saved-2', undefined, 2),
      item('new-recent', undefined, 20),
    ];
    const result = sortColumnItems(items, 'custom', ['saved-2', 'saved-1']);
    expect(result.map((i) => i.id)).toEqual(['new-recent', 'new-old', 'saved-2', 'saved-1']);
  });

  it('custom mode without a saved order falls back to newest first', () => {
    const items = [item('a', undefined, 1), item('b', undefined, 2)];
    expect(sortColumnItems(items, 'custom').map((i) => i.id)).toEqual(['b', 'a']);
    expect(sortColumnItems(items, 'custom', []).map((i) => i.id)).toEqual(['b', 'a']);
  });
});
