/**
 * RU-14 6th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.6.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { ScriptRunner } from '../hostRunner.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { getInstanceDir } from '../paths.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, sleep, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  readonly log: Array<{ prompt: string; sessionId: string | null; at: number }> = [];
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    this.log.push({ prompt: args.prompt, sessionId: args.sessionId, at: Date.now() });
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

function childIdOf(root: ScriptRunner, n = 0): string {
  const store = new CheckpointStore(TEST_PROJECT, root['store'].instanceId);
  const spawns = store.load().filter((r) => r.type === 'child-spawned') as Array<{ childInstanceId: string }>;
  return spawns[n].childInstanceId;
}

function firstOwned(runner: ScriptRunner): string {
  return runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
}

// ---------------------------------------------- #1 the release is a point in time

describe('6th #1 — calls made before a user release still replay after it', () => {
  it('resume after a user release replays the pre-release answer and repeats the post-release failure', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'wait' ? 500 : 0) });
    const src = `
      const s = await api.session(); const t = await api.session();
      const a = await s.prompt('A');
      await t.prompt('wait');
      let b; try { await s.prompt('B'); b = 'no'; } catch (e) { b = e.code; }
      await t.prompt('tail');
      return a + '|' + b;`;
    const { runner } = makeRunner('rel1', engine, { pauseAfterCompletedCalls: 3 });
    const first = runner.start(src);
    await waitFor(() => (engine.sends.get('wait') ?? 0) === 1);
    runner.releaseSession(firstOwned(runner));
    expect((await first).status).toBe('paused');
    const out = await runner.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('r(A)#1|SCRIPT_RUNNER_SESSION_RELEASED');
    expect(engine.sends.get('A')).toBe(1);
    expect(engine.sends.get('B') ?? 0).toBe(0);
  });
});

// ---------------------------------------------- #2 resurrected member releases

describe('6th #2 — a child resumed after its root ended releases what it acquired', () => {
  it('no session stays locked under an ended root', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('k1'); await s.prompt('k2'); return 1;` },
      { delayFor: (p) => (p === 'k1' ? 300 : 0) },
    );
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: `return await api.run('c');`, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(`return await api.run('c');`);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    await runner.pause();
    const child = registry.get(TEST_PROJECT, childIdOf(runner))!.runner!;
    const sid = runner.ownedSessionIds()[0];
    const out = await within(runner.resume(`return 'edited';`), 10_000);
    expect(out.status).toBe('completed'); // the child was abandoned (paused); the root ended
    expect(child.state).toBe('paused');
    expect((await within(child.resume(), 10_000)).status).toBe('completed');
    expect(ledger.isOwned(sid)).toBe(false);
  });
});

// ---------------------------------------------- #3 retraction evidence

/** A judge that harvests: a retracted (re-judged) call turns into a success,
 * which is exactly the flip these tests must catch. */
