/**
 * RU-14 8th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.8.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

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
vi.mock('../../sessionService.js', () => ({ sessionService: { getSessionsDir: () => '' } }));

import { CheckpointStore } from '../checkpointStore.js';
import { dryRunScript } from '../dryRun.js';
import type { ScriptRunner } from '../hostRunner.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { ProductScriptEngine } from '../productEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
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

/** SDK-like: sessions materialize at the first prompt's acceptance; the
 * judge finds no transcript (the fresh-restart recovery). */
class DeferredNoTranscriptEngine extends CountingEngine {
  override async createSession(): Promise<string | null> {
    return null;
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    // The session id is minted at acceptance, as the SDK does.
    return super.send({ ...args, sessionId: args.sessionId ?? `sdk-${randomUUID().slice(0, 8)}` });
  }
  override async judge(): Promise<RecoveryJudgment> {
    return { verdict: 'not-delivered', evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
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

const ownedSessions = (runner: ScriptRunner) =>
  runner.events.filter((e) => e.startsWith('session-owned ')).map((e) => e.split(' ')[1]);

const failedRecords = (store: CheckpointStore) => store.load().filter((r) => r.type === 'call-failed');

// ------------------------------------------ #1 parallel replay order

describe('8th #1 — a parallel replay order never turns a recorded acquisition into a conflict', () => {
  it('the later holder replays first; the earlier (handed-away) one still replays', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'long' ? 600 : 0) });
    const body = (tail: string) => `
      const s = await api.session(); await s.prompt('seed'); await s.saveAs('n81'); await s.release();
      const [a, b] = await api.parallel([
        async () => {
          const o = await api.session(); await o.prompt('a1'); await o.prompt('a2');
          const t = await api.session({ name: 'n81' }); await t.prompt('ta'); await t.release(); return 'A';
        },
        async () => {
          const o2 = await api.session(); await o2.prompt('long');
          const u = await api.session({ name: 'n81' }); return await u.prompt('ub');
        },
      ]);
      ${tail}`;
    const { store, runner } = makeRunner('par8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(body(`throw new Error('stop');`))).status).toBe('error-paused');
    const out = await within(runner.resume(body(`return a + ':' + b;`)), 15_000);
    expect(out.status === 'completed' ? out.value : out).toBe('A:r(ub)#3');
    expect(engine.sends.get('ub')).toBe(1);
    expect(failedRecords(store)).toEqual([]);
  });
});

// ------------------------------------------ #2 recovery keeps the acquisition's position

