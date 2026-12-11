/**
 * Runs born in held conversations (2026-10-09 owner decision — RU-05 #8's
 * child-routing alternative): an MCP spawn from a conversation a run holds
 * joins that run's tree through ScriptRunner.adoptChild instead of starting a
 * lineage-free root. The suite pins the membership the tree's discipline
 * reads — linkage, the child-adopted record, the end-of-tree join (late joins
 * included), the stop / pause cascades and the resume mirror, the restart
 * walk, the limits (depth, budget, ceiling) — and that the script's own
 * replay never sees it (its abort is only its end).
 *
 * Mock engine and real containers, like the 52.3 sub-instance suite.
 */
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import type { ScriptRunnerOptions } from '../hostRunner.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { MAX_CHILD_INSTANCE_DEPTH } from '../policy.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

function makeTree(
  engineOpts?: MockEngineOptions,
  rootOnlyOpts?: Omit<ScriptRunnerOptions, 'store' | 'engine' | 'ownershipLedger'>,
  createOpts: { permissionModeCeiling?: string } = {},
) {
  const registry = new ScriptRunnerRegistry();
  const engine = new MockScriptEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = { ownershipLedger: ledger };
  const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  const createRoot = (source: string) =>
    registry.create({
      projectSlug: TEST_PROJECT,
      source,
      engine,
      ...createOpts,
      runnerOptions: { ...shared, childSpawner: spawner, ...rootOnlyOpts },
    });
  return { registry, engine, ledger, createRoot };
}

const HOLDING_ROOT = `const s = await api.session(); await s.prompt('root-hold'); return 'root-done';`;
const KID = `const s = await api.session(); return await s.prompt('kid-hold');`;

describe('adoption — membership, record, join', () => {
  it('joins the tree with linkage and a child-adopted record; the run waits for it before it ends', { timeout: LONG }, async () => {
    const { registry, ledger, createRoot } = makeTree({
      delayFor: (p) => (p === 'root-hold' ? 600 : p === 'kid-hold' ? 2_500 : 0),
    });
    const root = createRoot(HOLDING_ROOT);
    const rootId = root.descriptor.instanceId;
    const running = root.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const held = root.runner.ownedSessionIds()[0];

    const { instanceId, runner: kid } = root.runner.adoptChild({
      source: KID,
      label: 'cards',
      originSessionId: held,
      originDepth: 0,
    });
    expect(registry.describe(TEST_PROJECT, instanceId)).toMatchObject({
      parentInstanceId: rootId,
      rootInstanceId: rootId,
      depth: 1,
      originSessionId: held,
      displayName: 'cards #1',
      scriptName: null,
    });
    const record = new CheckpointStore(TEST_PROJECT, rootId).load().find((r) => r.type === 'child-adopted');
    expect(record).toMatchObject({ type: 'child-adopted', childInstanceId: instanceId, originSessionId: held });

    // Its own conversation registers under the ROOT — one tree, one lock owner.
    expect(await waitFor(() => kid.ownedSessionIds().length === 2)).toBe(true);
    for (const sid of root.runner.ownedSessionIds()) expect(ledger.ownerOf(sid)?.instanceId).toBe(rootId);

    // The root's body ends first, then it waits for the adopted run.
    expect(await waitFor(() => root.runner.state === 'awaiting-children')).toBe(true);
    expect(kid.state).toBe('running');
    expect(await running).toEqual({ status: 'completed', value: 'root-done' });
    expect(kid.state).toBe('completed');
    // Locks go back in the root's one batch at the tree's end — not before.
    expect(ledger.isOwned(held)).toBe(false);
  });

  it('a run adopted DURING the end-of-body join joins it late — the run waits for both', { timeout: LONG }, async () => {
    const { createRoot } = makeTree({
      delayFor: (p) => (p === 'root-hold' ? 300 : p === 'kid-hold' ? 1_500 : p === 'late-hold' ? 3_000 : 0),
    });
    const root = createRoot(HOLDING_ROOT);
    const running = root.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const held = root.runner.ownedSessionIds()[0];
    const first = root.runner.adoptChild({ source: KID, originSessionId: held, originDepth: 0 });
    expect(await waitFor(() => root.runner.state === 'awaiting-children')).toBe(true);

    const late = root.runner.adoptChild({
      source: `const s = await api.session(); return await s.prompt('late-hold');`,
      originSessionId: held,
      originDepth: 0,
    });
    expect(await waitFor(() => first.runner.state === 'completed', 10_000)).toBe(true);
    expect(root.runner.state).toBe('awaiting-children'); // the late member still runs
    expect(await running).toEqual({ status: 'completed', value: 'root-done' });
    expect(late.runner.state).toBe('completed');
  });
});

