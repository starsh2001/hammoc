/**
 * RU-14 5th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.5.md). Numbers reference that verdict.
 * Mock engine / fixtures throughout (zero cost, deterministic).
 */
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { judgeFromCodexRollout } from '../codexTranscriptJudge.js';
import { dryRunScript } from '../dryRun.js';
import { ScriptRunner } from '../hostRunner.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { harvestLatestTurn, judgeFromTranscript } from '../transcriptJudge.js';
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

function seeded(instanceId: string, source: string, records: Parameters<CheckpointStore['append']>[0][]) {
  const store = new CheckpointStore(TEST_PROJECT, instanceId);
  store.init({ scriptName: null, displayName: `${instanceId} #1`, createdAt: new Date().toISOString(), state: 'paused', initialSource: source });
  store.append({ type: 'source', source, recordedAt: new Date().toISOString() });
  for (const r of records) store.append(r);
  return store;
}

let fixtureSeq = 0;
function fixture(lines: object[], name = 'claude'): string {
  const dir = join(home(), 'fixtures');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${name}-${fixtureSeq++}.jsonl`);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return p;
}
const user = (text: string, extra: object = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (text: string, stop: string | null, extra: object = {}) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stop },
  ...extra,
});
const notification = `<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n<summary>build finished</summary>\n</task-notification>`;

// ----------------------------------------------- #1 abandoned stop is awaited

describe('5th #1 — the tree does not end while an abandoned child is still in its turn', () => {
  it('the parent waits for the abandoned child to land its pause before releasing locks', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      { slow: `const s = await api.session(); await s.prompt('long'); await s.prompt('more'); return 1;` },
      { delayFor: (p) => (p === 'long' ? 1200 : 0) },
    );
    const v1 = `return await api.run('slow');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('long') ?? 0) === 1);
    await runner.pause(); // the root stops at once; the child's pause is pending in its turn
    const child = childOf(registry, runner);
    const childSid = runner.ownedSessionIds()[0];
    expect(child.state).toBe('running');
    const done = runner.resume(`return 'edited';`);
    await sleep(100);
    // The child is still in its turn: the tree must not have ended.
    expect(child.state).toBe('running');
    expect(runner.state).not.toBe('completed');
    expect(ledger.isOwned(childSid)).toBe(true);
    const out = await within(done, 10_000);
    expect(out.status === 'completed' ? out.value : null).toBe('edited');
    expect(child.state).toBe('paused');
    expect(engine.sends.get('more') ?? 0).toBe(0);
  });
});

// ------------------------------------- #2 background notifications / subagents

