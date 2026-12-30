/**
 * Story 61.3: the board card's badge judgment and its session-starting actions, shared by the
 * board screen (CardContextMenu / ProjectBoardPage) and the Hammoc board tools — one judgment,
 * one prompt assembly, so the screen and the tools never build different prompts.
 *
 * Pure: the input is a board item (and, for the action list, the project's methodology). The
 * badge's display (label, color) stays in the client.
 */

import type { BoardItem, BoardItemType } from '../types/board.js';
import { statusMatches } from './statusMatch.js';

interface BoardBadgeCondition {
  field: keyof BoardItem;
  value: string;
}

export interface BoardBadgeRule {
  id: string;
  conditions: readonly BoardBadgeCondition[];
}

const status = (value: string): BoardBadgeCondition => ({ field: 'status', value });
const gate = (value: string): BoardBadgeCondition => ({ field: 'gateResult', value });
const kind = (value: BoardItemType): BoardBadgeCondition => ({ field: 'type', value });

/**
 * Ordered badge rules — first match wins. More specific conditions (more entries) come first.
 *
 * qa-fixed: gateFixState='applied' means a qa-fix marker matching the CURRENT gate says Dev
 * addressed it — QA re-review is pending. It shares gateResult with qa-failed/qa-concerns, so
 * its two entries MUST precede those so first-match-wins picks qa-fixed when the marker is
 * present. (Marker-based, never file mtime.)
 */
export const BOARD_BADGE_RULES: readonly BoardBadgeRule[] = [
  // QA gate compound badges (status + gateResult [+ gateFixState])
  { id: 'qa-fixed', conditions: [status('Ready for Review'), gate('FAIL'), { field: 'gateFixState', value: 'applied' }] },
  { id: 'qa-fixed', conditions: [status('Ready for Review'), gate('CONCERNS'), { field: 'gateFixState', value: 'applied' }] },
  // Ready for Review variants
  { id: 'qa-failed', conditions: [status('Ready for Review'), gate('FAIL')] },
  { id: 'qa-concerns', conditions: [status('Ready for Review'), gate('CONCERNS')] },
  { id: 'qa-passed', conditions: [status('Ready for Review'), gate('PASS')] },
  { id: 'qa-waived', conditions: [status('Ready for Review'), gate('WAIVED')] },
  // Single-field badges (status only) — order doesn't matter among these
  { id: 'open', conditions: [status('Open')] },
  { id: 'draft', conditions: [status('Draft')] },
  { id: 'approved', conditions: [status('Approved')] },
  { id: 'in-progress', conditions: [status('In Progress')] },
  { id: 'in-progress', conditions: [status('InProgress')] },
  { id: 'blocked', conditions: [status('Blocked')] },
  { id: 'ready-for-review', conditions: [status('Ready for Review')] },
  { id: 'ready-for-done', conditions: [status('Ready for Done')] },
  { id: 'done', conditions: [status('Done')] },
  { id: 'closed', conditions: [status('Closed')] },
  { id: 'promoted', conditions: [status('Promoted')] },
  // Story BS-55: GroveSpec 1.0 packages and works keep the statuses GroveSpec writes, matched by
  // kind. Where the meaning is the board's own they take its badge; `todo` (not started) and
  // `fixing` (fixing what the review found) are new. None of these spellings — a package's are
  // lowercase, a work's `Todo` and bare `Review` — is one a rule above matches, so they sit last
  // and the badge list keeps its order; a work's `In Progress` and `Done` take the rules above.
  { id: 'todo', conditions: [kind('package'), status('planned')] },
  { id: 'in-progress', conditions: [kind('package'), status('open')] },
  { id: 'fixing', conditions: [kind('package'), status('fix')] },
  { id: 'ready-for-review', conditions: [kind('package'), status('review')] },
  { id: 'closed', conditions: [kind('package'), status('closed')] },
  { id: 'todo', conditions: [kind('work'), status('Todo')] },
  { id: 'ready-for-review', conditions: [kind('work'), status('Review')] },
  // Story BS-57: a WeaveDoc item is waiting on a person until a WeaveDoc skill closes it — then the
  // next read drops it. `open` is WeaveDoc's word; matched by kind, so no other card takes it.
  { id: 'open', conditions: [kind('weavedoc'), status('open')] },
];

