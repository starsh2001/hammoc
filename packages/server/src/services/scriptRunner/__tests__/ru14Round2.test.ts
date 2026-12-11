/**
 * RU-14 2nd-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.2.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { harvestLatestTurn, judgeFromTranscript } from '../transcriptJudge.js';
import { TurnSlots } from '../turnSlots.js';
import type { EngineSendArgs, EngineTurnResult } from '../types.js';
import { makeRunner, sleep, TEST_PROJECT, turnGate, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

/** Mock engine that counts sends per prompt text; a `hold`-ed prompt's turn,
 * once accepted, runs until the test opens it. */
class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  private readonly gates = new Map<string, ReturnType<typeof turnGate>>();
  hold(prompt: string): () => void {
    const gate = turnGate();
    this.gates.set(prompt, gate);
    return gate.open;
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    const result = await super.send(args);
    await this.gates.get(args.prompt)?.wait(args.abortSignal);
    return result;
  }
}

/** Turn slots that count the acquisitions that had to wait in line. */
class ObservedSlots extends TurnSlots {
  queued = 0;
  override acquire(signal?: AbortSignal): Promise<void> {
    if (this.slotsInUse >= this.cap) this.queued++;
    return super.acquire(signal);
  }
}

/** SDK-like engine: sessions materialize at the first prompt's acceptance. */
class DeferredEngine extends MockScriptEngine {
  override async createSession(): Promise<string | null> {
    return null;
  }
}

function writeTranscript(name: string, lines: object[]): string {
  const dir = join(home(), 'fixtures');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return p;
}
const user = (text: string, extra: object = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (text: string, stop: string | null, extra: object = {}, model?: string) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stop, ...(model ? { model } : {}) },
  ...extra,
});

function tree(scripts: Record<string, string>, engineOpts?: MockEngineOptions) {
  const registry = new ScriptRunnerRegistry();
  const engine = new CountingEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n] };
  const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  return { registry, engine, ledger, shared, childSpawner };
}

// ------------------------------------------------------------------ #1 API errors