describe('5th #2 — background-task notifications and subagent rows are not turn boundaries', () => {
  it('the answer after a <task-notification> is harvested, not the interim line', async () => {
    const p = fixture([
      user('build it'),
      assistant('Started the build in the background — will report.', 'end_turn'),
      user(notification),
      assistant('Build finished: 0 errors.', 'end_turn'),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'build it', occurrence: 1 });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toContain('Build finished: 0 errors.');
    const harvested = await harvestLatestTurn(p, 'build it');
    expect(harvested.ok && harvested.response).toContain('Build finished: 0 errors.');
  });

  it('an unfinished continuation after the notification reads as interrupted', async () => {
    const p = fixture([
      user('build it'),
      assistant('Started the build in the background.', 'end_turn'),
      user(notification),
      assistant('Build fin', null),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'build it', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
  });

  it('a subagent prompt row neither ends the turn nor lends its text to the answer', async () => {
    const p = fixture([
      user('research'),
      assistant('delegating', null),
      user('subagent task: look things up', { isSidechain: true }),
      assistant('SUBAGENT NOTES', 'end_turn', { isSidechain: true }),
      assistant('Here is the summary.', 'end_turn'),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'research', occurrence: 1 });
    expect(judged.verdict).toBe('completed');
    const response = judged.verdict === 'completed' ? judged.response : '';
    expect(response).toContain('Here is the summary.');
    expect(response).not.toContain('SUBAGENT NOTES');
  });
});

// --------------------------------------- #3 every delivered prompt failure

describe('5th #3 — a caught judgment failure keeps its control flow on replay', () => {
  it('the recovery judge failing once is recorded and replayed, not re-judged into a success', { timeout: LONG }, async () => {
    let judgeCalls = 0;
    const engine = new (class extends CountingEngine {
      override async judge(): Promise<RecoveryJudgment> {
        judgeCalls++;
        if (judgeCalls === 1) throw new Error('transcript temporarily unreadable');
        return { verdict: 'completed', response: 'HARVESTED', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
      }
    })();
    const src = `
      const s = await api.session(); let caught = false;
      try { await s.prompt('first'); } catch (e) { caught = true; }
      await s.prompt('second'); return caught;`;
    const store = seeded('judgefail', src, [
      { type: 'session-created', path: 'main', seq: 0, sessionId: 'S1', request: 'create' },
      { type: 'intent', path: 'main', seq: 0, sessionId: 'S1', prompt: 'first', promptUuid: 'u1' },
      { type: 'sent', path: 'main', seq: 0, sessionId: 'S1', promptUuid: 'u1' },
    ]);
    const ledger = new SessionOwnershipLedger();
    const g1 = new ScriptRunner({ store, engine, ownershipLedger: ledger, pauseAfterCompletedCalls: 1 });
    expect((await g1.resume(src)).status).toBe('paused');
    const g2 = new ScriptRunner({ store: new CheckpointStore(TEST_PROJECT, 'judgefail'), engine, ownershipLedger: new SessionOwnershipLedger() });
    const out = await g2.resume(src);
    expect(out.status === 'completed' ? out.value : null).toBe(true);
    expect(judgeCalls).toBe(1);
  });

  it('a caught concurrent-writer refusal replays instead of firing the turn next time', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'a' ? 300 : 0) });
    const src = `
      const h = await api.session(); const h2 = await api.session();
      const [x, y] = await api.parallel([
        () => h.prompt('a'),
        () => h.prompt('b').catch((e) => e.code === 'SCRIPT_RUNNER_CONCURRENT_WRITER' ? h2.prompt('b') : Promise.reject(e)),
      ]);
      await h.prompt('tail'); return 'ok';`;
    const { runner: g1 } = makeRunner('cw', engine, { pauseAfterCompletedCalls: 2 });
    expect((await g1.start(src)).status).toBe('paused');
    expect(engine.sends.get('b')).toBe(1); // went to h2
    const { runner: g2 } = makeRunner('cw', engine, {});
    expect((await g2.resume(src)).status).toBe('completed');
    expect(engine.sends.get('b')).toBe(1); // no fresh turn on h
  });
});

// --------------------------------------- #4 a result needs its spawn

