/**
 * RU-14 11th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.11.md). Numbers reference that verdict.
 */
import { describe, expect, it, vi } from 'vitest';

// #6 needs the checkpoint store's OWN append to fail mid-write (a partial
// line then ENOSPC) — only then does the store see the failure.
const fsFault = vi.hoisted(() => ({ partialThenFail: null as null | string, sealFails: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    appendFileSync: ((path: Parameters<typeof actual.appendFileSync>[0], data: Parameters<typeof actual.appendFileSync>[1], opts?: Parameters<typeof actual.appendFileSync>[2]) => {
      if (fsFault.sealFails > 0 && data === '\n') {
        fsFault.sealFails--;
        throw new Error('ENOSPC: no space left on device');
      }
      if (fsFault.partialThenFail !== null && typeof data === 'string' && data.includes('"type":"completed"')) {
        const partial = fsFault.partialThenFail;
        fsFault.partialThenFail = null;
        actual.appendFileSync(path, partial, opts);
        throw new Error('ENOSPC: no space left on device');
      }
      return actual.appendFileSync(path, data, opts);
    }) as typeof actual.appendFileSync,
  };
});

vi.mock('../../../handlers/websocket.js', () => ({
  createHeadlessStream: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(),
  isSessionStreaming: vi.fn(() => false),
  rekeyStream: vi.fn(),
  spawnSessionTurn: vi.fn(),
  stopSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({ buildStreamCallbacks: vi.fn() }));
vi.mock('../../chatService.js', () => ({ ChatService: vi.fn() }));
vi.mock('../../sessionService.js', () => ({ sessionService: { getSessionsDir: () => '' } }));

import { CheckpointStore } from '../checkpointStore.js';
import { ScriptRunner } from '../hostRunner.js';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    return super.send(args);
  }
}

const notDelivered = (): RecoveryJudgment => ({
  verdict: 'not-delivered',
  evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 },
});

// ------------------------------------------ #1 a terminal instance drops its indexes

describe('11th #1 — a completed instance drops its replay indexes but still answers a user release', () => {
  it('indexes are empty after completion; releaseSession reloads what it needs', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('drop11', new CountingEngine(), { ownershipLedger: ledger });
    const out = await runner.start(`const s = await api.session(); await s.prompt('a'); return 1;`);
    expect(out.status).toBe('completed');
    expect(runner['calls'].size).toBe(0);
    expect(runner['indexesLoaded']).toBe(false);
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    runner.releaseSession(sid); // reloads from disk, records the release
    expect(runner['store'].load().some((r) => r.type === 'session-user-released')).toBe(true);
  });
});

// ------------------------------------------ #2 a bind budget

describe('11th #2 — a loop binding unique names is a budget kill', () => {
  it('stops with a defined reason instead of rewriting the shared table without bound', { timeout: LONG }, async () => {
    const { runner } = makeRunner('binds11', new CountingEngine(), {});
    const out = await runner.start(`const s = await api.session(); await s.prompt('a'); for (let i = 0; i < 2000; i++) await s.saveAs('n' + i); return 1;`);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toMatch(/name bindings/);
  });
});

// ------------------------------------------ #3 no auto-resend under a pending pause

describe('11th #3 — a pre-acceptance failure under a pending pause is not resent', () => {
  it('the pause lands; the resume resends through recovery', { timeout: LONG }, async () => {
    let fail = true;
    const engine = new (class extends CountingEngine {
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
        if (args.prompt === 'p' && fail) {
          fail = false;
          await new Promise((r) => setTimeout(r, 400));
          throw Object.assign(new Error('transient'), { code: 'SCRIPT_RUNNER_ENGINE_ERROR' });
        }
        return super.send(args);
      }
      override async judge() {
        return notDelivered();
      }
    })();
    const src = `const s = await api.session(); return await s.prompt('p');`;
    const { runner } = makeRunner('nores11', engine, {});
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('p') ?? 0) === 1);
    await runner.pause();
    expect((await done).status).toBe('paused');
    expect(engine.sends.get('p')).toBe(1); // no resend under the pending pause
    const out = await runner.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('r(p)#1');
  });
});

