/**
 * Story 54.3 — the registry's hub-surface additions (Task 2): the per-instance
 * trace sink provider and the ended-tree forget used by the retention cleanup.
 * Mock engine, per-test temp home, a fresh ledger per test.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { getInstanceDir, getProjectDir } from '../paths.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { TraceCallEntry, TraceChildSpawnEntry, TraceSink } from '../types.js';
import { TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

interface Recorded {
  calls: TraceCallEntry[];
  spawns: TraceChildSpawnEntry[];
}

function sinkBook() {
  const book = new Map<string, Recorded>();
  const factory = (_projectSlug: string, instanceId: string): TraceSink => {
    let rec = book.get(instanceId);
    if (!rec) {
      rec = { calls: [], spawns: [] };
      book.set(instanceId, rec);
    }
    const target = rec;
    return {
      session: () => undefined,
      call: (entry) => target.calls.push(entry),
      callResend: () => undefined,
      childSpawn: (entry) => target.spawns.push(entry),
      sessionSaved: () => undefined,
      log: () => undefined,
      generation: () => undefined,
      scriptEnded: () => undefined,
    };
  };
  return { book, factory };
}

describe('Task 2.1 — per-instance trace sink provider', () => {
  it('root and child each record into the sink of their own id', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const { book, factory } = sinkBook();
    registry.setTraceSinkFactory(factory);
    const engine = new MockScriptEngine();
    const source = `
      const s = await api.session();
      await s.prompt('root-call');
      return await api.run('kid', {});
    `;
    const { descriptor, runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source,
      engine,
      runnerOptions: {
        ownershipLedger: ledger,
        resolveScript: (name) => (name === 'kid' ? `const s = await api.session(); return await s.prompt('kid-call');` : undefined),
      },
    });
    const outcome = await runner.start(source);
    expect(outcome.status).toBe('completed');
    const rootRec = book.get(descriptor.instanceId)!;
    expect(rootRec.calls.map((c) => c.prompt)).toEqual(['root-call']);
    expect(rootRec.spawns).toHaveLength(1);
    const childId = rootRec.spawns[0].childInstanceId;
    expect(book.get(childId)!.calls.map((c) => c.prompt)).toEqual(['kid-call']);
  });

  it('a resume through attachRunner replays recorded calls into the same id sink as cache', { timeout: LONG }, async () => {
    const source = `
      const s = await api.session();
      await s.prompt('first');
      return await s.prompt('second');
    `;
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'first' ? 300 : 0) });
    const ledger = new SessionOwnershipLedger();
    const first = new ScriptRunnerRegistry();
    const { descriptor, runner } = first.create({ projectSlug: TEST_PROJECT, source, engine, runnerOptions: { ownershipLedger: ledger } });
    const started = runner.start(source);
    expect(await waitFor(() => engine.callCount > 0)).toBe(true);
    await runner.pause();
    expect((await started).status).toBe('paused');

    // A restarted registry (same home) rebuilds the runner on resume.
    const second = new ScriptRunnerRegistry();
    const { book, factory } = sinkBook();
    second.setTraceSinkFactory(factory);
    second.restore(TEST_PROJECT, ledger);
    const attached = second.attachRunner(TEST_PROJECT, descriptor.instanceId, engine, { ownershipLedger: ledger })!;
    const out = await attached.resume();
    expect(out.status).toBe('completed');
    const calls = book.get(descriptor.instanceId)!.calls;
    expect(calls.find((c) => c.prompt === 'first')?.outcome).toBe('cache');
    expect(calls.find((c) => c.prompt === 'second')?.outcome).toBe('fresh');
  });

  it('no provider = the caller-given sink is used as is', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const { book, factory } = sinkBook();
    const callerSink = factory(TEST_PROJECT, 'caller');
    const source = `const s = await api.session(); return await s.prompt('x');`;
    const { runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source,
      engine: new MockScriptEngine(),
      runnerOptions: { ownershipLedger: new SessionOwnershipLedger(), traceSink: callerSink },
    });
    await runner.start(source);
    expect(book.get('caller')!.calls.map((c) => c.prompt)).toEqual(['x']);
  });
});

describe('Task 2.2 — forgetTerminalTree', () => {
  async function completedTree(registry: ScriptRunnerRegistry, ledger: SessionOwnershipLedger) {
    const source = `const s = await api.session(); await s.prompt('p'); return await api.run('kid', {});`;
    const { descriptor, runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source,
      engine: new MockScriptEngine(),
      runnerOptions: {
        ownershipLedger: ledger,
        resolveScript: () => `const s = await api.session(); return await s.prompt('k');`,
      },
    });
    expect((await runner.start(source)).status).toBe('completed');
    const child = registry.list(TEST_PROJECT).find((d) => d.rootInstanceId === descriptor.instanceId)!;
    return { rootId: descriptor.instanceId, childId: child.instanceId };
  }

  it('removes an ended tree — members and directories', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const { rootId, childId } = await completedTree(registry, ledger);
    expect(registry.forgetTerminalTree(TEST_PROJECT, rootId, ledger)).toBe(true);
    expect(registry.get(TEST_PROJECT, rootId)).toBeUndefined();
    expect(registry.get(TEST_PROJECT, childId)).toBeUndefined();
    expect(existsSync(getInstanceDir(TEST_PROJECT, rootId))).toBe(false);
    expect(existsSync(getInstanceDir(TEST_PROJECT, childId))).toBe(false);
  });

  it('refuses a tree with a non-ended member', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const source = `const s = await api.session(); return await s.prompt('boom');`;
    const { descriptor, runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source,
      engine: new MockScriptEngine({ failFor: () => ({ phase: 'after-accept', times: Infinity }) }),
      runnerOptions: { ownershipLedger: ledger },
    });
    expect((await runner.start(source)).status).toBe('error-paused');
    expect(registry.forgetTerminalTree(TEST_PROJECT, descriptor.instanceId, ledger)).toBe(false);
    expect(existsSync(getInstanceDir(TEST_PROJECT, descriptor.instanceId))).toBe(true);
  });

  it('refuses while the ledger still holds a session under the tree', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const { rootId } = await completedTree(registry, ledger);
    ledger.own('held-session', {
      instanceId: rootId,
      projectSlug: TEST_PROJECT,
      hooks: { pendingRequestId: () => undefined },
    });
    expect(registry.forgetTerminalTree(TEST_PROJECT, rootId, ledger)).toBe(false);
    expect(registry.get(TEST_PROJECT, rootId)).toBeDefined();
  });

  it('refuses while the persisted lock table names a member', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const { rootId, childId } = await completedTree(registry, ledger);
    const dir = getProjectDir(TEST_PROJECT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'session-locks.json'),
      JSON.stringify({ s1: { instanceId: rootId, memberInstanceId: childId } }),
      'utf8',
    );
    expect(registry.forgetTerminalTree(TEST_PROJECT, rootId, ledger)).toBe(false);
    expect(existsSync(getInstanceDir(TEST_PROJECT, childId))).toBe(true);
  });

  it('RU-15.2 v2 #19: undeletableEndedRoots names exactly the ended roots the delete refuses', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const locked = await completedTree(registry, ledger);
    const free = await completedTree(registry, ledger);
    expect([...registry.undeletableEndedRoots(TEST_PROJECT, ledger)]).toEqual([]);
    const dir = getProjectDir(TEST_PROJECT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'session-locks.json'),
      JSON.stringify({ s1: { instanceId: locked.rootId, memberInstanceId: locked.childId } }),
      'utf8',
    );
    expect([...registry.undeletableEndedRoots(TEST_PROJECT, ledger)]).toEqual([locked.rootId]);
    expect(registry.forgetTerminalTree(TEST_PROJECT, locked.rootId, ledger)).toBe(false);
    expect(registry.forgetTerminalTree(TEST_PROJECT, free.rootId, ledger)).toBe(true);
    // An unreadable lock table proves nothing is held — every ended root is kept.
    writeFileSync(join(dir, 'session-locks.json'), '{not json', 'utf8');
    expect([...registry.undeletableEndedRoots(TEST_PROJECT, ledger)]).toEqual([locked.rootId]);
  });

  it('refuses a child id (only roots are forgotten) and an unknown id', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const { childId } = await completedTree(registry, ledger);
    expect(registry.forgetTerminalTree(TEST_PROJECT, childId, ledger)).toBe(false);
    expect(registry.forgetTerminalTree(TEST_PROJECT, 'nope', ledger)).toBe(false);
    expect(existsSync(getInstanceDir(TEST_PROJECT, childId))).toBe(true);
  });
});
