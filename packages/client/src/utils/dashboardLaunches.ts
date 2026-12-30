/**
 * Which work a dashboard launch button already has going (pure) — a button
 * with work going opens that work instead of starting it a second time.
 *
 * - A loop button owns the runs launched under its labels that have not ended.
 * - A next-step button owns the conversations started for its action
 *   (`methodologyDashboardActions` ids, recorded by the button):
 *     · while one is running, any step of the same story / node — the story's
 *       status moving on mid-turn does not make the work separate;
 *     · once its turn ended, only the same step in the same round — the step
 *       still being offered means the work did not get there. A step that runs
 *       more than once under one id (a re-review, a second round of QA fixes,
 *       a validate pass, a GroveSpec review or fix after another round) records its target's round when it starts
 *       (bmad/grovespecLaunchRound); an ended conversation from an earlier round is not this
 *       button's work. A record without a round (an older one, or a step that
 *       does not repeat) counts on the step alone. An action naming no story or
 *       node is offered again for fresh work, so its ended conversation counts
 *       only within IDLE_UNTARGETED_WINDOW_MS of its start.
 * - A list not read yet is unknown (null), never empty.
 */

import {
  bmadStoryNum,
  buildGrovespecTreeMeta,
  isGrovespecV2,
  methodologyActionSettledId,
  methodologyActionTarget,
  type BmadStatusResponse,
  type GrovespecAnyStatusResponse,
  type RunnerInstanceRow,
  type SessionOriginEntry,
} from '@hammoc/shared';

export const IDLE_UNTARGETED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The run labels the loop cards launch under (the "label #N" display base). */
export const BMAD_LOOP_LABEL = 'bmad-auto';
export const GROVESPEC_LOOP_LABELS = { ask: 'grovespec-next', auto: 'grovespec-next-auto' } as const;
/** Both GroveSpec modes drive the same work, so either one's run counts for both buttons. */
export const GROVESPEC_LOOP_LABEL_LIST: readonly string[] = [GROVESPEC_LOOP_LABELS.ask, GROVESPEC_LOOP_LABELS.auto];

const ENDED_STATES = new Set<RunnerInstanceRow['state']>(['completed', 'aborted']);

/**
 * Top-level runs launched under one of `labels` that have not ended, newest
 * first. Null while the run list is unknown (not read yet, or its first read
 * failed) — unknown is not "nothing going", and a guard must not start on it.
 */
export function activeLoopRuns(rows: readonly RunnerInstanceRow[] | null, labels: readonly string[]): RunnerInstanceRow[] | null {
  if (!rows) return null;
  return rows
    .filter((row) => !row.parentInstanceId && row.label !== undefined && labels.includes(row.label) && !ENDED_STATES.has(row.state))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * BMad steps that run again on the same story under the same id: a QA re-review
 * (after fixes, or of a passed story), applying QA fixes (offered again when the
 * re-review fails again), a validate-only pass, which leaves the story as it was
 * until the person edits it, and an approved story's validate-and-fix, which
 * keeps it Approved. Each pass writes the story (QA Results, the fix marker, the
 * fixes) or follows an edit, so the story's content is the round.
 */
const BMAD_REPEATING_STEPS = new Set([
  'review-fixed',
  'request-qa-review',
  'review-apply-fixes',
  'validate-story',
  'validate-approved-story',
  'validate-fix-approved-story',
]);

/**
 * The round of a step's target, recorded when the step starts and compared
 * with the target's round now (launchedSessionsFor) — null for a step that
 * does not repeat under one id (it moves its target on when it finishes) or a
 * target not in the status.
 *
 * BMad re-review / validate-only: the story file's revision.
 */
export function bmadLaunchRound(data: BmadStatusResponse, actionId: string): string | null {
  const [kind, step, ...rest] = actionId.split(':');
  if (kind !== 'bmad' || !BMAD_REPEATING_STEPS.has(step)) return null;
  const target = rest.join(':');
  const story = data.epics.flatMap((e) => e.stories).find((s) => bmadStoryNum(s.file) === target);
  return story?.revision ? `rev:${story.revision}` : null;
}

/** GroveSpec steps that keep their id across rounds: review → fix → review → fix. */
const GROVESPEC_REPEATING_STEPS = new Set(['review', 'fix']);

/**
 * GroveSpec review / fix (review → fix → review → fix keeps each id): the
 * target's status — the node's (format 1) or the work package's (format 2) —
 * and its review record's progress. A pass that moved the record, even partway, is
 * progress — the next press resumes the cycle. See bmadLaunchRound.
 */
export function grovespecLaunchRound(data: GrovespecAnyStatusResponse, actionId: string): string | null {
  const [kind, step, ...rest] = actionId.split(':');
  if (kind !== 'grovespec' || !GROVESPEC_REPEATING_STEPS.has(step)) return null;
  const target = rest.join(':');
  const owner = isGrovespecV2(data)
    ? data.packages.find((p) => p.id === target)
    : buildGrovespecTreeMeta(data.tree).byId.get(target)?.node;
  if (!owner) return null;
  const cycle = data.reviews.find((r) => r.nodeId === target && r.kind === 'review');
  const record = cycle
    ? [cycle.round ?? '', cycle.status ?? '', cycle.consecutivePasses ?? '', cycle.openIssues.length, cycle.approvedBy ?? '', cycle.reviewedCommit ?? ''].join(',')
    : 'none';
  return `${owner.status ?? ''}|${record}`;
}

/**
 * Every conversation the action already has going — running ones first, then
 * newest first. Null while the conversation list is unknown (see activeLoopRuns).
 * `round` is the target's round now (bmadLaunchRound / grovespecLaunchRound) — null for a step without one.
 */
export function launchedSessionsFor(
  sessions: readonly SessionOriginEntry[] | null,
  actionId: string,
  now: number = Date.now(),
  round: string | null = null
): SessionOriginEntry[] | null {
  if (!sessions) return null;
  const step = methodologyActionSettledId(actionId);
  const target = methodologyActionTarget(actionId);
  const matches = sessions.filter((entry) => {
    if (entry.isStreaming) {
      return methodologyActionSettledId(entry.origin) === step || (target !== null && methodologyActionTarget(entry.origin) === target);
    }
    if (methodologyActionSettledId(entry.origin) !== step) return false;
    if (round !== null && entry.round !== undefined && entry.round !== round) return false;
    return target !== null || now - Date.parse(entry.startedAt) < IDLE_UNTARGETED_WINDOW_MS;
  });
  // The list arrives newest first; a stable sort keeps that order within each group.
  return matches.sort((a, b) => Number(!!b.isStreaming) - Number(!!a.isStreaming));
}