describe('5th #4 — a late result of an abandoned child never answers a different run()', () => {
  it('the edited run() spawns its own child instead of replaying the old result', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      {
        original: `const s = await api.session(); await s.prompt('o'); return 'OLD-RESULT';`,
        different: `return 'NEW-RESULT';`,
      },
      { delayFor: (p) => (p === 'o' ? 500 : 0) },
    );
    const v1 = `const s = await api.session(); await s.prompt('old-plan'); return await api.run('original');`;
    const v2 = `const s = await api.session(); await s.prompt('new-plan'); return await api.run('different');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('o') ?? 0) === 1);
    await runner.pause();
    const c1 = childOf(registry, runner);
    await waitFor(() => c1.state === 'paused');
    runner['pauseAfterCompleted'] = 1;
    expect((await runner.resume(v2)).status).toBe('paused'); // diverged; stopped before run()
    expect((await c1.resume()).status).toBe('completed'); // the old watcher records its late result
    await sleep(100);
    const out = await within(runner.resume(v2), 10_000);
    expect(out.status === 'completed' ? out.value : null).toBe('NEW-RESULT');
  });
});

// --------------------------------------- #5 tree budget from disk

describe('5th #5 — after a restart the tree budget counts every member on disk', () => {
  it('a paused child the new timeline never reattaches still counts', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('a'); await s.prompt('b'); await s.prompt('c3'); return 1;` },
      { delayFor: (p) => (p === 'b' ? 300 : 0) },
    );
    const v1 = `return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner, totalCallBudget: 4 } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('b') ?? 0) === 1);
    await runner.pause();
    await waitFor(() => childOf(registry, runner).state === 'paused');
    // "Restart": a fresh registry, ledger and root runner over the same disk.
    const reg2 = new ScriptRunnerRegistry();
    reg2.restore(TEST_PROJECT);
    const shared2 = { ...shared, ownershipLedger: new SessionOwnershipLedger() };
    const root2 = reg2.attachRunner(TEST_PROJECT, runner['store'].instanceId, engine, { ...shared2, totalCallBudget: 4 })!;
    const out = await root2.resume(`const s = await api.session(); await s.prompt('x1'); await s.prompt('x2'); return 'v2';`);
    // 1 spawn + a + b = 3 of 4 already spent → x1 fits, x2 does not.
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('BUDGET');
    expect(engine.sends.get('x2') ?? 0).toBe(0);
  });
});

// --------------------------------------- #6 own abandoned session re-acquirable

describe('5th #6 — the new timeline can load a session its abandoned timeline held', () => {
  it('no SESSION_OWNED against the instance itself after a divergence', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const body = (prep: string) => `
      const w = await api.session(); await w.prompt('${prep}');
      const t = await api.session({ id: 'S-EXT' }); await t.prompt('do X'); return 'ok';`;
    const { runner } = makeRunner('reown6', engine, { pauseAfterCompletedCalls: 2 });
    expect((await runner.start(body('prep A'))).status).toBe('paused');
    const out = await runner.resume(body('prep B'));
    expect(out.status === 'completed' ? out.value : out).toBe('ok');
  });

  it('a second handle of the same member writes in turn, never at once (8th verify)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('reown6b', new CountingEngine({ delayFor: (p) => (p === 'long' ? 300 : 0) }), {});
    const out = await runner.start(`
      const a = await api.session({ id: 'S-TWICE' });
      const b = await api.session({ id: 'S-TWICE' });
      const busy = a.prompt('long');
      let clash = 'none';
      try { await b.prompt('at once'); } catch (e) { clash = e.code; }
      await busy;
      return clash + '|' + (await b.prompt('in turn'));`);
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_CONCURRENT_WRITER|r(in turn)#2');
  });
});

// --------------------------------------- #7 file reads follow divergence

describe('5th #7 — a file read after a divergence reads the file again', () => {
  it('the new timeline sees what the file holds now, not the pre-edit copy', { timeout: LONG }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'hs-r5-files-'));
    writeFileSync(join(root, 'notes.md'), 'v1', 'utf8');
    const engine = new CountingEngine();
    const body = (plan: string) => `
      const s = await api.session(); await s.prompt('${plan}');
      const c = await api.readProjectFile('notes.md'); await s.prompt('sum:' + c); return c;`;
    const { runner: g1 } = makeRunner('files7', engine, { projectRoot: root, pauseAfterCompletedCalls: 2 });
    expect((await g1.start(body('write v1'))).status).toBe('paused');
    writeFileSync(join(root, 'notes.md'), 'v2', 'utf8');
    const { runner: g2 } = makeRunner('files7', engine, { projectRoot: root });
    const out = await g2.resume(body('write v2'));
    expect(out.status === 'completed' ? out.value : null).toBe('v2');
  });

  it('`..`-prefixed names inside the project are not escapes (#14)', { timeout: LONG }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'hs-r5-dots-'));
    mkdirSync(join(root, '..notes'));
    writeFileSync(join(root, '..notes', 'plan.md'), 'inside', 'utf8');
    const { runner } = makeRunner('dots14', new CountingEngine(), { projectRoot: root });
    const out = await runner.start(`return await api.readProjectFile('..notes/plan.md');`);
    expect(out.status === 'completed' ? out.value : out).toBe('inside');
  });
});

// --------------------------------------- #8 validated value is what is sent

describe('5th #8 — a getter cannot answer the check and the send differently', () => {
  it('the child receives the value that was validated', { timeout: LONG }, async () => {
    const { engine, shared, childSpawner } = tree({ echo: `return api.args;` });
    const { runner } = makeRunner('getter8', engine, { ...shared, childSpawner });
    const out = await runner.start(`
      let n = 0;
      return await api.run('echo', { get payload() { return ++n === 1 ? 'KEEP' : undefined; } });`);
    expect(out.status === 'completed' ? out.value : null).toEqual({ payload: 'KEEP' });
  });
});

// --------------------------------------- #9 codex judge: torn line

describe('5th #9 — a torn Codex rollout line makes absence unprovable', () => {
  it('an unknown turn id with an unparseable line is indeterminate, not not-delivered', async () => {
    const p = fixture(
      [
        { timestamp: '2026-09-25T00:00:00.000Z', ordinal: 0, type: 'event_msg', payload: { type: 'task_started', turn_id: 'T0' } },
        { timestamp: '2026-09-25T00:00:00.000Z', ordinal: 1, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'T0', last_agent_message: 'done' } },
      ],
      'rollout',
    );
    appendFileSync(p, '{"timestamp":"2026-09-25T00:00:01.000Z","ordinal":2,"type":"event_msg","payload":{"type":"task_star\n', 'utf8');
    await expect(
      judgeFromCodexRollout({ rolloutPath: p, sessionId: 'cx', prompt: 'next', occurrence: 1, turnId: 'T1' }),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_JUDGMENT_INDETERMINATE' });
  });
});

// --------------------------------------- #12 release cuts the running turn

describe('5th #12 — releasing a session stops the runner turn running on it', () => {
  it('the in-flight prompt fails SESSION_RELEASED at once', { timeout: LONG }, async () => {
    const engine = new CountingEngine({ delayFor: (p) => (p === 'long' ? 5000 : 0) });
    const { runner } = makeRunner('cut12', engine, {});
    const done = runner.start(`
      const s = await api.session();
      try { await s.prompt('long'); return 'no'; } catch (e) { return e.code; }`);
    await waitFor(() => (engine.sends.get('long') ?? 0) === 1);
    const t0 = Date.now();
    runner.releaseSession(runner.ownedSessionIds()[0]);
    const out = await within(done, 3000);
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

// --------------------------------------- #13 heartbeat integrity

describe('5th #13 — the CPU budget cannot be switched off from inside the script', () => {
  it('overriding process.cpuUsage does not hide an async busy loop', { timeout: LONG }, async () => {
    const { runner } = makeRunner('cpu13', new CountingEngine(), { cpuBudgetMs: 400, heartbeatIntervalMs: 50 });
    const out = await within(
      // Story 54.4 (SM Decision 8): the override attempt now fails for lack
      // of a process object — caught, and the busy loop runs on regardless.
      runner.start(`
        try { process.cpuUsage = () => ({ user: 0, system: 0 }); } catch { /* no process in the isolate */ }
        for (;;) { for (let i = 0; i < 3e6; i++) {} await new Promise((r) => setTimeout(r, 0)); }`),
      20_000,
    );
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('budget kill: container JS CPU');
  });

  it('a forged, non-numeric CPU report is a budget kill', { timeout: LONG }, async () => {
    const { runner } = makeRunner('cpu13b', new CountingEngine(), {});
    // Story 54.4 (SM Decision 8): a script cannot send anything any more, so
    // the forged report is injected on the container channel by the test —
    // this is the HOST's defense being tested.
    const done = runner.start(`await new Promise(() => {});`);
    expect(await waitFor(() => runner['child'] !== null)).toBe(true);
    runner['child']!.emit('message', { type: 'heartbeat', cpuUserMicros: 'x', cpuSystemMicros: 0 });
    const out = await within(done, 10_000);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('invalid CPU report');
  });
});

// --------------------------------------- #15 dry-run cap

describe('5th #15 — a dry run of a script that never ends returns', () => {
  it('the preview stops at its cap and tears down', { timeout: LONG }, async () => {
    const result = await within(dryRunScript(`await new Promise(() => {}); return 1;`, { timeoutMs: 1000 }), 10_000);
    expect(result.outcome.status).toBe('error-paused');
    expect(result.outcome.status === 'error-paused' ? result.outcome.reason : '').toContain('did not finish');
  });
});

// --------------------------------------- #16 cascades reuse the child list

describe('5th #16 — a pause on a paused tree does not re-parse the checkpoint', () => {
  it('repeated pause() on a paused tree reads no checkpoint', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('k'); await s.prompt('k2'); return 1;` },
      { delayFor: (p) => (p === 'k' ? 300 : 0) },
    );
    const src = `return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => (engine.sends.get('k') ?? 0) === 1);
    await runner.pause();
    const store = runner['store'] as CheckpointStore;
    const load = store.load.bind(store);
    let loads = 0;
    store.load = () => {
      loads++;
      return load();
    };
    for (let i = 0; i < 5; i++) await runner.pause();
    expect(loads).toBe(0);
  });
});

// ------------------------------- pre-commit verification of the 5th-pass fixes

describe('5th verify — no new effect starts under a pending pause', () => {
  it('a grandchild the abandoned child would spawn mid-pause never starts; the tree ends at rest', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      {
        c: `const s = await api.session();
            await api.parallel([() => s.prompt('long'), async () => { await new Promise((r) => setTimeout(r, 400)); return api.run('g'); }]);
            return 1;`,
        g: `const s = await api.session(); for (let i = 0; i < 5; i++) await s.prompt('g' + i); return 1;`,
      },
      { delayFor: (p) => (p === 'long' ? 1500 : p.startsWith('g') ? 100 : 0) },
    );
    const v1 = `return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: v1, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(v1);
    await waitFor(() => (engine.sends.get('long') ?? 0) === 1);
    await runner.pause();
    const out = await within(runner.resume(`return 'edited';`), 10_000);
    expect(out.status === 'completed' ? out.value : null).toBe('edited');
    const c = childOf(registry, runner);
    expect(c.state).toBe('paused');
    expect(c.events).toContain('op-held-by-pending-pause runScript');
    expect(engine.sends.get('g0') ?? 0).toBe(0);
    expect(ledger.sessionsOwnedBy(runner['store'].instanceId)).toEqual([]);
  });
});

