import { describe, it, expect } from 'vitest';
import { shouldReuseResidentEngine, shouldRegisterOnCreate } from '../residencyActivation.js';

// Story 38.7 — pure activation-branch verdicts, unit-tested without the (pre-red)
// websocket socket harness (same discipline as stopStrategy / runtimeParamStrategy).
describe('shouldReuseResidentEngine (Story 38.7)', () => {
  const base = { hasLiveResident: true, engineMode: 'sdk', isFork: false, isBranchOrRewind: false };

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

  it('undefined engineMode still reuses (SDK-default path — only CLI is excluded)', () => {
    expect(shouldReuseResidentEngine({ ...base, engineMode: undefined })).toBe(true);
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
