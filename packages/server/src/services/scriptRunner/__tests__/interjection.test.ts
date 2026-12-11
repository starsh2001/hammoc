/**
 * Story 59.1 — the runner side of interjections (ISSUE-166 details 1·7·8),
 * before any chat path calls it (59.2):
 *
 *  · a message reaching a conversation while a prompt call is in progress
 *    there — its turn running, or its answer recorded but not yet delivered —
 *    is recorded (interjected-step / answer-invalidated); that answer never
 *    reaches the script, and recovery asks again in the same conversation
 *    (the requery) — after a restart too, and again when the requery itself
 *    is interjected; a conversation the script already moved past is no
 *    interjection;
 *  · a running member stops like a person's pause (a queued self-resume
 *    dropped) and takes the hold; the pause causes decide only whether
 *    dropping an interjection lifts the stop — never an ancestor's halt;
 *  · the hold stops every non-person resume path (adopted runs, run() child
 *    reattach, the awaiting-children cascade) and survives a restart without
 *    touching meta (the auto-resume pause episode);
 *  · a failed record write follows the host write-failure rule.
 *
 * Mock engine with a scripted judgment; requery turns answer with a MARK the
 * test scripts check, so a mixed answer that slipped through would throw.
 */
import { describe, expect, it, vi } from 'vitest';
import { runnerInstanceEpisode } from '../../../utils/runnerEpisode.js';
import { CheckpointStore } from '../checkpointStore.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { interjectionStateOf, runnerFirstPromptOn } from '../hostRunner.js';
import type { CheckpointRecord, EngineSendArgs, EngineTurnResult, RecoveryJudgment, ScriptEngine, TraceSink } from '../types.js';
import { makeRunner, sleep, TEST_PROJECT, turnGate, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

const evidence = { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 };
/** The turn the message reached completed — its (mixed) answer is on disk. */
const MIXED: RecoveryJudgment = { verdict: 'completed', response: 'r(work)#1', evidence };

/** Mock turns, a scripted judgment, and requery (continue) turns that answer
 * `<prompt> requeried MARK`. */
class InterjectEngine extends MockScriptEngine {
  readonly sent: EngineSendArgs[] = [];
  readonly judged: Array<Parameters<ScriptEngine['judge']>[0]> = [];
  judgment: RecoveryJudgment | undefined;
  requeryDelayMs = 0;
  private readonly gates = new Map<string, ReturnType<typeof turnGate>>();
  constructor(opts?: MockEngineOptions) {
    super(opts);
  }
  /** `prompt`'s (non-requery) turns, once accepted, run until the returned opener runs. */
  hold(prompt: string): () => void {
    const gate = turnGate();
    this.gates.set(prompt, gate);
    return gate.open;
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sent.push(args);
    if (args.mode !== 'continue') {
      const result = await super.send(args);
      await this.gates.get(args.prompt)?.wait(args.abortSignal);
      return result;
    }
    this.callCount++;
    const sessionId = args.sessionId!;
    await args.onAccepted?.(sessionId);
    if (this.requeryDelayMs > 0) await sleep(this.requeryDelayMs);
    return { sessionId, response: `${args.prompt} requeried MARK` };
  }
  override async judge(args: Parameters<ScriptEngine['judge']>[0]): Promise<RecoveryJudgment> {
    this.judged.push(args);
    if (!this.judgment) throw new Error('no judgment scripted for this test');
    return this.judgment;
  }
}

/** Throws unless the answer it got is a requery's — a mixed answer delivered fails the run. */
const MARKED = `
  const s = await api.session();
  const a = await s.prompt('work');
  if (!a.endsWith('MARK')) throw new Error('mixed answer delivered: ' + a);
  return a;
`;

const records = (store: CheckpointStore) => store.load();
const ofType = <T extends CheckpointRecord['type']>(store: CheckpointStore, type: T) =>
  records(store).filter((r): r is Extract<CheckpointRecord, { type: T }> => r.type === type);
const sessionAt = (store: CheckpointStore, seq = 0) =>
  ofType(store, 'session-created').find((r) => r.path === 'main' && r.seq === seq)!.sessionId;
const sentFor = (store: CheckpointStore, seq = 0) =>
  ofType(store, 'sent').some((r) => r.path === 'main' && r.seq === seq);
const continuations = (store: CheckpointStore) => ofType(store, 'intent').filter((r) => r.continuation === true);

/** Start MARKED with a slow 'work' turn and interject once it is accepted. */
async function interjectedRun(instanceId: string, engine = new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) })) {
  const { runner, store } = makeRunner(instanceId, engine, { ownershipLedger: new SessionOwnershipLedger() });
  const running = runner.start(MARKED);
  expect(await waitFor(() => sentFor(store))).toBe(true);
  const sid = sessionAt(store);
  const outcome = runner.recordInterjection(sid, 'c1');
  return { runner, store, engine, running, sid, outcome };
}

