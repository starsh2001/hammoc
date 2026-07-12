import { describe, it, expect } from 'vitest';
import {
  runtimeTransitionFor,
  canRuntimeInject,
  type RuntimeParam,
} from '../runtimeParamStrategy.js';

// Story 38.4: the "runtime inject vs generator restart" branch (AC3) encoded as a
// pure classifier so it is unit-testable without the (pre-red) websocket harness.
// The mapping mirrors the probe-confirmed GO/NO-GO verdict.
describe('runtimeParamStrategy (Story 38.4)', () => {
  it('classifies probe-GO params as runtime-inject', () => {
    // model / permissionMode have live Query setters (GO); thinking is GO-capable
    // (setMaxThinkingTokens) even though no caller changes it mid-turn today.
    expect(runtimeTransitionFor('model')).toBe('runtime-inject');
    expect(runtimeTransitionFor('permissionMode')).toBe('runtime-inject');
    expect(runtimeTransitionFor('thinking')).toBe('runtime-inject');
  });

  it('classifies effort as restart (no Query.setEffort — NO-GO by design)', () => {
    expect(runtimeTransitionFor('effort')).toBe('restart');
  });

  it('canRuntimeInject agrees with the transition classification', () => {
    const params: RuntimeParam[] = ['model', 'permissionMode', 'thinking', 'effort'];
    for (const p of params) {
      expect(canRuntimeInject(p)).toBe(runtimeTransitionFor(p) === 'runtime-inject');
    }
    // Only effort requires a restart.
    expect(canRuntimeInject('effort')).toBe(false);
    expect(canRuntimeInject('model')).toBe(true);
  });
});
