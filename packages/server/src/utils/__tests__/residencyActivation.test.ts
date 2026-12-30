import { describe, it, expect } from 'vitest';
import { shouldReuseResidentEngine, shouldRegisterOnCreate, sameQueryCreationParams } from '../residencyActivation.js';

// Story 38.7 — pure activation-branch verdicts, unit-tested without the (pre-red)
// websocket socket harness (same discipline as stopStrategy / runtimeParamStrategy).
describe('shouldReuseResidentEngine (Story 38.7)', () => {
  const base = { hasLiveResident: true, engineMode: 'sdk', isFork: false, isBranchOrRewind: false, creationParamsChanged: false };

  it('reuses a live resident SDK engine for a plain continuation turn', () => {
    expect(shouldReuseResidentEngine(base)).toBe(true);
  });

  it('does NOT reuse when there is no live resident (create fresh)', () => {
    expect(shouldReuseResidentEngine({ ...base, hasLiveResident: false })).toBe(false);
  });

  it('does NOT reuse a CLI engine (SDK-only residency)', () => {
    expect(shouldReuseResidentEngine({ ...base, engineMode: 'cli' })).toBe(false);
  });

  it('does NOT reuse for a fork (new query for a new session)', () => {
    expect(shouldReuseResidentEngine({ ...base, isFork: true })).toBe(false);
  });

  it('does NOT reuse for a branch/rewind (creation-only options)', () => {
    expect(shouldReuseResidentEngine({ ...base, isBranchOrRewind: true })).toBe(false);
  });

  it('does NOT reuse an engine created for another folder (RU-09.1.1 v2 #54 신규-A — its transcript path is the old place)', () => {
    expect(shouldReuseResidentEngine({ ...base, projectChanged: true })).toBe(false);
  });

  it('undefined engineMode still reuses (SDK-default path — only CLI is excluded)', () => {
    expect(shouldReuseResidentEngine({ ...base, engineMode: undefined })).toBe(true);
  });

  it('does NOT reuse when the turn asks for other effort/thinking than the engine was built with (RU-02 v2 #3)', () => {
    // The live query has no setter for them, so reusing it ran the turn on the old values —
    // indefinitely for a session on screen, which the idle sweep never reclaims.
    expect(shouldReuseResidentEngine({ ...base, creationParamsChanged: true })).toBe(false);
  });
});

describe('sameQueryCreationParams (RU-02 v2 #3)', () => {
  const adaptive = (display: 'summarized' | 'omitted') => ({ type: 'adaptive' as const, display });

  it('an effort change is a different query', () => {
    expect(sameQueryCreationParams({ effort: 'low', thinking: adaptive('summarized') }, { effort: 'max', thinking: adaptive('summarized') })).toBe(false);
  });

  it('a thinking display change (showThinkingBlocks) is a different query', () => {
    expect(sameQueryCreationParams({ effort: 'high', thinking: adaptive('summarized') }, { effort: 'high', thinking: adaptive('omitted') })).toBe(false);
  });

  it('a switch between the adaptive and the budget thinking path is a different query', () => {
    expect(sameQueryCreationParams({ thinking: adaptive('summarized') }, { maxThinkingTokens: 8000 })).toBe(false);
  });

  it('equal values — and absent vs undefined — are the same query', () => {
    expect(sameQueryCreationParams({ effort: 'high', thinking: adaptive('summarized') }, { effort: 'high', thinking: adaptive('summarized') })).toBe(true);
    expect(sameQueryCreationParams({}, { effort: undefined, thinking: undefined, maxThinkingTokens: undefined })).toBe(true);
  });

  // RU-14.3 v2 #10: an unattended query's engine is built without the shell tools.
  it('a different removed-tool set is a different query; order and absent-vs-empty are not', () => {
    expect(sameQueryCreationParams({ disallowedTools: ['Bash', 'PowerShell'] }, {})).toBe(false);
    expect(sameQueryCreationParams({}, { disallowedTools: ['Bash'] })).toBe(false);
    expect(sameQueryCreationParams({ disallowedTools: ['Bash', 'PowerShell'] }, { disallowedTools: ['PowerShell', 'Bash'] })).toBe(true);
    expect(sameQueryCreationParams({ disallowedTools: [] }, { disallowedTools: undefined })).toBe(true);
  });
});

describe('shouldRegisterOnCreate (Story 38.7)', () => {
  it('registers a freshly-created SDK engine at creation', () => {
    expect(shouldRegisterOnCreate({ engineMode: 'sdk', isFork: false })).toBe(true);
  });

  it('does NOT register a CLI engine (feature-detect no-op)', () => {
    expect(shouldRegisterOnCreate({ engineMode: 'cli', isFork: false })).toBe(false);
  });

  it('does NOT register a fork at creation (registered under the assigned id at re-key)', () => {
    expect(shouldRegisterOnCreate({ engineMode: 'sdk', isFork: true })).toBe(false);
  });

  it('does NOT register an undefined-mode engine at creation', () => {
    expect(shouldRegisterOnCreate({ engineMode: undefined, isFork: false })).toBe(false);
  });
});

describe('shouldReuseResidentEngine — restart (ISSUE-192)', () => {
  it('a restart asked for while the engine was busy gives the next turn a fresh engine', () => {
    const base = { hasLiveResident: true, engineMode: 'sdk', isFork: false, isBranchOrRewind: false, creationParamsChanged: false };
    expect(shouldReuseResidentEngine(base)).toBe(true);
    expect(shouldReuseResidentEngine({ ...base, restartRequested: true })).toBe(false);
  });
});
