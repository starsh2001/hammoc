/**
 * RU-14 4th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.4.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { describe, expect, it, vi } from 'vitest';

// ISSUE-161: the spawn hands back its turn handle — the adapter stops THAT.
const spawnedTurn = vi.hoisted(() => ({ ended: new Promise<{ unfinished: boolean }>(() => undefined), stop: vi.fn() }));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(async () => ({ ok: true, sessionId: 'spawned-1', turn: spawnedTurn })),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({ buildStreamCallbacks: vi.fn() }));
vi.mock('../../chatService.js', () => ({ ChatService: vi.fn() }));
vi.mock('../../sessionService.js', () => ({ sessionService: { getSessionsDir: () => '/nowhere' } }));

import { CheckpointStore } from '../checkpointStore.js';
import { ScriptRunner } from '../hostRunner.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { ProductScriptEngine } from '../productEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, sleep, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  readonly modes: Array<{ prompt: string; mode: string; sessionId: string | null }> = [];
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    this.modes.push({ prompt: args.prompt, mode: args.mode, sessionId: args.sessionId });
    return super.send(args);
  }
}

/** SDK-like: sessions materialize at the first prompt's acceptance, with a
 * real id minted then. */
class DeferredEngine extends CountingEngine {
  private minted = 0;
  override async createSession(): Promise<string | null> {
    return null;
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    this.modes.push({ prompt: args.prompt, mode: args.mode, sessionId: args.sessionId });
    const minted = args.sessionId ? args : { ...args, sessionId: `deferred-${++this.minted}` };
    return MockScriptEngine.prototype.send.call(this, minted);
  }
}

function tree(scripts: Record<string, string>, engineOpts?: MockEngineOptions, extra?: { turnSlots?: TurnSlots }) {
  const registry = new ScriptRunnerRegistry();
  const engine = new CountingEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n], ...extra };
  const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  return { registry, engine, ledger, shared, childSpawner };
}

const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))]);

/** A paused instance whose checkpoint already holds `records` (crash fixtures). */
function seeded(instanceId: string, source: string, records: Parameters<CheckpointStore['append']>[0][]) {
  const store = new CheckpointStore(TEST_PROJECT, instanceId);
  store.init({ scriptName: null, displayName: `${instanceId} #1`, createdAt: new Date().toISOString(), state: 'paused', initialSource: source });
  store.append({ type: 'source', source, recordedAt: new Date().toISOString() });
  for (const r of records) store.append(r);
  return store;
}

function spawnedChildId(store: CheckpointStore, n = 0): string {
  const spawns = store.load().filter((r) => r.type === 'child-spawned') as Array<{ childInstanceId: string }>;
  return spawns[n].childInstanceId;
}

// ----------------------------------------------------- #1 tree budget pool

describe('4th #1 — the tree budget survives a pause→resume and a restart', () => {
  it('pause/resume of the root does not erase running children\'s spend', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      {
        c: `const s = await api.session(); let n = 0;
            try { for (let i = 0; i < 10; i++) { await s.prompt('x' + i + ':' + api.args.k); n++; } } catch (e) {}
            return n;`,
      },
      { delayFor: () => 80 },
    );
    const src = `const r = await api.parallel([() => api.run('c', { k: 'a' }), () => api.run('c', { k: 'b' })]); return r[0] + r[1];`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner, totalCallBudget: 8 } });
    void runner.start(src);
    await waitFor(() => engine.callCount >= 3);
    await runner.pause();
    const out = await within(runner.resume(), 15_000);
    expect(out.status).toBe('completed');
    // 8 total − 2 spawns = 6 engine sends across BOTH children, pause or not.
    expect(out.status === 'completed' ? out.value : null).toBe(6);
    expect(engine.callCount).toBe(6);
  });

  it('a completed child rebuilt after a restart reports its recorded spend', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({
      c: `const s = await api.session(); await s.prompt('one'); await s.prompt('two'); return 1;`,
    });
    const src = `return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    expect((await runner.start(src)).status).toBe('completed');
    const childId = spawnedChildId(new CheckpointStore(TEST_PROJECT, runner['store'].instanceId));
    const fresh = new ScriptRunnerRegistry().childSpawner(TEST_PROJECT, engine, shared).attach(childId);
    expect(fresh?.state).toBe('completed');
    expect(fresh?.sendsUsed).toBe(2);
  });
});

// ------------------------------------ #2 a pending pause is never withdrawn

describe('4th #2 — resuming during a child\'s pending pause delivers no stale replies', () => {
  it('a slot waiter refused under the pending pause does not reach the script', { timeout: LONG }, async () => {
    const slots = new TurnSlots(2);
    const { registry, engine, shared, childSpawner } = tree(
      {
        w: `const a = await api.session(); const b = await api.session(); const c = await api.session();
            const r = await api.parallel([() => a.prompt('slow'), () => b.prompt('mid'), () => c.prompt('queued')]);
            return r.join(',');`,
      },
      { delayFor: (p) => (p === 'slow' ? 900 : p === 'mid' ? 150 : 0) },
      { turnSlots: slots },
    );
    const src = `return await api.run('w');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => (engine.sends.get('slow') ?? 0) === 1 && (engine.sends.get('mid') ?? 0) === 1);
    await runner.pause();
    await sleep(350); // 'mid' done → 'queued' woke from the slot under the pending pause
    const out = await within(runner.resume(), 10_000);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('r(slow)#1,r(mid)#1,r(queued)#1');
  });
});

