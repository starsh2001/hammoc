/**
 * RU-14.2 v2 verify10 신규-A (docs/code-review/RU-14.2.verify10.v2.md) — the
 * replay's virtual clock stops while a recorded call is out, but the first
 * run's clock kept going: a timer callback that ran during a call consumed
 * time/random values (or made calls) a resume never reproduces at that point.
 * Counted as "record still ahead", that deficit kept the path replaying after
 * its body had used the record up, so the wait in progress at the pause — and
 * waits the first run never set — fired at once on the virtual clock.
 *
 * Real isolate containers + the mock engine. The first run's prompts take a
 * second each so an interval runs during them; the resume is timed from its
 * start to the engine receiving the first call past the record.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 90_000;
const W = 2000;

/** Prompts p0..p2 take a second (the interval ticks during them); later ones none. */
function slowFirstEngine(): { engine: MockScriptEngine; sentAt: Map<string, number> } {
  const sentAt = new Map<string, number>();
  const engine = new MockScriptEngine({
    delayFor: (prompt) => {
      if (!sentAt.has(prompt)) sentAt.set(prompt, Date.now());
      return /^p\d$/.test(prompt) ? 1000 : 0;
    },
  });
  return { engine, sentAt };
}

const wait = `const wait = (ms) => new Promise((r) => setTimeout(r, ms));`;

const body = (tick: string) => `
  ${wait}
  const s = await api.session();
  const iv = setInterval(${tick}, 100);
  for (let i = 0; i < 3; i++) {
    await s.prompt('p' + i);
    await wait(${W});
  }
  clearInterval(iv);
  await wait(${W});
  await s.prompt('last');
  return 'done';
`;

async function resumeToLast(id: string, tick: string, projectRoot?: string): Promise<number> {
  const { engine, sentAt } = slowFirstEngine();
  const { runner } = makeRunner(id, engine, {
    ownershipLedger: new SessionOwnershipLedger(),
    pauseAfterCompletedCalls: 3,
    ...(projectRoot ? { projectRoot } : {}),
  });
  const first = await runner.start(body(tick));
  expect(first.status).toBe('paused');
  expect(engine.callCount).toBe(3);

  sentAt.clear();
  const resumedAt = Date.now();
  const out = await runner.resume();
  expect(out).toEqual({ status: 'completed', value: 'done' });
  // p0..p2 answered from the record, only 'last' went to the engine.
  expect(engine.callCount).toBe(4);
  return sentAt.get('last')! - resumedAt;
}

describe('RU-14.2 v2 verify10 신규-A — what a timer callback consumed during a call does not hold the path on the virtual clock', () => {
  it('an interval reading the clock during the prompts: the wait in progress and the one after are both waited', { timeout: LONG }, async () => {
    const toLast = await resumeToLast('resume-cb-time', '() => { Date.now(); Math.random(); }');
    // The wait in progress at the pause and the wait after clearInterval are
    // real (2W). Pre-fix: both fired at once (well under W).
    expect(toLast).toBeGreaterThanOrEqual(2 * W - 50);
    // The two waits the first run finished are still not waited again.
    expect(toLast).toBeLessThan(3 * W);
  });

  it('an interval making a call (and reading the clock after it) during the prompts: same', { timeout: LONG }, async () => {
    const projectRoot = join(home(), 'proj');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'status.txt'), 'ok', 'utf8');
    const toLast = await resumeToLast(
      'resume-cb-call',
      `async () => { await api.readProjectFile('status.txt'); Date.now(); }`,
      projectRoot,
    );
    expect(toLast).toBeGreaterThanOrEqual(2 * W - 50);
    expect(toLast).toBeLessThan(3 * W);
  });

  it("the body's own clock reads still mark how far it got: waits between them are not waited again", { timeout: LONG }, async () => {
    // Guard for the move of the time/random share of the count from the
    // isolate (preload keys) to the host (body records only).
    const { engine, sentAt } = slowFirstEngine();
    const { runner } = makeRunner('resume-body-time', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const src = `
      ${wait}
      const s = await api.session();
      await s.prompt('first');
      for (let i = 0; i < 3; i++) {
        Date.now();
        await wait(${W});
      }
      await s.prompt('last');
      return 'done';
    `;
    const started = runner.start(src);
    expect(await waitFor(() => sentAt.has('first'), 15_000)).toBe(true);
    // Into the third wait: three body clock reads recorded, no call since.
    await sleep(2.5 * W);
    void runner.pause();
    expect((await started).status).toBe('paused');
    expect(engine.callCount).toBe(1);

    sentAt.clear();
    const resumedAt = Date.now();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'done' });
    const toLast = sentAt.get('last')! - resumedAt;
    // Only the wait in progress at the pause (after the third read) is real;
    // counted from the record with no clock reads, all three would be (3W).
    expect(toLast).toBeGreaterThanOrEqual(W - 50);
    expect(toLast).toBeLessThan(2 * W);
  });
});