// ------------------------------------------ #4 a determinism value is not progress

describe('11th #4 — a Date.now() inside a re-throwing catch does not mark the failure caught', () => {
  it('the wrapped failure is retracted so the resume retries', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ failFor: (p) => (p === 'bad' ? { phase: 'after-accept', times: 1 } : undefined) });
    const src = `const s = await api.session(); try { await s.prompt('bad'); } catch (e) { const t = Date.now(); throw new Error('wrapped ' + t); } return 1;`;
    const { store, runner } = makeRunner('wrap11', engine, {});
    expect((await runner.start(src)).status).toBe('error-paused');
    expect(store.load().some((r) => r.type === 'call-failed-retracted')).toBe(true);
  });
});

// ------------------------------------------ #5 a lost 'sent' after materialization

describe("11th #5 — a materialized session's first prompt is judged even when its 'sent' record was lost", () => {
  it('the accepted turn is not resent as fresh', { timeout: LONG }, async () => {
    class Deferred extends CountingEngine {
      override async createSession(): Promise<string | null> {
        return null;
      }
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        return super.send({ ...args, sessionId: args.sessionId ?? 'sdk-11' });
      }
      override async judge(): Promise<RecoveryJudgment> {
        return { verdict: 'completed', response: 'harvested', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
      }
    }
    const engine = new Deferred();
    const src = `const s = await api.session(); return await s.prompt('A');`;
    const { store, runner } = makeRunner('lostsent11', engine, {});
    const append = store.append.bind(store);
    let failOnce = true;
    store.append = (r) => {
      if (r.type === 'sent' && failOnce) {
        failOnce = false;
        throw new Error('ENOSPC');
      }
      append(r);
    };
    expect((await runner.start(src)).status).toBe('error-paused');
    const { runner: again } = makeRunner('lostsent11', engine, {});
    const out = await again.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('harvested');
    expect(engine.sends.get('A')).toBe(1);
  });
});

// ------------------------------------------ #6 a torn tail from a failed append

describe('11th #6 — a torn tail left by a failed append is re-sealed before the next record', () => {
  it("the resume's source snapshot is not welded onto the fragment", { timeout: LONG }, async () => {
    const engine = new (class extends CountingEngine {
      override async judge() {
        return notDelivered();
      }
    })();
    const v1 = `const s = await api.session(); await s.prompt('a'); return 1;`;
    const v2 = `const s = await api.session(); await s.prompt('a'); return 2;`;
    const { store, runner } = makeRunner('torn11', engine, {});
    fsFault.partialThenFail = '{"type":"completed","torn":tru'; // partial write, no newline
    expect((await runner.start(v1)).status).toBe('error-paused');
    expect((await runner.resume(v2)).status).toBe('completed');
    const sources = store.load().filter((r) => r.type === 'source') as Array<{ source: string }>;
    expect(sources[sources.length - 1].source).toBe(v2);
  });
});

// ------------------------------------------ #7 the user release is recorded first

describe('11th #7 — a user release whose record cannot be written changes nothing', () => {
  it('the ledger still holds the session; a retry releases it', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { store, runner } = makeRunner('urel11', new CountingEngine(), { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 });
    expect((await runner.start(`const s = await api.session(); await s.prompt('a'); await s.prompt('b'); return 1;`)).status).toBe('paused');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    const append = store.append.bind(store);
    let failOnce = true;
    store.append = (r) => {
      if (r.type === 'session-user-released' && failOnce) {
        failOnce = false;
        throw new Error('EBUSY');
      }
      append(r);
    };
    expect(() => runner.releaseSession(sid)).toThrow();
    expect(ledger.isOwned(sid)).toBe(true);
    runner.releaseSession(sid);
    expect(ledger.isOwned(sid)).toBe(false);
  });
});

// ------------------------------------------ #8 a turn delivered before the release is judged

