/**
 * RU-04.2.1 v2 #10 (Story 65.4) — a step that runs more than once under one
 * action id (GroveSpec review after a fix, BMad validate-only) records its
 * target's round, and a finished conversation from an earlier round is not
 * shown as the stalled one. A conversation that ended with its round unchanged
 * still is.
 *
 * verify3: the same holds for every step offered again under its id after a
 * normal pass — BMad QA fixes after a second FAIL, an approved story's
 * validate-and-fix, and a GroveSpec fix after a second review.
 */

import { describe, expect, it } from 'vitest';
import type { BmadStatusResponse, GrovespecReviewCycle, GrovespecStatusResponse, SessionOriginEntry } from '@hammoc/shared';
import { bmadLaunchRound, grovespecLaunchRound, launchedSessionsFor } from '../dashboardLaunches';
import { grovespecStatusV2 } from '../../test-utils/grovespecV2Fixtures';

const NOW = Date.parse('2026-10-22T12:00:00.000Z');
const ended = (origin: string, round: string | undefined): SessionOriginEntry => ({
  sessionId: 's1',
  origin,
  ...(round !== undefined && { round }),
  startedAt: new Date(NOW - 60_000).toISOString(),
});

const grovespec = (status: string, cycle?: Partial<GrovespecReviewCycle>): GrovespecStatusResponse =>
  ({
    tree: [{ id: 'TASK-1', name: 'root', status: 'approved', blockedBy: [], children: [{ id: 'TASK-4', name: 'leaf', status, blockedBy: [], children: [] }] }],
    reviews: cycle ? [{ nodeId: 'TASK-4', kind: 'review', openIssues: [], adjudications: [], ...cycle }] : [],
  }) as unknown as GrovespecStatusResponse;

const bmad = (status: string, revision: string): BmadStatusResponse =>
  ({ epics: [{ number: 5, name: 'E', stories: [{ file: '5.2.story.md', status, revision }] }] }) as unknown as BmadStatusResponse;

describe('GroveSpec review → fix → review', () => {
  const action = 'grovespec:review:TASK-4';

  it('the first review, finished, is not the stalled work of the second review', () => {
    // Started on an implemented node with no review record yet.
    const started = grovespecLaunchRound(grovespec('implemented'), action)!;
    // It left open issues, the fix ran: the node is fixed and the record moved on.
    const now = grovespecLaunchRound(grovespec('fixed', { round: 3, status: 'in-progress', openIssues: [{ what: 'x' }] }), action);

    expect(launchedSessionsFor([ended(action, started)], action, NOW, now)).toEqual([]);
  });

  it('a later review on a fixed node is told from the one before it by the record', () => {
    const second = grovespecLaunchRound(grovespec('fixed', { round: 3, status: 'in-progress' }), action)!;
    const third = grovespecLaunchRound(grovespec('fixed', { round: 6, status: 'in-progress' }), action);

    expect(launchedSessionsFor([ended(action, second)], action, NOW, third)).toEqual([]);
  });

  it('a review that ended without moving its record is still the stalled one', () => {
    const state = grovespec('fixed', { round: 3, status: 'in-progress' });
    const round = grovespecLaunchRound(state, action)!;

    expect(launchedSessionsFor([ended(action, round)], action, NOW, grovespecLaunchRound(state, action))).toHaveLength(1);
  });

  it('a running review is the button\'s work whatever the round', () => {
    const running = { ...ended(action, 'old'), isStreaming: true };
    expect(launchedSessionsFor([running], action, NOW, 'new')).toHaveLength(1);
  });

  it('steps that do not repeat under one id carry no round', () => {
    expect(grovespecLaunchRound(grovespec('draft'), 'grovespec:verify:TASK-4')).toBeNull();
  });
});

describe('BMad validate-only', () => {
  const action = 'bmad:validate-story:5.2';

  it('after the person edits the story, the earlier validation is not the stalled work', () => {
    const started = bmadLaunchRound(bmad('Draft', 'aaa'), action)!;
    const now = bmadLaunchRound(bmad('Draft', 'bbb'), action);

    expect(launchedSessionsFor([ended(action, started)], action, NOW, now)).toEqual([]);
  });

  it('with the story unchanged, the ended validation still counts', () => {
    const round = bmadLaunchRound(bmad('Draft', 'aaa'), action)!;

    expect(launchedSessionsFor([ended(action, round)], action, NOW, round)).toHaveLength(1);
  });

  it('a step that moves its story on keeps the step-only rule', () => {
    expect(bmadLaunchRound(bmad('In Progress', 'aaa'), 'bmad:continue-dev:5.2')).toBeNull();
    expect(launchedSessionsFor([ended('bmad:continue-dev:5.2', undefined)], 'bmad:continue-dev:5.2', NOW, null)).toHaveLength(1);
  });
});

