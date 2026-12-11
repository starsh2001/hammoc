/**
 * RU-14.2 v2 verify13 신규-A residue (docs/code-review/RU-14.2.verify13.v2.md)
 * — a timer flow's replay on its own record was bounded by how often the
 * flow had fired between two records in the first run (+1). A count does
 * not bound what the replay needs: the first run's real interval drifts
 * late fire on fire, so over a long wait it fires fewer times than the
 * replay's exact periods; and a flow's fires during a slow call land before
 * a record the replay reaches at once. Either way the replay hit the bound
 * before the record and waited again the waits the first run had sat out.
 * The bound is now the first run's script-clock time at each record.
 *
 * Real isolate containers + the mock engine. Times are measured from the
 * resume to the engine receiving the first call past the record.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 90_000;

function stampingEngine(delay: (prompt: string) => number): { engine: MockScriptEngine; sentAt: Map<string, number> } {
  const sentAt = new Map<string, number>();
  const engine = new MockScriptEngine({
    delayFor: (prompt) => {
      if (!sentAt.has(prompt)) sentAt.set(prompt, Date.now());
      return delay(prompt);
    },
  });
  return { engine, sentAt };
}

describe('RU-14.2 v2 verify13 — a timer flow replays on its own record up to the first run\'s time, not its fire count', () => {
  it('fires during a slow call come before a record the replay reaches at once: the wait is not waited again', { timeout: LONG }, async () => {
    // First run: the heartbeat fires ~50 times during p0, before record A;
    // only ~10 between A and B. The replay answers p0 at once, so it needs
    // all ~60 heartbeat fires plus the wait between A and B.
    const H = 100;
    const W = 6000;
    const SLOW = 5000;
    const W2 = 500;
    const { engine, sentAt } = stampingEngine((p) => (p === 'p0' ? SLOW : 0));
    const { runner } = makeRunner('resume-elapsed-front', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 2,
    });
    const src = `
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let finish;
      const done = new Promise((r) => { finish = r; });
      setTimeout(async () => {
        const hb = setInterval(() => { api.log('alive'); }, ${H});
        const s = await api.session();
        const t = wait(${W});
        await s.prompt('p0');
        Date.now();
        await t;
        Date.now();
        await s.prompt('p1');
        await wait(${W2});
        await s.prompt('last');
        clearInterval(hb);
        finish();
      }, 0);
      await done;
      return 'done';
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(2);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    expect(engine.callCount).toBe(3);
    const toLast = sentAt.get('last')! - resumedAt;
    expect(toLast).toBeGreaterThanOrEqual(W2 - 50);
    // Only the wait in progress (W2) + the runner's start. Pre-fix the flow
    // went real ~12 heartbeat fires after A and waited the rest of the
    // 6 s wait again (~5.5 s).
    expect(toLast).toBeLessThan(W2 + 3000);
  });

  it('a drifting heartbeat over waits between instant records (the verify13 measurement): only the wait in progress', { timeout: LONG }, async () => {
    const H = 100;
    const W = 3000;
    const { engine, sentAt } = stampingEngine(() => 0);
    const { runner } = makeRunner('resume-elapsed-drift', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 2,
    });
    const src = `
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let finish;
      const done = new Promise((r) => { finish = r; });
      setTimeout(async () => {
        const hb = setInterval(() => { api.log('alive'); }, ${H});
        const s = await api.session();
        await s.prompt('p0');
        for (let i = 0; i < 3; i++) { await wait(${W}); Date.now(); }
        await s.prompt('p1');
        await wait(${W});
        await s.prompt('last');
        clearInterval(hb);
        finish();
      }, 0);
      await done;
      return 'done';
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(2);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    expect(engine.callCount).toBe(3);
    const toLast = sentAt.get('last')! - resumedAt;
    expect(toLast).toBeGreaterThanOrEqual(W - 50);
    // verify13 measured 9.8 s pre-fix on win32 (the three waits again).
    expect(toLast).toBeLessThan(2 * W);
  });
});
