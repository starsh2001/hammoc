/**
 * Story 61.13: the methodology dashboards' launch buttons as one action list — ids, order,
 * messages, the start-dev status change and argument rules for the three methodologies, id
 * stability across re-reads, and the plan's refusals. Messages are compared against the very
 * functions the dashboard cards call, character for character.
 */

import { describe, expect, it } from 'vitest';
import type { MethodologyStatusEnvelope } from '../../types/methodologyStatus.js';
import { computeBmadNextSteps } from '../bmadNextSteps.js';
import {
  bmadRecommendationActionId,
  methodologyActionSettledId,
  methodologyActionTarget,
  methodologyDashboardActionPlan,
  methodologyDashboardActions,
  methodologyItemHash,
  weavedocOfferActionId,
} from '../methodologyDashboardActions.js';
import {
  conflictRulingPrompt,
  deltaConfirmPrompt,
  gapDispositionPrompt,
  humanQueueRulingPrompt,
  legacyReattestPrompt,
  questionAnswerPrompt,
} from '../weavedocActions.js';
import { bmadStatus, grovespecNode, grovespecStatus, story, weavedocStatus } from './methodologyFixtures.js';

const env = <T>(methodology: MethodologyStatusEnvelope['methodology'], status: T): MethodologyStatusEnvelope => ({ methodology, status });

describe('BMad', () => {
  const data = bmadStatus({
    supplementary: [{ key: 'brief', exists: false }],
    epics: [{ number: 5, stories: [story('5.1.story.md', 'Done'), story('5.2.story.md', 'Approved', { title: 'Search' })] }],
  });

  it('lists the recommender buttons, then the missing documents, in screen order', () => {
    const list = methodologyDashboardActions(env('bmad', data));
    expect(list.phase).toBe('implementation');
    expect(list.actions.map((a) => a.id)).toEqual([
      'bmad:start-dev:5.2',
      'bmad:validate-fix-approved-story:5.2',
      'bmad:validate-approved-story:5.2',
      'bmad-doc:brief',
    ]);
    // Same messages as the recommender's taskCommand (and the document card's agent).
    const recs = computeBmadNextSteps(data).recommendations;
    expect(list.actions.slice(0, 3).map((a) => a.messages)).toEqual(recs.map((r) => [r.taskCommand]));
    expect(list.actions[0]).toMatchObject({
      kind: 'bmad-step',
      primary: true,
      target: '5.2. Search',
      statusChange: { storyId: 'story-5.2', from: 'Approved', to: 'In Progress' },
    });
    expect(list.actions[1].statusChange).toBeUndefined();
    expect(list.actions[3]).toEqual({ id: 'bmad-doc:brief', kind: 'bmad-create-doc', primary: false, messages: ['/BMad:agents:analyst'], target: 'BRIEF' });
    expect(list.blockedStories).toEqual([]);
  });

  it('keeps the draft-story argument the dashboard sends (the next story number)', () => {
    const list = methodologyDashboardActions(env('bmad', bmadStatus({ epics: [{ number: 5, plannedStories: 9, stories: [story('5.8.story.md', 'Done')] }] })));
    expect(list.actions[0]).toMatchObject({ id: 'bmad:create-story:5.9', messages: ['%draft-story 5.9'] });
  });

  it('plans start-dev with its status change; an id whose story moved on is refused', () => {
    const plan = methodologyDashboardActionPlan(env('bmad', data), 'bmad:start-dev:5.2');
    expect(plan).toMatchObject({ ok: true, messages: ['%develop-story 5.2'], statusChange: { storyId: 'story-5.2', to: 'In Progress' } });
    const moved = bmadStatus({ epics: [{ number: 5, stories: [story('5.1.story.md', 'Done'), story('5.2.story.md', 'In Progress')] }] });
    expect(methodologyDashboardActionPlan(env('bmad', moved), 'bmad:start-dev:5.2')).toMatchObject({ ok: false, reason: 'unknown-action' });
    expect(methodologyDashboardActionPlan(env('bmad', data), 'bmad:start-dev:5.2', { mode: 'blanket' })).toMatchObject({ ok: false, reason: 'invalid-args' });
  });
});

