/**
 * Story 61.3: the shared board judgment — badge rules (first match wins), the card actions per
 * kind × badge × methodology × flags in menu order, and each action's plan (status first,
 * first message).
 */
import { describe, it, expect } from 'vitest';
import type { BoardItem } from '../../types/board.js';
import {
  BOARD_BADGE_IDS,
  boardCardActionPlan,
  boardCardActionsFor,
  resolveBoardBadgeId,
  type BoardCardAction,
} from '../boardCardActions.js';
import { statusMatches, statusName } from '../statusMatch.js';

const issue = (over: Partial<BoardItem> = {}): BoardItem => ({ id: 'ISSUE-7', type: 'issue', title: 't', status: 'Open', ...over });
const story = (over: Partial<BoardItem> = {}): BoardItem => ({ id: 'story-61.3', type: 'story', title: 't', status: 'Draft', ...over });
const epic = (over: Partial<BoardItem> = {}): BoardItem => ({ id: 'epic-61', type: 'epic', title: 't', status: 'In Progress', epicNumber: 61, ...over });
const ids = (actions: BoardCardAction[]) => actions.map((a) => (a.enabled ? a.id : `${a.id}(blocked)`));

describe('statusMatch', () => {
  it('matches exactly or as a prefix followed by a space', () => {
    expect(statusMatches('Ready for Review', 'Ready for Review')).toBe(true);
    expect(statusMatches('Ready for Review (QA fixes applied — X-1)', 'Ready for Review')).toBe(true);
    expect(statusMatches('Ready for Reviewed', 'Ready for Review')).toBe(false);
    expect(statusMatches(null, 'Done')).toBe(false);
    expect(statusMatches(undefined, 'Done')).toBe(false);
  });

  it('statusName drops the trailing note', () => {
    expect(statusName('Deferred — waiting on Epic 10')).toBe('Deferred');
    expect(statusName('Paused: owner review')).toBe('Paused');
  });
});

describe('resolveBoardBadgeId', () => {
  it.each<[Partial<BoardItem>, string]>([
    [{ status: 'Ready for Review', gateResult: 'FAIL', gateFixState: 'applied' }, 'qa-fixed'],
    [{ status: 'Ready for Review', gateResult: 'CONCERNS', gateFixState: 'applied' }, 'qa-fixed'],
    [{ status: 'Ready for Review', gateResult: 'FAIL', gateFixState: 'needed' }, 'qa-failed'],
    [{ status: 'Ready for Review', gateResult: 'FAIL' }, 'qa-failed'],
    [{ status: 'Ready for Review', gateResult: 'CONCERNS' }, 'qa-concerns'],
    [{ status: 'Ready for Review', gateResult: 'PASS' }, 'qa-passed'],
    [{ status: 'Ready for Review', gateResult: 'WAIVED' }, 'qa-waived'],
    [{ status: 'Ready for Review (QA fixes applied — A-1)', gateResult: 'PASS' }, 'qa-passed'],
    [{ status: 'Open' }, 'open'],
    [{ status: 'Draft' }, 'draft'],
    [{ status: 'Approved' }, 'approved'],
    [{ status: 'In Progress' }, 'in-progress'],
    [{ status: 'InProgress' }, 'in-progress'],
    [{ status: 'Blocked' }, 'blocked'],
    [{ status: 'Ready for Review' }, 'ready-for-review'],
    [{ status: 'Ready for Done' }, 'ready-for-done'],
    [{ status: 'Done' }, 'done'],
    [{ status: 'Closed' }, 'closed'],
    [{ status: 'Promoted' }, 'promoted'],
    [{ status: 'Done (2026-10-01)' }, 'done'],
    [{ status: 'Deferred — later' }, 'unknown'],
    [{ status: 'Doneish' }, 'unknown'],
  ])('%j → %s', (over, badge) => {
    expect(resolveBoardBadgeId(story(over))).toBe(badge);
  });

  it('lists every badge id once, in rule order', () => {
    expect(BOARD_BADGE_IDS).toEqual([
      'qa-fixed', 'qa-failed', 'qa-concerns', 'qa-passed', 'qa-waived', 'open', 'draft', 'approved',
      'in-progress', 'blocked', 'ready-for-review', 'ready-for-done', 'done', 'closed', 'promoted',
      'todo', 'fixing',
    ]);
  });

  // Story BS-55: GroveSpec's own statuses, matched by kind — a package's are lowercase.
  it.each<[BoardItem['type'], string, string]>([
    ['package', 'planned', 'todo'],
    ['package', 'open', 'in-progress'],
    ['package', 'fix', 'fixing'],
    ['package', 'review', 'ready-for-review'],
    ['package', 'closed', 'closed'],
    ['package', 'Open', 'open'],
    ['package', 'dropped', 'unknown'],
    ['work', 'Todo', 'todo'],
    ['work', 'In Progress', 'in-progress'],
    ['work', 'Review', 'ready-for-review'],
    ['work', 'Done', 'done'],
  ])('%s %s → %s', (type, status, badge) => {
    expect(resolveBoardBadgeId({ id: 'WP-1', type, title: 't', status })).toBe(badge);
  });

  it('keeps GroveSpec spellings off the other kinds', () => {
    expect(resolveBoardBadgeId(story({ status: 'planned' }))).toBe('unknown');
    expect(resolveBoardBadgeId(issue({ status: 'Todo' }))).toBe('unknown');
    expect(resolveBoardBadgeId(story({ status: 'Review' }))).toBe('unknown');
  });
});

