import { afterEach, describe, expect, it } from 'vitest';
import { claimRunLevelGrant, grantRunLevel, resetRunLevelGrants, runLevelCallKey, runLevelCallKeyOf, takeRunLevelGrant, runLevelGrantCall } from '../runLevelGrants.js';

afterEach(() => resetRunLevelGrants());

describe('runLevelGrants — levels picked on a launch approval card', () => {
  it('each launch consumes one pick, oldest first, per conversation', () => {
    grantRunLevel('s1', 'auto', 1000);
    grantRunLevel('s1', 'bypassPermissions', 1001);
    grantRunLevel('s2', 'bypassPermissions', 1002);
    expect(takeRunLevelGrant('s1', undefined, 1003)).toBe('auto');
    expect(takeRunLevelGrant('s1', undefined, 1004)).toBe('bypassPermissions');
    expect(takeRunLevelGrant('s1', undefined, 1005)).toBeUndefined();
    expect(takeRunLevelGrant('s2', undefined, 1006)).toBe('bypassPermissions');
  });

  it('a pick nobody consumed expires', () => {
    grantRunLevel('s1', 'bypassPermissions', 0);
    expect(takeRunLevelGrant('s1', undefined, 10 * 60_000 + 1)).toBeUndefined();
  });
});

describe('RU-05.1 v2 #1 — a pick is bound to the call that claimed it on arrival', () => {
  it('a claimed pick that its call never took does not serve the next launch', () => {
    const first = runLevelCallKey('mcp-1', 7)!;
    const second = runLevelCallKey('mcp-1', 8)!;
    grantRunLevel('s1', 'bypassPermissions', 1000);
    claimRunLevelGrant('s1', first, 1001); // ended by the MCP SDK before its handler — never taken
    grantRunLevel('s1', 'auto', 1002);
    claimRunLevelGrant('s1', second, 1003);
    expect(takeRunLevelGrant('s1', second, 1004)).toBe('auto');
  });

  it('a call that arrived with no pick waiting gets none, even when a later pick is queued', () => {
    const ruled = runLevelCallKey('mcp-1', 1)!; // an "always allow" rule skipped the card
    claimRunLevelGrant('s1', ruled, 1000);
    grantRunLevel('s1', 'bypassPermissions', 1001);
    expect(takeRunLevelGrant('s1', ruled, 1002)).toBeUndefined();
  });

  it('a claim is taken once, only by its own conversation, and expires', () => {
    const key = runLevelCallKey('mcp-1', 'a')!;
    grantRunLevel('s1', 'auto', 0);
    claimRunLevelGrant('s1', key, 1);
    expect(takeRunLevelGrant('s2', key, 2)).toBeUndefined();
    grantRunLevel('s1', 'auto', 3);
    claimRunLevelGrant('s1', key, 4);
    expect(takeRunLevelGrant('s1', key, 5)).toBe('auto');
    expect(takeRunLevelGrant('s1', key, 6)).toBeUndefined();
    grantRunLevel('s1', 'auto', 7);
    claimRunLevelGrant('s1', key, 8);
    expect(takeRunLevelGrant('s1', key, 8 + 10 * 60_000)).toBeUndefined();
  });

  it('the call key reads the MCP SDK extra, and a number id is not the same call as its string', () => {
    expect(runLevelCallKeyOf({ sessionId: 'mcp-1', requestId: 3 })).toBe(runLevelCallKey('mcp-1', 3));
    expect(runLevelCallKey('mcp-1', 3)).not.toBe(runLevelCallKey('mcp-1', '3'));
    expect(runLevelCallKeyOf({ requestId: 3 })).toBeUndefined();
    expect(runLevelCallKeyOf(undefined)).toBeUndefined();
  });

  it('SR-B v2 #23: an arriving call claims only a pick approved for the same tool and input', () => {
    const approved = runLevelGrantCall('mcp__hammoc__hammoc_runner_spawn', { scriptName: 'a', args: { x: 1, y: 2 } });
    grantRunLevel('s23', 'bypassPermissions', 1000, approved);
    const other = runLevelCallKey('mcp', 'other')!;
    claimRunLevelGrant('s23', other, 1001, runLevelGrantCall('mcp__hammoc__hammoc_runner_spawn', { scriptName: 'b' }));
    expect(takeRunLevelGrant('s23', other, 1002)).toBeUndefined();
    const own = runLevelCallKey('mcp', 'own')!;
    // Key order does not matter — the same input.
    claimRunLevelGrant('s23', own, 1003, runLevelGrantCall('mcp__hammoc__hammoc_runner_spawn', { args: { y: 2, x: 1 }, scriptName: 'a' }));
    expect(takeRunLevelGrant('s23', own, 1004)).toBe('bypassPermissions');
  });
});