/** The badge id of an item that matches no rule. */
export const BOARD_FALLBACK_BADGE_ID = 'unknown';

/** All badge ids, unique, in rule order. */
export const BOARD_BADGE_IDS: readonly string[] = [...new Set(BOARD_BADGE_RULES.map((r) => r.id))];

/** Which badge applies to a board item — the first matching rule, else `unknown`. */
export function resolveBoardBadgeId(item: BoardItem): string {
  for (const rule of BOARD_BADGE_RULES) {
    const match = rule.conditions.every((cond) => {
      const fieldValue = item[cond.field];
      return statusMatches(fieldValue != null ? String(fieldValue) : null, cond.value);
    });
    if (match) return rule.id;
  }
  return BOARD_FALLBACK_BADGE_ID;
}

// ── Card actions ────────────────────────────────────────────────────────────────────────────

/** Every session-starting card action (the board card menu's run items). */
export const BOARD_CARD_ACTION_IDS = [
  'quick-fix',
  'grovespec-work',
  'promote-to-story',
  'promote-to-epic',
  'resume-dev',
  'commit-and-done',
  'validate-and-fix',
  'validate-only',
  'start-dev',
  'mark-done',
  'apply-qa-fixes',
  'qa-review',
  'create-next-story',
] as const;
export type BoardCardActionId = (typeof BOARD_CARD_ACTION_IDS)[number];

export interface BoardCardAction {
  id: BoardCardActionId;
  /** false = shown but blocked (the menu greys it out); `reason` says why. */
  enabled: boolean;
  reason?: string;
}

export interface BoardCardActionContext {
  /** The project's methodology (`bmad`, `grovespec`, …) — promote is BMad-only, GroveSpec work GroveSpec-only. */
  methodology?: string;
}

const on = (id: BoardCardActionId): BoardCardAction => ({ id, enabled: true });

/**
 * The session-starting actions a card offers, in the card menu's order and under its
 * conditions. Menu items that start no session (edit, close, reopen, mark done, delete, view
 * an epic's stories) are not card actions and are not listed.
 */
export function boardCardActionsFor(item: BoardItem, ctx: BoardCardActionContext = {}): BoardCardAction[] {
  const badge = resolveBoardBadgeId(item);
  const isGrovespec = ctx.methodology === 'grovespec';

  if (item.type === 'issue') {
    if (badge === 'open') {
      const actions = [on('quick-fix')];
      if (isGrovespec) actions.push(on('grovespec-work'));
      if (ctx.methodology === 'bmad') {
        actions.push(
          item.linkedStory
            ? { id: 'promote-to-story', enabled: false, reason: `already promoted to story ${item.linkedStory}` }
            : on('promote-to-story'),
          item.linkedEpic
            ? { id: 'promote-to-epic', enabled: false, reason: `already promoted to epic ${item.linkedEpic}` }
            : on('promote-to-epic'),
        );
      }
      return actions;
    }
    if (badge === 'in-progress') {
      const actions = [on('resume-dev')];
      // No link yet (the route was never confirmed) → offer the GroveSpec entry again.
      if (isGrovespec && !item.linkedGrovespecNodes?.length) actions.push(on('grovespec-work'));
      return actions;
    }
    if (badge === 'ready-for-done') return [on('commit-and-done')];
    return [];
  }

  if (item.type === 'story') {
    switch (badge) {
      case 'draft':
        return [on('validate-and-fix'), on('validate-only')];
      case 'approved':
        return [on('start-dev'), on('validate-and-fix'), on('validate-only')];
      case 'in-progress':
        return [on('resume-dev')];
      case 'qa-passed':
      case 'qa-waived':
        // Commit & complete, complete, then a QA review re-request.
        return [on('commit-and-done'), on('mark-done'), on('qa-review')];
      case 'qa-failed':
      case 'qa-concerns':
        // Apply fixes is always offered. With no qa-fix marker for the current gate
        // (gateFixState undefined) Dev may already have fixed it, so re-review too; a
        // 'needed' marker means QA flagged it and it is unaddressed → apply fixes only.
        return item.gateFixState !== 'needed' ? [on('apply-qa-fixes'), on('qa-review')] : [on('apply-qa-fixes')];
      case 'qa-fixed':
      case 'ready-for-review':
      case 'ready-for-done':
        return [on('qa-review')];
      default:
        return [];
    }
  }

  if (item.type === 'epic') return badge !== 'done' ? [on('create-next-story')] : [];
  // GroveSpec packages and works (Story BS-55) and WeaveDoc items (Story BS-57) are read-only cards —
  // their methodology's own skills move them.
  return [];
}