describe('GroveSpec', () => {
  it('lists the next-step card recommendations with the first as primary', () => {
    const data = grovespecStatus({
      tree: [grovespecNode('TASK-1', 'approved', { children: [grovespecNode('TASK-2', 'draft')] })],
      actionableIds: ['TASK-1'],
    });
    const list = methodologyDashboardActions(env('grovespec', data));
    expect(list.phase).toBe('build');
    expect(list.actions).toEqual([
      { id: 'grovespec:implement:TASK-1', kind: 'grovespec-step', primary: true, messages: ['grovespec implement TASK-1'], target: 'TASK-1 Node TASK-1' },
    ]);
  });

  it('a project-level step has a kind id; a closed format gate shows nothing', () => {
    const init = grovespecStatus({ specDocs: { tree: { exists: false, path: 'tree.md' } } as never });
    expect(methodologyDashboardActions(env('grovespec', init)).actions.map((a) => [a.id, a.messages])).toEqual([['grovespec:init', ['grovespec init']]]);
    const closed = grovespecStatus({ formatVersion: { state: 'mismatch', declared: '2' } as never });
    expect(methodologyDashboardActions(env('grovespec', closed))).toMatchObject({ phase: null, actions: [], unavailable: 'format-gate-closed' });
  });
});

describe('WeaveDoc', () => {
  const data = weavedocStatus();

  it('lists the re-attest notice, the offers, then the open items in card order', () => {
    const list = methodologyDashboardActions(env('weavedoc', data));
    expect(list.phase).toBe('mine-ready');
    const hq = methodologyItemHash('documents/d001/review.md\nPick the launch market');
    const q = methodologyItemHash('Who owns billing?');
    expect(list.actions.map((a) => a.id)).toEqual([
      'weavedoc-reattest',
      'weavedoc-offer:conflicts',
      'weavedoc-offer:plan',
      'weavedoc-offer:gaps',
      'weavedoc-conflict:c-001',
      `weavedoc-human-queue:${hq}`,
      'weavedoc-delta',
      `weavedoc-question:${q}`,
      `weavedoc-gap:${methodologyItemHash('Pricing tiers are undefined')}`,
      `weavedoc-gap:${methodologyItemHash('Maybe a glossary')}`,
    ]);
    expect(list.actions[0].messages).toEqual([legacyReattestPrompt()]);
    expect(list.actions[1]).toMatchObject({ primary: true, messages: ['weavedoc map'] });
    expect(list.actions[5]).toMatchObject({ messages: [humanQueueRulingPrompt('Pick the launch market', 'documents/d001/review.md')], file: 'documents/d001/review.md' });
    expect(list.actions[4].args).toEqual([
      { name: 'ruling', required: true, values: ['keep', 'adopt', 'sameFact', 'split', 'rejectAll'] },
      expect.objectContaining({ name: 'candidateSource', required: false, values: ['m001', 'm002'] }),
    ]);
    expect(list.actions[6].args).toEqual([{ name: 'mode', required: true, values: ['itemized', 'blanket'] }]);
  });

  // Schema 4 (handoff §3): verify owns the runtime's re-judgment queue even with no
  // verification debt, and an unreadable judgment is not "nothing to verify".
  it('offers verify for review work and when the runtime judgment is unknown', () => {
    const ids = (status: ReturnType<typeof weavedocStatus>) =>
      methodologyDashboardActions(env('weavedoc', status)).actions.map((a) => a.id);
    expect(ids(data)).not.toContain('weavedoc-offer:verify');
    const summary = data.currentTruths!.summary!;
    const review = weavedocStatus({
      currentTruths: { state: 'ok', warnings: [], summary: { ...summary, counts: { ...summary.counts, review: 2 } } },
    } as never);
    expect(ids(review)).toContain('weavedoc-offer:verify');
    const unknown = weavedocStatus({ currentTruths: { state: 'unknown', reason: 'currency-unreadable', warnings: [] } } as never);
    expect(ids(unknown)).toContain('weavedoc-offer:verify');
  });

  it('plans each open item with the card prompt, character for character', () => {
    const plan = (id: string, args = {}) => methodologyDashboardActionPlan(env('weavedoc', data), id, args);
    expect(plan('weavedoc-conflict:c-001', { ruling: 'keep' })).toMatchObject({ ok: true, messages: [conflictRulingPrompt({ conflictId: 'c-001', ruling: 'keep' })] });
    expect(plan('weavedoc-conflict:c-001', { ruling: 'adopt', candidateSource: 'm002' })).toMatchObject({
      ok: true,
      messages: [conflictRulingPrompt({ conflictId: 'c-001', ruling: 'adopt', candidate: { claim: 'Ships in June', source: 'm002' } })],
    });
    expect(plan('weavedoc-delta', { mode: 'blanket' })).toMatchObject({ ok: true, messages: [deltaConfirmPrompt('blanket')] });
    const q = `weavedoc-question:${methodologyItemHash('Who owns billing?')}`;
    expect(plan(q, { text: 'The finance team' })).toMatchObject({ ok: true, messages: [questionAnswerPrompt('Who owns billing?', 'The finance team')] });
    const gap = `weavedoc-gap:${methodologyItemHash('Maybe a glossary')}`;
    expect(plan(gap, { disposition: 'accept' })).toMatchObject({ ok: true, messages: [gapDispositionPrompt('Maybe a glossary', 'accept')] });
  });

  it('refuses arguments the person did not give or the card does not allow', () => {
    const plan = (id: string, args = {}) => methodologyDashboardActionPlan(env('weavedoc', data), id, args);
    expect(plan('weavedoc-conflict:c-001')).toMatchObject({ ok: false, reason: 'invalid-args', error: expect.stringMatching(/needs `ruling`/) });
    expect(plan('weavedoc-conflict:c-001', { ruling: 'merge' })).toMatchObject({ ok: false, error: expect.stringMatching(/one of: keep, adopt/) });
    expect(plan('weavedoc-conflict:c-001', { ruling: 'adopt' })).toMatchObject({ ok: false, error: expect.stringMatching(/candidateSource/) });
    expect(plan('weavedoc-conflict:c-001', { ruling: 'keep', candidateSource: 'm001' })).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed/) });
    expect(plan('weavedoc-conflict:c-001', { ruling: 'adopt', candidateSource: 'm999' })).toMatchObject({ ok: false });
    expect(plan('weavedoc-delta', { mode: 'all' })).toMatchObject({ ok: false });
    expect(plan(`weavedoc-question:${methodologyItemHash('Who owns billing?')}`, { text: '   ' })).toMatchObject({ ok: false, error: expect.stringMatching(/empty/) });
    expect(plan('weavedoc-offer:plan', { ruling: 'keep' })).toMatchObject({ ok: false, error: expect.stringMatching(/takes no `ruling`/) });
    expect(plan('weavedoc-offer:write')).toMatchObject({ ok: false, reason: 'unknown-action' });
  });

  it('labels two candidates from one material apart and plans the one picked (RU-04.2.2 v2 #6)', () => {
    const twin = weavedocStatus({
      machineState: {
        conflictsState: 'ok',
        idSequencesPresent: true,
        conflicts: [{ id: 'c-002', targets: [], candidates: [
          { claim: 'Ships in May', source: 'm001', location: 'p1' },
          { claim: 'Ships in July', source: 'm001', location: 'p4' },
          { claim: 'Ships in June', source: 'm002' },
        ] }],
      },
    } as never);
    const action = methodologyDashboardActions(env('weavedoc', twin)).actions.find((a) => a.id === 'weavedoc-conflict:c-002')!;
    expect(action.args).toContainEqual(expect.objectContaining({ name: 'candidateSource', values: ['m001#1', 'm001#2', 'm002'] }));

    const plan = (candidateSource: string) =>
      methodologyDashboardActionPlan(env('weavedoc', twin), 'weavedoc-conflict:c-002', { ruling: 'adopt', candidateSource });
    expect(plan('m001#2')).toMatchObject({
      ok: true,
      messages: [conflictRulingPrompt({ conflictId: 'c-002', ruling: 'adopt', candidate: { claim: 'Ships in July', source: 'm001', location: 'p4' } })],
    });
    expect((plan('m001#2') as { messages: string[] }).messages[0]).toContain('Ships in July');
    // The bare id is ambiguous here, so it is not an allowed value.
    expect(plan('m001')).toMatchObject({ ok: false, reason: 'invalid-args' });
  });

  it("rules a verify.md entry against the mine's configured truths directory (RU-04.2.2 v2 #9)", () => {
    const moved = weavedocStatus({
      config: { paths: { inbox: 'inbox', materials: 'materials', truths: 'facts', documents: 'documents' } },
      verify: {
        exists: true,
        humanQueue: [{ state: 'open', ownership: 'user-only', text: 'Confirm the founder', untagged: false }],
      },
    } as never);
    const hq = methodologyDashboardActions(env('weavedoc', moved)).actions.find((a) => a.kind === 'weavedoc-human-queue')!;
    expect(hq.messages![0]).toContain('from facts/verify.md');
    expect(hq.messages![0]).not.toContain('truths/verify.md');
  });

  it('ids name the item, not its position — dropping an earlier item leaves the rest as they were', () => {
    const before = methodologyDashboardActions(env('weavedoc', data)).actions.map((a) => a.id);
    const fewer = weavedocStatus({
      questions: [],
      gaps: [{ section: 'open', kind: 'reference', conf: 'low', text: 'Maybe a glossary', malformed: false }],
    } as never);
    const after = methodologyDashboardActions(env('weavedoc', fewer)).actions.map((a) => a.id);
    expect(after).toEqual(before.filter((id) => !id.startsWith('weavedoc-question:') && id !== `weavedoc-gap:${methodologyItemHash('Pricing tiers are undefined')}`));
    expect(methodologyDashboardActions(env('weavedoc', data)).actions.map((a) => a.id)).toEqual(before);
  });

  it('an unsupported mine keeps only the re-attest notice; unknown conflicts offer no ruling', () => {
    const gated = methodologyDashboardActions(env('weavedoc', weavedocStatus({ mineVersion: { state: 'migration-required', projectVersion: 2, configVersion: 2 } } as never)));
    expect(gated).toMatchObject({ phase: null, unavailable: 'mine-version-unsupported' });
    expect(gated.actions.map((a) => a.id)).toEqual(['weavedoc-reattest']);
    const unknown = weavedocStatus({ machineState: { conflictsState: 'unknown', conflicts: [], idSequencesPresent: true } } as never);
    expect(methodologyDashboardActions(env('weavedoc', unknown)).actions.some((a) => a.kind === 'weavedoc-conflict')).toBe(false);
  });

  it('an uninitialized project offers init and nothing else', () => {
    const fresh = env('weavedoc', weavedocStatus({ mineVersion: { state: 'uninitialized', projectVersion: null, configVersion: null }, parseErrors: [] } as never));
    const list = methodologyDashboardActions(fresh);
    expect(list).toMatchObject({ phase: 'uninitialized' });
    expect(list.unavailable).toBeUndefined();
    expect(list.actions).toEqual([{ id: 'weavedoc-offer:init', kind: 'weavedoc-offer', primary: true, messages: ['weavedoc init'] }]);
    expect(methodologyDashboardActionPlan(fresh, 'weavedoc-offer:init')).toMatchObject({ ok: true, messages: ['weavedoc init'] });
  });
});