describe('2nd #1 — a synthetic API-error turn is never a completed answer', () => {
  it('judge: user prompt + synthetic API-error assistant = interrupted, not completed', async () => {
    const p = writeTranscript('apierr.jsonl', [
      user('do it'),
      assistant("You've hit your session limit", 'stop_sequence', { isApiErrorMessage: true }, '<synthetic>'),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'do it', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
  });

  it('harvest: surfaces the API error instead of an answer', async () => {
    const p = writeTranscript('apierr2.jsonl', [
      user('do it'),
      assistant('Overloaded', 'stop_sequence', { isApiErrorMessage: true }, '<synthetic>'),
    ]);
    const harvested = await harvestLatestTurn(p, 'do it');
    expect(harvested.ok).toBe(false);
    expect(harvested.ok === false ? harvested.apiError : undefined).toContain('Overloaded');
  });
});

// --------------------------------------------------------- #2 caught vs uncaught

describe('2nd #2 — an uncaught failure is retracted and retried on resume', () => {
  it('log-then-rethrow does not freeze the failure: resume retries and completes', { timeout: LONG }, async () => {
    const engine = new CountingEngine({
      failFor: (p) => (p === 'flaky' ? { phase: 'after-accept', times: 1 } : undefined),
    });
    const src = `
      const s = await api.session();
      try {
        await s.prompt('flaky');
      } catch (e) {
        api.log('failed: ' + e.message);
        throw e;
      }
      return 'ok';`;
    const { runner: r1 } = makeRunner('logrethrow', engine, { maxAutoResendRetries: 0 });
    const o1 = await r1.start(src);
    expect(o1.status).toBe('error-paused');
    // The recorded failure must have been retracted, so resume retries 'flaky'
    // through the recovery ladder instead of replaying the failure forever.
    // (The mock's judge throws by design — resume with an engine whose judge
    // reports not-delivered, so the ladder resends.)
    const judging = new (class extends CountingEngine {
      override async judge() {
        return {
          verdict: 'not-delivered' as const,
          evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 },
        };
      }
    })();
    const { runner: r3 } = makeRunner('logrethrow', judging, { maxAutoResendRetries: 0 });
    const o3 = await r3.resume(src);
    expect(o3.status).toBe('completed');
    expect(o3.status === 'completed' ? o3.value : null).toBe('ok');
  });

  it('two parallel failures caught by allSettled are both recorded and both replay', { timeout: LONG }, async () => {
    const engine = new CountingEngine({
      failFor: (p) => (p === 'badA' || p === 'badB' ? { phase: 'after-accept', times: 1 } : undefined),
    });
    const src = `
      const a = await api.session();
      const b = await api.session();
      const settled = await Promise.allSettled([a.prompt('badA'), b.prompt('badB')]);
      const failures = settled.filter((x) => x.status === 'rejected').length;
      const c = await api.session();
      await c.prompt('after');
      return failures;`;
    const { runner: r1 } = makeRunner('twofail', engine, { maxAutoResendRetries: 0, pauseAfterCompletedCalls: 1 });
    const o1 = await r1.start(src);
    expect(o1.status).toBe('paused');
    const { runner: r2 } = makeRunner('twofail', engine, { maxAutoResendRetries: 0 });
    const o2 = await r2.resume(src);
    expect(o2.status).toBe('completed');
    // Both failures replayed from the record (the engine would now succeed).
    expect(o2.status === 'completed' ? o2.value : null).toBe(2);
    expect(engine.sends.get('badA')).toBe(1);
    expect(engine.sends.get('badB')).toBe(1);
  });
});

// ------------------------------------------------------ #3 abort pre-accept

describe('2nd #3 — a host abort before acceptance is never auto-resent', () => {
  it('abort while the attempt waits for acceptance fires no second send', { timeout: LONG }, async () => {
    const engine = new (class extends CountingEngine {
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        if (args.prompt === 'hang') {
          this.sends.set('hang', (this.sends.get('hang') ?? 0) + 1);
          await new Promise((_, reject) =>
            args.abortSignal?.addEventListener('abort', () =>
              reject(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'aborted before acceptance')),
            ),
          );
        }
        return super.send(args);
      }
    })();
    const { runner } = makeRunner('abortresend', engine, {});
    const out = runner.start(`const s = await api.session(); await s.prompt('hang'); return 'x';`);
    await waitFor(() => (engine.sends.get('hang') ?? 0) === 1);
    runner.abort('user abort');
    await out.catch(() => undefined);
    await sleep(300);
    expect(engine.sends.get('hang')).toBe(1);
  });
});

// ------------------------------------------------- #4 stale-generation waiter

describe('2nd #4 — a slot waiter from an earlier generation never fires', () => {
  it('pause → resume with the prompt removed: the old queued prompt is not sent', { timeout: LONG }, async () => {
    const slots = new ObservedSlots(1);
    const engine = new CountingEngine();
    const openHold = engine.hold('hold');
    const { runner: holder } = makeRunner('holder', engine, { turnSlots: slots });
    const holding = holder.start(`const s = await api.session(); await s.prompt('hold'); return 'h';`);
    expect(await waitFor(() => (engine.sends.get('hold') ?? 0) === 1)).toBe(true);

    const { runner: a } = makeRunner('stalegen', engine, { turnSlots: slots });
    void a.start(`const s = await api.session(); await s.prompt('removed'); return 'v1';`);
    expect(await waitFor(() => slots.queued === 1)).toBe(true); // 'removed' waits in the slot line
    await a.pause();
    expect(a.state).toBe('paused');
    const o2 = await a.resume(`return 'v2';`);
    expect(o2.status).toBe('completed');
    openHold();
    await holding;
    await sleep(300);
    expect(engine.sends.get('removed') ?? 0).toBe(0);
  });
});

// ----------------------------------------- #5 divergence masks every family

