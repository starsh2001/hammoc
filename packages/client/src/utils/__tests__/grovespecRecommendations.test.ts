/**
 * grovespecRecommendations Tests
 * [Source: Story 42.2 - Task 1.3]
 */

import { describe, it, expect } from 'vitest';
import type {
  GrovespecNodeStatus,
  GrovespecReviewCycle,
  GrovespecStatusResponse,
  GrovespecTreeNode,
} from '@hammoc/shared';
import { computeGrovespecNextSteps, getGrovespecMilestone } from '../grovespecRecommendations';

// ---------------------------------------------------------------------------
// Fixture builders — `derived` is hand-specified per case (the util consumes
// the server rollups as given; recomputing them here would mask mismatches).
// ---------------------------------------------------------------------------

function node(
  id: string,
  name: string,
  status?: string,
  opts?: { blockedBy?: string[]; children?: GrovespecTreeNode[] },
): GrovespecTreeNode {
  return {
    id,
    name,
    ...(status !== undefined && { status }),
    blockedBy: opts?.blockedBy ?? [],
    children: opts?.children ?? [],
  };
}

function emptyCounts(): Record<GrovespecNodeStatus, number> {
  return { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 };
}

function makeResponse(overrides: {
  tree?: GrovespecTreeNode[];
  derived?: Partial<GrovespecStatusResponse['derived']>;
  reviews?: GrovespecReviewCycle[];
  specDocs?: Partial<GrovespecStatusResponse['specDocs']>;
}): GrovespecStatusResponse {
  return {
    config: {
      paths: {
        brief: 'docs/brief.md',
        tree: 'docs/tree.md',
        conventions: 'docs/conventions.md',
        tasks: 'docs/tasks',
        ref: 'docs/ref',
        findings: 'docs/findings.md',
        restructuring: 'docs/restructuring.md',
        review: '.grovespec/review',
      },
    },
    tree: overrides.tree ?? [],
    derived: {
      statusCounts: emptyCounts(),
      progress: { done: 0, total: 0 },
      nodeCount: 0,
      maxDepth: 0,
      actionableIds: [],
      confirmGateIds: [],
      escalated: [],
      ...overrides.derived,
    },
    reviews: overrides.reviews ?? [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref', fileCount: 0 },
      findings: { exists: false, path: 'docs/findings.md' },
      restructuring: { exists: false, path: 'docs/restructuring.md' },
      taskFileCount: 0,
      ...overrides.specDocs,
    },
  };
}

function review(
  nodeId: string,
  kind: GrovespecReviewCycle['kind'],
  status?: string,
  opts?: { round?: number; maxRounds?: number; approvedBy?: string },
): GrovespecReviewCycle {
  return {
    nodeId,
    kind,
    ...(status !== undefined && { status }),
    ...(opts?.round !== undefined && { round: opts.round }),
    ...(opts?.maxRounds !== undefined && { maxRounds: opts.maxRounds }),
    ...(opts?.approvedBy !== undefined && { approvedBy: opts.approvedBy }),
    openIssues: [],
    adjudications: [],
  };
}

// ---------------------------------------------------------------------------
// Phase detection (SM Decision 5)
// ---------------------------------------------------------------------------

