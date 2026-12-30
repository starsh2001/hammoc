/**
 * grovespecLoop tests — the 4-branch queue-loop card judgment.
 *
 * Same convention as grovespecRecommendations.test.ts: `derived` is
 * hand-specified per case (the util consumes the server rollups as given;
 * recomputing them here would mask contract mismatches).
 */

import { describe, it, expect } from 'vitest';
import type {
  GrovespecNodeStatus,
  GrovespecReviewCycle,
  GrovespecStatusResponse,
  GrovespecTreeNode,
} from '@hammoc/shared';
import {
  buildGrovespecNextLoopScript,
  computeGrovespecLoopState,
} from '../grovespecLoop';

// ---------------------------------------------------------------------------
// Fixture builders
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
  opts?: { approvedBy?: string },
): GrovespecReviewCycle {
  return {
    nodeId,
    kind,
    ...(status !== undefined && { status }),
    ...(opts?.approvedBy !== undefined && { approvedBy: opts.approvedBy }),
    openIssues: [],
    adjudications: [],
  };
}

// ---------------------------------------------------------------------------
// Loop source (SKILL "Looping it" contract, runner translation — Story 55.2)
// ---------------------------------------------------------------------------

describe('buildGrovespecNextLoopScript', () => {
  it('generates the runner loop with one cap for both modes, only the prompt differing', () => {
    const ask = buildGrovespecNextLoopScript(false, 100);
    const auto = buildGrovespecNextLoopScript(true, 100);

    expect(ask).toContain('for (let i = 1; i <= 100; i++)');
    expect(ask).toContain('await api.session()'); // fresh session per iteration = cold-review premise
    expect(ask).toContain("includes('NOTHING_TO_WORK')");
    expect(ask).toContain('`grovespec next`');
    expect(ask).not.toContain('grovespec next auto');
    expect(auto).toContain('`grovespec next auto`');
    expect(() => new Function(`return (async (api) => {\n${ask}\n})`)).not.toThrow();
  });

  it('carries the project cap verbatim', () => {
    expect(buildGrovespecNextLoopScript(true, 7)).toContain('for (let i = 1; i <= 7; i++)');
  });

  it('passes the dashboard engine pick through to the session call', () => {
    expect(buildGrovespecNextLoopScript(false, 5, 'codex')).toContain("await api.session({ engine: 'codex' })");
  });
});

// ---------------------------------------------------------------------------
// 4-branch judgment
// ---------------------------------------------------------------------------

describe('computeGrovespecLoopState — loop branch', () => {
  it('unparked actionable work → loop', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'draft')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: ['TASK-2'],
          pendingApprovals: [],
          machineApprovedCount: 0,
          followupsTotal: 0,
        },
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.waiting).toEqual([]);
    expect(res.machineTakeable).toEqual([]);
  });

  it('an armed tree gate keeps the loop runnable even with nothing actionable', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'wip', { children: [node('TASK-2', 'A', 'sketch')] })],
        derived: { nodeCount: 2, progress: { done: 0, total: 2 }, actionableIds: [] },
        reviews: [review('tree', 'tree-verify', 'in-progress')],
      }),
    );
    expect(res.branch).toBe('loop');
  });

  it('timelog-3 shape: a sealed clean sibling is an approve step for the loop, named for the auto dialog', () => {
    // TASK-2 sealed passed+pending with no open issues — 0.18: nothing to
    // decide, the driver takes it in either mode — so it waits on nobody;
    // the auto dialog still names it (an unseen spec gets machine-approved).
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [
          node('TASK-1', 'timelog CLI 뼈대', 'done', {
            children: [node('TASK-2', '저장소', 'draft'), node('TASK-3', '집계', 'draft')],
          }),
        ],
        derived: {
          nodeCount: 3,
          progress: { done: 1, total: 3 },
          actionableIds: ['TASK-2', 'TASK-3'],
          pendingApprovals: [{ nodeId: 'TASK-2', kind: 'verify' }],
          machineApprovedCount: 0,
          followupsTotal: 3,
        },
        reviews: [
          review('tree', 'tree-verify', 'passed', { approvedBy: 'human' }),
          review('TASK-2', 'verify', 'passed', { approvedBy: 'pending' }),
          review('TASK-3', 'verify', 'in-progress'),
        ],
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.waiting).toEqual([]);
    expect(res.machineTakeable).toEqual(['TASK-2']);
  });
});

