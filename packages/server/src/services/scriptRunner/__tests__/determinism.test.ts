/**
 * Story 52.4 — determinism suite: time/random global wrapping with
 * fire-and-forget recording and preload replay (AC1/Task 1), readProjectFile
 * host op with boundary/size enforcement and recorded-copy replay (AC3/Task
 * 2), and the explicit whole-boundary replay suite over every external-state
 * row of the contract's 결정성 경계 table (AC2/Task 3).
 *
 * Mock engine throughout (52.2/52.3 precedent — the determinism boundary is
 * host/container logic, engine-independent). Every test runs on the per-test
 * HAMMOC_HOME_OVERRIDE temp home.
 */
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NamedSessionStore } from '../namedSessionStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { PROJECT_FILE_MAX_BYTES } from '../policy.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { CheckpointStore } from '../checkpointStore.js';
import { makeRunner, sleep, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();

const LONG = 60_000;

/** Recorded time/random values keyed like the container preload. */
function recordedValues(store: CheckpointStore): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const record of store.load()) {
    if (record.type === 'determinism' && (record.kind === 'time' || record.kind === 'perf' || record.kind === 'random')) {
      map.set(`${record.kind}:${record.path}:${record.seq}`, record.value);
    }
  }
  return map;
}

describe('Task 1 / AC1 — 시간·난수 래핑: 최초 기록 · 프리로드 replay', () => {
  it('first run records values; resume replay returns the recorded values, not fresh clock/random', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('det-time', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      const t1 = Date.now();
      const p1 = performance.now();
      const d1 = new Date().getTime();
      const r1 = Math.random();
      const s = await api.session();
      const a = await s.prompt('one');
      const b = await s.prompt('two');
      return { t1, p1, d1, r1, a, b };
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');

    // The fire-and-forget records landed on disk before the pause: two
    // wall-clock 'time' calls (Date.now / zero-arg new Date share the kind
    // counter), one 'perf' (performance.now has its own clock domain since
    // RU-14 7th-pass #7) and one 'random', all on 'main'.
    const recorded = recordedValues(store);
    expect([...recorded.keys()].sort()).toEqual([
      'perf:main:0',
      'random:main:0',
      'time:main:0',
      'time:main:1',
    ]);

    await sleep(20); // guarantee the wall clock moved — a re-asked clock could not coincide
    const callsBefore = engine.callCount;
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    // Replay returned the RECORDED values (⑵/⑶ — identical to the first run).
    expect(value?.t1).toBe(recorded.get('time:main:0'));
    expect(value?.p1).toBe(recorded.get('perf:main:0'));
    expect(value?.d1).toBe(recorded.get('time:main:1'));
    expect(value?.r1).toBe(recorded.get('random:main:0'));
    expect(value?.a).toBe('r(one)#1');
    // No re-recording of the replayed prefix — the record set is unchanged.
    expect(recordedValues(store)).toEqual(recorded);
    // 'one' replayed from cache; only 'two' cost an engine send.
    expect(engine.callCount).toBe(callsBefore + 1);
  });

  it('parallel branches identify time/random independently per path', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('det-parallel', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 2,
    });
    const src = `
      const [x, y] = await api.parallel([
        async () => { const t = Date.now(); const r = Math.random(); const s = await api.session(); const a = await s.prompt('a'); return { t, r, a }; },
        async () => { const t = Date.now(); const r = Math.random(); const s = await api.session(); const b = await s.prompt('b'); return { t, r, b }; },
      ]);
      const tail = await (await api.session()).prompt('tail');
      return { x, y, tail };
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');

    const recorded = recordedValues(store);
    // Each branch got its own path with its own seq-0 records (⑷).
    expect([...recorded.keys()].sort()).toEqual([
      'random:main.p0b0:0',
      'random:main.p0b1:0',
      'time:main.p0b0:0',
      'time:main.p0b1:0',
    ]);

    const out = await runner.resume();
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, Record<string, unknown>>) : null;
    expect(value?.x.t).toBe(recorded.get('time:main.p0b0:0'));
    expect(value?.x.r).toBe(recorded.get('random:main.p0b0:0'));
    expect(value?.y.t).toBe(recorded.get('time:main.p0b1:0'));
    expect(value?.y.r).toBe(recorded.get('random:main.p0b1:0'));
  });

  it('function-call Date() (no new) is absorbed into the time record/replay path (Story 52.6, Task 4.3)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('det-date-call', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      const d1 = Date(); // function call — returns a current-time STRING
      const s = await api.session();
      const a = await s.prompt('one');
      const d2 = Date();
      return { d1, d2, a };
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused'); // d1 recorded, 'one' completed, d2 not yet
    const recorded = recordedValues(store);
    expect(recorded.has('time:main:0')).toBe(true);

    await sleep(20); // move the wall clock — a re-asked Date() could not coincide
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    // Replay reconstructed the SAME string from the recorded epoch-ms.
    expect(typeof value?.d1).toBe('string');
    expect(value?.d1).toBe(new Date(recorded.get('time:main:0') as number).toString());
    // The replayed slot was not re-recorded; the NEW call recorded fresh.
    const after = recordedValues(store);
    expect(after.get('time:main:0')).toBe(recorded.get('time:main:0'));
    expect(value?.d2).toBe(new Date(after.get('time:main:1') as number).toString());
    expect(value?.a).toBe('r(one)#1'); // 'one' replayed from cache
  });

  it('after an edit, recorded slots replay even on a diverged prompt path; new calls get fresh values', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { store, runner } = makeRunner('det-edit', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      const t1 = Date.now();
      const r1 = Math.random();
      const s = await api.session();
      const a = await s.prompt('one');
      const b = await s.prompt('two');
      return { t1, r1, a, b };
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused');
    const recorded = recordedValues(store);

    // Edit BOTH: the first prompt's text (diverging the 'main' prompt path at
    // seq 0) and a new Math.random() call appended after the recorded one.
    const edited = `
      const t1 = Date.now();
      const r1 = Math.random();
      const r2 = Math.random();
      const s = await api.session();
      const a = await s.prompt('one-edited');
      return { t1, r1, r2, a };
    `;
    const out = await runner.resume(edited);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    // (kind, path, seq) matching is INDEPENDENT of prompt divergence (SM
    // Decision 2): the recorded slots reused despite the diverged path…
    expect(value?.t1).toBe(recorded.get('time:main:0'));
    expect(value?.r1).toBe(recorded.get('random:main:0'));
    // …while the NEW call computed fresh and recorded itself (⑸).
    expect(recorded.has('random:main:1')).toBe(false);
    expect(recordedValues(store).get('random:main:1')).toBe(value?.r2);
    // The edited prompt ran fresh (divergence intact for prompts) — same
    // replayed session, so the mock's per-session turn counter reads #2.
    expect(value?.a).toBe('r(one-edited)#2');
  });
});

describe('Task 2 / AC3 — readProjectFile: 기록·재생 · 경계 · 크기 한도', () => {
  it('records the whole content per read (repeat reads keep their own records) and replays the recorded copy with zero disk re-reads', { timeout: LONG }, async () => {
    const projectRoot = join(home(), 'proj');
    mkdirSync(projectRoot, { recursive: true });
    const notes = join(projectRoot, 'notes.md');
    writeFileSync(notes, 'v1', 'utf8');
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'one' ? 250 : 0) });
    const { store, runner } = makeRunner('det-file', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      projectRoot,
      pauseAfterCompletedCalls: 2,
    });
    const src = `
      const first = await api.readProjectFile('notes.md');
      const s = await api.session();
      const a = await s.prompt('one');
      const second = await api.readProjectFile('notes.md');
      const b = await s.prompt('two');
      return { first, second, a, b };
    `;
    const outcomePromise = runner.start(src);
    // Overwrite strictly between read #1 and read #2: wait for read #1's
    // record to land, then swap the content while prompt 'one' (250ms mock
    // delay) is still in flight.
    await waitFor(() =>
      store.load().some((r) => r.type === 'determinism' && r.kind === 'project-file'),
    );
    writeFileSync(notes, 'v2', 'utf8');
    const first = await outcomePromise;
    expect(first.status).toBe('paused');

    const fileRecords = store
      .load()
      .filter((r) => r.type === 'determinism' && r.kind === 'project-file');
    expect(fileRecords.map((r) => (r.type === 'determinism' ? r.seq : -1))).toEqual([0, 1]);
    expect(fileRecords.map((r) => (r.value as { content: string }).content)).toEqual(['v1', 'v2']);

    // Delete the file — replay must come from the records, not the disk.
    unlinkSync(notes);
    const callsBefore = engine.callCount;
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    expect(value?.first).toBe('v1');
    expect(value?.second).toBe('v2');
    expect(engine.callCount).toBe(callsBefore); // both prompts cached too
  });

  it('root escape, oversize, and read failure are defined errors — caught means continue', { timeout: LONG }, async () => {
    const projectRoot = join(home(), 'proj2');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'big.bin'), Buffer.alloc(PROJECT_FILE_MAX_BYTES + 1));
    const outsideAbs = join(home(), 'elsewhere.txt').replace(/\\/g, '/');
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('det-file-errors', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      projectRoot,
    });
    const src = `
      const codes = [];
      try { await api.readProjectFile('../escape.txt'); } catch (e) { codes.push(e.code); }
      try { await api.readProjectFile('${outsideAbs}'); } catch (e) { codes.push(e.code); }
      try { await api.readProjectFile('big.bin'); } catch (e) { codes.push(e.code); }
      try { await api.readProjectFile('missing.md'); } catch (e) { codes.push(e.code); }
      return codes;
    `;
    const out = await runner.start(src);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toEqual([
      'SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT',
      'SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT',
      'SCRIPT_RUNNER_PROJECT_FILE_TOO_LARGE',
      'SCRIPT_RUNNER_PROJECT_FILE_READ_FAILED',
    ]);

    // Uncaught, the same defined error lands in error-pause (ⓐ-2 default).
    const uncaught = makeRunner('det-file-errors-uncaught', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      projectRoot,
    });
    const uncaughtOut = await uncaught.runner.start(`await api.readProjectFile('../escape.txt');`);
    expect(uncaughtOut.status).toBe('error-paused');
    expect(uncaught.runner.stateReason()).toContain('SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT');

    // Direct measurement of the UNCAUGHT size-limit path (Story 52.6, Task
    // 4.4 — the 52.4 QA gap): oversize itself, uncaught, lands in error-pause.
    const uncaughtBig = makeRunner('det-file-too-large-uncaught', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      projectRoot,
    });
    const bigOut = await uncaughtBig.runner.start(`await api.readProjectFile('big.bin');`);
    expect(bigOut.status).toBe('error-paused');
    expect(uncaughtBig.runner.stateReason()).toContain('SCRIPT_RUNNER_PROJECT_FILE_TOO_LARGE');
  });

  it('a missing project root is an explicit non-target; uncaught, the defined error lands in error-pause (ⓐ-2)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const caught = makeRunner('det-noroot-caught', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const caughtOut = await caught.runner.start(`
      try { await api.readProjectFile('x.md'); } catch (e) { return e.code; }
    `);
    expect(caughtOut.status).toBe('completed');
    expect(caughtOut.status === 'completed' ? caughtOut.value : null).toBe(
      'SCRIPT_RUNNER_PROJECT_ROOT_UNAVAILABLE',
    );

    const uncaught = makeRunner('det-noroot-uncaught', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const uncaughtOut = await uncaught.runner.start(`await api.readProjectFile('x.md');`);
    expect(uncaughtOut.status).toBe('error-paused');
    expect(uncaught.runner.stateReason()).toContain('SCRIPT_RUNNER_PROJECT_ROOT_UNAVAILABLE');
  });
});

describe('Task 3 / AC2 — 결정성 경계 전 행의 명시 replay 스위트', () => {
  it('a cold restart replays every external-state row from the checkpoint: zero re-resolution, re-fork, child re-run, engine sends, disk reads, clock/random asks', { timeout: LONG }, async () => {
    const projectRoot = join(home(), 'proj3');
    mkdirSync(projectRoot, { recursive: true });
    const notes = join(projectRoot, 'notes.md');
    writeFileSync(notes, 'row-content', 'utf8');

    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine();
    const ledger = new SessionOwnershipLedger();
    const scripts: Record<string, string> = {
      kid: `const s = await api.session(); return await s.prompt('kid:' + api.args.n);`,
    };
    const shared = {
      ownershipLedger: ledger,
      resolveScript: (name: string) => scripts[name],
      projectRoot,
    };

    // Pre-bind the name the script loads (row: session resolution by name)
    // and pre-create an unowned session for the id-load row.
    const namedStore = new NamedSessionStore(TEST_PROJECT);
    const namedSid = (await engine.createSession())!;
    namedStore.bind('known', namedSid);
    const idSid = (await engine.createSession())!;

    const src = `
      const created = await api.session();
      const c1 = await created.prompt('seed');
      const forked = await api.session({ fork: created });
      const f1 = await forked.prompt('branch');
      const named = await api.session({ name: 'known' });
      const n1 = await named.prompt('named');
      const byId = await api.session({ id: '${idSid}' });
      const i1 = await byId.prompt('byid');
      const kid = await api.run('kid', { n: 21 });
      const t = Date.now();
      const r = Math.random();
      const file = await api.readProjectFile('notes.md');
      const tail = await created.prompt('tail');
      return { c1, f1, n1, i1, kid, t, r, file, tail };
    `;
    const root = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine,
      runnerOptions: { ...shared, pauseAfterCompletedCalls: 5 },
    });
    const first = await root.runner.start(src);
    expect(first.status).toBe('paused'); // paused after 'tail' completed — everything recorded

    const rootId = root.descriptor.instanceId;
    const callsAfterFirst = engine.callCount; // seed, branch, named, byid, kid's prompt, tail
    expect(callsAfterFirst).toBe(6);
    expect(engine.forkCalls).toBe(1);
    const childrenAfterFirst = registry
      .list(TEST_PROJECT)
      .filter((d) => d.parentInstanceId === rootId).length;
    expect(childrenAfterFirst).toBe(1);

    // Disturb every external source: rebind the name, delete the file.
    namedStore.bind('known', (await engine.createSession())!);
    unlinkSync(notes);

    // COLD restart: a fresh registry restores the instance list from disk and
    // a fresh runner rebuilds its indexes from the checkpoint alone.
    const registry2 = new ScriptRunnerRegistry();
    registry2.restore(TEST_PROJECT);
    const runner2 = registry2.attachRunner(TEST_PROJECT, rootId, engine, {
      ...shared,
      ownershipLedger: new SessionOwnershipLedger(),
    })!;
    expect(runner2.state).toBe('paused');

    // Recorded time/random values, straight from the checkpoint on disk.
    const recorded = recordedValues(new CheckpointStore(TEST_PROJECT, rootId));

    const out = await runner2.resume();
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    expect(value?.c1).toBe('r(seed)#1');
    expect(value?.f1).toBe('r(branch)#2'); // fork inherited the origin's turn counter (mock)
    expect(value?.n1).toBe('r(named)#1');
    expect(value?.i1).toBe('r(byid)#1');
    expect(value?.kid).toBe('r(kid:21)#1');
    expect(value?.file).toBe('row-content');
    expect(value?.t).toBe(recorded.get('time:main:0'));
    expect(value?.r).toBe(recorded.get('random:main:0'));

    // The measurements: replay asked NOTHING again.
    expect(engine.callCount).toBe(callsAfterFirst); // zero engine sends (re-send 0, child re-run 0)
    expect(engine.forkCalls).toBe(1); // re-fork 0
    expect(
      registry2.list(TEST_PROJECT).filter((d) => d.parentInstanceId === rootId).length,
    ).toBe(1); // no new child instance
    // Session rows replayed from the ledgered records (re-resolution 0 — the
    // rebound name did not change the replay's session): created, forked,
    // name-loaded, id-loaded.
    expect(runner2.events.filter((e) => e.startsWith('session-replayed'))).toHaveLength(4);
    expect(runner2.events.some((e) => e.startsWith('child-result-replayed'))).toBe(true);
    expect(runner2.events.some((e) => e.startsWith('project-file-replayed'))).toBe(true);
  });
});