// ---------------------------------- #3 branches born after a divergence

describe('4th #3 — a parallel branch opened after its parent diverged runs fresh', () => {
  it('the edited plan is not followed by the pre-edit implementation from cache', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const body = (plan: string) => `
      const s = await api.session();
      await s.prompt('${plan}');
      const [r] = await api.parallel([() => s.prompt('implement')]);
      return r;`;
    const { runner: g1 } = makeRunner('branch3', engine, { pauseAfterCompletedCalls: 2 });
    expect((await g1.start(body('plan X'))).status).toBe('paused');
    const { runner: g2 } = makeRunner('branch3', engine, { pauseAfterCompletedCalls: 2 });
    expect((await g2.resume(body('plan Y'))).status).toBe('paused');
    expect(engine.sends.get('implement')).toBe(2);
    // The marker persists: a third generation replays the NEW implementation.
    const { runner: g3 } = makeRunner('branch3', engine, {});
    const out = await g3.resume(body('plan Y'));
    expect(out.status === 'completed' ? out.value : null).toBe('r(implement)#4');
    expect(engine.sends.get('implement')).toBe(2);
  });
});

// ----------------------------------- #4 resume skips abandoned children

describe('4th #4 — resuming the tree does not revive a child an edit abandoned', () => {
  it('the old paused child stays paused while the new one completes', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('work:' + api.args.v); return api.args.v;` },
      { delayFor: (p) => (p.startsWith('work:') ? 400 : 0) },
    );
    const v1 = `return await api.run('c', { v: 1 });`;
    const v2 = `const p = api.run('c', { v: 2 }); return 'ok';`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('work:1') ?? 0) === 1);
    await runner.pause();
    const rootStore = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId);
    const c1 = registry.get(TEST_PROJECT, spawnedChildId(rootStore, 0))!.runner!;
    await waitFor(() => c1.state === 'paused');
    const done = runner.resume(v2); // diverged call → C2; the root body ends into awaiting-children
    await waitFor(() => runner.state === 'awaiting-children');
    await runner.pause();
    const c2 = registry.get(TEST_PROJECT, spawnedChildId(rootStore, 1))!.runner!;
    await waitFor(() => c2.state === 'paused');
    await runner.resume();
    const out = await within(done, 10_000);
    expect(out.status).toBe('completed');
    expect(c1.state).toBe('paused');
  });
});

// ----------------------------- #5 a user release reaches the child's handle

describe('4th #5 — releasing a session on the root kills the child\'s handle too', () => {
  it('the child\'s next prompt fails SESSION_RELEASED and the release is recorded', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      {
        // 5th-pass #12: the release also cuts the turn running on the
        // session — 'hold' itself fails SESSION_RELEASED.
        c: `const s = await api.session(); await s.prompt('first');
            try { await s.prompt('hold'); await s.prompt('second'); return 'no'; } catch (e) { return e.code; }`,
      },
      { delayFor: (p) => (p === 'hold' ? 500 : 0) },
    );
    const src = `return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('hold') ?? 0) === 1);
    const sid = runner.ownedSessionIds()[0];
    runner.releaseSession(sid);
    expect(ledger.isOwned(sid)).toBe(false);
    const out = await within(done, 10_000);
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(engine.sends.get('second')).toBeUndefined();
    const childStore = new CheckpointStore(TEST_PROJECT, spawnedChildId(new CheckpointStore(TEST_PROJECT, runner['store'].instanceId)));
    expect(childStore.load().some((r) => r.type === 'session-user-released' && r.sessionId === sid)).toBe(true);
  });
});