describe('no methodology', () => {
  it('none lists nothing; a registered methodology without a status says so', () => {
    expect(methodologyDashboardActions({ methodology: 'none', status: null })).toEqual({ methodology: 'none', phase: null, actions: [] });
    expect(methodologyDashboardActions({ methodology: 'bmad', status: null })).toMatchObject({ actions: [], unavailable: 'no-status' });
  });

  it('the item hash is stable and 8 hex digits', () => {
    expect(methodologyItemHash('abc')).toBe(methodologyItemHash('abc'));
    expect(methodologyItemHash('abc')).toMatch(/^[0-9a-f]{8}$/);
    expect(methodologyItemHash('abc')).not.toBe(methodologyItemHash('abd'));
  });
});

describe('action ids for the screen buttons', () => {
  it('build the same ids the action list carries', () => {
    expect(bmadRecommendationActionId({ id: 'start-dev', taskCommand: '%develop-story 5.8' })).toBe('bmad:start-dev:5.8');
    expect(bmadRecommendationActionId({ id: 'create-prd', taskCommand: '%create-prd' })).toBe('bmad:create-prd');
    expect(weavedocOfferActionId({ key: 'write' })).toBe('weavedoc-offer:write');
  });

  it('name the story or node a step works on, and nothing for the other actions', () => {
    expect(methodologyActionTarget('bmad:start-dev:5.8')).toBe('bmad:5.8');
    expect(methodologyActionTarget('bmad:review-story:5.8')).toBe('bmad:5.8');
    expect(methodologyActionTarget('grovespec:implement:T1.2')).toBe('grovespec:T1.2');
    expect(methodologyActionTarget('bmad:create-prd')).toBeNull();
    expect(methodologyActionTarget('grovespec:plan')).toBeNull();
    expect(methodologyActionTarget('weavedoc-offer:write')).toBeNull();
  });

  it('settle start-dev as the continue-dev it leaves its story at', () => {
    expect(methodologyActionSettledId('bmad:start-dev:5.8')).toBe('bmad:continue-dev:5.8');
    expect(methodologyActionSettledId('bmad:review-story:5.8')).toBe('bmad:review-story:5.8');
  });
});