describe('11th #8 — a pending turn delivered before the user release harvests its answer', () => {
  it('a completed turn in the transcript is the answer, not SESSION_RELEASED', { timeout: LONG }, async () => {
    const engine = new (class extends CountingEngine {
      override async judge(): Promise<RecoveryJudgment> {
        return { verdict: 'completed', response: 'harvested', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
      }
    })();
    const src = `const s = await api.session({ id: 'L11' }); return await s.prompt('first');`;
    const store = new CheckpointStore(TEST_PROJECT, 'rel11');
    store.init({ scriptName: null, displayName: 'rel11 #1', createdAt: new Date().toISOString(), state: 'error-paused', initialSource: src });
    store.append({ type: 'source', source: src, recordedAt: new Date().toISOString() });
    store.append({ type: 'session-loaded', path: 'main', seq: 0, sessionId: 'L11', request: 'id:L11' });
    store.append({ type: 'intent', path: 'main', seq: 0, sessionId: 'L11', prompt: 'first', promptUuid: 'u1', handle: 'main#0' });
    store.append({ type: 'sent', path: 'main', seq: 0, sessionId: 'L11', promptUuid: 'u1' });
    const ledger = new SessionOwnershipLedger();
    const runner = new ScriptRunner({ store, engine, ownershipLedger: ledger });
    runner.releaseSession('L11'); // the user takes the session back while stopped
    const out = await runner.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('harvested');
    expect(engine.sends.get('first') ?? 0).toBe(0);
  });
});

// ------------------------------------------ #9 the completed value survives a failed meta write

describe('11th #9 — a completed value is served from memory when the meta write failed', () => {
  it('waitForEnd returns the value, not undefined', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('fin11', new CountingEngine(), {});
    const update = store.updateState.bind(store);
    store.updateState = (state, reason, patch) => {
      if (state === 'completed') throw new Error('meta locked');
      return update(state, reason, patch);
    };
    const out = await runner.start(`return 42;`);
    expect(out.status === 'completed' ? out.value : out).toBe(42);
    expect((await runner.waitForEnd()).value).toBe(42);
  });
});

// ------------------------------------------ verify: follow-ups