describe('AC2/AC3/AC8 — an interjected step is never delivered; recovery asks again', () => {
  it('in a running turn: recorded, stopped, held — the resume requeries in the same conversation', { timeout: LONG }, async () => {
    const { runner, store, engine, running, sid, outcome } = await interjectedRun('ij-live');
    expect(outcome).toEqual({
      status: 'recorded',
      steps: [{ path: 'main', seq: 0, record: 'interjected-step' }],
      holdRaisedWhileStopped: false,
    });
    expect(runner.pausePending).toBe(true);
    expect(runner.interjectionHeld).toBe(true);
    expect(ofType(store, 'interjected-step')).toEqual([
      expect.objectContaining({ path: 'main', seq: 0, sessionId: sid, causeId: 'c1' }),
    ]);

    // The turn still completes and is recorded — but the script never gets it.
    expect(await running).toEqual({ status: 'paused' });
    expect(ofType(store, 'completed')).toHaveLength(1);

    engine.judgment = MIXED;
    runner.clearInterjectionHold('human-resume');
    expect(await runner.resume()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(engine.sent.at(-1)).toMatchObject({ mode: 'continue', quoteOriginal: true, sessionId: sid });
    expect(runner.interjectionHeld).toBe(false);
    // AC11: the requery is one more engine send — one intent, one budget unit.
    expect(ofType(store, 'intent')).toHaveLength(2);
    expect(runner.sendsUsed).toBe(2);
  });

  it('after a restart: the hold and the step come back from the checkpoint and the resume requeries', { timeout: LONG }, async () => {
    const { running } = await interjectedRun('ij-restart');
    expect(await running).toEqual({ status: 'paused' });

    const engine = new InterjectEngine();
    engine.judgment = MIXED;
    const { runner } = makeRunner('ij-restart', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect(runner.state).toBe('paused');
    expect(runner.interjectionHeld).toBe(true);
    runner.clearInterjectionHold('human-resume');
    expect(await runner.resume()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(engine.judged).toHaveLength(1);
    expect(engine.sent).toEqual([expect.objectContaining({ mode: 'continue', quoteOriginal: true })]);
  });

  it('a requery that completed but was not delivered is harvested after a restart — not asked again', { timeout: LONG }, async () => {
    const { runner, store, engine, running } = await interjectedRun('ij-harvest');
    expect(await running).toEqual({ status: 'paused' });
    engine.judgment = MIXED;
    engine.requeryDelayMs = 300;
    runner.clearInterjectionHold('human-resume');
    const second = runner.resume();
    expect(await waitFor(() => continuations(store).length === 1)).toBe(true);
    void runner.pause();
    expect(await second).toEqual({ status: 'paused' });

    const engine2 = new InterjectEngine();
    const { runner: restarted } = makeRunner('ij-harvest', engine2, { ownershipLedger: new SessionOwnershipLedger() });
    expect(await restarted.resume()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(engine2.sent).toHaveLength(0);
    expect(engine2.judged).toHaveLength(0);
  });

  it('a requery interjected again is asked again', { timeout: LONG }, async () => {
    const { runner, store, engine, running, sid } = await interjectedRun('ij-twice');
    expect(await running).toEqual({ status: 'paused' });
    engine.judgment = MIXED;
    engine.requeryDelayMs = 300;
    runner.clearInterjectionHold('human-resume');
    const second = runner.resume();
    expect(await waitFor(() => continuations(store).length === 1)).toBe(true);
    expect(runner.recordInterjection(sid, 'c2')).toMatchObject({
      status: 'recorded',
      steps: [{ path: 'main', seq: 0, record: 'interjected-step' }],
    });
    expect(await second).toEqual({ status: 'paused' });

    engine.requeryDelayMs = 0;
    runner.clearInterjectionHold('human-resume');
    expect(await runner.resume()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(engine.sent.filter((s) => s.mode === 'continue')).toHaveLength(2);
    expect(ofType(store, 'interjected-step')).toHaveLength(2);
  });

  it('control: without any interjection the run and its checkpoint are as before', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ respond: () => 'plain MARK' });
    const { runner, store } = makeRunner('ij-control', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect(await runner.start(MARKED)).toEqual({ status: 'completed', value: 'plain MARK' });
    expect(records(store).map((r) => r.type)).toEqual(['source', 'session-created', 'intent', 'sent', 'completed']);
  });
});

describe('AC2/AC3 — a recorded answer not yet delivered is withdrawn (answer-invalidated)', () => {
  const FIRST = `
    const s = await api.session();
    const a = await s.prompt('first');
    if (!a.endsWith('MARK')) throw new Error('mixed answer delivered: ' + a);
    return a;
  `;
  /** 'first' completes, then a pause lands before its answer is delivered. */
  async function pausedWithAnswer(instanceId: string) {
    const engine = new InterjectEngine();
    const { runner, store } = makeRunner(instanceId, engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    expect(await runner.start(FIRST)).toEqual({ status: 'paused' });
    return { runner, store, engine, sid: sessionAt(store) };
  }

  it('on a paused run: withdrawn, the hold rises while stopped, meta untouched; the resume requeries', { timeout: LONG }, async () => {
    const { runner, store, engine, sid } = await pausedWithAnswer('ai-paused');
    const episode = runnerInstanceEpisode(TEST_PROJECT, 'ai-paused');
    expect(runner.recordInterjection(sid, 'c1')).toEqual({
      status: 'recorded',
      steps: [{ path: 'main', seq: 0, record: 'answer-invalidated' }],
      holdRaisedWhileStopped: true,
    });
    expect(runner.state).toBe('paused');
    // A second message: the step is pending again — recorded, the hold already on.
    expect(runner.recordInterjection(sid, 'c2')).toMatchObject({ status: 'recorded', holdRaisedWhileStopped: false });
    runner.clearInterjectionHold('human-resume');
    // AC5: the hold lives in the checkpoint only — the pause episode (meta mtime) never moves.
    expect(runnerInstanceEpisode(TEST_PROJECT, 'ai-paused')).toBe(episode);
    expect(ofType(store, 'interjection-hold').map((r) => [r.on, r.reason])).toEqual([[true, undefined], [false, 'human-resume']]);

    engine.judgment = { verdict: 'completed', response: 'r(first)#1', evidence };
    expect(await runner.resume()).toEqual({ status: 'completed', value: 'first requeried MARK' });
  });

  it('on a run restored after a restart, delivery is judged from the checkpoint', { timeout: LONG }, async () => {
    await pausedWithAnswer('ai-restored');
    const { runner, store } = makeRunner('ai-restored', new InterjectEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(runner.recordInterjection(sessionAt(store), 'c1')).toEqual({
      status: 'recorded',
      steps: [{ path: 'main', seq: 0, record: 'answer-invalidated' }],
      holdRaisedWhileStopped: true,
    });
  });

  it('a conversation the script already moved past is no interjection — live and restored', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const { runner, store } = makeRunner('ai-past', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(`
      const s1 = await api.session(); await s1.prompt('a');
      const s2 = await api.session(); return await s2.prompt('slow');
    `);
    expect(await waitFor(() => sentFor(store, 1))).toBe(true);
    const [s1, s2] = [sessionAt(store, 0), sessionAt(store, 1)];
    expect(runner.recordInterjection(s1, 'c1')).toEqual({ status: 'not-interjection' });
    expect(runner.pausePending).toBe(false);
    expect(runner.interjectionHeld).toBe(false);
    void runner.pause();
    expect(await running).toEqual({ status: 'paused' });

    const { runner: restored } = makeRunner('ai-past', new InterjectEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(restored.recordInterjection(s1, 'c2')).toEqual({ status: 'not-interjection' });
    // The second conversation's answer was held back by the pause — still in progress.
    expect(restored.recordInterjection(s2, 'c3')).toMatchObject({
      status: 'recorded',
      steps: [{ path: 'main', seq: 1, record: 'answer-invalidated' }],
    });
    expect(ofType(store, 'interjected-step')).toHaveLength(0);
  });
});

describe('AC3 — a failed record write follows the host write-failure rule', () => {
  it('running: the interjected-step write fails → error-pause, write-failed', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) });
    const { runner, store } = makeRunner('wf-running', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    const sid = sessionAt(store);
    const append = vi.spyOn(store, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      expect(runner.recordInterjection(sid, 'c1')).toEqual({ status: 'write-failed', failedRecord: 'interjected-step' });
      const out = await running;
      expect(out.status).toBe('error-paused');
      expect(out.status === 'error-paused' ? out.reason : '').toContain('checkpoint write failed (interjected-step)');
    } finally {
      append.mockRestore();
    }
  });

  it('paused: the answer-invalidated write fails → still paused, write-failed naming it, no hold', { timeout: LONG }, async () => {
    const engine = new InterjectEngine();
    const { runner, store } = makeRunner('wf-paused', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    expect(await runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    const sid = sessionAt(store);
    const append = vi.spyOn(store, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      expect(runner.recordInterjection(sid, 'c1')).toEqual({ status: 'write-failed', failedRecord: 'answer-invalidated' });
    } finally {
      append.mockRestore();
    }
    expect(runner.state).toBe('paused');
    expect(runner.interjectionHeld).toBe(false);
  });
});

describe('AC3/AC4 — the stop and its causes', () => {
  it('an interjection after the pause was called off drops the queued self-resume: it lands and stays', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) });
    const { runner, store } = makeRunner('cause-cancel', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    void runner.pause();
    runner.resumeAfterPendingPause();
    expect(runner.resumeQueued).toBe(true);
    runner.recordInterjection(sessionAt(store), 'c1');
    expect(runner.resumeQueued).toBe(false);
    expect(runner.pausePending).toBe(true);
    expect(await running).toEqual({ status: 'paused' });
    await sleep(200);
    expect(runner.state).toBe('paused');
  });

  it('dropping the only cause lifts the stop the way a cancel does — it lands first, then resumes itself', { timeout: LONG }, async () => {
    const { runner, store, engine, running } = await interjectedRun('cause-drop');
    runner.dropInterjectionCause('c1');
    // The request is not withdrawn: no answer may reach the script before it lands.
    expect(runner.resumeQueued).toBe(true);
    expect(runner.pausePending).toBe(false);
    expect(runner.interjectionHeld).toBe(false);
    expect(ofType(store, 'interjection-hold').at(-1)).toMatchObject({ on: false, reason: 'causes-cleared' });
    engine.judgment = MIXED;
    expect(await running).toEqual({ status: 'paused' });
    expect(await runner.waitForEnd()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(runner.events.indexOf('paused')).toBeLessThan(runner.events.indexOf('resume-after-pending-pause'));
  });

  it("a person's pause outlives the dropped interjection", { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) });
    const { runner, store } = makeRunner('cause-user', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    void runner.pause();
    runner.recordInterjection(sessionAt(store), 'c1');
    runner.dropInterjectionCause('c1');
    expect(runner.resumeQueued).toBe(false);
    expect(runner.pausePending).toBe(true);
    expect(await running).toEqual({ status: 'paused' });
    await sleep(200);
    expect(runner.state).toBe('paused');
  });

  it("the interjected member's stop reaches its subtree as an ancestor's pause — the hold stays the member's own", { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'rslow' ? 600 : p === 'kslow' ? 600 : 0) });
    const tree = makeTree({ kid: `const s = await api.session(); return await s.prompt('kslow');` }, engine);
    const src = `api.run('kid', {}); const s = await api.session(); return await s.prompt('rslow');`;
    const root = tree.createRoot(src);
    const rootStore = tree.storeOf(root.descriptor.instanceId);
    void root.runner.start(src);
    const kidId = await tree.onlyChild(root.descriptor.instanceId);
    const kid = tree.runnerOf(kidId);
    expect(await waitFor(() => sentFor(rootStore) && sentFor(tree.storeOf(kidId)))).toBe(true);
    expect(root.runner.recordInterjection(sessionAt(rootStore), 'c1')).toMatchObject({ status: 'recorded' });
    expect(root.runner.pausePending).toBe(true);
    expect(kid.pausePending).toBe(true);
    expect(root.runner.interjectionHeld).toBe(true);
    expect(kid.interjectionHeld).toBe(false);
    expect(await waitFor(() => root.runner.state === 'paused' && kid.state === 'paused')).toBe(true);
    root.runner.abort();
  });

  it("an ancestor's error-pause outlives the member's dropped interjection (ISSUE-166)", { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'p' ? 600 : p === 'kslow' ? 1_500 : 0) });
    const tree = makeTree({ kid: `const s = await api.session(); return await s.prompt('kslow');` }, engine);
    const src = `
      api.run('kid', {});
      const s = await api.session();
      await s.prompt('p');
      throw new Error('root fails');
    `;
    const root = tree.createRoot(src);
    void root.runner.start(src);
    const kidId = await tree.onlyChild(root.descriptor.instanceId);
    const kid = tree.runnerOf(kidId);
    const kidStore = tree.storeOf(kidId);
    expect(await waitFor(() => sentFor(kidStore))).toBe(true);
    kid.recordInterjection(sessionAt(kidStore), 'c1');
    expect(await waitFor(() => root.runner.state === 'error-paused')).toBe(true);
    kid.dropInterjectionCause('c1');
    expect(kid.resumeQueued).toBe(false);
    expect(kid.pausePending).toBe(true);
    expect(await waitFor(() => kid.state === 'paused')).toBe(true);
    await sleep(300);
    expect(kid.state).toBe('paused');
  });
});