describe('8th #2 — a fresh-restart recovery keeps where the session was acquired', () => {
  it('an edit of the recovered prompt does not drop the acquisition on a later resume', { timeout: LONG }, async () => {
    const body = (first: string) => `
      const s = await api.session();
      await s.prompt('${first}');
      await s.prompt('B');
      return 'ok';`;
    // gen1: the first prompt is accepted (session materialized), then fails.
    const g1Engine = new DeferredNoTranscriptEngine({ failFor: (p) => (p === 'A' ? { phase: 'after-accept', times: 1 } : undefined) });
    const { runner: g1 } = makeRunner('fresh8', g1Engine, {});
    const o1 = await g1.start(body('A'));
    expect(o1.status).toBe('error-paused');
    // gen2: recovery finds no transcript → a new session for the same call.
    const engine = new DeferredNoTranscriptEngine();
    const { runner: g2 } = makeRunner('fresh8', engine, { pauseAfterCompletedCalls: 1 });
    const o2 = await g2.resume(body('A'));
    expect(o2.status).toBe('paused');
    expect(g2.events.some((e) => e.startsWith('recovery-fresh-restart'))).toBe(true);
    // gen3: the recovered prompt is edited → runs fresh on that session.
    const { runner: g3 } = makeRunner('fresh8', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g3.resume(body('A2'))).status).toBe('paused');
    // gen4: the acquisition still replays — same session, no re-run.
    const { store, runner: g4 } = makeRunner('fresh8', engine, {});
    expect((await g4.resume(body('A2'))).status).toBe('completed');
    const completed = store.load().filter((r) => r.type === 'completed') as Array<{ prompt: string; sessionId: string }>;
    const a2 = completed.filter((r) => r.prompt === 'A2');
    const b = completed.filter((r) => r.prompt === 'B');
    expect(a2).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(b[0].sessionId).toBe(a2[0].sessionId);
    expect(engine.sends.get('A2')).toBe(1);
  });

  it('a call re-executed after the edit point keeps its NEW position across a reload (8th verify F1)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); const t = await api.session({ id: 'X81' }); await s.prompt('p'); throw new Error('stop');`;
    const v2 = (tail: string) => `const s = await api.session(); await s.prompt('warm');
      const t = await api.session({ id: 'X81' }); await t.prompt('a'); ${tail}`;
    const { runner } = makeRunner('reexec8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(v1)).status).toBe('error-paused');
    runner.releaseSession('X81'); // the user takes it back while stopped
    // The edit re-acquires X81 AFTER that release — a live handle.
    expect((await runner.resume(v2(`throw new Error('again');`))).status).toBe('error-paused');
    const { store, runner: again } = makeRunner('reexec8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await again.resume(v2(`return await t.prompt('b');`));
    expect(out.status === 'completed' ? out.value : out).toBe('r(b)#2');
    expect(failedRecords(store)).toEqual([]);
  });

  it('an acquisition an edit replaced takes the position of the new call', { timeout: LONG }, async () => {
    // The recorded session() call is replaced (a different acquisition at
    // the same key): the new record starts a new entry — it must not keep
    // the replaced call's position (the recovery rule above is for the SAME
    // call only).
    const engine = new CountingEngine();
    const v1 = `const s = await api.session({ id: 'OLD8' }); await s.prompt('p'); throw new Error('stop');`;
    const v2 = `const s = await api.session(); await s.prompt('p'); throw new Error('again');`;
    const { runner } = makeRunner('supersede8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(v1)).status).toBe('error-paused');
    const oldOrd = runner['callEntry']('session', 'main', 0).ord;
    expect((await runner.resume(v2)).status).toBe('error-paused');
    const entry = runner['callEntry']('session', 'main', 0);
    expect(entry.request).toBe('create');
    expect(entry.ord).toBeGreaterThan(oldOrd);
  });

  it('the live index and a reload agree on a re-executed acquisition over a stale placeholder (2nd verify #3)', { timeout: LONG }, async () => {
    writeFileSync(join(home(), 'a.txt'), 'A', 'utf8');
    writeFileSync(join(home(), 'b.txt'), 'B', 'utf8');
    const engine = new DeferredNoTranscriptEngine();
    const opts = () => ({ ownershipLedger: new SessionOwnershipLedger(), projectRoot: home() });
    // v1: a never-prompted (deferred) session at session#0, then X9.
    const v1 = `const d = await api.session(); const x = await api.session({ id: 'X9' }); await api.readProjectFile('a.txt'); throw new Error('stop');`;
    // v2: the file read diverges first; session#0 is now the X9 load.
    const v2 = (tail: string) => `await api.readProjectFile('b.txt'); const x = await api.session({ id: 'X9' }); await x.prompt('a'); ${tail}`;
    const { runner } = makeRunner('stale8', engine, opts());
    expect((await runner.start(v1)).status).toBe('error-paused');
    runner.releaseSession('X9');
    expect((await runner.resume(v2(`throw new Error('again');`))).status).toBe('error-paused');
    // Positions are compared by order: live and reloaded, the re-executed
    // load of X9 comes AFTER the user's release of it.
    const releasedAt = (r: ScriptRunner) => r['userReleasedSessions'].get('X9')![0];
    expect(runner['callEntry']('session', 'main', 0).ord).toBeGreaterThan(releasedAt(runner));
    const { store, runner: again } = makeRunner('stale8', engine, opts());
    again['loadIndexes']();
    expect(again['callEntry']('session', 'main', 0).ord).toBeGreaterThan(releasedAt(again));
    const { runner: third } = makeRunner('stale8', engine, opts());
    const out = await third.resume(v2(`return await x.prompt('b');`));
    expect(out.status === 'completed' ? out.value : out).toBe('r(b)#2');
    expect(failedRecords(store)).toEqual([]);
  });
});

// ------------------------------------------ 3rd verify #1: a marker masks earlier generations only

describe("8th verify-3 #1 — a divergence marker never masks what its own generation recorded", () => {
  it('a session added by the edit before the changed prompt survives the reload (no double send)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('A'); await s.prompt('B'); throw new Error('stop');`;
    const v2 = (tail: string) => `const s = await api.session(); await s.prompt('A');
      const t = await api.session(); await t.prompt('B2'); ${tail}`;
    const { runner } = makeRunner('mask8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(v1)).status).toBe('error-paused');
    expect((await runner.resume(v2(`throw new Error('again');`))).status).toBe('error-paused');
    const { store, runner: again } = makeRunner('mask8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await again.resume(v2(`return 'done';`));
    expect(out.status === 'completed' ? out.value : out).toBe('done');
    expect(engine.sends.get('B2')).toBe(1);
    expect(store.load().filter((r) => r.type === 'session-created')).toHaveLength(2);
  });

  it('a deferred session re-run by the edit keeps its session across later edits', { timeout: LONG }, async () => {
    const body = (first: string) => `const s = await api.session(); await s.prompt('${first}'); return await s.prompt('B');`;
    // gen1: the first prompt fails before acceptance — nothing materialized.
    const g1 = new DeferredNoTranscriptEngine({ failFor: (p) => (p === 'A1' ? { phase: 'before-accept', times: 99 } : undefined) });
    const { runner: r1 } = makeRunner('maskdef8', g1, { maxAutoResendRetries: 0 });
    expect((await r1.start(body('A1'))).status).toBe('error-paused');
    const engine = new DeferredNoTranscriptEngine();
    // gen2: edited first prompt → diverges; the session materializes on it.
    const { runner: r2 } = makeRunner('maskdef8', engine, { pauseAfterCompletedCalls: 1 });
    expect((await r2.resume(body('A2'))).status).toBe('paused');
    // gen3: edited again → runs fresh on the SAME session; gen4 completes.
    const { runner: r3 } = makeRunner('maskdef8', engine, { pauseAfterCompletedCalls: 1 });
    expect((await r3.resume(body('A3'))).status).toBe('paused');
    const { store, runner: r4 } = makeRunner('maskdef8', engine, {});
    expect((await r4.resume(body('A3'))).status).toBe('completed');
    const completed = store.load().filter((r) => r.type === 'completed') as Array<{ prompt: string; sessionId: string }>;
    const a3 = completed.filter((r) => r.prompt === 'A3');
    const b = completed.filter((r) => r.prompt === 'B');
    expect(a3).toHaveLength(1);
    expect(engine.sends.get('A3')).toBe(1);
    expect(b[b.length - 1].sessionId).toBe(a3[0].sessionId);
  });
});

describe('8th verify-4 — a marker keeps exactly what the diverging generation had judged', () => {
  it('a session hoisted above the edited prompt keeps its session (no third send)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('A'); const t = await api.session(); await t.prompt('B'); throw new Error('stop');`;
    const v2 = (tail: string) => `const s = await api.session(); const t = await api.session(); await s.prompt('A2'); await t.prompt('B'); ${tail}`;
    const { runner } = makeRunner('hoist8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(v1)).status).toBe('error-paused');
    expect((await runner.resume(v2(`throw new Error('again');`))).status).toBe('error-paused');
    const { store, runner: again } = makeRunner('hoist8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await again.resume(v2(`return 1;`))).status).toBe('completed');
    expect(engine.sends.get('B')).toBe(2); // v1's, and v2's fresh one after the divergence
    expect(store.load().filter((r) => r.type === 'session-created')).toHaveLength(2);
  });

  it('a parallel block hoisted above the edited prompt keeps its branches', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const par = `await api.parallel([async () => { const b = await api.session(); return await b.prompt('b0'); }]);`;
    const v1 = `const s = await api.session(); await s.prompt('A'); ${par} throw new Error('stop');`;
    const v2 = (tail: string) => `const s = await api.session(); ${par} await s.prompt('A2'); ${tail}`;
    const { runner } = makeRunner('hoistpar8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(v1)).status).toBe('error-paused');
    expect((await runner.resume(v2(`throw new Error('again');`))).status).toBe('error-paused');
    const { runner: again } = makeRunner('hoistpar8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await again.resume(v2(`return 1;`))).status).toBe('completed');
    expect(engine.sends.get('b0')).toBe(1);
  });

  it('a call the new timeline never judged is abandoned whatever its log position (recovery re-intent)', { timeout: LONG }, async () => {
    const judging = () =>
      new (class extends CountingEngine {
        override async judge(): Promise<RecoveryJudgment> {
          return { verdict: 'not-delivered', evidence: { transcriptFound: true, userRecordCount: 0, assistantInTurn: 0 } };
        }
      })();
    const body = (a: string, tail: string, guard = false) =>
      `const s = await api.session(); ${guard ? `try { await s.prompt('${a}'); } catch {}` : `await s.prompt('${a}');`} await s.prompt('B'); ${tail}`;
    // gen1: A fails (caught), B completes.
    const g1 = new CountingEngine({ failFor: (p) => (p === 'A' ? { phase: 'after-accept', times: 1 } : undefined) });
    const { runner: r1 } = makeRunner('reintent8', g1, {});
    expect((await r1.start(body('A', `throw new Error('stop');`, true))).status).toBe('error-paused');
    // gen2: the guard is gone — A's failure escapes and is withdrawn.
    const { runner: r2 } = makeRunner('reintent8', g1, {});
    expect((await r2.resume(body('A', `throw new Error('stop');`))).status).toBe('error-paused');
    // gen3: A is recovered (a new intent — its log position moves past B's).
    const engine = judging();
    const { runner: r3 } = makeRunner('reintent8', engine, { pauseAfterCompletedCalls: 1 });
    expect((await r3.resume(body('A', `throw new Error('stop');`))).status).toBe('paused');
    // gen4: A is edited — B, after it, belongs to the abandoned timeline.
    const { runner: r4 } = makeRunner('reintent8', engine, { pauseAfterCompletedCalls: 1 });
    expect((await r4.resume(body('A2', `return 1;`))).status).toBe('paused');
    const { runner: r5 } = makeRunner('reintent8', engine, {});
    expect((await r5.resume(body('A2', `return 1;`))).status).toBe('completed');
    expect(engine.sends.get('B')).toBe(1); // re-sent in the new timeline, not replayed from gen1
    expect(r5.events.some((e) => e.startsWith('cache-hit main:1'))).toBe(false);
  });
});

describe('8th verify-9 — a release counts the holders the recorded timeline keeps', () => {
  it('a fresh release before a later holder replays keeps the lock (same end state as uninterrupted)', { timeout: LONG }, async () => {
    const src = `
      await api.parallel([
        async () => {
          const o = await api.session();
          for (const p of ['q1', 'q2', 'q3', 'q4', 'q5']) await o.prompt(p);
          const t = await api.session({ id: 'Y9' }); await t.prompt('a8');
        },
        async () => {
          const o2 = await api.session(); await o2.prompt('slow');
          const x = await api.session({ id: 'Y9' }); await x.prompt('x1'); await x.release();
        },
      ]);
      throw new Error('stop');`;
    const run = async (id: string, pause: boolean) => {
      const engine = new CountingEngine({ delayFor: (p) => (p === 'slow' ? 700 : p === 'a8' ? 300 : 0) });
      const ledger = new SessionOwnershipLedger();
      const { runner } = makeRunner(id, engine, { ownershipLedger: ledger });
      const done = runner.start(src);
      if (pause) {
        await waitFor(() => (engine.sends.get('a8') ?? 0) === 1);
        await runner.pause();
        expect((await done).status).toBe('paused');
        expect(engine.sends.get('x1') ?? 0).toBe(0);
        expect((await within(runner.resume(src), 10_000)).status).toBe('error-paused');
      } else {
        expect((await done).status).toBe('error-paused');
      }
      return ledger.isOwned('Y9');
    };
    expect(await run('hold9a', false)).toBe(true);
    expect(await run('hold9b', true)).toBe(true);
  });

  it('a divergence abandoning the last recorded holder hands back what a held-back release released (verify-10 #2)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const v1 = `
      await api.parallel([
        async () => {
          const o = await api.session(); await new Promise((r) => setTimeout(r, 10)); await o.prompt('w1');
          const h = await api.session({ id: 'S3' }); await h.prompt('p1');
        },
        async () => { const o2 = await api.session(); await o2.prompt('b'); },
      ]);
      throw new Error('stop');`;
    // The edit changes b0's first prompt (after a wait) and no longer loads
    // S3; b1 now loads S3, uses it and releases it first.
    const v2 = `
      await api.parallel([
        async () => {
          const o = await api.session(); await new Promise((r) => setTimeout(r, 800)); await o.prompt('w1-edited');
        },
        async () => {
          const o2 = await api.session(); await o2.prompt('b');
          const x = await api.session({ id: 'S3' }); await x.prompt('x1'); await x.release();
        },
      ]);
      throw new Error('stop');`;
    const { runner } = makeRunner('drop10', engine, { ownershipLedger: ledger });
    expect((await runner.start(v1)).status).toBe('error-paused');
    expect(ledger.isOwned('S3')).toBe(true);
    expect((await within(runner.resume(v2), 10_000)).status).toBe('error-paused');
    expect(ledger.isOwned('S3')).toBe(false); // as an uninterrupted run of v2
  });

  it('a user release while running clears the recorded holders it killed (verify-10 #3)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const ledger = new SessionOwnershipLedger();
    const v1 = `
      await api.parallel([
        async () => { const h = await api.session({ id: 'S2' }); await h.prompt('h1'); },
        async () => 0,
      ]);
      throw new Error('stop');`;
    // b0's recorded holder replays only after a wait; b1 loads the session
    // fresh after the user's release and releases it first.
    const v2 = `
      await api.parallel([
        async () => { await new Promise((r) => setTimeout(r, 1200)); const h = await api.session({ id: 'S2' }); await h.prompt('h1'); },
        async () => {
          await new Promise((r) => setTimeout(r, 500));
          const x = await api.session({ id: 'S2' }); await x.prompt('x1'); await x.release();
        },
      ]);
      throw new Error('stop');`;
    const { runner } = makeRunner('user10', engine, { ownershipLedger: ledger });
    expect((await runner.start(v1)).status).toBe('error-paused');
    const done = runner.resume(v2);
    await new Promise((r) => setTimeout(r, 200));
    runner.releaseSession('S2'); // while the timer runs, before h replays
    expect((await within(done, 10_000)).status).toBe('error-paused');
    expect(ledger.isOwned('S2')).toBe(false);
  });

  it('holders of branches that ended are dropped — workers sharing a queue (verify-11 #1)', { timeout: LONG }, async () => {
    const scripts = { kid: `const s = await api.session({ id: 'C' }); return await s.prompt('kid-on-C');` };
    // Originally worker b1 finishes B first and takes C; on replay (cached,
    // lockstep) worker b0 takes it — b1's recorded holder never replays.
    const { registry, engine, shared, childSpawner } = tree(scripts, { delayFor: (p) => (p === 'on-C' ? 600 : p === 'on-A' ? 400 : 0) });
    const src = `
      const queue = ['A', 'B', 'C'];
      await api.parallel([0, 1].map(() => async () => {
        while (queue.length) { const id = queue.shift(); const s = await api.session({ id }); await s.prompt('on-' + id); await s.release(); }
      }));
      return await api.run('kid');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('on-C') ?? 0) === 1);
    await runner.pause();
    expect((await done).status).toBe('paused');
    const out = await within(runner.resume(src), 10_000);
    expect(out.status === 'completed' ? out.value : out).toMatch(/^r\(kid-on-C\)#/);
  });
});

describe('8th verify-5/6 — lock decisions never depend on replay order or the old timeline\'s future', () => {
  const v1 = `const s = await api.session(); await s.prompt('a'); await s.saveAs('n85'); await s.release();
    const t = await api.session({ name: 'n85' }); await t.prompt('t1'); await t.release(); throw new Error('stop');`;
  // The edit drops s.release(): the old release is a future this timeline
  // never reaches — no lock decision may depend on it.
  const v2 = `const s = await api.session(); await s.prompt('a'); await s.saveAs('n85');
    const t = await api.session({ name: 'n85' });
    await s.prompt('x');
    try { await t.prompt('y'); return 'both drove'; } catch (e) { return e.code; }`;

  it('an edited hand-off gives the same outcome uninterrupted and paused mid-run', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'x' ? 500 : 0) });
    const { runner: straight } = makeRunner('handoff85a', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await straight.start(v1)).status).toBe('error-paused');
    const direct = await straight.resume(v2);

    const { store, runner } = makeRunner('handoff85b', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await runner.start(v1)).status).toBe('error-paused');
    const g2 = runner.resume(v2);
    await waitFor(() => (engine.sends.get('x') ?? 0) === 2);
    await runner.pause();
    expect((await g2).status).toBe('paused');
    const out = await within(runner.resume(v2), 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe(direct.status === 'completed' ? direct.value : direct);
    expect(out.status === 'completed' ? out.value : out).toBe('both drove');
    // The recorded acquisitions never became failures.
    expect(store.load().filter((r) => r.type === 'call-failed')).toEqual([]);
  });

  it('a parallel hand-off resumes whichever branch replays first (plain pause, no edit)', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'slow' ? 600 : p === 'b1' ? 800 : 0) });
    const src = `
      const s = await api.session(); await s.prompt('seed'); await s.saveAs('nX'); await s.release();
      const [a, b] = await api.parallel([
        async () => {
          const t = await api.session({ name: 'nX' }); await t.prompt('a1');
          const o = await api.session(); await o.prompt('q1'); await o.prompt('q2'); await o.prompt('q3');
          await t.release(); return 'A';
        },
        async () => {
          const o2 = await api.session(); await o2.prompt('slow');
          const u = await api.session({ name: 'nX' }); await u.prompt('b1'); return await u.prompt('b2');
        },
      ]);
      return a + ':' + b;`;
    const { store, runner } = makeRunner('par86', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const done = runner.start(src);
    // Paused between B's two prompts: on resume b2 is B's first real drive,
    // while A's replayed acquisition (fewer calls ahead of it) arrives first.
    await waitFor(() => (engine.sends.get('b1') ?? 0) === 1);
    await runner.pause();
    expect((await done).status).toBe('paused');
    expect(engine.sends.get('b2') ?? 0).toBe(0);
    for (let i = 0; i < 2; i++) {
      const out = await within(runner.resume(src), 10_000);
      if (out.status === 'completed') {
        expect(out.value).toMatch(/^A:r\(b2\)/);
        break;
      }
      expect(out.status).toBe('completed');
    }
    expect(store.load().filter((r) => r.type === 'call-failed')).toEqual([]);
  });
});

