/**
 * GroveSpec `grovespec next` runner-loop derivation (loop card).
 *
 * Coarse judgment over the server rollups — deliberately NOT a
 * replica of `grovespec next`'s node pick: routing authority stays with each
 * iteration's prompt (`grovespec next` itself), this derivation only decides
 * which controls the dashboard shows. Coarseness is the design: a wrong branch
 * costs one no-op loop iteration (the loop exits on NOTHING_TO_WORK), and a
 * coarse read survives grovespec runtime rule changes.
 *
 * Like every grovespec* util this is pure display-side derivation — it never
 * writes anything back (Epic 42 hard constraint 1). Lives in shared since
 * ISSUE-193: the G2 accessory module offers the same loop buttons on the glasses.
 */

import type { GrovespecStatusResponse } from '../types/grovespecStatus.js';
import { isGrovespecV2, type GrovespecAnyStatusResponse } from '../types/grovespecStatusV2.js';

import {
  computeGrovespecBacklogTotal,
  detectTreeGateKind,
  getGrovespecAlignPackageProblem,
  getGrovespecSchedulingProblem,
  getGrovespecSealedGate,
  grovespecTreeSealed,
  treeGateOpen,
} from './grovespecNextSteps.js';
import { buildGrovespecTreeMeta } from './grovespecTree.js';
import { computeGrovespecLoopStateV2 } from './grovespecV2.js';
import { buildPromptLoopSource } from './hammocScriptSource.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Card state:
 *  - loop       — machine work (or a runnable tree gate) exists → ask/auto run
 *  - plan       — the planning pass is due (empty tree = #0, all done with
 *                 parked work = #N) → both runners render disabled with a
 *                 "complete plan first" notice; the plan recommendation itself
 *                 lives on the next-step card (the loop card is loop-only)
 *  - human-wait — every remaining actionable is parked at a human decision
 *  - none       — everything done and clean, nothing to drive
 *  - recheck-wait — open candidates remain but their origins have not landed
 *  - recheck-error — scheduling cannot read a ledger (the hotfix history and
 *                 the work-package ledger included); both runners stay off
 *  - blocked    — format 2: every remaining package is blocked (an outside
 *                 blocker, another worktree's hold); both runners stay off and
 *                 the next-step card says why
 *  (an owed retro is machine work — `next` runs it in both modes — so it is
 *  the `loop` branch, as is a hotfix alignment or an open work package; an uncomputable owed-state is `none`, as `next` itself
 *  stops there with nothing decidable)
 */
export type GrovespecLoopBranch =
  | 'loop' | 'plan' | 'human-wait' | 'none' | 'recheck-wait' | 'recheck-error' | 'blocked';

export interface GrovespecWaitingItem {
  /**
   * tree-approval — the tree gate sealed, awaiting the human (every mode);
   * spec-issues / review-issues — a node gate sealed passed while its record
   * still lists open issues (no mode approves past them); ruling — format 2:
   * a package (or the tree verify) waiting on a ruling only a person makes,
   * `text` the runtime's reason.
   */
  kind: 'tree-approval' | 'spec-issues' | 'review-issues' | 'ruling';
  /** `'tree'` for the tree gate; a node id, or a package id (format 2). */
  nodeId: string;
  /** Resolved node name, or the package's title (undefined for the tree gate and dangling ids). */
  name?: string;
  /** Format 2 rulings: the runtime's own reason. */
  text?: string;
}

export interface GrovespecLoopState {
  branch: GrovespecLoopBranch;
  /** Set only when branch === 'plan': #0 interview vs #N backlog sweep. */
  planKind?: 'initial' | 'followup';
  /** Human-decision items, display order: tree gate → stuck node gates (tree order). */
  waiting: GrovespecWaitingItem[];
  /**
   * Node ids whose sealed clean gates the loop records as `approved_by:
   * machine` — in BOTH modes since GroveSpec 0.18 (upstream takeable: a
   * passed+pending `verify` OR `review` cycle with ZERO open issues, on a node
   * with no escalated cycle). The auto dialog names them (the user may not
   * have seen those specs or review results yet). The tree gate is never here
   * (human-only in every mode).
   */
  machineTakeable: string[];
  /** Cycles already `approved_by: machine` — awaiting `grovespec ratify`. */
  machineApprovedCount: number;
  /** Parked followups across review cycles (one axis of the backlog). */
  followupsTotal: number;
  /**
   * Everything parked for the next planning pass — upstream backlogCounts:
   * followups + unchecked findings/restructuring items. Drives the plan #N
   * branch and its CTA subline; a fully checked-off backlog file counts zero.
   */
  backlogTotal: number;
}

// ---------------------------------------------------------------------------
// Runner loop source (grovespec-next SKILL "Looping it" contract, translated)
// ---------------------------------------------------------------------------

/**
 * The hm.js source the two buttons spawn as an ad-hoc runner instance
 * (Story 55.2 — the queue-script era's `@loop / @new / grovespec next`
 * shape, translated). A blank new session per iteration is the cold-review
 * premise (each step gets a fresh session) — never remove it. The loop exits
 * early when a response carries `NOTHING_TO_WORK` (the queue's substring
 * `until` semantics). `max` is the project's iteration cap (project settings
 * › GroveSpec) — the same for ask and auto; only the prompt differs per mode
 * (plain text, no snippet expansion needed). `engine` is the loop's resolved
 * engine (useLoopEngine — the selector's pick, else the project's effective
 * default; BS-38), pinned explicitly; absent = the runner contract's Claude default.
 */
export function buildGrovespecNextLoopScript(
  auto: boolean,
  max: number,
  engine?: 'claude' | 'codex',
): string {
  return buildPromptLoopSource(max, [auto ? 'grovespec next auto' : 'grovespec next'], engine);
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function computeGrovespecLoopState(data: GrovespecAnyStatusResponse): GrovespecLoopState {
  // Format 2 reads the runtime's own answer (grovespecV2.ts).
  if (isGrovespecV2(data)) return computeGrovespecLoopStateV2(data);
  return computeGrovespecLoopStateV1(data);
}

function computeGrovespecLoopStateV1(data: GrovespecStatusResponse): GrovespecLoopState {
  const { byId } = buildGrovespecTreeMeta(data.tree);
  const { nodeCount, progress, actionableIds } = data.derived;
  const machineApprovedCount = data.derived.machineApprovedCount ?? 0;
  const followupsTotal = data.derived.followupsTotal ?? 0;

  // The tree gate, upstream spelling (treeGateKind / treeGatePending): any
  // sketch arms the decomposition question, a pristine mapped survey arms the
  // fidelity question, and the gate holds everything until it OPENS (a human
  // decision — or a legacy record). Sealed (the server's seal list — passed +
  // pending WITH the seal evidence) is the one pending sub-state the loop
  // cannot advance: only a human moves it, in both modes. A pending record
  // without the evidence is the loop's own verify round again.
  const gateKind = detectTreeGateKind(data, byId);
  const treeVerify = data.reviews.find((r) => r.kind === 'tree-verify');
  const treeGatePending = gateKind !== undefined && !treeGateOpen(treeVerify);
  const treeAwaitingHuman = treeGatePending && grovespecTreeSealed(data);

  // Sealed node gates, judged once (upstream 0.18 humanWaits + takeable): a
  // clean seal is the loop's own approve step in BOTH modes, so it stays
  // actionable; a seal still listing open issues is the one node gate that
  // waits on a human — no mode approves past it.
  const takeable: string[] = [];
  const stuck: GrovespecWaitingItem[] = [];
  for (const id of actionableIds) {
    const node = byId.get(id)?.node;
    const sealed = node && getGrovespecSealedGate(node, data.reviews, data.derived.pendingApprovals);
    if (!node || !sealed) continue;
    if (sealed.takeable) takeable.push(id);
    else stuck.push({ kind: sealed.kind === 'verify' ? 'spec-issues' : 'review-issues', nodeId: id, name: node.name });
  }

  const waiting: GrovespecWaitingItem[] = [
    ...(treeAwaitingHuman ? [{ kind: 'tree-approval' as const, nodeId: 'tree' }] : []),
    ...stuck,
  ];

  // "Actionable" for the LOOP excludes nodes parked at a human decision —
  // without this subtraction the human-wait branch is unreachable (a parked
  // node is by construction parent-done/unblocked/not-done, i.e. actionable).
  const parked = new Set(stuck.map((w) => w.nodeId));
  const effectiveActionable = actionableIds.filter((id) => !parked.has(id));

  const allDone = nodeCount > 0 && progress.done === progress.total;
  // Backlog per upstream backlogCounts — the shared derivation, so the loop
  // card and the next-step card judge plan #N identically.
  const backlogTotal = computeGrovespecBacklogTotal(data);

  let branch: GrovespecLoopBranch;
  let planKind: 'initial' | 'followup' | undefined;
  if (data.specDocs.tree.unreadable) {
    // Nothing to drive over a tree that could not be read — the next-step card
    // offers the diagnosis.
    branch = 'none';
  } else if (treeGatePending) {
    // The gate is judged before the all-done terminal, exactly where `next`
    // checks it (a freshly mapped brownfield tree is all-done AND
    // fidelity-armed — its next step is the survey verify, not "done"). While
    // the cycle has not passed, the loop itself runs the verify rounds; once
    // sealed passed+pending only a human decision moves it, in both modes.
    branch = treeAwaitingHuman ? 'human-wait' : 'loop';
  } else if (getGrovespecSchedulingProblem(data)) {
    branch = 'recheck-error';
  } else if (data.recheck?.armed.length) {
    branch = 'loop';
  } else if (data.hotfixes?.broken) {
    branch = 'recheck-error';
  } else if (data.hotfixes?.owed.length) {
    // Upstream next routes the alignment ahead of node work, plan and retro.
    branch = 'loop';
  } else if (getGrovespecAlignPackageProblem(data)) {
    branch = 'recheck-error';
  } else if (nodeCount === 0) {
    branch = 'plan';
    planKind = 'initial';
  } else if (allDone) {
    branch = data.recheck?.open.length ? 'recheck-wait'
      : data.milestone?.broken ? 'none'
        : data.milestone?.owed ? 'loop'
          : backlogTotal > 0 ? 'plan' : 'none';
    if (branch === 'plan') planKind = 'followup';
  } else if (effectiveActionable.length > 0) {
    branch = 'loop';
  } else if (waiting.length > 0) {
    branch = 'human-wait';
  } else {
    branch = data.recheck?.open.length ? 'recheck-wait' : 'none';
  }

  // The tree gate holds all node approvals, in every mode.
  const machineTakeable = treeGatePending ? [] : takeable;

  return {
    branch,
    ...(planKind !== undefined && { planKind }),
    waiting,
    machineTakeable,
    machineApprovedCount,
    followupsTotal,
    backlogTotal,
  };
}
