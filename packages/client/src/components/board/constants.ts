/**
 * Board shared constants — Badge display and resolution
 * [Source: Story 21.2 - QA recommendation, Badge-based column mapping]
 *
 * Story 61.3: which badge applies (the ordered rules) is judged in @hammoc/shared, shared with
 * the server's board tools; this module only attaches the badge's display.
 */

import type { BoardCardAction, BoardCardActionId, BoardItem, WeavedocBoardKind } from '@hammoc/shared';
import { BOARD_BADGE_IDS, resolveBoardBadgeId, statusName } from '@hammoc/shared';

export interface BadgeDefinition {
  id: string;
  label: string;
  colorClass: string;
}

// Badge display by id. qa-fixed: a qa-fix marker matching the current gate says Dev addressed
// it — QA re-review is pending (marker-based, never file mtime).
const BADGE_DISPLAY: Record<string, Omit<BadgeDefinition, 'id'>> = {
  'qa-fixed': { label: 'QA Fixed', colorClass: 'bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-400' },
  'qa-failed': { label: 'QA Failed', colorClass: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400' },
  'qa-concerns': { label: 'QA Concerns', colorClass: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400' },
  'qa-passed': { label: 'QA Passed', colorClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400' },
  'qa-waived': { label: 'QA Waived', colorClass: 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-400' },
  'open': { label: 'Open', colorClass: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300' },
  'draft': { label: 'Draft', colorClass: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-300' },
  'approved': { label: 'Approved', colorClass: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  'in-progress': { label: 'In Progress', colorClass: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400' },
  'blocked': { label: 'Blocked', colorClass: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
  'ready-for-review': { label: 'Ready for Review', colorClass: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400' },
  'ready-for-done': { label: 'Ready for Done', colorClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400' },
  'done': { label: 'Done', colorClass: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' },
  'closed': { label: 'Closed', colorClass: 'bg-gray-200 text-gray-600 dark:bg-gray-600 dark:text-gray-400' },
  'promoted': { label: 'Promoted', colorClass: 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400' },
  // GroveSpec 1.0 (Story BS-55): a planned package or a work not started · a package being fixed.
  'todo': { label: 'To Do', colorClass: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-300' },
  'fixing': { label: 'Fixing', colorClass: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400' },
};

// Fallback badge for items that don't match any rule
export const FALLBACK_BADGE: BadgeDefinition = {
  id: 'unknown',
  label: 'Unknown',
  colorClass: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
};

/**
 * Resolve which badge applies to a board item (the shared first-match judgment) with its
 * display. Returns FALLBACK_BADGE if no rule matches (label falls back to the status name of
 * item.status, without its trailing note).
 */
export function resolveBadge(item: BoardItem): BadgeDefinition {
  const id = resolveBoardBadgeId(item);
  const display = BADGE_DISPLAY[id];
  if (display) return { id, ...display };
  return { ...FALLBACK_BADGE, label: statusName(item.status) };
}

/** All unique badge IDs for use in config UI */
export const ALL_BADGE_IDS = [...BOARD_BADGE_IDS];

/** Lookup badge display by ID */
export function getBadgeById(id: string): BadgeDefinition | undefined {
  const display = BADGE_DISPLAY[id];
  return display ? { id, ...display } : undefined;
}

/**
 * The card actions the board's badge-driven workflow callback (`onWorkflowAction`) serves. On a
 * card it handles the first of these in menu order — resume / start dev, complete, apply QA
 * fixes, QA review, or a draft's validate-only; a later one keeps its own callback (a QA review
 * re-request, an approved story's validate-only).
 */
const WORKFLOW_CALLBACK_ACTIONS: ReadonlySet<BoardCardActionId> = new Set([
  'resume-dev',
  'start-dev',
  'mark-done',
  'apply-qa-fixes',
  'qa-review',
  'validate-only',
]);

/** The card action the workflow callback runs for a card's shared action list (Story 61.3). */
export function workflowCardAction(actions: readonly BoardCardAction[]): BoardCardActionId | undefined {
  return actions.find((a) => WORKFLOW_CALLBACK_ACTIONS.has(a.id))?.id;
}

/**
 * A WeaveDoc card's kind badge (Story BS-57) — `[C]` conflict (red: it blocks shipping), `[Q]`
 * question, `[G]` gap, `[H]` human queue. Shared by the card and its processing dialog.
 */
export const WEAVEDOC_KIND_BADGE: Record<WeavedocBoardKind, { label: string; className: string }> = {
  conflict: { label: '[C]', className: 'bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300' },
  question: { label: '[Q]', className: 'bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-300' },
  gap: { label: '[G]', className: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300' },
  humanQueue: { label: '[H]', className: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300' },
};