describe('computeGrovespecNextSteps — phase', () => {
  it("detects 'plan' (#0) on an empty tree whose tree file exists, and recommends grovespec plan", () => {
    // init scaffolds the (empty) tree file; drawing the tree is plan #0's job —
    // recommending init here would point at a finished step.
    const result = computeGrovespecNextSteps(makeResponse({}));

    expect(result.phase).toBe('plan');
    expect(result.recommendations).toEqual([
      { kind: 'plan', skillCommand: 'grovespec plan', planKind: 'initial' },
    ]);
  });

  it("detects 'init' only when the tree file itself is missing (scaffolding never ran)", () => {
    const result = computeGrovespecNextSteps(
      makeResponse({ specDocs: { tree: { exists: false, path: 'docs/tree.md' } } }),
    );

    expect(result.phase).toBe('init');
    expect(result.recommendations).toEqual([{ kind: 'init', skillCommand: 'grovespec init' }]);
  });

  it("detects 'plan' (#N) when every node is done and parked backlog remains", () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'done', { children: [node('TASK-2', 'auth', 'done')] })],
        derived: { nodeCount: 2, progress: { done: 2, total: 2 }, followupsTotal: 2 },
        specDocs: { findings: { exists: true, path: 'docs/findings.md', openItemCount: 1 } },
      }),
    );

    expect(result.phase).toBe('plan');
    expect(result.recommendations).toEqual([
      { kind: 'plan', skillCommand: 'grovespec plan', planKind: 'followup', backlogCount: 3 },
    ]);
  });

  it("detects 'completed' when every node is done", () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'done', { children: [node('TASK-2', 'auth', 'done')] })],
        derived: { nodeCount: 2, progress: { done: 2, total: 2 } },
      }),
    );

    expect(result.phase).toBe('completed');
    expect(result.recommendations).toEqual([]);
  });

  it("detects 'tree-gate' when every node is a sketch and no tree-verify cycle exists", () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'sketch', { children: [node('TASK-2', 'auth', 'sketch')] })],
        derived: { nodeCount: 2, progress: { done: 0, total: 2 }, actionableIds: ['TASK-1'] },
      }),
    );

    expect(result.phase).toBe('tree-gate');
    // Node recommendations are REPLACED by the bare tree-gate verify.
    expect(result.recommendations).toEqual([
      { kind: 'tree-gate', skillCommand: 'grovespec verify', gateKind: 'decomposition' },
    ]);
  });

  it("stays 'tree-gate' while the tree-verify cycle is not passed yet", () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'sketch')],
        derived: { nodeCount: 1, progress: { done: 0, total: 1 } },
        reviews: [review('tree', 'tree-verify', 'in-progress')],
      }),
    );

    expect(result.phase).toBe('tree-gate');
  });

  it("stays 'tree-gate' while a passed cycle still awaits the human's approval", () => {
    // Upstream seals a clean pass as `approved_by: pending` — the gate has not
    // opened, so recommending node work here would run ahead of the human.
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'sketch')],
        derived: { nodeCount: 1, progress: { done: 0, total: 1 }, actionableIds: ['TASK-1'] },
        reviews: [review('tree', 'tree-verify', 'passed', { approvedBy: 'pending' })],
      }),
    );

    expect(result.phase).toBe('tree-gate');
  });

  it("moves to 'build' when the tree gate has passed even with all nodes still sketch", () => {
    // No approved_by = a legacy record; upstream keeps legacy tree records open.
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'sketch')],
        derived: { nodeCount: 1, progress: { done: 0, total: 1 }, actionableIds: ['TASK-1'] },
        reviews: [review('tree', 'tree-verify', 'passed')],
      }),
    );

    expect(result.phase).toBe('build');
    expect(result.recommendations).toEqual([
      {
        kind: 'node',
        nodeId: 'TASK-1',
        name: 'root',
        step: 'grow',
        skillCommand: 'grovespec grow TASK-1',
        breadcrumb: 'root',
      },
    ]);
  });

  it("re-arms 'tree-gate' on a mixed tree with sketch nodes and no open gate (plan #N model)", () => {
    // Upstream treeGateKind: ANY sketch arms the decomposition question — a
    // planning pass that added sketches to a built tree must pass the tree
    // verify again before node work resumes.
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [node('TASK-2', 'auth', 'draft'), node('TASK-3', 'ui', 'sketch')],
          }),
        ],
        derived: {
          nodeCount: 3,
          progress: { done: 1, total: 3 },
          actionableIds: ['TASK-2', 'TASK-3'],
        },
      }),
    );

    expect(result.phase).toBe('tree-gate');
    expect(result.recommendations).toEqual([
      { kind: 'tree-gate', skillCommand: 'grovespec verify', gateKind: 'decomposition' },
    ]);
  });

  it("arms the 'fidelity' gate on a pristine mapped all-done tree — not 'completed'", () => {
    // Brownfield adoption: every node is done (origin: mapped) and no node
    // gate has ever run — upstream's next step is the survey fidelity verify.
    const mapped = (id: string, name: string, children?: GrovespecTreeNode[]) => ({
      ...node(id, name, 'done', { children }),
      origin: 'mapped' as const,
    });
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [mapped('TASK-1', 'root', [mapped('TASK-2', 'auth')])],
        derived: { nodeCount: 2, progress: { done: 2, total: 2 } },
      }),
    );

    expect(result.phase).toBe('tree-gate');
    expect(result.recommendations).toEqual([
      { kind: 'tree-gate', skillCommand: 'grovespec verify', gateKind: 'fidelity' },
    ]);
  });

  it("accepts the mapped survey de facto once node-gate evidence exists — all-done reads 'completed'", () => {
    const mapped = (id: string, name: string, children?: GrovespecTreeNode[]) => ({
      ...node(id, name, 'done', { children }),
      origin: 'mapped' as const,
    });
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [mapped('TASK-1', 'root', [mapped('TASK-2', 'auth')])],
        derived: { nodeCount: 2, progress: { done: 2, total: 2 } },
        // Any non-tree review file is node-gate evidence (upstream nodeGateEvidence).
        reviews: [review('TASK-2', 'review', 'passed', { approvedBy: 'human' })],
      }),
    );

    expect(result.phase).toBe('completed');
    expect(result.recommendations).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Recommendations (build phase)
