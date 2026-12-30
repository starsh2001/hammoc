/**
 * GroveSpec next-step derivation (Epic 42, Story 42.2; moved to @hammoc/shared in Story 61.13 so
 * the Hammoc methodology tools recommend exactly what the next-step card shows)
 *
 * Sibling of bmadRecommendations' computeNextSteps. Pure display-side
 * derivation on top of the server contract: the heavy rollups
 * (actionableIds / fixNeededIds / escalated / statusCounts)
 * arrive precomputed in `derived` (Story 42.1), so this module only filters, sorts,
 * and enriches them for the next-step card. It never writes anything back —
 * the dashboard is observe/navigate only (Epic 42 hard constraint 1).
 */

import {
  GROVESPEC_NODE_STATUSES,
  type GrovespecDerived,
  type GrovespecNodeStatus,
  type GrovespecReviewCycle,
  type GrovespecStatusResponse,
  type GrovespecTreeNode,
  type GrovespecWorkPackage,
} from '../types/grovespecStatus.js';
import { buildGrovespecTreeMeta, type GrovespecNodeMeta } from './grovespecTree.js';

// ---------------------------------------------------------------------------
// Status → next step (the client's status presentation map reads this table)
// ---------------------------------------------------------------------------

/**
 * Skill step that advances a node out of its current status
 * (WORKFLOW §1: sketch→grow · draft→verify · approved→implement ·
 * implemented→review · fixed→review). `reviewed` maps to null — its next step
 * depends on the review record, not the status — and `done` is terminal.
 *
 * `fix` and `approve` are in the vocabulary but never produced by this static
 * map: whether a node needs a fix or carries a sealed clean gate depends on
 * its review cycle, which a status-only map cannot see. Those branches live in
 * the recommendations below (`fixNeededIds`, `getGrovespecSealedGate`).
 */
export type GrovespecNextStep = 'grow' | 'verify' | 'implement' | 'review' | 'fix' | 'approve';

export const GROVESPEC_STATUS_NEXT_STEP: Record<GrovespecNodeStatus, GrovespecNextStep | null> = {
  sketch: 'grow',
  draft: 'verify',
  approved: 'implement',
  implemented: 'review',
  // Human confirm gate (surfaced in the attention box), not a skill button —
  // unless the review left open issues, which only the recommendations can tell.
  reviewed: null,
  // fixed → re-run review (WORKFLOW §2), not a re-fix.
  fixed: 'review',
  done: null,
};

