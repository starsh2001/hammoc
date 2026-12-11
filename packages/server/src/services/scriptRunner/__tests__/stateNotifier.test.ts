/**
 * Story 53.2, Task 3.3 — the checkpoint state-change notifier at the
 * persistence chokepoint (real fs, temp Hammoc home).
 *
 * updateState is the single point every lifecycle transition passes through;
 * the module-level notifier is optional (default unregistered = today's
 * behavior), fires AFTER the atomic write, and is isolated so an observer
 * fault can never break write semantics (hard constraint 1).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointStore, setCheckpointStateNotifier } from '../checkpointStore.js';
import { useTempHammocHome } from './testUtils.js';

useTempHammocHome();

afterEach(() => {
  // Module-level notifier hygiene — never leak across tests/suites.
  setCheckpointStateNotifier(undefined);
});

function initStore(instanceId: string): CheckpointStore {
  const store = new CheckpointStore('proj-notify', instanceId);
  store.init({
    scriptName: null,
    displayName: 'ad-hoc #1',
    createdAt: new Date().toISOString(),
    state: 'created',
    initialSource: 'return 1;',
  });
  return store;
}

describe('Story 53.2 — checkpoint state-change notifier', () => {
  it('fires the registered notifier with the projectSlug AFTER the state is persisted', () => {
    const store = initStore('inst-1');
    const calls: Array<{ slug: string; persistedState: string }> = [];
    setCheckpointStateNotifier((slug) => {
      // Read back from disk inside the notifier: the write completed first.
      calls.push({ slug, persistedState: store.readMeta()!.state });
    });

    store.updateState('running');
    store.updateState('paused', 'turn boundary');

    expect(calls).toEqual([
      { slug: 'proj-notify', persistedState: 'running' },
      { slug: 'proj-notify', persistedState: 'paused' },
    ]);
  });

  it('default (unregistered) stays silent, and a throwing notifier cannot break persistence', () => {
    const store = initStore('inst-2');
    store.updateState('running'); // no notifier registered — today's path
    expect(store.readMeta()!.state).toBe('running');

    setCheckpointStateNotifier(() => {
      throw new Error('observer fault');
    });
    expect(() => store.updateState('completed', undefined, { finalValue: 42 })).not.toThrow();
    const meta = store.readMeta()!;
    expect(meta.state).toBe('completed');
    expect(meta.finalValue).toBe(42); // single-write merge semantics untouched
  });

  it('does not fire for non-state meta patches (patchMeta) or uninitialized stores', () => {
    const calls: string[] = [];
    setCheckpointStateNotifier((slug) => calls.push(slug));

    const store = initStore('inst-3');
    calls.length = 0; // init() itself is not a state transition path
    store.patchMeta({ finalValue: 'x' });
    expect(calls).toEqual([]);

    const ghost = new CheckpointStore('proj-notify', 'never-initialized');
    ghost.updateState('running'); // nothing to persist → nothing to observe
    expect(calls).toEqual([]);
  });
});
