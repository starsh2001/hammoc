/**
 * Story 61.12 — the runner's fork connected to the product engine's shape:
 *  - `session({ fork, at })`: the fork point is validated before any record
 *    is consulted, reaches the engine, and is call content (request key);
 *  - a fork the engine makes with the first prompt (`forkSession` → null):
 *    recorded like a deferred creation, its first send carries the origin
 *    and point, its acceptance records the id with the FORK request, the
 *    origin and a `forked` trace; replay does not fork again; a stop before
 *    acceptance forks again on resume; an accepted first turn whose session
 *    never materialized forks again instead of resuming a dead id;
 *  - the first turn waits for the origin to be free (the origin's handle may
 *    have been handed back since the fork opened).
 */
import { describe, expect, it } from 'vitest';
import { dryRunScript } from '../dryRun.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { RunnerTraceStore } from '../../runnerTraceStore.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

const ORIGIN = `
  const s = await api.session();
  await s.prompt('ctx1');
  await s.prompt('ctx2');
`;

describe('session({ at }) validation — before any record, the same on every run', () => {
  for (const [label, at] of [
    ['an empty string', "''"],
    ['a blank string', "'  '"],
    ['a number', '42'],
  ] as const) {
    it(`${label} fails INVALID_STATE`, { timeout: LONG }, async () => {
      const engine = new MockScriptEngine();
      const { runner } = makeRunner(`at-invalid-${label.replace(/\W/g, '')}`, engine, {
        ownershipLedger: new SessionOwnershipLedger(),
      });
      const src = `${ORIGIN}
        try { await api.session({ fork: s, at: ${at} }); return 'no-error'; } catch (e) { return e.code + '|' + e.message; }`;
      const out = await runner.start(src);
      expect(out.status).toBe('completed');
      const value = out.status === 'completed' ? String(out.value) : '';
      expect(value.startsWith(`${SCRIPT_RUNNER_ERRORS.INVALID_STATE}|session({ at })`)).toBe(true);
      expect(engine.forkCalls).toBe(0);
    });
  }

  it('at without fork fails INVALID_STATE (a point of nothing)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('at-no-fork', engine);
    const out = await runner.start(`
      try { await api.session({ at: 'msg-1' }); return 'no-error'; } catch (e) { return e.code + '|' + e.message; }`);
    expect(out.status === 'completed' ? out.value : null).toBe(
      `${SCRIPT_RUNNER_ERRORS.INVALID_STATE}|session({ at }) names a fork point of the origin — it needs fork: <session handle>`,
    );
    expect(engine.callCount).toBe(0);
  });
});

