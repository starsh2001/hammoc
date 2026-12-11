/**
 * Story 53.1 — turn-observation wiring suite (AC4).
 *
 * The server registers every real active stream on the shared ownership
 * ledger as an in-flight turn (websocket.ts noteStreamTurn — its
 * registration/settle is measured in
 * handlers/__tests__/websocket.sessionOwnership.test.ts). This suite measures
 * the consumer of that registration with a server-shaped turn (a mock
 * stream-end promise registered exactly the way the server does): contract ②
 * — an unowned-session ID load (hostRunner passLoadBoundary) actually waits
 * for the in-flight turn to settle before acquiring and driving.
 *
 * (The former ⑵ — resume() draining people's turns on owned sessions,
 * contract ④ — retired with ISSUE-161: each runner turn now waits for its own
 * session, so nothing instance-wide waits on a person.)
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

function externalTurn(): { turn: Promise<void>; end: () => void } {
  let end!: () => void;
  const turn = new Promise<void>((resolve) => { end = resolve; });
  return { turn, end };
}

describe('AC4-⑴ — 무소속 세션 로드가 실서버(외부) 턴을 기다린다 (계약 ②)', () => {
  it('the unowned-ID load drains an externally-registered turn, then acquires', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'warmup' ? 400 : 0) });
    const { runner } = makeRunner('obs-load', engine, { ownershipLedger: ledger });

    const running = runner.start(`
      const w = await api.session();
      await w.prompt('warmup');
      const s = await api.session({ id: 'ext-obs' });
      return await s.prompt('after');
    `);
    expect(await waitFor(() => runner.events.some((e) => e.startsWith('sent main:0')))).toBe(true);

    // Server-shaped registration: a real active stream on the unowned session
    // (mock stream-end promise — exactly what websocket.ts noteStreamTurn does).
    const { turn, end } = externalTurn();
    ledger.noteTurn('ext-obs', turn);

    // The load boundary sees the in-flight turn and waits — no acquisition yet.
    expect(await waitFor(() => runner.events.includes('session-load-waiting ext-obs'))).toBe(true);
    await sleep(150);
    expect(runner.events).not.toContain('session-owned ext-obs');

    end(); // the real turn settles → the wait unblocks → acquisition proceeds
    const out = await running;
    expect(out.status).toBe('completed');
    const waitIdx = runner.events.indexOf('session-load-waiting ext-obs');
    const ownIdx = runner.events.indexOf('session-owned ext-obs');
    const promptIdx = runner.events.findIndex((e) => e.startsWith('sent main:1'));
    expect(waitIdx).toBeGreaterThanOrEqual(0);
    expect(ownIdx).toBeGreaterThan(waitIdx);
    expect(promptIdx).toBeGreaterThan(ownIdx);
  });
});