// ------------------------------------------ #3 a replay conflict stops the instance

describe('8th #3 — another holder of a recorded session never turns the recorded acquisition into a failure', () => {
  it('the acquisition replays; driving the session is the conflict; resumes once the holder lets go', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `const s = await api.session(); await s.prompt('p1'); throw new Error('stop');`;
    const v2 = `let s; try { s = await api.session(); } catch (e) { return 'caught ' + e.code; }
      await s.prompt('p1'); return await s.prompt('p2');`;
    const { runner: r1 } = makeRunner('conflict8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    expect((await r1.start(v1)).status).toBe('error-paused');
    const sid = ownedSessions(r1)[0];
    // "Restart": a fresh ledger, and another tree takes the session first.
    const ledger = new SessionOwnershipLedger();
    ledger.own(sid, { instanceId: 'other-tree', projectSlug: TEST_PROJECT, hooks: { pendingRequestId: () => undefined } });
    const { store, runner: r2 } = makeRunner('conflict8', engine, { ownershipLedger: ledger });
    const out = await r2.resume(v2);
    // Not 'caught ...': the recorded acquisition replayed as it happened.
    expect(out.status).toBe('error-paused');
    // The fresh prompt's conflict escaped uncaught — withdrawn, not frozen.
    const retracted = store.load().filter((r) => r.type === 'call-failed-retracted').length;
    expect(retracted).toBe(failedRecords(store).length);
    ledger.release(sid);
    const out2 = await r2.resume(v2);
    expect(out2.status === 'completed' ? out2.value : out2).toBe('r(p2)#2');
  });
});

