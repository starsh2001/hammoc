/**
 * RU-04.2.1 v2 verdict regressions (Story 65.4) — the dashboard's next-step
 * judgments (BMad and GroveSpec) and the action list built on them.
 */

import { describe, it, expect } from 'vitest';
import { bmadNextStoryNum, bmadStoryNum, computeBmadNextSteps } from '../bmadNextSteps.js';
import { computeGrovespecNextSteps } from '../grovespecNextSteps.js';
import { methodologyDashboardActions } from '../methodologyDashboardActions.js';
import type { MethodologyStatusEnvelope } from '../../types/methodologyStatus.js';
import { bmadStatus, grovespecNode, grovespecStatus, story } from './methodologyFixtures.js';

const bmadEnvelope = (status: ReturnType<typeof bmadStatus>) =>
  ({ methodology: 'bmad', status }) as unknown as MethodologyStatusEnvelope;

describe('RU-04.2.1 v2 — BMad next steps', () => {
  it('#2 a standalone backlog story is named by its BS id in the step, the label and the status change', () => {
    expect(bmadStoryNum('BS-42.example.md')).toBe('BS-42');
    expect(bmadStoryNum('28.0.5.story.md')).toBe('28.0.5');

    const status = bmadStatus({
      epics: [{ number: 'BS', stories: [story('BS-42.example.md', 'Approved', { title: 'Example' })] }],
    });
    const startDev = computeBmadNextSteps(status).recommendations.find((r) => r.id === 'start-dev');
    expect(startDev?.taskCommand).toBe('%develop-story BS-42');
    expect(startDev?.descriptionText).toBe('BS-42. Example');

    const action = methodologyDashboardActions(bmadEnvelope(status)).actions.find((a) => a.id.startsWith('bmad:start-dev'));
    expect(action?.id).toBe('bmad:start-dev:BS-42');
    expect(action?.statusChange).toEqual({ storyId: 'story-BS-42', from: 'Approved', to: 'In Progress' });
  });

  it('#17 a review story whose gate is outside the vocabulary is shown as waiting, not dropped', () => {
    const status = bmadStatus({
      epics: [{ number: 5, stories: [story('5.1.a.md', 'Ready for Review', { gateResult: 'PENDING' })], plannedStories: 1 }],
    });

    const { recommendations, blockedStories } = computeBmadNextSteps(status);

    expect(blockedStories).toEqual([
      { storyNum: '5.1', file: '5.1.a.md', status: 'Ready for Review (gate: PENDING)' },
    ]);
    expect(recommendations.some((r) => r.storyFile === '5.1.a.md')).toBe(false);
  });

  it('#18 the next story to draft is the first planned id with no file, not the highest + 1', () => {
    const status = bmadStatus({
      epics: [
        {
          number: 1,
          stories: [story('1.1.a.md', 'Done'), story('1.3.c.md', 'Done')],
          plannedStories: 3,
          plannedStoryIds: ['1.1', '1.2', '1.3'],
        },
      ],
    });

    expect(bmadNextStoryNum(status)).toBe('1.2');
    expect(computeBmadNextSteps(status).recommendations.find((r) => r.id === 'create-story')?.taskCommand).toBe(
      '%draft-story 1.2',
    );
  });

  it('#18 an inserted story does not fill a planned slot', () => {
    const status = bmadStatus({
      epics: [
        {
          number: 1,
          stories: [story('1.1.a.md', 'Done'), story('1.1.1.x.md', 'Done')],
          plannedStories: 2,
          plannedStoryIds: ['1.1', '1.2'],
        },
      ],
    });

    const { phase, recommendations } = computeBmadNextSteps(status);
    expect(phase).toBe('implementation');
    expect(recommendations.find((r) => r.id === 'create-story')?.taskCommand).toBe('%draft-story 1.2');
  });
});