describe('2nd #5 — a prompt divergence also retires the abandoned child record', () => {
  it('third generation re-spawns the child instead of reusing the pre-edit result', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({ kid: `return 'kid:' + api.args.n;` });
    const opts = { ...shared, childSpawner };
    const src1 = `
      const s = await api.session();
      await s.prompt('A');
      await api.run('kid', { n: 1 });
      await s.prompt('B');
      return 'done';`;
    const src2 = src1.replace(`'A'`, `'X'`);
    const { runner: g1 } = makeRunner('div5', engine, { ...opts, pauseAfterCompletedCalls: 2 });
    expect((await g1.start(src1)).status).toBe('paused');
    const { runner: g2 } = makeRunner('div5', engine, { ...opts, pauseAfterCompletedCalls: 1 });
    expect((await g2.resume(src2)).status).toBe('paused');
    const { runner: g3 } = makeRunner('div5', engine, opts);
    expect((await g3.resume(src2)).status).toBe('completed');
    // gen1 spawned one child; gen3 must spawn a FRESH one (the gen1 child ran
    // after the diverged prompt, in the abandoned context).
    const children = registry.list(TEST_PROJECT).filter((d) => d.parentInstanceId !== undefined);
    expect(children.length).toBe(2);
  });
});

// --------------------------------------------- #6 session request is call content

describe('2nd #6 — an edited session request diverges instead of reusing the old session', () => {
  it('create → id edit on resume acquires the requested session', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new CountingEngine();
    const { runner: g1 } = makeRunner('sessreq', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 });
    expect((await g1.start(`const s = await api.session(); await s.prompt('p'); await s.prompt('q'); return 1;`)).status).toBe('paused');
    const { store, runner: g2 } = makeRunner('sessreq', engine, { ownershipLedger: ledger });
    const out = await g2.resume(`const s = await api.session({ id: 'ext-7' }); await s.prompt('p'); await s.prompt('q'); return 2;`);
    expect(out.status).toBe('completed');
    // The edited request acquired ext-7, and both prompts ran on it (fresh —
    // the path diverged at the session, so 'p' was not replayed from the
    // gen1 session's cache).
    const records = store.load();
    expect(records.some((r) => r.type === 'session-loaded' && r.sessionId === 'ext-7')).toBe(true);
    const onExt = records.filter((r) => r.type === 'completed' && r.sessionId === 'ext-7').map((r) => (r as { prompt: string }).prompt);
    expect(onExt).toEqual(['p', 'q']);
  });
});

// ------------------------------------------ #7 deferred handle writer guard

describe('2nd #7 — the handle stays write-locked after its session materializes', () => {
  it('a second prompt on the same handle after acceptance is a concurrent-writer error', { timeout: LONG }, async () => {
    const engine = new DeferredEngine({ delayFor: (p) => (p === 'first' ? 400 : 0) });
    const { runner } = makeRunner('defaccept', engine, {});
    const out = await runner.start(`
      const s = await api.session();
      const [a, b] = await Promise.allSettled([
        s.prompt('first'),
        new Promise((r) => setTimeout(r, 150)).then(() => s.prompt('second')),
      ]);
      return [a.status, b.status === 'rejected' ? b.reason.code : 'ok'];`);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toEqual([
      'fulfilled',
      'SCRIPT_RUNNER_CONCURRENT_WRITER',
    ]);
  });
});

// --------------------------------------------- #8 release during slot wait

describe('2nd #8 — a prompt queued on the slot does not fire after its handle is released', () => {
  it('release while waiting → SESSION_RELEASED, no engine send', { timeout: LONG }, async () => {
    const slots = new ObservedSlots(1);
    const engine = new CountingEngine();
    const openHold = engine.hold('hold');
    const { runner: holder } = makeRunner('holder8', engine, { turnSlots: slots });
    const holding = holder.start(`const s = await api.session(); await s.prompt('hold'); return 'h';`);
    expect(await waitFor(() => (engine.sends.get('hold') ?? 0) === 1)).toBe(true);
    const { runner, store } = makeRunner('rel8', engine, { turnSlots: slots });
    const running = runner.start(`
      const s = await api.session();
      const p = s.prompt('work');
      await s.release();
      try { await p; return 'sent'; } catch (e) { return e.code; }`);
    // 'work' waits in the slot line and its handle is released before the slot frees.
    expect(
      await waitFor(() => slots.queued === 1 && store.load().some((r) => r.type === 'session-released')),
    ).toBe(true);
    openHold();
    const out = await running;
    await holding;
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(engine.sends.get('work') ?? 0).toBe(0);
  });
});

// -------------------------------------- #9 release is positional, not forever