// ------------------------------------------ #4 restore re-locks stopped instances

describe('8th #4 — a restart keeps a stopped instance\'s sessions locked', () => {
  it('restore re-locks what the timeline holds; the resumed runner re-takes it as its own', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({});
    const v1 = `const s = await api.session(); await s.prompt('a');
      const r = await api.session(); await r.prompt('b'); await r.release();
      const u = await api.session(); await u.prompt('c');
      throw new Error('stop');`;
    const v2 = v1.replace(`throw new Error('stop');`, `return await s.prompt('d');`);
    const { descriptor, runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    expect((await runner.start(v1)).status).toBe('error-paused');
    const [sidS, sidR, sidU] = ownedSessions(runner);
    runner.releaseSession(sidU); // the user takes this one back

    const registry2 = new ScriptRunnerRegistry();
    const ledger2 = new SessionOwnershipLedger();
    registry2.restore(TEST_PROJECT, ledger2);
    expect(ledger2.isOwned(sidS)).toBe(true);
    expect(ledger2.ownerOf(sidS)?.memberInstanceId).toBe(descriptor.instanceId);
    expect(ledger2.isOwned(sidR)).toBe(false); // the script released it
    expect(ledger2.isOwned(sidU)).toBe(false); // the user released it
    expect(registry2.restoreFailures(TEST_PROJECT)).toEqual([]);

    const attached = registry2.attachRunner(TEST_PROJECT, descriptor.instanceId, engine, { ownershipLedger: ledger2 })!;
    const out = await within(attached.resume(v2), 10_000);
    expect(out.status === 'completed' ? out.value : out).toBe('r(d)#2');
    expect(ledger2.isOwned(sidS)).toBe(false); // released at the tree's end
  });
});

