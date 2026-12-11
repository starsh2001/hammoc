/**
 * RU-14 twelfth-pass regression suite (docs/code-review/RU-14.verdict.12.md).
 *
 * #1 (both)   — a foreign thenable's `then` (the engine's assimilation job)
 *               must run on the awaiting branch's logical path, not 'main'.
 * #2 (both)   — runtime string code generation (eval / the Function family)
 *               is a defined error: unlowered native awaits would lose the
 *               path, so the lowering boundary is closed instead.
 * #3 (both)   — a script error whose description cannot serialize (circular
 *               `code`, throwing getter) still reports scriptError — never a
 *               silent permanent `running`.
 * #4 (both)   — the runtime's own record writes must not run script-installed
 *               prototype accessors: op ids survive an inherited `id`
 *               accessor, and op rejection delivery survives a sabotaged
 *               `Error.prototype.code`.
 * #5 (codex)  — the entropy quota reads the TypedArray geometry ONCE through
 *               captured intrinsic getters — a lying `byteLength` own
 *               property cannot fetch unrecorded randomness.
 * #6 (claude) — isolated-vm's Node 20+ requirement `--no-node-snapshot` is a
 *               shared constant both the container fork and the availability
 *               probe pass.
 * #7 (claude) — a transient probe death (no JSON line) is NOT cached for the
 *               server's lifetime; the next ask probes again.
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckpointStore } from '../checkpointStore.js';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import {
  getScriptIsolationStatus,
  resetScriptIsolationStatusForTests,
} from '../isolationAvailability.js';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, sleep, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

function randomPaths(store: CheckpointStore): string[] {
  return store
    .load()
    .flatMap((r) => (r.type === 'determinism' && r.kind === 'random' ? [`${r.path}:${r.seq}`] : []))
    .sort();
}

/** A start that must not hang: pre-fix several of these scripts left the
 * instance permanently `running` — the sentinel turns that into a fast,
 * readable failure (and aborts the leaked container). */
async function startBounded(
  runner: ReturnType<typeof makeRunner>['runner'],
  source: string,
): Promise<unknown> {
  const out = await Promise.race([
    runner.start(source),
    sleep(15_000).then(() => ({ status: 'hung' as const })),
  ]);
  if ((out as { status: string }).status === 'hung') {
    await Promise.resolve(runner.abort('ru14Round12 sentinel')).catch(() => {});
  }
  return out;
}