describe('2nd #9 — a user release kills only EARLIER acquisitions', () => {
  it('re-acquiring the session after the user released it gives a live handle', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new CountingEngine();
    const { runner: g1 } = makeRunner('relpos', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 });
    expect((await g1.start(`const s = await api.session({ id: 'S' }); await s.prompt('a'); await s.prompt('z'); return 0;`)).status).toBe('paused');
    g1.releaseSession('S');
    const { runner: g2 } = makeRunner('relpos', engine, { ownershipLedger: ledger });
    const out = await g2.resume(`
      const s1 = await api.session({ id: 'S' });
      try { await s1.prompt('a'); } catch (e) { /* dead handle (released) */ }
      const s2 = await api.session({ id: 'S' });
      return await s2.prompt('b');`);
    expect(out.status).toBe('completed');
    expect(ledger.isOwned('S')).toBe(false); // released at instance end
  });
});

// ---------------------------------------- #10 awaiting-children pause/resume

describe('2nd #10 — an awaiting-children root can be resumed after a pause', () => {
  it('pause then resume on the root restarts the paused child and completes the join', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { worker: `const s = await api.session(); for (let i = 0; i < 6; i++) await s.prompt('loop'); return 'w';` },
      { delayFor: (p) => (p === 'loop' ? 120 : 0) },
    );
    void engine;
    const src = `api.run('worker'); return 'root-done';`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const first = runner.start(src);
    await waitFor(() => runner.state === 'awaiting-children');
    await runner.pause();
    await waitFor(() => registry.list(TEST_PROJECT).some((d) => d.parentInstanceId && d.state === 'paused'));
    const resumed = await runner.resume();
    expect(resumed.status).toBe('completed');
    expect(resumed.status === 'completed' ? resumed.value : null).toBe('root-done');
    await first;
  });
});

// ------------------------------------------- #11 authoritative uuid miss

describe('2nd #11 — a planted UUID missing from the transcript means not delivered', () => {
  it('does not attach the call to an older identical-text turn', async () => {
    const p = writeTranscript('uuidauth.jsonl', [
      user('run the tests', { uuid: 'old-user-turn' }),
      assistant('old answer', 'end_turn'),
    ]);
    const authoritative = await judgeFromTranscript({
      transcriptPath: p,
      prompt: 'run the tests',
      occurrence: 1,
      promptUuid: 'runner-uuid',
      uuidAuthoritative: true,
    });
    expect(authoritative.verdict).toBe('not-delivered');
    // Without a planted uuid the content fallback still applies (CLI class).
    const fallback = await judgeFromTranscript({ transcriptPath: p, prompt: 'run the tests', occurrence: 1 });
    expect(fallback.verdict).toBe('completed');
  });
});

// ------------------------------------ #12 resume withdraws a pending pause