// ------------------------------------------- #6 failure replay checks target

describe('4th #6 — a recorded failure replays only for the same target session', () => {
  it('moving the failed call to another handle sends it fresh', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ failFor: (p) => (p === 'same' ? { phase: 'after-accept', times: 1 } : undefined) });
    const src1 = `
      const a = await api.session(); const b = await api.session(); let r;
      try { await a.prompt('same'); } catch (e) { r = 'caught'; }
      await b.prompt('other'); return r ?? 'ok';`;
    const src2 = src1.replace(`a.prompt('same')`, `b.prompt('same')`);
    const { runner: g1 } = makeRunner('failtarget', engine, { maxAutoResendRetries: 0, pauseAfterCompletedCalls: 1 });
    expect((await g1.start(src1)).status).toBe('paused');
    const { runner: g2 } = makeRunner('failtarget', engine, { maxAutoResendRetries: 0 });
    const out = await g2.resume(src2);
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
    expect(engine.sends.get('same')).toBe(2);
  });
});

// ---------------------------------- #7 a stale judgment does not act

describe('4th #7 — a recovery judgment that outlives its generation is discarded', () => {
  it('pause while judging → edited resume: the old call is never re-sent', { timeout: LONG }, async () => {
    let releaseJudge!: () => void;
    const gate = new Promise<void>((r) => (releaseJudge = r));
    const engine = new (class extends CountingEngine {
      override async judge(): Promise<RecoveryJudgment> {
        await gate;
        return { verdict: 'interrupted', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
      }
    })({ delayFor: (p) => (p === 'NEW' ? 500 : 0) });
    const srcOld = `const s = await api.session(); return await s.prompt('OLD');`;
    const srcNew = `const s = await api.session(); const t = await api.session(); return await t.prompt('NEW');`;
    const store = seeded('stalejudge', srcOld, [
      { type: 'session-created', path: 'main', seq: 0, sessionId: 'S-OLD', request: 'create' },
      { type: 'intent', path: 'main', seq: 0, sessionId: 'S-OLD', prompt: 'OLD', promptUuid: 'u1' },
      { type: 'sent', path: 'main', seq: 0, sessionId: 'S-OLD', promptUuid: 'u1' },
    ]);
    const runner = new ScriptRunner({ store, engine, ownershipLedger: new SessionOwnershipLedger() });
    void runner.resume(srcOld);
    await waitFor(() => runner.events.some((e) => e.startsWith('session-replayed')));
    await sleep(100);
    await runner.pause();
    const done = runner.resume(srcNew);
    // Release while the new generation is live with its handles rebuilt —
    // the window where the stale judgment could still act.
    await waitFor(() => (engine.sends.get('NEW') ?? 0) === 1);
    releaseJudge();
    const out = await within(done, 10_000);
    await sleep(200);
    expect(out.status === 'completed' ? out.value : null).toBe('r(NEW)#1');
    expect(engine.sends.get('OLD')).toBeUndefined();
  });
});

// ----------------------------------- #8 a deferred handle is not a wildcard

describe('4th #8 — an unmaterialized handle does not match a record on a real session', () => {
  it('a sibling branch does not replay the old named session\'s answer', { timeout: LONG }, async () => {
    const engine = new DeferredEngine();
    new NamedSessionStore(TEST_PROJECT).bind('foo', 'mock-foo');
    const body = (open: string) => `
      let give; const sp = new Promise((r) => (give = r));
      const [, x] = await api.parallel([
        async () => { give(await api.session(${open})); },
        async () => { const s = await sp; return s.prompt('x'); },
      ]);
      return x;`;
    const { runner: g1 } = makeRunner('wild8', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g1.start(body(`{ name: 'foo' }`))).status).toBe('paused');
    const { runner: g2 } = makeRunner('wild8', engine, {});
    const out = await g2.resume(body(''));
    expect(out.status).toBe('completed');
    expect(engine.sends.get('x')).toBe(2);
    expect(engine.modes.filter((m) => m.prompt === 'x').map((m) => m.sessionId)).toEqual(['mock-foo', null]);
  });
});

