/**
 * RU-14 3rd-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.3.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dryRunScript } from '../dryRun.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { judgeFromTranscript } from '../transcriptJudge.js';
import { TurnSlots } from '../turnSlots.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, sleep, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    return super.send(args);
  }
}

/** SDK-like: sessions materialize at the first prompt's acceptance. */
class DeferredEngine extends CountingEngine {
  override async createSession(): Promise<string | null> {
    return null;
  }
}

/** Judge that always answers not-delivered (the ladder then resends). */
class ResendJudgeEngine extends CountingEngine {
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
  return { registry, engine, shared, childSpawner };
}

const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))]);

// ------------------------------------------------ #1 deferred session position

describe('3rd #1 — a divergence keeps a deferred session acquired before it', () => {
  it('third generation keeps driving the SAME session (no context-less swap)', { timeout: LONG }, async () => {
    const engine = new DeferredEngine();
    const body = (first: string) => `
      const a = await api.session();
      await a.prompt('${first}');
      await a.prompt('P2');
      await a.prompt('P3');
      return 'ok';`;
    const { runner: g1 } = makeRunner('defer1', engine, { pauseAfterCompletedCalls: 2 });
    expect((await g1.start(body('P1'))).status).toBe('paused');
    const { runner: g2 } = makeRunner('defer1', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g2.resume(body('Q1'))).status).toBe('paused');
    const { store, runner: g3 } = makeRunner('defer1', engine, {});
    expect((await g3.resume(body('Q1'))).status).toBe('completed');
    const completed = store.load().filter((r) => r.type === 'completed') as Array<{ prompt: string; sessionId: string }>;
    const q1 = completed.find((r) => r.prompt === 'Q1')!;
    const tail = completed.filter((r) => r.prompt === 'P3');
    expect(tail.length).toBe(1);
    expect(tail[0].sessionId).toBe(q1.sessionId);
  });
});

// -------------------------------------------- #2 parked replies are delivered