describe('computeGrovespecLoopState — human-wait branch', () => {
  it('a sealed CLEAN spec gate is not a wait — the loop takes it in both modes (0.18)', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'draft')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: ['TASK-2'],
          pendingApprovals: [{ nodeId: 'TASK-2', kind: 'verify' }],
        },
        reviews: [review('TASK-2', 'verify', 'passed', { approvedBy: 'pending' })],
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.waiting).toEqual([]);
    expect(res.machineTakeable).toEqual(['TASK-2']);
  });

  it('a sealed review still listing open issues → human-wait, nothing for either mode', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'reviewed')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: ['TASK-2'],
          confirmGateIds: ['TASK-2'],
          pendingApprovals: [{ nodeId: 'TASK-2', kind: 'review' }],
        },
        reviews: [{ ...review('TASK-2', 'review', 'passed', { approvedBy: 'pending' }), openIssues: [{ what: 'left open' }] }],
      }),
    );
    expect(res.branch).toBe('human-wait');
    expect(res.waiting).toEqual([{ kind: 'review-issues', nodeId: 'TASK-2', name: 'Store' }]);
    expect(res.machineTakeable).toEqual([]);
  });

  it('a pre-build tree sealed at the human-only tree gate → human-wait even though sketches are actionable', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'sketch', { children: [node('TASK-2', 'A', 'sketch')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 0, total: 2 },
          actionableIds: ['TASK-1'],
          pendingApprovals: [{ nodeId: 'tree', kind: 'tree-verify' }],
        },
        reviews: [review('tree', 'tree-verify', 'passed', { approvedBy: 'pending' })],
      }),
    );
    expect(res.branch).toBe('human-wait');
    expect(res.waiting).toEqual([{ kind: 'tree-approval', nodeId: 'tree' }]);
    // The tree gate is never the machine's — no auto first-action warning.
    expect(res.machineTakeable).toEqual([]);
  });

  // verify15 신규-A: passed + pending records the SERVER does not list as sealed
  // (no seal evidence — approve refuses them) are machine work, not waits.
  it('an unsealed pending review with open issues is fix work for the loop, not a human wait', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'reviewed')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: ['TASK-2'],
          fixNeededIds: ['TASK-2'],
          pendingApprovals: [],
        },
        reviews: [{ ...review('TASK-2', 'review', 'passed', { approvedBy: 'pending' }), openIssues: [{ what: 'left open' }] }],
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.waiting).toEqual([]);
    expect(res.machineTakeable).toEqual([]);
  });

  it('an unsealed clean pending spec is not offered as a machine approval', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'draft')] })],
        derived: { nodeCount: 2, progress: { done: 1, total: 2 }, actionableIds: ['TASK-2'], pendingApprovals: [] },
        reviews: [review('TASK-2', 'verify', 'passed', { approvedBy: 'pending' })],
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.machineTakeable).toEqual([]);
  });

  it('an unsealed pending tree record keeps the loop running its verify, not waiting', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'sketch', { children: [node('TASK-2', 'A', 'sketch')] })],
        derived: { nodeCount: 2, progress: { done: 0, total: 2 }, actionableIds: ['TASK-1'], pendingApprovals: [] },
        reviews: [review('tree', 'tree-verify', 'passed', { approvedBy: 'pending' })],
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.waiting).toEqual([]);
  });
});

describe('computeGrovespecLoopState — plan branch', () => {
  it('empty tree → plan #0 (interview)', () => {
    const res = computeGrovespecLoopState(makeResponse({ derived: { nodeCount: 0 } }));
    expect(res.branch).toBe('plan');
    expect(res.planKind).toBe('initial');
  });

  it('all done with parked followups → plan #N', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done')],
        derived: { nodeCount: 1, progress: { done: 1, total: 1 }, followupsTotal: 2 },
      }),
    );
    expect(res.branch).toBe('plan');
    expect(res.planKind).toBe('followup');
    expect(res.followupsTotal).toBe(2);
  });

  it('all done with OPEN findings backlog items → plan #N too, summed into backlogTotal', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done')],
        derived: { nodeCount: 1, progress: { done: 1, total: 1 }, followupsTotal: 1 },
        specDocs: {
          findings: { exists: true, path: 'docs/findings.md', openItemCount: 2 },
          restructuring: { exists: true, path: 'docs/restructuring.md', openItemCount: 1 },
        },
      }),
    );
    expect(res.branch).toBe('plan');
    expect(res.planKind).toBe('followup');
    expect(res.backlogTotal).toBe(4);
  });

  it('a fully checked-off backlog file parks nothing — all done reads none, not plan', () => {
    // Upstream backlogCounts counts unchecked `- [ ]` rows; existence alone is
    // a finished backlog, and looping plan on it would never terminate.
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done')],
        derived: { nodeCount: 1, progress: { done: 1, total: 1 } },
        specDocs: { findings: { exists: true, path: 'docs/findings.md', openItemCount: 0 } },
      }),
    );
    expect(res.branch).toBe('none');
  });
});

describe('computeGrovespecLoopState — tree gate (upstream treeGateKind/treeGatePending)', () => {
  it('a pristine mapped all-done tree arms the fidelity gate → loop (the verify rounds are machine work)', () => {
    const mapped = (id: string, name: string, children?: GrovespecTreeNode[]) => ({
      ...node(id, name, 'done', { children }),
      origin: 'mapped' as const,
    });
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [mapped('TASK-1', 'Root', [mapped('TASK-2', 'A')])],
        derived: { nodeCount: 2, progress: { done: 2, total: 2 } },
      }),
    );
    expect(res.branch).toBe('loop');
  });

  it('node-gate evidence stands the mapped survey down — all done reads none', () => {
    const mapped = (id: string, name: string) => ({
      ...node(id, name, 'done'),
      origin: 'mapped' as const,
    });
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [mapped('TASK-1', 'Root')],
        derived: { nodeCount: 1, progress: { done: 1, total: 1 } },
        reviews: [review('TASK-1', 'review', 'passed', { approvedBy: 'human' })],
      }),
    );
    expect(res.branch).toBe('none');
  });
});

