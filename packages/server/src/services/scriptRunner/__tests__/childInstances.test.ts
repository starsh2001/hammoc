/**
 * Story 52.3 — sub-instance suite: saved-script calls as REAL registry
 * instances (spawn/result records, interface uniformity — AC7/Task 1), the
 * call-time serialization boundary (AC4/Task 2), independent recovery in both
 * directions (AC3/Task 3), contract ⑤ join/cascade/tree-lock (AC5/Task 4),
 * ⓐ-1 empty-session default + explicit fork (AC1/Task 5), ⓐ-2 wait-all
 * failure aggregation (AC2/Task 6), and the call-depth cap (AC6/Task 7).
 *
 * Mock engine throughout (52.2 SM Decision 5 precedent — sub-instance and
 * boundary logic is host/container logic, engine-independent). Every suite
 * runs on the per-test HAMMOC_HOME_OVERRIDE temp home.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunnerTraceStore } from '../../runnerTraceStore.js';
import { CheckpointStore } from '../checkpointStore.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { MAX_CHILD_INSTANCE_DEPTH } from '../policy.js';
import { ScriptRunnerRegistry, type InstanceDescriptor } from '../scriptRunnerRegistry.js';
import { judgeSessionInput, SessionOwnershipLedger } from '../sessionOwnership.js';
import type { ScriptRunner, ScriptRunnerOptions } from '../hostRunner.js';
import type { RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();

const LONG = 60_000;

/** One tree fixture: a registry, a shared engine/ledger, and a saved-script
 * resolver stand-in (SM Decision 2 — name→source injection; storage policy is
 * the hub epic's). Root-only options (pause hooks, …) apply to the ROOT
 * runner only — children spawn with the shared options. */
function makeTree(
  scripts: Record<string, string>,
  engineOpts?: MockEngineOptions,
  rootOnlyOpts?: Omit<ScriptRunnerOptions, 'store' | 'engine' | 'resolveScript' | 'ownershipLedger'>,
) {
  const registry = new ScriptRunnerRegistry();
  const engine = new MockScriptEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = {
    ownershipLedger: ledger,
    resolveScript: (name: string) => scripts[name],
  };
  const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  const createRoot = (source: string) =>
    registry.create({
      projectSlug: TEST_PROJECT,
      source,
      engine,
      runnerOptions: { ...shared, childSpawner: spawner, ...rootOnlyOpts },
    });
  return { registry, engine, ledger, shared, createRoot };
}

function childrenOf(registry: ScriptRunnerRegistry, parentId: string): InstanceDescriptor[] {
  return registry.list(TEST_PROJECT).filter((d) => d.parentInstanceId === parentId);
}

async function waitForChild(
  registry: ScriptRunnerRegistry,
  parentId: string,
): Promise<{ descriptor: InstanceDescriptor; runner: ScriptRunner }> {
  expect(await waitFor(() => childrenOf(registry, parentId).length > 0)).toBe(true);
  const descriptor = childrenOf(registry, parentId)[0];
  const runner = registry.get(TEST_PROJECT, descriptor.instanceId)!.runner!;
  return { descriptor, runner };
}

describe('Task 1 / AC7 — 실 인스턴스 스폰 · 스폰/결과 레코드 · 인터페이스 균일', () => {
  it('a saved-script call and an inline branch are the same kind of branch to the parent', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree({
      greet: `
        const s = await api.session();
        const r = await s.prompt('kid:' + api.args.tag);
        return { tag: api.args.tag, r };
      `,
    });
    const src = `
      const [a, b] = await api.parallel([
        () => api.run('greet', { tag: 'x' }),
        async () => { const s = await api.session(); const r = await s.prompt('kid:y'); return { tag: 'y', r }; },
      ]);
      const direct = await api.run('greet', { tag: 'z' });
      let ghost = '';
      try { await api.run('nowhere', null); } catch (e) { ghost = e.code; }
      return { a, b, direct, ghost };
    `;
    const root = createRoot(src);
    const out = await root.runner.start(src);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    // Interface uniformity (ISSUE-143): one branch, one final answer — the
    // saved-script call returns the same structured shape the inline lambda
    // does, and both sat side by side as parallel() branch arguments.
    expect(value?.a).toEqual({ tag: 'x', r: 'r(kid:x)#1' });
    expect(value?.b).toEqual({ tag: 'y', r: 'r(kid:y)#1' });
    expect(value?.direct).toEqual({ tag: 'z', r: 'r(kid:z)#1' });
    // Unregistered name = defined error from the resolver stand-in.
    expect(value?.ghost).toBe('SCRIPT_RUNNER_UNKNOWN_SCRIPT_NAME');

    // Children are REAL registry instances with tree linkage in meta and the
    // registry's normal display-name rule.
    const rootId = root.descriptor.instanceId;
    const kids = childrenOf(registry, rootId);
    expect(kids).toHaveLength(2);
    expect(kids.map((k) => k.displayName).sort()).toEqual(['greet #1', 'greet #2']);
    for (const kid of kids) {
      expect(kid.rootInstanceId).toBe(rootId);
      expect(kid.depth).toBe(1);
      expect(kid.state).toBe('completed');
    }

    // Parent checkpoint carries both record kinds: spawn (call content =
    // name+args) and the child-result determinism record (settlement point).
    const records = new CheckpointStore(TEST_PROJECT, rootId).load();
    const spawns = records.filter((r) => r.type === 'child-spawned');
    expect(spawns).toHaveLength(2);
    expect(spawns.every((r) => r.type === 'child-spawned' && r.scriptName === 'greet')).toBe(true);
    const results = records.filter((r) => r.type === 'determinism' && r.kind === 'child-result');
    expect(results).toHaveLength(2);
  });
});

