/**
 * Story BS-56: the board's category view — columns by kind of work instead of by status.
 *
 * A category is the item's own kind (epic, story, work package, work) or, for an issue, its issue
 * type (bug, improvement, unclassified). The columns come from the methodology, not from the items
 * on the board, so an empty column still says "none of these" instead of vanishing.
 *
 * Story BS-57: a WeaveDoc item's category is its kind — conflict, question, gap, human queue — and
 * a WeaveDoc board opens in this view.
 */

import type { BoardItem } from '../types/board.js';

/** Every category, in column order. */
export const BOARD_CATEGORY_IDS = [
  'epic',
  'story',
  'package',
  'work',
  'conflict',
  'question',
  'gap',
  'humanQueue',
  'bug',
  'improvement',
  'issue',
  'other',
] as const;
export type BoardCategoryId = (typeof BOARD_CATEGORY_IDS)[number];

/** How the board splits its columns. */
export const BOARD_GROUPINGS = ['status', 'category'] as const;
export type BoardGrouping = (typeof BOARD_GROUPINGS)[number];

/** Category column ids never collide with status column ids — the saved card order keeps them apart. */
export const BOARD_CATEGORY_COLUMN_PREFIX = 'category:';

export function boardCategoryColumnId(category: BoardCategoryId): string {
  return `${BOARD_CATEGORY_COLUMN_PREFIX}${category}`;
}

/** The category an item belongs to. A kind the category view does not know is `other`, never an issue. */
export function boardCategoryOf(item: BoardItem): BoardCategoryId {
  switch (item.type) {
    case 'epic':
    case 'story':
    case 'package':
    case 'work':
      return item.type;
    case 'issue':
      return item.issueType === 'bug' ? 'bug' : item.issueType === 'improvement' ? 'improvement' : 'issue';
    case 'weavedoc':
      return item.weavedoc?.kind ?? 'other';
    default:
      return 'other';
  }
}

export interface BoardCategoryContext {
  methodology?: string | null;
  /** A GroveSpec project whose board carries work packages (format 2, GroveSpec 1.0). */
  grovespecPackages?: boolean;
}

/**
 * The category columns of a board, in order: the methodology's own kinds first, then the issue
 * types. `other` is not here — it is added only when an item of an unknown kind is on the board.
 */
export function boardCategoryIds(context: BoardCategoryContext): BoardCategoryId[] {
  const lead: BoardCategoryId[] =
    context.methodology === 'bmad'
      ? ['epic', 'story']
      : context.methodology === 'grovespec' && context.grovespecPackages
        ? ['package', 'work']
        : context.methodology === 'weavedoc'
          ? ['conflict', 'question', 'gap', 'humanQueue']
          : [];
  return [...lead, 'bug', 'improvement', 'issue'];
}

/**
 * The grouping a project's board opens in until the person picks one there. A WeaveDoc item never
 * moves between status columns (it is open until ruled, then gone), so its board opens by kind.
 */
export function defaultBoardGrouping(methodology?: string | null): BoardGrouping {
  return methodology === 'weavedoc' ? 'category' : 'status';
}
