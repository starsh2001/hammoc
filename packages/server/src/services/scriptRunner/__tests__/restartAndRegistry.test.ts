/**
 * Story 52.1 — AC2 (checkpoint persistence + restart survival) and AC3
 * (multi-instance registry). All disk I/O goes through the per-test
 * HAMMOC_HOME_OVERRIDE temp home.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore, SCRIPT_RUNNER_FORMAT_VERSION } from '../checkpointStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { ScriptRunner } from '../hostRunner.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();

const LONG = 60_000;

describe('AC2 — 체크포인트 영속과 재시작 생존', () => {
  it('writes the decided format under the Hammoc home and survives a restart', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      const a = await s.prompt('one');
      const b = await s.prompt('two');
      return [a, b];
    `;
    const engine1 = new MockScriptEngine();
    const first = makeRunner('restart', engine1, { pauseAfterCompletedCalls: 2 });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('paused');
    expect(engine1.callCount).toBe(2);

    // Decided layout: <home>/.hammoc/script-runner/<projectSlug>/<instanceId>/
    const dir = join(home(), '.hammoc', 'script-runner', TEST_PROJECT, 'restart');
    expect(existsSync(join(dir, 'meta.json'))).toBe(true);
    expect(existsSync(join(dir, 'checkpoint.jsonl'))).toBe(true);

    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    expect(meta.formatVersion).toBe(SCRIPT_RUNNER_FORMAT_VERSION);
    expect(meta.state).toBe('paused');
    expect(meta.initialSource).toContain("prompt('one')"); // script snapshot (AC2 ⑵)

    const records = first.store.load();
    expect(records[0]?.type).toBe('source'); // per-start source snapshot
    const completed = records.filter((r) => r.type === 'completed');
    expect(completed).toHaveLength(2);
    // completed carries the response body; intent precedes sent per call (3-state).
    const types = records.map((r) => r.type);
    expect(types.indexOf('intent')).toBeLessThan(types.indexOf('sent'));

    // "Restart": a fresh runner over the same on-disk checkpoint.
    const engine2 = new MockScriptEngine();
    const second = makeRunner('restart', engine2);
    expect(second.runner.state).toBe('paused');
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('completed');
    expect(engine2.callCount).toBe(0); // completed calls replay with zero engine calls
    expect(out2.status === 'completed' ? out2.value : null).toEqual(
      completed.map((r) => (r.type === 'completed' ? r.response : '')),
    );
  });

  it('continues from the first un-recorded call after restart', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      const a = await s.prompt('alpha');
      const b = await s.prompt('beta');
      return [a, b];
    `;
    const engine1 = new MockScriptEngine();
    const first = makeRunner('restart-partial', engine1, { pauseAfterCompletedCalls: 1 });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('paused'); // only 'alpha' completed

    const engine2 = new MockScriptEngine();
    const second = makeRunner('restart-partial', engine2);
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('completed');
    expect(engine2.callCount).toBe(1); // 'beta' runs; 'alpha' comes from cache
    const outcomes = second.runner.callOutcomes.map((o) => `${o.prompt}=${o.outcome}`);
    expect(outcomes).toEqual(['alpha=cache', 'beta=fresh']);
  });

  it('a meta persisted as running restores as error-pause (interrupted process)', { timeout: LONG }, async () => {
    const store = new CheckpointStore(TEST_PROJECT, 'interrupted');
    store.init({
      scriptName: null,
      displayName: 'ad-hoc #1',
      createdAt: new Date().toISOString(),
      state: 'created',
      initialSource: 'return 42;',
    });
    store.append({ type: 'source', source: 'return 42;', recordedAt: new Date().toISOString() });
    store.updateState('running'); // what a mid-run process death leaves behind

    const runner = new ScriptRunner({ store, engine: new MockScriptEngine() });
    expect(runner.state).toBe('error-paused');
    expect(store.readMeta()?.stateReason).toBe('interrupted by process exit');

    // error-pause resumes by replay — source comes back from the checkpoint.
    const out = await runner.resume();
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe(42);
  });

  it('rejects a checkpoint from a newer format version', () => {
    const store = new CheckpointStore(TEST_PROJECT, 'future');
    store.init({
      scriptName: null,
      displayName: 'ad-hoc #1',
      createdAt: new Date().toISOString(),
      state: 'created',
      initialSource: '',
    });
    const meta = JSON.parse(readFileSync(store.metaPath, 'utf8'));
    meta.formatVersion = SCRIPT_RUNNER_FORMAT_VERSION + 1;
    writeFileSync(store.metaPath, JSON.stringify(meta), 'utf8');
    expect(() => store.readMeta()).toThrowError(/newer than supported/);
  });
});

describe('AC3 — 다중 인스턴스 레지스트리', () => {
  it('holds N instances per project with system ids and display ordinals', () => {
    const registry = new ScriptRunnerRegistry();
    const engine = () => new MockScriptEngine();
    const a = registry.create({ projectSlug: 'proj-a', source: 'return 1;', engine: engine() });
    const b = registry.create({ projectSlug: 'proj-a', source: 'return 2;', engine: engine() });
    const c = registry.create({
      projectSlug: 'proj-a',
      source: 'return 3;',
      engine: engine(),
      scriptName: 'analyze',
    });
    const other = registry.create({ projectSlug: 'proj-b', source: 'return 4;', engine: engine() });

    expect(a.descriptor.displayName).toBe('ad-hoc #1'); // ad-hoc fallback
    expect(b.descriptor.displayName).toBe('ad-hoc #2'); // per-base ordinal
    expect(c.descriptor.displayName).toBe('analyze #1'); // per display base
    expect(other.descriptor.displayName).toBe('ad-hoc #1'); // per project
    expect(a.descriptor.instanceId).not.toBe(b.descriptor.instanceId);
    expect(a.descriptor.instanceId).toMatch(/^[0-9a-f-]{36}$/); // system-issued internal id
    expect(registry.list('proj-a')).toHaveLength(3);
    expect(registry.list('proj-b')).toHaveLength(1);
  });

  it('Story 60.3: listAll spans every project, live state first, a reason only on a stop for a person', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const done = registry.create({ projectSlug: 'proj-a', source: 'return 1;', engine: new MockScriptEngine() });
    const failed = registry.create({ projectSlug: 'proj-b', source: 'throw new Error("boom");', engine: new MockScriptEngine() });
    const idle = registry.create({ projectSlug: 'proj-b', source: 'return 2;', engine: new MockScriptEngine() });
    await done.runner.start('return 1;');
    await failed.runner.start('throw new Error("boom");');

    const all = registry.listAll();
    expect(all.map((d) => d.instanceId).sort()).toEqual(
      [done.descriptor.instanceId, failed.descriptor.instanceId, idle.descriptor.instanceId].sort(),
    );
    const byId = new Map(all.map((d) => [d.instanceId, d]));
    expect(byId.get(done.descriptor.instanceId)).toMatchObject({ projectSlug: 'proj-a', state: 'completed' });
    expect(byId.get(done.descriptor.instanceId)).not.toHaveProperty('stateReason');
    expect(byId.get(failed.descriptor.instanceId)!.state).toBe('error-paused');
    expect(byId.get(failed.descriptor.instanceId)!.stateReason).toMatch(/boom/);
    expect(byId.get(idle.descriptor.instanceId)!.state).toBe('created');
    // the same live states list() reports per project
    expect(registry.list('proj-b').find((d) => d.instanceId === failed.descriptor.instanceId)!.state).toBe('error-paused');
  });

  it('names an unsaved script by its launcher label with its own ordinals; a saved script keeps its file name', () => {
    const registry = new ScriptRunnerRegistry();
    const engine = () => new MockScriptEngine();
    const first = registry.create({ projectSlug: 'proj-a', source: 'return 1;', engine: engine(), label: 'bmad-auto' });
    const second = registry.create({ projectSlug: 'proj-a', source: 'return 2;', engine: engine(), label: 'bmad-auto' });
    const plain = registry.create({ projectSlug: 'proj-a', source: 'return 3;', engine: engine() });
    const saved = registry.create({
      projectSlug: 'proj-a',
      source: 'return 4;',
      engine: engine(),
      scriptName: 'analyze',
      label: 'bmad-auto',
    });

    expect(first.descriptor.displayName).toBe('bmad-auto #1');
    expect(second.descriptor.displayName).toBe('bmad-auto #2'); // per-label ordinal
    expect(plain.descriptor.displayName).toBe('ad-hoc #1'); // no label → fallback, own count
    expect(saved.descriptor.displayName).toBe('analyze #1'); // the file name wins
    expect(first.descriptor.scriptName).toBeNull(); // a label never poses as a saved script
  });

  it('keeps the launcher label across a restart; a run recorded before it was kept reads it off its name', () => {
    const registry1 = new ScriptRunnerRegistry();
    const engine = () => new MockScriptEngine();
    const labeled = registry1.create({ projectSlug: 'proj-l', source: 'return 1;', engine: engine(), label: 'bmad-auto' });
    const legacy = registry1.create({ projectSlug: 'proj-l', source: 'return 2;', engine: engine(), label: 'grovespec-next' });
    const plain = registry1.create({ projectSlug: 'proj-l', source: 'return 3;', engine: engine() });
    const saved = registry1.create({ projectSlug: 'proj-l', source: 'return 4;', engine: engine(), scriptName: 'nightly', label: 'x' });
    expect(labeled.descriptor.label).toBe('bmad-auto');
    expect(plain.descriptor).not.toHaveProperty('label');
    expect(saved.descriptor).not.toHaveProperty('label'); // a saved script is named by its file

    // A meta written before the label was kept: no `label` field.
    const legacyMeta = join(home(), '.hammoc', 'script-runner', 'proj-l', legacy.descriptor.instanceId, 'meta.json');
    const { label: _dropped, ...rest } = JSON.parse(readFileSync(legacyMeta, 'utf8'));
    writeFileSync(legacyMeta, JSON.stringify(rest));

    const byId = new Map(new ScriptRunnerRegistry().restore('proj-l').map((d) => [d.instanceId, d]));
    expect(byId.get(labeled.descriptor.instanceId)?.label).toBe('bmad-auto');
    expect(byId.get(legacy.descriptor.instanceId)?.label).toBe('grovespec-next');
    expect(byId.get(plain.descriptor.instanceId)).not.toHaveProperty('label'); // "ad-hoc #1" is no label
    expect(byId.get(saved.descriptor.instanceId)).not.toHaveProperty('label');
  });

  it('restores the instance list from disk after a restart and keeps counting', { timeout: LONG }, async () => {
    const registry1 = new ScriptRunnerRegistry();
    const created = registry1.create({
      projectSlug: 'proj-r',
      source: 'return "done";',
      engine: new MockScriptEngine(),
      scriptName: 'nightly',
    });
    registry1.create({ projectSlug: 'proj-r', source: 'return 0;', engine: new MockScriptEngine() });
    await created.runner.start('return "done";');

    // Restart: a fresh registry sees both instances from their checkpoints.
    const registry2 = new ScriptRunnerRegistry();
    const restored = registry2.restore('proj-r');
    expect(restored).toHaveLength(2);
    const nightly = restored.find((d) => d.scriptName === 'nightly');
    expect(nightly?.displayName).toBe('nightly #1');
    expect(nightly?.state).toBe('completed');
    const adhoc = restored.find((d) => d.scriptName === null);
    expect(adhoc?.state).toBe('created'); // never started — restored as-is

    // Ordinals keep counting across the restart (disk included).
    const next = registry2.create({
      projectSlug: 'proj-r',
      source: 'return 5;',
      engine: new MockScriptEngine(),
      scriptName: 'nightly',
    });
    expect(next.descriptor.displayName).toBe('nightly #2');

    // A restored instance can take a runner and resume-style operations.
    const attached = registry2.attachRunner('proj-r', nightly!.instanceId, new MockScriptEngine());
    expect(attached).toBeDefined();
    expect(attached!.state).toBe('completed'); // terminal state restored honestly
  });
});