/** A registry tree whose children resolve from `scripts`. */
function makeTree(scripts: Record<string, string>, engine: ScriptEngine) {
  const registry = new ScriptRunnerRegistry();
  const shared = { ownershipLedger: new SessionOwnershipLedger(), resolveScript: (name: string) => scripts[name] };
  const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  return {
    createRoot: (source: string) =>
      registry.create({ projectSlug: TEST_PROJECT, source, engine, runnerOptions: { ...shared, childSpawner: spawner } }),
    runnerOf: (id: string) => registry.get(TEST_PROJECT, id)!.runner!,
    storeOf: (id: string) => new CheckpointStore(TEST_PROJECT, id),
    onlyChild: async (parentId: string) => {
      const kids = () => registry.list(TEST_PROJECT).filter((d) => d.parentInstanceId === parentId);
      expect(await waitFor(() => kids().length === 1)).toBe(true);
      return kids()[0].instanceId;
    },
  };
}

describe('AC6 — a held member is skipped by every non-person resume path', () => {
  const KID = `
    const s = await api.session();
    const a = await s.prompt('kid-work');
    if (!a.endsWith('MARK')) throw new Error('mixed answer delivered: ' + a);
    return a;
  `;

  it('a run() child reattached by its parent\'s resume stays stopped; the parent waits; a person resumes it', { timeout: LONG }, async () => {
    const engine = new InterjectEngine();
    const openKid = engine.hold('kid-work');
    const tree = makeTree({ kid: KID }, engine);
    const src = `return await api.run('kid', {});`;
    const root = tree.createRoot(src);
    const done = root.runner.start(src);
    const kidId = await tree.onlyChild(root.descriptor.instanceId);
    const kid = tree.runnerOf(kidId);
    expect(await waitFor(() => sentFor(tree.storeOf(kidId)))).toBe(true);
    kid.recordInterjection(sessionAt(tree.storeOf(kidId)), 'c1');
    void root.runner.pause();
    openKid();
    expect(await done).toEqual({ status: 'paused' });
    expect(await waitFor(() => kid.state === 'paused')).toBe(true);

    const resumed = root.runner.resume();
    expect(await waitFor(() => root.runner.events.includes(`resume-skipped-interjection-hold ${kidId}`))).toBe(true);
    await sleep(300);
    expect(kid.state).toBe('paused');
    expect(root.runner.state).toBe('running');

    engine.judgment = { verdict: 'completed', response: 'r(kid-work)#1', evidence };
    kid.clearInterjectionHold('human-resume');
    void kid.resume();
    expect(await resumed).toEqual({ status: 'completed', value: 'kid-work requeried MARK' });
  });

  it('the awaiting-children cascade skips it — running with its pause pending, and paused', { timeout: LONG }, async () => {
    const engine = new InterjectEngine();
    const openKid = engine.hold('kid-work');
    const tree = makeTree({ kid: KID }, engine);
    const src = `api.run('kid', {}); return 'body-done';`;
    const root = tree.createRoot(src);
    void root.runner.start(src);
    const kidId = await tree.onlyChild(root.descriptor.instanceId);
    const kid = tree.runnerOf(kidId);
    expect(await waitFor(() => sentFor(tree.storeOf(kidId)) && root.runner.state === 'awaiting-children')).toBe(true);
    kid.recordInterjection(sessionAt(tree.storeOf(kidId)), 'c1');

    void root.runner.resume();
    expect(kid.resumeQueued).toBe(false);
    openKid();
    expect(await waitFor(() => kid.state === 'paused')).toBe(true);
    void root.runner.resume();
    await sleep(300);
    expect(kid.state).toBe('paused');
    expect(root.runner.events.filter((e) => e === `resume-skipped-interjection-hold ${kidId}`)).toHaveLength(2);
    expect(root.runner.state).toBe('awaiting-children');

    engine.judgment = { verdict: 'completed', response: 'r(kid-work)#1', evidence };
    kid.clearInterjectionHold('human-resume');
    void kid.resume();
    expect(await root.runner.waitForEnd()).toEqual({ status: 'completed', value: 'body-done' });
  });

  it("a run born in a held conversation is skipped by the root's resume", { timeout: LONG }, async () => {
    const engine = new InterjectEngine();
    const openRoot = engine.hold('root-hold');
    const openKid = engine.hold('kid-work');
    const tree = makeTree({}, engine);
    const src = `const s = await api.session(); await s.prompt('root-hold'); return 'root-done';`;
    const root = tree.createRoot(src);
    void root.runner.start(src);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const { instanceId: kidId, runner: kid } = root.runner.adoptChild({
      source: KID,
      label: 'side',
      originSessionId: root.runner.ownedSessionIds()[0],
      originDepth: 0,
    });
    expect(await waitFor(() => sentFor(tree.storeOf(kidId)))).toBe(true);
    kid.recordInterjection(sessionAt(tree.storeOf(kidId)), 'c1');
    void root.runner.pause();
    openRoot();
    openKid();
    expect(await waitFor(() => root.runner.state === 'paused' && kid.state === 'paused')).toBe(true);

    void root.runner.resume();
    expect(await waitFor(() => root.runner.state === 'awaiting-children')).toBe(true);
    expect(root.runner.events).toContain(`resume-skipped-interjection-hold ${kidId}`);
    expect(kid.state).toBe('paused');

    engine.judgment = { verdict: 'completed', response: 'r(kid-work)#1', evidence };
    kid.clearInterjectionHold('human-resume');
    void kid.resume();
    expect(await root.runner.waitForEnd()).toEqual({ status: 'completed', value: 'root-done' });
  });
});