describe('boardCardActionsFor — GroveSpec packages and works (Story BS-55)', () => {
  it('offers nothing: the cards are read-only on every board', () => {
    for (const status of ['planned', 'open', 'review', 'fix', 'closed']) {
      for (const methodology of ['grovespec', 'bmad', undefined]) {
        expect(boardCardActionsFor({ id: 'WP-1', type: 'package', title: 't', status }, { methodology })).toEqual([]);
      }
    }
    for (const status of ['Todo', 'In Progress', 'Review', 'Done']) {
      expect(boardCardActionsFor({ id: 'WP-1/W1', type: 'work', title: 't', status }, { methodology: 'grovespec' })).toEqual([]);
    }
  });

  it('has no plan for any action', () => {
    const work: BoardItem = { id: 'WP-1/W1', type: 'work', title: 't', status: 'Todo' };
    const pkg: BoardItem = { id: 'WP-1', type: 'package', title: 't', status: 'open' };
    for (const action of ['start-dev', 'resume-dev', 'mark-done', 'qa-review', 'create-next-story', 'quick-fix'] as const) {
      expect(boardCardActionPlan(work, action)).toBeUndefined();
      expect(boardCardActionPlan(pkg, action)).toBeUndefined();
    }
  });
});

describe('boardCardActionsFor — issues', () => {
  it.each<[string | undefined, string[]]>([
    ['bmad', ['quick-fix', 'promote-to-story', 'promote-to-epic']],
    ['grovespec', ['quick-fix', 'grovespec-work']],
    ['weavedoc', ['quick-fix']],
    [undefined, ['quick-fix']],
  ])('open on a %s board → %j', (methodology, expected) => {
    expect(ids(boardCardActionsFor(issue(), { methodology }))).toEqual(expected);
  });

  it('promote is blocked (with a reason) once the issue has a linked story / epic', () => {
    const actions = boardCardActionsFor(issue({ linkedStory: '61.3', linkedEpic: '61' }), { methodology: 'bmad' });
    expect(ids(actions)).toEqual(['quick-fix', 'promote-to-story(blocked)', 'promote-to-epic(blocked)']);
    expect(actions[1].reason).toMatch(/61\.3/);
    expect(actions[2].reason).toMatch(/61/);
  });

  it('in progress: resume, plus GroveSpec work again only on a GroveSpec board with no linked node', () => {
    expect(ids(boardCardActionsFor(issue({ status: 'In Progress' }), { methodology: 'grovespec' }))).toEqual(['resume-dev', 'grovespec-work']);
    expect(ids(boardCardActionsFor(issue({ status: 'In Progress', linkedGrovespecNodes: ['TASK-2'] }), { methodology: 'grovespec' }))).toEqual(['resume-dev']);
    expect(ids(boardCardActionsFor(issue({ status: 'In Progress' }), { methodology: 'bmad' }))).toEqual(['resume-dev']);
  });

  it.each([['Ready for Done', ['commit-and-done']], ['Ready for Review', []], ['Closed', []], ['Done', []], ['Promoted', []]] as const)(
    '%s → %j',
    (status, expected) => {
      expect(ids(boardCardActionsFor(issue({ status }), { methodology: 'bmad' }))).toEqual(expected);
    },
  );
});

