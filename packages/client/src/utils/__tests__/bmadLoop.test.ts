/**
 * Unit tests for bmadLoop — loop script builder & coarse card-state derivation.
 */

import { describe, it, expect } from 'vitest';
import type { BmadStatusResponse } from '@hammoc/shared';
import { buildBmadAutoLoopScript, computeBmadLoopState } from '../bmadLoop';

function makeData(overrides: {
  prdExists?: boolean;
  archExists?: boolean;
  stories?: Array<{ file: string; status: string }>;
  plannedStories?: number;
}): BmadStatusResponse {
  const { prdExists = true, archExists = true, stories = [], plannedStories } = overrides;
  return {
    config: {},
    documents: {
      prd: { exists: prdExists, path: 'docs/prd.md' },
      architecture: { exists: archExists, path: 'docs/architecture.md' },
      supplementary: [],
    },
    auxiliaryDocuments: [],
    epics: [
      {
        number: 1,
        name: 'Epic 1',
        stories,
        ...(plannedStories !== undefined && { plannedStories }),
      },
    ],
  };
}

describe('buildBmadAutoLoopScript', () => {
  it('generates the runner loop: fresh session per iteration, cap, NOTHING_TO_WORK exit', () => {
    const src = buildBmadAutoLoopScript(100, ['%bmad-auto expanded body']);

    expect(src).toContain('for (let i = 1; i <= 100; i++)');
    expect(src).toContain('await api.session()'); // blank new session = the cold-context premise
    expect(src).toContain("includes('NOTHING_TO_WORK')");
    expect(src).toContain('`%bmad-auto expanded body`');
    // Valid JS — the escape helper is the only text path in (loop semantics
    // themselves are exercised in hammocScriptSource.test.ts).
    expect(() => new Function(`return (async (api) => {\n${src}\n})`)).not.toThrow();
  });

  it('embeds the server expansion at generation time (multi-prompt included)', () => {
    const src = buildBmadAutoLoopScript(30, ['첫 프롬프트\n둘째 줄', 'second prompt']);
    expect(src).toContain('첫 프롬프트\n둘째 줄');
    expect(src).toContain('second prompt');
    expect(src).toContain('for (let i = 1; i <= 30; i++)');
  });

  it('passes the dashboard engine pick through to the session call', () => {
    expect(buildBmadAutoLoopScript(5, ['p'], 'codex')).toContain("await api.session({ engine: 'codex' })");
  });
});

describe('computeBmadLoopState', () => {
  it('returns doc during document phases', () => {
    expect(computeBmadLoopState(makeData({ prdExists: false })).branch).toBe('doc');
    expect(computeBmadLoopState(makeData({ archExists: false })).branch).toBe('doc');
  });

  it('returns loop when actionable story work exists', () => {
    const state = computeBmadLoopState(
      makeData({ stories: [{ file: '1.1.first.story.md', status: 'Draft' }] }),
    );
    expect(state.branch).toBe('loop');
  });

  it('returns loop when planned stories remain undrafted', () => {
    const state = computeBmadLoopState(
      makeData({
        stories: [{ file: '1.1.first.story.md', status: 'Done' }],
        plannedStories: 2,
      }),
    );
    expect(state.branch).toBe('loop');
  });

  it('returns none when everything planned is done', () => {
    const state = computeBmadLoopState(
      makeData({
        stories: [{ file: '1.1.first.story.md', status: 'Done' }],
        plannedStories: 1,
      }),
    );
    expect(state.branch).toBe('none');
  });

  it('returns human-wait with the parked list when only parked stories remain', () => {
    // A parked (unrecognized-status) story suppresses "completed", and with no
    // planned gap the recommender emits nothing actionable.
    const state = computeBmadLoopState(
      makeData({
        stories: [
          { file: '1.1.first.story.md', status: 'Done' },
          { file: '1.2.second.story.md', status: 'Deferred' },
        ],
        plannedStories: 2,
      }),
    );
    expect(state.branch).toBe('human-wait');
    expect(state.blockedStories).toHaveLength(1);
    expect(state.blockedStories[0].storyNum).toBe('1.2');
    expect(state.blockedStories[0].status).toBe('Deferred');
  });
});
