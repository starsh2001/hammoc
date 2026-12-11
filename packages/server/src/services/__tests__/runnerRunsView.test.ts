/**
 * The runs view (2026-10-21) — Hami's runs page and the summary's runs chip
 * count the same groups: the stops a person resumes, trees executing, roots
 * ended within a day; machine queries and one-step conversation runs left out
 * themselves, the scripts they started listed as runs of their own (SR-B v2 #24).
 */
import { describe, expect, it } from 'vitest';
import type { InstanceDescriptor } from '../scriptRunner/scriptRunnerRegistry.js';
import { classifyRuns, countRuns, RUNS_VIEW_LIMITS } from '../runnerRunsView.js';

const NOW = Date.parse('2026-10-21T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 60 * 60 * 1000;

const d = (instanceId: string, overrides: Partial<InstanceDescriptor> = {}): InstanceDescriptor => ({
  instanceId,
  projectSlug: 'proj',
  scriptName: null,
  displayName: `${instanceId} #1`,
  createdAt: ago(10 * HOUR),
  state: 'running',
  ...overrides,
});
const ids = (list: InstanceDescriptor[]) => list.map((x) => x.instanceId);

describe('classifyRuns', () => {
  it('sorts the stops errors first, the newest stop first in each', () => {
    const view = classifyRuns(
      [
        d('old-pause', { state: 'paused', stoppedAt: ago(3 * HOUR) }),
        d('new-pause', { state: 'paused', stoppedAt: ago(HOUR) }),
        d('old-error', { state: 'error-paused', stoppedAt: ago(5 * HOUR) }),
        d('no-time', { state: 'paused' }),
      ],
      NOW,
    );
    expect(ids(view.stopped)).toEqual(['old-error', 'new-pause', 'old-pause', 'no-time']);
  });

  it("keeps a member's stop only when no ancestor is stopped — the ancestor's resume covers it", () => {
    const view = classifyRuns(
      [
        d('paused-root', { state: 'paused' }),
        d('a', { state: 'awaiting-children', parentInstanceId: 'paused-root', rootInstanceId: 'paused-root' }),
        d('a1', { state: 'paused', parentInstanceId: 'a', rootInstanceId: 'paused-root' }),
        d('waiting-root', { state: 'awaiting-children' }),
        d('b', { state: 'error-paused', parentInstanceId: 'waiting-root', rootInstanceId: 'waiting-root' }),
      ],
      NOW,
    );
    expect(ids(view.stopped)).toEqual(['b', 'paused-root']);
  });

  it('lists a tree as running only while a member executes — a tree waiting on its stops is not', () => {
    const view = classifyRuns(
      [
        d('solo', { createdAt: ago(HOUR) }),
        d('parent', { state: 'awaiting-children', createdAt: ago(2 * HOUR) }),
        d('parent-child', { state: 'running', parentInstanceId: 'parent', rootInstanceId: 'parent' }),
        d('stuck', { state: 'awaiting-children', createdAt: ago(3 * HOUR) }),
        d('stuck-child', { state: 'error-paused', parentInstanceId: 'stuck', rootInstanceId: 'stuck' }),
        d('starting', { state: 'created', createdAt: ago(0) }),
      ],
      NOW,
    );
    expect(ids(view.running)).toEqual(['starting', 'solo', 'parent']);
    expect(ids(view.stopped)).toEqual(['stuck-child']);
  });

  it('shows a tree whose root is not in memory under its first member', () => {
    const view = classifyRuns([d('orphan', { parentInstanceId: 'gone', rootInstanceId: 'gone' })], NOW);
    expect(ids(view.running)).toEqual(['orphan']);
  });

  it('keeps the roots ended within a day, newest end first, capped', () => {
    const view = classifyRuns(
      [
        d('done', { state: 'completed', endedAt: ago(2 * HOUR) }),
        d('stopped-by-person', { state: 'aborted', endedAt: ago(HOUR) }),
        d('yesterday', { state: 'completed', endedAt: ago(25 * HOUR) }),
        d('no-end-time', { state: 'completed' }),
        d('ended-child', { state: 'completed', endedAt: ago(HOUR), parentInstanceId: 'done', rootInstanceId: 'done' }),
      ],
      NOW,
    );
    expect(ids(view.ended)).toEqual(['stopped-by-person', 'done']);
    expect(view.endedOmitted).toBe(0);

    const many = Array.from({ length: RUNS_VIEW_LIMITS.ended + 3 }, (_, i) =>
      d(`e${i}`, { state: 'completed', endedAt: ago(i * 60_000) }),
    );
    const capped = classifyRuns(many, NOW);
    expect(capped.ended).toHaveLength(RUNS_VIEW_LIMITS.ended);
    expect(capped.ended[0].instanceId).toBe('e0');
    expect(capped.endedOmitted).toBe(3);
  });

  it('leaves out machine queries and one-step conversation runs themselves', () => {
    const view = classifyRuns(
      [
        d('ask', { unattended: true }),
        d('talk', { state: 'paused', conversationRun: true }),
        d('talk-done', { state: 'completed', endedAt: ago(HOUR), conversationRun: true }),
        d('script'),
      ],
      NOW,
    );
    expect(ids(view.running)).toEqual(['script']);
    expect(view.stopped).toEqual([]);
    expect(view.ended).toEqual([]);
  });

  it('lists the scripts such a root started as runs of their own — stopped, running, ended (SR-B v2 #24)', () => {
    const under = (root: string, parent = root) => ({ parentInstanceId: parent, rootInstanceId: root });
    const view = classifyRuns(
      [
        // A conversation run that stopped with its children (its own stop is its conversation's news).
        d('talk', { state: 'error-paused', conversationRun: true }),
        d('broke', { state: 'error-paused', stoppedAt: ago(HOUR), ...under('talk') }),
        d('broke-kid', { state: 'paused', ...under('talk', 'broke') }),
        // A machine query whose script (unattended inherited) is still working.
        d('ask', { state: 'awaiting-children', unattended: true }),
        d('job', { state: 'awaiting-children', unattended: true, createdAt: ago(2 * HOUR), ...under('ask') }),
        d('job-kid', { state: 'running', unattended: true, ...under('ask', 'job') }),
        d('done', { state: 'completed', endedAt: ago(HOUR), ...under('ask') }),
      ],
      NOW,
    );
    // `broke-kid` is covered by its stopped parent `broke`, as in any run; `talk` covers nothing.
    expect(ids(view.stopped)).toEqual(['broke']);
    // One row per script's tree, under the script — not under the machine query.
    expect(ids(view.running)).toEqual(['job']);
    expect(ids(view.ended)).toEqual(['done']);
    expect(countRuns(view)).toEqual({ running: 1, paused: 0, errors: 1 });
  });

  it('keeps projects apart even when instance ids collide, and folds the drive-letter case', () => {
    const view = classifyRuns(
      [
        d('root', { projectSlug: 'D--repo-a', state: 'paused' }),
        d('child', { projectSlug: 'd--repo-a', state: 'paused', parentInstanceId: 'root', rootInstanceId: 'root' }),
        d('child', { projectSlug: 'D--repo-b', state: 'paused', parentInstanceId: 'root', rootInstanceId: 'root' }),
      ],
      NOW,
    );
    expect(view.stopped.map((x) => `${x.projectSlug}/${x.instanceId}`)).toEqual(['D--repo-a/root', 'D--repo-b/child']);
  });
});

describe('countRuns', () => {
  it('counts the trees executing and splits the stops into pauses and errors', () => {
    const view = classifyRuns(
      [d('a'), d('b', { state: 'paused' }), d('c', { state: 'error-paused' }), d('e', { state: 'error-paused' })],
      NOW,
    );
    expect(countRuns(view)).toEqual({ running: 1, paused: 1, errors: 2 });
  });
});