describe('adoption — the tree discipline reaches it', () => {
  it('stopping the run stops the adopted run', { timeout: LONG }, async () => {
    const { ledger, createRoot } = makeTree({ delayFor: (p) => (p.endsWith('-hold') ? 5_000 : 0) });
    const root = createRoot(HOLDING_ROOT);
    const running = root.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const held = root.runner.ownedSessionIds()[0];
    const kid = root.runner.adoptChild({ source: KID, originSessionId: held, originDepth: 0 });
    expect(await waitFor(() => kid.runner.ownedSessionIds().length === 2)).toBe(true);

    root.runner.abort('user stop');
    expect(await waitFor(() => kid.runner.state === 'aborted')).toBe(true);
    expect(ledger.sessionsOwnedBy(root.descriptor.instanceId)).toEqual([]);
    expect((await running).status).toBe('aborted');
  });

  it("the adopted run's own abort only ends it — the waiting run completes, it does not error-pause", { timeout: LONG }, async () => {
    const { createRoot } = makeTree({
      delayFor: (p) => (p === 'root-hold' ? 200 : p === 'kid-hold' ? 10_000 : 0),
    });
    const root = createRoot(HOLDING_ROOT);
    const running = root.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const kid = root.runner.adoptChild({ source: KID, originSessionId: root.runner.ownedSessionIds()[0], originDepth: 0 });
    expect(await waitFor(() => root.runner.state === 'awaiting-children')).toBe(true);

    kid.runner.abort('the person stopped the side job');
    expect(await running).toEqual({ status: 'completed', value: 'root-done' });
  });

  /** Start a holding root, adopt a two-turn kid, wait until the kid's first
   * turn is out, then pause the root. Under load the root's body can end
   * before the pause (it then waits for the kid in awaiting-children, where
   * a pause reaches only the subtree) — both orders are the same stop of the
   * tree, so the helper waits for either. */
  async function pausedTreeWithAdoptedKid() {
    const { createRoot } = makeTree({ delayFor: (p) => (p === 'r1' || p === 'k1' ? 1_500 : 0) });
    const src = `const s = await api.session(); await s.prompt('r1'); await s.prompt('r2'); return 'ok';`;
    const root = createRoot(src);
    void root.runner.start(src);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const kid = root.runner.adoptChild({
      source: `const s = await api.session(); await s.prompt('k1'); return await s.prompt('k2');`,
      originSessionId: root.runner.ownedSessionIds()[0],
      originDepth: 0,
    });
    expect(await waitFor(() => kid.runner.events.some((e) => e.startsWith('sent main:0')), 15_000)).toBe(true);
    void root.runner.pause();
    expect(await waitFor(() => kid.runner.state === 'paused', 15_000)).toBe(true);
    expect(
      await waitFor(() => root.runner.state === 'paused' || root.runner.state === 'awaiting-children', 15_000),
    ).toBe(true);
    return { root, kid };
  }

  it('a pause of the run reaches the adopted run, and the resume brings it back (no replay reattaches it)', { timeout: LONG }, async () => {
    const { root, kid } = await pausedTreeWithAdoptedKid();
    const resumed = root.runner.resume();
    expect(await waitFor(() => kid.runner.state !== 'paused', 15_000)).toBe(true);
    expect(await resumed).toEqual({ status: 'completed', value: 'ok' });
    expect(kid.runner.state).toBe('completed');
  });

  it('after a restart, stopping the restored run still reaches the adopted run (the record walk)', { timeout: LONG }, async () => {
    const { root, kid } = await pausedTreeWithAdoptedKid();

    // Restart: no live object knows the adopted run — only the root's record.
    const registry2 = new ScriptRunnerRegistry();
    registry2.restore(TEST_PROJECT);
    const attached = registry2.attachRunner(TEST_PROJECT, root.descriptor.instanceId, new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    })!;
    attached.abort('user stop after restart');
    expect(new CheckpointStore(TEST_PROJECT, kid.instanceId).readMeta()?.state).toBe('aborted');
  });
});

