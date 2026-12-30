/**
 * GroveSpec 1.0 (format 2): the next step, the loop state and the action list
 * are read from the runtime's `next` answer — the prompt each answer becomes,
 * the offers when it cannot decide or nothing is routed, and the loop branches.
 */

import { describe, expect, it } from 'vitest';
import type { MethodologyStatusEnvelope } from '../../types/methodologyStatus.js';
import { computeGrovespecLoopState } from '../grovespecLoop.js';
import {
  GROVESPEC_V2_DIAGNOSE_PROMPT,
  computeGrovespecNextStepsV2,
  grovespecActionIdV2,
  grovespecPromptV2,
} from '../grovespecV2.js';
import { methodologyActionTarget, methodologyDashboardActions } from '../methodologyDashboardActions.js';
import { grovespecNext, grovespecStatusV2 } from './methodologyFixtures.js';

const noHotfix = { hotfixes: { owed: [], broken: null } };

describe('grovespecPromptV2 — the phrase a runtime answer runs', () => {
  it('names the skill and the package for a package step', () => {
    expect(grovespecPromptV2(grovespecNext({ step: 'start' }), noHotfix)).toBe('grovespec package WP-1');
    expect(grovespecPromptV2(grovespecNext({ step: 'build' }), noHotfix)).toBe('grovespec package WP-1');
    expect(grovespecPromptV2(grovespecNext({ step: 'review', skill: 'grovespec-review' }), noHotfix)).toBe('grovespec review WP-1');
    expect(grovespecPromptV2(grovespecNext({ step: 'fix', skill: 'grovespec-fix' }), noHotfix)).toBe('grovespec fix WP-1');
  });

  it('hands the machine\'s approve step to grovespec next', () => {
    expect(grovespecPromptV2(grovespecNext({ step: 'approve', skill: null }), noHotfix)).toBe('grovespec next');
  });

  it('runs a tree gate through grovespec next, another tree-wide step by its skill, an alignment by the commits it aligns', () => {
    // A bare `grovespec init` on a mapped tree is init's reconfigure, not the survey fidelity
    // gate; next routes each gate to its own section.
    expect(grovespecPromptV2(grovespecNext({ kind: 'tree', target: 'tree', step: null, skill: 'grovespec-plan' }), noHotfix)).toBe('grovespec next');
    expect(grovespecPromptV2(grovespecNext({ kind: 'tree', target: 'tree', step: null, skill: 'grovespec-init' }), noHotfix)).toBe('grovespec next');
    expect(grovespecPromptV2(grovespecNext({ kind: 'retro', target: null, step: null, skill: 'grovespec-retro' }), noHotfix)).toBe('grovespec retro');
    const align = grovespecNext({ kind: 'align', target: 'tree', step: null, skill: 'grovespec-revise' });
    const hotfixes = { owed: [{ commit: 'a'.repeat(40), subject: 'hotfix: x' }, { commit: 'b'.repeat(40), subject: 'hotfix: y' }], broken: null };
    expect(grovespecPromptV2(align, { hotfixes })).toBe('grovespec revise align aaaaaaa bbbbbbb');
  });

  it('runs nothing for an answer that is not runnable', () => {
    expect(grovespecPromptV2(grovespecNext({ runnable: false, kind: 'waiting', target: 'tree', step: null, skill: null }), noHotfix)).toBeNull();
  });

  it('gives a package step an id naming its package, so its target survives the step moving on', () => {
    expect(grovespecActionIdV2(grovespecNext({ step: 'review' }))).toBe('grovespec:review:WP-1');
    expect(methodologyActionTarget(grovespecActionIdV2(grovespecNext({ step: 'review' })))).toBe('grovespec:WP-1');
    expect(grovespecActionIdV2(grovespecNext({ kind: 'retro', target: null, step: null }))).toBe('grovespec:retro');
  });
});

describe('computeGrovespecNextStepsV2', () => {
  it('offers the runtime\'s pick', () => {
    const steps = computeGrovespecNextStepsV2(grovespecStatusV2());
    expect(steps.offers).toEqual([{ actionId: 'grovespec:build:WP-1', prompt: 'grovespec package WP-1', role: 'next' }]);
  });

  it('offers a diagnosis when the runtime cannot decide or does not answer', () => {
    const diagnose = [{ actionId: 'grovespec:diagnose', prompt: GROVESPEC_V2_DIAGNOSE_PROMPT, role: 'diagnose' }];
    expect(computeGrovespecNextStepsV2(grovespecStatusV2({ next: null })).offers).toEqual(diagnose);
    const unreadable = grovespecNext({ runnable: false, kind: 'unreadable', target: null, step: null, skill: null });
    expect(computeGrovespecNextStepsV2(grovespecStatusV2({ next: unreadable })).offers).toEqual(diagnose);
  });

  it('offers a plan over parked issues only when nothing is routed', () => {
    const nothing = grovespecNext({ runnable: false, kind: 'nothing', target: null, step: null, skill: null });
    const backlog = { issues: 2, urgent: 0, total: 2, followups: 0, findings: 0, restructuring: 0, requests: 0 };
    expect(computeGrovespecNextStepsV2(grovespecStatusV2({ next: nothing, backlog })).offers).toEqual([
      { actionId: 'grovespec:plan', prompt: 'grovespec plan', role: 'plan' },
    ]);
    expect(computeGrovespecNextStepsV2(grovespecStatusV2({ next: nothing })).offers).toEqual([]);
  });

  it('lists what only the person can move, and the machine approvals to ratify', () => {
    const steps = computeGrovespecNextStepsV2(grovespecStatusV2({
      treeGate: { kind: 'decomposition', awaitingHuman: false, escalated: false },
      decisions: [
        { kind: 'tree', id: 'tree', text: 'tree gate pending' },
        { kind: 'start', id: 'WP-2', text: 'start WP-2' },
        { kind: 'escalation', id: 'WP-1', text: 'review escalated' },
        { kind: 'ratify', id: 'WP-0', text: 'ratify' },
      ],
    }));
    // A tree gate the machine can still verify is not a wait; a start gate is a step.
    expect(steps.waiting.map((d) => d.id)).toEqual(['WP-1']);
    expect(steps.ratify).toEqual(['WP-0']);
  });
});