// ---------------------------------------------------------------------------

describe('computeGrovespecNextSteps — recommendations', () => {
  it('sorts lifecycle-reverse (closest to done first) and keeps document order within a status', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [
              node('TASK-2', 'sketch-a', 'sketch'),
              node('TASK-3', 'fixed-a', 'fixed'),
              node('TASK-4', 'approved-a', 'approved'),
              node('TASK-5', 'sketch-b', 'sketch'),
            ],
          }),
        ],
        derived: {
          nodeCount: 5,
          progress: { done: 1, total: 5 },
          // Server document (DFS) order.
          actionableIds: ['TASK-2', 'TASK-3', 'TASK-4', 'TASK-5'],
        },
        // Sketch nodes arm the decomposition gate — an open (legacy passed)
        // tree cycle keeps these fixtures in the build phase.
        reviews: [review('tree', 'tree-verify', 'passed')],
      }),
    );

    expect(result.recommendations.map((r) => (r.kind === 'node' ? r.nodeId : r.kind))).toEqual([
      'TASK-3', // fixed
      'TASK-4', // approved
      'TASK-2', // sketch (doc order preserved…
      'TASK-5', // …within the same status)
    ]);
  });

  it('maps steps and skill commands per the display contract — fixed re-runs review', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [
              node('TASK-2', 'a', 'draft'),
              node('TASK-3', 'b', 'implemented'),
              node('TASK-4', 'c', 'fixed'),
            ],
          }),
        ],
        derived: {
          nodeCount: 4,
          progress: { done: 1, total: 4 },
          actionableIds: ['TASK-2', 'TASK-3', 'TASK-4'],
        },
      }),
    );

    const byId = new Map(
      result.recommendations.flatMap((r) => (r.kind === 'node' ? [[r.nodeId, r] as const] : [])),
    );
    expect(byId.get('TASK-2')).toMatchObject({ step: 'verify', skillCommand: 'grovespec verify TASK-2' });
    expect(byId.get('TASK-3')).toMatchObject({ step: 'review', skillCommand: 'grovespec review TASK-3' });
    // fixed → review re-run, NOT a fix re-run (WORKFLOW §2 contract).
    expect(byId.get('TASK-4')).toMatchObject({ step: 'review', skillCommand: 'grovespec review TASK-4' });
  });

  it('excludes a stuck sealed gate and escalated nodes from the buttons and surfaces them separately', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [
              node('TASK-2', 'profile', 'reviewed'),
              node('TASK-3', 'theme', 'fixed'),
              node('TASK-4', 'billing', 'sketch'),
            ],
          }),
        ],
        derived: {
          nodeCount: 4,
          progress: { done: 1, total: 4 },
          // Server actionableIds INCLUDE reviewed/escalated nodes (status ≠ done).
          actionableIds: ['TASK-2', 'TASK-3', 'TASK-4'],
          confirmGateIds: ['TASK-2'],
          pendingApprovals: [{ nodeId: 'TASK-2', kind: 'review' }],
          escalated: [{ nodeId: 'TASK-3', kind: 'review' }],
        },
        reviews: [
          // Sealed passed, but its record still lists an issue — no mode approves past it.
          { ...review('TASK-2', 'review', 'passed', { approvedBy: 'pending' }), openIssues: [{ what: 'left open' }] },
          review('TASK-3', 'review', 'escalated', { round: 5, maxRounds: 5 }),
          review('tree', 'tree-verify', 'passed'),
        ],
      }),
    );

    expect(result.recommendations.map((r) => (r.kind === 'node' ? r.nodeId : r.kind))).toEqual([
      'TASK-4',
    ]);
    expect(result.stuckGates).toEqual([{ nodeId: 'TASK-2', name: 'profile', kind: 'review' }]);
    expect(result.escalated).toEqual([
      { nodeId: 'TASK-3', kind: 'review', name: 'theme', round: 5, maxRounds: 5 },
    ]);
  });

  it('turns fixNeededIds into fix buttons and a clean seal into an approve button (BS-15, 0.18)', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [
              node('TASK-2', 'auth parser', 'reviewed'),
              node('TASK-3', 'theme', 'reviewed'),
              node('TASK-4', 'billing', 'sketch'),
            ],
          }),
        ],
        derived: {
          nodeCount: 4,
          progress: { done: 1, total: 4 },
          // Server actionableIds INCLUDE reviewed nodes (status ≠ done).
          actionableIds: ['TASK-2', 'TASK-3', 'TASK-4'],
          // TASK-2 review left open issues; TASK-3 sits sealed clean — nothing
          // to decide, so the driver's approve step in every mode.
          confirmGateIds: ['TASK-3'],
          pendingApprovals: [{ nodeId: 'TASK-3', kind: 'review' }],
          fixNeededIds: ['TASK-2'],
        },
        reviews: [
          review('TASK-2', 'review', 'in-progress'),
          review('TASK-3', 'review', 'passed', { approvedBy: 'pending' }),
          review('tree', 'tree-verify', 'passed'),
        ],
      }),
    );

    // reviewed sorts ahead of sketch, so the approve and the fix land first.
    expect(result.recommendations).toEqual([
      {
        kind: 'node',
        nodeId: 'TASK-3',
        name: 'theme',
        step: 'approve',
        skillCommand: 'grovespec approve TASK-3',
        breadcrumb: 'root › theme',
      },
      {
        kind: 'node',
        nodeId: 'TASK-2',
        name: 'auth parser',
        step: 'fix',
        skillCommand: 'grovespec fix TASK-2',
        breadcrumb: 'root › auth parser',
      },
      {
        kind: 'node',
        nodeId: 'TASK-4',
        name: 'billing',
        step: 'grow',
        skillCommand: 'grovespec grow TASK-4',
        breadcrumb: 'root › billing',
      },
    ]);
    // Neither waits on a human.
    expect(result.stuckGates).toEqual([]);
  });

  it('surfaces a fix-needed node even when the server left it out of actionableIds', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'done', { children: [node('TASK-2', 'auth', 'reviewed')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: [],
          // Dangling id alongside the real one — the tree lookup guard must hold.
          fixNeededIds: ['TASK-2', 'TASK-404'],
        },
      }),
    );

    expect(result.recommendations).toEqual([
      {
        kind: 'node',
        nodeId: 'TASK-2',
        name: 'auth',
        step: 'fix',
        skillCommand: 'grovespec fix TASK-2',
        breadcrumb: 'root › auth',
      },
    ]);
  });

  it('builds the breadcrumb from ancestor names plus self, › separated', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', '앱 셸', 'done', {
            children: [
              node('TASK-3', '대시보드 화면', 'done', {
                children: [node('TASK-10', 'DST 경계 처리', 'sketch')],
              }),
            ],
          }),
        ],
        derived: {
          nodeCount: 3,
          progress: { done: 2, total: 3 },
          actionableIds: ['TASK-10'],
        },
        reviews: [review('tree', 'tree-verify', 'passed')],
      }),
    );

    expect(result.recommendations[0]).toMatchObject({
      kind: 'node',
      breadcrumb: '앱 셸 › 대시보드 화면 › DST 경계 처리',
    });
  });
});

