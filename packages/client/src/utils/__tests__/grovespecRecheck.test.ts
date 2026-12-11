import { describe, expect, it } from 'vitest';
import type { GrovespecStatusResponse } from '@hammoc/shared';
import { computeGrovespecNextSteps } from '../grovespecRecommendations';
import { computeGrovespecLoopState } from '../grovespecLoop';

type Recheck = NonNullable<GrovespecStatusResponse['recheck']>;
const candidate = {
  node: 'TASK-2', from: 'TASK-1', need: 'The shared contract changed',
  declared: '2026-10-04T00:00:00Z', closed: '', verdict: '',
};

function project(state?: Recheck['state']): GrovespecStatusResponse {
  const data: GrovespecStatusResponse = {
    config: { paths: {
      brief: 'docs/brief.md', tree: 'docs/tree.md', conventions: 'docs/conventions.md',
      tasks: 'docs/tasks', ref: 'docs/ref', findings: 'docs/findings.md',
      restructuring: 'docs/restructuring.md', review: '.grovespec/review',
    } },
    tree: [{ id: 'TASK-1', name: 'Root', status: 'done', blockedBy: [], children: [
      { id: 'TASK-2', name: 'Consumer', status: 'done', blockedBy: [], children: [] },
    ] }],
    derived: {
      statusCounts: { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 2 },
      progress: { done: 2, total: 2 }, nodeCount: 2, maxDepth: 2,
      actionableIds: [], confirmGateIds: [], escalated: [],
    },
    reviews: [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      ref: { exists: false, path: 'docs/ref', fileCount: 0 },
      findings: { exists: false, path: 'docs/findings.md' },
      restructuring: { exists: false, path: 'docs/restructuring.md' }, taskFileCount: 2,
    },
  };
  const entry = { ...candidate, from: state === 'waiting' ? 'TASK-9' : candidate.from };
  if (state) data.recheck = {
    state, path: '.grovespec/candidates.yaml', waitProblems: [],
    open: state === 'armed' || state === 'waiting' ? [entry] : [],
    armed: state === 'armed' ? [entry] : [],
    waiting: state === 'waiting' ? [entry] : [],
    broken: state === 'broken' ? 'Invalid candidate ledger' : null,
  };
  return data;
}

