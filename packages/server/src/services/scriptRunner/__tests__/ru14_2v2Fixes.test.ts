/**
 * RU-14.2 v2 verdict fixes — regression suite
 * (docs/code-review/RU-14.2.verdict.v2.md). Numbers reference that verdict.
 * #5 lives in siteInstrumentation.test.ts (the rewrite itself), #7 (a temp
 * root that will not delete) and #8 (a container boot that never ends) need a
 * mocked fs / fork and live in their own files; #4 (the probe no longer
 * blocks the event loop) lives in isolationAvailability.test.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { dryRunScript } from '../dryRun.js';
import { getScriptIsolationStatus, resetScriptIsolationStatusForTests } from '../isolationAvailability.js';
import { persistRunnerLocks, readLockTable } from '../lockTable.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

// ------------------------------------- #1 a project unload forgets, never hands back

describe('#1 — unloading a project keeps its stopped runs\' persisted locks', () => {
  it('a failed move\'s reload finds the paused run\'s lock again', () => {
    const root = mkdtempSync(join(tmpdir(), 'ru142-unload-'));
    try {
      const registry = new ScriptRunnerRegistry(root);
      const ledger = new SessionOwnershipLedger();
      persistRunnerLocks(ledger, root);
      const store = new CheckpointStore('proj', 'i1', root);
      store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: new Date().toISOString(), state: 'created', initialSource: 'x' });
      store.updateState('paused');
      registry.restore('proj', ledger);
      ledger.own('s1', { instanceId: 'i1', memberInstanceId: 'i1', projectSlug: 'proj', hooks: { pendingRequestId: () => undefined } });
      expect(Object.keys(readLockTable('proj', root))).toEqual(['s1']);

      const seen: Array<{ owner: unknown; forgotten?: true }> = [];
      ledger.subscribe((c) => seen.push({ owner: c.owner, ...(c.forgotten ? { forgotten: c.forgotten } : {}) }));
      registry.unloadProject('proj', ledger);
      // Observers still see the session go unowned in memory…
      expect(ledger.isOwned('s1')).toBe(false);
      expect(seen).toEqual([{ owner: null, forgotten: true }]);
      // …but the paused run still holds it on disk. Pre-fix the unload used
      // the real release: the table lost the entry and the reload below
      // re-registered nothing.
      expect(Object.keys(readLockTable('proj', root))).toEqual(['s1']);

      registry.restore('proj', ledger);
      expect(ledger.ownerOf('s1')?.memberInstanceId).toBe('i1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a real release still leaves the table', () => {
    const root = mkdtempSync(join(tmpdir(), 'ru142-release-'));
    try {
      const ledger = new SessionOwnershipLedger();
      persistRunnerLocks(ledger, root);
      new CheckpointStore('proj', 'i1', root).init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: new Date().toISOString(), state: 'created', initialSource: 'x' });
      ledger.own('s1', { instanceId: 'i1', memberInstanceId: 'i1', projectSlug: 'proj', hooks: { pendingRequestId: () => undefined } });
      ledger.release('s1');
      expect(readLockTable('proj', root)).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ------------------------------------- #2 the clock's other doors are recorded too

describe('#2 — Date.prototype.constructor and zero-arg Intl formatting replay the recorded time', () => {
  it('a prompt built from them replays identically — no divergence, no resend', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('det-intl', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      const opts = { timeZone: 'UTC', hour: 'numeric', minute: 'numeric', second: 'numeric', fractionalSecondDigits: 3 };
      const C = new Date().constructor;
      const viaCtor = new C().getTime();
      const viaCall = C();
      const viaFormat = new Intl.DateTimeFormat('en-US', opts).format();
      const viaParts = new Intl.DateTimeFormat('en-US', opts).formatToParts().map((p) => p.value).join('');
      const s = await api.session();
      await s.prompt('one ' + viaCtor + viaCall);
      await s.prompt('two ' + viaFormat + viaParts);
      return { same: C === Date && Date.prototype.constructor === Date, viaCtor, viaFormat, viaParts };
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    expect(engine.callCount).toBe(1);

    await sleep(20); // the wall clock moved — an unrecorded read could not coincide
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    // Pre-fix the replayed prompt text differed (the real clock): path
    // diverged and both prompts went out again.
    expect(engine.callCount).toBe(2);
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    expect(value?.same).toBe(true);
  });

  it('format keeps the platform\'s receiver check and one function per formatter', { timeout: LONG }, async () => {
    const { runner } = makeRunner('det-intl-shape', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`
      const f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });
      const getter = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format').get;
      let threw = false;
      try { getter.call({}); } catch (e) { threw = e instanceof TypeError; }
      return { stable: f.format === f.format, fixed: f.format(0), threw };
    `);
    expect(out).toEqual({ status: 'completed', value: { stable: true, fixed: '1/1/1970', threw: true } });
  });
});

// ------------------------------------- #3 a failure after the modules loaded is transient

describe('#3 — a probe child that loads both modules but fails afterwards is re-judged', () => {
  const marker = join(import.meta.dirname, 'fixtures', 'isolate-fails-once.marker');

  afterEach(() => {
    rmSync(marker, { force: true });
    resetScriptIsolationStatusForTests();
  });

  it('isolate allocation failing once does not refuse every later run', { timeout: LONG }, async () => {
    rmSync(marker, { force: true });
    resetScriptIsolationStatusForTests({ isolatedVm: './__tests__/fixtures/isolateFailsOnce.cjs' }, { transientRetryMs: 0 });
    const first = await getScriptIsolationStatus();
    expect(first).toEqual({ available: false, reason: 'evaluate in an isolate failed: Array buffer allocation failed' });
    // Pre-fix this verdict was cached for the server's lifetime.
    expect((await getScriptIsolationStatus()).available).toBe(true);
  });

  it('verify2 new-1: a dry run re-judges a transient verdict past its retry window', { timeout: LONG }, async () => {
    rmSync(marker, { force: true });
    resetScriptIsolationStatusForTests({ isolatedVm: './__tests__/fixtures/isolateFailsOnce.cjs' }, { transientRetryMs: 50 });
    // The boot-time probe fails transiently; the environment recovers.
    expect((await getScriptIsolationStatus()).available).toBe(false);
    await sleep(200);
    // Pre-fix the dry run read the expired verdict without asking again and
    // was refused as "not supported in this environment".
    expect((await dryRunScript('return 1;')).outcome).toEqual({ status: 'completed', value: 1 });
  });

  it('a module that cannot load stays a cached, definitive verdict', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: 'isolated-vm-not-installed-ru142' }, { transientRetryMs: 0 });
    const first = await getScriptIsolationStatus();
    expect(first.available).toBe(false);
    expect(await getScriptIsolationStatus()).toBe(first);
  });
});

// ------------------------------------- #6 dry-run script names are own names only

describe('#6 — a dry run resolves only the scenario\'s own script names', () => {
  it('run(\'toString\') is an unknown script, as in a real run', { timeout: LONG }, async () => {
    const result = await dryRunScript(
      `try { await api.run('toString', null); return 'ran'; } catch (e) { return e.code; }`,
      { scripts: { kid: 'return 1;' } },
    );
    // Pre-fix the inherited method was taken for a saved script: a bogus
    // child started and the preview ended error-paused.
    expect(result.outcome).toEqual({ status: 'completed', value: 'SCRIPT_RUNNER_UNKNOWN_SCRIPT_NAME' });
  });
});