// ---------------------------------------------------------------------------
// Blocked derivation
// ---------------------------------------------------------------------------

describe('computeGrovespecNextSteps — blocked', () => {
  it('reports a node whose turn has come (parent done) but whose blockedBy is unresolved', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [
              node('TASK-2', 'auth', 'implemented'),
              node('TASK-11', '윤초 보정', 'sketch', { blockedBy: ['TASK-2'] }),
            ],
          }),
        ],
        derived: { nodeCount: 3, progress: { done: 1, total: 3 }, actionableIds: ['TASK-2'] },
      }),
    );

    expect(result.blocked).toEqual([
      { nodeId: 'TASK-11', name: '윤초 보정', unresolvedIds: ['TASK-2'] },
    ]);
  });

  it('treats dangling blockedBy ids as unresolved (42.1 parity)', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'sketch', { blockedBy: ['TASK-99'] })],
        derived: { nodeCount: 1, progress: { done: 0, total: 1 } },
        reviews: [review('tree', 'tree-verify', 'passed')],
      }),
    );

    expect(result.blocked).toEqual([
      { nodeId: 'TASK-1', name: 'root', unresolvedIds: ['TASK-99'] },
    ]);
  });

  it('does not report nodes whose blockers are all done, nor nodes whose parent is not done yet', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [
          node('TASK-1', 'root', 'done', {
            children: [
              node('TASK-2', 'auth', 'done'),
              // Blocker resolved → not blocked.
              node('TASK-3', 'billing', 'sketch', { blockedBy: ['TASK-2'] }),
              // Parent (TASK-4) not done → its child's turn has not come.
              node('TASK-4', 'panel', 'draft', {
                children: [node('TASK-5', 'widget', 'sketch', { blockedBy: ['TASK-99'] })],
              }),
            ],
          }),
        ],
        derived: {
          nodeCount: 5,
          progress: { done: 2, total: 5 },
          actionableIds: ['TASK-3', 'TASK-4'],
        },
      }),
    );

    expect(result.blocked).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Escalations