describe('AC9/AC10 — evidence from the transcript when no record says so', () => {
  /** 'boom' is accepted, then fails uncaught — an unfinished call, no interjection record. */
  async function unfinishedBoom(instanceId: string, judgment: RecoveryJudgment, release = false) {
    const seedEngine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const ledger = new SessionOwnershipLedger();
    const { runner: seed, store } = makeRunner(instanceId, seedEngine, { ownershipLedger: ledger });
    expect((await seed.start(`const s = await api.session(); await s.prompt('warm'); return await s.prompt('boom');`)).status)
      .toBe('error-paused');
    const engine = new InterjectEngine();
    engine.judgment = judgment;
    const { runner } = makeRunner(instanceId, engine, { ownershipLedger: ledger });
    if (release) runner.releaseSession(sessionAt(store));
    return { runner, engine, store };
  }
  const CAUGHT = `
    const s = await api.session();
    await s.prompt('warm');
    try { return await s.prompt('boom'); } catch (e) { return e.code; }
  `;

  it('a completed turn followed by someone else\'s message is asked again', { timeout: LONG }, async () => {
    const { runner, engine } = await unfinishedBoom('fb-after', {
      verdict: 'completed',
      response: 'stale',
      evidence: { ...evidence, interjectedAfter: true },
    });
    expect(await runner.resume(CAUGHT)).toEqual({ status: 'completed', value: 'boom requeried MARK' });
    expect(engine.sent).toEqual([expect.objectContaining({ mode: 'continue', quoteOriginal: true })]);
  });

  it('control: no such message — the completed answer is harvested', { timeout: LONG }, async () => {
    const { runner, engine } = await unfinishedBoom('fb-none', { verdict: 'completed', response: 'harvested', evidence });
    expect(await runner.resume(CAUGHT)).toEqual({ status: 'completed', value: 'harvested' });
    expect(engine.sent).toHaveLength(0);
  });

  it('released session: harvested when nothing reached the turn or only after it ended', { timeout: LONG }, async () => {
    const plain = await unfinishedBoom('rel-plain', { verdict: 'completed', response: 'kept', evidence }, true);
    expect(await plain.runner.resume(CAUGHT)).toEqual({ status: 'completed', value: 'kept' });
    const after = await unfinishedBoom(
      'rel-after',
      { verdict: 'completed', response: 'kept too', evidence: { ...evidence, interjectedAfter: true } },
      true,
    );
    expect(await after.runner.resume(CAUGHT)).toEqual({ status: 'completed', value: 'kept too' });
    expect(after.engine.sent).toHaveLength(0);
  });

  it('released session: SESSION_RELEASED when a message reached the turn — absorbed in it, or on record', { timeout: LONG }, async () => {
    const inTurn = await unfinishedBoom(
      'rel-in',
      { verdict: 'completed', response: 'mixed', evidence: { ...evidence, interjectedAfter: true, interjectedInTurn: true } },
      true,
    );
    expect(await inTurn.runner.resume(CAUGHT)).toEqual({ status: 'completed', value: 'SCRIPT_RUNNER_SESSION_RELEASED' });

    const recorded = await unfinishedBoom('rel-rec', { verdict: 'completed', response: 'mixed', evidence });
    expect(recorded.runner.recordInterjection(sessionAt(recorded.store), 'c1')).toMatchObject({
      status: 'recorded',
      steps: [{ path: 'main', seq: 1, record: 'interjected-step' }],
    });
    recorded.runner.releaseSession(sessionAt(recorded.store));
    recorded.runner.clearInterjectionHold('human-resume');
    expect(await recorded.runner.resume(CAUGHT)).toEqual({ status: 'completed', value: 'SCRIPT_RUNNER_SESSION_RELEASED' });
    expect(recorded.engine.sent).toHaveLength(0);
  });
});

