/**
 * The runs view (2026-10-21) — every project's runner instances sorted the way
 * Hami's runs page lists them and the Hami summary counts them (one function,
 * so the chip's number and the page agree):
 *   · stopped — the stops a person resumes: paused / error-paused instances
 *               with no stopped ancestor (that ancestor's resume covers them);
 *               errors first, the newest stop first in each;
 *   · running — run trees with a member executing (created / running), one per
 *               tree: its top, or its first member when the top is not in
 *               memory; the newest start first. A tree whose members only
 *               wait (awaiting-children) on stopped ones is not running — its
 *               stops are in `stopped`. A running member blocked in an
 *               `await api.run` on a stopped child looks the same as one
 *               working beside it, so it counts as running (the page names
 *               the tree's stops on its row);
 *   · ended   — tops that ended within the window, the newest end first,
 *               capped (`endedOmitted` counts the rest).
 * A tree's top is its root. A machine query (`unattended`) or a one-step
 * conversation run at a tree's root is left out everywhere by itself — its
 * news is a conversation item or none (Epic 63 decision 5, the Hami news
 * rule) — and the scripts its turn started (joined as its children) are each
 * the top of a run of their own (SR-B v2 #24, owner decision 2026-11-02). Pure.
 */

import type { InstanceDescriptor } from './scriptRunner/scriptRunnerRegistry.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';

/** How long an ended run stays on the page, and how many it shows at most. */
export const RUNS_VIEW_LIMITS = { endedWindowMs: 24 * 60 * 60 * 1000, ended: 20 } as const;

export interface RunsView {
  stopped: InstanceDescriptor[];
  running: InstanceDescriptor[];
  ended: InstanceDescriptor[];
  endedOmitted: number;
}

const isStopped = (d: InstanceDescriptor) => d.state === 'paused' || d.state === 'error-paused';
const isExecuting = (d: InstanceDescriptor) => d.state === 'created' || d.state === 'running';
const time = (iso: string | undefined) => (iso === undefined ? NaN : Date.parse(iso));
const key = (projectSlug: string, instanceId: string) => `${projectSlugKey(projectSlug)}\0${instanceId}`;

/** A machine query or a one-step conversation run at a tree's root — left out by itself (SR-B v2 #24). */
export const isLeftOutRoot = (d: Pick<InstanceDescriptor, 'parentInstanceId' | 'unattended' | 'conversationRun'>): boolean =>
  d.parentInstanceId === undefined && (d.unattended === true || d.conversationRun === true);

/**
 * RU-13.3 v2 verify13 #32: a machine query (`hammoc_project_ask`) at a tree's root is a step
 * of the calling conversation's turn, not a run a person started — `isLeftOutRoot`'s machine
 * half (a one-step conversation run is NOT this — its notices link its conversation, #32
 * owner answer ⓑ). Its result goes to the calling AI; the person hears of it through the
 * calling conversation's own turn notice, so no run notice (end, error stop, interjection
 * stop — verify14 #32-b) goes out for it.
 */
export function isMachineQueryRoot(row: { parentInstanceId?: string; unattended?: true }): boolean {
  return row.parentInstanceId === undefined && row.unattended === true;
}

/**
 * The id of the top `d`'s run is listed under: the tree root, or — under a
 * left-out root — the root's child `d` descends from (an ancestor missing from
 * memory stands in for it). Undefined for a left-out root itself.
 */
export function runTopFinder(instances: readonly InstanceDescriptor[]): (d: InstanceDescriptor) => string | undefined {
  const byKey = new Map(instances.map((d) => [key(d.projectSlug, d.instanceId), d]));
  return (d) => {
    if (isLeftOutRoot(d)) return undefined;
    const rootId = d.rootInstanceId ?? d.instanceId;
    const root = byKey.get(key(d.projectSlug, rootId));
    if (root === undefined || !isLeftOutRoot(root)) return rootId;
    const seen = new Set<string>();
    let member = d;
    while (member.parentInstanceId !== undefined && member.parentInstanceId !== rootId && !seen.has(member.parentInstanceId)) {
      seen.add(member.parentInstanceId);
      const parent = byKey.get(key(d.projectSlug, member.parentInstanceId));
      if (!parent) return member.parentInstanceId;
      member = parent;
    }
    return member.instanceId;
  };
}

export function classifyRuns(instances: readonly InstanceDescriptor[], now: number): RunsView {
  const byKey = new Map(instances.map((d) => [key(d.projectSlug, d.instanceId), d]));
  const topOf = runTopFinder(instances);
  // A left-out root's stop is not listed, so it covers none of its members' stops.
  const underStopped = (d: InstanceDescriptor) => {
    const seen = new Set<string>();
    for (let parentId = d.parentInstanceId; parentId !== undefined && !seen.has(parentId); ) {
      seen.add(parentId);
      const parent = byKey.get(key(d.projectSlug, parentId));
      if (!parent || isLeftOutRoot(parent)) return false;
      if (isStopped(parent)) return true;
      parentId = parent.parentInstanceId;
    }
    return false;
  };

  const stopped = instances
    .filter((d) => isStopped(d) && topOf(d) !== undefined && !underStopped(d))
    .sort(
      (a, b) =>
        Number(b.state === 'error-paused') - Number(a.state === 'error-paused') ||
        (time(b.stoppedAt) || 0) - (time(a.stoppedAt) || 0),
    );

  const trees = new Map<string, { top?: InstanceDescriptor; first: InstanceDescriptor; executing: boolean }>();
  for (const d of instances) {
    const topId = topOf(d);
    if (topId === undefined) continue;
    const treeKey = key(d.projectSlug, topId);
    const tree = trees.get(treeKey) ?? { first: d, executing: false };
    if (d.instanceId === topId) tree.top = d;
    if (isExecuting(d)) tree.executing = true;
    trees.set(treeKey, tree);
  }
  const running = [...trees.values()]
    .filter((tree) => tree.executing)
    .map((tree) => tree.top ?? tree.first)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.instanceId.localeCompare(b.instanceId));

  // No end time ⇒ not recent (NaN never falls inside the window).
  const endedAll = instances
    .filter(
      (d) =>
        (d.state === 'completed' || d.state === 'aborted') &&
        topOf(d) === d.instanceId &&
        now - time(d.endedAt) <= RUNS_VIEW_LIMITS.endedWindowMs,
    )
    .sort((a, b) => time(b.endedAt) - time(a.endedAt));

  return {
    stopped,
    running,
    ended: endedAll.slice(0, RUNS_VIEW_LIMITS.ended),
    endedOmitted: Math.max(0, endedAll.length - RUNS_VIEW_LIMITS.ended),
  };
}

/** The Hami summary's numbers for the runs chip (2026-10-21). */
export function countRuns(view: RunsView): { running: number; paused: number; errors: number } {
  const errors = view.stopped.filter((d) => d.state === 'error-paused').length;
  return { running: view.running.length, paused: view.stopped.length - errors, errors };
}