// ---------------------------------------------------------------------------

describe('computeGrovespecNextSteps — escalated', () => {
  it("keeps the tree-verify escalation as nodeId 'tree' without a node name", () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'sketch')],
        derived: {
          nodeCount: 1,
          progress: { done: 0, total: 1 },
          escalated: [{ nodeId: 'tree', kind: 'tree-verify' }],
        },
        reviews: [review('tree', 'tree-verify', 'escalated', { round: 3, maxRounds: 3 })],
      }),
    );

    expect(result.escalated).toEqual([
      { nodeId: 'tree', kind: 'tree-verify', round: 3, maxRounds: 3 },
    ]);
  });

  it('omits round/maxRounds when no matching review cycle carries them', () => {
    const result = computeGrovespecNextSteps(
      makeResponse({
        tree: [node('TASK-1', 'root', 'done', { children: [node('TASK-2', 'theme', 'fixed')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          escalated: [{ nodeId: 'TASK-2', kind: 'verify' }],
        },
      }),
    );

    expect(result.escalated).toEqual([{ nodeId: 'TASK-2', kind: 'verify', name: 'theme' }]);
  });
});

// ---------------------------------------------------------------------------
// Milestone — retro owed-state (upstream next: retro before plan #N)
// ---------------------------------------------------------------------------

describe('computeGrovespecNextSteps — retro', () => {
  const allDone = (milestone: GrovespecStatusResponse['milestone'], followupsTotal = 0): GrovespecStatusResponse => ({
    ...makeResponse({
      tree: [node('TASK-1', 'Root', 'done')],
      derived: { nodeCount: 1, progress: { done: 1, total: 1 }, followupsTotal },
    }),
    milestone,
  });

  it('an owed retro comes before the plan #N the backlog would otherwise open', () => {
    const res = computeGrovespecNextSteps(allDone({ records: [], owed: true, broken: null }, 2));
    expect(res.phase).toBe('retro');
    expect(res.recommendations).toEqual([{ kind: 'retro', skillCommand: 'grovespec retro' }]);
  });

  it('a closed milestone routes on as before (plan #N or completed)', () => {
    const closed = { records: [{ n: 1, path: '.grovespec/review/retro-1.md' }], owed: false, broken: null };
    expect(computeGrovespecNextSteps(allDone(closed, 2)).phase).toBe('plan');
    expect(computeGrovespecNextSteps(allDone(closed)).phase).toBe('completed');
  });

  it('an uncomputable owed-state is said, never read as not owed', () => {
    const res = computeGrovespecNextSteps(allDone({ records: [], owed: false, broken: 'git log failed' }, 2));
    expect(res.phase).toBe('retro-error');
    expect(res.recommendations[0]).toMatchObject({ kind: 'retro-error', filePath: '.grovespec/review' });
  });
});

describe('getGrovespecMilestone', () => {
  const rec = (n: number) => ({ n, path: `.grovespec/review/retro-${n}.md` });
  const withMilestone = (done: number, milestone: GrovespecStatusResponse['milestone']): GrovespecStatusResponse => ({
    ...makeResponse({ derived: { nodeCount: 2, progress: { done, total: 2 } } }),
    milestone,
  });

  it('names the milestone in progress — one past the newest record', () => {
    expect(getGrovespecMilestone(withMilestone(1, undefined))).toEqual({ number: 1, closed: false });
    expect(getGrovespecMilestone(withMilestone(1, { records: [rec(1), rec(2)], owed: false, broken: null })))
      .toEqual({ number: 3, closed: false });
  });

  it('an owed retro still belongs to the milestone it closes', () => {
    expect(getGrovespecMilestone(withMilestone(2, { records: [rec(1)], owed: true, broken: null })))
      .toEqual({ number: 2, closed: false });
  });

  it('every node done and nothing owed names the last milestone as closed', () => {
    expect(getGrovespecMilestone(withMilestone(2, { records: [rec(1), rec(2)], owed: false, broken: null })))
      .toEqual({ number: 2, closed: true });
  });
});

// ---------------------------------------------------------------------------
// Hotfix alignment and work packages (GroveSpec 0.29.0 / 0.30.0, ISSUE-188)
// ---------------------------------------------------------------------------

describe('computeGrovespecNextSteps — align and work packages (ISSUE-188)', () => {
  const building = (extra: Partial<GrovespecStatusResponse>): GrovespecStatusResponse => ({
    ...makeResponse({
      tree: [node('TASK-1', 'root', 'done', {
        children: [
          node('TASK-2', 'auth', 'approved'),
          node('TASK-3', 'session', 'approved', { blockedBy: ['TASK-2'] }),
          node('TASK-4', 'billing', 'draft'),
        ],
      })],
      derived: { nodeCount: 4, progress: { done: 1, total: 4 }, actionableIds: ['TASK-2', 'TASK-4'] },
    }),
    ...extra,
  });
  const HOTFIX = { commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', subject: 'hotfix: login crashed' };
  const WP = { path: '.grovespec/packages.yaml', problems: [], list: [{ id: 'WP-1', model: 'sonnet', nodes: ['TASK-2', 'TASK-3'], open: true }] };

  it('an owed hotfix routes align ahead of every node step', () => {
    const res = computeGrovespecNextSteps(building({ hotfixes: { owed: [HOTFIX], broken: null } }));
    expect(res.phase).toBe('align');
    expect(res.recommendations).toEqual([
      { kind: 'align', hotfixes: [HOTFIX], skillCommand: 'grovespec revise align a1b2c3d' },
    ]);
  });

  it('an armed recheck still goes first, as in runtime next', () => {
    const res = computeGrovespecNextSteps(building({
      hotfixes: { owed: [HOTFIX], broken: null },
      recheck: { state: 'armed', path: '.grovespec/candidates.yaml', open: [], armed: [{ node: 'TASK-1', from: 'TASK-2', need: 'x', declared: '', closed: '', verdict: '' }], waiting: [], broken: null, waitProblems: [] },
    }));
    expect(res.phase).toBe('recheck');
  });

  it('an unreadable hotfix history and a package ledger problem are diagnoses, not node work', () => {
    const align = computeGrovespecNextSteps(building({ hotfixes: { owed: [], broken: 'git log failed' } }));
    expect(align.phase).toBe('align-error');
    expect(align.recommendations).toEqual([expect.objectContaining({ kind: 'align-error' })]);
    expect(align.recommendations[0]).not.toHaveProperty('filePath');

    const pkg = computeGrovespecNextSteps(building({ packages: { ...WP, problems: ['.grovespec/packages.yaml  entry 1  model is empty'] } }));
    expect(pkg.phase).toBe('package-error');
    expect(pkg.recommendations).toEqual([expect.objectContaining({ kind: 'package-error', filePath: '.grovespec/packages.yaml' })]);
  });

  it('offers an open package once in place of its members, and a member blocked by a fellow member is not blocked', () => {
    const res = computeGrovespecNextSteps(building({ packages: WP }));
    expect(res.phase).toBe('build');
    expect(res.recommendations).toEqual([
      { kind: 'package', packageId: 'WP-1', model: 'sonnet', nodeIds: ['TASK-2', 'TASK-3'], skillCommand: 'grovespec package WP-1' },
      expect.objectContaining({ kind: 'node', nodeId: 'TASK-4', step: 'verify' }),
    ]);
    expect(res.blocked).toEqual([]);
  });

  it('a closed or dropped package leaves its nodes to run one by one', () => {
    const res = computeGrovespecNextSteps(building({ packages: { ...WP, list: [{ ...WP.list[0], open: false }] } }));
    expect(res.recommendations.map((r) => r.kind)).toEqual(['node', 'node']);
    expect(res.blocked).toEqual([expect.objectContaining({ nodeId: 'TASK-3', unresolvedIds: ['TASK-2'] })]);
  });
});
