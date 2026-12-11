/**
 * Story 54.4 — the isolate evaluation layer keeps the execution semantics
 * (AC3): the logical-path carrier on the patterns AsyncLocalStorage carried
 * (Task 1.2's measured set), the memory budget still binding script memory
 * (Task 3.3), and checkpoints written by the PRE-54.4 container resuming
 * unchanged (Task 6.3).
 */
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { getInstanceDir } from '../paths.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

function randomPaths(store: CheckpointStore): string[] {
  return store
    .load()
    .flatMap((r) => (r.type === 'determinism' && r.kind === 'random' ? [`${r.path}:${r.seq}`] : []))
    .sort();
}

describe('Task 1.2 — the logical path follows the same patterns AsyncLocalStorage did', () => {
  it('awaits, timers, microtasks, helpers, Promise.all, async generators, timer callbacks and async methods stay on their branch', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('iso-paths', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`
      async function helper() { await null; return Math.random(); }
      async function* gen() { await null; yield Math.random(); }
      const obj = { k: 1, async m(...rest) { await null; return this.k + rest.length + Math.random(); } };
      Math.random();                                                        // main:0
      await api.parallel([
        async () => { await null; await null; return Math.random(); },          // p0b0
        async () => { await new Promise((r) => setTimeout(r, 5)); return Math.random(); }, // p0b1
        async () => { await Promise.resolve(); return Math.random(); },         // p0b2
        () => Math.random(),                                                    // p0b3 (sync)
        () => Promise.resolve().then(() => helper()),                           // p0b4
        async () => helper(),                                                   // p0b5
        async () => Promise.all([helper(), (async () => { await null; await null; return Math.random(); })()]), // p0b6 ×2
        async () => { for await (const v of gen()) {} },                        // p0b7
        () => new Promise((r) => setTimeout(() => r(Math.random()), 2)),        // p0b8
        async () => api.parallel([async () => { await null; return Math.random(); }]), // p0b9.p0b0
        () => obj.m(1, 2),                                                      // p0b10 (async method)
      ]);
      const late = Promise.resolve().then(async () => { await null; return Math.random(); }); // main:1
      await api.parallel([() => late]);
      return 1;`);
    expect(out.status).toBe('completed');
    // The reference set Node's AsyncLocalStorage produced for these patterns
    // (Task 1.2 measurement) — byte-identical paths and per-path sequences.
    expect(randomPaths(store)).toEqual(
      [
        'main:0', 'main:1',
        'main.p0b0:0', 'main.p0b1:0', 'main.p0b2:0', 'main.p0b3:0', 'main.p0b4:0', 'main.p0b5:0',
        'main.p0b6:0', 'main.p0b6:1', 'main.p0b7:0', 'main.p0b8:0', 'main.p0b9.p0b0:0', 'main.p0b10:0',
      ].sort(),
    );
  });
});