describe('Task 2 / AC4 — 직렬화 경계: 호출 시점 시끄러운 실패', () => {
  it('an uncaught non-serializable argument error-pauses the instance and spawns NO child', { timeout: LONG }, async () => {
    const { registry, engine, createRoot } = makeTree({ greet: `return 1;` });
    const src = `
      await api.run('greet', { cb: () => 1 });
      return 'never';
    `;
    const root = createRoot(src);
    const out = await root.runner.start(src);
    expect(out.status).toBe('error-paused'); // ⓐ-2 default — noisy, not silent
    expect(out.status === 'error-paused' ? out.reason : '').toContain(
      'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT',
    );
    expect(registry.list(TEST_PROJECT)).toHaveLength(1); // no child was ever spawned
    expect(engine.callCount).toBe(0); // rejected in the container, before any IPC
  });

  it('functions, handles, symbols, bigints, cycles all fail; caught = continue; owned-id load in a child = SESSION_OWNED', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree({
      loader: `
        try { await api.session({ id: api.args.sid }); return 'no-error'; }
        catch (e) { return e.code; }
      `,
    });
    // The LEGITIMATE way to share a session with a saved script is release →
    // re-acquire by name/id (Story 52.2, ownership.test.ts AC5). The contrast
    // below: passing an OWNED session's id string WITHOUT release hits the
    // 52.2 SESSION_OWNED immediate failure — own tree included (contract ②).
    const src = `
      const s = await api.session({ id: 'ext-owned' });
      await s.prompt('own');
      const codes = [];
      try { await api.run('loader', { h: s }); } catch (e) { codes.push(e.code); }
      try { await api.run('loader', { sym: Symbol('x') }); } catch (e) { codes.push(e.code); }
      try { await api.run('loader', { big: 1n }); } catch (e) { codes.push(e.code); }
      const cyc = {}; cyc.self = cyc;
      try { await api.run('loader', cyc); } catch (e) { codes.push(e.code); }
      const fromChild = await api.run('loader', { sid: 'ext-owned' });
      return { codes, fromChild };
    `;
    const root = createRoot(src);
    const out = await root.runner.start(src);
    expect(out.status).toBe('completed'); // every boundary error was caught → continue
    const value = out.status === 'completed'
      ? (out.value as { codes: string[]; fromChild: string })
      : null;
    expect(value?.codes).toEqual([
      'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT', // session handle (method object → function check)
      'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT', // symbol
      'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT', // bigint
      'SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT', // circular reference
    ]);
    expect(value?.fromChild).toBe('SCRIPT_RUNNER_SESSION_OWNED');
    // Only the ONE valid call spawned a child — the four rejected calls spawned none.
    expect(childrenOf(registry, root.descriptor.instanceId)).toHaveLength(1);
  });
});