describe('12th #1 — thenable assimilation keeps the branch path', () => {
  it('an awaited foreign thenable and an async return of one both record on their branch', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('r12-thenable', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      await api.parallel([
        async () => { await { then(res) { res(Math.random()); } }; return 1; },
        async () => ({ then(res) { res(Math.random()); } }),
        () => ({ then(res) { res(Math.random()); } }),
        () => Promise.resolve().then(() => ({ then(res) { res(Math.random()); } })),
      ]);
      return 'ok';`);
    expect(out).toEqual({ status: 'completed', value: 'ok' });
    // Pre-fix every random landed on 'main' — the engine's assimilation job
    // ran outside every path wrapper. AsyncLocalStorage kept the branch on
    // all four patterns (reviewer measurement, 2026-09-27). b2/b3 pin the
    // parallel direct-return and reaction-return carrier entry points
    // (12th verify #6 — each line reverted alone must fail here).
    expect(randomPaths(store)).toEqual(['main.p0b0:0', 'main.p0b1:0', 'main.p0b2:0', 'main.p0b3:0']);
  });

  it('a resolving function that was already called settles nothing and runs no user code (once-only)', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('r12-once-only', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      let leaked = 'no';
      const v = await new Promise((res) => {
        res({ then(r) { r(1); } });
        res({ then(r) { leaked = 'yes'; r(Math.random()); } });
      });
      return leaked + ':' + v;`);
    // The engine's already-resolved guard never reads the second thenable —
    // no user code, no record, no charge (12th verify #1).
    expect(out).toEqual({ status: 'completed', value: 'no:1' });
    expect(randomPaths(store)).toEqual([]);
  });

  it('a synchronous executor throw after resolve(thenable) leaves the promise fulfilled (native rule)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('r12-late-throw', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    // Natively alreadyResolved is set the moment res() is called, so the
    // constructor's own catch-reject is a no-op; the carrier defers the
    // underlying resolve by one job and must swallow the throw itself
    // (12th verify 2nd pass #1 — pre-fix this rejected with 'late').
    const out = await runner.start(`
      const v = await new Promise((res) => {
        res({ then(r) { r(7); } });
        throw new Error('late');
      });
      return 'v:' + v;`);
    expect(out).toEqual({ status: 'completed', value: 'v:7' });
  });

  it('a thenable chain (then resolving with another thenable) stays on the branch', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('r12-thenable-chain', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      await api.parallel([
        async () => await { then(res) { res({ then(res2) { res2(Math.random()); } }); } },
      ]);
      return 'ok';`);
    expect(out).toEqual({ status: 'completed', value: 'ok' });
    expect(randomPaths(store)).toEqual(['main.p0b0:0']);
  });
});

describe('12th #2 — runtime code generation is a defined error', () => {
  it('eval and the Function family throw the defined code instead of minting unlowered async', { timeout: LONG }, async () => {
    const { runner } = makeRunner('r12-codegen', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      const results = [];
      const tryOne = (label, fn) => {
        try { fn(); results.push(label + ':allowed'); }
        catch (e) { results.push(label + ':' + e.code); }
      };
      tryOne('eval', () => eval('1'));
      tryOne('indirectEval', () => (0, eval)('1'));
      tryOne('Function', () => new Function('return 1'));
      tryOne('fnCtor', () => (function () {}).constructor('return 2'));
      tryOne('genCtor', () => (function* () {}).constructor('yield 1'));
      return results.join('|');`);
    const code = SCRIPT_RUNNER_ERRORS.CODE_GENERATION_UNAVAILABLE;
    expect(out).toEqual({
      status: 'completed',
      value: ['eval', 'indirectEval', 'Function', 'fnCtor', 'genCtor'].map((l) => `${l}:${code}`).join('|'),
    });
  });
});

describe('12th #3 — an undescribable script error still ends the run', () => {
  it('a circular `code` on the thrown error reports scriptError (no permanent running)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('r12-circular-code', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await startBounded(runner, `const e = new Error('boom12'); e.code = e; throw e;`);
    expect(out).toEqual({ status: 'error-paused', reason: 'boom12' });
  });

  it('a throwing `code` getter on the thrown error reports scriptError too', { timeout: LONG }, async () => {
    const { runner } = makeRunner('r12-getter-code', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await startBounded(
      runner,
      `const e = new Error('boom13');
       Object.defineProperty(e, 'code', { get() { throw new Error('nope'); } });
       throw e;`,
    );
    expect(out).toEqual({ status: 'error-paused', reason: 'boom13' });
  });
});