describe('2nd #12 — resuming right after pausing does not strand a running child', () => {
  it('the child still in its turn continues and the tree completes', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { worker: `const s = await api.session(); await s.prompt('slow'); await s.prompt('fast'); return 'w';` },
      { delayFor: (p) => (p === 'slow' ? 400 : 0) },
    );
    const src = `return await api.run('worker');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => (engine.sends.get('slow') ?? 0) === 1);
    await runner.pause();
    expect(runner.state).toBe('paused');
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('w');
  });
});

// --------------------------------------- #13 completion ends in-flight turns

describe('2nd #13 — a script that ends with a prompt in flight does not leave the turn running', () => {
  it('the unawaited turn is aborted and never recorded as completed', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'slow' ? 500 : 0) });
    const { store, runner } = makeRunner('danglers', engine, {});
    const out = await runner.start(`const s = await api.session(); s.prompt('slow'); return 'done';`);
    expect(out.status).toBe('completed');
    await sleep(800);
    const completedSlow = store.load().some((r) => r.type === 'completed' && r.prompt === 'slow');
    expect(completedSlow).toBe(false);
  });
});

// ------------------------------------------------ #14 tree-wide budget

describe('2nd #14 — a child\'s engine sends are charged to the parent', () => {
  it('parent budget accounts spawn + the child\'s own sends', { timeout: LONG }, async () => {
    const { engine, shared, childSpawner } = tree({
      three: `const s = await api.session(); await s.prompt('1'); await s.prompt('2'); await s.prompt('3'); return 3;`,
    });
    const { runner } = makeRunner('budgettree', engine, { ...shared, childSpawner });
    const out = await runner.start(`await api.run('three'); return 'ok';`);
    expect(out.status).toBe('completed');
    expect(runner.sendsUsed).toBe(4); // 1 spawn + 3 child sends
  });

  it('a child cannot spend more than the parent has left', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({
      many: `const s = await api.session(); let n = 0; try { for (;;) { await s.prompt('x' + n); n++; } } catch (e) { return n; }`,
    });
    const { runner } = makeRunner('budgetcap', engine, { ...shared, childSpawner, totalCallBudget: 5 });
    const out = await runner.start(`return await api.run('many');`);
    expect(out.status).toBe('completed');
    // Parent 5 − 1 (the spawn) = 4 sends available to the child.
    expect(out.status === 'completed' ? out.value : null).toBe(4);
    void registry;
  });
});

// ------------------------------------------------ #15 readProjectFile budget

describe('2nd #15 — readProjectFile polling is bounded', () => {
  it('the read-count ceiling stops an unbounded polling loop', { timeout: LONG }, async () => {
    const root = join(home(), 'proj15');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'status.md'), 'pending', 'utf8');
    const { runner } = makeRunner('pfbudget', new CountingEngine(), { projectRoot: root });
    const out = await runner.start(`
      let n = 0;
      try { for (;;) { await api.readProjectFile('status.md'); n++; } } catch (e) { return [n, e.code]; }`);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toEqual([1000, 'SCRIPT_RUNNER_PROJECT_FILE_BUDGET_EXCEEDED']);
  });
});

// ------------------------------------------ #16 compact summary is no boundary

describe('2nd #16 — an auto-compaction summary row does not split the turn', () => {
  it('a turn that compacted mid-way and then finished is completed', async () => {
    const p = writeTranscript('compact.jsonl', [
      user('implement story'),
      assistant('working…', 'tool_use'),
      user('This session is being continued from a previous conversation…', {
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      }),
      assistant('all done', 'end_turn'),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'implement story', occurrence: 1 });
    expect(judged.verdict).toBe('completed');
  });
});

// ----------------------------------------- #17 corrupt line location matters

describe('2nd #17 — an old torn line elsewhere does not block a grounded ①', () => {
  it('damage before the last known record: not-delivered, no indeterminate', async () => {
    const dir = join(home(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'oldtear.jsonl');
    writeFileSync(
      p,
      ['{"type":"user" TORN', JSON.stringify(user('target')), JSON.stringify(assistant('a1', 'end_turn'))].join('\n') + '\n',
      'utf8',
    );
    // Second occurrence missing, damage lies before the first → provable ①.
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 2 });
    expect(judged.verdict).toBe('not-delivered');
  });

  it('damage after the last known record: still indeterminate', async () => {
    const dir = join(home(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'newtear.jsonl');
    writeFileSync(
      p,
      [JSON.stringify(user('target')), JSON.stringify(assistant('a1', 'end_turn')), '{"type":"user" TORN'].join('\n') + '\n',
      'utf8',
    );
    await expect(
      judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 2 }),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_JUDGMENT_INDETERMINATE' });
  });
});

// --------------------------------------------- #20 saveAs replay is idempotent

describe('2nd #20 — a replayed saveAs does not undo another instance\'s rebinding', () => {
  it('the later binding survives our resume', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const { runner: g1 } = makeRunner('saveas', engine, { pauseAfterCompletedCalls: 1 });
    const src = `const s = await api.session(); await s.prompt('p'); await s.saveAs('review'); await s.prompt('q'); return 1;`;
    expect((await g1.start(src)).status).toBe('paused');
    const names = new NamedSessionStore(TEST_PROJECT);
    // saveAs ran after 'p' completed but before the pause took effect? The
    // pause lands at the 'p' boundary, so saveAs runs in the NEXT generation —
    // drive one more generation to perform it first.
    const { runner: g2 } = makeRunner('saveas', engine, { pauseAfterCompletedCalls: 1 });
    await g2.resume(src);
    const mine = names.resolve('review');
    expect(mine).toBeDefined();
    names.bind('review', 'someone-else');
    const { runner: g3 } = makeRunner('saveas', engine, {});
    expect((await g3.resume(src)).status).toBe('completed');
    expect(names.resolve('review')).toBe('someone-else');
  });
});
