/**
 * Story 60.5, AC 3 — the instance end time (`endedAt`).
 *
 * updateState records `endedAt` in the SAME meta write that enters completed /
 * aborted, never on other transitions; an old meta without the field restores
 * as before; the restored descriptor and listAll() carry it, and listAll()
 * reads it from the store's memory instead of meta.json on every call.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckpointStore, setCheckpointStateNotifier } from '../checkpointStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { useTempHammocHome } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

afterEach(() => {
  setCheckpointStateNotifier(undefined);
  vi.restoreAllMocks();
});

function initStore(instanceId: string, projectSlug = 'proj-ended'): CheckpointStore {
  const store = new CheckpointStore(projectSlug, instanceId);
  store.init({
    scriptName: null,
    displayName: 'ad-hoc #1',
    createdAt: new Date().toISOString(),
    state: 'created',
    initialSource: 'return 1;',
  });
  return store;
}

describe('Story 60.5 — endedAt at the persistence chokepoint', () => {
  it('enters completed with endedAt in the same write as the state, and no other transition writes it', () => {
    const store = initStore('inst-c');
    const seen: Array<{ state: string; endedAt?: string }> = [];
    setCheckpointStateNotifier(() => {
      const meta = store.readMeta()!;
      seen.push({ state: meta.state, ...(meta.endedAt ? { endedAt: meta.endedAt } : {}) });
    });

    store.updateState('running');
    store.updateState('paused', 'turn boundary');
    store.updateState('running');
    expect(store.endedAt).toBeUndefined();

    store.updateState('completed', undefined, { finalValue: 7 });

    expect(seen.slice(0, 3).every((s) => s.endedAt === undefined)).toBe(true);
    const done = seen[3];
    expect(done.state).toBe('completed');
    expect(Number.isFinite(Date.parse(done.endedAt!))).toBe(true);
    const meta = store.readMeta()!;
    expect(meta.finalValue).toBe(7);
    expect(meta.endedAt).toBe(done.endedAt);
    expect(store.endedAt).toBe(done.endedAt);
  });

  it('records endedAt on aborted, and a later state write keeps the first end time', () => {
    const store = initStore('inst-a');
    store.updateState('aborted', 'user abort');
    const first = store.readMeta()!.endedAt!;
    expect(first).toBeDefined();
    store.updateState('aborted', 'again');
    expect(store.readMeta()!.endedAt).toBe(first);
  });

  it('an old meta without the field reads and restores as before', () => {
    const store = initStore('inst-old', 'proj-old');
    store.updateState('completed');
    const meta = JSON.parse(readFileSync(store.metaPath, 'utf8'));
    delete meta.endedAt;
    writeFileSync(store.metaPath, JSON.stringify(meta, null, 2), 'utf8');

    const registry = new ScriptRunnerRegistry();
    const [restored] = registry.restore('proj-old');
    expect(restored.state).toBe('completed');
    expect(restored.endedAt).toBeUndefined();
    expect(registry.listAll()[0].endedAt).toBeUndefined();
  });

  it('the restored descriptor and listAll() carry endedAt', () => {
    const store = initStore('inst-r', 'proj-r');
    store.updateState('completed');
    const endedAt = store.readMeta()!.endedAt;

    const registry = new ScriptRunnerRegistry();
    expect(registry.restore('proj-r')[0].endedAt).toBe(endedAt);
    expect(registry.listAll()[0].endedAt).toBe(endedAt);
  });

  it('a live runner ending shows its end time in listAll() without re-reading meta', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const done = registry.create({ projectSlug: 'proj-live', source: 'return 1;', engine: new MockScriptEngine() });
    const idle = registry.create({ projectSlug: 'proj-live', source: 'return 2;', engine: new MockScriptEngine() });
    await done.runner.start('return 1;');

    const readMeta = vi.spyOn(CheckpointStore.prototype, 'readMeta');
    const first = registry.listAll();
    const second = registry.listAll();
    expect(readMeta).not.toHaveBeenCalled();

    const row = first.find((d) => d.instanceId === done.descriptor.instanceId)!;
    expect(row.state).toBe('completed');
    expect(Number.isFinite(Date.parse(row.endedAt!))).toBe(true);
    expect(second.find((d) => d.instanceId === done.descriptor.instanceId)!.endedAt).toBe(row.endedAt);
    expect(first.find((d) => d.instanceId === idle.descriptor.instanceId)!.endedAt).toBeUndefined();
  });
});