// ------------------------------------------ #9 a dead ② stays a ②

describe('4th #9 — a continue attempt that died before its nudge landed continues again', () => {
  it('the next recovery sends a continuation, not the original prompt', { timeout: LONG }, async () => {
    const engine = new (class extends CountingEngine {
      override async judge(): Promise<RecoveryJudgment> {
        return { verdict: 'not-delivered', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 0 } };
      }
    })();
    const src = `const s = await api.session(); return await s.prompt('task');`;
    const store = seeded('cont9', src, [
      { type: 'session-created', path: 'main', seq: 0, sessionId: 'S1', request: 'create' },
      { type: 'intent', path: 'main', seq: 0, sessionId: 'S1', prompt: 'task', promptUuid: 'u1' },
      { type: 'sent', path: 'main', seq: 0, sessionId: 'S1', promptUuid: 'u1' },
      { type: 'intent', path: 'main', seq: 0, sessionId: 'S1', prompt: 'task', promptUuid: 'u2', continuation: true },
    ]);
    const runner = new ScriptRunner({ store, engine, ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.resume(src);
    expect(out.status).toBe('completed');
    expect(engine.modes).toEqual([{ prompt: 'task', mode: 'continue', sessionId: 'S1' }]);
    expect(runner.callOutcomes.map((o) => o.outcome)).toEqual(['recovered-continue']);
  });
});

// ------------------------------------- #10 non-prompt failures replay

describe('4th #10 — a caught acquisition failure keeps its control flow on replay', () => {
  it('a name that became resolvable later does not flip the caught branch', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `
      let s;
      try { s = await api.session({ name: 'shared' }); } catch (e) { s = await api.session(); }
      await s.prompt('X'); return 'ok';`;
    const { runner: g1 } = makeRunner('opfail', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g1.start(src)).status).toBe('paused');
    new NamedSessionStore(TEST_PROJECT).bind('shared', 'mock-shared');
    const { runner: g2 } = makeRunner('opfail', engine, {});
    const out = await g2.resume(src);
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
    expect(engine.sends.get('X')).toBe(1);
  });

  it('a refused replay re-own, once retracted, replays the ORIGINAL session', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const src = `const s = await api.session(); await s.prompt('a'); await s.prompt('b'); return 'ok';`;
    const { runner: g1 } = makeRunner('reown', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 });
    expect((await g1.start(src)).status).toBe('paused');
    const sid = g1.ownedSessionIds()[0];
    ledger.release(sid);
    ledger.own(sid, { instanceId: 'other-tree', projectSlug: TEST_PROJECT, hooks: { pendingRequestId: () => undefined } });
    const { runner: g2 } = makeRunner('reown', engine, { ownershipLedger: ledger });
    expect((await g2.resume(src)).status).toBe('error-paused');
    ledger.release(sid);
    const { runner: g3 } = makeRunner('reown', engine, { ownershipLedger: ledger });
    const out = await g3.resume(src);
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
    expect(engine.sends.get('a')).toBe(1);
    expect(engine.modes.find((m) => m.prompt === 'b')?.sessionId).toBe(sid);
  });

  it('an UNCAUGHT acquisition failure is retracted and retried on resume', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `const s = await api.session({ name: 'later' }); return 'ok';`;
    const { runner: g1 } = makeRunner('opretract', engine, {});
    expect((await g1.start(src)).status).toBe('error-paused');
    new NamedSessionStore(TEST_PROJECT).bind('later', 'mock-later');
    const { runner: g2 } = makeRunner('opretract', engine, {});
    const out = await g2.resume(src);
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
  });
});

// ----------------------------- #12 a crash during a pending pause is loud

describe('4th #12 — a container crash under a pending pause is an error-pause', () => {
  it('the crash reason is kept instead of a silent paused', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'slow' ? 600 : 0) });
    const { runner } = makeRunner('crash12', engine, {});
    const done = runner.start(`
      const s = await api.session();
      await api.parallel([() => s.prompt('slow'), async () => { await new Promise((r) => setTimeout(r, 200)); }]);
      return 1;`);
    await waitFor(() => (engine.sends.get('slow') ?? 0) === 1);
    void runner.pause().catch(() => undefined);
    // Story 54.4 (SM Decision 8): the script has no process.exit — the crash
    // under the pending pause comes from outside, killing the container.
    runner['child']!.kill('SIGKILL');
    const out = await within(done, 10_000);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('exited unexpectedly');
  });
});