describe('computeGrovespecLoopState — format 2', () => {
  const decided = (over: Parameters<typeof grovespecNext>[0]) => computeGrovespecLoopState(grovespecStatusV2({ next: grovespecNext(over) }));

  it('runs the loop on a runnable answer, and stops it at a plan', () => {
    expect(decided({}).branch).toBe('loop');
    expect(decided({ kind: 'retro', target: null, step: null, skill: 'grovespec-retro' }).branch).toBe('loop');
    expect(decided({ kind: 'plan', target: 'tree', step: null, skill: 'grovespec-plan' })).toMatchObject({ branch: 'plan', planKind: 'followup' });
    const empty = computeGrovespecLoopState(grovespecStatusV2({ tree: [], next: grovespecNext({ kind: 'plan', target: 'tree', step: null, skill: 'grovespec-plan' }) }));
    expect(empty).toMatchObject({ branch: 'plan', planKind: 'initial' });
  });

  it('waits on the person, stops when blocked, and says an unreadable answer', () => {
    const notRunnable = { runnable: false, target: null, step: null, skill: null };
    expect(decided({ ...notRunnable, kind: 'waiting' }).branch).toBe('human-wait');
    expect(decided({ ...notRunnable, kind: 'blocked' }).branch).toBe('blocked');
    expect(decided({ ...notRunnable, kind: 'nothing' }).branch).toBe('none');
    expect(decided({ ...notRunnable, kind: 'unreadable' }).branch).toBe('recheck-error');
    expect(computeGrovespecLoopState(grovespecStatusV2({ next: null })).branch).toBe('recheck-error');
  });

  it('names the waits, the clean seals a loop takes first, and the approvals to ratify', () => {
    const state = computeGrovespecLoopState(grovespecStatusV2({
      treeGate: { kind: 'decomposition', awaitingHuman: true, escalated: false },
      decisions: [
        { kind: 'escalation', id: 'WP-2', text: 'review escalated — a ruling' },
        { kind: 'ratify', id: 'WP-0', text: 'ratify' },
      ],
      packages: [
        { id: 'WP-1', title: 'the totals row', stage: 'main', status: 'review', model: 'opus', nodes: ['SPEC-2'], after: [], works: [], filePath: 'docs/packages/WP-1.md' },
        { id: 'WP-2', title: 'the export button', stage: 'main', status: 'review', model: 'opus', nodes: ['SPEC-3'], after: [], works: [], filePath: 'docs/packages/WP-2.md' },
      ],
      reviews: [
        { nodeId: 'WP-1', kind: 'review', status: 'passed', approvedBy: 'pending', reviewedCommit: 'c'.repeat(40), openIssues: [], adjudications: [] },
        { nodeId: 'WP-2', kind: 'review', status: 'passed', approvedBy: 'pending', reviewedCommit: 'd'.repeat(40), openIssues: [{ what: 'x' }], adjudications: [] },
      ],
    }));
    expect(state.waiting).toEqual([
      { kind: 'tree-approval', nodeId: 'tree' },
      { kind: 'ruling', nodeId: 'WP-2', name: 'the export button', text: 'review escalated — a ruling' },
    ]);
    expect(state.machineTakeable).toEqual(['WP-1']);
    expect(state.machineApprovedCount).toBe(1);
  });
});

describe('methodologyDashboardActions — format 2', () => {
  const env = (status: unknown): MethodologyStatusEnvelope => ({ methodology: 'grovespec', status } as MethodologyStatusEnvelope);

  it('lists the runtime\'s pick as the one action, with the package it works on', () => {
    expect(methodologyDashboardActions(env(grovespecStatusV2()))).toMatchObject({
      phase: 'package',
      actions: [{
        id: 'grovespec:build:WP-1', kind: 'grovespec-step', primary: true, messages: ['grovespec package WP-1'],
        target: 'WP-1 the totals row — SPEC-2 (model: opus)',
      }],
    });
  });

  it('says the runtime did not answer, and keeps a closed format gate closed', () => {
    expect(methodologyDashboardActions(env(grovespecStatusV2({ next: null })))).toMatchObject({
      phase: 'runtime-error', actions: [{ id: 'grovespec:diagnose' }],
    });
    const closed = grovespecStatusV2({ formatVersion: { state: 'mismatch', declared: '3' } as never });
    expect(methodologyDashboardActions(env(closed))).toMatchObject({ actions: [], unavailable: 'format-gate-closed' });
  });
});
