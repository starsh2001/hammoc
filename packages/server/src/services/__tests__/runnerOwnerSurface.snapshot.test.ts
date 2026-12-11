/**
 * The REST session-list owner snapshot (Story 53.2 Task 2.3): the display-name
 * ladder over the ledger entry; undefined for an unowned session. Ledgers are
 * constructed per test, and the registry rung is injected as a stub.
 */
import { describe, it, expect } from 'vitest';
import { SessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import { getSessionRunnerOwner, type RunnerOwnerRegistryView } from '../runnerOwnerSurface.js';

const emptyRegistry: RunnerOwnerRegistryView = { get: () => undefined };
const hooks = { pendingRequestId: () => undefined };

describe('getSessionRunnerOwner', () => {
  it('surfaces the owner identification only, and nothing for an unowned session', () => {
    const ledger = new SessionOwnershipLedger();
    ledger.own('s-1', { instanceId: 'inst-1', projectSlug: 'proj-a', displayName: 'script #1', hooks });
    ledger.own('s-2', { instanceId: 'inst-2', projectSlug: 'proj-a', hooks });
    expect(getSessionRunnerOwner('s-1', { ledger, registry: emptyRegistry })).toEqual({ instanceId: 'inst-1', displayName: 'script #1' });
    expect(getSessionRunnerOwner('s-2', { ledger, registry: emptyRegistry })).toEqual({ instanceId: 'inst-2' });
    expect(getSessionRunnerOwner('s-free', { ledger, registry: emptyRegistry })).toBeUndefined();
  });
});