describe('computeGrovespecLoopState — sealed gates (upstream 0.18 takeable)', () => {
  it('a clean sealed REVIEW gate is machine-takeable too — not only spec verifies', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'reviewed')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: ['TASK-2'],
          confirmGateIds: ['TASK-2'],
          pendingApprovals: [{ nodeId: 'TASK-2', kind: 'review' }],
        },
        reviews: [review('TASK-2', 'review', 'passed', { approvedBy: 'pending' })],
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.machineTakeable).toEqual(['TASK-2']);
  });

  it('an UNCLEAN sealed gate (open issues) stays the human’s — a wait row, never machine-takeable', () => {
    const unclean: GrovespecReviewCycle = {
      ...review('TASK-2', 'verify', 'passed', { approvedBy: 'pending' }),
      openIssues: [{ what: 'left open' }],
    };
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done', { children: [node('TASK-2', 'Store', 'draft')] })],
        derived: {
          nodeCount: 2,
          progress: { done: 1, total: 2 },
          actionableIds: ['TASK-2'],
          pendingApprovals: [{ nodeId: 'TASK-2', kind: 'verify' }],
        },
        reviews: [unclean],
      }),
    );
    expect(res.branch).toBe('human-wait');
    expect(res.waiting).toEqual([{ kind: 'spec-issues', nodeId: 'TASK-2', name: 'Store' }]);
    expect(res.machineTakeable).toEqual([]);
  });
});

describe('computeGrovespecLoopState — none branch + ratify badge', () => {
  it('all done and clean → none', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done')],
        derived: { nodeCount: 1, progress: { done: 1, total: 1 } },
      }),
    );
    expect(res.branch).toBe('none');
  });

  it('machineApprovedCount passes through in every branch (the badge is standing)', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'done')],
        derived: { nodeCount: 1, progress: { done: 1, total: 1 }, machineApprovedCount: 2 },
      }),
    );
    expect(res.branch).toBe('none');
    expect(res.machineApprovedCount).toBe(2);
  });

  it('pre-42.x payloads without the new rollups degrade to empty, never crash', () => {
    const res = computeGrovespecLoopState(
      makeResponse({
        tree: [node('TASK-1', 'Root', 'draft')],
        derived: { nodeCount: 1, progress: { done: 0, total: 1 }, actionableIds: ['TASK-1'] },
      }),
    );
    expect(res.branch).toBe('loop');
    expect(res.machineApprovedCount).toBe(0);
    expect(res.followupsTotal).toBe(0);
  });
});

describe('computeGrovespecLoopState — retro (upstream next runs it in both modes)', () => {
  const allDone = (milestone: GrovespecStatusResponse['milestone']): GrovespecStatusResponse => ({
    ...makeResponse({
      tree: [node('TASK-1', 'Root', 'done')],
      derived: { nodeCount: 1, progress: { done: 1, total: 1 }, followupsTotal: 2 },
    }),
    milestone,
  });

  it('an owed retro is loop work, ahead of the parked plan #N', () => {
    expect(computeGrovespecLoopState(allDone({ records: [], owed: true, broken: null })).branch).toBe('loop');
  });

  it('an uncomputable owed-state leaves nothing to drive', () => {
    expect(computeGrovespecLoopState(allDone({ records: [], owed: false, broken: 'git log failed' })).branch).toBe('none');
  });
});

describe('computeGrovespecLoopState — align and work packages (ISSUE-188)', () => {
  const building = (extra: Partial<GrovespecStatusResponse>): GrovespecStatusResponse => ({
    ...makeResponse({
      tree: [node('TASK-1', 'root', 'done', { children: [node('TASK-2', 'auth', 'approved')] })],
      derived: { nodeCount: 2, progress: { done: 1, total: 2 }, actionableIds: ['TASK-2'] },
    }),
    ...extra,
  });

  it('an owed hotfix is the loop\'s own work, even on an all-done tree', () => {
    const owed = { owed: [{ commit: 'a1b2c3d', subject: 'hotfix: x' }], broken: null };
    expect(computeGrovespecLoopState(building({ hotfixes: owed })).branch).toBe('loop');
    const allDone = makeResponse({
      tree: [node('TASK-1', 'root', 'done')],
      derived: { nodeCount: 1, progress: { done: 1, total: 1 } },
    });
    expect(computeGrovespecLoopState({ ...allDone, hotfixes: owed }).branch).toBe('loop');
  });

  it('an unreadable hotfix history or a package ledger problem keeps both runners off', () => {
    expect(computeGrovespecLoopState(building({ hotfixes: { owed: [], broken: 'git log failed' } })).branch).toBe('recheck-error');
    expect(computeGrovespecLoopState(building({
      packages: { path: '.grovespec/packages.yaml', problems: ['bad'], list: [] },
    })).branch).toBe('recheck-error');
  });
});