describe('3rd #2 — a withdrawn pause delivers the replies it held back', () => {
  it('parent pause → immediate resume: the child\'s parallel join completes', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      {
        worker: `
          const a = await api.session();
          const b = await api.session();
          const [x, y] = await api.parallel([() => a.prompt('fast'), () => b.prompt('slow')]);
          return 'w';`,
      },
      { delayFor: (p) => (p === 'slow' ? 700 : p === 'fast' ? 50 : 0) },
    );
    const src = `return await api.run('worker');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => (engine.sends.get('slow') ?? 0) === 1);
    await runner.pause();
    await sleep(250); // 'fast' completes while the child's pause is pending → parked
    const out = await within(runner.resume(), 8000);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('w');
  });
});

// ------------------------------- #3 floating rejection / exact op retraction

describe('3rd #3 — failures are judged by the escaping error, and floating rejections do not crash', () => {
  it('a prompt that fails before the script awaits it is still caught (no container crash)', { timeout: LONG }, async () => {
    const engine = new CountingEngine({
      delayFor: (p) => (p === 'slow' ? 300 : 0),
      failFor: (p) => (p === 'bad' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { runner } = makeRunner('floating', engine, { maxAutoResendRetries: 0 });
    const out = await runner.start(`
      const s = await api.session();
      const t = await api.session();
      const p1 = s.prompt('slow');
      const p2 = t.prompt('bad');
      const a = await p1;
      try { await p2; return 'no'; } catch (e) { return 'caught'; }`);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('caught');
  });

  it('a failure re-thrown after other path activity is still retracted (op evidence) and retried', { timeout: LONG }, async () => {
    const failing = new CountingEngine({
      failFor: (p) => (p === 'flaky' ? { phase: 'after-accept', times: 1 } : undefined),
    });
    const src = `
      const s = await api.session();
      try { await s.prompt('flaky'); } catch (e) { const stamp = Date.now(); throw e; }
      return 'ok';`;
    const { runner: g1 } = makeRunner('opev', failing, { maxAutoResendRetries: 0 });
    expect((await g1.start(src)).status).toBe('error-paused');
    const { runner: g2 } = makeRunner('opev', new ResendJudgeEngine(), { maxAutoResendRetries: 0 });
    const out = await g2.resume(src);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
  });
});

// ------------------------------------------ #4 stale async results discarded

describe('3rd #4 — a session created for an earlier generation is not recorded', () => {
  it('pause→resume during createSession: the late result never lands in the checkpoint', { timeout: LONG }, async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    let calls = 0;
    const engine = new (class extends CountingEngine {
      override async createSession(): Promise<string | null> {
        calls++;
        if (calls === 1) {
          await firstGate;
          return 'OLD-SESSION';
        }
        return `NEW-${calls}`;
      }
    })();
    const src = `const s = await api.session(); await s.prompt('p'); return 1;`;
    const { store, runner } = makeRunner('stalecreate', engine, {});
    void runner.start(src);
    await waitFor(() => calls === 1);
    await runner.pause();
    const out = await runner.resume(src);
    expect(out.status).toBe('completed');
    releaseFirst();
    await sleep(200);
    const old = store.load().some((r) => r.type === 'session-created' && r.sessionId === 'OLD-SESSION');
    expect(old).toBe(false);
  });
});

// --------------------------------------- #5 generation-scoped writer keys

describe('3rd #5 — a stale slot waiter does not block the next generation\'s identical call', () => {
  it('pause→resume while the prompt waits on the slot completes without CONCURRENT_WRITER', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    const engine = new CountingEngine({ delayFor: (p) => (p === 'hold' ? 600 : 0) });
    const { runner: holder } = makeRunner('holder5', engine, { turnSlots: slots });
    const holding = holder.start(`const s = await api.session(); await s.prompt('hold'); return 'h';`);
    await waitFor(() => (engine.sends.get('hold') ?? 0) === 1);
    const src = `const s = await api.session(); await s.prompt('w'); return 1;`;
    const { runner } = makeRunner('genkeys', engine, { turnSlots: slots });
    void runner.start(src);
    await sleep(200);
    await runner.pause();
    const out = await runner.resume(src);
    await holding;
    expect(out.status).toBe('completed');
  });
});

// ------------------------------------------------ #7 live tree budget pool

describe('3rd #7 — parallel children share ONE live tree budget', () => {
  it('two parallel children cannot each spend the whole remainder', { timeout: LONG }, async () => {
    const { engine, shared, childSpawner } = tree({
      c: `const s = await api.session(); let n = 0;
          try { for (let i = 0; i < 3; i++) { await s.prompt('x' + i + ':' + Math.random()); n++; } } catch (e) {}
          return n;`,
    });
    const { runner } = makeRunner('pool7', engine, { ...shared, childSpawner, totalCallBudget: 5 });
    const out = await runner.start(`
      const r = await api.parallel([() => api.run('c'), () => api.run('c')]);
      return r[0] + r[1];`);
    expect(out.status).toBe('completed');
    // 5 total − 2 spawns = 3 engine sends across BOTH children.
    expect(out.status === 'completed' ? out.value : null).toBe(3);
  });
});

// --------------------------------------- #8 corrupt line inside a turn

describe('3rd #8 — an unparseable line inside the turn ends it (could be the next prompt)', () => {
  it('does not harvest an answer that may belong to a corrupted later prompt', async () => {
    const dir = join(home(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'corrupt-mid.jsonl');
    const u1 = { type: 'user', uuid: 'U1', message: { role: 'user', content: 'first' } };
    const a1 = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stop_reason: null } };
    const a2 = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'second answer' }], stop_reason: 'end_turn' } };
    writeFileSync(p, [JSON.stringify(u1), JSON.stringify(a1), '{"type":"user" TORN', JSON.stringify(a2)].join('\n') + '\n', 'utf8');
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'first', occurrence: 1, promptUuid: 'U1' });
    expect(judged.verdict).toBe('interrupted');
  });
});

// ------------------------------------------------- #9 dry-run tree budget

describe('3rd #9 — the dry run enforces the tree budget like a real run', () => {
  it('a child spawned with no budget left fails in the preview too', { timeout: LONG }, async () => {
    const result = await dryRunScript(
      `
      const s = await api.session();
      for (let i = 0; i < 499; i++) await s.prompt('p' + i);
      return await api.run('kid');`,
      { scripts: { kid: `const s = await api.session(); await s.prompt('k1'); return 1;` } },
    );
    expect(result.outcome.status).toBe('error-paused');
    expect(result.outcome.status === 'error-paused' ? result.outcome.reason : '').toContain('BUDGET');
  });
});

// ---------------------------------------- #10 same-run rebinding honored

describe('3rd #10 — a same-run rebinding back to an earlier session is honored', () => {
  it('A→x, B→x, A→x leaves x on A', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const { runner } = makeRunner('rebind', engine, {});
    const out = await runner.start(`
      const a = await api.session(); await a.prompt('a');
      const b = await api.session(); await b.prompt('b');
      await a.saveAs('x'); await b.saveAs('x'); await a.saveAs('x');
      return 1;`);
    expect(out.status).toBe('completed');
    const names = new NamedSessionStore(TEST_PROJECT);
    const created = runner.events.find((e) => e.startsWith('session-saved-as x '));
    expect(created).toBeDefined();
    const first = created!.split(' ')[2];
    expect(names.resolve('x')).toBe(first);
  });
});

// ------------------------------------------- #11 forged determinism rejected

describe('3rd #11 — a forged determinism message is not persisted', () => {
  it('a script cannot inject a project-file record via process.send', { timeout: LONG }, async () => {
    const { store, runner } = makeRunner('forge', new CountingEngine(), {});
    // Story 54.4 (SM Decision 8): the isolate has no process.send — the
    // forgery attempt ends in "no capability" and nothing is persisted.
    const out = await runner.start(`
      let blocked = 'reached';
      try { process.send({ type: 'determinism', kind: 'project-file', path: 'main', seq: 0, value: null }); }
      catch (e) { blocked = e.name; }
      await new Promise((r) => setTimeout(r, 50));
      return blocked;`);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('ReferenceError');
    expect(store.load().some((r) => r.type === 'determinism' && r.kind === 'project-file')).toBe(false);
  });
});

// ------------------------------------------ #12 target session is call content

describe('3rd #12 — moving a prompt to another handle does not replay the old session\'s answer', () => {
  it('the edited call runs fresh on the new target session', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src1 = `
      const a = await api.session(); const b = await api.session();
      await a.prompt('sum'); await b.prompt('z'); return 1;`;
    const src2 = src1.replace(`a.prompt('sum')`, `b.prompt('sum')`);
    const { runner: g1 } = makeRunner('target12', engine, { pauseAfterCompletedCalls: 1 });
    expect((await g1.start(src1)).status).toBe('paused');
    const { store, runner: g2 } = makeRunner('target12', engine, {});
    expect((await g2.resume(src2)).status).toBe('completed');
    const sums = store.load().filter((r) => r.type === 'completed' && r.prompt === 'sum') as Array<{ sessionId: string }>;
    // gen1 ran 'sum' on a; gen2 must have run it again on b.
    expect(sums.length).toBe(2);
    expect(sums[0].sessionId).not.toBe(sums[1].sessionId);
  });
});

// --------------------------------------------------- #19 symbol keys

describe('3rd #19 — symbol-keyed data is a serialization error, not silently dropped', () => {
  it('returning an object with a symbol key fails loudly', { timeout: LONG }, async () => {
    const { runner } = makeRunner('sym', new CountingEngine(), {});
    const out = await runner.start(`return { ok: 1, [Symbol('payload')]: 'lost' };`);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_NONSERIALIZABLE');
  });
});