describe('the fork point reaches the engine and is call content', () => {
  it('forkSession receives at; the request key carries it (absent = the pre-61.12 key)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('at-request', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`${ORIGIN}
      const head = await api.session({ fork: s });
      const at = await api.session({ fork: s, at: 'msg-7' });
      return [await head.prompt('h'), await at.prompt('a')];`);
    expect(out.status).toBe('completed');
    expect(engine.forkPoints).toEqual([undefined, 'msg-7']);
    const forks = store.load().filter((r) => r.type === 'session-created' && r.parentSessionId !== undefined);
    expect(forks.map((r) => (r.type === 'session-created' ? r.request : null))).toEqual([
      'fork:main#0',
      'fork:main#0+at:msg-7',
    ]);
  });

  it('a mode keeps its suffix after the fork point', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('at-mode', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`${ORIGIN}
      const f = await api.session({ fork: s, at: 'msg-1', permissionMode: 'plan' });
      return await f.prompt('x');`);
    expect(out.status).toBe('completed');
    const fork = store.load().find((r) => r.type === 'session-created' && r.parentSessionId !== undefined);
    expect(fork).toMatchObject({ request: 'fork:main#0+at:msg-1+mode:plan' });
  });

  it('an edited fork point on resume diverges — the fork is made again', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('at-edit', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const tail = (at: string) => `${ORIGIN}
      const f = await api.session({ fork: s, at: '${at}' });
      await f.prompt('forked');
      const t = await api.session();
      return await t.prompt('tail');`;
    expect((await runner.start(tail('msg-1'))).status).toBe('paused');
    expect(engine.forkCalls).toBe(1);
    const out = await runner.resume(tail('msg-2'));
    expect(out.status).toBe('completed');
    expect(engine.forkCalls).toBe(2);
    expect(engine.forkPoints).toEqual(['msg-1', 'msg-2']);
  });

  it('an unchanged fork point replays without forking again', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('at-replay', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
    });
    const src = `${ORIGIN}
      const f = await api.session({ fork: s, at: 'msg-1' });
      await f.prompt('forked');
      const t = await api.session();
      return await t.prompt('tail');`;
    expect((await runner.start(src)).status).toBe('paused');
    expect((await runner.resume(src)).status).toBe('completed');
    expect(engine.forkCalls).toBe(1);
  });
});

describe('a fork the first prompt makes (the product engine shape)', () => {
  const src = `${ORIGIN}
    const f = await api.session({ fork: s, at: 'msg-a' });
    const fr = await f.prompt('forked');
    const t = await api.session();
    const tr = await t.prompt('tail');
    return { fr, tr };`;

  it('deferred record → first send carries the fork → acceptance records the fork request, origin and trace', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ deferForks: true });
    const trace = new RunnerTraceStore();
    const { store, runner } = makeRunner('deferred-fork', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
      traceSink: trace.sinkFor(TEST_PROJECT, 'deferred-fork'),
    });
    expect((await runner.start(src)).status).toBe('paused');
    const records = store.load();
    const origin = records.find((r) => r.type === 'session-created' && r.seq === 0);
    if (origin?.type !== 'session-created') throw new Error('missing origin');
    // Where session() ran — the deferred placeholder with the fork request.
    expect(records.find((r) => r.type === 'session-deferred' && r.seq === 1)).toMatchObject({
      path: 'main',
      request: 'fork:main#0+at:msg-a',
    });
    // The first send made the fork from the origin at the point.
    expect(engine.sendForks.filter(Boolean)).toEqual([{ originSessionId: origin.sessionId, atMessageUuid: 'msg-a' }]);
    const made = records.find((r) => r.type === 'session-created' && r.seq === 1);
    expect(made).toMatchObject({
      request: 'fork:main#0+at:msg-a',
      parentSessionId: origin.sessionId,
      materialized: true,
    });
    expect(made?.type === 'session-created' && made.sessionId.startsWith('fork-')).toBe(true);
    expect(trace.nodes(TEST_PROJECT, 'deferred-fork').find((n) => n.kind === 'session' && n.seq === 1)).toMatchObject({
      action: 'forked',
      parentSessionId: origin.sessionId,
    });

    // Replay: the recorded id is reused — no second fork, no fork on a send.
    const out = await runner.resume(src);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as { fr: string; tr: string }) : null;
    expect(value?.fr).toBe('r(forked)#3'); // the origin's two turns came along
    expect(value?.tr).toBe('r(tail)#1');
    expect(engine.forkCalls).toBe(1);
    expect(engine.sendForks.filter(Boolean)).toHaveLength(1);
    expect(trace.nodes(TEST_PROJECT, 'deferred-fork').find((n) => n.kind === 'session' && n.seq === 1)).toMatchObject({
      action: 'replayed',
      parentSessionId: origin.sessionId,
    });
  });

  it('a HEAD fork (no at) carries no point and keeps the pre-61.12 request', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ deferForks: true });
    const { store, runner } = makeRunner('deferred-head', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`${ORIGIN}
      const f = await api.session({ fork: s });
      return await f.prompt('forked');`);
    expect(out.status === 'completed' ? out.value : null).toBe('r(forked)#3');
    expect(engine.sendForks.filter(Boolean)).toEqual([{ originSessionId: expect.any(String) }]);
    expect(store.load().find((r) => r.type === 'session-created' && r.seq === 1)).toMatchObject({ request: 'fork:main#0' });
  });

  it('a stop before acceptance forks again on resume (delivery unknown → error-pause)', { timeout: LONG }, async () => {
    class UnknownOnce extends MockScriptEngine {
      threw = 0;
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        if (args.fork && this.threw === 0) {
          this.threw++;
          throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN, 'fork id never surfaced');
        }
        return super.send(args);
      }
    }
    const ledger = new SessionOwnershipLedger();
    const engine = new UnknownOnce({ deferForks: true });
    const { runner } = makeRunner('deferred-unknown', engine, { ownershipLedger: ledger });
    const one = `${ORIGIN}
      const f = await api.session({ fork: s, at: 'msg-a' });
      return await f.prompt('forked');`;
    expect((await runner.start(one)).status).toBe('error-paused');
    const out = await runner.resume(one);
    expect(out.status === 'completed' ? out.value : null).toBe('r(forked)#3');
    // Not auto-resent: the pending acquisition ran again on resume, and its
    // first send forked again (the refused attempt never reached the mock).
    expect(engine.threw).toBe(1);
    expect(engine.forkCalls).toBe(2);
    expect(engine.sendForks.filter(Boolean)).toHaveLength(1);
  });

  it('an accepted first turn whose session never materialized forks again (no dead-id resume)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const one = `${ORIGIN}
      const f = await api.session({ fork: s, at: 'msg-a' });
      await f.prompt('boom');
      return 'done';`;
    const seed = new MockScriptEngine({
      deferForks: true,
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { store, runner } = makeRunner('deferred-crash', seed, { ownershipLedger: ledger });
    expect((await runner.start(one)).status).toBe('error-paused');
    const first = store.load().find((r) => r.type === 'session-created' && r.seq === 1);
    if (first?.type !== 'session-created') throw new Error('missing first fork');

    class NotDelivered extends MockScriptEngine {
      override async judge(): Promise<RecoveryJudgment> {
        return { verdict: 'not-delivered', evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
      }
    }
    const engine2 = new NotDelivered({ deferForks: true });
    const { runner: resumed } = makeRunner('deferred-crash', engine2, { ownershipLedger: ledger });
    const out = await resumed.resume(one);
    expect(out.status).toBe('completed');
    expect(resumed.events.some((e) => e.startsWith('recovery-fresh-restart'))).toBe(true);
    // The re-send forked from the same origin and point — not a resume of the dead id.
    expect(engine2.sendForks).toEqual([{ originSessionId: first.parentSessionId, atMessageUuid: 'msg-a' }]);
    const again = store.load().filter((r) => r.type === 'session-created' && r.seq === 1);
    expect(again).toHaveLength(2);
    expect(again[1]).toMatchObject({ request: 'fork:main#0+at:msg-a', parentSessionId: first.parentSessionId, materialized: true });
    expect(again[1].type === 'session-created' && again[1].sessionId).not.toBe(first.sessionId);
  });

  it("the first turn waits for the origin to be free — after the origin's handle was handed back", { timeout: LONG }, async () => {
    class Waits extends MockScriptEngine {
      waited: string[] = [];
      async waitForSessionTurn(sessionId: string): Promise<void> {
        this.waited.push(sessionId);
      }
    }
    const engine = new Waits({ deferForks: true });
    const { store, runner } = makeRunner('deferred-wait', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`${ORIGIN}
      const f = await api.session({ fork: s, at: 'msg-a' });
      await s.release();
      return await f.prompt('forked');`);
    expect(out.status === 'completed' ? out.value : null).toBe('r(forked)#3');
    const origin = store.load().find((r) => r.type === 'session-created' && r.seq === 0);
    if (origin?.type !== 'session-created') throw new Error('missing origin');
    // ctx1 and ctx2 on the origin, then the fork's first turn — on its ORIGIN.
    expect(engine.waited).toEqual([origin.sessionId, origin.sessionId, origin.sessionId]);
  });

  it('an engine that refuses the fork (FORK_UNSUPPORTED) fails the call with that code', { timeout: LONG }, async () => {
    class Refuses extends MockScriptEngine {
      override async forkSession(): Promise<string | null> {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED, 'cli transmission');
      }
    }
    const engine = new Refuses();
    const { runner } = makeRunner('fork-refused', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`${ORIGIN}
      try { await api.session({ fork: s, at: 'msg-a' }); return 'no-error'; } catch (e) { return e.code; }`);
    expect(out.status === 'completed' ? out.value : null).toBe(SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED);
  });
});

describe('dry run', () => {
  it('accepts at and shows the fork as forked', { timeout: LONG }, async () => {
    const result = await dryRunScript(`${ORIGIN}
        const f = await api.session({ fork: s, at: 'msg-a' });
        return await f.prompt('branch');`);
    expect(result.outcome.status).toBe('completed');
    expect(result.trace.find((n) => n.kind === 'session' && n.seq === 1)).toMatchObject({ action: 'forked' });
  });
});
