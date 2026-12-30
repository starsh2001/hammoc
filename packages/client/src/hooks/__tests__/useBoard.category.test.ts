/**
 * useBoard category grouping tests
 * [Source: Story BS-56 - Task 4]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useBoard } from '../useBoard';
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

const items: BoardItem[] = [
  { id: 'epic-1', type: 'epic', title: 'Epic', status: 'Open' },
  { id: 'story-1', type: 'story', title: 'Doing story', status: 'In Progress' },
  { id: 'story-2', type: 'story', title: 'Done story', status: 'Done' },
  { id: 'bug-1', type: 'issue', title: 'Bug', status: 'Open', issueType: 'bug' },
  { id: 'imp-1', type: 'issue', title: 'Improvement', status: 'Open', issueType: 'improvement' },
  { id: 'issue-1', type: 'issue', title: 'Plain issue', status: 'Open' },
];

const ids = (list: BoardItem[] | undefined) => (list ?? []).map((i) => i.id);

async function renderLoaded(
  boardItems: BoardItem[],
  options: Parameters<typeof useBoard>[1] = {},
  cardOrder?: Record<string, string[]>,
) {
  vi.mocked(boardApi.getBoard).mockResolvedValue({ items: boardItems, config: DEFAULT_BOARD_CONFIG, cardOrder });
  const hook = renderHook(() => useBoard('p1', options));
  await waitFor(() => expect(hook.result.current.items).toHaveLength(boardItems.length));
  return hook;
}

describe('useBoard — category grouping (BS-56)', () => {
  beforeEach(() => {
    localStorage.clear();
    useBoardStore.setState({
      items: [],
      boardConfig: DEFAULT_BOARD_CONFIG,
      isLoading: false,
      error: null,
      viewMode: 'kanban',
      sortMode: 'updated-desc',
      cardOrder: {},
      groupingByProject: {},
    });
    vi.clearAllMocks();
  });

  it('defaults to the status grouping with no fold', async () => {
    const { result } = await renderLoaded(items, { methodology: 'bmad' });
    expect(result.current.grouping).toBe('status');
    expect(result.current.viewConfig).toBe(result.current.boardConfig);
    expect(result.current.closedByColumn).toBeUndefined();
  });

  it('BMad: epic · story · bug · improvement · issue columns, closed items folded', async () => {
    useBoardStore.setState({ groupingByProject: { p1: 'category' } });
    const { result } = await renderLoaded(items, { methodology: 'bmad' });

    expect(result.current.viewConfig.columns.map((c) => c.id)).toEqual([
      'category:epic',
      'category:story',
      'category:bug',
      'category:improvement',
      'category:issue',
    ]);
    expect(ids(result.current.itemsByColumn['category:story'])).toEqual(['story-1']);
    expect(ids(result.current.closedByColumn?.['category:story'])).toEqual(['story-2']);
    expect(ids(result.current.itemsByColumn['category:bug'])).toEqual(['bug-1']);
    expect(ids(result.current.itemsByColumn['category:improvement'])).toEqual(['imp-1']);
    expect(ids(result.current.itemsByColumn['category:issue'])).toEqual(['issue-1']);
  });

  it('GroveSpec 1.0: package · work columns even before any package exists; stories go to 기타', async () => {
    useBoardStore.setState({ groupingByProject: { p1: 'category' } });
    const { result } = await renderLoaded(items, { methodology: 'grovespec', grovespecV2: true });

    expect(result.current.viewConfig.columns.map((c) => c.id)).toEqual([
      'category:package',
      'category:work',
      'category:bug',
      'category:improvement',
      'category:issue',
      'category:other',
    ]);
    expect(ids(result.current.itemsByColumn['category:package'])).toEqual([]);
    expect(ids(result.current.itemsByColumn['category:other']).sort()).toEqual(['epic-1', 'story-1']);
    expect(ids(result.current.closedByColumn?.['category:other'])).toEqual(['story-2']);
  });

  it('WeaveDoc: opens on the category view — conflict · question · gap · queue columns, then the issue types (BS-57)', async () => {
    const open: BoardItem[] = [
      { id: 'weavedoc-conflict:c-001', type: 'weavedoc', title: 'C', status: 'open', weavedoc: { kind: 'conflict', file: '.weavedoc-state/conflicts.json' } },
      { id: 'weavedoc-gap:g1', type: 'weavedoc', title: 'G', status: 'open', weavedoc: { kind: 'gap', file: 'gaps.md' } },
      { id: 'bug-1', type: 'issue', title: 'Bug', status: 'Open', issueType: 'bug' },
    ];
    const { result } = await renderLoaded(open, { methodology: 'weavedoc' });

    expect(result.current.grouping).toBe('category');
    expect(result.current.viewConfig.columns.map((c) => c.id)).toEqual([
      'category:conflict',
      'category:question',
      'category:gap',
      'category:humanQueue',
      'category:bug',
      'category:improvement',
      'category:issue',
    ]);
    expect(ids(result.current.itemsByColumn['category:conflict'])).toEqual(['weavedoc-conflict:c-001']);
    expect(ids(result.current.itemsByColumn['category:gap'])).toEqual(['weavedoc-gap:g1']);
    expect(ids(result.current.itemsByColumn['category:bug'])).toEqual(['bug-1']);

    // The owner may still switch it back to the status view.
    act(() => result.current.setGrouping('status'));
    expect(result.current.grouping).toBe('status');
    expect(ids(result.current.itemsByColumn['Open']).sort()).toEqual(['bug-1', 'weavedoc-conflict:c-001', 'weavedoc-gap:g1']);
  });

  it('no methodology: issue-type columns only, no 기타 when nothing is unknown', async () => {
    useBoardStore.setState({ groupingByProject: { p1: 'category' } });
    const issues = items.filter((i) => i.type === 'issue');
    const { result } = await renderLoaded(issues, {});

    expect(result.current.viewConfig.columns.map((c) => c.id)).toEqual([
      'category:bug',
      'category:improvement',
      'category:issue',
    ]);
  });

  it('keeps the category card order apart from the status card order', async () => {
    useBoardStore.setState({ groupingByProject: { p1: 'category' }, sortMode: 'custom' });
    const twoBugs: BoardItem[] = [
      { id: 'bug-a', type: 'issue', title: 'A', status: 'Open', issueType: 'bug' },
      { id: 'bug-b', type: 'issue', title: 'B', status: 'Open', issueType: 'bug' },
    ];
    const { result } = await renderLoaded(twoBugs, { methodology: 'bmad' }, {
      Open: ['bug-a', 'bug-b'],
      'category:bug': ['bug-b', 'bug-a'],
    });

    expect(ids(result.current.itemsByColumn['category:bug'])).toEqual(['bug-b', 'bug-a']);
  });

  it('remembers the grouping per project in localStorage', async () => {
    const { result } = await renderLoaded(items, { methodology: 'bmad' });

    act(() => result.current.setGrouping('category'));

    expect(result.current.grouping).toBe('category');
    expect(useBoardStore.getState().groupingByProject).toEqual({ p1: 'category' });
    expect(JSON.parse(localStorage.getItem('bmad-board-groupingByProject') ?? '{}')).toEqual({ p1: 'category' });
  });
});
