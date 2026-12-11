/**
 * SR-B v2 verdict fixes at the runner (docs/code-review/SR-B.verdict.v2.md):
 *   #7 — a run adopted under a member whose stop is pending gets that stop
 *        (the pause cascade it missed); an already-stopped tree still runs
 *        an adoption (the person's act — the verdict's partial rejection).
 *   #9 — a pending pause that was called off lands and resumes itself
 *        without publishing a settled 'paused' state on the way.
 * Mock engine and real containers, like the adoption and interjection suites.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCheckpointStateNotifier } from '../checkpointStore.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { isRunnerInstanceSettled } from '../../runnerWatchService.js';
import { makeRunner, TEST_PROJECT, sleep, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

afterEach(() => {
  setCheckpointStateNotifier(undefined);
});

function makeTree(engineOpts?: MockEngineOptions) {
  const registry = new ScriptRunnerRegistry();
  const engine = new MockScriptEngine(engineOpts);
  const shared = { ownershipLedger: new SessionOwnershipLedger() };
  const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  const createRoot = (source: string) =>
    registry.create({ projectSlug: TEST_PROJECT, source, engine, runnerOptions: { ...shared, childSpawner: spawner } });
  return { registry, engine, createRoot };
}

describe('SR-B v2 #7 — adoption under a pending pause', () => {
  it('a run adopted while the holder’s pause is pending stops with the tree and resumes with it', { timeout: LONG }, async () => {
    const sent: string[] = [];
    const { engine, createRoot } = makeTree({
      delayFor: (p) => {
        sent.push(p);
        return p === 'r1' ? 1_500 : 0;
      },
    });
    const src = `const s = await api.session(); await s.prompt('r1'); return 'ok';`;
    const root = createRoot(src);
    void root.runner.start(src);
    expect(await waitFor(() => engine.callCount === 1)).toBe(true);
    const held = root.runner.ownedSessionIds()[0];

    // The person pauses the run while its own turn is out — the pause is pending.
    const landed = root.runner.pause();
    expect(root.runner.pausePending).toBe(true);
    // That turn's AI starts a run from the held conversation.
    const kid = root.runner.adoptChild({
      source: `const s = await api.session(); return await s.prompt('kid-work');`,
      originSessionId: held,
      originDepth: 0,
    });
    expect(await waitFor(() => kid.runner.state === 'paused')).toBe(true);
    await landed;
    expect(root.runner.state).toBe('paused');
    await sleep(300);
    expect(kid.runner.state).toBe('paused');
    expect(sent).not.toContain('kid-work');

    // The tree's resume brings the adopted run back with it.
    const resumed = root.runner.resume();
    expect(await resumed).toEqual({ status: 'completed', value: 'ok' });
    expect(kid.runner.state).toBe('completed');
    expect(sent).toContain('kid-work');
  });

  it('control (partial rejection): adopting into an already paused tree runs at once', { timeout: LONG }, async () => {
    const { engine, createRoot } = makeTree({ delayFor: (p) => (p === 'r1' ? 800 : 0) });
    const src = `const s = await api.session(); await s.prompt('r1'); await s.prompt('r2'); return 'ok';`;
    const root = createRoot(src);
    void root.runner.start(src);
    expect(await waitFor(() => engine.callCount === 1)).toBe(true);
    const held = root.runner.ownedSessionIds()[0];
    await root.runner.pause();
    expect(root.runner.state).toBe('paused');

    const kid = root.runner.adoptChild({
      source: `const s = await api.session(); return await s.prompt('kid-work');`,
      originSessionId: held,
      originDepth: 0,
    });
    expect(await waitFor(() => kid.runner.state === 'completed', 10_000)).toBe(true);
    root.runner.abort('cleanup');
  });
});

describe('SR-B v2 #9 — a called-off pause lands without publishing a stop', () => {
  const SRC = `const s = await api.session(); await s.prompt('work'); return 'done';`;

  it('no state notification reads a settled paused between the landing and the self-resume', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'work' ? 600 : 0) });
    const { runner, store } = makeRunner('srbv2-9', engine, { ownershipLedger: new SessionOwnershipLedger() });
    // What runner_wait's evaluation reads at the notification: the live state.
    const seen: string[] = [];
    setCheckpointStateNotifier(() => seen.push(runner.state));
    void runner.start(SRC);
    expect(await waitFor(() => engine.callCount === 1)).toBe(true);
    void runner.pause();
    runner.resumeAfterPendingPause();
    expect(await runner.waitForEnd()).toEqual({ status: 'completed', value: 'done' });
    // It did land, then resumed itself.
    expect(runner.events.indexOf('paused')).toBeGreaterThan(-1);
    expect(runner.events.indexOf('paused')).toBeLessThan(runner.events.indexOf('resume-after-pending-pause'));
    // Nothing settled was ever published before the real end.
    const beforeEnd = seen.slice(0, -1);
    expect(beforeEnd.filter((s) => isRunnerInstanceSettled(s as never))).toEqual([]);
    expect(seen.at(-1)).toBe('completed');
    expect(store.readMeta()?.state).toBe('completed');
  });

  it('a refused self-resume publishes the stop it leaves behind', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'work' ? 600 : 0) });
    const { runner, store } = makeRunner('srbv2-9-refused', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const seen: string[] = [];
    setCheckpointStateNotifier(() => seen.push(runner.state));
    void runner.start(SRC);
    expect(await waitFor(() => engine.callCount === 1)).toBe(true);
    const refusal = vi.spyOn(runner, 'resume').mockRejectedValueOnce(new Error('refused for the test'));
    void runner.pause();
    runner.resumeAfterPendingPause();
    expect(await waitFor(() => seen.includes('paused'))).toBe(true);
    expect(runner.state).toBe('paused');
    expect(store.readMeta()?.state).toBe('paused');
    expect(runner.events.some((e) => e.startsWith('resume-after-pending-pause failed: refused for the test'))).toBe(true);
    refusal.mockRestore();
    runner.abort('cleanup');
  });
});
