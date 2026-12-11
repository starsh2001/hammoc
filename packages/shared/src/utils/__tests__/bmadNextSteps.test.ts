/**
 * Story 61.13: the shared BMad next-step judgment — phases, the implementation priority order,
 * the next story number, and that the result carries i18n keys + params, never translated text.
 * (The client's translation layer keeps its own Korean-wording suite unchanged.)
 */

import { describe, expect, it } from 'vitest';
import {
  BMAD_CREATE_DOC_AGENT,
  bmadDocumentEntries,
  bmadHasUndraftedPlannedStory,
  bmadNextStoryNum,
  bmadStoryNum,
  computeBmadNextSteps,
  detectBmadPhase,
} from '../bmadNextSteps.js';
import { bmadStatus, story } from './methodologyFixtures.js';

const ids = (data: Parameters<typeof computeBmadNextSteps>[0]) => computeBmadNextSteps(data).recommendations.map((r) => r.id);

describe('detectBmadPhase', () => {
  it('walks the four phases on the gate documents and the story states', () => {
    expect(detectBmadPhase(bmadStatus({ prd: false }))).toBe('pre-prd');
    expect(detectBmadPhase(bmadStatus({ architecture: false }))).toBe('pre-architecture');
    expect(detectBmadPhase(bmadStatus({ epics: [{ number: 1, stories: [story('1.1.story.md', 'Approved')] }] }))).toBe('implementation');
    expect(detectBmadPhase(bmadStatus({ epics: [{ number: 1, stories: [story('1.1.story.md', 'Done')], plannedStories: 1 }] }))).toBe('completed');
    // Done so far, but more is planned → still implementation.
    expect(detectBmadPhase(bmadStatus({ epics: [{ number: 1, stories: [story('1.1.story.md', 'Done')], plannedStories: 2 }] }))).toBe('implementation');
  });
});

describe('computeBmadNextSteps — document phases', () => {
  it('pre-prd: brainstorming and brief until the brief exists; the PRD turns primary with the brief', () => {
    expect(ids(bmadStatus({ prd: false }))).toEqual(['brainstorming', 'brief', 'create-prd', 'market-research', 'competitor-analysis']);
    const withBrief = computeBmadNextSteps(bmadStatus({ prd: false, supplementary: [{ key: 'brief', exists: true }, { key: 'market-research', exists: true }] }));
    expect(withBrief.recommendations.map((r) => r.id)).toEqual(['create-prd', 'competitor-analysis']);
    expect(withBrief.recommendations[0].variant).toBe('primary');
  });

  it('pre-architecture: frontend architecture only with an FE spec, the spec offered otherwise', () => {
    expect(ids(bmadStatus({ architecture: false }))).toEqual(['create-backend-arch', 'create-fullstack-arch', 'fe-spec']);
    expect(ids(bmadStatus({ architecture: false, supplementary: [{ key: 'front-end-spec', exists: true }] }))).toEqual([
      'create-backend-arch',
      'create-frontend-arch',
      'create-fullstack-arch',
    ]);
  });

  it('completed offers the three brownfield steps', () => {
    expect(ids(bmadStatus({ epics: [{ number: 1, stories: [story('1.1.story.md', 'Done')], plannedStories: 1 }] }))).toEqual([
      'brainstorm-features',
      'new-epic',
      'add-brownfield-story',
    ]);
  });
});

