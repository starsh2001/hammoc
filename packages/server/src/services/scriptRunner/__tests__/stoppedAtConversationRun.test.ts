/**
 * Story 63.2 — the two run-record marks behind Hami news:
 *   · `stoppedAt` — written in the same meta write that enters paused /
 *     error-paused, fresh on EVERY entry (a second stop is new news), also on
 *     the restart's "interrupted by process exit" error-pause; carried by the
 *     descriptor while stopped, from the store's memory in listAll();
 *   · `conversationRun` — a one-step conversation run's root flag, in meta
 *     only when true (an unflagged meta is byte-identical), carried with
 *     `unattended` on the descriptor.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckpointStore, setCheckpointStateNotifier } from '../checkpointStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { useTempHammocHome } from './testUtils.js';

useTempHammocHome();

afterEach(() => {
  setCheckpointStateNotifier(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function initStore(instanceId: string, projectSlug = 'proj-stop'): CheckpointStore {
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

describe('Story 63.2 — stoppedAt at the persistence chokepoint', () => {
  it('each entry into paused / error-paused writes a fresh stoppedAt in the same write; other transitions keep it', () => {
    vi.useFakeTimers({ now: Date.parse('2026-10-20T01:00:00.000Z') });
    const store = initStore('inst-s');
    const seen: Array<{ state: string; stoppedAt?: string }> = [];
    setCheckpointStateNotifier(() => {
      const meta = store.readMeta()!;
      seen.push({ state: meta.state, ...(meta.stoppedAt ? { stoppedAt: meta.stoppedAt } : {}) });
    });

    store.updateState('running');
    expect(store.stoppedAt).toBeUndefined();
    store.updateState('paused', 'turn boundary');
    const first = store.readMeta()!.stoppedAt!;
    expect(first).toBe('2026-10-20T01:00:00.000Z');
    expect(seen[1]).toEqual({ state: 'paused', stoppedAt: first });

    vi.setSystemTime(Date.parse('2026-10-20T02:00:00.000Z'));
    store.updateState('running');
    store.updateState('error-paused', 'usage limit');
    const second = store.readMeta()!.stoppedAt!;
    expect(second).toBe('2026-10-20T02:00:00.000Z');
    expect(store.stoppedAt).toBe(second);
    expect(seen.map((s) => s.state)).toEqual(['running', 'paused', 'running', 'error-paused']);
  });

  it('the restart error-pause ("interrupted by process exit") gets a stop time; the descriptor carries it while stopped', () => {
    const store = initStore('inst-r', 'proj-restart');
    store.updateState('running');
    expect(store.readMeta()!.stoppedAt).toBeUndefined();

    const registry = new ScriptRunnerRegistry();
    const [restored] = registry.restore('proj-restart');
    expect(restored.state).toBe('error-paused');
    expect(restored.stateReason).toBe('interrupted by process exit');
    expect(Number.isFinite(Date.parse(restored.stoppedAt!))).toBe(true);
    expect(registry.listAll()[0].stoppedAt).toBe(restored.stoppedAt);
  });

  it('an ended instance does not carry a stale stop time on its descriptor', () => {
    const store = initStore('inst-e', 'proj-ended-stop');
    store.updateState('running');
    store.updateState('paused');
    store.updateState('aborted', 'user abort');
    expect(store.readMeta()!.stoppedAt).toBeDefined(); // history stays in meta
    const registry = new ScriptRunnerRegistry();
    const [restored] = registry.restore('proj-ended-stop');
    expect(restored.state).toBe('aborted');
    expect(restored).not.toHaveProperty('stoppedAt');
  });

  it('an old paused meta without the field restores without a stop time (read as already seen)', () => {
    const store = initStore('inst-old', 'proj-old-stop');
    store.updateState('paused');
    const meta = JSON.parse(readFileSync(store.metaPath, 'utf8'));
    delete meta.stoppedAt;
    writeFileSync(store.metaPath, JSON.stringify(meta, null, 2), 'utf8');
    const registry = new ScriptRunnerRegistry();
    expect(registry.restore('proj-old-stop')[0].stoppedAt).toBeUndefined();
  });
});

describe('2026-10-21 — list() and describe() carry the stop and end times', () => {
  it("a live runner's stop / end time comes from the store's memory, as in listAll()", { timeout: 60_000 }, async () => {
    const registry = new ScriptRunnerRegistry();
    const done = registry.create({ projectSlug: 'proj-times', source: 'return 1;', engine: new MockScriptEngine() });
    const broken = registry.create({ projectSlug: 'proj-times', source: 'throw new Error("boom");', engine: new MockScriptEngine() });
    const idle = registry.create({ projectSlug: 'proj-times', source: 'return 2;', engine: new MockScriptEngine() });
    await done.runner.start('return 1;');
    await broken.runner.start('throw new Error("boom");');

    const rows = new Map(registry.list('proj-times').map((d) => [d.instanceId, d]));
    const all = new Map(registry.listAll().map((d) => [d.instanceId, d]));
    const ended = rows.get(done.descriptor.instanceId)!;
    expect(ended.state).toBe('completed');
    expect(Number.isFinite(Date.parse(ended.endedAt!))).toBe(true);
    expect(ended.endedAt).toBe(all.get(done.descriptor.instanceId)!.endedAt);
    expect(ended).not.toHaveProperty('stoppedAt');
    const stopped = rows.get(broken.descriptor.instanceId)!;
    expect(stopped.state).toBe('error-paused');
    expect(Number.isFinite(Date.parse(stopped.stoppedAt!))).toBe(true);
    expect(stopped.stoppedAt).toBe(all.get(broken.descriptor.instanceId)!.stoppedAt);
    expect(stopped).not.toHaveProperty('endedAt');
    expect(rows.get(idle.descriptor.instanceId)).not.toHaveProperty('stoppedAt');

    expect(registry.describe('proj-times', broken.descriptor.instanceId)!.stoppedAt).toBe(stopped.stoppedAt);
    expect(registry.describe('proj-times', done.descriptor.instanceId)!.endedAt).toBe(ended.endedAt);
  });

  it('a running instance does not carry the stop time it was loaded with', () => {
    const store = initStore('inst-was-paused', 'proj-was-paused');
    store.updateState('paused');
    const registry = new ScriptRunnerRegistry();
    const [restored] = registry.restore('proj-was-paused');
    expect(restored.stoppedAt).toBeDefined();
    const runner = registry.attachRunner('proj-was-paused', 'inst-was-paused', new MockScriptEngine())!;
    vi.spyOn(runner, 'state', 'get').mockReturnValue('running');
    expect(registry.list('proj-was-paused')[0]).not.toHaveProperty('stoppedAt');
    expect(registry.describe('proj-was-paused', 'inst-was-paused')).not.toHaveProperty('stoppedAt');
  });
});

describe('Story 63.2 — the conversation-run flag', () => {
  it('in meta only when true; an unflagged meta has neither key; the descriptor carries both flags', () => {
    const registry = new ScriptRunnerRegistry();
    const plain = registry.create({ projectSlug: 'proj-flag', source: 'return 1;', engine: new MockScriptEngine() });
    const conv = registry.create({ projectSlug: 'proj-flag', source: 'return 1;', engine: new MockScriptEngine(), conversationRun: true });
    const ask = registry.create({ projectSlug: 'proj-flag', source: 'return 1;', engine: new MockScriptEngine(), unattended: true });

    const metaOf = (id: string) => JSON.parse(readFileSync(new CheckpointStore('proj-flag', id).metaPath, 'utf8'));
    expect(Object.keys(metaOf(plain.descriptor.instanceId))).not.toContain('conversationRun');
    expect(Object.keys(metaOf(plain.descriptor.instanceId))).not.toContain('unattended');
    expect(metaOf(conv.descriptor.instanceId).conversationRun).toBe(true);

    expect(plain.descriptor).not.toHaveProperty('conversationRun');
    expect(plain.descriptor).not.toHaveProperty('unattended');
    expect(conv.descriptor.conversationRun).toBe(true);
    expect(ask.descriptor.unattended).toBe(true);

    const restored = new ScriptRunnerRegistry().restore('proj-flag');
    expect(restored.find((d) => d.instanceId === conv.descriptor.instanceId)!.conversationRun).toBe(true);
    expect(restored.find((d) => d.instanceId === ask.descriptor.instanceId)!.unattended).toBe(true);
  });
});