describe('boardCardActionsFor — stories', () => {
  it.each<[Partial<BoardItem>, string[]]>([
    [{ status: 'Draft' }, ['validate-and-fix', 'validate-only']],
    [{ status: 'Approved' }, ['start-dev', 'validate-and-fix', 'validate-only']],
    [{ status: 'In Progress' }, ['resume-dev']],
    [{ status: 'Ready for Review', gateResult: 'PASS' }, ['commit-and-done', 'mark-done', 'qa-review']],
    [{ status: 'Ready for Review', gateResult: 'WAIVED' }, ['commit-and-done', 'mark-done', 'qa-review']],
    [{ status: 'Ready for Review', gateResult: 'FAIL' }, ['apply-qa-fixes', 'qa-review']],
    [{ status: 'Ready for Review', gateResult: 'CONCERNS' }, ['apply-qa-fixes', 'qa-review']],
    [{ status: 'Ready for Review', gateResult: 'FAIL', gateFixState: 'needed' }, ['apply-qa-fixes']],
    [{ status: 'Ready for Review', gateResult: 'FAIL', gateFixState: 'applied' }, ['qa-review']],
    [{ status: 'Ready for Review' }, ['qa-review']],
    [{ status: 'Ready for Done' }, ['qa-review']],
    [{ status: 'Blocked' }, []],
    [{ status: 'Done' }, []],
    [{ status: 'Closed' }, []],
  ])('%j → %j', (over, expected) => {
    expect(ids(boardCardActionsFor(story(over), { methodology: 'bmad' }))).toEqual(expected);
  });
});

describe('boardCardActionsFor — epics', () => {
  it('offers the next story unless the epic is done', () => {
    expect(ids(boardCardActionsFor(epic()))).toEqual(['create-next-story']);
    expect(ids(boardCardActionsFor(epic({ status: 'Open' })))).toEqual(['create-next-story']);
    expect(ids(boardCardActionsFor(epic({ status: 'Done' })))).toEqual([]);
  });
});

describe('boardCardActionPlan', () => {
  it('issues: the issue file is externalRef, else docs/issues/<id>.md', () => {
    const ref = issue({ externalRef: 'work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'quick-fix')).toEqual({ statusChange: 'In Progress', message: '%quick-fix-issue work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(issue(), 'quick-fix')).toEqual({ statusChange: 'In Progress', message: '%quick-fix-issue docs/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'grovespec-work')).toEqual({ statusChange: 'In Progress', message: '%grovespec-issue work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'promote-to-story')).toEqual({ statusChange: 'Promoted', message: '%promote-to-story work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'promote-to-epic')).toEqual({ statusChange: 'Promoted', message: '%promote-to-epic work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'resume-dev')).toEqual({ message: '%quick-fix-issue work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan({ ...ref, linkedGrovespecNodes: ['T-1'] }, 'resume-dev')).toEqual({ message: '%grovespec-issue work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'commit-and-done')).toEqual({ message: '%commit-and-done-issue work/issues/ISSUE-7.md' });
    expect(boardCardActionPlan(ref, 'mark-done')).toBeUndefined();
  });

  it('stories: N is the id after "story-"', () => {
    const s = story({ id: 'story-BS-12' });
    expect(boardCardActionPlan(s, 'validate-and-fix')).toEqual({ message: '%validate-and-fix BS-12' });
    expect(boardCardActionPlan(s, 'validate-only')).toEqual({ message: '%validate-story BS-12' });
    expect(boardCardActionPlan(s, 'start-dev')).toEqual({ statusChange: 'In Progress', message: '%develop-story BS-12' });
    expect(boardCardActionPlan(s, 'resume-dev')).toEqual({ message: '%develop-story BS-12' });
    expect(boardCardActionPlan(s, 'commit-and-done')).toEqual({ message: '%commit-and-done BS-12' });
    expect(boardCardActionPlan(s, 'mark-done')).toEqual({ message: '%mark-done BS-12' });
    expect(boardCardActionPlan(s, 'apply-qa-fixes')).toEqual({ message: '%apply-qa-fixes BS-12' });
    expect(boardCardActionPlan(s, 'qa-review')).toEqual({ message: '%qa-review BS-12' });
    expect(boardCardActionPlan(s, 'quick-fix')).toBeUndefined();
  });

  it('epics: E is epicNumber, else the id after "epic-"', () => {
    expect(boardCardActionPlan(epic(), 'create-next-story')).toEqual({ message: '%draft-story 61' });
    expect(boardCardActionPlan(epic({ id: 'epic-7', epicNumber: undefined }), 'create-next-story')).toEqual({ message: '%draft-story 7' });
    expect(boardCardActionPlan(epic(), 'resume-dev')).toBeUndefined();
  });

  it('every offered action has a plan', () => {
    const items = [
      issue(), issue({ status: 'In Progress' }), issue({ status: 'Ready for Done' }),
      story(), story({ status: 'Approved' }), story({ status: 'In Progress' }),
      story({ status: 'Ready for Review', gateResult: 'PASS' }), story({ status: 'Ready for Review', gateResult: 'FAIL' }),
      story({ status: 'Ready for Review' }), epic(),
    ];
    for (const item of items) {
      for (const methodology of ['bmad', 'grovespec']) {
        for (const a of boardCardActionsFor(item, { methodology })) expect(boardCardActionPlan(item, a.id), `${item.id} ${a.id}`).toBeDefined();
      }
    }
  });
});