describe('computeBmadNextSteps — implementation priority', () => {
  it('QA gate FAIL/CONCERNS follows gateFixState: applied → re-review only, needed → apply fixes only, none → both', () => {
    const gated = (gateFixState?: 'needed' | 'applied') =>
      ids(bmadStatus({ epics: [{ number: 2, stories: [story('2.1.story.md', 'Ready for Review', { gateResult: 'FAIL', gateFixState })] }] }));
    expect(gated('applied')).toEqual(['review-fixed']);
    expect(gated('needed')).toEqual(['review-apply-fixes']);
    expect(gated(undefined)).toEqual(['review-apply-fixes', 'review-fixed']);
  });

  it('orders closest-to-done first; Draft only when nothing earlier is live; a parked story does not wedge the next story', () => {
    const data = bmadStatus({
      epics: [
        {
          number: 3,
          plannedStories: 6,
          stories: [
            story('3.1.story.md', 'Ready for Review', { gateResult: 'PASS', title: 'Login' }),
            story('3.2.story.md', 'Ready for Review'),
            story('3.3.story.md', 'In Progress'),
            story('3.4.story.md', 'Approved'),
            story('3.5.story.md', 'Draft'),
          ],
        },
      ],
    });
    expect(ids(data)).toEqual([
      'commit-and-mark-done',
      'mark-done',
      'request-qa-review',
      'review-story',
      'continue-dev',
      'start-dev',
      'validate-fix-approved-story',
      'validate-approved-story',
    ]);
    expect(ids(bmadStatus({ epics: [{ number: 3, stories: [story('3.5.story.md', 'Draft')] }] }))).toEqual(['validate-fix-story', 'validate-story']);

    const parked = computeBmadNextSteps(
      bmadStatus({ epics: [{ number: 4, plannedStories: 3, stories: [story('4.1.story.md', 'Done'), story('4.2.story.md', 'Deferred', { title: 'Later' })] }] }),
    );
    expect(parked.recommendations.map((r) => r.id)).toEqual(['create-story']);
    expect(parked.recommendations[0].taskCommand).toBe('%draft-story 4.3');
    expect(parked.blockedStories).toEqual([{ storyNum: '4.2', file: '4.2.story.md', title: 'Later', status: 'Deferred' }]);
  });

  it('invents no story past the plan when only parked stories remain', () => {
    const result = computeBmadNextSteps(
      bmadStatus({
        epics: [
          { number: 61, plannedStories: 2, stories: [story('61.1.story.md', 'Done'), story('61.2.story.md', 'Blocked — waiting on 62')] },
          { number: 62, plannedStories: 2, stories: [story('62.1.story.md', 'Done'), story('62.2.story.md', 'Done')] },
        ],
      }),
    );
    expect(result.phase).toBe('implementation');
    expect(result.recommendations).toEqual([]);
    expect(result.blockedStories.map((b) => b.storyNum)).toEqual(['61.2']);
  });

  it('judges undrafted planned stories per epic — extra stories elsewhere do not mask a gap', () => {
    const data = bmadStatus({
      epics: [
        { number: 1, plannedStories: 1, stories: [story('1.1.story.md', 'Done'), story('1.2.story.md', 'Done')] },
        { number: 2, plannedStories: 2, stories: [story('2.1.story.md', 'Done')] },
      ],
    });
    expect(bmadHasUndraftedPlannedStory(data)).toBe(true);
    expect(detectBmadPhase(data)).toBe('implementation');
    expect(computeBmadNextSteps(data).recommendations.map((r) => r.taskCommand)).toEqual(['%draft-story 2.2']);
  });

  it('returns keys and params, not wording — story labels stay verbatim', () => {
    const recs = computeBmadNextSteps(
      bmadStatus({ epics: [{ number: 5, stories: [story('5.1.story.md', 'Ready for Review', { title: 'Search' }), story('5.2.story.md', 'Approved')] }] }),
    ).recommendations;
    const review = recs.find((r) => r.id === 'review-story')!;
    expect(review).toMatchObject({ titleKey: 'rec.qaReview', descriptionKey: 'rec.qaReviewDesc', descriptionParams: { label: '5.1. Search' } });
    expect(review).not.toHaveProperty('title');
    const start = recs.find((r) => r.id === 'start-dev')!;
    expect(start).toMatchObject({ titleKey: 'rec.startDev', descriptionText: '5.2.story.md', taskCommand: '%develop-story 5.2', storyFile: '5.2.story.md' });
  });
});

describe('story numbers', () => {
  it('bmadStoryNum reads two- and three-part numbers and standalone BS ids', () => {
    expect(bmadStoryNum('1.1.story.md')).toBe('1.1');
    expect(bmadStoryNum('28.0.5.story.md')).toBe('28.0.5');
    // RU-04.2.1 v2 #2: the board and the gates name a standalone story BS-N.
    expect(bmadStoryNum('BS-3.fix.md')).toBe('BS-3');
    expect(bmadStoryNum('notes.md')).toBe('notes.md');
  });

  it('bmadNextStoryNum: empty project, a planned gap in an earlier epic, then the next epic', () => {
    expect(bmadNextStoryNum(bmadStatus())).toBe('1.1');
    expect(bmadNextStoryNum(bmadStatus({ epics: [{ number: 7, stories: [] }] }))).toBe('7.1');
    expect(
      bmadNextStoryNum(bmadStatus({ epics: [{ number: 1, plannedStories: 3, stories: [story('1.1.story.md', 'Done')] }, { number: 2, stories: [story('2.1.story.md', 'Done')] }] })),
    ).toBe('1.2');
    expect(
      bmadNextStoryNum(bmadStatus({ epics: [{ number: 1, plannedStories: 1, stories: [story('1.1.story.md', 'Done')] }, { number: 2, stories: [] }] })),
    ).toBe('2.1');
  });
});

describe('bmadDocumentEntries', () => {
  it('orders supplementary → PRD → FE docs → architecture and attaches the create agent', () => {
    const entries = bmadDocumentEntries(
      bmadStatus({
        prd: false,
        architecture: false,
        supplementary: [{ key: 'brief', exists: false }, { key: 'front-end-spec', exists: true }, { key: 'brainstorming', exists: false }],
      }).documents,
    );
    expect(entries.map((e) => e.key)).toEqual(['brainstorming', 'brief', 'prd', 'front-end-spec', 'architecture']);
    expect(entries.find((e) => e.key === 'prd')!.agentCommand).toBe(BMAD_CREATE_DOC_AGENT.prd);
    expect(entries.find((e) => e.key === 'brief')).toMatchObject({ optional: true, recommended: true, agentCommand: '/BMad:agents:analyst' });
  });
});