describe('GroveSpec recheck scheduling across dashboard surfaces', () => {
  it.each([undefined, 'absent', 'empty'] as const)('keeps clean completion for %s', (state) => {
    const data = project(state);
    expect(computeGrovespecNextSteps(data).phase).toBe('completed');
    expect(computeGrovespecLoopState(data).branch).toBe('none');
  });

  it('routes all armed candidates through one recheck before backlog planning', () => {
    const data = project('armed');
    data.derived.followupsTotal = 3;
    data.recheck!.armed.push({ ...candidate, node: 'TASK-3' });
    data.recheck!.open = [...data.recheck!.armed];
    const next = computeGrovespecNextSteps(data);
    expect(next.phase).toBe('recheck');
    expect(next.recommendations).toEqual([
      { kind: 'recheck', skillCommand: 'grovespec recheck', candidateCount: 2 },
    ]);
    expect(computeGrovespecLoopState(data).branch).toBe('loop');
    expect(data.derived.progress).toEqual({ done: 2, total: 2 });
  });

  it('keeps a waiting obligation visible even when the displayed tree is all done', () => {
    const data = project('waiting');
    data.derived.followupsTotal = 2;
    expect(computeGrovespecNextSteps(data)).toMatchObject({ phase: 'recheck-wait', recommendations: [] });
    expect(computeGrovespecLoopState(data).branch).toBe('recheck-wait');
  });

  it('lets ordinary work continue while an origin has not finished', () => {
    const data = project('waiting');
    data.tree[0].status = 'approved';
    data.recheck!.waiting[0].from = 'TASK-1';
    data.derived.progress.done = 1;
    data.derived.actionableIds = ['TASK-1'];
    const next = computeGrovespecNextSteps(data);
    expect(next.phase).toBe('build');
    expect(next.recommendations[0].skillCommand).toBe('grovespec implement TASK-1');
    expect(computeGrovespecLoopState(data).branch).toBe('loop');
  });

  it.each(['broken', 'wait-ledger'] as const)('offers diagnosis and blocks loops on %s', (kind) => {
    const data = project(kind === 'broken' ? 'broken' : 'armed');
    if (kind === 'wait-ledger') data.recheck!.waitProblems = ['Invalid wait ledger'];
    data.derived.pendingApprovals = [{ nodeId: 'TASK-1', kind: 'verify' }];
    data.reviews = [{ nodeId: 'TASK-1', kind: 'verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] }];
    const next = computeGrovespecNextSteps(data);
    expect(next.phase).toBe('recheck-error');
    expect(next.recommendations).toHaveLength(1);
    expect(next.recommendations[0]).toMatchObject({
      kind: 'recheck-error',
      filePath: `.grovespec/${kind === 'broken' ? 'candidates' : 'waits'}.yaml`,
    });
    expect(next.recommendations[0].skillCommand).not.toBe('grovespec recheck');
    expect(computeGrovespecLoopState(data).branch).toBe('recheck-error');
  });

  it.each(['armed', 'broken'] as const)('preserves the runtime tree-gate priority over %s', (state) => {
    const data = project(state);
    data.tree[0].status = 'sketch';
    data.derived.progress.done = 1;
    expect(computeGrovespecNextSteps(data).phase).toBe('tree-gate');
    expect(computeGrovespecLoopState(data).branch).toBe('loop');
    data.reviews = [{ nodeId: 'tree', kind: 'tree-verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] }];
    // The server lists the record as sealed (passed + pending + seal evidence).
    data.derived.pendingApprovals = [{ nodeId: 'tree', kind: 'tree-verify' }];
    expect(computeGrovespecLoopState(data).branch).toBe('human-wait');
  });

  it('rechecks before unrelated human approvals and escalations', () => {
    const data = project('armed');
    data.tree[0].children.push({ id: 'TASK-3', name: 'Waiting', status: 'reviewed', blockedBy: [], children: [] });
    data.derived.progress = { done: 2, total: 3 };
    data.derived.nodeCount = 3;
    data.derived.confirmGateIds = ['TASK-3'];
    data.derived.escalated = [{ nodeId: 'TASK-3', kind: 'review' }];
    expect(computeGrovespecNextSteps(data).phase).toBe('recheck');
    expect(computeGrovespecLoopState(data).branch).toBe('loop');
  });

  it.each(['in-progress', 'escalated', 'passed'] as const)('keeps a reopened %s tree gate ahead of recheck on a done tree', (status) => {
    const data = project('armed');
    data.reviews = [{
      nodeId: 'tree', kind: 'tree-verify', status, approvedBy: 'pending',
      treeEvidenceMode: 'fidelity', openIssues: [], adjudications: [],
    }];
    // Only a passed record carrying the seal evidence is on the server's seal list.
    data.derived.pendingApprovals = status === 'passed' ? [{ nodeId: 'tree', kind: 'tree-verify' }] : [];
    // RU-04.2.1 v2 #16: sealed passed + pending is the person's move — no verify session is offered.
    expect(computeGrovespecNextSteps(data)).toMatchObject(
      status === 'passed'
        ? { phase: 'tree-gate', recommendations: [], treeAwaitingHuman: true }
        : { phase: 'tree-gate', recommendations: [{ kind: 'tree-gate', gateKind: 'fidelity' }], treeAwaitingHuman: false },
    );
    expect(computeGrovespecLoopState(data).branch).toBe(status === 'passed' ? 'human-wait' : 'loop');
    data.reviews[0].status = 'passed';
    data.reviews[0].approvedBy = 'human';
    data.derived.pendingApprovals = [];
    expect(computeGrovespecNextSteps(data).phase).toBe('recheck');
  });

  it('returns to clean completion after the obligation closes', () => {
    const data = project('armed');
    expect(computeGrovespecNextSteps(data).phase).toBe('recheck');
    data.recheck = project('empty').recheck;
    expect(computeGrovespecNextSteps(data).phase).toBe('completed');
    expect(computeGrovespecLoopState(data).branch).toBe('none');
  });

  it('holds automatic node approvals until the tree receives human approval', () => {
    const data = project('armed');
    // A sibling spec sealed clean — the gate an approve step would take.
    data.tree[0].children.push({ id: 'TASK-3', name: 'Sibling', status: 'draft', blockedBy: [], children: [] });
    data.derived.actionableIds = ['TASK-3'];
    data.derived.pendingApprovals = [{ nodeId: 'tree', kind: 'tree-verify' }, { nodeId: 'TASK-3', kind: 'verify' }];
    data.reviews = [
      { nodeId: 'tree', kind: 'tree-verify', status: 'passed', approvedBy: 'pending', treeEvidenceMode: 'fidelity', openIssues: [], adjudications: [] },
      { nodeId: 'TASK-3', kind: 'verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] },
    ];
    expect(computeGrovespecLoopState(data)).toMatchObject({
      branch: 'human-wait', machineTakeable: [],
    });
    data.reviews[0].approvedBy = 'human';
    data.derived.pendingApprovals = [{ nodeId: 'TASK-3', kind: 'verify' }];
    expect(computeGrovespecLoopState(data)).toMatchObject({
      branch: 'loop', machineTakeable: ['TASK-3'],
    });
  });
});