// ------------------------------- #13 a failed determinism write stops loudly

describe('4th #13 — a time/random record that cannot be written error-pauses', () => {
  it('the script does not run on with an unrecorded value', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const { store, runner } = makeRunner('detfail', engine, {});
    const append = store.append.bind(store);
    store.append = (r) => {
      if (r.type === 'determinism') throw new Error('disk full');
      append(r);
    };
    const out = await runner.start(`const t = Date.now(); const s = await api.session(); await s.prompt('p' + t); return 1;`);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('disk full');
    expect(engine.callCount).toBe(0);
  });
});

// --------------------------------------- #14 late acceptance is dropped

describe('4th #14 — an acceptance arriving after the host cut the turn records nothing', () => {
  it('no session-created / sent lands for the abandoned attempt', { timeout: LONG }, async () => {
    const engine = new (class extends DeferredEngine {
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        await sleep(300);
        await args.onAccepted?.('late-session');
        return { sessionId: 'late-session', response: 'late' };
      }
    })();
    const { store, runner } = makeRunner('late14', engine, {});
    const outPromise = runner.start(`const s = await api.session(); return await s.prompt('p');`);
    // Cut the in-flight attempt from the host side (the per-turn timeout is
    // retired — abort/error-pause are what settle an attempt early now).
    expect(await waitFor(() => runner.events.includes('intent main:0'))).toBe(true);
    runner.abort('cut mid-turn');
    const out = await outPromise;
    expect(out.status).toBe('aborted');
    await sleep(400);
    expect(store.load().some((r) => (r.type === 'session-created' || r.type === 'sent') && 'sessionId' in r && r.sessionId === 'late-session')).toBe(false);
    expect(runner.events).toContain('late-acceptance-ignored main:0');
  });
});

// ------------------------------------------ #15 fork names its origin

describe('4th #15 — pointing a fork at another origin is an edit', () => {
  it('the fork is re-issued from the new origin instead of replayed', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const body = (origin: string) => `
      const a = await api.session(); await a.prompt('A');
      const b = await api.session(); await b.prompt('B');
      const c = await api.session({ fork: ${origin} }); return await c.prompt('C');`;
    const { runner: g1 } = makeRunner('fork15', engine, { pauseAfterCompletedCalls: 3 });
    expect((await g1.start(body('a'))).status).toBe('paused');
    expect(engine.forkCalls).toBe(1);
    const { runner: g2 } = makeRunner('fork15', engine, {});
    const out = await g2.resume(body('b'));
    expect(out.status).toBe('completed');
    expect(engine.forkCalls).toBe(2);
    expect(engine.sends.get('C')).toBe(2);
  });
});

// ------------------------------ #16 never-started child without a script

describe('4th #16 — a never-started child whose saved script is gone still starts', () => {
  it('the source recorded at registration backs the reattach', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const kidSrc = `const s = await api.session(); await s.prompt('kid'); return 'kid-done';`;
    const opts = { ownershipLedger: ledger, resolveScript: () => undefined };
    const { descriptor: kid } = registry.create({
      projectSlug: TEST_PROJECT,
      source: kidSrc,
      engine,
      scriptName: 'kid',
      parent: { parentInstanceId: 'root16', rootInstanceId: 'root16', depth: 1 },
      invocationArgs: null,
      callBudget: 100,
      runnerOptions: opts,
    });
    const rootSrc = `return await api.run('kid');`;
    const store = seeded('root16', rootSrc, [
      { type: 'child-spawned', path: 'main', seq: 0, childInstanceId: kid.instanceId, scriptName: 'kid', args: null },
    ]);
    const root = new ScriptRunner({ store, engine, ...opts, childSpawner: registry.childSpawner(TEST_PROJECT, engine, opts) });
    const out = await within(root.resume(rootSrc), 10_000);
    expect(out.status === 'completed' ? out.value : null).toBe('kid-done');
  });
});

// -------------------------- #17 a failed acceptance write stops the turn

describe('4th #17 — the product engine stops a spawned turn whose acceptance failed', () => {
  it('the spawned turn is stopped before the rejection', async () => {
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: '/tmp' });
    await expect(
      engine.send({
        sessionId: null,
        prompt: 'p',
        promptUuid: 'u',
        mode: 'normal',
        onAccepted: async () => {
          throw new Error('EBUSY');
        },
      }),
    ).rejects.toThrow('EBUSY');
    // ISSUE-161: THIS turn's stop — never the session-wide stop, which would
    // also clear the session's queued messages.
    expect(spawnedTurn.stop).toHaveBeenCalledTimes(1);
  });
});

