/**
 * RU-14 verdict fixes — regression suite.
 *
 * Each test pins one accepted finding from docs/code-review/RU-14.verdict.md.
 * Mock engine / direct-store fixtures throughout (zero cost, deterministic),
 * matching the 52.x suite discipline (host/container/store logic is
 * engine-independent). Numbers below reference the verdict item.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger, SessionOwner } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import { judgeFromTranscript } from '../transcriptJudge.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor, sleep } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

// ---------------------------------------------------------------- #1 divergence persistence

describe('RU-14 #1 — edited-resume divergence is persisted (no stale replay on second resume)', () => {
  it('a third generation runs the tail fresh instead of replaying the pre-edit answer', { timeout: LONG }, async () => {
    // Gen1: A,B,C complete then pause. Gen2: edit B→B2, run, pause after B2.
    // Gen3: must NOT serve C from gen1's (A→B context) cache.
    const src1 = `
      const s = await api.session();
      await s.prompt('A');
      await s.prompt('B');
      await s.prompt('C');
      return 'done';`;
    const src2 = `
      const s = await api.session();
      await s.prompt('A');
      await s.prompt('B2');
      await s.prompt('C');
      return 'done';`;

    // Gen1: pause after 3 completed calls.
    const e1 = new MockScriptEngine();
    const { runner: r1 } = makeRunner('div', e1, { pauseAfterCompletedCalls: 3 });
    const o1 = await r1.start(src1);
    expect(o1.status).toBe('paused');

    // Gen2: edited source, pause after B2 (2 fresh calls: A cache, B2 fresh, then C fresh).
    // Pause after 1 completed so C never runs in gen2.
    const e2 = new MockScriptEngine();
    const { runner: r2 } = makeRunner('div', e2, { pauseAfterCompletedCalls: 1 });
    const o2 = await r2.resume(src2);
    expect(o2.status).toBe('paused');

    // Gen3: resume with src2. C must run fresh (engine call), not replay gen1's C.
    const e3 = new MockScriptEngine();
    const { runner: r3 } = makeRunner('div', e3, {});
    const o3 = await r3.resume(src2);
    expect(o3.status).toBe('completed');
    // C ran on the fresh engine in gen3 → exactly one engine call for 'C'.
    expect(e3.callCount).toBeGreaterThan(0);
    const outcomes = r3.callOutcomes.map((o) => `${o.prompt}=${o.outcome}`);
    // C must be a fresh execution in gen3, never a cache replay.
    expect(outcomes).toContain('C=fresh');
    expect(outcomes).not.toContain('C=cache');
  });
});

// ---------------------------------------------------------------- #3 slot-wakeup re-check

describe('RU-14 #3 — a prompt that wakes from the slot queue after abort does not fire', () => {
  it('no engine send happens for a branch that woke up post-abort', { timeout: LONG }, async () => {
    // One shared slot. Branch 1 holds it (long turn); branch 2 queues. Abort
    // while branch 2 waits → branch 2 must not fire when the slot frees.
    const slots = new TurnSlots(1);
    const engine = new MockScriptEngine({
      delayFor: (p) => (p === 'long' ? 300 : 0),
    });
    const { runner } = makeRunner('slotwake', engine, { turnSlots: slots });
    const outcome = runner.start(`
      const a = await api.session();
      const b = await api.session();
      await api.parallel([
        () => a.prompt('long'),
        () => b.prompt('queued'),
      ]);
      return 'done';`);
    // Let branch 1 acquire the slot and branch 2 queue behind it.
    await waitFor(() => engine.callCount >= 1);
    const before = engine.callCount;
    runner.abort('user abort while queued');
    await outcome.catch(() => undefined);
    await sleep(200); // give any wrongly-woken branch time to (not) fire
    // 'queued' must never have reached the engine.
    expect(engine.callCount).toBe(before);
  });
});

// ---------------------------------------------------------------- #6 user release persistence

describe('RU-14 #6 — a user session release survives resume (handle stays dead)', () => {
  it('after resume the released session is not re-owned and the handle rejects', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const src = `
      const s = await api.session();
      await s.prompt('one');
      await s.prompt('two');
      return 'done';`;
    // Pause after the first call so we can release mid-flight.
    const e1 = new MockScriptEngine();
    const { runner: r1 } = makeRunner('userrel', e1, {
      ownershipLedger: ledger,
      pauseAfterCompletedCalls: 1,
    });
    const o1 = await r1.start(src);
    expect(o1.status).toBe('paused');
    const owned = r1.ownedSessionIds();
    expect(owned.length).toBe(1);
    const sid = owned[0];

    // User reclaims the session.
    r1.releaseSession(sid);
    expect(ledger.isOwned(sid)).toBe(false);

    // Resume (new generation, fresh runner). The replayed session() must NOT
    // re-own the session; the second prompt on the dead handle must reject.
    const e2 = new MockScriptEngine();
    const { runner: r2 } = makeRunner('userrel', e2, { ownershipLedger: ledger });
    const o2 = await r2.resume(src);
    expect(o2.status).toBe('error-paused');
    expect(r2.stateReason()).toContain('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(ledger.isOwned(sid)).toBe(false);
  });
});

// ---------------------------------------------------------------- #7 replay must not steal a foreign owner

describe('RU-14 #7 — replay does not silently steal a session another instance owns', () => {
  it('re-owning a session held by another tree is a noisy failure', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const src = `
      const s = await api.session();
      await s.prompt('one');
      await s.prompt('two');
      return 'done';`;
    const e1 = new MockScriptEngine();
    const { runner: r1 } = makeRunner('steal-a', e1, {
      ownershipLedger: ledger,
      pauseAfterCompletedCalls: 1,
    });
    const o1 = await r1.start(src);
    expect(o1.status).toBe('paused');
    const sid = r1.ownedSessionIds()[0];

    // Simulate the session having been individually released and taken by a
    // DIFFERENT instance tree.
    r1.releaseSession(sid);
    const foreign: SessionOwner = {
      instanceId: 'other-tree',
      projectSlug: TEST_PROJECT,
      hooks: { pendingRequestId: () => undefined },
    };
    ledger.own(sid, foreign);

    // r1 resume replays session() → must NOT overwrite 'other-tree'.
    const e2 = new MockScriptEngine();
    const { runner: r2 } = makeRunner('steal-a', e2, { ownershipLedger: ledger });
    const o2 = await r2.resume(src);
    // The replay hits the user-released record first (that session was released
    // by r1), so the handle is dead — but crucially the foreign owner is intact.
    expect(ledger.ownerOf(sid)?.instanceId).toBe('other-tree');
    expect(o2.status).toBe('error-paused');
  });
});

// ---------------------------------------------------------------- #11 caught vs uncaught failure replay

describe('RU-14 #11 — a caught failure keeps its control flow on replay', () => {
  it('replay re-throws a caught failure instead of re-driving it into success', { timeout: LONG }, async () => {
    // 'flaky' fails after-accept ONCE, then would succeed. The script CATCHES
    // it and takes an alternate path. On replay the failure must recur (so the
    // catch branch runs again) — not silently succeed.
    let flakyAttempts = 0;
    const engine = new MockScriptEngine({
      failFor: (p) => {
        if (p === 'flaky') {
          flakyAttempts++;
          return { phase: 'after-accept', times: 1 };
        }
        return undefined;
      },
    });
    // Pause after the 'recover' call completes (via pauseAfterCompletedCalls),
    // then resume to force a replay.
    const src2 = `
      const s = await api.session();
      let branch = 'none';
      try {
        await s.prompt('flaky');
        branch = 'success';
      } catch (e) {
        branch = 'caught:' + (e.code || '?');
        await s.prompt('recover');
      }
      return branch;`;

    // Gen1: pause after the 'recover' call completes (1 completed call: recover;
    // flaky failed so it isn't counted).
    const { runner: r1 } = makeRunner('caught-replay', engine, { pauseAfterCompletedCalls: 1 });
    const o1 = await r1.start(src2);
    expect(o1.status).toBe('paused');
    expect(flakyAttempts).toBe(1);

    // Gen2 resume: replay. flaky must re-throw from the recorded failure (no new
    // engine attempt), the catch branch runs, 'recover' replays from cache.
    const { runner: r2 } = makeRunner('caught-replay', engine, {});
    const o2 = await r2.resume(src2);
    expect(o2.status).toBe('completed');
    const value = o2.status === 'completed' ? o2.value : null;
    expect(value).toBe('caught:SCRIPT_RUNNER_ENGINE_ERROR');
    // The engine was NOT hit again for 'flaky' on replay (recorded failure).
    expect(flakyAttempts).toBe(1);
  });

  // (The uncaught → error-pause → resume-retry contract is already pinned by
  // stateModel.test.ts "error-pause → resume replays the checkpoint and
  // continues"; the #11 fix must not break it, and that suite still passes.)
});

// ---------------------------------------------------------------- #13 deferred-session concurrent writer

describe('RU-14 #13 — parallel prompts on a not-yet-materialized handle reject the second', () => {
  it('one handle drives one turn at a time even before the session id exists', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: () => 50 });
    const src = `
      const s = await api.session();
      const results = await api.parallel([
        () => s.prompt('p1').then(() => 'ok').catch(e => 'err:' + e.code),
        () => s.prompt('p2').then(() => 'ok').catch(e => 'err:' + e.code),
      ]);
      return results;`;
    const { runner } = makeRunner('defwriter', engine, {});
    const out = await runner.start(src);
    expect(out.status).toBe('completed');
    const results = (out.status === 'completed' ? out.value : []) as string[];
    // Exactly one branch succeeds; the other hits the concurrent-writer guard.
    const oks = results.filter((r) => r === 'ok').length;
    const errs = results.filter((r) => String(r).startsWith('err:SCRIPT_RUNNER_CONCURRENT_WRITER')).length;
    expect(oks).toBe(1);
    expect(errs).toBe(1);
  });
});

// ---------------------------------------------------------------- #14 parallel synchronous throw

describe('RU-14 #14 — a branch lambda that throws synchronously is aggregated, not escaped', () => {
  it('sibling branches still settle and the failure is a structured aggregate', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow' ? 60 : 0) });
    const src = `
      const a = await api.session();
      let sawAggregate = false;
      try {
        await api.parallel([
          () => a.prompt('slow'),
          () => { throw new TypeError('sync boom'); },
        ]);
      } catch (e) {
        sawAggregate = e.code === 'SCRIPT_RUNNER_PARALLEL_BRANCH_FAILURE';
      }
      return sawAggregate;`;
    const { runner } = makeRunner('syncthrow', engine, {});
    const out = await runner.start(src);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe(true);
  });
});

// ---------------------------------------------------------------- #15 run() budget

describe('RU-14 #15 — saved-script run() loops are bounded by the total-call budget', () => {
  it('an unbounded run() loop hits TOTAL_CALL_BUDGET_EXCEEDED', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine();
    const ledger = new SessionOwnershipLedger();
    const scripts: Record<string, string> = { leaf: `return api.args.n;` };
    const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n] };
    const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const loopSource = `
      let i = 0;
      for (;;) { await api.run('leaf', { n: i }); i++; }
    `;
    const { runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source: loopSource,
      engine,
      runnerOptions: { ...shared, childSpawner: spawner, totalCallBudget: 5 },
    });
    const out = await runner.start(loopSource);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED');
  });
});

// ---------------------------------------------------------------- #16 return serialization boundary

describe('RU-14 #16 — an unserializable return value is a defined error, not a silent rewrite', () => {
  it('a BigInt return fails the run instead of persisting "[object Object]"', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('retboundary', engine, {});
    const out = await runner.start(`return { amount: 10n };`);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_NONSERIALIZABLE');
  });

  it('a plain-JSON return still completes', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('retok', engine, {});
    const out = await runner.start(`return { amount: 10, tags: ['a'] };`);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toEqual({ amount: 10, tags: ['a'] });
  });
});

// ---------------------------------------------------------------- #21 awaiting-children pause

describe('RU-14 #21 — pause on an awaiting-children root reaches the running child subtree', () => {
  it('pause is accepted and cascades instead of rejecting with INVALID_STATE', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'loop' ? 150 : 0) });
    const ledger = new SessionOwnershipLedger();
    const scripts: Record<string, string> = {
      // Child keeps taking turns long enough to stay running through the pause.
      worker: `
        const s = await api.session();
        for (let i = 0; i < 80; i++) { await s.prompt('loop'); }
        return 'child-done';`,
    };
    const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n] };
    const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const rootSource = `api.run('worker'); return 'root-body-done';`;
    const { runner } = registry.create({
      projectSlug: TEST_PROJECT,
      // Body finishes immediately, leaving the unjoined child running → root
      // parks in awaiting-children.
      source: rootSource,
      engine,
      runnerOptions: { ...shared, childSpawner: spawner },
    });
    void runner.start(rootSource);
    // Wait until the root is awaiting-children (body done, child running).
    await waitFor(() => runner.state === 'awaiting-children');
    expect(runner.state).toBe('awaiting-children');
    // Pause must be accepted (no INVALID_STATE rejection) and cascade.
    await expect(runner.pause()).resolves.toBeUndefined();
    // The running child was reached by the cascade (its state becomes paused).
    const childPaused = await waitFor(() =>
      registry.list(TEST_PROJECT).some((d) => d.parentInstanceId && d.state === 'paused'),
    );
    expect(childPaused).toBe(true);
    runner.abort('test teardown');
  });
});

// ---------------------------------------------------------------- #18 torn-tail append

describe('RU-14 #18 — a torn final line does not swallow the next appended record', () => {
  it('the record after a torn tail is still readable', () => {
    const store = new CheckpointStore(TEST_PROJECT, 'torn');
    store.init({
      scriptName: null,
      displayName: 'ad-hoc #1',
      createdAt: new Date().toISOString(),
      state: 'created',
      initialSource: 'x',
    });
    // Simulate a hard kill mid-append: write a partial JSON line with no newline.
    writeFileSync(store.logPath, '{"type":"source","source":"a","recordedAt":"t1"}\n{"type":"comp', 'utf8');
    // A fresh store generation appends — must seal the torn tail first.
    const store2 = new CheckpointStore(TEST_PROJECT, 'torn');
    store2.append({ type: 'source', source: 'b', recordedAt: 't2' });
    const records = store2.load();
    const sources = records.filter((r) => r.type === 'source').map((r) => (r as { source: string }).source);
    // Both the pre-tear source and the newly appended one survive; the torn
    // middle line is dropped alone (not welded to the new record).
    expect(sources).toContain('a');
    expect(sources).toContain('b');
  });
});

// ---------------------------------------------------------------- #19 / #25 named-session store

describe('RU-14 #19/#25 — named-session store: atomic write + prototype-safe names', () => {
  it('binds and resolves normal names', () => {
    const store = new NamedSessionStore(TEST_PROJECT);
    store.bind('nightly', 'sess-1');
    expect(store.resolve('nightly')).toBe('sess-1');
  });

  it('a __proto__ name does not return the Object prototype (#25)', () => {
    const store = new NamedSessionStore(TEST_PROJECT);
    expect(store.resolve('__proto__')).toBeUndefined();
    expect(store.resolve('toString')).toBeUndefined();
    // Binding under such a name stores/resolves a real value, not a setter trap.
    store.bind('__proto__', 'sess-proto');
    expect(store.resolve('__proto__')).toBe('sess-proto');
    expect(store.resolve('toString')).toBeUndefined();
  });

  it('the file is written atomically (no .tmp left, valid JSON)', () => {
    const store = new NamedSessionStore(TEST_PROJECT);
    store.bind('a', 's1');
    store.bind('b', 's2');
    expect(existsSync(`${store.filePath}.tmp`)).toBe(false);
    const parsed = JSON.parse(readFileSync(store.filePath, 'utf8')) as Record<string, string>;
    expect(parsed).toEqual({ a: 's1', b: 's2' });
  });
});

// ---------------------------------------------------------------- #23 corrupt transcript judgment

describe('RU-14 #23 — an unreadable transcript is judgment-impossible, not a grounded ①', () => {
  it('a transcript of only unparseable lines throws JUDGMENT_INDETERMINATE', async () => {
    const dir = join(home(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'corrupt.jsonl');
    writeFileSync(p, '{"type":"user" BROKEN\n{ not json at all\n', 'utf8');
    await expect(
      judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 1 }),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_JUDGMENT_INDETERMINATE' });
  });

  it('an absent transcript is still a grounded not-delivered (①)', async () => {
    const judged = await judgeFromTranscript({
      transcriptPath: join(home(), 'does-not-exist.jsonl'),
      prompt: 'target',
      occurrence: 1,
    });
    expect(judged.verdict).toBe('not-delivered');
  });
});

// ---------------------------------------------------------------- #24 continue-recovery harvest

describe('RU-14 #24 — a completed continue nudge is harvested, not re-nudged forever', () => {
  it('an interrupted original turn whose nudge completed is judged completed', async () => {
    const CONTINUE_NUDGE =
      'Continue. If you already completed my previous instruction, repeat that answer exactly; otherwise finish it now.';
    const dir = join(home(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'continue.jsonl');
    // Original prompt turn: interrupted (no terminal stop). Then the nudge turn
    // completes terminally.
    const lines = [
      { type: 'user', message: { role: 'user', content: 'do the thing' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stop_reason: null } },
      { type: 'user', message: { role: 'user', content: CONTINUE_NUDGE } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'the full answer' }], stop_reason: 'end_turn' } },
    ];
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const judged = await judgeFromTranscript({
      transcriptPath: p,
      prompt: 'do the thing',
      occurrence: 1,
      continuationPrompt: CONTINUE_NUDGE,
    });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('the full answer');
  });

  it('without the nudge follow-up it stays interrupted', async () => {
    const dir = join(home(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'still-interrupted.jsonl');
    const lines = [
      { type: 'user', message: { role: 'user', content: 'do the thing' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stop_reason: null } },
    ];
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const judged = await judgeFromTranscript({
      transcriptPath: p,
      prompt: 'do the thing',
      occurrence: 1,
      continuationPrompt: 'some nudge',
    });
    expect(judged.verdict).toBe('interrupted');
  });
});

// ---------------------------------------------------------------- #12 readProjectFile replay path match

describe('RU-14 #12 — readProjectFile replay compares the recorded path', () => {
  it('an edited read path returns the NEW file, not the recorded one', { timeout: LONG }, async () => {
    const root = join(home(), 'proj');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'AAA', 'utf8');
    writeFileSync(join(root, 'b.txt'), 'BBB', 'utf8');

    const e1 = new MockScriptEngine();
    const { runner: r1 } = makeRunner('pf', e1, { projectRoot: root, pauseAfterCompletedCalls: 1 });
    // Read a.txt, then a prompt (to allow a pause boundary), then pause.
    const o1 = await r1.start(`
      const s = await api.session();
      const body = await api.readProjectFile('a.txt');
      await s.prompt('mark');
      return body;`);
    expect(o1.status).toBe('paused');

    // Resume with the read path edited to b.txt — must return BBB, not AAA.
    const e2 = new MockScriptEngine();
    const { runner: r2 } = makeRunner('pf', e2, { projectRoot: root });
    const o2 = await r2.resume(`
      const s = await api.session();
      const body = await api.readProjectFile('b.txt');
      await s.prompt('mark');
      return body;`);
    expect(o2.status).toBe('completed');
    expect(o2.status === 'completed' ? o2.value : null).toBe('BBB');
  });
});

// ---------------------------------------------------------------- #22 readProjectFile symlink escape

describe('RU-14 #22 — readProjectFile refuses a link that resolves outside the root', () => {
  it('a symlink pointing outside the project root is rejected', { timeout: LONG }, async () => {
    const root = join(home(), 'proj22');
    const outside = join(home(), 'outside');
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'SECRET', 'utf8');
    let linked = true;
    try {
      symlinkSync(outside, join(root, 'link'), 'dir');
    } catch {
      linked = false; // Windows without symlink privilege — skip the assertion
    }
    if (!linked) return;
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('pf22', engine, { projectRoot: root });
    const out = await runner.start(`
      const body = await api.readProjectFile('link/secret.txt');
      return body;`);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT');
  });
});