describe('RU-04.2.1 v2 — GroveSpec next steps', () => {
  it('#14 an unreadable tree is not a new project — diagnosis, never init', () => {
    const status = grovespecStatus({
      specDocs: { tree: { exists: false, path: 'docs/tree.md', unreadable: true } } as never,
    });

    const { phase, recommendations } = computeGrovespecNextSteps(status);

    expect(phase).toBe('tree-error');
    expect(recommendations.map((r) => r.kind)).toEqual(['tree-error']);
    expect(recommendations[0].skillCommand).not.toMatch(/grovespec init/);
  });

  it('#15 a reopened draft the runtime routes to grow is recommended grow, not verify', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'draft'), grovespecNode('TASK-2', 'draft')],
      actionableIds: ['TASK-1', 'TASK-2'],
      derived: { growNeededIds: ['TASK-1'] } as never,
    });

    const steps = computeGrovespecNextSteps(status).recommendations.map((r) => (r.kind === 'node' ? `${r.step} ${r.nodeId}` : r.kind));

    expect(steps).toEqual(['grow TASK-1', 'verify TASK-2']);
  });

  it('#15 a reopened draft whose next step is unknown is offered neither', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'draft')],
      actionableIds: ['TASK-1'],
      derived: { stepUnknownIds: ['TASK-1'] } as never,
    });

    expect(computeGrovespecNextSteps(status).recommendations).toEqual([]);
  });

  it('#16 a tree gate sealed and awaiting the person offers no verify session', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'sketch')],
      reviews: [
        { nodeId: 'tree', kind: 'tree-verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] },
      ],
      derived: { pendingApprovals: [{ nodeId: 'tree', kind: 'tree-verify' }] } as never,
    });

    const result = computeGrovespecNextSteps(status);

    expect(result.phase).toBe('tree-gate');
    expect(result.recommendations).toEqual([]);
    expect(result.treeAwaitingHuman).toBe(true);
  });

  it('#16 a tree gate still under review keeps offering verify', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'sketch')],
      reviews: [{ nodeId: 'tree', kind: 'tree-verify', status: 'in-progress', openIssues: [], adjudications: [] }],
    });

    const result = computeGrovespecNextSteps(status);

    expect(result.recommendations.map((r) => r.skillCommand)).toEqual(['grovespec verify']);
    expect(result.treeAwaitingHuman).toBe(false);
  });
});

// verify15 신규-A (verdict #30): the seal is the SERVER's judgment — a record
// sealed passed + pending only counts when `derived.pendingApprovals` lists it
// (the server checked the seal evidence). Without it the record is pre-seal and
// the runtime drives it itself (stepFor: fix / review / verify; tree → verify).
describe('RU-04.2.1 v2 verify15 — the seal comes from the server list, not the record', () => {
  const pendingRecord = (nodeId: string, kind: 'verify' | 'review' | 'tree-verify', issues: number) => ({
    nodeId, kind, status: 'passed' as const, approvedBy: 'pending' as const,
    openIssues: Array.from({ length: issues }, (_, i) => ({ what: `issue ${i + 1}` })),
    adjudications: [],
  });
  const steps = (status: ReturnType<typeof grovespecStatus>) =>
    computeGrovespecNextSteps(status).recommendations.map((r) => r.skillCommand);

  it('a reviewed node with issues and no server seal is a fix job, not a human wait', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-2', 'reviewed')],
      actionableIds: ['TASK-2'],
      reviews: [pendingRecord('TASK-2', 'review', 1)],
      derived: { fixNeededIds: ['TASK-2'], pendingApprovals: [] } as never,
    });

    const result = computeGrovespecNextSteps(status);

    expect(result.stuckGates).toEqual([]);
    expect(steps(status)).toEqual(['grovespec fix TASK-2']);
  });

  it('a clean reviewed node with no server seal gets another review, not approve', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-2', 'reviewed')],
      actionableIds: ['TASK-2'],
      reviews: [pendingRecord('TASK-2', 'review', 0)],
      derived: { pendingApprovals: [] } as never,
    });

    expect(steps(status)).toEqual(['grovespec review TASK-2']);
  });

  it('a clean draft with no server seal is verified again, not approved', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'draft')],
      actionableIds: ['TASK-1'],
      reviews: [pendingRecord('TASK-1', 'verify', 0)],
      derived: { pendingApprovals: [] } as never,
    });

    expect(steps(status)).toEqual(['grovespec verify TASK-1']);
  });

  it('control: a server-sealed node keeps the 0.18 split (issues wait, clean approves)', () => {
    const stuck = grovespecStatus({
      tree: [grovespecNode('TASK-2', 'reviewed')],
      actionableIds: ['TASK-2'],
      reviews: [pendingRecord('TASK-2', 'review', 1)],
      derived: { pendingApprovals: [{ nodeId: 'TASK-2', kind: 'review' }] } as never,
    });
    const clean = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'draft')],
      actionableIds: ['TASK-1'],
      reviews: [pendingRecord('TASK-1', 'verify', 0)],
      derived: { pendingApprovals: [{ nodeId: 'TASK-1', kind: 'verify' }] } as never,
    });

    expect(computeGrovespecNextSteps(stuck).stuckGates.map((g) => g.nodeId)).toEqual(['TASK-2']);
    expect(steps(stuck)).toEqual([]);
    expect(steps(clean)).toEqual(['grovespec approve TASK-1']);
  });

  it('a pending tree record with no server seal is verified again, not waited on', () => {
    const status = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'sketch')],
      reviews: [pendingRecord('tree', 'tree-verify', 0)],
      derived: { pendingApprovals: [] } as never,
    });

    const result = computeGrovespecNextSteps(status);

    expect(result.phase).toBe('tree-gate');
    expect(result.treeAwaitingHuman).toBe(false);
    expect(steps(status)).toEqual(['grovespec verify']);
  });
});