// ----------------------------------------- #18 array serialization edges

describe('4th #18 — arrays lose nothing silently across the boundary', () => {
  for (const [label, expr] of [
    ['an extra property', `const a = [1]; a.extra = 'x'; return a;`],
    ['a symbol key', `const a = [1]; a[Symbol('s')] = 'x'; return a;`],
    ['a hole', `return [1, , 3];`],
  ] as const) {
    it(`${label} fails loudly`, { timeout: LONG }, async () => {
      const { runner } = makeRunner(`arr-${label.replace(/\W/g, '')}`, new CountingEngine(), {});
      const out = await runner.start(expr);
      expect(out.status).toBe('error-paused');
      expect(runner.stateReason()).toContain('SCRIPT_RUNNER_NONSERIALIZABLE');
    });
  }
});

// ------------------ verification pass on the 4th-pass fixes (pre-commit)

describe('4th verify — branch abandonment is judged from the recorded opening position', () => {
  it('a timeline that stopped before re-opening the branch still drops the old branch', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const body = (plan: string) => `
      const s = await api.session();
      await s.prompt('${plan}');
      await s.prompt('step');
      const [r] = await api.parallel([() => s.prompt('implement')]);
      return r;`;
    const { runner: g1 } = makeRunner('vbranch1', engine, { pauseAfterCompletedCalls: 3 });
    expect((await g1.start(body('plan X'))).status).toBe('paused');
    const { runner: g2 } = makeRunner('vbranch1', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g2.resume(body('plan Y'))).status).toBe('paused'); // stopped before parallel()
    const { runner: g3 } = makeRunner('vbranch1', engine, {});
    const out = await g3.resume(body('plan Y'));
    expect(out.status === 'completed' ? out.value : null).toBe('r(implement)#6');
    expect(engine.sends.get('implement')).toBe(2);
  });

  it('a branch opened BEFORE the divergence point keeps its cache across generations', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const body = (last: string) => `
      const s = await api.session(); const t = await api.session();
      const [r] = await api.parallel([() => t.prompt('side')]);
      await s.prompt('${last}');
      return r;`;
    const { runner: g1 } = makeRunner('vbranch2', engine, { pauseAfterCompletedCalls: 2 });
    expect((await g1.start(body('M1'))).status).toBe('paused');
    const { runner: g2 } = makeRunner('vbranch2', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g2.resume(body('M2'))).status).toBe('paused');
    const { runner: g3 } = makeRunner('vbranch2', engine, {});
    expect((await g3.resume(body('M2'))).status).toBe('completed');
    expect(engine.sends.get('side')).toBe(1);
  });
});

describe('4th verify — a caught fork failure on an unmaterialized origin replays unchanged', () => {
  it('no divergence, no second fork, the caught branch is kept', { timeout: LONG }, async () => {
    const engine = new DeferredEngine();
    const src = `
      const a = await api.session(); let b; let how;
      try { b = await api.session({ fork: a }); how = 'direct'; }
      catch (e) { await a.prompt('hi'); b = await api.session({ fork: a }); how = 'caught'; }
      await b.prompt('C'); return how;`;
    const { runner: g1 } = makeRunner('vfork', engine, { pauseAfterCompletedCalls: 2 });
    const o1 = await g1.start(src);
    expect(o1.status).toBe('paused');
    const { runner: g2 } = makeRunner('vfork', engine, {});
    const out = await g2.resume(src);
    expect(out.status === 'completed' ? out.value : null).toBe('caught');
    expect(engine.forkCalls).toBe(1);
    expect(engine.sends.get('C')).toBe(1);
  });
});

describe('4th verify — a failure recorded before its handle materialized is bound to that handle', () => {
  it('moving it to another (materialized) handle sends fresh', { timeout: LONG }, async () => {
    const engine = new DeferredEngine({ failFor: (p) => (p === 'p' ? { phase: 'before-accept', times: 1 } : undefined) });
    const src1 = `
      const a = await api.session(); const b = await api.session();
      await b.prompt('warm'); let r;
      try { await a.prompt('p'); } catch (e) { r = 'caught'; }
      await b.prompt('q'); return r ?? 'ok';`;
    const src2 = src1.replace(`a.prompt('p')`, `b.prompt('p')`);
    const { runner: g1 } = makeRunner('vnull', engine, { maxAutoResendRetries: 0, pauseAfterCompletedCalls: 2 });
    const o1 = await g1.start(src1);
    expect(o1.status).toBe('paused');
    const { runner: g2 } = makeRunner('vnull', engine, { maxAutoResendRetries: 0 });
    const out = await g2.resume(src2);
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
    expect(engine.sends.get('p')).toBe(2);
  });
});

