/**
 * GroveSpec 1.0 (format 2): what the dashboard offers, read from the runtime's
 * own routing. `status --json` carries `next` — the answer `grovespec next`
 * prints — so the step, its target and the skill that runs it are the
 * runtime's, shown as they are; nothing here picks a package or re-derives a
 * gate. This module only turns that answer into a session's first message and
 * an action id, and into the loop card's state.
 *
 * Pure display-side derivation, like every grovespec* util: nothing is written.
 */

import type {
  GrovespecDecisionV2,
  GrovespecNextAnswer,
  GrovespecStatusResponseV2,
} from '../types/grovespecStatusV2.js';
import type { GrovespecLoopBranch, GrovespecLoopState, GrovespecWaitingItem } from './grovespecLoop.js';

/** One launch the next-step card offers. */
export interface GrovespecOfferV2 {
  /** `grovespec:<step>:WP-N` for a package step, `grovespec:<kind>` otherwise (methodologyDashboardActions ids). */
  actionId: string;
  /** The session's first message — the plain-ask phrase, the form both engines' sessions take. */
  prompt: string;
  /**
   * next — the runtime's own pick; diagnose — the runtime could not decide (or
   * not answer), so the offer is a diagnosis; plan — nothing is routed but
   * open issues are parked, and only the person opens a plan for them.
   */
  role: 'next' | 'diagnose' | 'plan';
}

export interface GrovespecNextStepsV2 {
  /** The runtime's answer; null when `status --json` did not answer (runtimeProblem says why). */
  next: GrovespecNextAnswer | null;
  /** In screen order; the first is the primary button. */
  offers: GrovespecOfferV2[];
  /** What only the person can move: the sealed tree gate's approval and every ruling. */
  waiting: GrovespecDecisionV2[];
  /** Packages the machine approved on the cold verdict, awaiting the person's own look (`grovespec ratify`). */
  ratify: string[];
}

/** The diagnosis a session runs when the runtime cannot decide the next step, or does not answer. */
export const GROVESPEC_V2_DIAGNOSE_PROMPT =
  'Run node .grovespec/bin/grovespec.mjs next and read what it prints. Diagnose why GroveSpec cannot decide ' +
  'the next step and explain the required repair. Do not run workflow steps until it can.';

/**
 * The plain-ask phrase that runs a runnable answer: a package step names its
 * skill and package (`grovespec package WP-3`, `grovespec review WP-3`); the
 * machine's approve step names no skill, so `grovespec next` takes it on the
 * record; a tree gate goes through `grovespec next` too — the skill alone does
 * not say which gate is due (a bare `grovespec init` on a mapped tree is a
 * reconfigure, never the survey fidelity gate), and next routes each gate to
 * its own section; a hotfix alignment names the commits it aligns. Null when
 * the answer runs nothing.
 */
export function grovespecPromptV2(next: GrovespecNextAnswer, data: Pick<GrovespecStatusResponseV2, 'hotfixes'>): string | null {
  if (!next.runnable) return null;
  if (next.kind === 'align') {
    const shas = data.hotfixes.owed.map((h) => h.commit.slice(0, 7));
    return shas.length ? `grovespec revise align ${shas.join(' ')}` : 'grovespec revise';
  }
  if (next.skill === null || next.kind === 'tree') return 'grovespec next';
  const skill = next.skill.replace(/^grovespec-/, '');
  return next.kind === 'package' && next.target ? `grovespec ${skill} ${next.target}` : `grovespec ${skill}`;
}

/** A runtime answer's action id — the package step names its package, so a re-read keeps it. */
export function grovespecActionIdV2(next: GrovespecNextAnswer): string {
  return next.kind === 'package' && next.target && next.step ? `grovespec:${next.step}:${next.target}` : `grovespec:${next.kind}`;
}

export function computeGrovespecNextStepsV2(data: GrovespecStatusResponseV2): GrovespecNextStepsV2 {
  const { next } = data;
  const offers: GrovespecOfferV2[] = [];
  const prompt = next ? grovespecPromptV2(next, data) : null;
  if (next !== null && prompt !== null) {
    offers.push({ actionId: grovespecActionIdV2(next), prompt, role: 'next' });
  } else if (next === null || next.kind === 'unreadable') {
    offers.push({ actionId: 'grovespec:diagnose', prompt: GROVESPEC_V2_DIAGNOSE_PROMPT, role: 'diagnose' });
  } else if (next.kind === 'nothing' && data.tree.length > 0 && data.backlog.issues > 0) {
    offers.push({ actionId: 'grovespec:plan', prompt: 'grovespec plan', role: 'plan' });
  }
  const waiting = data.decisions.filter(
    (d) => d.kind === 'escalation' || (d.kind === 'tree' && data.treeGate?.awaitingHuman === true),
  );
  const ratify = data.decisions.filter((d) => d.kind === 'ratify').map((d) => d.id);
  return { next, offers, waiting, ratify };
}

/**
 * The loop card's state, from the runtime's answer: a runnable answer is the
 * loop's work (a planning pass excepted — its interview is the person's), one
 * waiting on a person is human-wait, one every package is blocked behind is
 * blocked, one the runtime cannot decide (or no answer) is an error.
 */
export function computeGrovespecLoopStateV2(data: GrovespecStatusResponseV2): GrovespecLoopState {
  const { next } = data;
  const titleOf = new Map(data.packages.map((p) => [p.id, p.title]));
  const waiting: GrovespecWaitingItem[] = [
    ...(data.treeGate?.awaitingHuman ? [{ kind: 'tree-approval' as const, nodeId: 'tree' }] : []),
    ...data.decisions
      .filter((d) => d.kind === 'escalation')
      .map((d) => ({
        kind: 'ruling' as const,
        nodeId: d.id,
        ...(titleOf.get(d.id) ? { name: titleOf.get(d.id) } : {}),
        text: d.text,
      })),
  ];

  let branch: GrovespecLoopBranch;
  let planKind: 'initial' | 'followup' | undefined;
  if (next === null || next.kind === 'unreadable') branch = 'recheck-error';
  else if (next.runnable && next.kind === 'plan') {
    branch = 'plan';
    planKind = data.tree.length === 0 ? 'initial' : 'followup';
  } else if (next.runnable) branch = 'loop';
  else if (next.kind === 'waiting') branch = 'human-wait';
  else if (next.kind === 'blocked') branch = 'blocked';
  else branch = 'none';

  // What a loop records as approved_by: machine first — a package whose sealed
  // review came out clean, nothing left to decide.
  const machineTakeable = data.reviews
    .filter((r) =>
      r.kind === 'review' && r.status === 'passed' && r.approvedBy === 'pending' && r.reviewedCommit !== undefined &&
      r.openIssues.length === 0 && data.packages.some((p) => p.id === r.nodeId && p.status === 'review'))
    .map((r) => r.nodeId);

  return {
    branch,
    ...(planKind !== undefined && { planKind }),
    waiting,
    machineTakeable,
    machineApprovedCount: data.decisions.filter((d) => d.kind === 'ratify').length,
    followupsTotal: data.backlog.followups,
    backlogTotal: data.backlog.total,
  };
}