class HarvestingEngine extends CountingEngine {
  override async judge(): Promise<RecoveryJudgment> {
    return { verdict: 'completed', response: 'HARVESTED', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
  }
}

describe('6th #3 — a failure caught inside a branch is not retracted by a later unrelated error', () => {
  it('an unrelated script error keeps the caught branch failure replaying', { timeout: LONG }, async () => {
    const engine = new HarvestingEngine({ failFor: (p) => (p === 'X' ? { phase: 'after-accept', times: 1 } : undefined) });
    const body = (tail: string) => `
      const s1 = await api.session(); const s2 = await api.session();
      const [a] = await api.parallel([async () => { try { return await s1.prompt('X'); } catch (e) { return 'skip'; } }]);
      await s2.prompt('use ' + a);
      ${tail}`;
    const { runner: g1 } = makeRunner('ret3', engine, { maxAutoResendRetries: 0 });
    expect((await g1.start(body(`throw new Error('unrelated');`))).status).toBe('error-paused');
    const { runner: g2 } = makeRunner('ret3', engine, { maxAutoResendRetries: 0 });
    const out = await g2.resume(body(`return a;`));
    expect(out.status === 'completed' ? out.value : out).toBe('skip');
    expect(engine.sends.get('X')).toBe(1);
    expect(engine.sends.get('use skip')).toBe(1);
  });

  it('a crash does not retract the failures the script received', { timeout: LONG }, async () => {
    const engine = new HarvestingEngine({ failFor: (p) => (p === 'X' ? { phase: 'after-accept', times: 1 } : undefined) });
    const body = (tail: string) => `
      const s = await api.session(); let r = 'ok';
      try { await s.prompt('X'); } catch (e) { r = 'caught'; }
      ${tail}`;
    const { runner: g1 } = makeRunner('ret3b', engine, { maxAutoResendRetries: 0 });
    // Story 54.4 (SM Decision 8): the script has no process.exit — it reports
    // the received failure and waits; the crash comes from outside.
    const first = g1.start(body(`api.log('received ' + r); await new Promise(() => {});`));
    expect(await waitFor(() => g1.events.includes('script-log received caught'))).toBe(true);
    g1['child']!.kill('SIGKILL');
    const o1 = await first;
    expect(o1.status).toBe('error-paused');
    expect(o1.status === 'error-paused' ? o1.reason : '').toContain('exited unexpectedly');
    const { runner: g2 } = makeRunner('ret3b', engine, { maxAutoResendRetries: 0 });
    const out = await g2.resume(body(`return r;`));
    expect(out.status === 'completed' ? out.value : out).toBe('caught');
    expect(engine.sends.get('X')).toBe(1);
  });
});

// ---------------------------------------------- #4 rejoining the tree pool

describe('6th #4 — a child resumed on its own first rejoins the tree pool when re-attached', () => {
  it('the re-attached runner draws from the root pool', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('k1'); await s.prompt('k2'); return 1;` },
      { delayFor: (p) => (p === 'k1' ? 300 : 0) },
    );
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: `return await api.run('c');`, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(`return await api.run('c');`);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    await runner.pause();
    const childId = childIdOf(runner);
    await waitFor(() => registry.get(TEST_PROJECT, childId)!.runner!.state === 'paused');
    // "Restart": the child is attached (and could be resumed) on its own first.
    const reg2 = new ScriptRunnerRegistry();
    reg2.restore(TEST_PROJECT);
    const shared2 = { ...shared, ownershipLedger: new SessionOwnershipLedger() };
    const child2 = reg2.attachRunner(TEST_PROJECT, childId, engine, shared2)!;
    const root2 = reg2.attachRunner(TEST_PROJECT, runner['store'].instanceId, engine, shared2)!;
    // RU-14.1 v2 #3: attached on its own, the child already draws from the
    // root's pool (it used to build a private one until re-attached).
    expect(child2['budgetPool']).toBe(root2['budgetPool']);
    const out = await within(root2.resume(), 10_000);
    expect(out.status).toBe('completed');
    expect(child2['budgetPool']).toBe(root2['budgetPool']);
  });
});

// ---------------------------------------------- #5 bounded diagnostics

describe('6th #5 — a logging loop cannot grow host memory without bound', () => {
  it('the event log is capped', { timeout: LONG }, async () => {
    const { runner } = makeRunner('log5', new CountingEngine(), {});
    const out = await runner.start(`for (let i = 0; i < 25000; i++) api.log('line ' + i); await new Promise((r) => setTimeout(r, 300)); return 1;`);
    expect(out.status).toBe('completed');
    expect(runner.events.length).toBeLessThanOrEqual(10_000);
  });
});

// ---------------------------------------------- #6 replay waits for a user turn

describe('6th #6 — a replayed acquisition waits for an unowned session\'s turn in flight', () => {
  it('the next prompt fires only after the user turn ended', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `const s = await api.session(); await s.prompt('a'); await s.prompt('b'); return 1;`;
    const { runner: g1 } = makeRunner('wait6', engine, { ownershipLedger: new SessionOwnershipLedger(), pauseAfterCompletedCalls: 1 });
    expect((await g1.start(src)).status).toBe('paused');
    const sid = g1.ownedSessionIds()[0];
    // "Restart": the memory-only ledger is empty; the user is mid-turn on sid.
    const ledger2 = new SessionOwnershipLedger();
    // The user turn ends only once the run is seen waiting for it — a fixed
    // wall-clock turn raced the resume's container boot under a loaded full
    // suite (the boot alone could outlast it, so no wait ever happened).
    let userTurnEnded = 0;
    let endUserTurn: () => void = () => {};
    ledger2.noteTurn(sid, new Promise<void>((resolve) => {
      endUserTurn = () => { userTurnEnded = Date.now(); resolve(); };
    }));
    const { runner: g2 } = makeRunner('wait6', engine, { ownershipLedger: ledger2 });
    const resumed = g2.resume(src);
    // 8th verify: the wait happens where the session is driven for real.
    expect(await waitFor(() => g2.events.some((e) => e.startsWith('session-lock-waiting')), 10_000)).toBe(true);
    await sleep(100);
    expect(engine.sends.get('b')).toBeUndefined();
    endUserTurn();
    expect((await resumed).status).toBe('completed');
    const bSent = engine.log.find((l) => l.prompt === 'b')!.at;
    expect(bSent).toBeGreaterThanOrEqual(userTurnEnded);
  });
});

// ---------------------------------------------- #7 abandoned acquisitions

describe('6th #7 — a session only the abandoned timeline used is handed back when the body ends', () => {
  it('released while the tree still waits on a child', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      { kid: `const s = await api.session(); await s.prompt('slow'); return 1;` },
      { delayFor: (p) => (p === 'slow' ? 800 : 0) },
    );
    const v1 = `const x = await api.session({ id: 'X7' }); await x.prompt('p'); await x.prompt('q'); return 1;`;
    const v2 = `const w = await api.session(); await w.prompt('q2'); const k = api.run('kid'); return 1;`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner, pauseAfterCompletedCalls: 1 } });
    expect((await runner.start(v1)).status).toBe('paused');
    expect(ledger.isOwned('X7')).toBe(true);
    const done = runner.resume(v2);
    await waitFor(() => runner.state === 'awaiting-children');
    expect(ledger.isOwned('X7')).toBe(false);
    expect((await within(done, 10_000)).status).toBe('completed');
  });
});

// ---------------------------------------------- #8 loaded handles keep their session

describe('6th #8 — a loaded handle is never swapped for a new session by recovery', () => {
  it('resends to the loaded session and keeps its acquisition record', { timeout: LONG }, async () => {
    const engine = new (class extends CountingEngine {
      override async judge(): Promise<RecoveryJudgment> {
        return { verdict: 'not-delivered', evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
      }
    })();
    const src = `const s = await api.session({ id: 'L1' }); return await s.prompt('first');`;
    const store = new CheckpointStore(TEST_PROJECT, 'load8');
    store.init({ scriptName: null, displayName: 'load8 #1', createdAt: new Date().toISOString(), state: 'paused', initialSource: src });
    store.append({ type: 'source', source: src, recordedAt: new Date().toISOString() });
    store.append({ type: 'session-loaded', path: 'main', seq: 0, sessionId: 'L1', request: 'id:L1' });
    store.append({ type: 'intent', path: 'main', seq: 0, sessionId: 'L1', prompt: 'first', promptUuid: 'u1' });
    store.append({ type: 'sent', path: 'main', seq: 0, sessionId: 'L1', promptUuid: 'u1' });
    const runner = new ScriptRunner({ store, engine, ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.resume(src)).status).toBe('completed');
    expect(engine.log.map((l) => l.sessionId)).toEqual(['L1']);
    expect(store.load().some((r) => r.type === 'session-created')).toBe(false);
  });
});

// ---------------------------------------------- #9 launch failure keeps the state

describe('6th #9 — a failed launch write leaves the instance in its previous state', () => {
  it('start() fails cleanly and can be retried', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('launch9', new CountingEngine(), {});
    const append = store.append.bind(store);
    let failOnce = true;
    store.append = (r) => {
      if (r.type === 'source' && failOnce) {
        failOnce = false;
        throw new Error('disk full');
      }
      append(r);
    };
    expect(() => runner.start(`return 1;`)).toThrow('disk full');
    expect(runner.state).toBe('created');
    const out = await runner.start(`return 1;`);
    expect(out.status).toBe('completed');
  });
});

// ---------------------------------------------- #10 restore survives a failed correction write

describe('6th #10 — one unwritable meta does not abort the project restore', () => {
  it('the instance restores as error-paused in memory and the walk continues', { timeout: LONG }, async () => {
    const a = new CheckpointStore(TEST_PROJECT, 'rst-a');
    a.init({ scriptName: null, displayName: 'a #1', createdAt: new Date().toISOString(), state: 'running', initialSource: 'return 1' });
    const b = new CheckpointStore(TEST_PROJECT, 'rst-b');
    b.init({ scriptName: null, displayName: 'b #1', createdAt: new Date().toISOString(), state: 'paused', initialSource: 'return 1' });
    const metaA = join(getInstanceDir(TEST_PROJECT, 'rst-a'), 'meta.json');
    chmodSync(metaA, 0o444);
    try {
      const reg = new ScriptRunnerRegistry();
      const list = reg.restore(TEST_PROJECT);
      const byId = new Map(list.map((d) => [d.instanceId, d.state]));
      expect(byId.get('rst-a')).toBe('error-paused');
      expect(byId.get('rst-b')).toBe('paused');
    } finally {
      chmodSync(metaA, 0o666);
    }
  });
});

// ------------------------------- pre-commit verification of the 6th-pass fixes

describe('6th verify — a failed index read leaves the indexes whole', () => {
  it('a user release after a failed resume is still recorded and honored', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `const s = await api.session(); await s.prompt('a'); try { await s.prompt('b'); return 'live'; } catch (e) { return e.code; }`;
    const { store, runner } = makeRunner('m1', engine, { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(src)).status).toBe('paused');
    const sid = runner.ownedSessionIds()[0];
    const load = store.load.bind(store);
    let failOnce = true;
    store.load = () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('EBUSY: resource busy or locked');
      }
      return load();
    };
    await expect(runner.resume(src)).rejects.toThrow('EBUSY');
    expect(runner.state).toBe('paused');
    runner.releaseSession(sid);
    expect(store.load().some((r) => r.type === 'session-user-released' && r.sessionId === sid)).toBe(true);
    const out = await runner.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
  });
});

describe('6th verify — a child that cannot start never holds the join', () => {
  it('the run() fails with a defined error and the parent completes', { timeout: LONG }, async () => {
    const { registry, engine, shared } = tree({ c: `return 1;` });
    const base = registry.childSpawner(TEST_PROJECT, engine, shared);
    const spawner = {
      spawn: (args: Parameters<typeof base.spawn>[0]) => {
        const r = base.spawn(args);
        const st = r.runner['store'] as CheckpointStore;
        const append = st.append.bind(st);
        let once = true;
        st.append = (rec) => {
          if (rec.type === 'source' && once) {
            once = false;
            throw new Error('disk full');
          }
          append(rec);
        };
        return r;
      },
      attach: base.attach,
    };
    const src = `let r; try { r = await api.run('c'); } catch (e) { r = e.code; } return r;`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner: spawner } });
    const out = await within(runner.start(src), 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_INVALID_STATE');
  });
});

describe('6th verify — a release during replay is a point in time too', () => {
  it('a cached call from before a live release still replays in the same generation', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'slow2' ? 500 : 0) });
    const v1 = `const s = await api.session(); const t = await api.session(); const a = await s.prompt('A'); await t.prompt('pad'); return a;`;
    const v2 = `const s = await api.session(); const t = await api.session();
      await api.parallel([() => t.prompt('slow2')]);
      const a = await s.prompt('A'); await t.prompt('pad'); return a;`;
    const { runner } = makeRunner('l2', engine, { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(v1)).status).toBe('paused');
    const sidS = firstOwned(runner);
    const done = runner.resume(v2);
    await waitFor(() => (engine.sends.get('slow2') ?? 0) === 1);
    runner.releaseSession(sidS);
    const out = await within(done, 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe('r(A)#1');
    expect(engine.sends.get('A')).toBe(1);
  });
});

describe('6th verify — tree members are distinct lock holders', () => {
  it('a member cannot take over a session another member of the same tree holds; a rebuilt runner of the same member can', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const { runner: root, descriptor } = registry.create({ projectSlug: TEST_PROJECT, source: 'return 1', engine, runnerOptions: { ownershipLedger: ledger } });
    const { runner: child } = registry.create({
      projectSlug: TEST_PROJECT,
      source: 'return 1',
      engine,
      parent: { parentInstanceId: descriptor.instanceId, rootInstanceId: descriptor.instanceId, depth: 1 },
      runnerOptions: { ownershipLedger: ledger },
    });
    root['own']('S-MEMBER');
    expect(() => child['own']('S-MEMBER')).toThrow(/of this tree/);
    const rebuilt = new ScriptRunner({ store: new CheckpointStore(TEST_PROJECT, descriptor.instanceId), engine, ownershipLedger: ledger });
    expect(() => rebuilt['own']('S-MEMBER')).not.toThrow();
  });
});
