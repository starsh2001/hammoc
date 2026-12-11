/**
 * Story 54.4 — availability readout and fail-closed refusal (AC4/AC5, Tasks
 * 5.2–5.4, 5.7; SM Decision 7).
 *
 * "Unavailable" is injected by pointing the readout's probe at a module name
 * that does not resolve — a REAL load failure through the same judgment,
 * nothing uninstalled. Every refused path must leave the instance exactly as
 * it was: no state transition, no checkpoint record, no error-pause history.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { dryRunScript } from '../dryRun.js';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import {
  getScriptIsolationStatus,
  resetScriptIsolationStatusForTests,
} from '../isolationAvailability.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;
const MISSING = 'isolated-vm-not-installed-54-4';
const UNAVAILABLE = SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE;

afterEach(() => {
  resetScriptIsolationStatusForTests();
});

describe('Task 5.2 — the availability readout', () => {
  it('reports the runtime when isolated-vm and esbuild load in the container\'s conditions', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests();
    const status = await getScriptIsolationStatus();
    expect(status.available).toBe(true);
    expect(status.runtime).toMatch(/^isolated-vm \S+ \+ esbuild \S+ \(Node v\d+/);
    expect(status.reason).toBeUndefined();
  });

  it('reports a readable reason when a module cannot load — and caches the judgment', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    const status = await getScriptIsolationStatus();
    expect(status.available).toBe(false);
    expect(status.reason).toContain(`load ${MISSING} failed`);
    expect(await getScriptIsolationStatus()).toBe(status);
  });

  it('names the lowering transform when only esbuild is missing', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ esbuild: 'esbuild-not-installed-54-4' });
    const status = await getScriptIsolationStatus();
    expect(status.available).toBe(false);
    expect(status.reason).toContain('load esbuild-not-installed-54-4 failed');
  });
});

describe('RU-14.2 v2 #4 — the probe never blocks the server\'s event loop', () => {
  it('timers keep firing while the probe runs, and asks during it share the one probe', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: './__tests__/fixtures/slowIsolatedVm.cjs' });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    try {
      const pending = getScriptIsolationStatus();
      expect(getScriptIsolationStatus()).toBe(pending);
      const status = await pending;
      expect(status.available).toBe(true);
      // Pre-fix the probe was a synchronous child: the ask returned only
      // after the ~1.5 s load, with not one timer tick in between.
      expect(ticks).toBeGreaterThan(10);
    } finally {
      clearInterval(timer);
    }
  });

  it('a start asked before any verdict waits for the probe; its refusal is a rejection that leaves the instance created', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    const { store, runner } = makeRunner('iso-start-unsettled', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    const started = runner.start('return 1;');
    expect(runner.state).toBe('created');
    await expect(started).rejects.toMatchObject({ code: UNAVAILABLE });
    expect(runner.state).toBe('created');
    expect(store.readMeta()?.state).toBe('created');
    expect(store.load()).toEqual([]);
  });

  it('a start asked before any verdict runs once the probe says available', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests();
    const { runner } = makeRunner('iso-start-unsettled-ok', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(await runner.start('return 7;')).toEqual({ status: 'completed', value: 7 });
  });
});

describe('Task 5.3/5.7 — refusal at the launch chokepoint leaves no trace', () => {
  it('start is refused with the defined code; the instance stays created with zero records', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    // A settled verdict (product launch entries await it first) refuses
    // synchronously, before any state write.
    await getScriptIsolationStatus();
    const { store, runner } = makeRunner('iso-start', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect(() => runner.start('return 1;')).toThrow(expect.objectContaining({ code: UNAVAILABLE }));
    expect(runner.state).toBe('created');
    expect(store.readMeta()?.state).toBe('created');
    expect(store.readMeta()?.stateReason).toBeUndefined();
    expect(store.load()).toEqual([]);
  });

  it('resume of a paused instance is refused; state and checkpoint are untouched and it resumes once isolation is back', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('iso-resume', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const src = `const s = await api.session(); const a = await s.prompt('one'); const b = await s.prompt('two'); return a + b;`;
    expect((await runner.start(src)).status).toBe('paused');
    const before = store.load();

    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    await expect(runner.resume()).rejects.toMatchObject({ code: UNAVAILABLE });
    expect(runner.state).toBe('paused');
    expect(store.readMeta()?.state).toBe('paused');
    expect(store.load()).toEqual(before);

    resetScriptIsolationStatusForTests();
    const out = await runner.resume();
    expect(out).toEqual({ status: 'completed', value: 'r(one)#1r(two)#2' });
  });

  it('resume of an error-paused instance is refused the same way', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('iso-resume-err', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(`throw new Error('stop');`)).status).toBe('error-paused');
    const before = store.load();
    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    await expect(runner.resume('return 1;')).rejects.toMatchObject({ code: UNAVAILABLE });
    expect(runner.state).toBe('error-paused');
    expect(store.readMeta()?.stateReason).toBe('stop');
    expect(store.load()).toEqual(before);
  });

  it('a dry run is refused with the defined code', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    await expect(dryRunScript('return 1;')).rejects.toMatchObject({ code: UNAVAILABLE });
  });
});

describe('Task 5.4 — a child spawn refused for isolation keeps its own code', () => {
  it('the parent script receives SCRIPT_RUNNER_ISOLATION_UNAVAILABLE from run()', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'gate' ? 400 : 0) });
    const shared = {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveScript: (n: string) => (n === 'kid' ? `return 'kid ran';` : undefined),
    };
    const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const src = `
      const s = await api.session();
      await s.prompt('gate');
      try { await api.run('kid'); return 'spawned'; } catch (e) { return e.code; }`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    // The parent's container is up and waiting on 'gate'; isolation goes
    // away before it reaches run() (the readout is re-judged on next use).
    expect(await waitFor(() => engine.callCount === 1)).toBe(true);
    resetScriptIsolationStatusForTests({ isolatedVm: MISSING });
    const out = await done;
    expect(out).toEqual({ status: 'completed', value: UNAVAILABLE });
    // The spawn record stays (the next replay re-attaches the created child).
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as
      | { childInstanceId: string }
      | undefined;
    expect(spawn).toBeDefined();
    expect(registry.get(TEST_PROJECT, spawn!.childInstanceId)?.runner?.state).toBe('created');
  });
});
