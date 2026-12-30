/**
 * Story BS-56: the board's category view — which column an item goes to, and which columns a
 * methodology's board has.
 */
import { describe, it, expect } from 'vitest';
import type { BoardItem } from '../../types/board.js';
import {
  boardCategoryColumnId,
  boardCategoryIds,
  boardCategoryOf,
  defaultBoardGrouping,
} from '../boardCategory.js';

const item = (over: Partial<BoardItem>): BoardItem => ({ id: 'X', type: 'issue', title: 't', status: 'Open', ...over });

describe('boardCategoryOf', () => {
  it.each([
    [{ type: 'epic' as const }, 'epic'],
    [{ type: 'story' as const }, 'story'],
    [{ type: 'package' as const }, 'package'],
    [{ type: 'work' as const }, 'work'],
    [{ type: 'issue' as const, issueType: 'bug' as const }, 'bug'],
    [{ type: 'issue' as const, issueType: 'improvement' as const }, 'improvement'],
    [{ type: 'issue' as const }, 'issue'],
  ])('%o → %s', (over, expected) => {
    expect(boardCategoryOf(item(over))).toBe(expected);
  });

  it('puts a kind it does not know in `other`, never among the issues', () => {
    expect(boardCategoryOf(item({ type: 'mystery' as BoardItem['type'] }))).toBe('other');
  });
});

describe('boardCategoryIds', () => {
  it('leads with the methodology kinds, then the issue types', () => {
    expect(boardCategoryIds({ methodology: 'bmad' })).toEqual(['epic', 'story', 'bug', 'improvement', 'issue']);
    expect(boardCategoryIds({ methodology: 'grovespec', grovespecPackages: true })).toEqual([
      'package',
      'work',
      'bug',
      'improvement',
      'issue',
    ]);
  });

  it('WeaveDoc: conflicts, questions, gaps, the human queue, then the issue types (Story BS-57)', () => {
    expect(boardCategoryIds({ methodology: 'weavedoc' })).toEqual([
      'conflict',
      'question',
      'gap',
      'humanQueue',
      'bug',
      'improvement',
      'issue',
    ]);
    expect(boardCategoryOf(item({ type: 'weavedoc', weavedoc: { kind: 'gap', file: 'gaps.md' } }))).toBe('gap');
    expect(boardCategoryOf(item({ type: 'weavedoc' }))).toBe('other');
  });

  it('a GroveSpec board without packages (format 1) and a board without a methodology have the issue types only', () => {
    expect(boardCategoryIds({ methodology: 'grovespec', grovespecPackages: false })).toEqual(['bug', 'improvement', 'issue']);
    expect(boardCategoryIds({ methodology: 'none' })).toEqual(['bug', 'improvement', 'issue']);
    expect(boardCategoryIds({})).toEqual(['bug', 'improvement', 'issue']);
  });
});

describe('the rest', () => {
  it('category column ids carry their own prefix', () => {
    expect(boardCategoryColumnId('bug')).toBe('category:bug');
  });

  it('a WeaveDoc board opens by kind; every other methodology on the status view (Story BS-57)', () => {
    expect(defaultBoardGrouping('weavedoc')).toBe('category');
    for (const m of ['bmad', 'grovespec', 'none', undefined]) expect(defaultBoardGrouping(m)).toBe('status');
  });
});
