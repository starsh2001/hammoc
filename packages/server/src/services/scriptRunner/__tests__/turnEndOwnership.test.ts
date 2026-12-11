/**
 * Story 63.2 (SM 결정 2) — a run still holds its conversation when each step's
 * turn ends, the LAST step included: the product engine's turn end (the
 * unread mark and its source classification) happens inside the engine send,
 * and the run releases its sessions only after the script finishes. The
 * observing engine reads the ownership ledger at the end of every send — the
 * moment the product engine's turn end runs.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult } from '../types.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

useTempHammocHome();

class OwnershipObservingEngine extends MockScriptEngine {
  readonly ownersAtTurnEnd: Array<string | undefined> = [];
  constructor(private readonly ledger: SessionOwnershipLedger) {
    super();
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    const result = await super.send(args);
    this.ownersAtTurnEnd.push(this.ledger.ownerOf(result.sessionId)?.instanceId);
    return result;
  }
}

describe('Story 63.2 — the holding run at each step turn end', () => {
  it('every step turn end, the last one included, sees the run as holder; the release comes after', { timeout: 60_000 }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new OwnershipObservingEngine(ledger);
    const { runner } = makeRunner('turn-end-owner', engine, { ownershipLedger: ledger });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('step 1');
      await s.prompt('step 2');
      return await s.prompt('last step');
    `);
    expect(out.status).toBe('completed');
    expect(engine.ownersAtTurnEnd).toEqual(['turn-end-owner', 'turn-end-owner', 'turn-end-owner']);
    expect(runner.ownedSessionIds()).toEqual([]);
  });
});
