/**
 * RU-14.1 v2 #13 (verify8, G-3 round 8 r8-44) — a turn waiting in line for a
 * server-wide turn slot says it waits.
 *
 * Every runner turn shares the server's concurrent-turn cap. A new instance
 * whose first prompt lined up behind a full cap had no conversation yet and
 * nothing telling anyone why — the views showed "running · no conversation"
 * until a slot freed. Pinned, the disk-space wait's shape:
 *  · a prompt that lines up makes `waitingForTurnSlot` read the cap, and the
 *    trace sink hears it once; getting the slot ends both;
 *  · a slot taken at once is never reported (no flicker);
 *  · a pause request reads as not waiting at once;
 *  · stopping the run takes the prompt off the line and ends the wait.
 */
import { describe, expect, it } from 'vitest';
import type { RunnerTurnSlotWait } from '@hammoc/shared';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import type { TraceSink } from '../types.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;
const ONE_TURN = `const s = await api.session(); await s.prompt('go'); return 'ok';`;

function recordingSink(): { sink: TraceSink; waits: Array<RunnerTurnSlotWait | null> } {
  const waits: Array<RunnerTurnSlotWait | null> = [];
  const sink: TraceSink = {
    session: () => {},
    call: () => {},
    callResend: () => {},
    childSpawn: () => {},
    sessionSaved: () => {},
    log: () => {},
    generation: () => {},
    scriptEnded: () => {},
    slotWait: (wait) => waits.push(wait),
  };
  return { sink, waits };
}

describe('v2 #13 — a turn waiting for a turn slot says it waits', () => {
  it('TurnSlots tells the caller only when the prompt actually lines up', async () => {
    const slots = new TurnSlots(1);
    let queued = 0;
    await slots.acquire(undefined, () => queued++);
    expect(queued).toBe(0);
    const waiting = slots.acquire(undefined, () => queued++);
    expect(queued).toBe(1);
    slots.release();
    await waiting;
    slots.release();
    expect(slots.slotsInUse).toBe(0);
  });

  it('reads the cap while it waits, reports once, and ends when the slot comes', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    await slots.acquire(); // the only slot, held by another run's turn
    const engine = new MockScriptEngine();
    const trace = recordingSink();
    const { runner } = makeRunner('slot-wait', engine, {
      turnSlots: slots,
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: trace.sink,
    });
    const running = runner.start(ONE_TURN);

    expect(await waitFor(() => runner.waitingForTurnSlot !== null, 10_000)).toBe(true);
    expect(runner.waitingForTurnSlot).toEqual({ cap: 1 });
    await sleep(50);
    expect(engine.callCount).toBe(0);
    expect(trace.waits).toEqual([{ cap: 1 }]);

    slots.release();
    const out = await running;
    expect(out.status).toBe('completed');
    expect(engine.callCount).toBe(1);
    expect(runner.waitingForTurnSlot).toBeNull();
    expect(trace.waits).toEqual([{ cap: 1 }, null]);
  });

  it('a slot taken at once is never reported', { timeout: LONG }, async () => {
    const trace = recordingSink();
    const { runner } = makeRunner('slot-free', new MockScriptEngine(), {
      turnSlots: new TurnSlots(1),
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: trace.sink,
    });
    expect((await runner.start(ONE_TURN)).status).toBe('completed');
    expect(trace.waits).toEqual([]);
  });

  it('a pause request reads as not waiting at once', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    await slots.acquire();
    const { runner } = makeRunner('slot-pause', new MockScriptEngine(), {
      turnSlots: slots,
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const running = runner.start(ONE_TURN);
    expect(await waitFor(() => runner.waitingForTurnSlot !== null, 10_000)).toBe(true);

    void runner.pause();
    expect(runner.waitingForTurnSlot).toBeNull();
    slots.release();
    expect((await running).status).toBe('paused');
  });

  // verify9 new-A — the wait knows only that this run's prompt stands in
  // line, not who holds the slots: with no other run on the server, one run's
  // own parallel turns fill the cap and its next branch waits. The texts that
  // show this wait therefore name no cause (client i18n.turnSlotKeys).
  it("one run's own parallel turns fill the cap and its next branch waits", { timeout: LONG }, async () => {
    const slots = new TurnSlots(2);
    const engine = new MockScriptEngine({ delayFor: () => 400 });
    const { runner } = makeRunner('slot-self', engine, {
      turnSlots: slots,
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const running = runner.start(`
      return api.parallel([1, 2, 3].map((n) => async () => (await api.session()).prompt('b' + n)));
    `);

    expect(await waitFor(() => runner.waitingForTurnSlot !== null, 10_000)).toBe(true);
    expect(runner.waitingForTurnSlot).toEqual({ cap: 2 });
    expect(slots.slotsInUse).toBe(2);
    const out = await running;
    expect(out.status).toBe('completed');
    expect(runner.waitingForTurnSlot).toBeNull();
  });

  it('stopping the run takes the prompt off the line and ends the wait', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    await slots.acquire();
    const trace = recordingSink();
    const { runner } = makeRunner('slot-abort', new MockScriptEngine(), {
      turnSlots: slots,
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: trace.sink,
    });
    void runner.start(ONE_TURN);
    expect(await waitFor(() => runner.waitingForTurnSlot !== null, 10_000)).toBe(true);

    runner.abort('stopped by the person');
    expect(await waitFor(() => slots['waiters'].length === 0, 2000)).toBe(true);
    expect(runner.waitingForTurnSlot).toBeNull();
    expect(await waitFor(() => trace.waits.at(-1) === null, 2000)).toBe(true);
    slots.release();
  });
});