/** The status-only next step; out-of-enum verbatim values (and undefined) have none. */
export function grovespecStatusNextStep(status: string | undefined): GrovespecNextStep | null {
  return status && (GROVESPEC_NODE_STATUSES as readonly string[]).includes(status)
    ? GROVESPEC_STATUS_NEXT_STEP[status as GrovespecNodeStatus]
    : null;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Display-only phase:
 *  - init      — the scaffolding itself is missing (empty tree AND no tree
 *                file) → recommend `grovespec init`
 *  - plan      — the planning pass is due → recommend `grovespec plan`.
 *                Two doors: an initialized project whose tree is still empty
 *                (init scaffolds, drawing the tree is plan #0's job — the
 *                loop card has always read the empty tree this way), and an
 *                all-done tree with parked backlog work (plan #N).
 *  - tree-gate — a tree gate is armed and has not opened → recommend the bare
 *                `grovespec verify` tree gate. Mirrors upstream treeGateKind():
 *                ANY sketch node arms the decomposition question (plan #N
 *                re-arms it on a built tree), and a pristine mapped brownfield
 *                tree with no node-gate evidence arms the fidelity question —
 *                node work never runs ahead of an unopened gate.
 *  - recheck   — origins finished; judge the reach of their changes first
 *  - recheck-wait — displayed nodes are done but origins have not finished
 *  - recheck-error — a scheduling ledger cannot be read; offer diagnosis
 *  - align     — hotfix commits changed the product ahead of its spec and owe
 *                their alignment (GroveSpec 0.29.0) → `grovespec revise` §D,
 *                ahead of every node step
 *  - align-error — whether a hotfix is owed cannot be read; offer diagnosis
 *  - package-error — the work-package ledger (GroveSpec 0.30.0) has a problem
 *                the runtime stops on; offer diagnosis
 *  - retro     — every node is done and the milestone owes its closing look
 *                (upstream retroOwed) → recommend `grovespec retro`, before
 *                any plan #N
 *  - retro-error — the owed-state cannot be computed; offer diagnosis
 *  - completed — every node is done (no gate, recheck obligation, or parked work)
 *  - tree-error — the tree file is there but could not be read; offer
 *                diagnosis (an unreadable tree is not an absent one — init
 *                would scaffold over it)
 *  - build     — everything else (a node in an open work package is offered
 *                as its package — one session runs every member)
 */
export type GrovespecPhase =
  | 'init' | 'plan' | 'tree-gate' | 'build' | 'completed'
  | 'recheck' | 'recheck-wait' | 'recheck-error' | 'retro' | 'retro-error' | 'tree-error'
  | 'align' | 'align-error' | 'package-error';

/** Which planning pass is due: #0 (intent interview) vs #N (backlog sweep). */
export type GrovespecPlanKind = 'initial' | 'followup';

/** Which question the armed tree gate is asking (upstream treeGateKind). */
export type GrovespecTreeGateKind = 'decomposition' | 'fidelity';

export interface GrovespecNodeRecommendation {
  kind: 'node';
  nodeId: string;
  name: string;
  step: GrovespecNextStep;
  /**
   * `grovespec {step} {nodeId}` — explicit target, PLAIN-ask grammar. Upstream
   * documents the plain phrase as the invocation for BOTH harnesses ("Ask the
   * agent: grovespec init"), and it is the one form that works on a Claude and
   * a Codex session alike (Codex has no slash-command grammar; its project
   * discovery root `.agents/skills` carries the same skills). The loop card's
   * `grovespec next` script has always used this form.
   */
  skillCommand: string;
  /** Ancestor names + self, ` › ` separated (mockup pathStr). */
  breadcrumb: string;
}

/**
 * An open work package (GroveSpec 0.30.0): the runtime names the package, not
 * its node, when it picks a member — one session runs every member through
 * every gate (grovespec-package), as the model the plan gave it.
 */
export interface GrovespecPackageRecommendation {
  kind: 'package';
  packageId: string;
  /** The implementer model the plan gave the package (the session should be it). */
  model: string;
  /** Every member, ledger order. */
  nodeIds: string[];
  /** `grovespec package WP-N` — plain-ask grammar, as for node steps. */
  skillCommand: string;
}

/** Project-level work or ledger diagnosis; recheck judges all armed entries together. */
export interface GrovespecSpecialRecommendation {
  kind:
    | 'init' | 'plan' | 'tree-gate' | 'recheck' | 'recheck-error' | 'retro' | 'retro-error' | 'tree-error'
    | 'align' | 'align-error' | 'package-error';
  skillCommand: string;
  /** Set for kind 'tree-gate' — which question the gate asks (wording only). */
  gateKind?: GrovespecTreeGateKind;
  /** Set for kind 'plan' — #0 interview vs #N backlog sweep (wording only). */
  planKind?: GrovespecPlanKind;
  /** Set for kind 'plan' #N — parked item count driving the pass (wording only). */
  backlogCount?: number;
  /** One recheck step judges every armed candidate together. */
  candidateCount?: number;
  /** Ledger to inspect when scheduling cannot safely continue. */
  filePath?: string;
  /** Set for kind 'align' — the hotfix commits owing their alignment, oldest first. */
  hotfixes?: Array<{ commit: string; subject: string }>;
}

export type GrovespecRecommendation =
  | GrovespecNodeRecommendation
  | GrovespecPackageRecommendation
  | GrovespecSpecialRecommendation;

export interface GrovespecBlockedNode {
  nodeId: string;
  name: string;
  /** blockedBy ids not yet done — dangling ids count as unresolved (42.1 parity). */
  unresolvedIds: string[];
}

/**
 * A sealed node gate a human must clear: `passed` + `approved_by: pending`
 * while its record still lists open issues — no mode approves past them.
 */
export interface GrovespecStuckGate {
  nodeId: string;
  name: string;
  kind: 'verify' | 'review';
}

export interface GrovespecEscalation {
  /** `'tree'` for the tree-verify cycle. */
  nodeId: string;
  kind: GrovespecReviewCycle['kind'];
  /** Node name when the id resolves (undefined for `'tree'`). */
  name?: string;
  round?: number;
  maxRounds?: number;
}

export interface GrovespecNextStepsResult {
  phase: GrovespecPhase;
  recommendations: GrovespecRecommendation[];
  blocked: GrovespecBlockedNode[];
  stuckGates: GrovespecStuckGate[];
  escalated: GrovespecEscalation[];
  /**
   * The tree gate is sealed (the server's seal list carries `tree-verify` —
   * passed + `approved_by: pending` with the seal evidence) — only a person
   * opens it (`grovespec approve tree --human`), so no step is offered for it.
   */
  treeAwaitingHuman: boolean;
}

/**
 * The node's sealed gate: a `verify` record on a `draft` node or a `review`
 * record on a `reviewed` node that the SERVER lists as sealed
 * (`derived.pendingApprovals` — passed + `approved_by: pending` AND the seal
 * evidence upstream humanWaits requires; a record without that evidence is
 * not sealed, `approve` refuses it and the runtime reviews again). The seal is
 * judged there only — re-deriving it from the record's two fields here would
 * read pre-evidence records as sealed. On top of it this splits upstream
 * 0.18's takeable: a clean seal holds nothing a person must decide — the
 * driver's `approve` step in EVERY mode (approved_by: machine); one still
 * listing open issues waits on a human. A node owning an escalated cycle
 * belongs to the escalation (a ruling), never to its seal.
 */
export function getGrovespecSealedGate(
  node: GrovespecTreeNode,
  reviews: GrovespecReviewCycle[],
  pendingApprovals: GrovespecDerived['pendingApprovals'],
): { kind: 'verify' | 'review'; takeable: boolean } | undefined {
  const kind = node.status === 'draft' ? 'verify' : node.status === 'reviewed' ? 'review' : undefined;
  if (kind === undefined) return undefined;
  if (reviews.some((r) => r.nodeId === node.id && r.status === 'escalated')) return undefined;
  if (!(pendingApprovals ?? []).some((p) => p.nodeId === node.id && p.kind === kind)) return undefined;
  const cycle = reviews.find((r) => r.nodeId === node.id && r.kind === kind);
  if (cycle === undefined) return undefined;
  return { kind, takeable: cycle.openIssues.length === 0 };
}

/**
 * The tree gate sealed and awaiting the person — the server's seal list
 * carries a `tree-verify` entry (passed + pending AND the tree seal evidence,
 * upstream treeAwaitingHuman). A pending tree record without that evidence is
 * not a wait: the runtime runs the tree verify again.
 */
export function grovespecTreeSealed(data: GrovespecStatusResponse): boolean {
  return (data.derived.pendingApprovals ?? []).some((p) => p.kind === 'tree-verify');
}

// ---------------------------------------------------------------------------
// Tree index — grovespecTree.ts is the single source (Story 42.3): same
// first-occurrence-wins map in DFS pre-order the local buildIndex used to
// build, plus the shared unresolved-blockedBy derivation.
// ---------------------------------------------------------------------------

const isDone = (node: GrovespecTreeNode | undefined): boolean => node?.status === 'done';

/**
 * Whether a tree-verify cycle has actually OPENED the tree gate — the one
 * spelling of that judgment, shared by the summary pill and the phase.
 *
 * Upstream's gate-binding model split "the cold review came out clean"
 * (`status: passed`) from "somebody decided on it" (`approved_by`): a pass is
 * first sealed as `approved_by: pending`, and the tree gate opens only on
 * `human`. An ABSENT `approved_by` is a legacy record from before the model —
 * upstream keeps legacy tree records open, so absent still reads as open here
 * (anything else — pending, machine, an unknown word — does not: the tree gate
 * is human-only in every mode).
 */
export function treeGateOpen(cycle: GrovespecReviewCycle | undefined): boolean {
  if (cycle?.status !== 'passed') return false;
  return cycle.approvedBy === undefined || cycle.approvedBy === 'human';
}

// ---------------------------------------------------------------------------
// Phase detection (SM Decision 5)
// ---------------------------------------------------------------------------

/**
 * Which tree gate is armed, if any — upstream treeGateKind() verbatim: any
 * sketch node asks the decomposition question; a reopened review record also
 * keeps a gate armed even on an all-done tree; else a mapped (brownfield)
 * survey with NO node-gate evidence (no review file besides tree.verify.yaml)
 * asks the fidelity question — once node work has entered the gates, the
 * survey was accepted de facto.
 */
export function detectTreeGateKind(
  data: GrovespecStatusResponse,
  index: Map<string, GrovespecNodeMeta>,
): GrovespecTreeGateKind | undefined {
  const nodes = [...index.values()].map((m) => m.node);
  if (nodes.some((n) => n.status === 'sketch')) return 'decomposition';
  const hasMapped = nodes.some((n) => n.origin === 'mapped');
  const nodeGateEvidence = data.reviews.some((r) => r.kind !== 'tree-verify');
  const treeRecord = data.reviews.find((r) => r.kind === 'tree-verify');
  const undecided = (treeRecord?.status === 'in-progress' || treeRecord?.status === 'escalated') &&
    treeRecord.approvedBy !== 'human' && treeRecord.approvedBy !== 'machine';
  const awaitingDecision = treeRecord?.status === 'passed' && treeRecord.approvedBy === 'pending';
  // A reopened tree gate can exist on an entirely done tree. The review record,
  // not just sketch nodes, preserves that obligation across separate sessions.
  if (undecided || awaitingDecision) {
    return treeRecord?.treeEvidenceMode ?? (hasMapped && !nodeGateEvidence ? 'fidelity' : 'decomposition');
  }
  if (hasMapped && !nodeGateEvidence) return 'fidelity';
  return undefined;
}

/**
 * Everything parked for the next planning pass — upstream backlogCounts:
 * followups across review cycles + unchecked findings/restructuring items.
 * A fully checked-off backlog file counts zero (existence is not parked work).
 * Shared with the loop card so both surfaces judge plan #N identically.
 */
export function computeGrovespecBacklogTotal(data: GrovespecStatusResponse): number {
  return (
    (data.derived.followupsTotal ?? 0) +
    (data.specDocs.findings.openItemCount ?? 0) +
    (data.specDocs.restructuring.openItemCount ?? 0)
  );
}

/** Runtime scheduling stops at the wait ledger before reading candidates. */
export function getGrovespecSchedulingProblem(
  data: GrovespecStatusResponse,
): { filePath: string; message: string } | undefined {
  if (data.recheck?.waitProblems?.length) {
    return { filePath: '.grovespec/waits.yaml', message: data.recheck.waitProblems.join('\n') };
  }
  if (data.recheck?.state === 'broken') {
    return { filePath: data.recheck.path, message: data.recheck.broken ?? '' };
  }
  return undefined;
}

/**
 * What runtime `next` stops on after an armed recheck (GroveSpec 0.29.0 /
 * 0.30.0): a hotfix history git cannot answer, then a work-package ledger
 * problem. Both are "nothing decidable" upstream — no step runs until fixed.
 */
export function getGrovespecAlignPackageProblem(
  data: GrovespecStatusResponse,
): { kind: 'align-error' | 'package-error'; filePath?: string; message: string } | undefined {
  if (data.hotfixes?.broken) return { kind: 'align-error', message: data.hotfixes.broken };
  if (data.packages?.problems.length) {
    return { kind: 'package-error', filePath: data.packages.path, message: data.packages.problems.join('\n') };
  }
  return undefined;
}

/** The open work package holding a node (upstream packageState openOf), if any. */
export function grovespecOpenPackageOf(data: GrovespecStatusResponse, nodeId: string): GrovespecWorkPackage | undefined {
  return data.packages?.list.find((p) => p.open && p.nodes.includes(nodeId));
}

function detectPhase(
  data: GrovespecStatusResponse,
  index: Map<string, GrovespecNodeMeta>,
): { phase: GrovespecPhase; gateKind?: GrovespecTreeGateKind; planKind?: GrovespecPlanKind } {
  const { nodeCount, progress } = data.derived;
  // A tree that could not be read says nothing about the nodes, the gate or
  // whether the project is new — every judgment below would read it as empty.
  if (data.specDocs.tree.unreadable) return { phase: 'tree-error' };

  // The gate is judged BEFORE the all-done terminal, exactly where `next`
  // checks it: a freshly mapped brownfield tree is all-done AND fidelity-armed,
  // and its next step is the survey verify — not a completion banner. A cycle
  // that passed but awaits the human's approval keeps the phase here too — the
  // gate has not opened, so recommending node work would run ahead of it.
  const gateKind = detectTreeGateKind(data, index);
  if (gateKind !== undefined) {
    const treeVerify = data.reviews.find((r) => r.kind === 'tree-verify');
    if (!treeGateOpen(treeVerify)) return { phase: 'tree-gate', gateKind };
  }

  // The server reuses GroveSpec's ledger reader. Keep its obligations separate
  // from node lifecycle: a candidate deliberately retains its existing done.
  if (getGrovespecSchedulingProblem(data)) return { phase: 'recheck-error' };
  if (data.recheck?.armed.length) return { phase: 'recheck' };

  // Upstream next, after the recheck: a hotfix changed the product ahead of the
  // spec, so its alignment outranks every node step (and plan/retro alike); a
  // package ledger the runtime cannot schedule from stops everything after it.
  const late = getGrovespecAlignPackageProblem(data);
  if (late?.kind === 'align-error') return { phase: 'align-error' };
  if (data.hotfixes?.owed.length) return { phase: 'align' };
  if (late?.kind === 'package-error') return { phase: 'package-error' };

  if (nodeCount === 0) {
    return data.specDocs.tree.exists ? { phase: 'plan', planKind: 'initial' } : { phase: 'init' };
  }

  if (progress.total > 0 && progress.done === progress.total) {
    if (data.recheck?.open.length) return { phase: 'recheck-wait' };
    // Upstream next: the milestone owes its closing look before anything routes to
    // plan, and an uncomputable owed-state is said, never read as "not owed".
    if (data.milestone?.broken) return { phase: 'retro-error' };
    if (data.milestone?.owed) return { phase: 'retro' };
    // An all-done tree with parked work is not a terminal — the next planning
    // pass (plan #N: cluster the backlog, human dispositions) is due.
    return computeGrovespecBacklogTotal(data) > 0
      ? { phase: 'plan', planKind: 'followup' }
      : { phase: 'completed' };
  }
  return { phase: 'build' };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function computeGrovespecNextSteps(data: GrovespecStatusResponse): GrovespecNextStepsResult {
  const { byId: index, unresolvedBlockedBy } = buildGrovespecTreeMeta(data.tree);
  const { phase, gateKind, planKind } = detectPhase(data, index);

  // --- blocked: non-done nodes whose turn has come (root or parent done) but
  // whose blockedBy has unresolved targets (shared derivation — dangling ids
  // are unresolved there too).
  const blocked: GrovespecBlockedNode[] = [];
  for (const meta of index.values()) {
    const { node, parent } = meta;
    if (node.status === 'done') continue;
    if (parent && !isDone(parent)) continue;
    const unresolvedIds = unresolvedBlockedBy.get(node.id) ?? [];
    // Inside an open package a blocker that is a fellow member is an order, not
    // a wait — the package session builds it first (grovespec-package §3).
    const pkg = grovespecOpenPackageOf(data, node.id);
    if (pkg && unresolvedIds.every((id) => pkg.nodes.includes(id))) continue;
    if (unresolvedIds.length > 0) {
      blocked.push({ nodeId: node.id, name: node.name, unresolvedIds });
    }
  }

  // --- stuck gates: sealed gates whose record still lists open issues — the
  // only seal that waits on a human (0.18). A clean seal is the approve step
  // below; reviewed nodes with open issues and no seal are fixNeededIds.
  const stuckGates: GrovespecStuckGate[] = [];
  for (const id of data.derived.actionableIds) {
    const node = index.get(id)?.node;
    const sealed = node && getGrovespecSealedGate(node, data.reviews, data.derived.pendingApprovals);
    if (node && sealed && !sealed.takeable) stuckGates.push({ nodeId: id, name: node.name, kind: sealed.kind });
  }

  // --- escalations: merge round/maxRounds from the matching review cycle.
  const escalated: GrovespecEscalation[] = data.derived.escalated.map((e) => {
    const cycle = data.reviews.find((r) => r.nodeId === e.nodeId && r.kind === e.kind);
    return {
      nodeId: e.nodeId,
      kind: e.kind,
      ...(index.has(e.nodeId) && { name: index.get(e.nodeId)!.node.name }),
      ...(cycle?.round !== undefined && { round: cycle.round }),
      ...(cycle?.maxRounds !== undefined && { maxRounds: cycle.maxRounds }),
    };
  });

  // The tree gate sealed and awaiting the person — upstream `next` says "waiting
  // on you", so no session is offered to re-run its review.
  const treeAwaitingHuman = phase === 'tree-gate' && grovespecTreeSealed(data);

  // --- recommendations
  let recommendations: GrovespecRecommendation[];
  if (phase === 'tree-error') {
    const treePath = data.specDocs.tree.path;
    recommendations = [{
      kind: 'tree-error', filePath: treePath,
      skillCommand: `Read ${treePath} and the installed GroveSpec format contract. Diagnose why the dashboard cannot read this tree file (its parse errors name the failure) and explain the required repair. Do not run init or any workflow step until the tree reads.`,
    }];
  } else if (phase === 'init') {
    recommendations = [{ kind: 'init', skillCommand: 'grovespec init' }];
  } else if (phase === 'plan') {
    // Plan is a conversational stage (its opening interview and closing gates
    // are the human's) — the recommendation dispatches a chat session like
    // every other, never a queue.
    recommendations = [
      {
        kind: 'plan',
        skillCommand: 'grovespec plan',
        ...(planKind !== undefined && { planKind }),
        ...(planKind === 'followup' && { backlogCount: computeGrovespecBacklogTotal(data) }),
      },
    ];
  } else if (phase === 'tree-gate') {
    recommendations = treeAwaitingHuman ? [] : [
      {
        kind: 'tree-gate',
        skillCommand: 'grovespec verify',
        ...(gateKind !== undefined && { gateKind }),
      },
    ];
  } else if (phase === 'recheck') {
    recommendations = [{
      kind: 'recheck', skillCommand: 'grovespec recheck',
      candidateCount: data.recheck?.armed.length ?? 0,
    }];
  } else if (phase === 'recheck-error') {
    const problem = getGrovespecSchedulingProblem(data)!;
    recommendations = [{
      kind: 'recheck-error', filePath: problem.filePath,
      skillCommand: `Read ${problem.filePath} and the installed GroveSpec format/runtime contract. Diagnose why scheduling cannot read this ledger and explain the required repair. Preserve all candidate and wait obligations; do not run normal workflow steps until the ledger is valid.`,
    }];
  } else if (phase === 'align') {
    const owed = data.hotfixes?.owed ?? [];
    recommendations = [{
      kind: 'align', hotfixes: owed,
      skillCommand: `grovespec revise align ${owed.map((h) => h.commit.slice(0, 7)).join(' ')}`,
    }];
  } else if (phase === 'align-error' || phase === 'package-error') {
    const problem = getGrovespecAlignPackageProblem(data)!;
    recommendations = [{
      kind: phase,
      ...(problem.filePath !== undefined && { filePath: problem.filePath }),
      skillCommand: phase === 'align-error'
        ? `Run node .grovespec/bin/grovespec.mjs fresh and git status. Diagnose why GroveSpec cannot tell whether a hotfix commit still owes its alignment (${problem.message}) and explain the required repair. Do not run normal workflow steps until it can.`
        : `Read ${problem.filePath} and run node .grovespec/bin/grovespec.mjs package. Diagnose the work-package ledger problems it names (${problem.message}) and explain the required repair. Do not run normal workflow steps until the ledger is valid.`,
    }];
  } else if (phase === 'retro') {
    recommendations = [{ kind: 'retro', skillCommand: 'grovespec retro' }];
  } else if (phase === 'retro-error') {
    recommendations = [{
      kind: 'retro-error', filePath: data.config.paths.review,
      skillCommand: `Run node .grovespec/bin/grovespec.mjs retro and read the retro records under ${data.config.paths.review}. Diagnose why the milestone's retro owed-state cannot be computed (${data.milestone?.broken ?? ''}) and explain the required repair. Do not run normal workflow steps until it is computable.`,
    }];
  } else if (phase === 'recheck-wait') {
    recommendations = [];
  } else {
    // (actionableIds − stuckGates − fixNeededIds − escalated node ids)
    // PLUS the fix-needed nodes, lifecycle-reverse sorted (closest to done
    // first, mockup order); ties keep the server's document order
    // (Array.prototype.sort is stable). Fix nodes are all `reviewed`, so the
    // shared status sort lands them near the top on its own — which is why the
    // two sets are merged BEFORE the undefined guard / sort / mapping (a
    // recommendation object carries no status, so sorting must happen at node
    // level, and the merged path reuses the same dangling-id guard).
    const fixIds = data.derived.fixNeededIds ?? [];
    const fixIdSet = new Set(fixIds);
    // A draft reopened to change what it does goes to grow until grow has run
    // since (upstream needsGrow — the runtime answers it); one whose answer is
    // unknown is offered neither grow nor verify.
    const growIdSet = new Set(data.derived.growNeededIds ?? []);
    const offeredPackages = new Set<string>();
    const excluded = new Set<string>([
      ...stuckGates.map((g) => g.nodeId),
      ...fixIds,
      ...data.derived.escalated.map((e) => e.nodeId),
      ...(data.derived.stepUnknownIds ?? []),
    ]);
    recommendations = [...data.derived.actionableIds.filter((id) => !excluded.has(id)), ...fixIds]
      .map((id) => index.get(id)?.node)
      .filter((node): node is GrovespecTreeNode => node !== undefined)
      .sort(
        (a, b) =>
          (GROVESPEC_NODE_STATUSES as readonly string[]).indexOf(b.status ?? '') -
          (GROVESPEC_NODE_STATUSES as readonly string[]).indexOf(a.status ?? ''),
      )
      .flatMap((node) => {
        // A clean seal is the approve step (0.18, every mode). Otherwise a
        // `reviewed` node reaching this lane is neither a stuck gate nor a fix
        // job (both were split out above) — per upstream stepFor its next step
        // is another review round, which the status-only presentation map
        // cannot know.
        const step = getGrovespecSealedGate(node, data.reviews, data.derived.pendingApprovals)?.takeable
          ? ('approve' as const)
          : fixIdSet.has(node.id)
            ? ('fix' as const)
            : node.status === 'reviewed'
              ? ('review' as const)
              : node.status === 'draft' && growIdSet.has(node.id)
                ? ('grow' as const)
                : grovespecStatusNextStep(node.status);
        if (!step) return [];
        const ancestors = index.get(node.id)?.ancestors ?? [];
        return [
          {
            kind: 'node' as const,
            nodeId: node.id,
            name: node.name,
            step,
            skillCommand: `grovespec ${step} ${node.id}`,
            breadcrumb: [...ancestors.map((a) => a.name), node.name].join(' › '),
          },
        ];
      })
      // A member of an open work package is offered as its package, once, where
      // its first member would stand (upstream next names WP-N, not the node).
      .flatMap((rec): GrovespecRecommendation[] => {
        const pkg = grovespecOpenPackageOf(data, rec.nodeId);
        if (!pkg) return [rec];
        if (offeredPackages.has(pkg.id)) return [];
        offeredPackages.add(pkg.id);
        return [{
          kind: 'package', packageId: pkg.id, model: pkg.model, nodeIds: pkg.nodes,
          skillCommand: `grovespec package ${pkg.id}`,
        }];
      });
  }

  return { phase, recommendations, blocked, stuckGates, escalated, treeAwaitingHuman };
}

/**
 * The milestone the dashboard names: the last closed milestone when every node
 * is done and nothing is owed (the milestone is over and the next has not
 * opened), otherwise the milestone in progress — one past the newest retro record.
 */
export function getGrovespecMilestone(
  data: GrovespecStatusResponse,
): { number: number; closed: boolean } {
  const records = data.milestone?.records ?? [];
  const last = records.length > 0 ? records[records.length - 1].n : 0;
  const { progress } = data.derived;
  const allDone = progress.total > 0 && progress.done === progress.total;
  const closed = last > 0 && allDone && data.milestone?.owed === false && !data.milestone?.broken;
  return closed ? { number: last, closed } : { number: last + 1, closed };
}