// ------------------------------------------ #5 unattended permission mode
// (2026-10 unattended-mode change, superseding the 8th-pass dontAsk pin:
// the default is now the project's EFFECTIVE mode, resolved per turn by
// resolveTurnMode — the constructor holds no fixed mode unless a caller
// explicitly injects one. What made the pin mandatory — nothing answered a
// parked approval — is resolved by the approval-path wiring; see
// sessionPermissionMode.test.ts for that contract's coverage.)

describe('8th #5 — the product engine permission-mode default (revised 2026-10)', () => {
  it('holds NO fixed mode by default; an explicit injection is honored', () => {
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    expect(engine['permissionMode']).toBeUndefined();
    const withMode = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home(), permissionMode: 'plan' });
    expect(withMode['permissionMode']).toBe('plan');
  });
});

describe('8th verify — the restore follows the runtime lock rule of the tree', () => {
  it("an ended tree's paused member is not re-locked (F2)", { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { kid: `const c = await api.session(); await c.prompt('k1'); await c.prompt('k2'); return 1;` },
      // x: the root must error-pause AFTER the kid sent k1 and BEFORE k1 ends.
      // 700 (was 300) leaves room for the kid's container start (54.4 — the
      // isolate adds ~35 ms per container) under full-suite load.
      { delayFor: (p) => (p === 'k1' ? 600 : p === 'k2' ? 800 : p === 'x' ? 700 : 0) },
    );
    const v1 = `const k = api.run('kid'); const s = await api.session(); await s.prompt('x'); throw new Error('boom');`;
    const v2 = `const s = await api.session(); await s.prompt('x'); return 1;`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(v1);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    expect((await within(done, 10_000)).status).toBe('error-paused');
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    const kid = registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!;
    await waitFor(() => kid.state === 'paused', 5_000);
    const kidSid = ownedSessions(kid)[0];
    // The edit drops run(): the kid is abandoned, the root completes and
    // hands the whole tree's locks back.
    expect((await within(runner.resume(v2), 10_000)).status).toBe('completed');
    expect(shared.ownershipLedger.isOwned(kidSid)).toBe(false);
    const ledger2 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger2);
    expect(ledger2.isOwned(kidSid)).toBe(false);

    // 2nd verify #2: the abandoned kid resumed on its own (a tree of one)
    // takes the session again and is paused holding it — a restart keeps
    // that lock although the root has ended.
    const resumed = kid.resume();
    // Asserted (10th pass — flaky under full-suite load): a pause landing
    // BEFORE k2 fired would test nothing and fail on the lock expectation.
    expect(await waitFor(() => (engine.sends.get('k2') ?? 0) === 1, 15_000)).toBe(true);
    await kid.pause();
    expect(kid.state).toBe('paused');
    expect(shared.ownershipLedger.isOwned(kidSid)).toBe(true);
    void resumed;
    const ledger3 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger3);
    expect(ledger3.ownerOf(kidSid)?.memberInstanceId).toBe(spawn.childInstanceId);
  });

  it('a session the runtime handed back at body end stays free after a restart (2nd verify #1)', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { kid: `const c = await api.session(); await c.prompt('k1'); await c.prompt('k2'); return 1;` },
      // x 700 (was 300): same ordering window as F2 above (54.4).
      { delayFor: (p) => (p === 'k1' ? 600 : p === 'k2' ? 1500 : p === 'x' ? 700 : 0) },
    );
    const v1 = `const k = api.run('kid'); const s = await api.session(); await s.prompt('x'); throw new Error('stop');`;
    // The edit never reaches the session() call: at body end nothing holds
    // it, so the runtime hands it back (no record) while the kid runs on.
    const v2 = `const k = api.run('kid'); return 1;`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(v1);
    expect(await waitFor(() => (engine.sends.get('k1') ?? 0) === 1, 15_000)).toBe(true);
    expect((await within(done, 10_000)).status).toBe('error-paused');
    const rootSid = ownedSessions(runner)[0];
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    const kid = registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!;
    const kidSid = ownedSessions(kid)[0];
    void runner.resume(v2);
    expect(await waitFor(() => runner.state === 'awaiting-children', 15_000)).toBe(true);
    expect(shared.ownershipLedger.isOwned(rootSid)).toBe(false);
    const ledger2 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger2);
    expect(ledger2.isOwned(rootSid)).toBe(false);
    expect(ledger2.ownerOf(kidSid)?.memberInstanceId).toBe(spawn.childInstanceId);
    expect(await waitFor(() => runner.state === 'completed', 15_000)).toBe(true);
  });

  it('a lost lock-table write never leaves a stale lock across restarts (3rd verify #2)', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({});
    const src = `const s = await api.session(); await s.prompt('a'); await s.prompt('b'); return 1;`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner, pauseAfterCompletedCalls: 1 } });
    expect((await runner.start(src)).status).toBe('paused');
    const sid = ownedSessions(runner)[0];
    // The table's temp path is blocked: the release at completion is lost.
    const tmp = join(home(), '.hammoc', 'script-runner', TEST_PROJECT, 'session-locks.json.tmp');
    mkdirSync(tmp);
    expect((await runner.resume(src)).status).toBe('completed');
    expect(shared.ownershipLedger.isOwned(sid)).toBe(false);
    rmSync(tmp, { recursive: true });
    const ledger2 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger2);
    expect(ledger2.isOwned(sid)).toBe(false); // the ended tree's entry is pruned
    const ledger3 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry().restore(TEST_PROJECT, ledger3);
    expect(ledger3.isOwned(sid)).toBe(false);
  });

  it("a live tree's completed member keeps its session locked (F3); the attached runner takes the entry over (F4)", { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({ kid: `const c = await api.session(); await c.prompt('k'); return 1;` });
    const src = `await api.run('kid'); const s = await api.session(); await s.prompt('x'); await s.prompt('y'); return 1;`;
    const { descriptor, runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine,
      runnerOptions: { ...shared, childSpawner, pauseAfterCompletedCalls: 2 },
    });
    expect((await runner.start(src)).status).toBe('paused');
    const spawn = new CheckpointStore(TEST_PROJECT, descriptor.instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    const kidSid = ownedSessions(registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!)[0];
    const rootSid = ownedSessions(runner)[0];
    expect(shared.ownershipLedger.isOwned(kidSid)).toBe(true);

    const registry2 = new ScriptRunnerRegistry();
    const ledger2 = new SessionOwnershipLedger();
    registry2.restore(TEST_PROJECT, ledger2);
    expect(ledger2.ownerOf(kidSid)?.memberInstanceId).toBe(spawn.childInstanceId);
    expect(ledger2.ownerOf(rootSid)?.memberInstanceId).toBe(descriptor.instanceId);
    // Attaching the root hands the entry from the restored stand-in to the
    // runner itself — it, not the stand-in, answers for the session.
    const standIn = ledger2.ownerOf(rootSid);
    registry2.attachRunner(TEST_PROJECT, descriptor.instanceId, engine, { ownershipLedger: ledger2 });
    expect(ledger2.ownerOf(rootSid)).not.toBe(standIn);
    expect(ledger2.ownerOf(rootSid)?.memberInstanceId).toBe(descriptor.instanceId);
  });
});