export interface BoardCardActionPlan {
  /** The status the item is moved to before the session starts (issue file / story Status line). */
  statusChange?: string;
  /** The new session's first message — a `%snippet` reference with its argument. */
  message: string;
}

/** The project-relative issue file a card action names. */
export function boardIssueFile(item: BoardItem): string {
  return item.externalRef || `docs/issues/${item.id}.md`;
}

/**
 * What one card action does: the status to set first (if any) and the first message. Undefined
 * when the action does not belong to the item's type. Whether the action is offered right now
 * is `boardCardActionsFor`'s judgment.
 */
export function boardCardActionPlan(item: BoardItem, action: BoardCardActionId): BoardCardActionPlan | undefined {
  if (item.type === 'issue') {
    const file = boardIssueFile(item);
    switch (action) {
      case 'quick-fix':
        return { statusChange: 'In Progress', message: `%quick-fix-issue ${file}` };
      case 'grovespec-work':
        return { statusChange: 'In Progress', message: `%grovespec-issue ${file}` };
      case 'promote-to-story':
        return { statusChange: 'Promoted', message: `%promote-to-story ${file}` };
      case 'promote-to-epic':
        return { statusChange: 'Promoted', message: `%promote-to-epic ${file}` };
      case 'resume-dev':
        // A GroveSpec-linked issue resumes in the link-aware session (BS-42).
        return { message: item.linkedGrovespecNodes?.length ? `%grovespec-issue ${file}` : `%quick-fix-issue ${file}` };
      case 'commit-and-done':
        // Issues are methodology-neutral: the agent-free variant keyed by the issue file.
        return { message: `%commit-and-done-issue ${file}` };
      default:
        return undefined;
    }
  }

  if (item.type === 'story') {
    const n = item.id.replace(/^story-/, '');
    switch (action) {
      case 'validate-and-fix':
        return { message: `%validate-and-fix ${n}` };
      case 'validate-only':
        return { message: `%validate-story ${n}` };
      case 'start-dev':
        return { statusChange: 'In Progress', message: `%develop-story ${n}` };
      case 'resume-dev':
        return { message: `%develop-story ${n}` };
      case 'commit-and-done':
        return { message: `%commit-and-done ${n}` };
      case 'mark-done':
        return { message: `%mark-done ${n}` };
      case 'apply-qa-fixes':
        return { message: `%apply-qa-fixes ${n}` };
      case 'qa-review':
        return { message: `%qa-review ${n}` };
      default:
        return undefined;
    }
  }

  if (item.type === 'epic' && action === 'create-next-story') {
    return { message: `%draft-story ${item.epicNumber ?? item.id.replace(/^epic-/, '')}` };
  }
  return undefined;
}
