/**
 * BS-46 — the Claude effort a send carries: a pick made in this session wins,
 * otherwise the project's effortOverride, then the global default the store was
 * seeded with.
 */

import { describe, it, expect } from 'vitest';
import type { ProjectSettings } from '@hammoc/shared';
import { effectiveClaudeEffort } from '../chatStore';

const state = (over: { selectedEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; effortTouched?: boolean; projectSettings?: ProjectSettings | null }) => ({
  selectedEffort: undefined,
  effortTouched: false,
  projectSettings: null,
  ...over,
});

describe('effectiveClaudeEffort', () => {
  it('the project override wins over the seeded global default until the user picks', () => {
    expect(effectiveClaudeEffort(state({ selectedEffort: 'high', projectSettings: { effortOverride: 'low' } }))).toBe('low');
  });

  it("the user's pick in this session wins over the project override", () => {
    expect(effectiveClaudeEffort(state({ selectedEffort: 'max', effortTouched: true, projectSettings: { effortOverride: 'low' } }))).toBe('max');
  });

  it('without a project override, the seeded value (global default) stays — or nothing', () => {
    expect(effectiveClaudeEffort(state({ selectedEffort: 'high' }))).toBe('high');
    expect(effectiveClaudeEffort(state({}))).toBeUndefined();
  });
});