// ------------------------------------------ #6 error-pause stops the subtree

describe('8th #6 — an error-paused member stops its subtree too', () => {
  it('the running child pauses at its turn boundary instead of carrying on', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { kid: `const c = await api.session(); await c.prompt('k1'); await c.prompt('k2'); return 1;` },
      { delayFor: (p) => (p === 'k1' ? 600 : p === 'x' ? 300 : 0) },
    );
    const src = `const k = api.run('kid'); const s = await api.session(); await s.prompt('x'); throw new Error('boom');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    expect((await within(done, 10_000)).status).toBe('error-paused');
    const store = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId);
    const spawn = store.load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    const child = registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!;
    await waitFor(() => child.state !== 'running', 5_000);
    expect(child.state).toBe('paused');
    expect(engine.sends.get('k2') ?? 0).toBe(0);
  });
});

// ------------------------------------------ #7 failure tracking cost

describe('8th #7 — a catch-and-retry loop keeps no growing scan', () => {
  it('only unprogressed failures are tracked for the progress walk', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `let n = 0; for (let i = 0; i < 300; i++) { try { await api.readProjectFile('missing.txt'); } catch { n++; } }
      return n;`;
    const { runner } = makeRunner('loop8', engine, { ownershipLedger: new SessionOwnershipLedger() });
    let peak = 0;
    const note = runner['noteProgress'].bind(runner);
    runner['noteProgress'] = (path: string) => {
      peak = Math.max(peak, [...runner['unprogressed'].values()].reduce((a: number, s: Set<unknown>) => a + s.size, 0));
      note(path);
    };
    const out = await runner.start(src);
    expect(out.status === 'completed' ? out.value : out).toBe(300);
    expect(peak).toBeLessThanOrEqual(1);
  });
});

// ------------------------------------------ #8 dry run name loads

describe('8th #8 — a dry run mocks name loads like every other external effect', () => {
  it('an unlisted name resolves to a mock session; a null-listed one previews the unknown-name path', { timeout: LONG }, async () => {
    const src = `const s = await api.session({ name: 'prd-writer' }); return await s.prompt('hi');`;
    const ok = await dryRunScript(src, {});
    expect(ok.outcome.status === 'completed' ? ok.outcome.value : ok.outcome).toBe('r(hi)#1');
    const missing = await dryRunScript(src, { namedSessions: { 'prd-writer': null } });
    expect(missing.outcome.status).toBe('error-paused');
  });
});

// ------------------------------------------ owner decision: a branch that returned issues no new calls

describe('8th — a branch that returned issues no new calls (BRANCH_ENDED)', () => {
  it('un-awaited work making a NEW call after the parallel settled gets the defined error', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `
      let bg;
      await api.parallel([async () => {
        bg = (async () => { await new Promise((r) => setTimeout(r, 200)); const s = await api.session(); return await s.prompt('late'); })();
      }]);
      try { await bg; return 'ran'; } catch (e) { return e.code; }`;
    const { runner } = makeRunner('ended8', engine, {});
    const out = await runner.start(src);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_BRANCH_ENDED');
    expect(engine.sends.get('late') ?? 0).toBe(0);
  });

  it('calls recorded while the branch was live replay after the settle without error', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'slow' ? 700 : 0) });
    const body = (tail: string) => `
      let bg;
      await api.parallel([
        async () => {
          bg = (async () => { await new Promise((r) => setTimeout(r, 100)); const s = await api.session(); return await s.prompt('early'); })();
        },
        async () => { const o = await api.session(); await o.prompt('slow'); },
      ]);
      const v = await bg; ${tail}`;
    const { runner } = makeRunner('ended8b', engine, {});
    expect((await runner.start(body(`throw new Error('stop');`))).status).toBe('error-paused');
    expect(engine.sends.get('early')).toBe(1);
    // On resume the parallel settles at once (cached branches); bg's recorded
    // calls arrive after it and still replay.
    const out = await runner.resume(body(`return v;`));
    expect(out.status === 'completed' ? out.value : out).toBe('r(early)#1');
    expect(engine.sends.get('early')).toBe(1);
  });
});
