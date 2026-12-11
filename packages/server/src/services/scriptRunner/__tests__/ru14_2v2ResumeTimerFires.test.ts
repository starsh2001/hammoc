/**
 * RU-14.2 v2 verify12 신규-A (docs/code-review/RU-14.2.verify12.v2.md) — the
 * guard against a spinning virtual clock moved a timer flow to real time
 * after two fires in a row that consumed nothing. Flows that replay normally
 * do that too: an interval that counts ticks and asks only every few, or a
 * log-only heartbeat inside a flow (a body started inside setTimeout). The
 * resume then waited again every wait the first run had already sat out.
 * The bound now comes from the first run: each record of a timer flow keeps
 * how often that flow had fired by then.
 *
 * Real isolate containers + the mock engine. Times are measured from the
 * resume to the engine receiving the first call past the record.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 90_000;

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

describe('RU-14.2 v2 verify12 신규-A — fires that consume nothing do not end a flow that replays normally', () => {
  it('a log-only heartbeat inside a body started in setTimeout: only the wait in progress is waited again', { timeout: LONG }, async () => {
    const W = 2000;
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-fires-heartbeat', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let finish;
      const done = new Promise((r) => { finish = r; });
      setTimeout(async () => {
        const hb = setInterval(() => { api.log('alive'); }, 300);
        const s = await api.session();
        for (let i = 0; i < 3; i++) { await s.prompt('p' + i); await wait(${W}); }
        await s.prompt('last');
        clearInterval(hb);
        finish();
      }, 0);
      await done;
      return 'done';
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(3);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    expect(engine.callCount).toBe(4);
    const toLast = sentAt.get('last')! - resumedAt;
    expect(toLast).toBeGreaterThanOrEqual(W - 50);
    // Pre-fix ~6.9 s (the guard tripped on the heartbeat's third fire).
    expect(toLast).toBeLessThan(2.5 * W);
  });

  it('an interval that counts ticks and asks every third: only the ticks in progress are waited again', { timeout: LONG }, async () => {
    const P = 500;
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-fires-ticks', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `
      const s = await api.session();
      let tick = 0; let n = 0; let finish;
      const done = new Promise((r) => { finish = r; });
      const iv = setInterval(async () => {
        tick++;
        if (tick % 3 !== 0) return;
        if (n >= 5) return;
        const k = n++;
        await s.prompt('t' + k);
        if (k === 4) { clearInterval(iv); finish(); }
      }, ${P});
      await done;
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
    const toT3 = sentAt.get('t3')! - resumedAt;
    // The three ticks after t2 (in progress at the pause) are real…
    expect(toT3).toBeGreaterThanOrEqual(3 * P - 50);
    // …the nine before it are not. Pre-fix ~5.6 s (tripped on the third tick).
    expect(toT3).toBeLessThan(4000);
  });

  it('a second resume: records made live after the first one stay in the first run\'s frame', { timeout: LONG }, async () => {
    // Slow prompts let the heartbeat fire during them in the live runs, which
    // the replay does not do — the second generation's records must still
    // count from where the first run was, or the third generation reads too
    // short a gap and waits again.
    const W = 2000;
    const SLOW = 900;
    const sentAt = new Map<string, number>();
    const engine = new MockScriptEngine({
      delayFor: (prompt) => {
        if (!sentAt.has(prompt)) sentAt.set(prompt, Date.now());
        return SLOW;
      },
    });
    const { runner } = makeRunner('resume-fires-twice', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 2,
    });
    const src = `
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let finish;
      const done = new Promise((r) => { finish = r; });
      setTimeout(async () => {
        const hb = setInterval(() => { api.log('alive'); }, 300);
        const s = await api.session();
        for (let i = 0; i < 6; i++) { await s.prompt('p' + i); await wait(${W}); }
        clearInterval(hb);
        finish();
      }, 0);
      await done;
      return 'done';
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(2);

    // Second generation: p2..p4 go out live; pause inside the wait after p4.
    sentAt.clear();
    const second = runner.resume();
    expect(await waitFor(() => sentAt.has('p4'), 40_000)).toBe(true);
    await sleep(SLOW + W / 2);
    void runner.pause();
    expect((await second).status).toBe('paused');
    expect(engine.callCount).toBe(5);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    expect(engine.callCount).toBe(6);
    const toP5 = sentAt.get('p5')! - resumedAt;
    // Only the wait in progress at the second pause. Counted from the second
    // generation's own (lower) clock, the waits from p2 on are waited
    // again (~7 s).
    expect(toP5).toBeGreaterThanOrEqual(W - 50);
    expect(toP5).toBeLessThan(2.5 * W);
  });
});