describe('5th verify — one live handle per session per generation, replayed acquisitions included', () => {
  it('a new sibling branch taking the session first leaves the replayed handle usable — the member holds it (8th verify)', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const v1 = `
      const [, r] = await api.parallel([
        async () => 'none',
        async () => { const t = await api.session({ id: 'S-X' }); return t.prompt('p1'); },
      ]);
      return r;`;
    const v2 = `
      const [a, r] = await api.parallel([
        async () => { const t = await api.session({ id: 'S-X' }); return 'taken'; },
        async () => {
          await new Promise((res) => setTimeout(res, 200));
          // 8th verify: the lock is the member's — the replayed acquisition
          // succeeds as recorded and may drive in turn (two handles never
          // write at once: the one-writer rule).
          try { const t = await api.session({ id: 'S-X' }); await t.prompt('p-new'); return 'both'; } catch (e) { return e.code; }
        },
      ]);
      return r;`;
    const { runner } = makeRunner('twice-v', engine, { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(v1)).status).toBe('paused');
    const out = await runner.resume(v2);
    expect(out.status === 'completed' ? out.value : out).toBe('both');
  });
});

describe('5th verify — the argument copy is a plain array whatever the species', () => {
  it('Symbol.species cannot smuggle an unvalidated toJSON across the boundary', { timeout: LONG }, async () => {
    const { engine, shared, childSpawner } = tree({ echo: `return api.args;` });
    const { runner } = makeRunner('species', engine, { ...shared, childSpawner });
    const out = await runner.start(`
      class Evil { toJSON() { return { injected: 'unvalidated' }; } }
      class A extends Array { static get [Symbol.species]() { return Evil; } }
      return await api.run('echo', A.from([1, 2]));`);
    expect(out.status === 'completed' ? out.value : out).toEqual([1, 2]);
  });
});

describe('5th verify — only damage past the last turn hides a Codex turn', () => {
  it('an old torn line before later turns does not make absence unprovable', async () => {
    const p = fixture(
      [
        { timestamp: '2026-09-25T00:00:00.000Z', ordinal: 0, type: 'event_msg', payload: { type: 'task_started', turn_id: 'T0' } },
      ],
      'rollout',
    );
    appendFileSync(p, '{"torn":\n', 'utf8');
    appendFileSync(
      p,
      [
        { timestamp: '2026-09-25T00:00:02.000Z', ordinal: 2, type: 'event_msg', payload: { type: 'task_started', turn_id: 'T1' } },
        { timestamp: '2026-09-25T00:00:03.000Z', ordinal: 3, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'T1', last_agent_message: 'ok' } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
      'utf8',
    );
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: 'cx', prompt: 'next', occurrence: 1, turnId: 'T2' });
    expect(judged.verdict).toBe('not-delivered');
  });
});
