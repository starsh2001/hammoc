/**
 * RU-14.2 v2 #11 (docs/code-review/RU-14.2.verify9.v2.md 신규-A) — a resume
 * re-runs the script from its first line; the waits the first run already sat
 * out (timers set on a path that is still replaying recorded calls) must not
 * be waited again in real time. The wait in progress at the pause, waits set
 * after the record is used up, and waits on a path the host answers live
 * (a fresh branch, an edited call) stay real.
 *
 * Real isolate containers + the mock engine. Times are measured from the
 * resume to the engine receiving a call; the bounds sit a full wait away
 * from the pre-fix value so container boot under load does not decide them.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 90_000;
const W = 2000;

/** Engine that stamps when each prompt text first arrives. */
function stampingEngine(): { engine: MockScriptEngine; sentAt: Map<string, number> } {
  const sentAt = new Map<string, number>();
  const engine = new MockScriptEngine({
    delayFor: (prompt) => {
      if (!sentAt.has(prompt)) sentAt.set(prompt, Date.now());
      return 0;
    },
  });
  return { engine, sentAt };
}

const wait = `const wait = (ms) => new Promise((r) => setTimeout(r, ms));`;

describe('RU-14.2 v2 #11 — a resume does not wait again for the waits the first run finished', () => {
  it('three recorded waits: only the one in progress at the pause is waited again', { timeout: LONG }, async () => {
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-timers-seq', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `
      ${wait}
      const s = await api.session();
      for (let i = 0; i < 3; i++) {
        await s.prompt('p' + i);
        await wait(${W});
      }
      await s.prompt('last');
      const t0 = Date.now();
      await wait(1000);
      return Date.now() - t0;
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(3);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    // Replay re-sent nothing: p0..p2 answered from the record.
    expect(engine.callCount).toBe(4);
    const toLast = sentAt.get('last')! - resumedAt;
    // The wait after p2 was in progress at the pause — waited again in full.
    expect(toLast).toBeGreaterThanOrEqual(W - 50);
    // The two waits after p0 and p1 were not. Pre-fix: ≥ 3W.
    expect(toLast).toBeLessThan(2.5 * W);
    // A wait set after the record is used up is real time.
    expect(out.status === 'completed' ? (out.value as number) : 0).toBeGreaterThanOrEqual(990);
  });

  it('parallel: the replaying branch skips its finished waits, the branch with no record waits in real time', { timeout: LONG }, async () => {
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-timers-par', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const BW = 4 * W; // longer than the first run takes to reach the pause
    const src = `
      ${wait}
      const sa = await api.session();
      const sb = await api.session();
      await api.parallel([
        async () => {
          for (let i = 0; i < 3; i++) {
            await sa.prompt('a' + i);
            await wait(${W});
          }
          await sa.prompt('a-last');
        },
        async () => {
          await wait(${BW});
          await sb.prompt('b-late');
        },
      ]);
      return 'done';
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(3);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    expect(engine.callCount).toBe(5);
    const toA = sentAt.get('a-last')! - resumedAt;
    const toB = sentAt.get('b-late')! - resumedAt;
    // Branch A: only its in-progress wait. Pre-fix: ≥ 3W.
    expect(toA).toBeGreaterThanOrEqual(W - 50);
    expect(toA).toBeLessThan(2.5 * W);
    // Branch B never got past its wait: it waits again, in full.
    expect(toB).toBeGreaterThanOrEqual(BW - 50);
  });

  it('an edited call diverges the path — every wait after it is real time', { timeout: LONG }, async () => {
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-timers-edit', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 4,
    });
    const body = (third: string) => `
      ${wait}
      const s = await api.session();
      await s.prompt('p0');
      await wait(${W});
      await s.prompt('p1');
      await wait(${W});
      await s.prompt('${third}');
      await wait(${W});
      await s.prompt('p3');
      await wait(${W});
      await s.prompt('last');
      return 'done';
    `;
    const first = await runner.start(body('p2'));
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(4);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume(body('p2-edited'));
    expect(out).toEqual({ status: 'completed', value: 'done' });
    const toLast = sentAt.get('last')! - resumedAt;
    // The waits after p0 and p1 are skipped (both replay). From the edited
    // call on the path runs fresh: the wait after it is real even though the
    // record still holds p3 (the host's live answer — without it the path
    // would still count as replaying), and so is the one after p3.
    // Pre-fix: ≥ 4W.
    expect(toLast).toBeGreaterThanOrEqual(2 * W - 50);
    expect(toLast).toBeLessThan(3 * W);
    // p2-edited, p3 and last went out fresh.
    expect(engine.callCount).toBe(7);
  });

  it('an interval set while replaying keeps ticking in real time once the record is used up', { timeout: LONG }, async () => {
    const { engine } = stampingEngine();
    const { runner } = makeRunner('resume-timers-interval', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      ${wait}
      const s = await api.session();
      let ticks = 0;
      const iv = setInterval(() => { ticks++; }, 200);
      await s.prompt('p0');
      const before = ticks;
      await wait(1100);
      clearInterval(iv);
      return { during: ticks - before };
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    await sleep(10);
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    // The interval was set on a replaying path (virtual) and moved to the
    // real clock when p0 used the record up: ~5 real ticks in the 1.1 s wait,
    // never a burst, never none.
    const during = out.status === 'completed' ? (out.value as { during: number }).during : -1;
    expect(during).toBeGreaterThanOrEqual(3);
    expect(during).toBeLessThanOrEqual(7);
  });
});