describe('adoption — limits and refusals (nothing is created on a refusal)', () => {
  it('the depth cap counts from the member holding the conversation', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree({ delayFor: (p) => (p === 'root-hold' ? 5_000 : 0) });
    const root = createRoot(HOLDING_ROOT);
    void root.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    expect(() =>
      root.runner.adoptChild({
        source: 'return 1;',
        originSessionId: root.runner.ownedSessionIds()[0],
        originDepth: MAX_CHILD_INSTANCE_DEPTH,
      }),
    ).toThrow(expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.CHILD_DEPTH_EXCEEDED }));
    expect(registry.list(TEST_PROJECT)).toHaveLength(1);
    root.runner.abort('cleanup');
  });

  it('an adoption is charged to the tree budget; a spent budget refuses the next one', { timeout: LONG }, async () => {
    const { registry, engine, createRoot } = makeTree({ delayFor: (p) => (p === 'root-hold' ? 5_000 : 0) }, { totalCallBudget: 2 });
    const root = createRoot(HOLDING_ROOT);
    void root.runner.start(HOLDING_ROOT);
    // Wait for the send itself, not the held conversation: the session opens
    // before its first prompt is charged, and an adoption in that gap is
    // rightly allowed (RU-14.1 v2 verify4 new-1 — the order case below).
    expect(await waitFor(() => engine.callCount === 1)).toBe(true);
    const held = root.runner.ownedSessionIds()[0];
    root.runner.adoptChild({ source: 'return 1;', originSessionId: held, originDepth: 0 }); // 1 send + 1 adoption = 2
    expect(() => root.runner.adoptChild({ source: 'return 2;', originSessionId: held, originDepth: 0 })).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.TOTAL_CALL_BUDGET_EXCEEDED }),
    );
    expect(registry.list(TEST_PROJECT)).toHaveLength(2);
    root.runner.abort('cleanup');
  });

  it('adoptions that spend the budget first refuse the run’s next send — the tree never exceeds its cap', { timeout: LONG }, async () => {
    const { engine, createRoot } = makeTree({ delayFor: (p) => (p === 'r1' ? 1_500 : 0) }, { totalCallBudget: 3 });
    const src = `const s = await api.session(); await s.prompt('r1'); await s.prompt('r2'); return 'unreachable';`;
    const root = createRoot(src);
    const running = root.runner.start(src);
    expect(await waitFor(() => engine.callCount === 1)).toBe(true); // r1 out: 1 of 3
    const held = root.runner.ownedSessionIds()[0];
    root.runner.adoptChild({ source: 'return 1;', originSessionId: held, originDepth: 0 }); // 2 of 3
    root.runner.adoptChild({ source: 'return 2;', originSessionId: held, originDepth: 0 }); // 3 of 3
    expect(() => root.runner.adoptChild({ source: 'return 3;', originSessionId: held, originDepth: 0 })).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.TOTAL_CALL_BUDGET_EXCEEDED }),
    );
    // r2 comes after the adoptions spent the rest: refused, never sent.
    expect((await running).status).toBe('error-paused');
    expect(root.runner.stateReason()).toContain('SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED');
    expect(engine.callCount).toBe(1);
  });

  it('the ceiling is the narrower of the tree valve and the launching conversation', { timeout: LONG }, async () => {
    const valved = makeTree({ delayFor: (p) => (p === 'root-hold' ? 5_000 : 0) }, undefined, { permissionModeCeiling: 'default' });
    const root = valved.createRoot(HOLDING_ROOT);
    void root.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root.runner.ownedSessionIds().length === 1)).toBe(true);
    const narrowed = root.runner.adoptChild({
      source: 'return 1;',
      originSessionId: root.runner.ownedSessionIds()[0],
      originDepth: 0,
      permissionModeCeiling: 'bypassPermissions',
    });
    expect(new CheckpointStore(TEST_PROJECT, narrowed.instanceId).readMeta()?.permissionModeCeiling).toBe('default');
    root.runner.abort('cleanup');

    const open = makeTree({ delayFor: (p) => (p === 'root-hold' ? 5_000 : 0) });
    const root2 = open.createRoot(HOLDING_ROOT);
    void root2.runner.start(HOLDING_ROOT);
    expect(await waitFor(() => root2.runner.ownedSessionIds().length === 1)).toBe(true);
    const kept = root2.runner.adoptChild({
      source: 'return 1;',
      originSessionId: root2.runner.ownedSessionIds()[0],
      originDepth: 0,
      permissionModeCeiling: 'acceptEdits',
    });
    expect(new CheckpointStore(TEST_PROJECT, kept.instanceId).readMeta()?.permissionModeCeiling).toBe('acceptEdits');
    root2.runner.abort('cleanup');
  });

  it('an ended run takes no member', { timeout: LONG }, async () => {
    const { registry, createRoot } = makeTree();
    const root = createRoot(HOLDING_ROOT);
    expect((await root.runner.start(HOLDING_ROOT)).status).toBe('completed');
    expect(() => root.runner.adoptChild({ source: 'return 1;', originSessionId: 'gone', originDepth: 0 })).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE }),
    );
    expect(registry.list(TEST_PROJECT)).toHaveLength(1);
  });
});