describe('Story 59.2 AC9 — stopping an interjected step from its conversation', () => {
  /** 'work' is accepted, then — once `stop()` is called — fails the way the
   * product engine fails a turn the conversation's Stop ended. */
  class StoppableEngine extends InterjectEngine {
    private release: (() => void) | undefined;
    stop(): void {
      this.release?.();
    }
    override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
      if (args.mode === 'continue' || args.prompt !== 'work') return super.send(args);
      this.sent.push(args);
      this.callCount++;
      const sessionId = args.sessionId ?? `sess-${this.callCount}`;
      await args.onAccepted?.(sessionId);
      await new Promise<void>((resolve) => { this.release = resolve; });
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.TURN_STOPPED, `runner turn on session ${sessionId} was stopped from its conversation`);
    }
  }

  it('the stop never reaches the script: the step lands paused, and the resume asks again', { timeout: LONG }, async () => {
    const engine = new StoppableEngine();
    const { runner, store } = makeRunner('ij-stop', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    expect(runner.recordInterjection(sessionAt(store), 'c1')).toMatchObject({ status: 'recorded' });
    engine.stop();
    expect(await running).toEqual({ status: 'paused' });
    expect(ofType(store, 'call-failed')).toHaveLength(0);
    expect(runner.interjectionHeld).toBe(true);

    engine.judgment = { verdict: 'interrupted', evidence };
    runner.clearInterjectionHold('human-resume');
    expect(await runner.resume()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(engine.sent.at(-1)).toMatchObject({ mode: 'continue', sessionId: sessionAt(store) });
  });

  it('control: a stop of a step nobody interjected still reaches the script as TURN_STOPPED', { timeout: LONG }, async () => {
    const engine = new StoppableEngine();
    const { runner, store } = makeRunner('ij-stop-plain', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(`
      const s = await api.session();
      try { return await s.prompt('work'); } catch (e) { return e.code; }
    `);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    engine.stop();
    expect(await running).toEqual({ status: 'completed', value: SCRIPT_RUNNER_ERRORS.TURN_STOPPED });
  });
});

describe('Story 59.3 AC1/AC2 — the recorded source and the cause a held run shows', () => {
  it('the source rides the record; absent it reads as a person, queued', { timeout: LONG }, async () => {
    const { runner, store, running, sid } = await interjectedRun('src-default');
    expect(ofType(store, 'interjected-step')[0].source).toEqual({ by: 'person', via: 'queued' });
    // The record that raised the hold precedes the hold-on record — still the cause.
    expect(records(store).map((r) => r.type).slice(-2)).toEqual(['interjected-step', 'interjection-hold']);
    expect(runner.interjectionCause).toEqual({ sessionId: sid, source: { by: 'person', via: 'queued' }, causeIds: ['c1'] });
    expect(await running).toEqual({ status: 'paused' });
  });

  it('the latest interjection wins — a steer, then a queued send', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) });
    const { runner, store } = makeRunner('src-latest', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    const sid = sessionAt(store);
    runner.recordInterjection(sid, 'c1', { by: 'person', via: 'direct' });
    expect(runner.interjectionCause?.source).toEqual({ by: 'person', via: 'direct' });
    runner.recordInterjection(sid, 'c2', { by: 'person', via: 'queued' });
    expect(runner.interjectionCause?.source).toEqual({ by: 'person', via: 'queued' });
    expect(await running).toEqual({ status: 'paused' });
    // Restored from the checkpoint: the same cause.
    const { runner: restored } = makeRunner('src-latest', new InterjectEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(restored.interjectionCause).toEqual({ sessionId: sid, source: { by: 'person', via: 'queued' }, causeIds: ['c1', 'c2'] });
  });

  it('the hold switched off hides the cause; raised again, only records after the switch-off count', { timeout: LONG }, async () => {
    const engine = new InterjectEngine();
    const { runner, store } = makeRunner('src-span', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    expect(await runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    const sid = sessionAt(store);
    runner.recordInterjection(sid, 'c1', { by: 'agent', via: 'queued', callerSessionId: 'caller-1' });
    expect(runner.interjectionCause).toEqual({ sessionId: sid, source: { by: 'agent', via: 'queued', callerSessionId: 'caller-1' }, causeIds: ['c1'] });
    runner.clearInterjectionHold('human-resume');
    expect(runner.interjectionCause).toBeUndefined();
    // The step is pending again (withdrawn) — a new message raises the hold anew.
    expect(runner.recordInterjection(sid, 'c2', { by: 'person', via: 'direct' })).toMatchObject({ status: 'recorded' });
    // Only the messages since the switch-off are what the hold waits on (RU-15.2 v2 #25).
    expect(runner.interjectionCause).toEqual({ sessionId: sid, source: { by: 'person', via: 'direct' }, causeIds: ['c2'] });
    const { runner: restored } = makeRunner('src-span', new InterjectEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(restored.interjectionCause).toEqual({ sessionId: sid, source: { by: 'person', via: 'direct' }, causeIds: ['c2'] });
  });

  it('records written before 59.3 (no source) read as "no cause information"; a hold with no record has no cause', () => {
    const base = { path: 'main', seq: 0, sessionId: 's-old', causeId: 'c', recordedAt: '2026-10-01T00:00:00.000Z' };
    const hold = (on: boolean): CheckpointRecord => ({ type: 'interjection-hold', on, recordedAt: base.recordedAt });
    expect(interjectionStateOf([{ type: 'answer-invalidated', ...base }, hold(true)])).toEqual({
      held: true,
      cause: { sessionId: 's-old', causeIds: ['c'] },
    });
    expect(interjectionStateOf([{ type: 'interjected-step', ...base }, hold(true), hold(false)])).toEqual({ held: false });
    expect(interjectionStateOf([{ type: 'interjected-step', ...base }, hold(true), hold(false), hold(true)])).toEqual({ held: true });
    expect(interjectionStateOf([])).toEqual({ held: false });
  });

  // RU-15.2 v2 #25: a queued message is recorded again when it leaves the queue
  // (the drain's second judgement) — the hold names every message it waits on,
  // each once, the latest last; a switch-off forgets them.
  it('the cause ids: every message since the hold went on, each once, latest last; cleared by a switch-off', () => {
    const at = '2026-11-23T00:00:00.000Z';
    const step = (causeId: string): CheckpointRecord =>
      ({ type: 'interjected-step', path: 'main', seq: 0, sessionId: 's1', causeId, recordedAt: at, source: { by: 'person', via: 'queued' } });
    const hold = (on: boolean): CheckpointRecord => ({ type: 'interjection-hold', on, recordedAt: at });
    expect(interjectionStateOf([step('q-a'), hold(true), step('q-b'), step('q-a')]).cause?.causeIds).toEqual(['q-b', 'q-a']);
    expect(interjectionStateOf([step('q-a'), hold(true), hold(false), step('q-c'), hold(true)]).cause?.causeIds).toEqual(['q-c']);
  });
});

describe('Story 59.3 — the first prompt a run sent into a conversation (its title before the index has it)', () => {
  it('a new session: the intent has no id yet — the sent record of the same call names it; a loaded one names it on the intent', () => {
    const at = '2026-10-12T00:00:00.000Z';
    const records: CheckpointRecord[] = [
      { type: 'intent', path: 'main', seq: 0, sessionId: null, prompt: 'first ask', promptUuid: 'u0', recordedAt: at } as CheckpointRecord,
      { type: 'sent', path: 'main', seq: 0, sessionId: 's-new', promptUuid: 'u0', recordedAt: at } as CheckpointRecord,
      { type: 'intent', path: 'main', seq: 1, sessionId: 's-new', prompt: 'second ask', promptUuid: 'u1', recordedAt: at } as CheckpointRecord,
      { type: 'intent', path: 'main', seq: 2, sessionId: 's-old', prompt: 'loaded ask', promptUuid: 'u2', recordedAt: at } as CheckpointRecord,
    ];
    expect(runnerFirstPromptOn(records, 's-new')).toBe('first ask');
    expect(runnerFirstPromptOn(records, 's-old')).toBe('loaded ask');
    expect(runnerFirstPromptOn(records, 's-none')).toBeUndefined();
  });

  it('on a real run: the interjected first turn of a new conversation', { timeout: LONG }, async () => {
    const { store, running, sid } = await interjectedRun('fp-live');
    expect(runnerFirstPromptOn(store.load(), sid)).toBe('work');
    expect(await running).toEqual({ status: 'paused' });
  });
});

describe('Story 59.3 AC7 — the "stopped by an interjection" notice, once per hold span', () => {
  const sinkWith = (interjectionStop: () => void): TraceSink => ({
    session: () => {},
    call: () => {},
    callResend: () => {},
    childSpawn: () => {},
    sessionSaved: () => {},
    log: () => {},
    generation: () => {},
    scriptEnded: () => {},
    interjectionStop,
  });
  const slowWork = () => new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) });

  it('a held pause landing: once — a second message in the same span adds none', { timeout: LONG }, async () => {
    const stop = vi.fn();
    const { runner, store } = makeRunner('nt-land', slowWork(), { ownershipLedger: new SessionOwnershipLedger(), traceSink: sinkWith(stop) });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    runner.recordInterjection(sessionAt(store), 'c1');
    runner.recordInterjection(sessionAt(store), 'c2');
    expect(stop).not.toHaveBeenCalled();
    expect(await running).toEqual({ status: 'paused' });
    expect(stop).toHaveBeenCalledTimes(1);
    // Already stopped, hold already on: the same stop.
    runner.recordInterjection(sessionAt(store), 'c3');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a held run error-pausing: once', { timeout: LONG }, async () => {
    const stop = vi.fn();
    const { runner, store } = makeRunner('nt-error', slowWork(), { ownershipLedger: new SessionOwnershipLedger(), traceSink: sinkWith(stop) });
    const running = runner.start(MARKED);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    runner.recordInterjection(sessionAt(store), 'c1');
    const append = vi.spyOn(store, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      expect((await running).status).toBe('error-paused');
    } finally {
      append.mockRestore();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a stopped run whose step is withdrawn: once; a new span after a person resumes notifies again', { timeout: LONG }, async () => {
    const stop = vi.fn();
    const { runner, store } = makeRunner('nt-stopped', new InterjectEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
      traceSink: sinkWith(stop),
    });
    expect(await runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    const sid = sessionAt(store);
    expect(stop).not.toHaveBeenCalled(); // a person's pause is no interjection stop
    runner.recordInterjection(sid, 'c1');
    expect(stop).toHaveBeenCalledTimes(1);
    runner.recordInterjection(sid, 'c2');
    expect(stop).toHaveBeenCalledTimes(1);
    runner.clearInterjectionHold('human-resume');
    runner.recordInterjection(sid, 'c3');
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('a running run with no turn in flight lands at once — notified once, not twice', { timeout: LONG }, async () => {
    const stop = vi.fn();
    const { runner, store } = makeRunner('nt-sync', new InterjectEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    expect(await runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    const sid = sessionAt(store);
    // A fresh generation (restored) resumes; before its replay reaches the
    // call, the recorded answer is still undelivered and no turn is in flight.
    const { runner: restored } = makeRunner('nt-sync', new InterjectEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: sinkWith(stop),
    });
    const resumed = restored.resume();
    expect(await waitFor(() => restored.state === 'running')).toBe(true);
    expect(restored.recordInterjection(sid, 'c1')).toMatchObject({ status: 'recorded', holdRaisedWhileStopped: true });
    expect(restored.state).toBe('paused');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await resumed).toEqual({ status: 'paused' });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('no notice: the only cause dropped (it resumes itself), a person calling the pause off, a pause with no hold', { timeout: LONG }, async () => {
    const stop = vi.fn();
    const dropEngine = slowWork();
    dropEngine.judgment = MIXED;
    const dropped = makeRunner('nt-drop', dropEngine, { ownershipLedger: new SessionOwnershipLedger(), traceSink: sinkWith(stop) });
    void dropped.runner.start(MARKED);
    expect(await waitFor(() => sentFor(dropped.store))).toBe(true);
    dropped.runner.recordInterjection(sessionAt(dropped.store), 'c1');
    dropped.runner.dropInterjectionCause('c1');

    const cancelEngine = slowWork();
    cancelEngine.judgment = MIXED;
    const cancelled = makeRunner('nt-cancel', cancelEngine, { ownershipLedger: new SessionOwnershipLedger(), traceSink: sinkWith(stop) });
    void cancelled.runner.start(MARKED);
    expect(await waitFor(() => sentFor(cancelled.store))).toBe(true);
    cancelled.runner.recordInterjection(sessionAt(cancelled.store), 'c1');
    cancelled.runner.clearInterjectionHold('human-cancel-pause');
    cancelled.runner.resumeAfterPendingPause();

    const plain = makeRunner('nt-plain', new InterjectEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
      traceSink: sinkWith(stop),
    });
    expect(await plain.runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    expect(await dropped.runner.waitForEnd()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(await cancelled.runner.waitForEnd()).toEqual({ status: 'completed', value: 'work requeried MARK' });
    expect(stop).not.toHaveBeenCalled();
  });

  it('a run restored after a restart is not announced again', { timeout: LONG }, async () => {
    const { running, sid } = await interjectedRun('nt-restored');
    expect(await running).toEqual({ status: 'paused' });
    const stop = vi.fn();
    const { runner } = makeRunner('nt-restored', new InterjectEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: sinkWith(stop),
    });
    expect(runner.interjectionHeld).toBe(true);
    runner.recordInterjection(sid, 'c2');
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('Story 60.2 — consent before interrupting, and the read-only twin of the record condition', () => {
  it('requireConsent on a running step: refused with nothing recorded, no pause, no hold', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'work' ? 400 : 0) });
    const { runner, store } = makeRunner('consent-live', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(`const s = await api.session(); return await s.prompt('work');`);
    expect(await waitFor(() => sentFor(store))).toBe(true);
    const sid = sessionAt(store);
    expect(runner.stepInProgressOn(sid)).toBe(true);
    expect(runner.recordInterjection(sid, 'c1', undefined, { requireConsent: true })).toEqual({
      status: 'consent-required',
      steps: [{ path: 'main', seq: 0, record: 'interjected-step' }],
      running: true,
    });
    expect(ofType(store, 'interjected-step')).toHaveLength(0);
    expect(ofType(store, 'interjection-hold')).toHaveLength(0);
    expect(runner.pausePending).toBe(false);
    expect(runner.interjectionHeld).toBe(false);
    // The run goes on untouched — the first answer reaches the script, no requery.
    expect(await running).toMatchObject({ status: 'completed' });
    expect(engine.sent.filter((a) => a.mode === 'continue')).toHaveLength(0);
  });

  it('requireConsent on a stopped run with an undelivered answer: refused, running=false, answer stays valid', { timeout: LONG }, async () => {
    const engine = new InterjectEngine();
    const { runner, store } = makeRunner('consent-paused', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    expect(await runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    const sid = sessionAt(store);
    expect(runner.stepInProgressOn(sid)).toBe(true);
    expect(runner.recordInterjection(sid, 'c1', undefined, { requireConsent: true })).toMatchObject({
      status: 'consent-required',
      running: false,
    });
    expect(ofType(store, 'answer-invalidated')).toHaveLength(0);
    expect(runner.interjectionHeld).toBe(false);
    // Without the option it is the Epic 59 record, unchanged.
    expect(runner.recordInterjection(sid, 'c2')).toMatchObject({ status: 'recorded', holdRaisedWhileStopped: true });
  });

  it('a restored run judges the same from the checkpoint', { timeout: LONG }, async () => {
    const first = makeRunner('consent-restored', new InterjectEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    expect(await first.runner.start(`const s = await api.session(); return await s.prompt('first');`)).toEqual({ status: 'paused' });
    const { runner, store } = makeRunner('consent-restored', new InterjectEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(runner.stepInProgressOn(sessionAt(store))).toBe(true);
    expect(runner.recordInterjection(sessionAt(store), 'c1', undefined, { requireConsent: true })).toMatchObject({ status: 'consent-required' });
  });

  it('no step there: requireConsent is no interjection; a moved-past or ended run reads false', { timeout: LONG }, async () => {
    const engine = new InterjectEngine({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const { runner, store } = makeRunner('consent-past', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const running = runner.start(`
      const s1 = await api.session(); await s1.prompt('a');
      const s2 = await api.session(); return await s2.prompt('slow');
    `);
    expect(await waitFor(() => sentFor(store, 1))).toBe(true);
    const s1 = sessionAt(store, 0);
    expect(runner.stepInProgressOn(s1)).toBe(false);
    expect(runner.recordInterjection(s1, 'c1', undefined, { requireConsent: true })).toEqual({ status: 'not-interjection' });
    expect(await running).toMatchObject({ status: 'completed' });
    expect(runner.stepInProgressOn(sessionAt(store, 1))).toBe(false);
  });
});