describe('4th verify-2 — follow-ups from the re-verification', () => {
  it('a branch re-opened under a diverged parent never mixes generations', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const body = (setup: boolean) => `
      const s = await api.session(); const t = await api.session();
      ${setup ? "await s.prompt('setup');" : ''}
      const [r] = await api.parallel([async () => (await t.prompt('b1')) + '/' + (await t.prompt('b2'))]);
      await s.prompt('sum');
      return r;`;
    const { runner: g1 } = makeRunner('vmix', engine, { pauseAfterCompletedCalls: 3 });
    expect((await g1.start(body(false))).status).toBe('paused');
    const { runner: g2 } = makeRunner('vmix', engine, { pauseAfterCompletedCalls: 2 });
    expect((await g2.resume(body(true))).status).toBe('paused'); // setup + b1, then stop
    const { runner: g3 } = makeRunner('vmix', engine, {});
    const out = await g3.resume(body(true));
    expect(out.status === 'completed' ? out.value : null).toBe('r(b1)#3/r(b2)#4');
    expect(engine.sends.get('b1')).toBe(2);
    expect(engine.sends.get('b2')).toBe(2);
  });
});

// ------------- 5th-pass consolidation: abandoned children auto-pause (2nd #18 root fix)

describe('5th — a child an edit abandoned is paused, not left running', () => {
  it('divergence at the run() call pauses the old running child and its locks stop being driven', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      { c: `const s = await api.session(); for (let i = 0; i < 6; i++) await s.prompt('w' + i + ':' + api.args.v); return api.args.v;` },
      { delayFor: (p) => (p.startsWith('w') ? 150 : 0) },
    );
    const v1 = `return await api.run('c', { v: 1 });`;
    const v2 = `return await api.run('c', { v: 2 });`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('w0:1') ?? 0) === 1);
    // The root stops for its own reason (no cascade) — C1 keeps running.
    runner['enterErrorPause']('root-only failure');
    const rootStore = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId);
    const c1 = registry.get(TEST_PROJECT, spawnedChildId(rootStore, 0))!.runner!;
    expect(c1.state).toBe('running');
    const out = await within(runner.resume(v2), 15_000);
    expect(out.status === 'completed' ? out.value : null).toBe(2);
    expect(runner.events.some((e) => e.startsWith('child-abandoned main:0'))).toBe(true);
    await waitFor(() => c1.state === 'paused');
    expect(c1.state).toBe('paused');
    const sentAfter = engine.sends.get('w5:1') ?? 0;
    expect(sentAfter).toBe(0); // C1 stopped at its turn boundary instead of running to the end
    // The root ended: its batch release unlocked everything, and the paused
    // orphan drives nothing on those sessions.
    expect(ledger.sessionsOwnedBy(runner['store'].instanceId)).toEqual([]);
  });

  it('a live child the new timeline never reaches is paused when the body ends', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); for (let i = 0; i < 6; i++) await s.prompt('k' + i); return 1;` },
      { delayFor: (p) => (p.startsWith('k') ? 150 : 0) },
    );
    const v1 = `const s = await api.session(); await s.prompt('lead'); return await api.run('c');`;
    const v2 = `const s = await api.session(); await s.prompt('LEAD'); return 'no-run';`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('k0') ?? 0) === 1);
    runner['enterErrorPause']('root-only failure');
    const c1 = registry.get(TEST_PROJECT, spawnedChildId(new CheckpointStore(TEST_PROJECT, runner['store'].instanceId), 0))!.runner!;
    const out = await within(runner.resume(v2), 15_000);
    expect(out.status === 'completed' ? out.value : null).toBe('no-run');
    await waitFor(() => c1.state === 'paused');
    expect(runner.events.some((e) => e.startsWith('child-abandoned unreached'))).toBe(true);
    expect(engine.sends.get('k5') ?? 0).toBe(0);
  });
});
