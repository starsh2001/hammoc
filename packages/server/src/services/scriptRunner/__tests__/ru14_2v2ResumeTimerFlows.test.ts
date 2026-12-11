/**
 * RU-14.2 v2 verify11 신규-A (docs/code-review/RU-14.2.verify11.v2.md) — the
 * replay frontier left everything timer code recorded out of the count, so a
 * script whose FLOW a timer callback drives (an interval that sends the
 * prompts, a body started inside setTimeout) had nothing left to replay once
 * the body's own few records were used: the resume waited every period the
 * first run had already sat out. The frontier is now judged per flow — the
 * body's, and each timer flow's own record.
 *
 * Real isolate containers + the mock engine. Times are measured from the
 * resume to the engine receiving the first call past the record.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 90_000;

/** Engine that stamps when each prompt first arrives; `slow` ones take a second. */
function stampingEngine(slow: RegExp = /^$/): { engine: MockScriptEngine; sentAt: Map<string, number> } {
  const sentAt = new Map<string, number>();
  const engine = new MockScriptEngine({
    delayFor: (prompt) => {
      if (!sentAt.has(prompt)) sentAt.set(prompt, Date.now());
      return slow.test(prompt) ? 1000 : 0;
    },
  });
  return { engine, sentAt };
}

const wait = `const wait = (ms) => new Promise((r) => setTimeout(r, ms));`;

describe('RU-14.2 v2 verify11 신규-A — a flow a timer callback drives replays its own record', () => {
  it('an interval that sends the prompts: only the period in progress at the pause is waited again', { timeout: LONG }, async () => {
    const P = 2000;
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-flow-interval', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `
      const s = await api.session();
      let n = 0; let finish;
      const done = new Promise((r) => { finish = r; });
      const iv = setInterval(async () => {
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
    // t0..t2 answered from the record, t3 and t4 went out.
    expect(engine.callCount).toBe(5);
    const toT3 = sentAt.get('t3')! - resumedAt;
    // The period in progress at the pause is waited in full…
    expect(toT3).toBeGreaterThanOrEqual(P - 50);
    // …the three the first run finished are not (the margin is container
    // boot under load). Pre-fix: ≥ 4P.
    expect(toT3).toBeLessThan(2.5 * P);
  });

  it('a body started inside setTimeout: its finished waits are not waited again', { timeout: LONG }, async () => {
    const W = 2000;
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-flow-main', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `
      ${wait}
      let finish;
      const done = new Promise((r) => { finish = r; });
      setTimeout(async () => {
        const s = await api.session();
        for (let i = 0; i < 3; i++) {
          await s.prompt('p' + i);
          await wait(${W});
        }
        await s.prompt('last');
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
    // Only the wait in progress at the pause. Pre-fix: ≥ 3W.
    expect(toLast).toBeGreaterThanOrEqual(W - 50);
    expect(toLast).toBeLessThan(2.5 * W);
  });

  it("guard: a heartbeat's reads during the body's wait do not shorten that wait when it is in progress at the pause", { timeout: LONG }, async () => {
    // The body's frontier counts the body alone: the heartbeat's record is its
    // own flow's, replayed on the virtual clock, never the body's.
    const W = 2000;
    const projectRoot = join(home(), 'proj-hb');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'status.txt'), 'ok', 'utf8');
    const { engine, sentAt } = stampingEngine();
    const { runner } = makeRunner('resume-flow-heartbeat', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      projectRoot,
    });
    const src = `
      ${wait}
      const s = await api.session();
      const iv = setInterval(async () => { await api.readProjectFile('status.txt'); }, 100);
      await s.prompt('first');
      await wait(${W});
      clearInterval(iv);
      await wait(${W});
      await s.prompt('last');
      return 'done';
    `;
    const started = runner.start(src);
    expect(await waitFor(() => sentAt.has('first'), 15_000)).toBe(true);
    // Into the first wait: the heartbeat has read ~10 times since 'first'.
    await sleep(W / 2);
    void runner.pause();
    expect((await started).status).toBe('paused');

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    const toLast = sentAt.get('last')! - resumedAt;
    // Both waits are real: the one in progress (in full) and the one after.
    expect(toLast).toBeGreaterThanOrEqual(2 * W - 50);
  });

  it('guard: a timer flow whose record the replay does not consume goes to real time instead of spinning', { timeout: LONG }, async () => {
    // The interval read the clock only while a (slow) prompt was out; replayed
    // prompts answer at once, so its record is never consumed again.
    const { engine } = stampingEngine(/^p\d$/);
    const { runner } = makeRunner('resume-flow-stuck', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `
      ${wait}
      const s = await api.session();
      let busy = false; let ticks = 0;
      const iv = setInterval(() => { ticks++; if (busy) Date.now(); }, 100);
      for (let i = 0; i < 3; i++) {
        busy = true;
        await s.prompt('p' + i);
        busy = false;
      }
      const before = ticks;
      await wait(1000);
      clearInterval(iv);
      return ticks - before;
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    const during = out.status === 'completed' ? (out.value as number) : -1;
    // Real ticks in a real second (~10), never a virtual burst.
    expect(during).toBeGreaterThanOrEqual(5);
    expect(during).toBeLessThanOrEqual(20);
  });
});
