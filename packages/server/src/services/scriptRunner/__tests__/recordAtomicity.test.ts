/**
 * Story 52.5, Task 5 — record-atomicity suite (52.1/52.2/52.3 QA handovers).
 *
 * ⑴ meta.json atomic write: writes go temp+rename, so no `.tmp` residue in
 *    normal operation and a torn meta can only come from OUTSIDE the writer.
 * ⑵ restore per-instance failure isolation: one torn meta surfaces as a
 *    visible failure (reason kept) while every other instance restores.
 * ⑶ complete() single write: state 'completed' and finalValue land in ONE
 *    meta write — no death window that leaves completed-without-value; a
 *    reattached parent-side wait harvests the persisted value.
 * ⑷ unowned-load synchronous claim: two concurrent loads of the same unowned
 *    session can never silently double-acquire — exactly one wins, the other
 *    fails with the defined SESSION_OWNED error.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

const QUICK_SRC = `
  const s = await api.session();
  const r = await s.prompt('quick');
  return r;
`;

describe('Task 5.1 — meta.json 원자 쓰기', () => {
  it('updateState merges a patch into ONE write and leaves no temp residue', async () => {
    const store = new CheckpointStore(TEST_PROJECT, 'atomic-meta');
    store.init({
      scriptName: null,
      displayName: 'ad-hoc #1',
      createdAt: new Date().toISOString(),
      state: 'created',
      initialSource: 'x',
    });
    store.updateState('completed', undefined, { finalValue: { answer: 42 } });
    const meta = store.readMeta()!;
    expect(meta.state).toBe('completed');
    expect(meta.finalValue).toEqual({ answer: 42 });
    expect(existsSync(`${store.metaPath}.tmp`)).toBe(false);
    // The write is well-formed JSON end to end (rename replaced it whole).
    expect(() => JSON.parse(readFileSync(store.metaPath, 'utf8'))).not.toThrow();
  });
});

describe('Task 5.2 — restore 인스턴스별 실패 격리', () => {
  it('one torn meta surfaces as a per-instance failure; the rest of the project restores', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const healthy = registry.create({
      projectSlug: TEST_PROJECT,
      source: QUICK_SRC,
      engine: new MockScriptEngine(),
      scriptName: 'healthy',
      runnerOptions: { ownershipLedger: new SessionOwnershipLedger() },
    });
    const doomed = registry.create({
      projectSlug: TEST_PROJECT,
      source: QUICK_SRC,
      engine: new MockScriptEngine(),
      scriptName: 'doomed',
      runnerOptions: { ownershipLedger: new SessionOwnershipLedger() },
    });
    expect((await healthy.runner.start(QUICK_SRC)).status).toBe('completed');
    expect((await doomed.runner.start(QUICK_SRC)).status).toBe('completed');

    // Tear the doomed instance's meta the way a mid-write hard kill USED to
    // (pre-atomic-write) — truncated JSON.
    const doomedStore = new CheckpointStore(TEST_PROJECT, doomed.descriptor.instanceId);
    writeFileSync(doomedStore.metaPath, '{"formatVersion":1,"instan', 'utf8');

    const registry2 = new ScriptRunnerRegistry();
    const restored = registry2.restore(TEST_PROJECT);
    expect(restored.some((d) => d.instanceId === healthy.descriptor.instanceId)).toBe(true);
    expect(restored.some((d) => d.instanceId === doomed.descriptor.instanceId)).toBe(false);
    const failures = registry2.restoreFailures(TEST_PROJECT);
    expect(failures).toHaveLength(1);
    expect(failures[0].instanceId).toBe(doomed.descriptor.instanceId);
    expect(failures[0].reason).toContain('meta.json');

    // A torn stranger must not block creating NEW instances either (naming walk).
    const another = registry2.create({
      projectSlug: TEST_PROJECT,
      source: QUICK_SRC,
      engine: new MockScriptEngine(),
      scriptName: 'healthy',
    });
    expect(another.descriptor.displayName).toBe('healthy #2');
  });
});

describe('Task 5.3 — complete() 단일 쓰기: completed 와 finalValue 는 함께 착지한다', () => {
  it('a completed instance persists state + finalValue in the same meta, harvestable after reattach', { timeout: LONG }, async () => {
    const { runner } = makeRunner('single-write', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(QUICK_SRC);
    expect(out.status).toBe('completed');

    const meta = new CheckpointStore(TEST_PROJECT, 'single-write').readMeta()!;
    expect(meta.state).toBe('completed');
    expect(meta.finalValue).toBe('r(quick)#1'); // the value rode the SAME write as the state

    // Reattach (fresh runner over the same checkpoint — the parent-side
    // harvest path of 52.3): the persisted value is served, engine untouched.
    const engine2 = new MockScriptEngine();
    const { runner: reattached } = makeRunner('single-write', engine2, {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    expect(reattached.state).toBe('completed');
    await expect(reattached.waitForEnd()).resolves.toEqual({ status: 'completed', value: 'r(quick)#1' });
    expect(engine2.callCount).toBe(0);
  });
});

describe('Task 5.4 — 무소속 로드 획득의 동기 선점', () => {
  it('two loads parked on the same draining session wake in one tick: exactly one acquires, the other fails loudly', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const RACE_SRC = `
      try {
        const s = await api.session({ id: 'ext-race' });
        await s.prompt('claimed');
        return 'won';
      } catch (e) { return e.code; }
    `;
    // A person's turn is in flight on the unowned session behind an explicit
    // gate (registered the way the server registers every real stream), so
    // BOTH loads provably park in waitForIdle FIRST and then wake in the SAME
    // settlement tick — exactly the await window the old code left between
    // the boundary judgment and own() (52.2 QA observation). The synchronous
    // claim closes it: the second waker hits isOwned() in the same
    // continuation chain and fails.
    let releaseManual!: () => void;
    const gate = new Promise<void>((resolve) => (releaseManual = resolve));
    ledger.noteTurn('ext-race', gate);

    const { runner: a } = makeRunner('race-a', new MockScriptEngine(), { ownershipLedger: ledger });
    const { runner: b } = makeRunner('race-b', new MockScriptEngine(), { ownershipLedger: ledger });
    const runA = a.start(RACE_SRC);
    const runB = b.start(RACE_SRC);
    // Both loads are parked in the drain before the turn is allowed to settle.
    expect(
      await waitFor(
        () =>
          a.events.includes('session-load-waiting ext-race') &&
          b.events.includes('session-load-waiting ext-race'),
      ),
    ).toBe(true);
    releaseManual();
    const [outA, outB] = await Promise.all([runA, runB]);

    expect(outA.status).toBe('completed');
    expect(outB.status).toBe('completed');
    const values = [
      outA.status === 'completed' ? outA.value : null,
      outB.status === 'completed' ? outB.value : null,
    ];
    expect(values).toContain('won');
    expect(values).toContain('SCRIPT_RUNNER_SESSION_OWNED'); // never a silent double acquisition
    expect(await waitFor(() => !ledger.isOwned('ext-race'))).toBe(true); // winner ended → batch release
  });
});