describe("12th #4 — script-installed prototype accessors cannot steer the runtime's records", () => {
  it('ops keep their id under an inherited `id` accessor — the call completes', { timeout: LONG }, async () => {
    const { runner } = makeRunner('r12-id-accessor', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await startBounded(
      runner,
      `Object.defineProperty(Object.prototype, 'id', {
         configurable: true, get() { return undefined; }, set() {},
       });
       const s = await api.session();
       return await s.prompt('hello');`,
    );
    expect(out).toEqual({ status: 'completed', value: 'r(hello)#1' });
  });

  it('op rejection delivery survives a sabotaged Error.prototype.code', { timeout: LONG }, async () => {
    const { runner } = makeRunner('r12-code-saboteur', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await startBounded(
      runner,
      `Object.defineProperty(Error.prototype, 'code', {
         configurable: true, get() { return undefined; }, set() { throw new Error('sabotage'); },
       });
       try { await api.session({ name: 'missing12' }); return 'no-throw'; }
       catch (e) { return 'caught'; }`,
    );
    expect(out).toEqual({ status: 'completed', value: 'caught' });
  });
});

describe('12th #5 — the entropy quota reads the array geometry once, through intrinsics', () => {
  it('a lying byteLength own property cannot fetch 128 KiB of unrecorded randomness', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('r12-entropy', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      const a = new Uint8Array(131072);
      let calls = 0;
      Object.defineProperty(a, 'byteLength', { get() { return ++calls === 1 ? 1 : 131072; } });
      let name = 'none';
      try { crypto.getRandomValues(a); name = 'allowed'; } catch (e) { name = e.name; }
      const ok = crypto.getRandomValues(new Uint8Array(8));
      return name + ':' + ok.length;`);
    // The REAL length is judged (the lie is never consulted): quota error, and
    // the only bytes record is the honest 8-byte draw.
    expect(out).toEqual({ status: 'completed', value: 'QuotaExceededError:8' });
    const bytes = store.load().filter((r) => r.type === 'determinism' && r.kind === 'bytes');
    expect(bytes).toHaveLength(1);
  });
});

describe("12th #6 — isolated-vm's --no-node-snapshot requirement rides every isolate process", () => {
  it('policy exports the flag list the container fork and the probe both pass', async () => {
    const policy = (await import('../policy.js')) as Record<string, unknown>;
    expect(policy.ISOLATE_NODE_FLAGS).toEqual(['--no-node-snapshot']);
  });

  it('the probe child actually runs with the flag (recorded by a fixture module)', { timeout: LONG }, async () => {
    const argvFile = join(import.meta.dirname, 'fixtures', 'probe-argv.json');
    rmSync(argvFile, { force: true });
    try {
      resetScriptIsolationStatusForTests({ isolatedVm: './__tests__/fixtures/argvEcho.cjs' });
      expect((await getScriptIsolationStatus()).available).toBe(true);
      const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
      expect(argv).toContain('--no-node-snapshot');
    } finally {
      rmSync(argvFile, { force: true });
      resetScriptIsolationStatusForTests();
    }
  });
});

describe('12th #7 — a transient probe death is re-judged, not cached', () => {
  const marker = join(import.meta.dirname, 'fixtures', 'flaky-once.marker');

  afterEach(() => {
    rmSync(marker, { force: true });
    resetScriptIsolationStatusForTests();
  });

  it('the ask after a probe that died without a verdict probes again and recovers', { timeout: LONG }, async () => {
    rmSync(marker, { force: true });
    resetScriptIsolationStatusForTests(
      { isolatedVm: './__tests__/fixtures/flakyIsolatedVm.cjs' },
      { transientRetryMs: 0 },
    );
    const first = await getScriptIsolationStatus();
    expect(first.available).toBe(false);
    expect(first.reason).toContain('did not complete');
    // Pre-fix the failure was cached server-wide; the environment looked
    // permanently unsupported although the next probe succeeds.
    const second = await getScriptIsolationStatus();
    expect(second.available).toBe(true);
  });

  it('within the retry window the transient answer is reused without another probe', { timeout: LONG }, async () => {
    rmSync(marker, { force: true });
    resetScriptIsolationStatusForTests({ isolatedVm: './__tests__/fixtures/flakyIsolatedVm.cjs' });
    const first = await getScriptIsolationStatus();
    expect(first.available).toBe(false);
    // A second probe would SUCCEED here (the marker exists) — getting the
    // same transient object back proves no probe ran inside the window
    // (12th verify #7: the event-loop freeze is not paid per launch).
    expect(await getScriptIsolationStatus()).toBe(first);
  });

  it('a definitive judgment (module cannot load) stays cached', { timeout: LONG }, async () => {
    resetScriptIsolationStatusForTests({ isolatedVm: 'isolated-vm-not-installed-r12' });
    const first = await getScriptIsolationStatus();
    expect(first.available).toBe(false);
    expect(await getScriptIsolationStatus()).toBe(first);
  });
});
