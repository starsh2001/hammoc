/**
 * ISSUE-161 stage 2 — the host half of runner/user turn ORDERING.
 *
 *  · A turn on a known session waits for the session to be free (a user turn
 *    ends, a queued one goes first) BEFORE taking a global turn slot — a slot
 *    held through someone else's turn starves every instance. A pause during
 *    that wait gives up before anything is sent.
 *  · The turn id the engine reports rides the checkpoint (a second 'sent'
 *    record) and reaches the recovery judge — a user turn with the same text
 *    can no longer be mistaken for the runner's.
 *  · A ② recovery whose interrupted turn is followed by someone else's
 *    prompt quotes the original instruction instead of "my previous one".
 */
import { describe, expect, it } from 'vitest';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, sleep, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

const TWO_PROMPTS = `
  const s = await api.session();
  await s.prompt('a');
  await s.prompt('b');
  return 'ok';
`;

/** The session is busy until `free` — and records how many global slots
 * were held whenever a turn started waiting for it. */
class GateEngine extends MockScriptEngine {
  free = false;
  readonly slotsAtWait: number[] = [];
  constructor(private slots: TurnSlots) {
    super();
  }
  async waitForSessionTurn(_sessionId: string, giveUp: () => boolean): Promise<void> {
    this.slotsAtWait.push(this.slots.slotsInUse);
    while (!this.free && !giveUp()) await sleep(5);
  }
}

describe('ISSUE-161 — a known session is waited for before the global turn slot', () => {
  it('no slot is held while the session is busy; the turn runs once it is free', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    const engine = new GateEngine(slots);
    const { runner } = makeRunner('i161-slot', engine, { turnSlots: slots, ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(TWO_PROMPTS);

    expect(await waitFor(() => engine.slotsAtWait.length === 1)).toBe(true);
    await sleep(50);
    expect(slots.slotsInUse).toBe(0);
    expect(engine.callCount).toBe(0);

    engine.free = true;
    const out = await running;
    expect(out.status).toBe('completed');
    expect(engine.slotsAtWait).toEqual([0, 0]);
  });

  it('a pause during the wait gives up before anything is sent', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    const engine = new GateEngine(slots);
    const { runner } = makeRunner('i161-pause', engine, { turnSlots: slots, ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(TWO_PROMPTS);
    expect(await waitFor(() => engine.slotsAtWait.length === 1)).toBe(true);

    void runner.pause();
    const out = await running;
    expect(out.status).toBe('paused');
    expect(engine.callCount).toBe(0);
    expect(slots.slotsInUse).toBe(0);
  });
});

/** Fails 'boom' after acceptance — reporting a turn id first when asked. */
class BoomEngine extends MockScriptEngine {
  constructor(private turnId?: string) {
    super();
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    if (args.prompt !== 'boom') return super.send(args);
    this.callCount++;
    const sessionId = args.sessionId!;
    await args.onAccepted?.(sessionId);
    if (this.turnId) args.onTurnStarted?.(sessionId, this.turnId);
    throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'mock post-accept failure for boom');
  }
}

/** Recovery side: a scripted judgment, with the judge's and the sends' args captured. */
class RecoveringEngine extends MockScriptEngine {
  readonly judged: Array<{ turnId?: string }> = [];
  readonly sent: EngineSendArgs[] = [];
  constructor(private judgment: RecoveryJudgment) {
    super();
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sent.push(args);
    return super.send(args);
  }
  override async judge(args: { turnId?: string }): Promise<RecoveryJudgment> {
    this.judged.push(args);
    return this.judgment;
  }
}

const BOOM = `
  const s = await api.session();
  await s.prompt('warm');
  await s.prompt('boom');
  return 'done';
`;

async function seedBoom(instanceId: string, ledger: SessionOwnershipLedger, turnId?: string): Promise<void> {
  const { runner } = makeRunner(instanceId, new BoomEngine(turnId), { ownershipLedger: ledger });
  const out = await runner.start(BOOM);
  expect(out.status).toBe('error-paused');
}

const evidence = { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 };

describe('ISSUE-161 — recovery judges the runner\'s own turn', () => {
  it('the turn id the engine reported reaches the recovery judge', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    await seedBoom('i161-turnid', ledger, 'turn-42');
    const engine = new RecoveringEngine({ verdict: 'completed', response: 'harvested', evidence });
    const { runner } = makeRunner('i161-turnid', engine, { ownershipLedger: ledger });
    const out = await runner.resume(BOOM);
    expect(out.status).toBe('completed');
    expect(engine.judged).toEqual([expect.objectContaining({ turnId: 'turn-42' })]);
  });

  it('no reported turn id → the judge gets none (content mode, as before)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    await seedBoom('i161-noid', ledger);
    const engine = new RecoveringEngine({ verdict: 'completed', response: 'harvested', evidence });
    const { runner } = makeRunner('i161-noid', engine, { ownershipLedger: ledger });
    await runner.resume(BOOM);
    expect(engine.judged[0].turnId).toBeUndefined();
  });

  it('an interrupted turn followed by someone else\'s prompt is continued with the original quoted', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    await seedBoom('i161-quote', ledger);
    const engine = new RecoveringEngine({ verdict: 'interrupted', evidence: { ...evidence, followedByOtherPrompt: true } });
    const { runner } = makeRunner('i161-quote', engine, { ownershipLedger: ledger });
    const out = await runner.resume(BOOM);
    expect(out.status).toBe('completed');
    const boom = engine.sent.find((a) => a.prompt === 'boom');
    expect(boom).toMatchObject({ mode: 'continue', quoteOriginal: true });
  });

  it('an interrupted turn nobody talked after is continued with the plain nudge', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    await seedBoom('i161-plain', ledger);
    const engine = new RecoveringEngine({ verdict: 'interrupted', evidence });
    const { runner } = makeRunner('i161-plain', engine, { ownershipLedger: ledger });
    await runner.resume(BOOM);
    const boom = engine.sent.find((a) => a.prompt === 'boom');
    expect(boom?.mode).toBe('continue');
    expect(boom?.quoteOriginal).toBeUndefined();
  });
});
