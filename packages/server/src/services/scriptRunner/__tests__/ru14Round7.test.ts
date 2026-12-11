/**
 * RU-14 7th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.7.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => ({ sessions: '' }));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({ buildStreamCallbacks: vi.fn() }));
vi.mock('../../chatService.js', () => ({ ChatService: vi.fn() }));
vi.mock('../../sessionService.js', () => ({ sessionService: { getSessionsDir: () => dirs.sessions } }));

import { CheckpointStore } from '../checkpointStore.js';
import { liveScriptContainers, ScriptRunner } from '../hostRunner.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { ProductScriptEngine } from '../productEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    return super.send(args);
  }
}

function tree(scripts: Record<string, string>, engineOpts?: MockEngineOptions) {
  const registry = new ScriptRunnerRegistry();
  const engine = new CountingEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n] };
  const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  return { registry, engine, ledger, shared, childSpawner };
}

const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))]);

function childOf(registry: ScriptRunnerRegistry, root: ScriptRunner, n = 0): ScriptRunner {
  const store = new CheckpointStore(TEST_PROJECT, root['store'].instanceId);
  const spawns = store.load().filter((r) => r.type === 'child-spawned') as Array<{ childInstanceId: string }>;
  return registry.get(TEST_PROJECT, spawns[n].childInstanceId)!.runner!;
}

// ------------------------------------------ #1 the script's own release is recorded

describe('7th #1 — a session the script handed over is not re-taken on resume', () => {
  it('saveAs → release → the child loads it; pause/resume of the tree completes', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { child: `const s = await api.session({ name: 'handoff7' }); await s.prompt('c1'); await s.prompt('c2'); return 'kid';` },
      { delayFor: (p) => (p === 'c1' ? 400 : 0) },
    );
    const src = `const s = await api.session(); await s.prompt('a'); await s.saveAs('handoff7'); await s.release(); return await api.run('child');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => (engine.sends.get('c1') ?? 0) === 1);
    await runner.pause();
    await waitFor(() => childOf(registry, runner).state === 'paused');
    const out = await within(runner.resume(), 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe('kid');
    expect(engine.sends.get('a')).toBe(1);
  });
});

// ------------------------------------------ #2 release reaches an ended member's session

describe('7th #2 — a user release on the root frees a session an ended member held', () => {
  it("the completed child's session is handed back at once", { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      { child: `const c = await api.session(); await c.prompt('k'); return 1;` },
      { delayFor: (p) => (p === 'long' ? 800 : 0) },
    );
    const src = `await api.run('child'); const s = await api.session(); await s.prompt('long'); return 1;`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('long') ?? 0) === 1);
    const child = childOf(registry, runner);
    expect(child.state).toBe('completed');
    const childSid = child.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    expect(ledger.isOwned(childSid)).toBe(true);
    runner.releaseSession(childSid);
    expect(ledger.isOwned(childSid)).toBe(false);
    expect((await within(done, 10_000)).status).toBe('completed');
  });
});

// ------------------------------------------ #3 no judgment on a transcript still written

describe('7th #3 — recovery never judges a transcript another process is still writing', () => {
  it('a transcript still growing is refused as still active; a quiet one is judged', { timeout: LONG }, async () => {
    dirs.sessions = join(home(), 'sessions7');
    mkdirSync(dirs.sessions, { recursive: true });
    const engine = new ProductScriptEngine({
      projectSlug: TEST_PROJECT,
      workingDirectory: home(),
      transcriptQuietMs: 300,
      transcriptQuietCapMs: 900,
    });
    const line = (o: object) => JSON.stringify(o) + '\n';
    const busy = join(dirs.sessions, 'busy.jsonl');
    writeFileSync(busy, line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'task' } }), 'utf8');
    const writer = setInterval(
      () => appendFileSync(busy, line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '.' }], stop_reason: null } })),
      100,
    );
    try {
      await expect(engine.judge({ sessionId: 'busy', prompt: 'task', occurrence: 1, promptUuid: 'u1' })).rejects.toMatchObject({
        code: 'SCRIPT_RUNNER_SESSION_STILL_ACTIVE',
      });
    } finally {
      clearInterval(writer);
    }
    const quiet = join(dirs.sessions, 'quiet.jsonl');
    writeFileSync(quiet, line({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'task' } }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(quiet, old, old);
    const judged = await engine.judge({ sessionId: 'quiet', prompt: 'task', occurrence: 1, promptUuid: 'u2' });
    expect(judged.verdict).toBe('interrupted');
  });
});

// ------------------------------------------ #4/#5 one record budget

describe('7th #4/#5 — a loop that records without bound is a budget kill', () => {
  it('a Date.now() busy-wait stops at the record budget', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('rec4', new CountingEngine(), { maxCheckpointRecords: 200 });
    const out = await within(runner.start(`const t = Date.now() + 5000; while (Date.now() < t) {} return 1;`), 20_000);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('checkpoint record budget');
    expect(store.load().length).toBeLessThan(1000);
  });

  it('a loop polling a name that keeps failing stops at the record budget', { timeout: LONG }, async () => {
    const { runner } = makeRunner('rec5', new CountingEngine(), { maxCheckpointRecords: 60 });
    const out = await within(
      runner.start(`for (;;) { try { await api.session({ name: 'never-bound' }); break; } catch (e) {} } return 1;`),
      20_000,
    );
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('checkpoint record budget');
  });
});

// ------------------------------------------ #6 container cap

describe('7th #6 — a fan-out past the live container cap is refused, not forked', () => {
  it('run() beyond the cap fails CHILD_CAPACITY_EXCEEDED', { timeout: LONG }, async () => {
    await waitFor(() => liveScriptContainers() === 0, 5000);
    const { engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('w' + api.args.i); return api.args.i;` },
      { delayFor: () => 500 },
    );
    // The root plus one child fit under a cap of 2; the rest are refused.
    const { runner } = makeRunner('cap6', engine, { ...shared, childSpawner, maxLiveContainers: 2 });
    const out = await within(
      runner.start(`
        return await api.parallel([0, 1, 2].map((i) => async () => {
          try { return await api.run('c', { i }); } catch (e) { return e.code; }
        }));`),
      20_000,
    );
    const values = out.status === 'completed' ? (out.value as unknown[]) : [];
    expect(values.filter((v) => v === 'SCRIPT_RUNNER_CHILD_CAPACITY_EXCEEDED').length).toBe(2);
    expect(values.filter((v) => typeof v === 'number').length).toBe(1);
  });
});

// ------------------------------------------ #7 clocks keep their own counters

describe('7th #7 — Date.now and performance.now replay within their own clock', () => {
  it('removing a performance.now() call does not hand its value to Date.now()', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const p = performance.now(); const d = Date.now(); const s = await api.session(); await s.prompt('x'); await s.prompt('y'); return d;`;
    const v2 = `const d = Date.now(); const s = await api.session(); await s.prompt('x'); await s.prompt('y'); return d;`;
    const { runner } = makeRunner('clock7', engine, { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(v1)).status).toBe('paused');
    const out = await runner.resume(v2);
    const d = out.status === 'completed' ? (out.value as number) : 0;
    expect(d).toBeGreaterThan(1e12); // an epoch, not a millisecond-scale perf reading
  });
});

// ------------------------------- pre-commit verification of the 7th-pass fixes

describe("7th verify — the script's own release belongs to its path's timeline", () => {
  it('an edit that diverges the path before the release revives the handle', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('a'); await s.release(); throw new Error('stop');`;
    const v2 = `const s = await api.session(); await s.prompt('a'); return await s.prompt('b');`;
    const { runner } = makeRunner('rel-div', engine, {});
    expect((await runner.start(v1)).status).toBe('error-paused');
    const out = await runner.resume(v2);
    expect(out.status === 'completed' ? out.value : out).toBe('r(b)#2');
  });

  it('the release replays where it happened when the edit comes after it', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('a'); await s.release(); throw new Error('stop');`;
    const v2 = `const s = await api.session(); await s.prompt('a'); await s.release(); try { await s.prompt('b'); return 'no'; } catch (e) { return e.code; }`;
    const { runner } = makeRunner('rel-keep', engine, {});
    expect((await runner.start(v1)).status).toBe('error-paused');
    const out = await runner.resume(v2);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(engine.sends.get('b') ?? 0).toBe(0);
  });

  it('a user release after the script’s own release still kills the replayed handle', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('a'); await s.release(); throw new Error('stop');`;
    const v2 = `const s = await api.session(); await s.prompt('a'); try { await s.prompt('b'); return 'no'; } catch (e) { return e.code; }`;
    const { runner } = makeRunner('rel-user-after', engine, {});
    expect((await runner.start(v1)).status).toBe('error-paused');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    runner.releaseSession(sid);
    const out = await runner.resume(v2);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(engine.sends.get('b') ?? 0).toBe(0);
  });

  it('a handed-away handle waits for a turn in flight before it takes the lock back', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const v1 = `const s = await api.session(); await s.prompt('a'); await s.release(); throw new Error('stop');`;
    const v2 = `const s = await api.session(); await s.prompt('a'); return await s.prompt('b');`;
    const { runner } = makeRunner('rel-wait', engine, { ownershipLedger: ledger });
    expect((await runner.start(v1)).status).toBe('error-paused');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    let userEnded = 0;
    ledger.noteTurn(sid, new Promise((r) => setTimeout(r, 2000)).then(() => (userEnded = Date.now())));
    const t0 = Date.now();
    const out = await runner.resume(v2);
    expect(out.status === 'completed' ? out.value : out).toBe('r(b)#2');
    expect(runner.events.some((e) => /^session-(lock|replay)-waiting /.test(e))).toBe(true);
    expect(userEnded).toBeGreaterThan(t0);
  });

  it('two handles of one session drive it in turn — the member holds it (8th verify)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('a'); await s.saveAs('n7v'); await s.release();
      const t = await api.session({ name: 'n7v' }); await t.prompt('t1'); await t.release(); throw new Error('stop');`;
    // The edit drops both releases: the recorded load of t still replays (its
    // call content is unchanged). The lock is the member's, so both handles
    // drive in turn — never at once (the one-writer rule).
    const v2 = `const s = await api.session(); await s.prompt('a'); await s.saveAs('n7v');
      const t = await api.session({ name: 'n7v' });
      await s.prompt('x');
      try { await t.prompt('y'); return 'both drove'; } catch (e) { return e.code; }`;
    const { runner } = makeRunner('rel-onehandle', engine, {});
    expect((await runner.start(v1)).status).toBe('error-paused');
    const out = await runner.resume(v2);
    expect(out.status === 'completed' ? out.value : out).toBe('both drove');
  });

  it('a release replayed early by a parallel branch does not kill calls recorded before it', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'long' ? 600 : 0) });
    const body = (tail: string) => `
      const s = await api.session(); const o = await api.session();
      await api.parallel([
        async () => { for (let i = 0; i < 4; i++) await s.prompt('p' + i); },
        async () => { await o.prompt('long'); await s.release(); },
      ]);
      ${tail}`;
    const { runner } = makeRunner('rel-par', engine, {});
    expect((await runner.start(body(`throw new Error('stop');`))).status).toBe('error-paused');
    const out = await runner.resume(body(`return 'ok';`));
    expect(out.status === 'completed' ? out.value : out).toBe('ok');
    expect(engine.sends.get('p3')).toBe(1);
  });

  it('a fork from a handed-away handle needs the lock another member holds', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { kid: `const k = await api.session({ name: 'fk7' }); await k.prompt('k1'); await k.prompt('k2'); return 'kid';` },
      { delayFor: (p) => (p === 'k1' ? 500 : 0) },
    );
    const v1 = `const s = await api.session(); await s.prompt('a'); await s.saveAs('fk7'); await s.release(); return await api.run('kid');`;
    const v2 = `const s = await api.session(); await s.prompt('a'); await s.saveAs('fk7');
      try { await api.session({ fork: s }); return 'forked'; } catch (e) { return e.code; }`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    await runner.pause();
    const out = await within(runner.resume(v2), 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_SESSION_OWNED');
    expect(engine.forkCalls).toBe(0);
  });

  it('re-executing the release does not drop a later acquisition’s lock', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    let ownedAtT2: boolean | undefined;
    const engine = new (class extends CountingEngine {
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        if (args.prompt === 't2' && args.sessionId) ownedAtT2 = ledger.isOwned(args.sessionId);
        return super.send(args);
      }
    })();
    const src = `const s = await api.session(); await s.prompt('a'); await s.saveAs('n7l'); await s.release();
      const t = await api.session({ name: 'n7l' }); await t.prompt('t1'); await t.prompt('t2'); return 1;`;
    const { runner } = makeRunner('rel-later', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 2 });
    expect((await runner.start(src)).status).toBe('paused');
    expect((await runner.resume(src)).status).toBe('completed');
    // The replayed release frees only what its handle held — the later
    // acquisition holds the session when it drives it.
    expect(ownedAtT2).toBe(true);
  });
});

describe('7th verify-2 — the release model under edits, parallel order and deferred sessions', () => {
  it('an edit that re-creates the released acquisition never replays the old release onto it', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { kid: `const k = await api.session({ name: 'hx7' }); await k.prompt('c1'); await k.prompt('c2'); return 'kid';` },
      { delayFor: (p) => (p === 'c1' ? 500 : 0) },
    );
    const v1 = `const base = await api.session(); await base.prompt('b0'); let s;
      await api.parallel([async () => { s = await api.session(); await s.prompt('a'); await s.saveAs('hx7'); }]);
      await s.release(); throw new Error('stop');`;
    const v2 = `const base = await api.session(); await base.prompt('b0'); let s;
      await api.parallel([async () => { s = await api.session({ fork: base }); await s.prompt('a'); await s.saveAs('hx7'); }]);
      await s.release(); return await api.run('kid');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    expect((await runner.start(v1)).status).toBe('error-paused');
    const second = runner.resume(v2);
    await waitFor(() => (engine.sends.get('c1') ?? 0) === 1);
    await runner.pause();
    expect((await second).status).toBe('paused');
    const out = await within(runner.resume(v2), 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe('kid');
  });

  it('a parallel handoff whose new acquisition replays before the old release completes', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'slow' ? 600 : 0) });
    const body = (tail: string) => `
      const s = await api.session(); await s.prompt('a'); await s.saveAs('hA7');
      const o = await api.session(); const u = await api.session();
      await api.parallel([
        async () => { for (let i = 0; i < 3; i++) await o.prompt('o' + i); await s.release(); },
        async () => { await u.prompt('slow'); const t = await api.session({ name: 'hA7' }); await t.prompt('t1'); },
      ]);
      ${tail}`;
    const { runner } = makeRunner('par-handoff', engine, {});
    expect((await runner.start(body(`throw new Error('stop');`))).status).toBe('error-paused');
    const out = await runner.resume(body(`return 'ok';`));
    expect(out.status === 'completed' ? out.value : out).toBe('ok');
  });

  it('releasing a deferred handle before its first acceptance cuts that turn and never re-locks', { timeout: LONG }, async () => {
    let minted = 0;
    const engine = new (class extends CountingEngine {
      override async createSession(): Promise<string | null> {
        return null;
      }
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        await new Promise((r) => setTimeout(r, 300));
        const sid = args.sessionId ?? `late-${++minted}`;
        await args.onAccepted?.(sid);
        return { sessionId: sid, response: `r(${args.prompt})` };
      }
    })();
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('defer-rel', engine, { ownershipLedger: ledger });
    const out = await runner.start(`
      const s = await api.session(); const p = s.prompt('x'); await s.release();
      try { await p; return 'no'; } catch (e) { return e.code; }`);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(ledger.isOwned('late-1')).toBe(false);
  });
});

describe('7th verify — the record budget is per run', () => {
  it('a script fixed after a budget kill resumes', { timeout: LONG }, async () => {
    const { runner } = makeRunner('rec-fix', new CountingEngine(), { maxCheckpointRecords: 200 });
    const bad = `const s = await api.session(); await s.prompt('x'); const t = Date.now() + 5000; while (Date.now() < t) {} return 1;`;
    const out1 = await within(runner.start(bad), 20_000);
    expect(out1.status).toBe('error-paused');
    const out2 = await runner.resume(`const s = await api.session(); await s.prompt('x'); return 'fixed';`);
    expect(out2.status === 'completed' ? out2.value : out2).toBe('fixed');
  });
});

describe('7th verify — a still-active session stops the instance instead of failing the call', () => {
  it('the script never receives it; the next resume judges again', { timeout: LONG }, async () => {
    let calls = 0;
    const engine = new (class extends CountingEngine {
      override async judge() {
        calls++;
        if (calls === 1) {
          const { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } = await import('../errors.js');
          throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.SESSION_STILL_ACTIVE, 'still being written');
        }
        return { verdict: 'completed' as const, response: 'HARVESTED', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
      }
    })();
    const src = `const s = await api.session(); try { return await s.prompt('task'); } catch (e) { return 'caught:' + e.code; }`;
    const store = new CheckpointStore(TEST_PROJECT, 'active7');
    store.init({ scriptName: null, displayName: 'active7 #1', createdAt: new Date().toISOString(), state: 'paused', initialSource: src });
    store.append({ type: 'source', source: src, recordedAt: new Date().toISOString() });
    store.append({ type: 'session-created', path: 'main', seq: 0, sessionId: 'S7', request: 'create' });
    store.append({ type: 'intent', path: 'main', seq: 0, sessionId: 'S7', prompt: 'task', promptUuid: 'u1' });
    store.append({ type: 'sent', path: 'main', seq: 0, sessionId: 'S7', promptUuid: 'u1' });
    const runner = new ScriptRunner({ store, engine, ownershipLedger: new SessionOwnershipLedger() });
    const o1 = await runner.resume(src);
    expect(o1.status).toBe('error-paused');
    expect(store.load().some((r) => r.type === 'call-failed')).toBe(false);
    const o2 = await runner.resume(src);
    expect(o2.status === 'completed' ? o2.value : o2).toBe('HARVESTED');
  });
});
