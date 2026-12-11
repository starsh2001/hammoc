import { describe, it, expect } from 'vitest';
import {
  resolveSessionPermissionMemory,
  resolveChainMaxItems,
  resolveAssistantName,
  resolveAssistantEnabled,
  isValidClaudeTurnLimit,
  DEFAULT_ASSISTANT_NAME,
  ASSISTANT_NAME_MAX_LENGTH,
} from '../preferences.js';
import { CHAIN_MAX_ITEMS, CHAIN_MAX_ITEMS_MIN, CHAIN_MAX_ITEMS_MAX } from '../../constants/chain.js';

describe('resolveSessionPermissionMemory', () => {
  it('defaults to ON when nothing is stored', () => {
    expect(resolveSessionPermissionMemory({})).toBe(true);
  });

  it('honors an explicit sessionPermissionMemory over everything', () => {
    expect(resolveSessionPermissionMemory({ sessionPermissionMemory: false })).toBe(false);
    expect(resolveSessionPermissionMemory({ sessionPermissionMemory: true, permissionSyncPolicy: 'streaming' })).toBe(true);
    expect(resolveSessionPermissionMemory({ sessionPermissionMemory: false, permissionSyncPolicy: 'always' })).toBe(false);
  });

  it("migrates legacy permissionSyncPolicy: 'streaming' (no restore on join) to OFF", () => {
    expect(resolveSessionPermissionMemory({ permissionSyncPolicy: 'streaming' })).toBe(false);
  });

  it("treats legacy 'always' (and unknown legacy values) as ON", () => {
    expect(resolveSessionPermissionMemory({ permissionSyncPolicy: 'always' })).toBe(true);
    // Historical installs could hold values outside the union (e.g. 'never');
    // only 'streaming' ever suppressed the restore, so anything else is ON.
    expect(resolveSessionPermissionMemory({ permissionSyncPolicy: 'never' as never })).toBe(true);
  });
});

describe('resolveChainMaxItems', () => {
  it('defaults when the key is absent or non-numeric', () => {
    expect(resolveChainMaxItems({})).toBe(CHAIN_MAX_ITEMS);
    expect(resolveChainMaxItems({ chainMaxItems: NaN })).toBe(CHAIN_MAX_ITEMS);
    expect(resolveChainMaxItems({ chainMaxItems: Infinity })).toBe(CHAIN_MAX_ITEMS);
    expect(resolveChainMaxItems({ chainMaxItems: '20' as unknown as number })).toBe(CHAIN_MAX_ITEMS);
  });

  it('passes a valid value through, flooring fractions', () => {
    expect(resolveChainMaxItems({ chainMaxItems: 20 })).toBe(20);
    expect(resolveChainMaxItems({ chainMaxItems: 20.9 })).toBe(20);
  });

  it('clamps to the [min, max] bounds', () => {
    expect(resolveChainMaxItems({ chainMaxItems: 0 })).toBe(CHAIN_MAX_ITEMS_MIN);
    expect(resolveChainMaxItems({ chainMaxItems: -5 })).toBe(CHAIN_MAX_ITEMS_MIN);
    expect(resolveChainMaxItems({ chainMaxItems: 10_000 })).toBe(CHAIN_MAX_ITEMS_MAX);
  });
});

describe('resolveAssistantName', () => {
  it('defaults to Hami when absent, blank or not a string', () => {
    expect(DEFAULT_ASSISTANT_NAME).toBe('Hami');
    expect(resolveAssistantName({})).toBe('Hami');
    expect(resolveAssistantName({ assistantName: '   ' })).toBe('Hami');
    expect(resolveAssistantName({ assistantName: 42 as unknown as string })).toBe('Hami');
  });

  it('trims and cuts to the max length by code point', () => {
    expect(resolveAssistantName({ assistantName: '  준 ' })).toBe('준');
    expect(resolveAssistantName({ assistantName: 'Mo\n\n  Mo' })).toBe('Mo Mo');
    expect(resolveAssistantName({ assistantName: 'a'.repeat(20) })).toBe('a'.repeat(ASSISTANT_NAME_MAX_LENGTH));
    expect(resolveAssistantName({ assistantName: '😀'.repeat(13) })).toBe('😀'.repeat(ASSISTANT_NAME_MAX_LENGTH));
  });
});

describe('resolveAssistantEnabled', () => {
  it('is on unless explicitly turned off', () => {
    expect(resolveAssistantEnabled({})).toBe(true);
    expect(resolveAssistantEnabled({ assistantEnabled: true })).toBe(true);
    expect(resolveAssistantEnabled({ assistantEnabled: false })).toBe(false);
  });
});

