/**
 * The disk-space wait (2026-10-11) — the host half.
 *
 * Every fresh turn first asks the engine to wait while a volume the run
 * writes to is below the critical disk-space threshold: on a full disk the
 * engine drops conversation record lines without an error (incident
 * 2026-10-10). Pinned:
 *  · the turn waits holding no global turn slot, then runs once space is back;
 *  · the views read the volumes waited on (`waitingForDisk`) and the trace
 *    sink hears each change, ending with `[]`;
 *  · a pause gives the wait up before anything is sent.
 * The measuring is the product engine's — productEngineDiskWait.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { DiskSpaceWait } from '@hammoc/shared';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import type { TraceSink } from '../types.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;
const C_FULL: DiskSpaceWait = { mount: 'C:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 };

/** Reports the volumes in `short` until the test empties it. */
class DiskGateEngine extends MockScriptEngine {
  short: DiskSpaceWait[] = [];
  readonly slotsAtWait: number[] = [];
  constructor(private slots: TurnSlots) {
    super();
  }
  async waitForDiskSpace(giveUp: () => boolean, onWaiting: (volumes: DiskSpaceWait[]) => void): Promise<void> {
    this.slotsAtWait.push(this.slots.slotsInUse);
    let reported = false;
    try {
      while (!giveUp()) {
        if (this.short.length === 0) return;
        onWaiting([...this.short]);
        reported = true;
        await sleep(5);
      }
    } finally {
      if (reported) onWaiting([]);
    }
  }
}

function recordingSink(): { sink: TraceSink; waits: DiskSpaceWait[][] } {
  const waits: DiskSpaceWait[][] = [];
  const sink: TraceSink = {
    session: () => {},
    call: () => {},
    callResend: () => {},
    childSpawn: () => {},
    sessionSaved: () => {},
    log: () => {},
    generation: () => {},
    scriptEnded: () => {},
    diskWait: (volumes) => waits.push([...volumes]),
  };
  return { sink, waits };
}

const ONE_TURN = `const s = await api.session(); await s.prompt('go'); return 'ok';`;

describe('the disk-space wait — a turn waits out a full disk', () => {
  it('waits with no slot held, reports the volumes, then runs once space is back', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    const engine = new DiskGateEngine(slots);
    engine.short = [C_FULL];
    const trace = recordingSink();
    const { runner } = makeRunner('disk-wait', engine, {
      turnSlots: slots,
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: trace.sink,
    });
    const running = runner.start(ONE_TURN);

    expect(await waitFor(() => runner.waitingForDisk.length === 1)).toBe(true);
    expect(runner.waitingForDisk).toEqual([C_FULL]);
    await sleep(50);
    expect(engine.callCount).toBe(0);
    expect(slots.slotsInUse).toBe(0);
    expect(trace.waits).toEqual([[C_FULL]]);

    engine.short = [];
    const out = await running;
    expect(out.status).toBe('completed');
    expect(engine.callCount).toBe(1);
    expect(engine.slotsAtWait).toEqual([0]);
    expect(runner.waitingForDisk).toEqual([]);
    expect(trace.waits).toEqual([[C_FULL], []]);
  });

  it('a pause during the wait gives it up before anything is sent', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    const engine = new DiskGateEngine(slots);
    engine.short = [C_FULL];
    const { runner } = makeRunner('disk-pause', engine, { turnSlots: slots, ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(ONE_TURN);
    expect(await waitFor(() => runner.waitingForDisk.length === 1)).toBe(true);

    void runner.pause();
    expect(runner.waitingForDisk).toEqual([]);
    const out = await running;
    expect(out.status).toBe('paused');
    expect(engine.callCount).toBe(0);
  });
});