describe('11th verify — follow-ups', () => {
  it('the bind budget is not double-counted across a pause/resume (F1)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('bindsreload11', new CountingEngine(), { pauseAfterCompletedCalls: 2 });
    const src = `const s = await api.session(); await s.prompt('a');
      for (let i = 0; i < 600; i++) await s.saveAs('n' + i);
      await s.prompt('b'); await s.saveAs('final'); return 1;`;
    expect((await runner.start(src)).status).toBe('paused');
    const out = await runner.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe(1);
  });

  it("a finished child's indexes are not resident after the parent harvested its result (F2)", { timeout: LONG }, async () => {
    const { ScriptRunnerRegistry } = await import('../scriptRunnerRegistry.js');
    const scripts: Record<string, string> = { kid: `const c = await api.session(); await c.prompt('k'); return 3;` };
    const registry = new ScriptRunnerRegistry();
    const engine = new CountingEngine();
    const shared = { ownershipLedger: new SessionOwnershipLedger(), resolveScript: (n: string) => scripts[n] };
    const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const src = `return await api.run('kid');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const out = await runner.start(src);
    expect(out.status === 'completed' ? out.value : out).toBe(3);
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    const kid = registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!;
    expect(kid['indexesLoaded']).toBe(false);
    expect(kid['calls'].size).toBe(0);
  });

  it('a released handle whose judgment cannot complete gets SESSION_RELEASED, not an error-pause (F3)', { timeout: LONG }, async () => {
    const engine = new (class extends CountingEngine {
      override async judge(args: { sessionReleased?: boolean }): Promise<RecoveryJudgment> {
        if (!args.sessionReleased) throw new Error('would have waited for a quiet transcript');
        const { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } = await import('../errors.js');
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.SESSION_STILL_ACTIVE, 'the user is chatting there');
      }
    })();
    const src = `const s = await api.session({ id: 'L11b' }); try { return await s.prompt('first'); } catch (e) { return e.code; }`;
    const store = new CheckpointStore(TEST_PROJECT, 'rel11b');
    store.init({ scriptName: null, displayName: 'rel11b #1', createdAt: new Date().toISOString(), state: 'error-paused', initialSource: src });
    store.append({ type: 'source', source: src, recordedAt: new Date().toISOString() });
    store.append({ type: 'session-loaded', path: 'main', seq: 0, sessionId: 'L11b', request: 'id:L11b' });
    store.append({ type: 'intent', path: 'main', seq: 0, sessionId: 'L11b', prompt: 'first', promptUuid: 'u1', handle: 'main#0' });
    store.append({ type: 'sent', path: 'main', seq: 0, sessionId: 'L11b', promptUuid: 'u1' });
    const runner = new ScriptRunner({ store, engine, ownershipLedger: new SessionOwnershipLedger() });
    runner.releaseSession('L11b');
    const out = await runner.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
  });

  it('a failing tail seal keeps the store unrepaired for the next append (F4)', { timeout: LONG }, async () => {
    const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const store = new CheckpointStore(TEST_PROJECT, 'seal11');
    store.init({ scriptName: null, displayName: 'seal11 #1', createdAt: new Date().toISOString(), state: 'created', initialSource: 'x' });
    const logPath = store['logPath'] as string;
    mkdirSync(join(logPath, '..'), { recursive: true });
    writeFileSync(logPath, '{"type":"torn', 'utf8'); // a torn tail, no newline
    fsFault.partialThenFail = null;
    // The seal (a lone newline) fails once, then writes succeed.
    fsFault.sealFails = 1;
    expect(() => store.append({ type: 'source', source: 'a', recordedAt: 't' })).toThrow();
    store.append({ type: 'source', source: 'b', recordedAt: 't' });
    const text = readFileSync(logPath, 'utf8');
    expect(text.startsWith('{"type":"torn\n')).toBe(true); // sealed before the record landed
    expect(store.load().some((r) => r.type === 'source' && (r as { source: string }).source === 'b')).toBe(true);
  });
});

describe('11th verify 2 — follow-ups', () => {
  it("a completed child's result survives a transient checkpoint read failure at harvest (1)", { timeout: LONG }, async () => {
    const { ScriptRunnerRegistry } = await import('../scriptRunnerRegistry.js');
    const scripts: Record<string, string> = { kid: `const c = await api.session(); await c.prompt('k'); return 3;` };
    const registry = new ScriptRunnerRegistry();
    const engine = new CountingEngine();
    const shared = { ownershipLedger: new SessionOwnershipLedger(), resolveScript: (n: string) => scripts[n] };
    const base = registry.childSpawner(TEST_PROJECT, engine, shared);
    const childSpawner = {
      ...base,
      spawn: (args: Parameters<typeof base.spawn>[0]) => {
        const r = base.spawn(args);
        const st = r.runner['store'] as CheckpointStore;
        const load = st.load.bind(st);
        let thrown = false;
        // Once the child is complete, its checkpoint is unreadable ONCE (an
        // indexer holding the file) — the parent's harvest must not care.
        st.load = () => {
          if (r.runner.state === 'completed' && !thrown) {
            thrown = true;
            throw new Error('EBUSY: resource busy');
          }
          return load();
        };
        return r;
      },
    };
    const src = `try { return await api.run('kid'); } catch (e) { return 'caught:' + e.code; }`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const out = await runner.start(src);
    expect(out.status === 'completed' ? out.value : out).toBe(3);
  });

  it('a terminal runner drops its reloaded indexes even when the release record cannot be written (2)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { store, runner } = makeRunner('relfail11', new CountingEngine(), { ownershipLedger: ledger });
    expect((await runner.start(`const s = await api.session(); await s.prompt('a'); return 1;`)).status).toBe('completed');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    const append = store.append.bind(store);
    store.append = (r) => {
      if (r.type === 'session-user-released') throw new Error('EBUSY');
      append(r);
    };
    expect(() => runner.releaseSession(sid)).toThrow();
    expect(runner['indexesLoaded']).toBe(false);
    expect(runner['calls'].size).toBe(0);
  });
});