describe('isValidClaudeTurnLimit (RU-13.2 v2 verify2 #16)', () => {
  it('accepts the range ends', () => {
    for (const v of [1024, 128_000]) expect(isValidClaudeTurnLimit('maxThinkingTokens', v)).toBe(true);
    for (const v of [1, 100]) expect(isValidClaudeTurnLimit('maxTurns', v)).toBe(true);
    for (const v of [0.01, 100]) expect(isValidClaudeTurnLimit('maxBudgetUsd', v)).toBe(true);
  });

  it('rejects values outside the range, fractional counts and non-numbers', () => {
    for (const v of [0, 100, 1023, 128_001, 2048.5]) expect(isValidClaudeTurnLimit('maxThinkingTokens', v)).toBe(false);
    for (const v of [0, -5, 2.5, 101]) expect(isValidClaudeTurnLimit('maxTurns', v)).toBe(false);
    for (const v of [0, 0.001, 999, -1]) expect(isValidClaudeTurnLimit('maxBudgetUsd', v)).toBe(false);
    for (const v of [NaN, Infinity, '10', null, undefined]) expect(isValidClaudeTurnLimit('maxTurns', v)).toBe(false);
  });
});

// RU-13.1 v2 verify16 new-A: one range table for the numeric settings, read by the PATCH check
// and by both sides' resolvers (server readers and the settings screen).
describe('numeric preference ranges and resolvers (RU-13.1 v2 verify16 new-A)', () => {
  it('isValidNumericPreference accepts the range (and the off value), refuses the rest', async () => {
    const { isValidNumericPreference } = await import('../preferences.js');
    expect(isValidNumericPreference('backgroundWatchdogMinutes', 5)).toBe(true);
    expect(isValidNumericPreference('backgroundWatchdogMinutes', 240)).toBe(true);
    expect(isValidNumericPreference('backgroundWatchdogMinutes', 4)).toBe(false);
    expect(isValidNumericPreference('backgroundWatchdogMinutes', 241)).toBe(false);
    expect(isValidNumericPreference('backgroundWatchdogMinutes', 4.5)).toBe(false);
    expect(isValidNumericPreference('backgroundWatchdogMinutes', '60')).toBe(false);
    expect(isValidNumericPreference('backgroundWatchdogMinutes', Number.NaN)).toBe(false);
    expect(isValidNumericPreference('sdkIdleTimeoutMs', 0)).toBe(true);
    expect(isValidNumericPreference('sdkIdleTimeoutMs', 5000)).toBe(false);
    expect(isValidNumericPreference('sdkIdleTimeoutMs', 10_000)).toBe(true);
    expect(isValidNumericPreference('sdkMaxResidentEngines', 0)).toBe(true);
    expect(isValidNumericPreference('sdkMaxResidentEngines', 65)).toBe(false);
    expect(isValidNumericPreference('diskSpaceWarnGb', 0.25)).toBe(true);
    expect(isValidNumericPreference('diskSpaceWarnGb', -1)).toBe(false);
    expect(isValidNumericPreference('transientAutoRetryLimit', 1_000)).toBe(true);
    expect(isValidNumericPreference('transientAutoRetryLimit', -1)).toBe(false);
    expect(isValidNumericPreference('codexMaxAgentThreads', 17)).toBe(false);
  });

  it('each resolver gives the value the server runs with', async () => {
    const m = await import('../preferences.js');
    expect(m.resolveBackgroundWatchdogMinutes(999)).toBe(240);
    expect(m.resolveBackgroundWatchdogMinutes(1)).toBe(5);
    expect(m.resolveBackgroundWatchdogMinutes(45.4)).toBe(45);
    expect(m.resolveBackgroundWatchdogMinutes(undefined)).toBe(120);
    expect(m.resolveBackgroundStaleNoticeMinutes(999)).toBe(120);
    expect(m.resolveBackgroundStaleNoticeMinutes(0)).toBe(1);
    expect(m.resolveBackgroundStaleNoticeMinutes('x')).toBe(10);
    expect(m.resolveSdkIdleTimeoutMs(3000)).toBe(10_000);
    expect(m.resolveSdkIdleTimeoutMs(-1)).toBe(0);
    expect(m.resolveSdkIdleTimeoutMs(undefined)).toBe(900_000);
    expect(m.resolveSdkMaxResidentEngines(100)).toBe(64);
    expect(m.resolveSdkMaxResidentEngines(-1)).toBe(0);
    expect(m.resolveSdkMaxResidentEngines(undefined)).toBe(8);
    expect(m.resolveChatTimeoutMs(3000)).toBe(300_000);
    expect(m.resolveChatTimeoutMs(1_800_001)).toBe(300_000);
    expect(m.resolveChatTimeoutMs(120_000)).toBe(120_000);
    expect(m.resolveTransientAutoRetryLimit(-3)).toBeNull();
    expect(m.resolveTransientAutoRetryLimit(0)).toBeNull();
    expect(m.resolveTransientAutoRetryLimit(2.5)).toBe(2);
  });
});