describe('Task 3.3 — the memory budget is the isolate\'s heap limit', () => {
  // ~210 MB of doubles: over a 128 MB budget, well under the 512 MB default.
  const hog = `const a = []; for (let i = 0; i < 260; i++) a.push(new Array(1e5).fill(1.5)); return a.length;`;

  it('a script within the budget runs', { timeout: LONG }, async () => {
    const { runner } = makeRunner('iso-mem-ok', new MockScriptEngine(), { containerMaxOldSpaceMb: 512 });
    expect(await runner.start(hog)).toEqual({ status: 'completed', value: 260 });
  });

  it('the same script under a smaller budget ends as the container\'s abnormal exit', { timeout: LONG }, async () => {
    const { runner } = makeRunner('iso-mem-kill', new MockScriptEngine(), { containerMaxOldSpaceMb: 128 });
    const out = await runner.start(hog);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toMatch(/container exited unexpectedly \(code=134/);
  });
});

describe('Task 6.3 — checkpoints written by the pre-54.4 container resume unchanged', () => {
  // Generated 2026-09-27 at 90a04064 (the new Function container) — see the
  // story's Completion Notes. Both carry parallel-branch, time, perf, random
  // and bytes records; expected.json is the OLD container's own resume result.
  const FIXTURES = join(import.meta.dirname, 'fixtures', 'preIsolateCheckpoints');
  const FIXTURE_SOURCE = `
  const [x, y] = await api.parallel([
    async () => {
      const t = Date.now(); const r = Math.random(); const u = crypto.randomUUID();
      const s = await api.session();
      const a = await s.prompt('a ' + u);
      return { t, r, u, a };
    },
    async () => {
      await new Promise((res) => setTimeout(res, 5));
      const p = performance.now();
      const b = Array.from(crypto.getRandomValues(new Uint8Array(4)));
      const s = await api.session();
      const out = await s.prompt('b');
      return { p, b, out };
    },
  ]);
  const d = new Date().getTime();
  const tail = await (await api.session()).prompt('tail');
  return { x, y, d, tail };
`;

  async function resumeFixture(name: 'paused' | 'error-paused') {
    const instanceId = `pre-${name}`;
    cpSync(join(FIXTURES, name, 'instance'), getInstanceDir(TEST_PROJECT, instanceId), { recursive: true });
    const expected = (await import(`./fixtures/preIsolateCheckpoints/${name}/expected.json`, { with: { type: 'json' } })).default as {
      firstStatus: string;
      resumeEngineSends: number;
      outcome: { status: string; value: unknown };
    };
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner(instanceId, engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect(runner.state).toBe(expected.firstStatus);
    const determinismBefore = store.load().filter((r) => r.type === 'determinism');
    const out = await runner.resume(name === 'error-paused' ? FIXTURE_SOURCE : undefined);
    return { expected, out, engine, runner, store, determinismBefore };
  }

  // The paused fixture stopped before `d` was drawn — that slot is fresh on
  // resume for the old container too (recorded once, as a new time:main:0);
  // the error-paused one had recorded everything.
  const FRESH: Record<string, string[]> = { paused: ['time:main:0'], 'error-paused': [] };

  for (const name of ['paused', 'error-paused'] as const) {
    it(`${name}: recorded calls and values are reused — same result, no re-send, no divergence`, { timeout: LONG }, async () => {
      const { expected, out, engine, runner, store, determinismBefore } = await resumeFixture(name);
      expect(out.status).toBe('completed');
      const value = (out as { value: Record<string, unknown> }).value;
      const expectedValue = expected.outcome.value as Record<string, unknown>;
      expect(engine.callCount).toBe(expected.resumeEngineSends);
      expect(runner.events.some((e) => e.startsWith('path-diverged'))).toBe(false);
      // Everything the old container recorded replayed as-is; only the
      // unrecorded slots were drawn fresh, under the same keys.
      const after = store.load().filter((r) => r.type === 'determinism' && r.kind !== 'child-result');
      expect(after.slice(0, determinismBefore.length)).toEqual(determinismBefore);
      const fresh = after.slice(determinismBefore.length) as Array<{ kind: string; path: string; seq: number; value: unknown }>;
      expect(fresh.map((r) => `${r.kind}:${r.path}:${r.seq}`)).toEqual(FRESH[name]);
      if (name === 'paused') {
        expect(value.d).toBe(fresh[0].value);
        expect({ ...value, d: expectedValue.d }).toEqual(expectedValue);
      } else {
        expect(value).toEqual(expectedValue);
      }
    });
  }
});

describe('2026-10 — execution sites reach the host with every api call', () => {
  it('the calling line and the loops around it, outermost first; parallel branches each report their own', { timeout: LONG }, async () => {
    const seen: Array<{ prompt: string; sites: unknown }> = [];
    let runnerRef: { executionSites: unknown } | null = null;
    const engine = new MockScriptEngine({
      respond: (prompt) => {
        seen.push({ prompt, sites: structuredClone(runnerRef?.executionSites) });
        return 'ok';
      },
    });
    const { runner } = makeRunner('iso-sites', engine, { ownershipLedger: new SessionOwnershipLedger() });
    runnerRef = runner;
    const out = await runner.start([
      'const s = await api.session();', // 1
      'for (let i = 1; i <= 2; i++) {', // 2
      '  for (const p of ["a", "b"]) {', // 3
      '    await s.prompt(i + p);', // 4
      '  }', // 5
      '}', // 6
      'await api.parallel([', // 7
      '  async () => { const t = await api.session(); await t.prompt("x"); },', // 8
      '  async () => {', // 9
      '    const t = await api.session();', // 10
      '    for (const q of ["y"]) await t.prompt(q);', // 11
      '  },', // 12
      ']);', // 13
      'return 1;',
    ].join('\n'));
    expect(out).toEqual({ status: 'completed', value: 1 });
    const at = (prompt: string) => seen.find((s) => s.prompt === prompt)?.sites as Array<{ path: string }>;
    expect(at('2b')).toEqual([
      { path: 'main', line: 4, endLine: 4, loops: [{ line: 2, count: 2, total: 2 }, { line: 3, count: 2, total: 2 }] },
    ]);
    const y = at('y').find((s) => s.path === 'main.p0b1');
    expect(y).toEqual({ path: 'main.p0b1', line: 11, endLine: 11, loops: [{ line: 11, count: 1, total: 1 }] });
    // The main path waits on its parallel() line meanwhile.
    expect(at('y').find((s) => s.path === 'main')).toMatchObject({ line: 7, loops: [] });
  });

  it('each new position also reaches the trace sink (the hub pushes progress on it)', { timeout: LONG }, async () => {
    const reported: number[] = [];
    const noop = () => {};
    const { runner } = makeRunner('iso-sites-sink', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: {
        session: noop, call: noop, callResend: noop, childSpawn: noop, sessionSaved: noop, log: noop,
        generation: noop, scriptEnded: noop,
        executionSites: (sites) => reported.push(sites[0].line),
      },
    });
    const out = await runner.start(['const s = await api.session();', 'await s.prompt("a");', 'await s.prompt("b");', 'return 1;'].join('\n'));
    expect(out).toEqual({ status: 'completed', value: 1 });
    expect(reported).toEqual(expect.arrayContaining([2, 3]));
  });

  it('a resting parallel branch shows its last request line, never the timer it waits on (RU-14.2 v2 #10)', { timeout: LONG }, async () => {
    const bundles: Array<Array<{ path: string; line: number; loops: Array<{ line: number; count: number }> }>> = [];
    const noop = () => {};
    const { runner } = makeRunner('iso-sites-rest', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      traceSink: {
        session: noop, call: noop, callResend: noop, childSpawn: noop, sessionSaved: noop, log: noop,
        generation: noop, scriptEnded: noop,
        executionSites: (sites) => bundles.push(structuredClone(sites) as (typeof bundles)[number]),
      },
    });
    const out = await runner.start([
      'const wait = (ms) => new Promise((r) => setTimeout(r, ms));', // 1
      'async function work(ms) {', // 2
      '  const s = await api.session(); for (let i = 0; i < 3; i++) {', // 3
      '    await s.prompt("p" + ms);', // 4
      '    await wait(ms);', // 5
      '  }', // 6
      '}', // 7
      'await api.parallel([() => work(60), () => work(170)]);', // 8
      'return 1;',
    ].join('\n'));
    expect(out).toEqual({ status: 'completed', value: 1 });
    expect(bundles.length).toBeGreaterThan(0);
    // Each branch: its own last request (session on 3, prompt on 4) or, before
    // it has one, its parent's parallel() line — the timer line 5 never.
    for (const bundle of bundles) {
      for (const site of bundle) {
        if (site.path === 'main') expect(site).toMatchObject({ line: 8, loops: [] });
        else expect([3, 4, 8]).toContain(site.line);
      }
    }
    // The loop badge belongs to the same request as the line: a branch's
    // iteration count only moves when that branch sends its next prompt.
    const prompts = bundles.flatMap((b) => b.filter((s) => s.path !== 'main' && s.line === 4));
    for (const site of prompts) expect(site.loops).toEqual([expect.objectContaining({ line: 3 })]);
    for (const path of ['main.p0b0', 'main.p0b1']) {
      const counts = bundles.map((b) => b.find((s) => s.path === path)?.loops[0]?.count ?? 0);
      for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThanOrEqual(counts[i - 1]);
      expect(Math.max(...counts)).toBe(3);
    }
  });

  it('a source the instrumentation cannot parse still runs (no position, same outcome)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('iso-sites-plain', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    // `new.target` is legal inside the evaluation wrapper but not at a
    // script's top level — the parser refuses it, V8 does not.
    const out = await runner.start('const t = new.target; const s = await api.session(); await s.prompt("z"); return t === undefined;');
    expect(out).toEqual({ status: 'completed', value: true });
    expect(runner.executionSites).toBeUndefined();
  });
});