describe('Task 3 / AC3 — 독립 복구: 자식만 · 부모만 · 물리 분리', () => {
  it('child error-pause keeps the parent waiting; a STANDALONE child resume completes the tree', { timeout: LONG }, async () => {
    const { registry, engine, createRoot } = makeTree(
      {
        'flaky-kid': `
          const s = await api.session();
          return await s.prompt('kid-flaky');
        `,
      },
      // initial attempt + the one auto-resend both fail pre-accept → the
      // child stops in error-pause with its own checkpoint intact.
      { failFor: (p) => (p === 'kid-flaky' ? { phase: 'before-accept', times: 2 } : undefined) },
    );
    const src = `
      const r = await api.run('flaky-kid', null);
      const s = await api.session();
      const done = await s.prompt('parent-after');
      return { r, done };
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.state === 'error-paused')).toBe(true);

    // SM Decision 5: the child's error-pause did NOT reject the parent's call
    // — the parent is still running, waiting; noisiness is the child's
    // visible error-pause state+reason, not a thrown-away recovery unit.
    expect(root.runner.state).toBe('running');
    expect(child.runner.stateReason()).toContain('SCRIPT_RUNNER_ENGINE_ERROR');

    // Standalone child resume (parent untouched, no parent replay): the
    // unfinished call has an intent record → recovery ladder ① resends.
    const judgment: RecoveryJudgment = {
      verdict: 'not-delivered',
      evidence: { transcriptFound: true, userRecordCount: 0, assistantInTurn: 0 },
    };
    engine.judge = async () => judgment;
    const childOut = await child.runner.resume();
    expect(childOut.status).toBe('completed');

    const out = await running;
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as { r: string; done: string }) : null;
    expect(value?.r).toBe('r(kid-flaky)#1');
    // Parent untouched throughout: one container generation, no parent replay.
    expect(root.runner.events.filter((e) => e === 'container-spawned')).toHaveLength(1);
    // Measured order: spawn → child joins (result recorded) → parent finishes.
    const spawnIdx = root.runner.events.findIndex((e) => e.startsWith('child-spawned main:0'));
    const resultIdx = root.runner.events.findIndex((e) => e.startsWith('child-result-recorded main:0'));
    const doneIdx = root.runner.events.indexOf('script-done');
    expect(spawnIdx).toBeGreaterThanOrEqual(0);
    expect(resultIdx).toBeGreaterThan(spawnIdx);
    expect(doneIdx).toBeGreaterThan(resultIdx);
  });

  it('parent-only restart replays the recorded child result — zero child re-execution', { timeout: LONG }, async () => {
    const scripts = {
      helper: `
        const s = await api.session();
        return await s.prompt('kid:' + api.args.x);
      `,
    };
    const { registry, createRoot } = makeTree(scripts, undefined, {
      pauseAfterCompletedCalls: 1, // parks after p1 — child completed, p2 pending
    });
    const src = `
      const r = await api.run('helper', { x: 21 });
      const s = await api.session();
      const a = await s.prompt('p1');
      const b = await s.prompt('p2');
      return { r, a, b };
    `;
    const root = createRoot(src);
    const out1 = await root.runner.start(src);
    expect(out1.status).toBe('paused');
    const rootId = root.descriptor.instanceId;
    const childId = childrenOf(registry, rootId)[0].instanceId;

    // Physical separation (Task 3.3): the child checkpoint lives in its OWN
    // instance directory, a SIBLING of the parent's.
    const base = join(home(), '.hammoc', 'script-runner', TEST_PROJECT);
    expect(existsSync(join(base, rootId, 'checkpoint.jsonl'))).toBe(true);
    expect(existsSync(join(base, childId, 'checkpoint.jsonl'))).toBe(true);

    // "Restart": fresh registry + fresh engine over the same disk. The restore
    // scan returns parent and child as independent instances, tree-linked via meta.
    const registry2 = new ScriptRunnerRegistry();
    const engine2 = new MockScriptEngine();
    const restored = registry2.restore(TEST_PROJECT);
    expect(restored).toHaveLength(2);
    const restoredChild = restored.find((d) => d.instanceId === childId);
    expect(restoredChild?.parentInstanceId).toBe(rootId);
    expect(restoredChild?.rootInstanceId).toBe(rootId);
    expect(restoredChild?.state).toBe('completed');

    // Fresh-process shape: new ledger, same resolver; the registry auto-binds
    // a child spawner for the attach path.
    const attached = registry2.attachRunner(TEST_PROJECT, rootId, engine2, {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveScript: (name: string) => scripts[name as keyof typeof scripts],
    })!;
    const out2 = await attached.resume();
    expect(out2.status).toBe('completed');
    const value = out2.status === 'completed'
      ? (out2.value as { r: string; a: string; b: string })
      : null;
    expect(value?.r).toBe('r(kid:21)#1'); // the recorded child result, reused
    // Child NOT re-executed: only p2 touched the engine; no new instance.
    expect(engine2.callCount).toBe(1);
    expect(registry2.list(TEST_PROJECT)).toHaveLength(2);
    expect(attached.events.some((e) => e.startsWith('child-result-replayed main:0'))).toBe(true);
    expect(attached.events.some((e) => e.startsWith('child-spawned'))).toBe(false);
  });

  it('an UNFINISHED child is reattached by instance id after restart (no re-spawn); pause cascades at turn boundaries', { timeout: LONG }, async () => {
    const scripts = {
      'two-step': `
        const s = await api.session();
        const a = await s.prompt('kid-a');
        const b = await s.prompt('kid-b');
        return [a, b];
      `,
    };
    const { registry, createRoot } = makeTree(scripts, {
      delayFor: (p) => (p === 'kid-a' ? 200 : 0),
    });
    const src = `return await api.run('two-step', null);`;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.events.some((e) => e.startsWith('sent main:0')))).toBe(true);

    // Instance-wide parent pause cascades into the sub-tree (Task 4.2): the
    // child stops at ITS turn boundary — kid-a finishes, kid-b never starts.
    void root.runner.pause();
    const out1 = await running;
    expect(out1.status).toBe('paused');
    expect(await waitFor(() => child.runner.state === 'paused')).toBe(true);
    const childRecords = new CheckpointStore(TEST_PROJECT, child.descriptor.instanceId).load();
    expect(childRecords.filter((r) => r.type === 'completed')).toHaveLength(1); // kid-a only

    // Restart: both restore as paused, independent instances on disk.
    const registry2 = new ScriptRunnerRegistry();
    const engine2 = new MockScriptEngine();
    registry2.restore(TEST_PROJECT);
    const attached = registry2.attachRunner(TEST_PROJECT, root.descriptor.instanceId, engine2, {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveScript: (name: string) => scripts[name as keyof typeof scripts],
    })!;
    const out2 = await attached.resume();
    expect(out2.status).toBe('completed');
    // kid-a comes from the CHILD's own cache; kid-b runs fresh on the new
    // engine (fresh mock session state → turn #1).
    expect(out2.status === 'completed' ? out2.value : null).toEqual(['r(kid-a)#1', 'r(kid-b)#1']);
    // Reattach, not re-spawn: the spawn record's child instance id was reused
    // (52.1 registry-restore path), kid-a replayed from the CHILD's own cache.
    expect(attached.events.some((e) => e.startsWith(`child-reattached main:0 ${child.descriptor.instanceId}`))).toBe(true);
    expect(registry2.list(TEST_PROJECT)).toHaveLength(2); // no new instance
    expect(engine2.callCount).toBe(1); // only kid-b ran fresh
  });

  it('edited call content (name+args) diverges the path and spawns a NEW child (latest wins)', { timeout: LONG }, async () => {
    const scripts = {
      helper: `
        const s = await api.session();
        return await s.prompt('kid:' + api.args.x);
      `,
    };
    const { registry, createRoot } = makeTree(scripts, undefined, { pauseAfterCompletedCalls: 1 });
    const src = (x: number) => `
      const r = await api.run('helper', { x: ${x} });
      const s = await api.session();
      const a = await s.prompt('p1');
      const b = await s.prompt('p2');
      return { r, b };
    `;
    const root = createRoot(src(1));
    const out1 = await root.runner.start(src(1));
    expect(out1.status).toBe('paused');
    const rootId = root.descriptor.instanceId;
    expect(childrenOf(registry, rootId)).toHaveLength(1);

    const out2 = await root.runner.resume(src(2)); // edited args
    expect(out2.status).toBe('completed');
    expect(out2.status === 'completed' ? (out2.value as { r: string }).r : null).toBe('r(kid:2)#1');
    expect(childrenOf(registry, rootId)).toHaveLength(2); // fresh spawn, old child left alone
    expect(root.runner.events.some((e) => e.startsWith('child-diverged main:0'))).toBe(true);
    // Latest wins on disk: two spawn records for main:0; the LATER one is authoritative.
    const spawns = new CheckpointStore(TEST_PROJECT, rootId)
      .load()
      .filter((r) => r.type === 'child-spawned');
    expect(spawns).toHaveLength(2);
    expect(spawns[1].type === 'child-spawned' ? spawns[1].args : null).toEqual({ x: 2 });
  });
});

describe('Task 4 / AC5 — 계약 ⑤: 자식 대기 합류 · 연쇄 · 트리 잠금 · 유저 중단만 reject', () => {
  it('a finished script body with an unjoined child parks in awaiting-children and joins to completed', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree(
      { 'slow-kid': `const s = await api.session(); return await s.prompt('kid-slow');` },
      { delayFor: (p) => (p === 'kid-slow' ? 400 : 0) },
    );
    const src = `
      api.run('slow-kid', null); // spawned, never awaited
      return 'body-done';
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    expect(await waitFor(() => root.runner.state === 'awaiting-children')).toBe(true);
    expect(new CheckpointStore(TEST_PROJECT, root.descriptor.instanceId).readMeta()?.state).toBe(
      'awaiting-children',
    );
    const out = await running;
    expect(out.status).toBe('completed'); // joined — NO implicit cancel
    expect(out.status === 'completed' ? out.value : null).toBe('body-done');
    const child = childrenOf(registry, root.descriptor.instanceId)[0];
    expect(registry.get(TEST_PROJECT, child.instanceId)!.runner!.state).toBe('completed');
  });

  it('a child aborted DURING the join wait flips the parent to error-pause (no script left to catch)', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree(
      { 'slow-kid': `const s = await api.session(); return await s.prompt('kid-slow');` },
      { delayFor: (p) => (p === 'kid-slow' ? 5_000 : 0) },
    );
    const src = `
      api.run('slow-kid', null);
      return 'body-done';
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    expect(await waitFor(() => root.runner.state === 'awaiting-children')).toBe(true);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    child.runner.abort('user abort');
    const out = await running;
    expect(out.status).toBe('error-paused'); // awaiting-children → error-paused edge in live use
    expect(out.status === 'error-paused' ? out.reason : '').toContain('aborted by the user');
  });

  it('abort cascades down the tree and the ROOT batch releases every tree lock at once', { timeout: LONG }, async () => {
    const { registry, ledger, createRoot } = makeTree(
      { 'own-kid': `const s = await api.session(); await s.prompt('kid-hold'); return 'k';` },
      { delayFor: (p) => (p === 'kid-hold' ? 5_000 : 0) },
    );
    const src = `return await api.run('own-kid', null);`;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.ownedSessionIds().length === 1)).toBe(true);
    const kidSid = child.runner.ownedSessionIds()[0];
    // The child-acquired session registers under the ROOT's name (SM Decision 4).
    expect(ledger.ownerOf(kidSid)?.instanceId).toBe(root.descriptor.instanceId);

    root.runner.abort('user stop');
    expect(root.runner.state).toBe('aborted');
    expect(await waitFor(() => child.runner.state === 'aborted')).toBe(true);
    expect(ledger.isOwned(kidSid)).toBe(false); // tree-end one-batch release
    expect((await running).status).toBe('aborted');
  });

  it('aborting a RESTORED parent before any resume still cascades to its on-disk children (spawn-record walk)', { timeout: LONG }, async () => {
    const scripts = {
      'two-step': `
        const s = await api.session();
        const a = await s.prompt('kid-a');
        const b = await s.prompt('kid-b');
        return [a, b];
      `,
    };
    const { registry, createRoot } = makeTree(scripts, {
      delayFor: (p) => (p === 'kid-a' ? 200 : 0),
    });
    const src = `return await api.run('two-step', null);`;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.events.some((e) => e.startsWith('sent main:0')))).toBe(true);
    void root.runner.pause();
    expect((await running).status).toBe('paused');
    expect(await waitFor(() => child.runner.state === 'paused')).toBe(true);

    // Restart, attach the parent runner, and abort WITHOUT resuming — the
    // live child map is empty, so the cascade must reach the child through
    // the checkpoint's spawn records (whole-tree cascade across restarts).
    const registry2 = new ScriptRunnerRegistry();
    registry2.restore(TEST_PROJECT);
    const attached = registry2.attachRunner(TEST_PROJECT, root.descriptor.instanceId, new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveScript: (name: string) => scripts[name as keyof typeof scripts],
    })!;
    attached.abort('user stop after restart');
    expect(attached.state).toBe('aborted');
    const childMeta = new CheckpointStore(TEST_PROJECT, child.descriptor.instanceId).readMeta();
    expect(childMeta?.state).toBe('aborted'); // not stranded on disk
  });

  it('a child completing does NOT release its session — the lock holds until the ROOT ends', { timeout: LONG }, async () => {
    const { registry, ledger, createRoot } = makeTree(
      { 'own-kid': `const s = await api.session(); await s.prompt('kid-own'); return 'k';` },
      { delayFor: (p) => (p === 'root-slow' ? 500 : 0) },
    );
    const src = `
      const r = await api.run('own-kid', null);
      const s = await api.session();
      await s.prompt('root-slow');
      return r;
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.state === 'completed')).toBe(true);
    expect(root.runner.state).toBe('running'); // the window: child done, root not

    const created = new CheckpointStore(TEST_PROJECT, child.descriptor.instanceId)
      .load()
      .find((r) => r.type === 'session-created');
    const kidSid = created?.type === 'session-created' ? created.sessionId : '';
    // Child END released nothing: the session is still owned (root's name)
    // and user input on it is still the defined lock error.
    expect(ledger.isOwned(kidSid)).toBe(true);
    expect(judgeSessionInput({ sessionId: kidSid, kind: 'turn' }, ledger)).toMatchObject({
      allowed: false,
      code: 'SCRIPT_RUNNER_SESSION_LOCKED',
    });

    expect((await running).status).toBe('completed');
    expect(ledger.isOwned(kidSid)).toBe(false); // released with the root's one batch
  });

  it('ONLY a user abort rejects the awaited call — the same child first error-pauses (kept waiting), then its abort rejects', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree(
      { 'flaky-kid': `const s = await api.session(); return await s.prompt('kid-flaky');` },
      { failFor: (p) => (p === 'kid-flaky' ? { phase: 'before-accept', times: 2 } : undefined) },
    );
    const src = `
      const r = await api.run('flaky-kid', null);
      return r;
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.state === 'error-paused')).toBe(true);
    // Contrast (Task 3.1): error-pause did NOT reject — the parent still waits.
    expect(root.runner.state).toBe('running');

    // The user's explicit abort is what cuts the call — uncaught, the parent
    // error-pauses with the defined code.
    child.runner.abort('user abort');
    const out = await running;
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('SCRIPT_RUNNER_CHILD_ABORTED');
  });

  it('a CAUGHT child-abort error continues the parent script (ⓐ-2 on_fail: continue)', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree(
      { 'hang-kid': `const s = await api.session(); return await s.prompt('kid-hang');` },
      { delayFor: (p) => (p === 'kid-hang' ? 5_000 : 0) },
    );
    const src = `
      let code = '';
      try { await api.run('hang-kid', null); } catch (e) { code = e.code; }
      const s = await api.session();
      const after = await s.prompt('after');
      return { code, after };
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.state === 'running')).toBe(true);
    child.runner.abort('user abort');
    const out = await running;
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as { code: string; after: string }) : null;
    expect(value?.code).toBe('SCRIPT_RUNNER_CHILD_ABORTED');
    expect(value?.after).toContain('r(after)');
  });

  it('a caught child abort replays WITH its child node after a resume (the tree starts empty every generation)', { timeout: LONG }, async () => {
    const traceStore = new RunnerTraceStore();
    const { registry, createRoot } = makeTree(
      { 'hang-kid': `const s = await api.session(); return await s.prompt('kid-hang');` },
      { delayFor: (p) => (p === 'kid-hang' ? 5_000 : p === 'slow' ? 400 : 0) },
      { traceSink: traceStore.sinkFor(TEST_PROJECT, 'root-trace') },
    );
    const src = `
      let code = '';
      try { await api.run('hang-kid', null); } catch (e) { code = e.code; }
      const s = await api.session();
      await s.prompt('slow');
      return code;
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.state === 'running')).toBe(true);
    child.runner.abort('user abort');
    expect(await waitFor(() => root.runner.events.some((e) => e.startsWith('sent main:')))).toBe(true);
    await root.runner.pause();
    expect((await running).status).toBe('paused');
    const childNodes = () => traceStore.nodes(TEST_PROJECT, 'root-trace').filter((n) => n.kind === 'child');
    expect(childNodes()).toHaveLength(1);

    const out = await root.runner.resume();
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_CHILD_ABORTED');
    expect(childNodes()).toHaveLength(1); // replayed failure re-emitted the spawn node
  });

  it('pause cascade PENETRATES a non-running intermediate: skip it, keep descending, reach the running grandchild (Story 52.6, Task 4.1)', { timeout: LONG }, async () => {
    // 3-tier tree: root RUNNING (awaiting its runScript call) · middle
    // AWAITING-CHILDREN (body done, grandchild unjoined) · grandchild RUNNING.
    const { registry, createRoot } = makeTree(
      {
        mid: `
          api.run('leaf', null); // spawned, never awaited — parks mid in awaiting-children
          return 'mid-done';
        `,
        leaf: `const s = await api.session(); return await s.prompt('leaf-turn');`,
      },
      { delayFor: (p) => (p === 'leaf-turn' ? 5_000 : 0) },
    );
    const src = `return await api.run('mid', null);`;
    const root = createRoot(src);
    const running = root.runner.start(src);

    const mid = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => mid.runner.state === 'awaiting-children')).toBe(true);
    const leaf = await waitForChild(registry, mid.descriptor.instanceId);
    expect(await waitFor(() => leaf.runner.events.some((e) => e.startsWith('sent main:0')))).toBe(
      true,
    );
    expect(leaf.runner.state).toBe('running');

    // Instance-wide pause on the ROOT: the walk must skip the non-running
    // middle node but still descend into its subtree — the running grandchild
    // stops at ITS turn boundary (contract ① is a whole-tree semantic).
    void root.runner.pause();
    expect((await running).status).toBe('paused');
    expect(await waitFor(() => leaf.runner.state === 'paused', 30_000)).toBe(true);
    // The skipped intermediate keeps its own state — pause() never fires on it.
    expect(mid.runner.state).toBe('awaiting-children');

    // Abort-cascade contrast: the same tree shape aborts through every level
    // (the traversal form the pause walk was aligned to).
    root.runner.abort('user stop');
    expect(root.runner.state).toBe('aborted');
    expect(await waitFor(() => mid.runner.state === 'aborted')).toBe(true);
    expect(await waitFor(() => leaf.runner.state === 'aborted')).toBe(true);
  });
});

describe('Task 5 / AC1 — ⓐ-1: 브랜치 기본 = 빈 세션, fork 는 명시 옵션', () => {
  it('session() inside branches (inline AND saved script) creates an EMPTY session — the fork path is never touched', { timeout: LONG }, async () => {
    const { engine, createRoot } = makeTree({
      'kid-default': `const s = await api.session(); return await s.prompt('kid');`,
    });
    const src = `
      const outer = await api.session();
      await outer.prompt('warm');
      const [x] = await api.parallel([
        async () => { const s = await api.session(); return await s.prompt('inner'); },
      ]);
      const y = await api.run('kid-default', null);
      return { x, y };
    `;
    const root = createRoot(src);
    const out = await root.runner.start(src);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as { x: string; y: string }) : null;
    // #1 = first turn of a FRESH session: no parent context leaked into either
    // branch kind. Needed context travels as prompt-string interpolation (the
    // intended message-passing form).
    expect(value?.x).toBe('r(inner)#1');
    expect(value?.y).toBe('r(kid)#1');
    expect(engine.forkCalls).toBe(0); // measured: the default never forks
  });

  it('session({ fork }) forks explicitly, records the issued id as session-created, and replays without re-forking', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const trace = new RunnerTraceStore();
    const { store, runner } = makeRunner('fork-explicit', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 3,
      traceSink: trace.sinkFor(TEST_PROJECT, 'fork-explicit'),
    });
    const src = `
      const s = await api.session();
      await s.prompt('ctx1');
      await s.prompt('ctx2');
      const f = await api.session({ fork: s });
      const fr = await f.prompt('forked');
      const fresh = await api.session();
      const nr = await fresh.prompt('fresh');
      return { fr, nr };
    `;
    const out1 = await runner.start(src);
    expect(out1.status).toBe('paused'); // ctx1/ctx2/forked done, 'fresh' pending
    expect(engine.forkCalls).toBe(1);
    // The fork result is external state, fixed by the EXISTING record kind at
    // its settlement point (결정성 경계 "신규 생성·fork 의 결과").
    const forkRecord = store
      .load()
      .find((r) => r.type === 'session-created' && r.sessionId.startsWith('fork-'));
    expect(forkRecord).toMatchObject({ path: 'main', seq: 1 });
    const origin = store.load().find((r) => r.type === 'session-created' && r.seq === 0);
    if (origin?.type !== 'session-created') throw new Error('missing origin');
    expect(forkRecord).toMatchObject({ parentSessionId: origin.sessionId });

    const out2 = await runner.resume();
    expect(out2.status).toBe('completed');
    const value = out2.status === 'completed' ? (out2.value as { fr: string; nr: string }) : null;
    expect(value?.fr).toBe('r(forked)#3'); // inherited context: origin had 2 turns
    expect(value?.nr).toBe('r(fresh)#1'); // the no-option default stays empty
    expect(engine.forkCalls).toBe(1); // replay reused the record — no re-fork
    expect(runner.events.some((e) => e.startsWith('session-replayed main#1 fork-'))).toBe(true);
    expect(trace.nodes(TEST_PROJECT, 'fork-explicit').find((node) => node.kind === 'session' && node.seq === 1))
      .toMatchObject({ action: 'replayed', parentSessionId: origin.sessionId });
  });

  it('an engine without forkSession fails the fork with the defined error (explicit non-support)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    (engine as { forkSession?: unknown }).forkSession = undefined; // product-adapter shape
    const { runner } = makeRunner('fork-unsupported', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('one');
      try { await api.session({ fork: s }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_FORK_UNSUPPORTED');
  });
});

describe('Task 6 / AC2 — ⓐ-2: wait-all 실패 집계 (형제 종결 후 · 구조화 목록 · 혼합 병렬)', () => {
  it('an early failure waits for the slow sibling; the aggregate carries a structured failure list, child failures included', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree(
      { 'hang-kid': `const s = await api.session(); return await s.prompt('kid-hang');` },
      {
        failFor: (p) => (p === 'fail-fast' ? { phase: 'after-accept', times: Infinity } : undefined),
        delayFor: (p) => (p === 'slow-ok' ? 300 : p === 'kid-hang' ? 5_000 : 0),
      },
    );
    const src = `
      const s0 = await api.session();
      let agg = null;
      try {
        await api.parallel([
          async () => { const s = await api.session(); return await s.prompt('fail-fast'); },
          async () => { const s = await api.session(); return await s.prompt('slow-ok'); },
          () => api.run('hang-kid', null),
        ]);
      } catch (e) {
        agg = { code: e.code, failures: e.failures };
      }
      const after = await s0.prompt('after-agg');
      return { agg, after };
    `;
    const root = createRoot(src);
    const running = root.runner.start(src);
    const child = await waitForChild(registry, root.descriptor.instanceId);
    expect(await waitFor(() => child.runner.state === 'running')).toBe(true);
    child.runner.abort('user abort'); // the run() branch's failure mode that rejects
    const out = await running;
    expect(out.status).toBe('completed');
    const value = out.status === 'completed'
      ? (out.value as {
          agg: { code: string; failures: Array<{ index: number; code?: string; message: string }> };
          after: string;
        })
      : null;
    // ONE defined aggregate error with the structured list — inline and
    // saved-script branch failures in the SAME shape (uniformity's failure side).
    expect(value?.agg.code).toBe('SCRIPT_RUNNER_PARALLEL_BRANCH_FAILURE');
    expect(value?.agg.failures.map((f) => [f.index, f.code])).toEqual([
      [0, 'SCRIPT_RUNNER_ENGINE_ERROR'],
      [2, 'SCRIPT_RUNNER_CHILD_ABORTED'],
    ]);

    // NOT an immediate reject: the slow sibling SETTLED before the aggregate
    // surfaced — its completion precedes the post-catch call's intent.
    const siblingDone = root.runner.events.findIndex((e) => e.startsWith('completed main.p0b1:0'));
    const afterIntent = root.runner.events.findIndex((e) => e.startsWith('intent main:0'));
    expect(siblingDone).toBeGreaterThanOrEqual(0);
    expect(afterIntent).toBeGreaterThan(siblingDone);
  });
});

describe('Task 7 / AC6 — 호출 깊이 상한 (재귀 폭주 방지)', () => {
  it('recursion inside the cap runs; crossing the cap is the defined error at spawn time', { timeout: 120_000 }, async () => {
    const scripts = {
      recurse: `
        if (api.args.n <= 0) return 'bottom';
        try { return await api.run('recurse', { n: api.args.n - 1 }); }
        catch (e) { return e.code; }
      `,
    };

    // Within the cap: plain nested composition completes.
    const okTree = makeTree(scripts);
    const okSrc = `return await api.run('recurse', { n: 2 });`;
    const okRoot = okTree.createRoot(okSrc);
    const okOut = await okRoot.runner.start(okSrc);
    expect(okOut.status).toBe('completed');
    expect(okOut.status === 'completed' ? okOut.value : null).toBe('bottom');

    // Runaway recursion: the host cuts the spawn at depth MAX+1 with the
    // defined error; the catching script continues (ⓐ-2), so the code
    // surfaces as the tree's value instead of an infinite spawn chain.
    const runawayTree = makeTree(scripts);
    const runawaySrc = `return await api.run('recurse', { n: 9999 });`;
    const runawayRoot = runawayTree.createRoot(runawaySrc);
    const runawayOut = await runawayRoot.runner.start(runawaySrc);
    expect(runawayOut.status).toBe('completed');
    expect(runawayOut.status === 'completed' ? runawayOut.value : null).toBe(
      'SCRIPT_RUNNER_CHILD_DEPTH_EXCEEDED',
    );
    // Exactly MAX children were spawned — the depth-(MAX+1) spawn never happened.
    expect(runawayTree.registry.list(TEST_PROJECT)).toHaveLength(1 + MAX_CHILD_INSTANCE_DEPTH);
    const depths = runawayTree.registry
      .list(TEST_PROJECT)
      .map((d) => d.depth ?? 0)
      .sort((a, b) => a - b);
    expect(depths[depths.length - 1]).toBe(MAX_CHILD_INSTANCE_DEPTH);
  });
});