describe('steps offered again after a normal pass (verify3)', () => {
  it('BMad QA fixes: the first round of fixes, finished, is not the stalled work of the second', () => {
    const action = 'bmad:review-apply-fixes:5.2';
    // Fixes applied (marker written), re-review failed again (QA Results written): the story moved on.
    const started = bmadLaunchRound(bmad('Review', 'aaa'), action);
    const now = bmadLaunchRound(bmad('Review', 'ccc'), action);

    expect(started).not.toBeNull();
    expect(launchedSessionsFor([ended(action, started!)], action, NOW, now)).toEqual([]);
    expect(launchedSessionsFor([ended(action, started!)], action, NOW, started)).toHaveLength(1);
  });

  it('BMad approved validate-and-fix: after it fixed the story, the earlier pass is not the stalled work', () => {
    const action = 'bmad:validate-fix-approved-story:5.2';
    const started = bmadLaunchRound(bmad('Approved', 'r1'), action);
    const now = bmadLaunchRound(bmad('Approved', 'r2'), action);

    expect(started).not.toBeNull();
    expect(launchedSessionsFor([ended(action, started!)], action, NOW, now)).toEqual([]);
    expect(launchedSessionsFor([ended(action, started!)], action, NOW, started)).toHaveLength(1);
  });

  it('GroveSpec fix: the first fix, finished, is not the stalled work of the fix after the second review', () => {
    const action = 'grovespec:fix:TASK-4';
    const started = grovespecLaunchRound(grovespec('reviewed', { round: 1, status: 'in-progress', openIssues: [{ what: 'x' }] }), action);
    const now = grovespecLaunchRound(grovespec('reviewed', { round: 2, status: 'in-progress', openIssues: [{ what: 'y' }] }), action);

    expect(started).not.toBeNull();
    expect(launchedSessionsFor([ended(action, started!)], action, NOW, now)).toEqual([]);
    expect(launchedSessionsFor([ended(action, started!)], action, NOW, started)).toHaveLength(1);
  });
});

describe('GroveSpec 1.0 (format 2): a package\'s review → fix → review', () => {
  /** WP-1 at `status`, with its review record when given. */
  const v2 = (status: string, cycle?: Partial<GrovespecReviewCycle>) => {
    const data = grovespecStatusV2({
      reviews: cycle ? [{ nodeId: 'WP-1', kind: 'review', openIssues: [], adjudications: [], ...cycle }] : [],
    });
    data.packages[0] = { ...data.packages[0], status };
    return data;
  };
  const action = 'grovespec:review:WP-1';

  it('the round is the package status and its review record\'s progress', () => {
    expect(grovespecLaunchRound(v2('open'), action)).toBe('open|none');
    expect(
      grovespecLaunchRound(
        v2('review', { round: 2, status: 'passed', consecutivePasses: 1, approvedBy: 'pending', reviewedCommit: 'abc1234' }),
        action,
      ),
    ).toBe('review|2,passed,1,0,pending,abc1234');
    expect(grovespecLaunchRound(v2('fix', { round: 1, status: 'in-progress', openIssues: [{ what: 'x' }] }), 'grovespec:fix:WP-1')).toBe(
      'fix|1,in-progress,,1,,',
    );
  });

  it('the first review, finished, is not the stalled work of the review after the fix', () => {
    const started = grovespecLaunchRound(v2('review'), action)!;
    const now = grovespecLaunchRound(v2('review', { round: 2, status: 'in-progress' }), action);

    expect(launchedSessionsFor([ended(action, started)], action, NOW, now)).toEqual([]);
    expect(launchedSessionsFor([ended(action, started)], action, NOW, started)).toHaveLength(1);
  });

  it('steps that do not repeat under one id carry no round', () => {
    for (const step of ['start', 'build', 'approve']) {
      expect(grovespecLaunchRound(v2('open'), `grovespec:${step}:WP-1`)).toBeNull();
    }
  });

  it('a target that is no package of the project carries no round — format 2 reviews packages, not nodes', () => {
    expect(grovespecLaunchRound(v2('open'), 'grovespec:review:WP-9')).toBeNull();
    expect(grovespecLaunchRound(v2('open'), 'grovespec:review:TASK-2')).toBeNull();
  });
});
