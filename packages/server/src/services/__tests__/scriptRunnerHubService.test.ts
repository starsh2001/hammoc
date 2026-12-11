/**
 * Story 54.3 Tasks 3 / 5.2 / 6 — the hub service: list + restore failures,
 * detail, creation (saved script with argument validation, ad-hoc source),
 * dry run with saved scripts, lifecycle refusal delivery (immediate vs later),
 * isolation refusal, trace rebuild without duplicates, user deletion.
 * Registry on a temp root, mock engine, temp project root, fresh ledger.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relocationGate } from '../projectRelocationGate.js';
import { RunnerTraceStore } from '../runnerTraceStore.js';
import {
  HUB_ERRORS,
  PROJECT_VERDICT_RECHECK_MS,
  RUNNER_LABEL_MAX_LENGTH,
  RUNNER_PROGRESS_THROTTLE_MS,
  ScriptRunnerHubService,
  setRunnerInstanceProgressEmitter,
  setRunnerAutoResumeReader,
  setRunnerInstancesChangeEmitter,
  setRunnerInterjectionReleaseListener,
  setRunnerSessionActivityReader,
  setRunnerSessionViewerCounter,
  validateInvocationArgs,
  type HubDeps,
  type HubError,
} from '../scriptRunnerHubService.js';
import type { NotifyVerdict } from '../notificationService.js';
import { CheckpointStore } from '../scriptRunner/checkpointStore.js';
import { SCRIPT_RUNNER_ERRORS } from '../scriptRunner/errors.js';
import { resetScriptIsolationStatusForTests } from '../scriptRunner/isolationAvailability.js';
import { MockScriptEngine, type MockEngineOptions } from '../scriptRunner/mockEngine.js';
import { getInstanceDir } from '../scriptRunner/paths.js';
import { runnerInstanceEpisode } from '../../utils/runnerEpisode.js';
import { projectSlugKey } from '../../utils/claudeProjectSlug.js';
import { ScriptRunnerRegistry } from '../scriptRunner/scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import { sharedTurnSlots } from '../scriptRunner/turnSlots.js';

// RU-15.1 v2 #14: the hub's info lines, to read why a notice was held back.
const hubInfo = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      if (module !== 'scriptRunnerHub') return logger;
      return { ...logger, info: (message: string, ...args: unknown[]) => { hubInfo.push(message); logger.info(message, ...args); } };
    },
  };
});

const PROJECT = 'hub-project';
/** A second project (RU-15.1 v2 #13) — its root only feeds the faked metadata read. */
const OTHER_PROJECT = 'hub-other-project';
const OTHER_ROOT = '/hub-other-root';
const LONG = 60_000;

let projectRoot = '';
let runnerRoot = '';
const emitted: string[] = [];

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'hs-hub-project-'));
  runnerRoot = mkdtempSync(join(tmpdir(), 'hs-hub-runner-'));
  emitted.length = 0;
  setRunnerInstancesChangeEmitter((slug) => emitted.push(slug));
});
afterEach(() => {
  setRunnerInstancesChangeEmitter(undefined);
  setRunnerSessionActivityReader(undefined);
  setRunnerAutoResumeReader(undefined);
  resetScriptIsolationStatusForTests();
  for (const dir of [projectRoot, runnerRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows file locks — best effort
    }
  }
});

function putScript(name: string, source: string): void {
  const dir = join(projectRoot, '.hammoc-scripts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.hm.js`), source, 'utf8');
}

function makeHub(
  engineOpts?: MockEngineOptions,
  persistTrace = false,
  readSessionMetadata?: HubDeps['readSessionMetadata'],
  notifier?: HubDeps['notifier'],
) {
  const registry = new ScriptRunnerRegistry(runnerRoot);
  const ledger = new SessionOwnershipLedger();
  const traceStore = new RunnerTraceStore(
    persistTrace ? { instanceDir: (slug, id) => getInstanceDir(slug, id, runnerRoot) } : {},
  );
  const engine = new MockScriptEngine(engineOpts);
  const hub = new ScriptRunnerHubService({
    registry,
    ledger,
    traceStore,
    resolveProjectRoot: async (slug) => (slug === PROJECT ? projectRoot : slug === OTHER_PROJECT ? OTHER_ROOT : undefined),
    makeEngine: () => engine,
    listRestoreFailures: (slug) => registry.restoreFailures(slug).map((f) => ({ ...f, sessionIds: [] })),
    rootOverride: runnerRoot,
    readSessionMetadata,
    // Story 59.3: never the product notification service in a unit test.
    notifier: notifier ?? { notifyVerdict: () => 'viewing', runnerInterjectionPause: async () => {} },
  });
  hub.install();
  return { hub, registry, ledger, engine, traceStore };
}

async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const stateOf = (registry: ScriptRunnerRegistry, id: string) =>
  registry.list(PROJECT).find((d) => d.instanceId === id)?.state;

describe('Task 3.6 — argument validation against the declaration', () => {
  const params = {
    name: { type: 'string' as const, required: true },
    count: { type: 'number' as const, default: 2 },
    flag: { type: 'boolean' as const },
    data: { type: 'json' as const },
  };
  it('fills defaults and passes typed values', () => {
    expect(validateInvocationArgs(params, { name: 'a', data: [1] })).toEqual({ name: 'a', count: 2, data: [1] });
  });
  it('refuses a missing required, a wrong type, an unknown name and a non-object', () => {
    expect(() => validateInvocationArgs(params, {})).toThrow(/missing required/);
    expect(() => validateInvocationArgs(params, { name: 1 })).toThrow(/must be a string/);
    expect(() => validateInvocationArgs(params, { name: 'a', extra: 1 })).toThrow(/unknown parameter/);
    expect(() => validateInvocationArgs(params, [1])).toThrow(/JSON object/);
  });
  it('RU-15.1 v2 verify13 신규-A: each refusal carries its reason and the parameter for the REST wording', () => {
    const detailsOf = (args: unknown): unknown => {
      try {
        validateInvocationArgs(params, args);
      } catch (e) {
        return (e as HubError).details;
      }
      return undefined;
    };
    expect(detailsOf({})).toEqual({ reason: 'missing-parameter', name: 'name' });
    expect(detailsOf({ name: 1 })).toEqual({ reason: 'parameter-type', name: 'name', type: 'string' });
    expect(detailsOf({ name: 'a', extra: 1 })).toEqual({ reason: 'unknown-parameter', name: 'extra' });
    expect(detailsOf([1])).toEqual({ reason: 'args-not-object' });
  });

  // RU-15 2회차 #3 — the declaration grammar admits JS built-in names, so the
  // provided-value read must be OWN-property only (an inherited `toString`
  // must not count as a value; a missing `__proto__` must not pass required).
  it('judges built-in-named parameters by own properties, not the prototype chain', () => {
    const builtinParams = {
      toString: { type: 'string' as const, default: 'x' },
      constructor: { type: 'string' as const },
    };
    // Omitted entirely: the default fills; the inherited function is not a value.
    expect(validateInvocationArgs(builtinParams, {})).toEqual({ toString: 'x' });
    // Provided for real: validated as usual.
    expect(validateInvocationArgs(builtinParams, { toString: 'y' })).toEqual({ toString: 'y' });
    expect(() => validateInvocationArgs(builtinParams, { toString: 1 })).toThrow(/must be a string/);

    const protoParams = JSON.parse('{"__proto__": {"type": "json", "required": true}}');
    // Omitted: Object.prototype must not satisfy the required check.
    expect(() => validateInvocationArgs(protoParams, {})).toThrow(/missing required/);
    // Provided (JSON.parse makes it an OWN key): passes and survives to the output.
    const given = JSON.parse('{"__proto__": {"a": 1}}');
    const out = validateInvocationArgs(protoParams, given);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
  });

  it('a declared default for a built-in name lands as an own data property (no setter trip)', () => {
    const protoParams = JSON.parse('{"__proto__": {"type": "json", "default": {"safe": true}}}');
    const out = validateInvocationArgs(protoParams, {});
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype); // the prototype was NOT swapped
  });
});

describe('Task 3.4 / 3.5 / 3.6 — list, detail, creation', () => {
  it('an unknown project is PROJECT_NOT_FOUND', async () => {
    const { hub } = makeHub();
    await expect(hub.list('nope')).rejects.toMatchObject({ code: HUB_ERRORS.PROJECT_NOT_FOUND });
  });

  it('ad-hoc source → created, started, completed; detail carries the final value and trace', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); return { r: await s.prompt('hi') };` });
    expect(row.displayName).toBe('ad-hoc #1');
    expect(emitted).toContain(PROJECT);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const list = await hub.list(PROJECT);
    expect(list.instances.map((r) => r.instanceId)).toEqual([row.instanceId]);
    expect(list.isolation.available).toBe(true);
    const detail = await hub.detail(PROJECT, row.instanceId);
    expect(detail.hasFinalValue).toBe(true);
    expect(detail.finalValue).toEqual({ r: 'r(hi)#1' });
    expect(detail.traceAvailable).toBe(true);
    expect(detail.trace.map((n) => n.kind)).toEqual(['session', 'call']);
  });

  it('Story 58.2: the unattended flag reaches the registry (meta + sends); absent stays absent', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub();
    const src = `const s = await api.session({ permissionMode: 'plan' }); return await s.prompt('q');`;
    const flagged = await hub.create(PROJECT, { source: src, unattended: true });
    await until(() => stateOf(registry, flagged.instanceId) === 'completed');
    const plain = await hub.create(PROJECT, { source: src });
    await until(() => stateOf(registry, plain.instanceId) === 'completed');
    expect(new CheckpointStore(PROJECT, flagged.instanceId, runnerRoot).readMeta()?.unattended).toBe(true);
    expect(new CheckpointStore(PROJECT, plain.instanceId, runnerRoot).readMeta()).not.toHaveProperty('unattended');
    expect(engine.sendUnattended).toEqual([true, undefined]);
  });

  it('saved script: declaration-checked args are refused before any instance exists; valid args are persisted', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    putScript('greet', `/* @hammoc-params {"who":{"type":"string","required":true}} */\nreturn api.args.who;`);
    await expect(hub.create(PROJECT, { scriptName: 'greet', args: {} })).rejects.toMatchObject({ code: HUB_ERRORS.INVALID_ARGS });
    expect(registry.list(PROJECT)).toHaveLength(0);
    const row = await hub.create(PROJECT, { scriptName: 'greet', args: { who: 'kim' } });
    expect(row.displayName).toBe('greet #1');
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const detail = await hub.detail(PROJECT, row.instanceId);
    expect(detail.invocationArgs).toEqual({ who: 'kim' });
    expect(detail.finalValue).toBe('kim');
  });

  it('a malformed declaration does not block the run (no validation)', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    putScript('broken', `/* @hammoc-params {not json} */\nreturn api.args;`);
    const row = await hub.create(PROJECT, { scriptName: 'broken', args: { anything: 1 } });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
  });

  it('detail lists children and the sessions the tree holds; unknown id = INSTANCE_NOT_FOUND', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub({ delayFor: (p) => (p === 'hold' ? 60_000 : 0) });
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('hold');` : undefined) }));
    const row = await hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => registry.list(PROJECT).some((d) => d.parentInstanceId === row.instanceId));
    await until(() => ledger.sessionsOwnedBy(row.instanceId).length > 0);
    const detail = await hub.detail(PROJECT, row.instanceId);
    expect(detail.children).toHaveLength(1);
    expect(detail.ownedSessionIds).toHaveLength(1);
    expect(detail.trace.some((n) => n.kind === 'child' && n.childInstanceId === detail.children[0].instanceId)).toBe(true);
    const childDetail = await hub.detail(PROJECT, detail.children[0].instanceId);
    expect(childDetail.ownedSessionIds).toEqual(detail.ownedSessionIds);
    await hub.abort(PROJECT, row.instanceId);
    await expect(hub.detail(PROJECT, 'missing')).rejects.toMatchObject({ code: HUB_ERRORS.INSTANCE_NOT_FOUND });
  });
});

describe('adopt — a launch from a held conversation joins the holding run (2026-10-09)', () => {
  const HOLD = `const s = await api.session(); await s.prompt('hold'); return 1;`;

  it('the new run is a child of the holder, born in that conversation; the row and the detail say so', { timeout: LONG }, async () => {
    const { hub, ledger } = makeHub({ delayFor: (p) => (p === 'hold' ? 60_000 : 0) });
    const root = await hub.create(PROJECT, { source: HOLD });
    await until(() => ledger.sessionsOwnedBy(root.instanceId).length > 0);
    const held = ledger.sessionsOwnedBy(root.instanceId)[0];
    emitted.length = 0;

    const row = await hub.adopt(PROJECT, { source: `return 'side';`, label: 'card-backs', permissionModeCeiling: 'default' }, held);
    expect(row).toMatchObject({
      parentInstanceId: root.instanceId,
      rootInstanceId: root.instanceId,
      depth: 1,
      originSessionId: held,
      displayName: 'card-backs #1',
    });
    expect(emitted).toContain(PROJECT); // the new row is announced
    const detail = await hub.detail(PROJECT, root.instanceId);
    expect(detail.children.map((c) => [c.instanceId, c.originSessionId])).toEqual([[row.instanceId, held]]);
    expect(new CheckpointStore(PROJECT, row.instanceId, runnerRoot).readMeta()?.permissionModeCeiling).toBe('default');
    await hub.abort(PROJECT, root.instanceId);
  });

  it('a conversation no run holds (released meanwhile) launches an ordinary run', { timeout: LONG }, async () => {
    const { hub } = makeHub();
    const row = await hub.adopt(PROJECT, { source: 'return 1;' }, 'not-held');
    expect(row.parentInstanceId).toBeUndefined();
    expect(row.originSessionId).toBeUndefined();
  });

  it('refuses another project and a bad label before anything is created', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub({ delayFor: (p) => (p === 'hold' ? 60_000 : 0) });
    const root = await hub.create(PROJECT, { source: HOLD });
    await until(() => ledger.sessionsOwnedBy(root.instanceId).length > 0);
    const held = ledger.sessionsOwnedBy(root.instanceId)[0];
    await expect(hub.adopt('other-project', { source: 'return 1;' }, held)).rejects.toMatchObject({
      code: HUB_ERRORS.CHILD_PROJECT_MISMATCH,
    });
    await expect(hub.adopt(PROJECT, { source: 'return 1;', label: '   ' }, held)).rejects.toMatchObject({
      code: HUB_ERRORS.INVALID_LABEL,
    });
    expect(registry.list(PROJECT)).toHaveLength(1);
    await hub.abort(PROJECT, root.instanceId);
  });
});

describe('Conversation workspace detail', () => {
  it('uses actual task ancestry, live ownership and batched labels without reading unrelated tasks', async () => {
    const readMetadata = vi.fn(async () => new Map([
      ['root-session', { title: 'Release planning', provider: 'claude' as const }],
      ['active-session', { title: 'Review login', provider: 'codex' as const }],
    ]));
    const { hub, registry, ledger, traceStore, engine } = makeHub(undefined, false, readMetadata);
    const root = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    const child = registry.create({
      projectSlug: PROJECT, source: 'return 1;', engine, scriptName: 'review',
      parent: { parentInstanceId: root.descriptor.instanceId, rootInstanceId: root.descriptor.instanceId, depth: 1 },
    });
    const leaf = registry.create({
      projectSlug: PROJECT, source: 'return 1;', engine, scriptName: 'login',
      parent: { parentInstanceId: child.descriptor.instanceId, rootInstanceId: root.descriptor.instanceId, depth: 2 },
    });
    const unrelated = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    const unrelatedReason = vi.spyOn(unrelated.runner, 'stateReason');
    traceStore.sinkFor(PROJECT, root.descriptor.instanceId).session({
      path: 'main', seq: 0, action: 'created', sessionId: 'root-session',
    });
    traceStore.sinkFor(PROJECT, child.descriptor.instanceId).session({
      path: 'main', seq: 0, action: 'created', sessionId: 'released-session',
    });
    traceStore.sinkFor(PROJECT, leaf.descriptor.instanceId).session({
      path: 'main.p0b1', seq: 0, action: 'forked', sessionId: 'active-session', parentSessionId: 'root-session',
    });
    ledger.own('active-session', {
      projectSlug: PROJECT, instanceId: root.descriptor.instanceId, memberInstanceId: leaf.descriptor.instanceId,
      hooks: { pendingRequestId: () => 'approval-1' },
    });
    // A historical conversation can now belong to a different run. Its old
    // workspace may show it, but must not offer that run's session controls.
    ledger.own('released-session', {
      projectSlug: PROJECT, instanceId: unrelated.descriptor.instanceId,
      hooks: { pendingRequestId: () => 'other-approval' },
    });
    setRunnerSessionActivityReader((_slug, sessionId) => sessionId === 'active-session'
      ? { isStreaming: true, runnerTurn: true, isWaiting: false, hasPendingQuestion: true, provider: 'claude' }
      : undefined);

    const detail = await hub.detail(PROJECT, root.descriptor.instanceId);
    expect(detail.descendants?.map((row) => row.instanceId)).toEqual([child.descriptor.instanceId, leaf.descriptor.instanceId]);
    expect(detail.ancestors).toEqual([]);
    expect(detail.sessions).toEqual([
      expect.objectContaining({ sessionId: 'root-session', title: 'Release planning', ownerInstanceId: root.descriptor.instanceId, owned: false, isStreaming: false }),
      expect.objectContaining({ sessionId: 'released-session', title: '', ownerInstanceId: child.descriptor.instanceId, owned: false, runnerTurn: false, isWaiting: false }),
      expect.objectContaining({
        sessionId: 'active-session', title: 'Review login', ownerInstanceId: leaf.descriptor.instanceId,
        ownerDisplayName: leaf.descriptor.displayName, parentSessionId: 'root-session',
        owned: true, runnerTurn: true, isStreaming: true, isWaiting: true, hasPendingQuestion: true, provider: 'claude',
      }),
    ]);
    expect(unrelatedReason).not.toHaveBeenCalled();
    expect(readMetadata).toHaveBeenCalledTimes(1);
    expect(readMetadata).toHaveBeenCalledWith(PROJECT, projectRoot, ['root-session', 'released-session', 'active-session']);

    const leafDetail = await hub.detail(PROJECT, leaf.descriptor.instanceId);
    expect(leafDetail.ancestors?.map((row) => row.instanceId)).toEqual([root.descriptor.instanceId, child.descriptor.instanceId]);
    expect(leafDetail.descendants).toEqual([]);
    expect(leafDetail.sessions).toHaveLength(1);
    readMetadata.mockClear();
    const lean = await hub.detail(PROJECT, root.descriptor.instanceId, { withTrace: false });
    expect(lean.sessions).toBeUndefined();
    expect(lean.descendants).toBeUndefined();
    expect(readMetadata).not.toHaveBeenCalled();
    hub.disposeTimers();
  });

  it('names the conversation the run last took up — inside a task it started when that came later', async () => {
    const { hub, registry, traceStore, engine } = makeHub();
    const root = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    const child = registry.create({
      projectSlug: PROJECT, source: 'return 1;', engine, scriptName: 'review',
      parent: { parentInstanceId: root.descriptor.instanceId, rootInstanceId: root.descriptor.instanceId, depth: 1 },
    });
    const rootId = root.descriptor.instanceId;
    const rootSink = traceStore.sinkFor(PROJECT, rootId);
    rootSink.session({ path: 'main', seq: 0, action: 'created', sessionId: 'root-session' });
    rootSink.childSpawn({ path: 'main', seq: 1, scriptName: 'review', args: {}, childInstanceId: child.descriptor.instanceId });
    // A task that has taken no conversation up yet leaves the run's own.
    expect((await hub.detail(PROJECT, rootId)).lastSessionId).toBe('root-session');
    traceStore.sinkFor(PROJECT, child.descriptor.instanceId).session({
      path: 'main', seq: 0, action: 'created', sessionId: 'child-session',
    });
    expect((await hub.detail(PROJECT, rootId)).lastSessionId).toBe('child-session');
    expect((await hub.detail(PROJECT, child.descriptor.instanceId)).lastSessionId).toBe('child-session');
    // One the run took up itself after the task came back is the latest.
    rootSink.session({ path: 'main', seq: 2, action: 'created', sessionId: 'late-session' });
    expect((await hub.detail(PROJECT, rootId)).lastSessionId).toBe('late-session');
    expect((await hub.detail(PROJECT, rootId, { withTrace: false })).lastSessionId).toBeUndefined();
    hub.disposeTimers();
  });

  it('retains real fork origins and historical sessions after completion and restart', { timeout: LONG }, async () => {
    const first = makeHub(undefined, true);
    const row = await first.hub.create(PROJECT, {
      source: `const original = await api.session(); await original.prompt('original');
        const branch = await api.session({ fork: original }); return await branch.prompt('review');`,
    });
    await until(() => stateOf(first.registry, row.instanceId) === 'completed');
    const before = await first.hub.detail(PROJECT, row.instanceId);
    const original = before.trace.find((node) => node.kind === 'session' && node.action === 'created');
    const fork = before.trace.find((node) => node.kind === 'session' && node.action === 'forked');
    if (original?.kind !== 'session' || fork?.kind !== 'session') throw new Error('missing fork trace');
    expect(fork.parentSessionId).toBe(original.sessionId);
    // An ended run still names the conversation it last took up.
    expect(before.lastSessionId).toBe(fork.sessionId);
    const records = new CheckpointStore(PROJECT, row.instanceId, runnerRoot).load();
    expect(records.find((record) => record.type === 'session-created' && record.sessionId === fork.sessionId))
      .toMatchObject({ parentSessionId: original.sessionId });
    first.traceStore.flush();
    first.hub.disposeTimers();

    const restarted = makeHub(undefined, true);
    restarted.registry.restore(PROJECT, restarted.ledger);
    const after = await restarted.hub.detail(PROJECT, row.instanceId);
    expect(after.ownedSessionIds).toEqual([]);
    expect(after.lastSessionId).toBe(fork.sessionId);
    expect(after.sessions).toHaveLength(2);
    expect(after.sessions?.find((session) => session.sessionId === fork.sessionId)).toMatchObject({
      parentSessionId: original.sessionId, owned: false, isStreaming: false, runnerTurn: false,
    });
    restarted.hub.disposeTimers();
  });
});

describe('Task 3.7 — dry run', () => {
  it('previews a saved script run() with the project scripts supplied', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    putScript('kid', `const s = await api.session(); return await s.prompt('from-kid');`);
    const result = await hub.dryRun(PROJECT, { source: `return await api.run('kid', {});` });
    expect(result.outcome).toEqual({ status: 'completed', value: 'r(from-kid)#1' });
    const child = result.trace.find((n) => n.kind === 'child');
    expect(child && child.kind === 'child' && child.nodes?.some((n) => n.kind === 'call')).toBe(true);
    expect(registry.list(PROJECT)).toHaveLength(0);
  });
});

describe('Task 3.8 — lifecycle refusal delivery', () => {
  it('pause in a refused state rejects immediately as INVALID_STATE', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    // RU-15.1 v2 verify13 신규-A: the refusal names its reason and the state it met.
    await expect(hub.pause(PROJECT, row.instanceId)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      refusal: { reason: 'not-pausable', state: 'completed' },
    });
  });

  it('resume of a completed instance is not swallowed as accepted', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    await expect(hub.resume(PROJECT, row.instanceId)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      refusal: { reason: 'not-resumable', state: 'completed' },
    });
  });

  it('a stopped instance carries the auto-resume booked for its current stop — not one from an earlier stop', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `throw new Error('limit');` });
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    const episode = runnerInstanceEpisode(PROJECT, row.instanceId, runnerRoot)!;
    const reservations = [{ id: 'sched-1', instanceId: row.instanceId, fireAt: 1_900_000_000_000, episode, cause: 'transient' as const }];
    setRunnerAutoResumeReader(async () => reservations);
    // The row carries what stopped the run (RU-15.2 v2 #29) — the screens say a retry, not a limit.
    expect((await hub.detail(PROJECT, row.instanceId)).instance.autoResume).toEqual({ scheduleId: 'sched-1', fireAt: 1_900_000_000_000, cause: 'transient' });
    expect((await hub.list(PROJECT)).instances[0].autoResume).toEqual({ scheduleId: 'sched-1', fireAt: 1_900_000_000_000, cause: 'transient' });
    reservations[0].episode = episode - 1; // booked for a stop that already ended
    expect((await hub.detail(PROJECT, row.instanceId)).instance.autoResume).toBeUndefined();
    setRunnerAutoResumeReader(async () => { throw new Error('ledger corrupt'); });
    expect((await hub.detail(PROJECT, row.instanceId)).instance.autoResume).toBeUndefined();
  });

  it('pause on a running instance is accepted before the turn boundary lands', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return await s.prompt('next');` });
    await until(() => engine.callCount > 0);
    const accepted = await hub.pause(PROJECT, row.instanceId);
    expect(accepted.state).toBe('running');
    await until(() => stateOf(registry, row.instanceId) === 'paused');
  });

  it('a resume before the pending pause lands calls it off — the run goes on to the end', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return await s.prompt('next');` });
    await until(() => engine.callCount > 0);
    expect((await hub.pause(PROJECT, row.instanceId)).pausePending).toBe(true);
    const cancelled = await hub.resume(PROJECT, row.instanceId);
    expect(cancelled.state).toBe('running');
    expect(cancelled.pausePending).toBeUndefined();
    // The views say a resume is booked behind the landing pause.
    expect(cancelled.resumeQueued).toBe(true);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect((await hub.detail(PROJECT, row.instanceId)).instance.resumeQueued).toBeUndefined();
  });

  it("Story 59.2: a person's turn in a past conversation never holds the run's next turn elsewhere — only its own conversation waits", { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub();
    // A person is replying in the first conversation from right after its turn.
    const busy = new Set<string>();
    const send = engine.send.bind(engine);
    Object.assign(engine, {
      send: async (args: Parameters<typeof send>[0]) => {
        const result = await send(args);
        if (args.prompt === 'first') busy.add(result.sessionId);
        return result;
      },
      waitForSessionTurn: async (sessionId: string, giveUp: () => boolean) => {
        while (!giveUp() && busy.has(sessionId)) await new Promise((r) => setTimeout(r, 10));
      },
    });
    const elsewhere = await hub.create(PROJECT, {
      source: `const a = await api.session(); await a.prompt('first'); const b = await api.session(); return await b.prompt('second');`,
    });
    await until(() => stateOf(registry, elsewhere.instanceId) === 'completed');
    expect((await hub.detail(PROJECT, elsewhere.instanceId)).instance).not.toHaveProperty('waitingForUser');

    busy.clear();
    const same = await hub.create(PROJECT, {
      source: `const a = await api.session(); await a.prompt('first'); return await a.prompt('again');`,
    });
    await until(() => busy.size === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(stateOf(registry, same.instanceId)).toBe('running');
    busy.clear();
    await until(() => stateOf(registry, same.instanceId) === 'completed');
  });

  it('a run held by a full disk names the volumes on its row until space is back', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub();
    const short = { mount: 'C:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 };
    let full = true;
    Object.assign(engine, {
      waitForDiskSpace: async (giveUp: () => boolean, onWaiting: (volumes: (typeof short)[]) => void) => {
        let reported = false;
        try {
          while (!giveUp()) {
            if (!full) return;
            onWaiting([short]);
            reported = true;
            await new Promise((r) => setTimeout(r, 10));
          }
        } finally {
          if (reported) onWaiting([]);
        }
      },
    });
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); return await s.prompt('go');` });
    await until(() => (registry.get(PROJECT, row.instanceId)?.runner?.waitingForDisk.length ?? 0) > 0);
    expect((await hub.detail(PROJECT, row.instanceId)).instance.waitingForDisk).toEqual([short]);
    expect(engine.callCount).toBe(0);

    full = false;
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect((await hub.detail(PROJECT, row.instanceId)).instance.waitingForDisk).toBeUndefined();
  });

  it('RU-14.1 v2 #13 — a run waiting for a turn slot says so on its row, pushed at once, until a slot frees', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    // Every server-wide slot held by other runs' turns.
    for (let i = 0; i < sharedTurnSlots.cap; i++) await sharedTurnSlots.acquire();
    let held = sharedTurnSlots.cap;
    try {
      const sawWaitingPush: boolean[] = [];
      let instanceId = '';
      const notify = vi.spyOn(hub, 'notifyProgress').mockImplementation((_slug, id) => {
        if (id === instanceId) sawWaitingPush.push(registry.get(PROJECT, id)?.runner?.waitingForTurnSlot != null);
      });
      const row = await hub.create(PROJECT, { source: `const s = await api.session(); return await s.prompt('go');` });
      instanceId = row.instanceId;
      await until(() => registry.get(PROJECT, row.instanceId)?.runner?.waitingForTurnSlot != null);
      expect((await hub.detail(PROJECT, row.instanceId)).instance.waitingForTurnSlot).toEqual({ cap: sharedTurnSlots.cap });
      // The sink's slot-wait change re-pushed the row while it waited.
      expect(sawWaitingPush).toContain(true);
      notify.mockRestore();

      for (; held > 0; held--) sharedTurnSlots.release();
      await until(() => stateOf(registry, row.instanceId) === 'completed');
      expect((await hub.detail(PROJECT, row.instanceId)).instance.waitingForTurnSlot).toBeUndefined();
    } finally {
      for (; held > 0; held--) sharedTurnSlots.release();
    }
  });

  it('a pause asked again after the cancel lands as a pause', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return await s.prompt('next');` });
    await until(() => engine.callCount > 0);
    await hub.pause(PROJECT, row.instanceId);
    await hub.resume(PROJECT, row.instanceId);
    const repaused = await hub.pause(PROJECT, row.instanceId);
    expect(repaused.pausePending).toBe(true);
    expect(repaused.resumeQueued).toBeUndefined();
    await until(() => stateOf(registry, row.instanceId) === 'paused');
  });

  it('a child stopping under its pausing root offers no cancel of its own', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); await s.prompt('slow'); return await s.prompt('next');` : undefined) }));
    const row = await hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => engine.callCount > 0);
    const child = registry.list(PROJECT).find((d) => d.parentInstanceId === row.instanceId)!;
    await hub.pause(PROJECT, row.instanceId);
    // The child's own pause is pending (the cascade) — under a pausing root.
    expect(registry.get(PROJECT, child.instanceId)!.runner!.pausePending).toBe(true);
    expect((await hub.detail(PROJECT, child.instanceId)).instance.pausePending).toBeUndefined();
    await expect(hub.resume(PROJECT, child.instanceId)).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE });
  });

  it('a restored-only paused instance is attached, resumed, and its trace is rebuilt without duplicates', { timeout: LONG }, async () => {
    const first = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await first.hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return await s.prompt('next');` });
    await until(() => first.engine.callCount > 0);
    await first.hub.pause(PROJECT, row.instanceId);
    await until(() => stateOf(first.registry, row.instanceId) === 'paused');

    // "Restart": a new registry that only restored the instance from disk.
    const second = makeHub();
    second.registry.restore(PROJECT, second.ledger);
    expect(second.registry.get(PROJECT, row.instanceId)?.runner).toBeUndefined();
    expect((await second.hub.detail(PROJECT, row.instanceId)).traceAvailable).toBe(false);
    await second.hub.resume(PROJECT, row.instanceId);
    await until(() => stateOf(second.registry, row.instanceId) === 'completed');
    const trace = (await second.hub.detail(PROJECT, row.instanceId)).trace;
    const calls = trace.filter((n) => n.kind === 'call');
    expect(calls.map((c) => c.kind === 'call' && c.prompt)).toEqual(['slow', 'next']);
    expect(calls[0].kind === 'call' && calls[0].outcome).toBe('cache');
  });

  it('an instance that completed before a restart still shows its tree and last log (disk snapshot)', { timeout: LONG }, async () => {
    const first = makeHub(undefined, true);
    const row = await first.hub.create(PROJECT, {
      source: `api.log('step 1/1'); const s = await api.session(); return await s.prompt('only');`,
    });
    await until(() => stateOf(first.registry, row.instanceId) === 'completed');
    const before = await first.hub.detail(PROJECT, row.instanceId);
    expect(before.trace.map((n) => n.kind)).toEqual(['log', 'session', 'call']);
    first.hub.flushTraces();

    // "Restart": a completed instance cannot be resumed — nothing replays.
    const second = makeHub(undefined, true);
    second.registry.restore(PROJECT, second.ledger);
    // A list never reads snapshots off the disk — the row has no log line yet.
    const rowOf = async () => (await second.hub.list(PROJECT)).instances.find((r) => r.instanceId === row.instanceId);
    expect((await rowOf())?.lastLog).toBeUndefined();
    const after = await second.hub.detail(PROJECT, row.instanceId);
    expect(after.traceAvailable).toBe(true);
    expect(after.trace).toEqual(before.trace);
    expect(after.instance.lastLog).toBe('step 1/1');
    expect((await rowOf())?.lastLog).toBe('step 1/1');
  });

  it('a resume replays the log lines onto their earlier nodes — no duplicates; lastLogs follows', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await hub.create(PROJECT, {
      source: `api.log('step 1/2'); const s = await api.session(); await s.prompt('slow'); api.log('step 2/2'); return await s.prompt('next');`,
    });
    await until(() => engine.callCount > 0);
    expect(await hub.lastLogs(PROJECT)).toEqual({ [row.instanceId]: 'step 1/2' });
    await hub.pause(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'paused');
    await hub.resume(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const logs = (await hub.detail(PROJECT, row.instanceId)).trace.flatMap((n) => (n.kind === 'log' ? [n.message] : []));
    expect(logs).toEqual(['step 1/2', 'step 2/2']);
    expect(await hub.lastLogs(PROJECT)).toEqual({ [row.instanceId]: 'step 2/2' });
  });

  // The log lines of a catch block that does not recur after the resume (the
  // call succeeds this time) must leave the tree — the host's generation drop.
  // Two lines on purpose: the first is replaced by 'done' through its (path,
  // seq) key anyway; only the drop removes the second.
  it('a resume drops the lines the re-run never reaches (host wiring of the generation drop)', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: 1 } : undefined) });
    // The resume's recovery ladder asks the engine what became of the failed
    // call; the mock cannot judge, so answer "not delivered" → resend (the
    // mock's second send of 'boom' succeeds).
    engine.judge = async () => ({
      verdict: 'not-delivered',
      evidence: { transcriptFound: true, userRecordCount: 0, assistantInTurn: 0 },
    });
    const row = await hub.create(PROJECT, {
      source: `api.log('start'); const s = await api.session();
        try { await s.prompt('boom'); } catch (e) { api.log('failed once'); api.log('giving up'); throw e; }
        api.log('done'); return 1;`,
    });
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    const logsOf = async () => (await hub.detail(PROJECT, row.instanceId)).trace.flatMap((n) => (n.kind === 'log' ? [n.message] : []));
    expect(await logsOf()).toEqual(['start', 'failed once', 'giving up']);
    await hub.resume(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect(await logsOf()).toEqual(['start', 'done']);
  });

  it('a caught failure that spent automatic resends keeps its count through a resume', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({
      failFor: (p) => (p === 'boom' ? { phase: 'before-accept', times: Infinity } : undefined),
      delayFor: (p) => (p === 'slow' ? 400 : 0),
    });
    const row = await hub.create(PROJECT, {
      source: `const s = await api.session();
        try { await s.prompt('boom'); } catch (e) {}
        await s.prompt('slow'); return 1;`,
    });
    await until(() => (registry.get(PROJECT, row.instanceId)?.runner?.events ?? []).some((e) => e.startsWith('sent main:1')));
    await hub.pause(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'paused');
    const boomOf = async () => (await hub.detail(PROJECT, row.instanceId)).trace.find((n) => n.kind === 'call' && n.prompt === 'boom');
    const before = await boomOf();
    expect(before).toMatchObject({ status: 'failed' });
    const spent = before?.kind === 'call' ? before.resends : -1;
    expect(spent).toBeGreaterThan(0);

    await hub.resume(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect(await boomOf()).toMatchObject({ status: 'failed', outcome: 'cache', resends: spent });
  });

  it('prompt and saveAs refuse non-string arguments with the defined error — the tree survives a restart', { timeout: LONG }, async () => {
    const first = makeHub(undefined, true);
    const row = await first.hub.create(PROJECT, {
      source: `const s = await api.session(); const codes = [];
        try { await s.prompt(42); } catch (e) { codes.push(e.code); }
        try { await s.prompt(); } catch (e) { codes.push(e.code); }
        try { await s.prompt({ toString: 'not a function' }); } catch (e) { codes.push(e.code); }
        try { await s.saveAs(7); } catch (e) { codes.push(e.code); }
        try { await s.saveAs(''); } catch (e) { codes.push(e.code); }
        return codes;`,
    });
    await until(() => stateOf(first.registry, row.instanceId) === 'completed');
    const done = await first.hub.detail(PROJECT, row.instanceId);
    expect(done.finalValue).toEqual(Array(5).fill(SCRIPT_RUNNER_ERRORS.INVALID_STATE));
    first.hub.flushTraces();
    const second = makeHub(undefined, true);
    second.registry.restore(PROJECT, second.ledger);
    const after = await second.hub.detail(PROJECT, row.instanceId);
    expect(after.traceAvailable).toBe(true);
    expect(after.trace).toEqual(done.trace);
  });

  it('a caught refusal of a missing prompt text does not replay over the edit that fixes the call', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: 1 } : undefined) });
    engine.judge = async () => ({
      verdict: 'not-delivered',
      evidence: { transcriptFound: true, userRecordCount: 0, assistantInTurn: 0 },
    });
    const row = await hub.create(PROJECT, {
      source: `const s = await api.session(); let a = 'none';
        try { a = await s.prompt(); } catch (e) { a = e.code; }
        await s.prompt('boom'); return a;`,
    });
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    await hub.resume(PROJECT, row.instanceId, `const s = await api.session(); let a = 'none';
        try { a = await s.prompt('fixed'); } catch (e) { a = e.code; }
        await s.prompt('boom'); return a;`);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const done = await hub.detail(PROJECT, row.instanceId);
    expect(String(done.finalValue)).toContain('fixed'); // the fixed call ran — no replayed refusal
  });

  it('a refusal of a non-string prompt text is never recorded — even an edit to any text runs fresh', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: 1 } : undefined) });
    engine.judge = async () => ({
      verdict: 'not-delivered',
      evidence: { transcriptFound: true, userRecordCount: 0, assistantInTurn: 0 },
    });
    const row = await hub.create(PROJECT, {
      source: `const s = await api.session(); let a = 'none';
        try { a = await s.prompt(); } catch (e) { a = e.code; }
        await s.prompt('boom'); return a;`,
    });
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    const records = () =>
      readFileSync(join(getInstanceDir(PROJECT, row.instanceId, runnerRoot), 'checkpoint.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; code?: string });
    expect(records().filter((r) => r.type === 'call-failed' && r.code === SCRIPT_RUNNER_ERRORS.INVALID_STATE)).toEqual([]);
    // Whatever text an edit puts there — a marker-like one included — is a call of its own.
    await hub.resume(PROJECT, row.instanceId, `const s = await api.session(); let a = 'none';
        try { a = await s.prompt('[non-string prompt: undefined]'); } catch (e) { a = e.code; }
        await s.prompt('boom'); return a;`);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const done = await hub.detail(PROJECT, row.instanceId);
    expect(String(done.finalValue)).not.toBe(SCRIPT_RUNNER_ERRORS.INVALID_STATE);
  });

  // A resume interrupted in the middle of its replay must not cut the tree:
  // nothing is removed until the script ends on its own.
  it('an abort in the middle of a replay keeps every node of the tree', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : p === 'tail' ? 10_000 : 0) });
    const row = await hub.create(PROJECT, {
      source: `const s = await api.session();
        for (let i = 0; i < 300; i++) await s.prompt('p' + i);
        await s.prompt('slow'); await s.prompt('tail'); return 1;`,
    });
    const runner = registry.get(PROJECT, row.instanceId)!.runner!;
    await until(() => engine.callCount > 300);
    await hub.pause(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'paused');
    const callsBefore = (await hub.detail(PROJECT, row.instanceId)).trace.filter((n) => n.kind === 'call').length;
    expect(callsBefore).toBe(301);

    const hitsBefore = runner.events.filter((e) => e.startsWith('cache-hit')).length;
    await hub.resume(PROJECT, row.instanceId);
    // Abort as soon as the replay has started — well before its 301 cached calls are through.
    const startedAt = Date.now();
    while (runner.events.filter((e) => e.startsWith('cache-hit')).length === hitsBefore && Date.now() - startedAt < 10_000) {
      await new Promise((r) => setImmediate(r));
    }
    await hub.abort(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'aborted');
    const after = (await hub.detail(PROJECT, row.instanceId)).trace.filter((n) => n.kind === 'call');
    expect(after).toHaveLength(301);
  });

  // The first statement throwing is a run (the script was invoked); a source
  // that never compiles ran nothing.
  it('a script that throws first records a run; an uncompilable edit keeps the tree; an edit that throws first sweeps it', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const thrower = await hub.create(PROJECT, { source: `throw new Error('bad argument');` });
    await until(() => stateOf(registry, thrower.instanceId) === 'error-paused');
    const first = await hub.detail(PROJECT, thrower.instanceId);
    expect(first.traceAvailable).toBe(true); // it ran — an empty tree, not "never ran"
    expect(first.trace).toEqual([]);

    const row = await hub.create(PROJECT, { source: `api.log('step 1'); const s = await api.session(); await s.prompt('slow'); return 1;` });
    await until(() => (registry.get(PROJECT, row.instanceId)?.runner?.events ?? []).some((e) => e.startsWith('sent main:0')));
    await hub.pause(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'paused');
    const kinds = async () => (await hub.detail(PROJECT, row.instanceId)).trace.map((n) => n.kind);
    expect(await kinds()).toEqual(['log', 'session', 'call']);

    await hub.resume(PROJECT, row.instanceId, `return (;`); // does not compile
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    expect(await kinds()).toEqual(['log', 'session', 'call']);

    await hub.resume(PROJECT, row.instanceId, `throw new Error('first statement');`);
    await until(() => (registry.get(PROJECT, row.instanceId)?.runner?.events ?? []).filter((e) => e.startsWith('script-error')).length === 2);
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    const swept = await hub.detail(PROJECT, row.instanceId);
    expect(swept.trace).toEqual([]);
    expect(swept.traceAvailable).toBe(true);
    expect(swept.instance.lastLog).toBeUndefined();
  });

  it('a detail without the tree reads no tree (the MCP status path)', { timeout: LONG }, async () => {
    const { hub, registry, traceStore } = makeHub();
    const row = await hub.create(PROJECT, { source: `api.log('hi'); return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const nodes = vi.spyOn(traceStore, 'nodes');
    const has = vi.spyOn(traceStore, 'has');
    const lean = await hub.detail(PROJECT, row.instanceId, { withTrace: false });
    expect(nodes).not.toHaveBeenCalled();
    expect(has).not.toHaveBeenCalled();
    expect(lean.trace).toEqual([]);
    expect(lean.instance.lastLog).toBe('hi'); // the in-memory line still rides the row
  });

  it('release-session refuses a session the tree does not hold', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    await expect(hub.releaseSession(PROJECT, row.instanceId, 'foreign')).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      // RU-15.1 v2 verify13 신규-A: the REST reply is worded from this reason.
      refusal: { reason: 'session-not-held' },
    });
  });
});

describe('Task 3.11 — isolation refusal', () => {
  it('creation delivers ISOLATION_UNAVAILABLE and ends the just-created instance; resume delivers it too', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    // A paused instance to resume later, made while isolation still loads.
    const paused = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return 1;` });
    await until(() => engine.callCount > 0);
    await hub.pause(PROJECT, paused.instanceId);
    await until(() => stateOf(registry, paused.instanceId) === 'paused');

    resetScriptIsolationStatusForTests({ isolatedVm: 'isolated-vm-not-installed-54-3' });
    emitted.length = 0;
    await expect(hub.create(PROJECT, { source: `return 1;` })).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE,
    });
    const ended = registry.list(PROJECT).find((d) => d.instanceId !== paused.instanceId)!;
    expect(ended.state).toBe('aborted');
    expect(emitted).toContain(PROJECT);
    expect((await hub.list(PROJECT)).isolation.available).toBe(false);
    await expect(hub.resume(PROJECT, paused.instanceId)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE,
    });
    expect(stateOf(registry, paused.instanceId)).toBe('paused');
  });
});

describe('Deletion (owner decision 2026-10-02 — no automatic retention)', () => {
  function endedTree(id: string, i: number, state: 'completed' | 'aborted' | 'paused' = 'completed'): void {
    new CheckpointStore(PROJECT, id, runnerRoot).init({
      scriptName: null,
      displayName: `ad-hoc #${i + 1}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      state,
      initialSource: 'return 1;',
    });
  }

  it('deletes an ended root with its children and execution tree, and broadcasts', { timeout: LONG }, async () => {
    const { hub, registry, traceStore } = makeHub();
    endedTree('t000', 0);
    endedTree('t001', 1, 'aborted');
    new CheckpointStore(PROJECT, 'kid-of-t000', runnerRoot).init({
      scriptName: 'kid',
      displayName: 'kid #1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, 500)).toISOString(),
      state: 'completed',
      initialSource: 'return 1;',
      parentInstanceId: 't000',
      rootInstanceId: 't000',
      depth: 1,
    });
    registry.restore(PROJECT);
    traceStore.sinkFor(PROJECT, 't000').call({ path: 'main', seq: 0, prompt: 'x', status: 'completed', response: 'y' });
    emitted.length = 0;
    await hub.deleteInstance(PROJECT, 't000');
    expect(existsSync(getInstanceDir(PROJECT, 't000', runnerRoot))).toBe(false);
    expect(existsSync(getInstanceDir(PROJECT, 'kid-of-t000', runnerRoot))).toBe(false);
    expect(existsSync(getInstanceDir(PROJECT, 't001', runnerRoot))).toBe(true);
    expect(traceStore.has(PROJECT, 't000')).toBe(false);
    expect(emitted).toEqual([PROJECT]);
    expect((await hub.list(PROJECT)).instances.map((r) => r.instanceId)).toEqual(['t001']);
    await hub.deleteInstance(PROJECT, 't001');
    expect((await hub.list(PROJECT)).instances).toEqual([]);
  });

  it('refuses an unfinished tree and a child; an unknown id is INSTANCE_NOT_FOUND', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    endedTree('paused-root', 0, 'paused');
    endedTree('done-root', 1);
    new CheckpointStore(PROJECT, 'kid', runnerRoot).init({
      scriptName: 'kid',
      displayName: 'kid #1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 2)).toISOString(),
      state: 'completed',
      initialSource: 'return 1;',
      parentInstanceId: 'done-root',
      rootInstanceId: 'done-root',
      depth: 1,
    });
    registry.restore(PROJECT);
    emitted.length = 0;
    await expect(hub.deleteInstance(PROJECT, 'paused-root')).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      refusal: { reason: 'tree-not-ended' },
    });
    await expect(hub.deleteInstance(PROJECT, 'kid')).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      refusal: { reason: 'child-not-deletable' },
    });
    await expect(hub.deleteInstance(PROJECT, 'ghost')).rejects.toMatchObject({ code: HUB_ERRORS.INSTANCE_NOT_FOUND });
    expect(existsSync(getInstanceDir(PROJECT, 'paused-root', runnerRoot))).toBe(true);
    expect(existsSync(getInstanceDir(PROJECT, 'kid', runnerRoot))).toBe(true);
    expect(emitted).toEqual([]);
  });

  it('RU-15.2 v2 #19: the list marks the ended roots the delete would refuse — and only those', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub();
    endedTree('free', 0);
    endedTree('busy-tree', 1);
    endedTree('holder', 2);
    endedTree('live', 3, 'paused');
    // An ended root whose child has not ended (a member resumed on its own).
    new CheckpointStore(PROJECT, 'busy-kid', runnerRoot).init({
      scriptName: 'kid',
      displayName: 'kid #1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 4)).toISOString(),
      state: 'paused',
      initialSource: 'return 1;',
      parentInstanceId: 'busy-tree',
      rootInstanceId: 'busy-tree',
      depth: 1,
    });
    registry.restore(PROJECT);
    // An ended root still holding a conversation in the ledger.
    ledger.own('s-held', { instanceId: 'holder', memberInstanceId: 'holder', projectSlug: PROJECT, hooks: { pendingRequestId: () => undefined } });
    const marked = (await hub.list(PROJECT)).instances.filter((r) => r.deleteBlocked).map((r) => r.instanceId).sort();
    expect(marked).toEqual(['busy-tree', 'holder']);
    await expect(hub.deleteInstance(PROJECT, 'busy-tree')).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE });
    await expect(hub.deleteInstance(PROJECT, 'holder')).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE });
    // Once the conversation goes, the mark goes with it and the delete lands.
    ledger.release('s-held');
    expect((await hub.list(PROJECT)).instances.find((r) => r.instanceId === 'holder')?.deleteBlocked).toBeUndefined();
    await hub.deleteInstance(PROJECT, 'holder');
    await hub.deleteInstance(PROJECT, 'free');
    expect((await hub.list(PROJECT)).instances.map((r) => r.instanceId).sort()).toEqual(['busy-kid', 'busy-tree', 'live']);
  });

  it('ended trees are never cleaned up on their own — state notifications and a restore only broadcast', { timeout: LONG }, async () => {
    vi.useFakeTimers();
    try {
      const { hub, registry } = makeHub();
      for (let i = 0; i < 60; i++) endedTree(`t${String(i).padStart(3, '0')}`, i);
      registry.restore(PROJECT);
      hub.onProjectRestored(PROJECT);
      hub.onInstanceStateChange(PROJECT);
      vi.advanceTimersByTime(10_000);
      expect(emitted).toEqual([PROJECT, PROJECT]);
      expect(registry.list(PROJECT)).toHaveLength(60);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ISSUE-162 — deleting the project deletes its runner records', () => {
  function stoppedInstance(id: string, i: number, state: 'completed' | 'paused'): void {
    new CheckpointStore(PROJECT, id, runnerRoot).init({
      scriptName: null,
      displayName: `ad-hoc #${i + 1}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      state,
      initialSource: 'return 1;',
    });
  }

  it('stopped instances go from memory, the ledger and the disk — a project re-created at the path starts empty, restart too', { timeout: LONG }, async () => {
    const { hub, registry, ledger, traceStore } = makeHub();
    stoppedInstance('done', 0, 'completed');
    stoppedInstance('held', 1, 'paused');
    registry.restore(PROJECT, ledger);
    ledger.own('s1', { instanceId: 'held', memberInstanceId: 'held', projectSlug: PROJECT, hooks: { pendingRequestId: () => undefined } });
    traceStore.sinkFor(PROJECT, 'done').call({ path: 'main', seq: 0, prompt: 'x', status: 'completed', response: 'y' });
    emitted.length = 0;

    expect(hub.deleteProjectRecords(PROJECT)).toBe(true);

    expect(existsSync(join(runnerRoot, PROJECT))).toBe(false);
    expect(ledger.isOwned('s1')).toBe(false);
    expect(traceStore.has(PROJECT, 'done')).toBe(false);
    expect(emitted).toEqual([PROJECT]);
    expect((await hub.list(PROJECT)).instances).toEqual([]);
    const restarted = new ScriptRunnerRegistry(runnerRoot);
    restarted.restore(PROJECT);
    expect(restarted.list(PROJECT)).toEqual([]);
  });

  it('a live run refuses it and keeps every record', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); return await s.prompt('slow');` });
    await until(() => engine.callCount > 0);
    emitted.length = 0;

    expect(hub.liveRunCount(PROJECT)).toBe(1);
    expect(hub.deleteProjectRecords(PROJECT)).toBe(false);

    expect(existsSync(getInstanceDir(PROJECT, row.instanceId, runnerRoot))).toBe(true);
    expect(registry.list(PROJECT).map((d) => d.instanceId)).toEqual([row.instanceId]);
    expect(emitted).toEqual([]);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect(hub.liveRunCount(PROJECT)).toBe(0);
  });
});

describe('Story 54.5 — instance source, edited resume, tree generation, dry-run args', () => {
  const twoCalls = `const s = await api.session(); const a = await s.prompt('a'); const b = await s.prompt('b'); return [a, b];`;
  const oneCall = `const s = await api.session(); const a = await s.prompt('a'); return [a];`;

  /** An instance error-paused on its SECOND call ('b' fails after acceptance once). */
  async function errorPausedOnB() {
    const made = makeHub({ failFor: (p) => (p === 'b' ? { phase: 'after-accept', times: 1 } : undefined) });
    const row = await made.hub.create(PROJECT, { source: twoCalls });
    await until(() => stateOf(made.registry, row.instanceId) === 'error-paused');
    return { ...made, row };
  }

  it('source: an unedited instance reports its original as current, unmodified; unknown id = INSTANCE_NOT_FOUND', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect(await hub.instanceSource(PROJECT, row.instanceId)).toEqual({
      originalSource: 'return 1;',
      currentSource: 'return 1;',
      modified: false,
      scriptName: null,
    });
    await expect(hub.instanceSource(PROJECT, 'missing')).rejects.toMatchObject({ code: HUB_ERRORS.INSTANCE_NOT_FOUND });
  });

  it('Story 61.8: instanceCeiling reads the recorded ceiling and run level; none recorded = empty; unknown id = INSTANCE_NOT_FOUND', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const capped = await hub.create(PROJECT, { source: `return 1;`, permissionModeCeiling: 'auto', runLevel: 'bypassPermissions' });
    const plain = await hub.create(PROJECT, { source: `return 2;` });
    await until(() => stateOf(registry, capped.instanceId) === 'completed' && stateOf(registry, plain.instanceId) === 'completed');
    expect(await hub.instanceCeiling(PROJECT, capped.instanceId)).toEqual({ permissionModeCeiling: 'auto', runLevel: 'bypassPermissions' });
    expect(await hub.instanceCeiling(PROJECT, plain.instanceId)).toEqual({});
    await expect(hub.instanceCeiling(PROJECT, 'missing')).rejects.toMatchObject({ code: HUB_ERRORS.INSTANCE_NOT_FOUND });
  });

  it('source: an unreadable meta is an error, never reported as unmodified', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    writeFileSync(join(getInstanceDir(PROJECT, row.instanceId, runnerRoot), 'meta.json'), '{torn', 'utf8');
    await expect(hub.instanceSource(PROJECT, row.instanceId)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT,
    });
  });

  it('edited resume runs the new source, the source read turns modified, and the dropped call leaves the tree', { timeout: LONG }, async () => {
    const { hub, registry, row } = await errorPausedOnB();
    const before = (await hub.detail(PROJECT, row.instanceId)).trace;
    expect(before.some((n) => n.kind === 'call' && n.prompt === 'b')).toBe(true);

    await hub.resume(PROJECT, row.instanceId, oneCall);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const detail = await hub.detail(PROJECT, row.instanceId);
    expect(detail.finalValue).toEqual(['r(a)#1']);
    // New generation: the replay refilled the SAME sink's tree; 'b' is gone.
    const calls = detail.trace.filter((n) => n.kind === 'call');
    expect(calls.map((c) => c.kind === 'call' && [c.prompt, c.outcome])).toEqual([['a', 'cache']]);
    expect(detail.traceAvailable).toBe(true);

    expect(await hub.instanceSource(PROJECT, row.instanceId)).toMatchObject({
      originalSource: twoCalls,
      currentSource: oneCall,
      modified: true,
    });
  });

  it('a no-arg resume rebuilds the tree through the replay — the calls are all there, the first as cache', { timeout: LONG }, async () => {
    const { hub, registry, engine } = makeHub({ delayFor: (p) => (p === 'a' ? 400 : 0) });
    const row = await hub.create(PROJECT, { source: twoCalls });
    await until(() => engine.callCount > 0);
    await hub.pause(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'paused');
    await hub.resume(PROJECT, row.instanceId);
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const calls = (await hub.detail(PROJECT, row.instanceId)).trace.filter((n) => n.kind === 'call');
    expect(calls.map((c) => c.kind === 'call' && c.prompt)).toEqual(['a', 'b']);
    expect(calls.map((c) => c.kind === 'call' && c.outcome)).toEqual(['cache', 'fresh']);
  });

  it('an edited resume outside paused / error-paused is INVALID_STATE before the runner is asked', { timeout: LONG }, async () => {
    // running
    const slow = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const running = await slow.hub.create(PROJECT, { source: `const s = await api.session(); return await s.prompt('slow');` });
    await until(() => slow.engine.callCount > 0);
    const runner = slow.registry.get(PROJECT, running.instanceId)!.runner!;
    const resumeSpy = vi.spyOn(runner, 'resume');
    const treeBefore = slow.traceStore.nodes(PROJECT, running.instanceId);
    await expect(slow.hub.resume(PROJECT, running.instanceId, 'return 2;')).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      refusal: { reason: 'edited-resume-not-stopped', state: 'running' },
    });
    expect(resumeSpy).not.toHaveBeenCalled();
    expect(slow.traceStore.nodes(PROJECT, running.instanceId)).toEqual(treeBefore);
    await until(() => stateOf(slow.registry, running.instanceId) === 'completed');
    // completed
    await expect(slow.hub.resume(PROJECT, running.instanceId, 'return 2;')).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
    });
    expect(resumeSpy).not.toHaveBeenCalled();

    // awaiting-children — the runner would ignore the source; the hub refuses.
    const tree = makeHub({ delayFor: (p) => (p === 'kid-slow' ? 1_500 : 0) });
    tree.registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('kid-slow');` : undefined),
    }));
    const parent = await tree.hub.create(PROJECT, { source: `api.run('kid', null); return 'body-done';` });
    await until(() => stateOf(tree.registry, parent.instanceId) === 'awaiting-children');
    const parentRunner = tree.registry.get(PROJECT, parent.instanceId)!.runner!;
    const parentResume = vi.spyOn(parentRunner, 'resume');
    await expect(tree.hub.resume(PROJECT, parent.instanceId, 'return 3;')).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
    });
    expect(parentResume).not.toHaveBeenCalled();
    await until(() => stateOf(tree.registry, parent.instanceId) === 'completed');
  });

  it('dry run: args reach api.args; saved-script args are declaration-checked; ad-hoc args must be an object', { timeout: LONG }, async () => {
    const { hub } = makeHub();
    putScript('greet', `/* @hammoc-params {"who":{"type":"string","required":true},"n":{"type":"number","default":2}} */\nreturn api.args;`);
    expect((await hub.dryRun(PROJECT, { scriptName: 'greet', args: { who: 'kim' } })).outcome).toEqual({
      status: 'completed',
      value: { who: 'kim', n: 2 },
    });
    await expect(hub.dryRun(PROJECT, { scriptName: 'greet', args: {} })).rejects.toMatchObject({ code: HUB_ERRORS.INVALID_ARGS });
    expect((await hub.dryRun(PROJECT, { source: 'return api.args;', args: { x: 1 } })).outcome).toEqual({
      status: 'completed',
      value: { x: 1 },
    });
    expect((await hub.dryRun(PROJECT, { source: 'return api.args;' })).outcome).toEqual({ status: 'completed', value: null });
    for (const bad of [[1], 'text', 3, null]) {
      await expect(hub.dryRun(PROJECT, { source: 'return 1;', args: bad })).rejects.toMatchObject({ code: HUB_ERRORS.INVALID_ARGS });
    }
  });

  it('create: ad-hoc args must be a JSON object (refused before any instance exists)', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    await expect(hub.create(PROJECT, { source: 'return 1;', args: [1, 2] })).rejects.toMatchObject({ code: HUB_ERRORS.INVALID_ARGS });
    expect(registry.list(PROJECT)).toHaveLength(0);
  });

  it('create: a label names the unsaved run (trimmed); blank, overlong or multi-line labels are refused before any instance exists', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    // RU-15.1 v2 verify13 신규-A: each refusal names its reason for the REST wording.
    for (const [label, details] of [
      ['   ', { reason: 'label-empty' }],
      ['x'.repeat(RUNNER_LABEL_MAX_LENGTH + 1), { reason: 'label-too-long', max: RUNNER_LABEL_MAX_LENGTH }],
      ['two\nlines', { reason: 'label-multiline' }],
    ] as const) {
      await expect(hub.create(PROJECT, { source: 'return 1;', label })).rejects.toMatchObject({ code: HUB_ERRORS.INVALID_LABEL, details });
    }
    expect(registry.list(PROJECT)).toHaveLength(0);
    const row = await hub.create(PROJECT, { source: 'return 1;', label: '  bmad-auto ' });
    expect(row.displayName).toBe('bmad-auto #1');
    expect(row.scriptName).toBeNull();
    await until(() => stateOf(registry, row.instanceId) === 'completed');
  });

  // RU-14 13th pass #2: an edited resume's run sweeps what it never reached, and the resume's
  // replay refills it. The replay re-emits cached PROMPTS, but a replayed
  // child (child-result-replayed) and a replayed name save
  // (session-saved-as-replayed) used to emit nothing — so a kept prefix's
  // child and saved nodes vanished from the tree permanently. They must survive.
  it('edited resume keeps replayed child and saved-name nodes in the tree (13th pass #2)', { timeout: LONG }, async () => {
    const made = makeHub({ failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: 1 } : undefined) });
    made.registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('kid-hi');` : undefined),
    }));
    const prefix = `const s = await api.session(); await s.prompt('p1'); await s.saveAs('keep'); await api.run('kid', null);`;
    const row = await made.hub.create(PROJECT, { source: `${prefix} await s.prompt('boom'); return 'v1';` });
    await until(() => stateOf(made.registry, row.instanceId) === 'error-paused');
    const before = (await made.hub.detail(PROJECT, row.instanceId)).trace;
    expect(before.some((n) => n.kind === 'child')).toBe(true);
    expect(before.some((n) => n.kind === 'session-saved')).toBe(true);

    // Edited resume: drop the failing tail, keep the child + saveAs prefix.
    await made.hub.resume(PROJECT, row.instanceId, `${prefix} return 'v2';`);
    await until(() => stateOf(made.registry, row.instanceId) === 'completed');
    const after = (await made.hub.detail(PROJECT, row.instanceId)).trace;
    expect(after.some((n) => n.kind === 'child')).toBe(true);
    expect(after.some((n) => n.kind === 'session-saved' && n.name === 'keep')).toBe(true);
    expect(after.some((n) => n.kind === 'call' && n.prompt === 'boom')).toBe(false);
  });

});

describe('RU-15 remediation', () => {
  it('#10: a malformed declaration still enforces the JSON-object args shape (SM Decision 10)', async () => {
    const { hub } = makeHub();
    putScript('broken', '/* @hammoc-params { oops } */\nreturn api.args;');
    await expect(hub.create(PROJECT, { scriptName: 'broken', args: [1] })).rejects.toMatchObject({
      code: HUB_ERRORS.INVALID_ARGS,
    });
    await expect(hub.dryRun(PROJECT, { scriptName: 'broken', args: 5 })).rejects.toMatchObject({
      code: HUB_ERRORS.INVALID_ARGS,
    });
    // An object passes with no declaration validation, as before.
    const preview = await hub.dryRun(PROJECT, { scriptName: 'broken', args: { a: 1 } });
    expect(preview.outcome.status).toBe('completed');
  });

  it('2nd pass #3: a dry-run trace carries the same bounded previews as the live trace', async () => {
    const { hub } = makeHub();
    const long = 'x'.repeat(2_500);
    const preview = await hub.dryRun(PROJECT, { source: `const s = await api.session(); await s.prompt('${'x'.repeat(2_500)}'); return 1;` });
    const call = preview.trace.find((n) => n.kind === 'call');
    if (call?.kind !== 'call') throw new Error('no call node');
    expect(call.prompt).toHaveLength(2_000);
    expect(call.promptTruncated).toBe(true);
    expect(long).toHaveLength(2_500); // the source really carried more
  });

  it('2회차 #4 (+검증): single-instance reads never build the full list — detail included (children via childrenOf)', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: 'return 1;' });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    const listSpy = vi.spyOn(registry, 'list');
    const detail = await hub.detail(PROJECT, row.instanceId);
    expect(detail.instance.instanceId).toBe(row.instanceId);
    // Verify follow-up: the children scan filters on the parent link FIRST
    // (registry.childrenOf), so the detail poll no longer pays one meta read
    // per unrelated instance — the full list is not built at all.
    expect(listSpy).not.toHaveBeenCalled();
    await hub.instanceSource(PROJECT, row.instanceId);
    expect(listSpy).not.toHaveBeenCalled();
    // The single-row read carries the LIVE runner state, like the list did.
    expect(registry.describe(PROJECT, row.instanceId)?.state).toBe('completed');
    expect(registry.describe(PROJECT, 'ghost')).toBeUndefined();
    expect(registry.childrenOf(PROJECT, row.instanceId)).toEqual([]);
  });
});

describe('Progress push (2026-10-02 — replaces the live 3 s poll)', () => {
  const progressed: string[] = [];
  beforeEach(() => {
    progressed.length = 0;
    setRunnerInstanceProgressEmitter((slug, id) => progressed.push(`${slug}/${id}`));
  });
  afterEach(() => setRunnerInstanceProgressEmitter(undefined));

  it('a conversation activity change updates its owning task and every ancestor', () => {
    const { hub, registry, ledger, engine } = makeHub();
    const root = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    const child = registry.create({
      projectSlug: PROJECT, source: 'return 1;', engine,
      parent: { parentInstanceId: root.descriptor.instanceId, rootInstanceId: root.descriptor.instanceId, depth: 1 },
    });
    const leaf = registry.create({
      projectSlug: PROJECT, source: 'return 1;', engine,
      parent: { parentInstanceId: child.descriptor.instanceId, rootInstanceId: root.descriptor.instanceId, depth: 2 },
    });
    ledger.own('conversation', {
      projectSlug: PROJECT, instanceId: root.descriptor.instanceId, memberInstanceId: leaf.descriptor.instanceId,
      hooks: { pendingRequestId: () => undefined },
    });
    hub.notifySessionChange('conversation');
    expect(progressed).toEqual([
      `${PROJECT}/${leaf.descriptor.instanceId}`,
      `${PROJECT}/${child.descriptor.instanceId}`,
      `${PROJECT}/${root.descriptor.instanceId}`,
    ]);
    hub.notifySessionChange('unowned');
    expect(progressed).toHaveLength(3);
    hub.disposeTimers();
  });

  it('sends the first change at once and collapses a burst into one trailing send per window, per instance', () => {
    vi.useFakeTimers();
    try {
      const { hub } = makeHub();
      hub.notifyProgress(PROJECT, 'a');
      hub.notifyProgress(PROJECT, 'a');
      hub.notifyProgress(PROJECT, 'a');
      hub.notifyProgress(PROJECT, 'b');
      expect(progressed).toEqual([`${PROJECT}/a`, `${PROJECT}/b`]);
      vi.advanceTimersByTime(RUNNER_PROGRESS_THROTTLE_MS);
      expect(progressed).toEqual([`${PROJECT}/a`, `${PROJECT}/b`, `${PROJECT}/a`]);
      // Quiet from here: one more window passes with nothing to send.
      vi.advanceTimersByTime(RUNNER_PROGRESS_THROTTLE_MS * 3);
      expect(progressed).toHaveLength(3);
      // After the quiet window, the next change goes out at once again.
      hub.notifyProgress(PROJECT, 'a');
      expect(progressed).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a running instance pushes progress for its tree and log changes', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const row = await hub.create(PROJECT, { source: `api.log('step 1'); const s = await api.session(); return await s.prompt('hi');` });
    await until(() => stateOf(registry, row.instanceId) === 'completed');
    expect(progressed).toContain(`${PROJECT}/${row.instanceId}`);
  });
});

describe('BS-34 — session-list runner groups', () => {
  function endedRoot(id: string, i: number, displayName: string): void {
    new CheckpointStore(PROJECT, id, runnerRoot).init({
      scriptName: null,
      displayName,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      state: 'completed',
      initialSource: 'return 1;',
    });
  }

  it('groups a session under its tree root: live hold first, else the recorded trace — and a child task counts for its root', () => {
    const { hub, registry, ledger, traceStore, engine } = makeHub();
    const root = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    const child = registry.create({
      projectSlug: PROJECT, source: 'return 1;', engine, scriptName: 'review',
      parent: { parentInstanceId: root.descriptor.instanceId, rootInstanceId: root.descriptor.instanceId, depth: 1 },
    });
    const other = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    traceStore.sinkFor(PROJECT, child.descriptor.instanceId).session({ path: 'main', seq: 0, action: 'created', sessionId: 'recorded' });
    const rootGroup = { kind: 'runner', id: root.descriptor.instanceId, label: root.descriptor.displayName };
    expect(hub.sessionGroupOf(PROJECT, 'recorded')).toEqual(rootGroup);
    expect(hub.sessionGroupOf(PROJECT, 'plain')).toBeUndefined();

    // Held now by another tree: the live ledger wins over the record.
    ledger.own('recorded', { projectSlug: PROJECT, instanceId: other.descriptor.instanceId, hooks: { pendingRequestId: () => undefined } });
    expect(hub.sessionGroupOf(PROJECT, 'recorded')?.id).toBe(other.descriptor.instanceId);
    // Released: back to the tree that recorded it (membership outlives the hold).
    ledger.release('recorded');
    expect(hub.sessionGroupOf(PROJECT, 'recorded')).toEqual(rootGroup);
    // A hold in another project does not regroup this project's session.
    ledger.own('recorded', { projectSlug: 'elsewhere', instanceId: other.descriptor.instanceId, hooks: { pendingRequestId: () => undefined } });
    expect(hub.sessionGroupOf(PROJECT, 'recorded')).toEqual(rootGroup);
    hub.disposeTimers();
  });

  it('a session node added after the index was built joins at once; the later instance wins a reused session', () => {
    const { hub, registry, traceStore, engine } = makeHub();
    const first = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    traceStore.sinkFor(PROJECT, first.descriptor.instanceId).session({ path: 'main', seq: 0, action: 'created', sessionId: 's1' });
    expect(hub.sessionGroupOf(PROJECT, 's1')?.id).toBe(first.descriptor.instanceId);
    expect(hub.sessionGroupOf(PROJECT, 's2')).toBeUndefined();
    traceStore.sinkFor(PROJECT, first.descriptor.instanceId).session({ path: 'main', seq: 1, action: 'created', sessionId: 's2' });
    expect(hub.sessionGroupOf(PROJECT, 's2')?.id).toBe(first.descriptor.instanceId);
    const second = registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    traceStore.sinkFor(PROJECT, second.descriptor.instanceId).session({ path: 'main', seq: 0, action: 'loaded', sessionId: 's1' });
    expect(hub.sessionGroupOf(PROJECT, 's1')?.id).toBe(second.descriptor.instanceId);
    hub.disposeTimers();
  });

  it('reads ended trees from their snapshots after a restart, and deleting the tree ungroups its sessions', { timeout: LONG }, async () => {
    const first = makeHub(undefined, true);
    endedRoot('done', 0, 'Story batch #1');
    first.registry.restore(PROJECT);
    first.traceStore.sinkFor(PROJECT, 'done').session({ path: 'main', seq: 0, action: 'created', sessionId: 'kept' });
    first.traceStore.flush();
    first.hub.disposeTimers();

    const restarted = makeHub(undefined, true);
    restarted.registry.restore(PROJECT);
    restarted.hub.onProjectRestored(PROJECT);
    expect(restarted.hub.sessionGroupOf(PROJECT, 'kept')).toEqual({ kind: 'runner', id: 'done', label: 'Story batch #1' });
    await restarted.hub.deleteInstance(PROJECT, 'done');
    expect(restarted.hub.sessionGroupOf(PROJECT, 'kept')).toBeUndefined();
    restarted.hub.disposeTimers();
  });
});

describe('Error stops of every project in one list (hammoc_runner_error_stops)', () => {
  const OTHER = 'other-project';

  function errorPausedOnDisk(projectSlug: string, id: string, displayName: string, stateReason: string): void {
    new CheckpointStore(projectSlug, id, runnerRoot).init({
      scriptName: null,
      displayName,
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      state: 'error-paused',
      stateReason,
      initialSource: 'return 1;',
    });
  }

  it('lists the error stops of every project, newest first, with the stop identity and its booked auto-resume', { timeout: LONG }, async () => {
    const otherRoot = mkdtempSync(join(tmpdir(), 'hs-hub-other-'));
    try {
      const registry = new ScriptRunnerRegistry(runnerRoot);
      const engine = new MockScriptEngine();
      const hub = new ScriptRunnerHubService({
        registry,
        ledger: new SessionOwnershipLedger(),
        traceStore: new RunnerTraceStore({}),
        resolveProjectRoot: async (slug) => (slug === PROJECT ? projectRoot : slug === OTHER ? otherRoot : undefined),
        makeEngine: () => engine,
        listRestoreFailures: () => [],
        rootOverride: runnerRoot,
      });
      hub.install();
      // Recorded before this process started: one in another project, one in
      // a project that no longer resolves (its runner tab cannot open).
      errorPausedOnDisk(OTHER, 'old-stop', 'nightly #1', 'interrupted by process exit');
      errorPausedOnDisk('gone-project', 'orphan', 'ad-hoc #1', 'interrupted by process exit');
      registry.restore(OTHER);
      registry.restore('gone-project');
      await new Promise((r) => setTimeout(r, 20)); // the live stop lands strictly later

      const failing = await hub.create(PROJECT, { source: `throw new Error('bad step');` });
      const fine = await hub.create(PROJECT, { source: `return 1;` });
      await until(() => stateOf(registry, failing.instanceId) === 'error-paused' && stateOf(registry, fine.instanceId) === 'completed');
      const episode = runnerInstanceEpisode(PROJECT, failing.instanceId, runnerRoot)!;
      setRunnerAutoResumeReader(async (slug) =>
        slug === PROJECT ? [{ id: 'sched-1', instanceId: failing.instanceId, fireAt: 1_900_000_000_000, episode }] : [],
      );

      const stops = await hub.listErrorStops();
      expect(stops.map((s) => s.instanceId)).toEqual([failing.instanceId, 'old-stop']);
      expect(stops[0]).toEqual({
        projectSlug: PROJECT,
        projectName: basename(projectRoot),
        instanceId: failing.instanceId,
        displayName: failing.displayName,
        stateReason: expect.stringContaining('bad step'),
        stoppedAt: episode,
        autoResume: { scheduleId: 'sched-1', fireAt: 1_900_000_000_000 },
      });
      expect(stops[1]).toEqual({
        projectSlug: OTHER,
        projectName: basename(otherRoot),
        instanceId: 'old-stop',
        displayName: 'nightly #1',
        stateReason: 'interrupted by process exit',
        stoppedAt: runnerInstanceEpisode(OTHER, 'old-stop', runnerRoot),
      });
      hub.disposeTimers();
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  it('a resumed stop leaves the list, and failing again is a NEW stop with a later stoppedAt', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const row = await hub.create(PROJECT, { source: `throw new Error('same error');` });
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    const [first] = await hub.listErrorStops();
    expect(first.instanceId).toBe(row.instanceId);

    await new Promise((r) => setTimeout(r, 20));
    await hub.resume(PROJECT, row.instanceId, `const s = await api.session(); await s.prompt('slow'); throw new Error('same error');`);
    await until(() => stateOf(registry, row.instanceId) === 'running');
    expect(await hub.listErrorStops()).toEqual([]);

    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    const [again] = await hub.listErrorStops();
    expect(again.stateReason).toBe(first.stateReason);
    expect(again.stoppedAt!).toBeGreaterThan(first.stoppedAt!);
    hub.disposeTimers();
  });
});

describe("2026-10-21 — the rows' stop / end times and Hami's runs page", () => {
  it('a row carries when its stop began and when it ended', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    const failing = await hub.create(PROJECT, { source: `throw new Error('bad step');` });
    const fine = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => stateOf(registry, failing.instanceId) === 'error-paused' && stateOf(registry, fine.instanceId) === 'completed');
    const rows = new Map((await hub.list(PROJECT)).instances.map((r) => [r.instanceId, r]));
    expect(Number.isFinite(Date.parse(rows.get(failing.instanceId)!.stoppedAt!))).toBe(true);
    expect(rows.get(failing.instanceId)).not.toHaveProperty('endedAt');
    expect(Number.isFinite(Date.parse(rows.get(fine.instanceId)!.endedAt!))).toBe(true);
    expect(rows.get(fine.instanceId)).not.toHaveProperty('stoppedAt');
    hub.disposeTimers();
  });

  it('lists every project in three groups, rows decorated like the runner tab and named by their run', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'slow' ? 60_000 : 0) });
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? `throw new Error('child broke');` : undefined) }));
    const running = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return 1;` });
    const failing = await hub.create(PROJECT, { source: `throw new Error('bad step');` });
    const parent = await hub.create(PROJECT, { source: `await api.run('kid', {}); return 1;` });
    const done = await hub.create(PROJECT, { source: `return 1;` });
    await until(() => {
      const child = registry.list(PROJECT).find((d) => d.parentInstanceId === parent.instanceId);
      return (
        stateOf(registry, failing.instanceId) === 'error-paused' &&
        stateOf(registry, done.instanceId) === 'completed' &&
        child?.state === 'error-paused' &&
        stateOf(registry, running.instanceId) === 'running'
      );
    });
    const child = registry.list(PROJECT).find((d) => d.parentInstanceId === parent.instanceId)!;
    const episode = runnerInstanceEpisode(PROJECT, failing.instanceId, runnerRoot)!;
    setRunnerAutoResumeReader(async (slug) =>
      slug === PROJECT ? [{ id: 'sched-1', instanceId: failing.instanceId, fireAt: 1_900_000_000_000, episode }] : [],
    );

    const runs = await hub.listRuns();
    // The parent blocked in `await api.run` still reads as running — its row
    // names the stop it has, which is listed under stopped.
    expect(runs.running.map((r) => r.instanceId).sort()).toEqual([parent.instanceId, running.instanceId].sort());
    expect(runs.running.find((r) => r.instanceId === parent.instanceId)!.stoppedMembers).toBe(1);
    expect(runs.running.find((r) => r.instanceId === running.instanceId)).not.toHaveProperty('stoppedMembers');
    expect(runs.stopped.map((r) => r.instanceId).sort()).toEqual([failing.instanceId, child.instanceId].sort());
    expect(runs.ended.map((r) => r.instanceId)).toEqual([done.instanceId]);
    expect(runs.endedOmitted).toBe(0);
    const failingRow = runs.stopped.find((r) => r.instanceId === failing.instanceId)!;
    expect(failingRow).toMatchObject({ projectSlug: PROJECT, state: 'error-paused', autoResume: { scheduleId: 'sched-1', fireAt: 1_900_000_000_000 } });
    expect(failingRow).not.toHaveProperty('rootDisplayName');
    expect(runs.stopped.find((r) => r.instanceId === child.instanceId)).toMatchObject({
      projectSlug: PROJECT,
      rootDisplayName: parent.displayName,
      stateReason: expect.stringContaining('child broke'),
    });
    expect(hub.countRuns()).toEqual({ running: 2, paused: 0, errors: 2 });
    await hub.abort(PROJECT, running.instanceId);
    hub.disposeTimers();
  });

  it('a script a conversation run started is a run of its own — listed and named under the script, not the conversation run (SR-B v2 #24)', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `await api.run('grand', {}); return 1;` : n === 'grand' ? `throw new Error('grand broke');` : undefined),
    }));
    const talk = await hub.create(PROJECT, { source: `await api.run('kid', {}); return 1;`, conversationRun: true });
    const kidOf = () => registry.list(PROJECT).find((d) => d.parentInstanceId === talk.instanceId);
    const grandOf = () => registry.list(PROJECT).find((d) => kidOf() !== undefined && d.parentInstanceId === kidOf()!.instanceId);
    await until(() => grandOf()?.state === 'error-paused');
    const kid = kidOf()!;
    const grand = grandOf()!;

    const runs = await hub.listRuns();
    expect(runs.stopped.map((r) => r.instanceId)).toEqual([grand.instanceId]);
    expect(runs.stopped[0]).toMatchObject({ rootDisplayName: kid.displayName, stateReason: expect.stringContaining('grand broke') });
    expect(runs.running.map((r) => r.instanceId)).toEqual([kid.instanceId]);
    expect(runs.running[0]).toMatchObject({ stoppedMembers: 1 });
    expect(runs.running[0]).not.toHaveProperty('rootDisplayName');
    expect(hub.countRuns()).toEqual({ running: 1, paused: 0, errors: 1 });
    await hub.abort(PROJECT, talk.instanceId);
    hub.disposeTimers();
  });
});

describe("run level of a person's launch", () => {
  it("takes the pick, else the project's setting when it already is Auto / Bypass, else asks (RUN_LEVEL_REQUIRED + the mode)", async () => {
    const { projectService } = await import('../projectService.js');
    const spy = vi.spyOn(projectService, 'getEffectivePermissionMode');
    try {
      const { hub } = makeHub();
      spy.mockResolvedValue('default');
      expect(await hub.resolveLaunchRunLevel(PROJECT, 'bypassPermissions')).toBe('bypassPermissions');
      await expect(hub.resolveLaunchRunLevel(PROJECT)).rejects.toMatchObject({
        code: HUB_ERRORS.RUN_LEVEL_REQUIRED,
        details: { effectivePermissionMode: 'default' },
      });
      expect(spy).toHaveBeenCalledWith(projectRoot);
      spy.mockResolvedValue('auto');
      expect(await hub.resolveLaunchRunLevel(PROJECT)).toBe('auto');
      spy.mockResolvedValue('bypassPermissions');
      expect(await hub.resolveLaunchRunLevel(PROJECT)).toBe('bypassPermissions');
    } finally {
      spy.mockRestore();
    }
  });

  it('a launched run records its level in meta', async () => {
    const { hub } = makeHub();
    const row = await hub.create(PROJECT, { source: 'return 1;', runLevel: 'auto', permissionModeCeiling: 'auto' });
    expect(new CheckpointStore(PROJECT, row.instanceId, runnerRoot).readMeta()?.runLevel).toBe('auto');
  });
});

describe('Story 59.1 — interjections through the hub', () => {
  const runnerOf = (registry: ScriptRunnerRegistry, id: string) => registry.get(PROJECT, id)!.runner!;
  const sessionOf = (store: CheckpointStore) =>
    (store.load().find((r) => r.type === 'session-created') as { sessionId: string }).sessionId;

  it('routes to the member driving the conversation — it alone stops and is held, not its parent or sibling', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub({ delayFor: (p) => (p.startsWith('hold') ? 60_000 : 0) });
    registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' || n === 'sib' ? `const s = await api.session(); return await s.prompt('hold-${n}');` : undefined),
    }));
    const root = await hub.create(PROJECT, { source: `return await api.parallel([() => api.run('kid', {}), () => api.run('sib', {})]);` });
    await until(() => registry.list(PROJECT).filter((d) => d.parentInstanceId === root.instanceId).length === 2);
    const idOf = (name: string) => registry.list(PROJECT).find((d) => d.scriptName === name)!.instanceId;
    const [kidId, sibId] = [idOf('kid'), idOf('sib')];
    const kidStore = new CheckpointStore(PROJECT, kidId, runnerRoot);
    await until(() => kidStore.load().some((r) => r.type === 'sent'));
    const kidSid = sessionOf(kidStore);
    expect(ledger.ownerOf(kidSid)).toMatchObject({ instanceId: root.instanceId, memberInstanceId: kidId });
    emitted.length = 0;

    expect(await hub.recordInterjection(kidSid, 'c1')).toMatchObject({
      status: 'recorded',
      steps: [{ path: 'main', seq: 0, record: 'interjected-step' }],
    });
    expect(runnerOf(registry, kidId).pausePending).toBe(true);
    expect(runnerOf(registry, sibId).pausePending).toBe(false);
    expect(runnerOf(registry, root.instanceId).pausePending).toBe(false);
    expect(hub.interjectionHeld(PROJECT, kidId)).toBe(true);
    expect(hub.interjectionHeld(PROJECT, root.instanceId)).toBe(false);
    expect(emitted).toContain(PROJECT);
    expect(await hub.recordInterjection('no-runner-holds-this', 'c2')).toEqual({ status: 'not-interjection' });
    await hub.abort(PROJECT, root.instanceId);
  });

  it('a resume names the held members it left stopped; the auto-resume refuses a held target; a person lifts the hold', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'kid-work' ? 500 : 0) });
    registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('kid-work');` : undefined),
    }));
    const root = await hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    const kidStore = new CheckpointStore(PROJECT, kid.instanceId, runnerRoot);
    await until(() => kidStore.load().some((r) => r.type === 'sent'));
    await hub.recordInterjection(sessionOf(kidStore), 'c1');
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, root.instanceId) === 'paused' && stateOf(registry, kid.instanceId) === 'paused');
    // Story 64.2: a person lifting the hold is announced (the confirmation cards close on it).
    const released: string[] = [];
    setRunnerInterjectionReleaseListener((_slug, id) => released.push(id));

    // Story 64.1: the refusal says why (only the sender knows the fix is done — not a
    // permission matter) and where a person resumes it.
    const heldRefusal = /only the person who sent it knows[\s\S]*not about permission level[\s\S]*runner screen/;
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      message: expect.stringMatching(heldRefusal),
    });
    expect(stateOf(registry, kid.instanceId)).toBe('paused');
    // Story 61.8: an agent's resume (a Hammoc tool) is refused the same way and leaves the hold.
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'agent' })).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      message: expect.stringMatching(/runner screen[\s\S]*Tell the person so\.$/),
    });
    expect(hub.interjectionHeld(PROJECT, kid.instanceId)).toBe(true);
    // A restarted server has nothing attached yet — the hold is read from the checkpoint.
    expect(makeHub().hub.interjectionHeld(PROJECT, kid.instanceId)).toBe(true);

    // The root's resume reattaches the run() child only when its replay gets
    // there — the list is the hub's, walked at resume time.
    const resumed = await hub.resumeDetailed(PROJECT, root.instanceId);
    // Story 59.3: each skipped member carries what holds it.
    expect(resumed.skippedHeld).toEqual([{
      instanceId: kid.instanceId,
      displayName: kid.displayName,
      interjection: expect.objectContaining({ by: 'person', via: 'queued' }),
    }]);
    await until(() => runnerOf(registry, root.instanceId).events.includes(`resume-skipped-interjection-hold ${kid.instanceId}`));
    expect(stateOf(registry, kid.instanceId)).toBe('paused');

    expect(released).not.toContain(kid.instanceId); // refusals and a parent's resume lift nothing
    await hub.resume(PROJECT, kid.instanceId);
    expect(hub.interjectionHeld(PROJECT, kid.instanceId)).toBe(false);
    expect(released).toContain(kid.instanceId);
    setRunnerInterjectionReleaseListener(undefined);
    await hub.abort(PROJECT, root.instanceId);
  });
});

describe('Story 59.2 — dropped interjections and the held row', () => {
  const runnerOf = (registry: ScriptRunnerRegistry, id: string) => registry.get(PROJECT, id)!.runner!;
  const sessionOf = (store: CheckpointStore) =>
    (store.load().find((r) => r.type === 'session-created') as { sessionId: string }).sessionId;
  const kidTree = async (delayMs: number, extra?: Parameters<typeof makeHub>[0]) => {
    const made = makeHub({ delayFor: (p) => (p === 'kid-work' ? delayMs : 0), ...extra });
    made.registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('kid-work');` : undefined),
    }));
    const root = await made.hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => made.registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = made.registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    const kidStore = new CheckpointStore(PROJECT, kid.instanceId, runnerRoot);
    await until(() => kidStore.load().some((r) => r.type === 'sent'));
    return { ...made, root, kid, kidSid: sessionOf(kidStore) };
  };

  it("a dropped steer's cause leaves the member that drives the conversation — the only cause, so it resumes itself", { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(600);
    await hub.recordInterjection(kidSid, 'steer-1');
    expect(runnerOf(registry, kid.instanceId).pausePending).toBe(true);
    expect((await hub.detail(PROJECT, kid.instanceId)).instance.interjectionHeld).toBe(true);

    const released: string[] = [];
    setRunnerInterjectionReleaseListener((_slug, id) => released.push(id));
    hub.dropInterjection(kidSid, 'steer-1');
    setRunnerInterjectionReleaseListener(undefined);
    // Story 64.2: the hold switched off by its withdrawn causes is announced too.
    expect(released).toEqual([kid.instanceId]);
    const kidRunner = runnerOf(registry, kid.instanceId);
    expect(kidRunner.resumeQueued).toBe(true);
    expect(kidRunner.interjectionHeld).toBe(false);
    await until(() => kidRunner.events.includes('resume-after-pending-pause'));
    expect((await hub.detail(PROJECT, kid.instanceId)).instance.interjectionHeld).toBeUndefined();
    hub.dropInterjection('no-runner-holds-this', 'x'); // a conversation no run holds: nothing to do
    await hub.abort(PROJECT, root.instanceId);
  });

  it("a person's pause outlives the dropped steer", { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(600);
    await hub.recordInterjection(kidSid, 'steer-1');
    await hub.pause(PROJECT, kid.instanceId);
    hub.dropInterjection(kidSid, 'steer-1');
    expect(runnerOf(registry, kid.instanceId).resumeQueued).toBe(false);
    await until(() => stateOf(registry, kid.instanceId) === 'paused');
    await new Promise((r) => setTimeout(r, 200));
    expect(stateOf(registry, kid.instanceId)).toBe('paused');
    await hub.abort(PROJECT, root.instanceId);
  });

  it('the row carries interjectionHeld for a restored member too (read once off its checkpoint)', { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(500);
    await hub.recordInterjection(kidSid, 'c1');
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, root.instanceId) === 'paused' && stateOf(registry, kid.instanceId) === 'paused');

    const restarted = makeHub();
    restarted.registry.restore(PROJECT, restarted.ledger);
    expect(restarted.registry.get(PROJECT, kid.instanceId)?.runner).toBeUndefined();
    const rows = (await restarted.hub.list(PROJECT)).instances;
    expect(rows.find((r) => r.instanceId === kid.instanceId)?.interjectionHeld).toBe(true);
    expect(rows.find((r) => r.instanceId === root.instanceId)?.interjectionHeld).toBeUndefined();
    await hub.abort(PROJECT, root.instanceId);
  });
});

describe('Story 59.3 — the cause on rows, held members and the stop notice', () => {
  const sessionOf = (store: CheckpointStore) =>
    (store.load().find((r) => r.type === 'session-created') as { sessionId: string }).sessionId;
  const titles: HubDeps['readSessionMetadata'] = async (_slug, _root, ids) =>
    new Map(ids.map((id) => [id, { title: `title of ${id}` }]));
  const kidTree = async (delayMs: number, notifier?: HubDeps['notifier'], metadata: HubDeps['readSessionMetadata'] = titles) => {
    const made = makeHub({ delayFor: (p) => (p === 'kid-work' ? delayMs : 0) }, false, metadata, notifier);
    made.registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('kid-work');` : undefined),
    }));
    const root = await made.hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => made.registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = made.registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    const kidStore = new CheckpointStore(PROJECT, kid.instanceId, runnerRoot);
    await until(() => kidStore.load().some((r) => r.type === 'sent'));
    return { ...made, root, kid, kidSid: sessionOf(kidStore) };
  };
  const fakeNotifier = (verdict: (count: number) => NotifyVerdict = (count) => (count === 0 ? 'notify' : 'viewing')) => {
    const sent: unknown[] = [];
    return {
      sent,
      notifier: {
        notifyVerdict: verdict,
        runnerInterjectionPause: async (input: unknown) => {
          sent.push(input);
        },
      },
    };
  };
  afterEach(() => setRunnerSessionViewerCounter(undefined));

  it('a live held row carries its cause with the conversation title; unheld rows and a lifted hold carry none', { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(500);
    await hub.recordInterjection(kidSid, 'steer-1', { by: 'person', via: 'direct' });
    const detail = await hub.detail(PROJECT, kid.instanceId);
    expect(detail.instance.interjectionHeld).toBe(true);
    expect(detail.instance.interjection).toEqual({
      sessionId: kidSid,
      by: 'person',
      via: 'direct',
      sessionTitle: `title of ${kidSid}`,
      // RU-15.2 v2 #25: the message ids the hold waits on, so a screen can tell one still queued.
      causeIds: ['steer-1'],
    });
    const rows = (await hub.list(PROJECT)).instances;
    expect(rows.find((r) => r.instanceId === kid.instanceId)?.interjection?.sessionTitle).toBe(`title of ${kidSid}`);
    expect(rows.find((r) => r.instanceId === root.instanceId)?.interjection).toBeUndefined();
    // RU-05.2 v2 #22: the Hami preview's read says what the row says.
    expect(await hub.interjectionNote(PROJECT, kid.instanceId)).toEqual({ held: true, cause: detail.instance.interjection });
    expect(await hub.interjectionNote(PROJECT, root.instanceId)).toEqual({ held: false });
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, kid.instanceId) === 'paused');
    await hub.resume(PROJECT, kid.instanceId);
    expect((await hub.detail(PROJECT, kid.instanceId)).instance.interjection).toBeUndefined();
    expect(await hub.interjectionNote(PROJECT, kid.instanceId)).toEqual({ held: false });
    await hub.abort(PROJECT, root.instanceId);
  });

  it('a restored member: the cause read off its checkpoint; unreadable → held with no cause; ended → cache dropped', { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(500);
    await hub.recordInterjection(kidSid, 'c1');
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, root.instanceId) === 'paused' && stateOf(registry, kid.instanceId) === 'paused');

    const restarted = makeHub(undefined, false, titles);
    restarted.registry.restore(PROJECT, restarted.ledger);
    const rowOf = async (h: typeof restarted) => (await h.hub.list(PROJECT)).instances.find((r) => r.instanceId === kid.instanceId);
    expect((await rowOf(restarted))?.interjection).toEqual({
      sessionId: kidSid,
      by: 'person',
      via: 'queued',
      sessionTitle: `title of ${kidSid}`,
      causeIds: ['c1'],
    });
    // RU-05.2 v2 #22: a restored member's read is the row's too.
    expect(await restarted.hub.interjectionNote(PROJECT, kid.instanceId)).toEqual({ held: true, cause: (await rowOf(restarted))?.interjection });

    // INTJ-105 ⑴: an unreadable checkpoint reads as held — the gate's side — with no cause.
    const unreadable = makeHub();
    unreadable.registry.restore(PROJECT, unreadable.ledger);
    const load = vi.spyOn(CheckpointStore.prototype, 'load').mockImplementation(() => {
      throw new Error('EBUSY');
    });
    try {
      const row = await rowOf(unreadable);
      expect(row?.interjectionHeld).toBe(true);
      expect(row?.interjection).toBeUndefined();
      expect(await unreadable.hub.interjectionNote(PROJECT, kid.instanceId)).toEqual({ held: true });
    } finally {
      load.mockRestore();
    }

    // INTJ-105 ⑵: a member that ended drops its cached read.
    const cache = (h: typeof restarted) => (h.hub as unknown as { restoredHoldCache: Map<string, unknown> }).restoredHoldCache;
    expect(cache(restarted).size).toBeGreaterThan(0);
    const cached = () => [...cache(restarted).keys()].some((k) => k.endsWith(`/${kid.instanceId}`));
    expect(cached()).toBe(true);
    await restarted.hub.abort(PROJECT, root.instanceId);
    await until(() => stateOf(restarted.registry, kid.instanceId) === 'aborted');
    await restarted.hub.list(PROJECT);
    expect(cached()).toBe(false);
    expect(await restarted.hub.interjectionNote(PROJECT, kid.instanceId)).toEqual({ held: false });
    // An ended member never attached: a stale entry goes on its next row, and with its deleted tree.
    const ended = makeHub();
    ended.registry.restore(PROJECT, ended.ledger);
    expect(ended.registry.get(PROJECT, kid.instanceId)?.runner).toBeUndefined();
    const staleKey = `${projectSlugKey(PROJECT)}/${kid.instanceId}`;
    cache(ended).set(staleKey, { held: true });
    await ended.hub.list(PROJECT);
    expect(cache(ended).has(staleKey)).toBe(false);
    cache(ended).set(staleKey, { held: true });
    await ended.hub.deleteInstance(PROJECT, root.instanceId);
    expect(cache(ended).has(staleKey)).toBe(false);
  });

  it("a resume's skipped held members carry their causes with titles", { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(500);
    await hub.recordInterjection(kidSid, 'c1', { by: 'person', via: 'queued' });
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, root.instanceId) === 'paused' && stateOf(registry, kid.instanceId) === 'paused');
    const resumed = await hub.resumeDetailed(PROJECT, root.instanceId);
    expect(resumed.skippedHeld).toEqual([{
      instanceId: kid.instanceId,
      displayName: kid.displayName,
      interjection: { sessionId: kidSid, by: 'person', via: 'queued', sessionTitle: `title of ${kidSid}`, causeIds: ['c1'] },
    }]);
    expect(await hub.describeHeld(PROJECT, kid.instanceId)).toEqual(resumed.skippedHeld[0]);
    await hub.abort(PROJECT, root.instanceId);
  });

  it('the stop notice: sent when nobody has the conversation open, with the run name and cause; once', { timeout: LONG }, async () => {
    const { sent, notifier } = fakeNotifier();
    setRunnerSessionViewerCounter(() => 0);
    const { hub, registry, root, kid, kidSid } = await kidTree(400, notifier);
    await hub.recordInterjection(kidSid, 'steer-1', { by: 'person', via: 'direct' });
    await until(() => stateOf(registry, kid.instanceId) === 'paused' && sent.length === 1);
    expect(sent).toEqual([{
      projectSlug: PROJECT,
      instanceId: kid.instanceId,
      runName: kid.displayName,
      cause: { sessionId: kidSid, by: 'person', via: 'direct', sessionTitle: `title of ${kidSid}`, causeIds: ['steer-1'] },
    }]);
    await hub.recordInterjection(kidSid, 'c2');
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toHaveLength(1);
    await hub.abort(PROJECT, root.instanceId);
  });

  it("Story 59.4: another conversation's AI — the source the MCP push path records — reaches the notice with the caller's title", { timeout: LONG }, async () => {
    const { sent, notifier } = fakeNotifier();
    setRunnerSessionViewerCounter(() => 0);
    const { hub, registry, root, kid, kidSid } = await kidTree(400, notifier);
    await hub.recordInterjection(kidSid, 'chain-1', { by: 'agent', via: 'queued', callerSessionId: 'caller-conv' });
    await until(() => stateOf(registry, kid.instanceId) === 'paused' && sent.length === 1);
    expect(sent[0].cause).toEqual({
      sessionId: kidSid,
      by: 'agent',
      via: 'queued',
      callerSessionId: 'caller-conv',
      sessionTitle: `title of ${kidSid}`,
      callerTitle: 'title of caller-conv',
      causeIds: ['chain-1'],
    });
    await hub.abort(PROJECT, root.instanceId);
  });

  // RU-15.1 v2 #13: each project's metadata read knows only its own conversations.
  const OTHER_CALLER = 'other-project-caller';
  const perProject: HubDeps['readSessionMetadata'] = async (slug, root, ids) =>
    new Map(ids
      .filter((id) => (slug === OTHER_PROJECT ? root === OTHER_ROOT && id === OTHER_CALLER : slug === PROJECT && id !== OTHER_CALLER))
      .map((id) => [id, { title: `${slug} title of ${id}` }]));

  it("RU-15.1 v2 #13: another project's caller is titled in its own project — notice, row, detail, held description and resume", { timeout: LONG }, async () => {
    const { sent, notifier } = fakeNotifier();
    setRunnerSessionViewerCounter(() => 0);
    const { hub, registry, root, kid, kidSid } = await kidTree(400, notifier, perProject);
    await hub.recordInterjection(kidSid, 'chain-1', { by: 'agent', via: 'queued', callerSessionId: OTHER_CALLER, callerProjectSlug: OTHER_PROJECT });
    await until(() => stateOf(registry, kid.instanceId) === 'paused' && sent.length === 1);
    const cause = {
      sessionId: kidSid,
      by: 'agent',
      via: 'queued',
      callerSessionId: OTHER_CALLER,
      callerProjectSlug: OTHER_PROJECT,
      sessionTitle: `${PROJECT} title of ${kidSid}`,
      callerTitle: `${OTHER_PROJECT} title of ${OTHER_CALLER}`,
      causeIds: ['chain-1'],
    };
    expect((sent[0] as { cause: unknown }).cause).toEqual(cause);
    expect((await hub.list(PROJECT)).instances.find((r) => r.instanceId === kid.instanceId)?.interjection).toEqual(cause);
    expect((await hub.detail(PROJECT, kid.instanceId)).instance.interjection).toEqual(cause);
    expect((await hub.describeHeld(PROJECT, kid.instanceId))?.interjection).toEqual(cause);
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, root.instanceId) === 'paused');
    const resumed = await hub.resumeDetailed(PROJECT, root.instanceId);
    expect(resumed.skippedHeld.find((m) => m.instanceId === kid.instanceId)?.interjection).toEqual(cause);
    await hub.abort(PROJECT, root.instanceId);
  });

  it("RU-15.1 v2 #13: a caller recorded without its project (older records) or in the run's project is titled in the run's project", { timeout: LONG }, async () => {
    for (const source of [
      { by: 'agent' as const, via: 'queued' as const, callerSessionId: 'own-caller' },
      { by: 'agent' as const, via: 'direct' as const, callerSessionId: 'own-caller', callerProjectSlug: PROJECT },
    ]) {
      const { hub, registry, root, kid, kidSid } = await kidTree(400, undefined, perProject);
      await hub.recordInterjection(kidSid, 'c1', source);
      await until(() => stateOf(registry, kid.instanceId) === 'paused');
      expect((await hub.describeHeld(PROJECT, kid.instanceId))?.interjection).toEqual({
        sessionId: kidSid,
        ...source,
        sessionTitle: `${PROJECT} title of ${kidSid}`,
        callerTitle: `${PROJECT} title of own-caller`,
        causeIds: ['c1'],
      });
      await hub.abort(PROJECT, root.instanceId);
    }
  });

  it("RU-15.1 v2 #13: a caller whose project moved after it stopped the run is titled in the slug the move journal may have taken it to that holds it — untitled when none does", { timeout: LONG }, async () => {
    const MOVED_AWAY = 'hub-moved-away'; // no longer resolves — OTHER_PROJECT is where it is now
    // verify7: the journal answers every slug the project may be at — one that resolves but
    // does not hold the caller (PROJECT, a sibling's move) is passed over.
    for (const movedTo of [[OTHER_PROJECT], [PROJECT, 'hub-gone', OTHER_PROJECT], [PROJECT], []]) {
      const { hub, registry, root, kid, kidSid } = await kidTree(400, undefined, perProject);
      const asked: string[] = [];
      (hub as unknown as { deps: HubDeps }).deps.followMovedProject = async (slug) => {
        asked.push(slug);
        return slug === MOVED_AWAY ? movedTo : [];
      };
      await hub.recordInterjection(kidSid, 'chain-1', { by: 'agent', via: 'queued', callerSessionId: OTHER_CALLER, callerProjectSlug: MOVED_AWAY });
      await until(() => stateOf(registry, kid.instanceId) === 'paused');
      expect((await hub.describeHeld(PROJECT, kid.instanceId))?.interjection).toEqual({
        sessionId: kidSid,
        by: 'agent',
        via: 'queued',
        callerSessionId: OTHER_CALLER,
        callerProjectSlug: MOVED_AWAY,
        sessionTitle: `${PROJECT} title of ${kidSid}`,
        ...(movedTo.includes(OTHER_PROJECT) ? { callerTitle: `${OTHER_PROJECT} title of ${OTHER_CALLER}` } : {}),
        causeIds: ['chain-1'],
      });
      // Only a slug that left a conversation untitled is looked up in the journal.
      expect(new Set(asked)).toEqual(new Set([MOVED_AWAY]));
      await hub.abort(PROJECT, root.instanceId);
    }
  });

  it("RU-15.1 v2 verify9: a caller whose project moved off a path a new project then took is titled where the move journal took it — the reused slug resolves but does not hold it", { timeout: LONG }, async () => {
    const REUSED = 'hub-reused-path'; // resolves — to the project now at the old path
    const REUSED_ROOT = '/hub-reused-root';
    const cases = [
      // The new project's read: knows nothing / an empty-titled entry for an id it lacks (the product read).
      { reusedHolds: false, emptyEntry: false, movedTo: [OTHER_PROJECT] },
      { reusedHolds: false, emptyEntry: true, movedTo: [OTHER_PROJECT] },
      { reusedHolds: true, emptyEntry: false, movedTo: [OTHER_PROJECT] },
      { reusedHolds: false, emptyEntry: true, movedTo: [] },
    ];
    for (const { reusedHolds, emptyEntry, movedTo } of cases) {
      const metadata: HubDeps['readSessionMetadata'] = async (slug, root, ids) =>
        slug === REUSED && root === REUSED_ROOT
          ? new Map(ids.filter((id) => reusedHolds || emptyEntry).map((id) => [id, { title: reusedHolds ? `${slug} title of ${id}` : '' }]))
          : perProject(slug, root, ids);
      const { hub, registry, root, kid, kidSid } = await kidTree(400, undefined, metadata);
      const deps = (hub as unknown as { deps: HubDeps }).deps;
      const resolve = deps.resolveProjectRoot;
      deps.resolveProjectRoot = async (slug) => (slug === REUSED ? REUSED_ROOT : resolve(slug));
      const asked: string[] = [];
      deps.followMovedProject = async (slug) => {
        asked.push(slug);
        return slug === REUSED ? movedTo : [];
      };
      await hub.recordInterjection(kidSid, 'chain-1', { by: 'agent', via: 'queued', callerSessionId: OTHER_CALLER, callerProjectSlug: REUSED });
      await until(() => stateOf(registry, kid.instanceId) === 'paused');
      const callerTitle = reusedHolds
        ? `${REUSED} title of ${OTHER_CALLER}`
        : movedTo.includes(OTHER_PROJECT) ? `${OTHER_PROJECT} title of ${OTHER_CALLER}` : undefined;
      const cause = {
        sessionId: kidSid,
        by: 'agent',
        via: 'queued',
        callerSessionId: OTHER_CALLER,
        callerProjectSlug: REUSED,
        sessionTitle: `${PROJECT} title of ${kidSid}`,
        ...(callerTitle !== undefined ? { callerTitle } : {}),
        causeIds: ['chain-1'],
      };
      expect((await hub.describeHeld(PROJECT, kid.instanceId))?.interjection).toEqual(cause);
      expect((await hub.list(PROJECT)).instances.find((r) => r.instanceId === kid.instanceId)?.interjection).toEqual(cause);
      expect((await hub.detail(PROJECT, kid.instanceId)).instance.interjection).toEqual(cause);
      // The journal is read only when the reused slug left the caller untitled.
      expect(new Set(asked)).toEqual(new Set(reusedHolds ? [] : [REUSED]));
      await hub.abort(PROJECT, root.instanceId);
    }
  });

  it('Story 59.4: a schedule firing — the source the scheduler records — is the held cause', { timeout: LONG }, async () => {
    const { hub, registry, root, kid, kidSid } = await kidTree(500);
    await hub.recordInterjection(kidSid, 'chain-2', { by: 'schedule', via: 'queued', promptHead: 'nightly report' });
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, kid.instanceId) === 'paused');
    expect((await hub.describeHeld(PROJECT, kid.instanceId))?.interjection).toEqual({
      sessionId: kidSid,
      by: 'schedule',
      via: 'queued',
      promptHead: 'nightly report',
      sessionTitle: `title of ${kidSid}`,
      causeIds: ['chain-2'],
    });
    await hub.abort(PROJECT, root.instanceId);
  });

  it('the stop notice names a conversation the session index has not recorded yet by its first prompt', { timeout: LONG }, async () => {
    const { sent, notifier } = fakeNotifier();
    setRunnerSessionViewerCounter(() => 0);
    const made = makeHub({ delayFor: (p) => (p === 'kid-work' ? 400 : 0) }, false, async (_slug, _root, ids) =>
      new Map(ids.map((id) => [id, { title: '' }])), notifier);
    made.registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('kid-work');` : undefined),
    }));
    const root = await made.hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => made.registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = made.registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    const kidStore = new CheckpointStore(PROJECT, kid.instanceId, runnerRoot);
    await until(() => kidStore.load().some((r) => r.type === 'sent'));
    await made.hub.recordInterjection(sessionOf(kidStore), 'c1');
    await until(() => sent.length === 1);
    expect(sent[0]).toMatchObject({ cause: { sessionTitle: 'kid-work' } });
    await made.hub.abort(PROJECT, root.instanceId);
  });

  it('the stop notice is skipped while the conversation is open — unless "always notify" is on', { timeout: LONG }, async () => {
    setRunnerSessionViewerCounter(() => 1);
    const watched = fakeNotifier();
    const first = await kidTree(300, watched.notifier);
    hubInfo.length = 0;
    await first.hub.recordInterjection(first.kidSid, 'c1');
    await until(() => stateOf(first.registry, first.kid.instanceId) === 'paused');
    await until(() => hubInfo.some((line) => line.includes('stop notice')));
    expect(watched.sent).toHaveLength(0);
    // RU-15.1 v2 #14: the log names the reason the judgment gave.
    expect(hubInfo.filter((line) => line.includes('stop notice'))).toEqual([
      `interjection stop notice of ${first.kid.instanceId} skipped — its conversation is open`,
    ]);
    await first.hub.abort(PROJECT, first.root.instanceId);

    // RU-15.1 v2 #14: held back for the assistant (nobody views it) — the log says so.
    setRunnerSessionViewerCounter(() => 0);
    const relayed = fakeNotifier((count) => (count === 0 ? 'assistant' : 'viewing'));
    const third = await kidTree(300, relayed.notifier);
    hubInfo.length = 0;
    await third.hub.recordInterjection(third.kidSid, 'c1');
    await until(() => hubInfo.some((line) => line.includes('stop notice')));
    expect(relayed.sent).toHaveLength(0);
    expect(hubInfo.filter((line) => line.includes('stop notice'))).toEqual([
      `interjection stop notice of ${third.kid.instanceId} skipped — the assistant is on and a screen is active — Hami relays it`,
    ]);
    await third.hub.abort(PROJECT, third.root.instanceId);

    const always = fakeNotifier(() => 'notify');
    const second = await kidTree(300, always.notifier);
    await second.hub.recordInterjection(second.kidSid, 'c1');
    await until(() => always.sent.length === 1);
    await second.hub.abort(PROJECT, second.root.instanceId);
  });

  it('RU-13.3 v2 verify14 #32-b: a machine query stopped by an interjection is not announced; an ordinary run still is', { timeout: LONG }, async () => {
    setRunnerSessionViewerCounter(() => 0);
    const stopOf = async (unattended: boolean) => {
      const { sent, notifier } = fakeNotifier();
      const { hub, registry } = makeHub({ delayFor: (p) => (p === 'ask-work' ? 400 : 0) }, false, titles, notifier);
      const run = await hub.create(PROJECT, {
        source: `const s = await api.session(); return await s.prompt('ask-work');`,
        ...(unattended ? { unattended: true } : {}),
      });
      const store = new CheckpointStore(PROJECT, run.instanceId, runnerRoot);
      await until(() => store.load().some((r) => r.type === 'sent'));
      hubInfo.length = 0;
      await hub.recordInterjection(sessionOf(store), 'c1', { by: 'person', via: 'direct' });
      await until(() => stateOf(registry, run.instanceId) === 'paused');
      await until(() => hubInfo.some((line) => line.includes('stop notice')) || sent.length > 0);
      const lines = hubInfo.filter((line) => line.includes('stop notice'));
      await hub.abort(PROJECT, run.instanceId);
      return { sent, lines, instanceId: run.instanceId };
    };

    const query = await stopOf(true);
    expect(query.sent).toHaveLength(0);
    expect(query.lines).toEqual([
      `interjection stop notice of ${query.instanceId} skipped — a machine query, its caller gets the outcome`,
    ]);

    const ordinary = await stopOf(false);
    expect(ordinary.sent).toHaveLength(1);
    expect(ordinary.sent[0]).toMatchObject({ instanceId: ordinary.instanceId });
  });
});

describe('Story 60.2 — the push consent through the hub', () => {
  const sessionOf = (store: CheckpointStore) =>
    (store.load().find((r) => r.type === 'session-created') as { sessionId: string }).sessionId;

  it('the member driving the conversation judges it; requireConsent records nothing and notifies no one', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub({ delayFor: (p) => (p.startsWith('hold') ? 60_000 : 0) });
    registry.setRunnerOptionsFactory(() => ({
      resolveScript: (n) => (n === 'kid' ? `const s = await api.session(); return await s.prompt('hold-kid');` : undefined),
    }));
    const root = await hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    const kidStore = new CheckpointStore(PROJECT, kid.instanceId, runnerRoot);
    await until(() => kidStore.load().some((r) => r.type === 'sent'));
    const kidSid = sessionOf(kidStore);
    emitted.length = 0;

    expect(await hub.stepInProgressOn(kidSid)).toBe(true);
    expect(await hub.recordInterjection(kidSid, 'c1', undefined, { requireConsent: true })).toMatchObject({
      status: 'consent-required',
      running: true,
    });
    expect(kidStore.load().some((r) => r.type === 'interjected-step')).toBe(false);
    expect(hub.interjectionHeld(PROJECT, kid.instanceId)).toBe(false);
    expect(emitted).not.toContain(PROJECT);

    // No run holds it → false; a lock with no instance behind it → false.
    expect(await hub.stepInProgressOn('no-runner-holds-this')).toBe(false);
    ledger.own('orphan-lock', { instanceId: 'gone-instance', projectSlug: PROJECT, hooks: { pendingRequestId: () => undefined } });
    expect(await hub.stepInProgressOn('orphan-lock')).toBe(false);
    ledger.releaseAllOwnedBy('gone-instance');
    await hub.abort(PROJECT, root.instanceId);
  });
});

describe('RU-15.1 v2 remediation', () => {
  const moveWindow = (relocationId: string) => relocationGate.enter({ relocationId, slugs: [PROJECT], paths: [] });
  afterEach(() => relocationGate.resetForTests());

  function ended(id: string, i: number, parent?: string): void {
    new CheckpointStore(PROJECT, id, runnerRoot).init({
      scriptName: parent === undefined ? null : 'task',
      displayName: `${id} #1`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      state: 'completed',
      initialSource: 'return 1;',
      ...(parent !== undefined ? { parentInstanceId: parent, rootInstanceId: parent, depth: 1 } : {}),
    });
  }

  it('#1: every hub write is refused while the project moves — the MCP tools reach the hub past the REST guard', { timeout: LONG }, async () => {
    putScript('kept', 'return 1;');
    const { hub, registry } = makeHub();
    const done = await hub.create(PROJECT, { source: 'return 1;' });
    await until(() => stateOf(registry, done.instanceId) === 'completed');
    expect(moveWindow('move-1')).toBe(true);
    const refused = { code: HUB_ERRORS.PROJECT_RELOCATING };
    await expect(hub.createScript(PROJECT, 'fresh', 'return 1;')).rejects.toMatchObject(refused);
    await expect(hub.updateScript(PROJECT, 'kept', 'return 2;')).rejects.toMatchObject(refused);
    await expect(hub.deleteScript(PROJECT, 'kept')).rejects.toMatchObject(refused);
    await expect(hub.deleteInstance(PROJECT, done.instanceId)).rejects.toMatchObject(refused);
    await expect(hub.releaseSession(PROJECT, done.instanceId, 'any-session')).rejects.toMatchObject(refused);
    await expect(hub.releaseRestoreFailureLocks(PROJECT, 'any-instance')).rejects.toMatchObject(refused);
    expect(existsSync(join(projectRoot, '.hammoc-scripts', 'fresh.hm.js'))).toBe(false);
    expect(readFileSync(join(projectRoot, '.hammoc-scripts', 'kept.hm.js'), 'utf8')).toBe('return 1;');
    expect(registry.describe(PROJECT, done.instanceId)).toBeDefined();
    hub.disposeTimers();
  });

  it('#2: a move that opens its window while a saved script is read finds no new run', { timeout: LONG }, async () => {
    putScript('slow', 'return 1;');
    const { hub, registry } = makeHub();
    const realOpen = fsp.open.bind(fsp);
    const open = vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).endsWith('slow.hm.js')) moveWindow('move-2');
      return realOpen(...args);
    });
    try {
      await expect(hub.create(PROJECT, { scriptName: 'slow' })).rejects.toMatchObject({ code: HUB_ERRORS.PROJECT_RELOCATING });
    } finally {
      open.mockRestore();
    }
    expect(registry.list(PROJECT)).toEqual([]);
    hub.disposeTimers();
  });

  it('#4: a tree that ends while the launch is prepared released the conversation — the launch is an ordinary run', { timeout: LONG }, async () => {
    const { hub, ledger, registry } = makeHub({ delayFor: (p) => (p === 'hold' ? 60_000 : 0) });
    const root = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('hold'); return 1;` });
    await until(() => ledger.sessionsOwnedBy(root.instanceId).length > 0);
    const held = ledger.sessionsOwnedBy(root.instanceId)[0];
    const deps = (hub as unknown as { deps: HubDeps }).deps;
    const resolve = deps.resolveProjectRoot;
    deps.resolveProjectRoot = async (slug) => {
      // The holding tree ends during the launch's first await.
      deps.resolveProjectRoot = resolve;
      registry.get(PROJECT, root.instanceId)!.runner!.abort();
      await until(() => ledger.ownerOf(held) === undefined);
      return resolve(slug);
    };
    const row = await hub.adopt(PROJECT, { source: 'return 2;' }, held);
    expect(row.parentInstanceId).toBeUndefined();
    expect(row.originSessionId).toBeUndefined();
    expect(stateOf(registry, root.instanceId)).toBe('aborted');
    hub.disposeTimers();
  });

  it("#5: a conversation only a restore casualty's kept lock holds refuses the launch and names the lock", { timeout: LONG }, async () => {
    const { hub, ledger, registry } = makeHub();
    // A lock with no instance behind it — what a restore failure leaves (relock stand-in).
    ledger.own('casualty-held', { instanceId: 'unreadable-run', projectSlug: PROJECT, hooks: { pendingRequestId: () => undefined } });
    try {
      await expect(hub.adopt(PROJECT, { source: 'return 2;' }, 'casualty-held')).rejects.toMatchObject({
        code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
        message: expect.stringContaining('locked by run unreadable-run, which could not be restored'),
      });
      // Neither a member nor an ordinary run slipped into the guarded conversation.
      expect(registry.list(PROJECT)).toEqual([]);
      expect(ledger.ownerOf('casualty-held')?.instanceId).toBe('unreadable-run');
    } finally {
      ledger.releaseAllOwnedBy('unreadable-run');
      hub.disposeTimers();
    }
  });

  it('#8: a session two trees used belongs to the same tree before and after a rebuild', () => {
    const { hub, registry, traceStore, engine } = makeHub();
    expect(hub.sessionGroupOf(PROJECT, 'shared')).toBeUndefined(); // the index exists (empty)
    registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    registry.create({ projectSlug: PROJECT, source: 'return 1;', engine });
    const [earlier, later] = registry.treeLinks(PROJECT).map((l) => l.instanceId);
    // The later-created tree records the session FIRST, the earlier one after.
    traceStore.sinkFor(PROJECT, later).session({ path: 'main', seq: 0, action: 'created', sessionId: 'shared' });
    traceStore.sinkFor(PROJECT, earlier).session({ path: 'main', seq: 0, action: 'loaded', sessionId: 'shared' });
    expect(hub.sessionGroupOf(PROJECT, 'shared')?.id).toBe(later);
    hub.onProjectRestored(PROJECT); // rebuilt from the traces, as after a restart
    expect(hub.sessionGroupOf(PROJECT, 'shared')?.id).toBe(later);
    hub.disposeTimers();
  });

  it("#9: the detail reads its tasks' trees without keeping them in memory", { timeout: LONG }, async () => {
    const first = makeHub(undefined, true);
    ended('loop', 0);
    ended('task', 1, 'loop');
    first.registry.restore(PROJECT);
    const sink = first.traceStore.sinkFor(PROJECT, 'task');
    sink.session({ path: 'main', seq: 0, action: 'created', sessionId: 'task-session' });
    sink.log({ path: 'main', seq: 1, message: 'task log' });
    first.traceStore.flush();
    first.hub.disposeTimers();

    const restarted = makeHub(undefined, true);
    restarted.registry.restore(PROJECT, restarted.ledger);
    const detail = await restarted.hub.detail(PROJECT, 'loop');
    expect(detail.sessions?.map((s) => [s.sessionId, s.ownerInstanceId])).toEqual([['task-session', 'task']]);
    // lastLog answers from memory only: the task's tree was read, not kept.
    expect(restarted.traceStore.lastLog(PROJECT, 'task')).toBeUndefined();
    restarted.hub.disposeTimers();
  });

  it('#10: deleting a tree drops only its sessions from the group index — no other tree is read again', { timeout: LONG }, async () => {
    const first = makeHub(undefined, true);
    ended('gone', 0);
    ended('stays', 1);
    first.registry.restore(PROJECT);
    first.traceStore.sinkFor(PROJECT, 'gone').session({ path: 'main', seq: 0, action: 'created', sessionId: 'g' });
    first.traceStore.sinkFor(PROJECT, 'stays').session({ path: 'main', seq: 0, action: 'created', sessionId: 's' });
    first.traceStore.flush();
    first.hub.disposeTimers();

    const restarted = makeHub(undefined, true);
    restarted.registry.restore(PROJECT);
    restarted.hub.onProjectRestored(PROJECT);
    expect(restarted.hub.sessionGroupOf(PROJECT, 's')?.id).toBe('stays');
    const reads = vi.spyOn(restarted.traceStore, 'sessionIds');
    await restarted.hub.deleteInstance(PROJECT, 'gone');
    expect(restarted.hub.sessionGroupOf(PROJECT, 'g')).toBeUndefined();
    expect(restarted.hub.sessionGroupOf(PROJECT, 's')?.id).toBe('stays');
    expect(reads).not.toHaveBeenCalled();
    restarted.hub.disposeTimers();
  });
});

describe('RU-14.2 v2 verify5 B — a restore-failure row whose record folder was deleted', () => {
  /** An unreadable paused run holding one stand-in lock, restored by the hub's registry. */
  function tornRun(registry: ScriptRunnerRegistry, ledger: SessionOwnershipLedger): void {
    new CheckpointStore(PROJECT, 'torn-1', runnerRoot).init({
      scriptName: null,
      displayName: 'ad-hoc #torn-1',
      createdAt: '2026-09-26T00:00:00.000Z',
      state: 'paused',
      initialSource: 'return 1;',
    });
    writeFileSync(join(runnerRoot, PROJECT, 'torn-1', 'meta.json'), '{ torn', 'utf8');
    writeFileSync(
      join(runnerRoot, PROJECT, 'session-locks.json'),
      JSON.stringify({ 's-a': { instanceId: 'torn-1', memberInstanceId: 'torn-1' } }),
      'utf8',
    );
    registry.restore(PROJECT, ledger);
  }

  it('releasing the row still on screen succeeds and broadcasts the list change', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub();
    tornRun(registry, ledger);
    expect(ledger.isOwned('s-a')).toBe(true);
    rmSync(join(runnerRoot, PROJECT, 'torn-1'), { recursive: true, force: true });
    emitted.length = 0;
    await expect(hub.releaseRestoreFailureLocks(PROJECT, 'torn-1')).resolves.toEqual(['s-a']);
    expect(ledger.isOwned('s-a')).toBe(false);
    expect(emitted).toContain(PROJECT);
    hub.disposeTimers();
  });

  it('a list read that drops the row broadcasts the change to every screen', { timeout: LONG }, async () => {
    const { hub, registry, ledger } = makeHub();
    tornRun(registry, ledger);
    rmSync(join(runnerRoot, PROJECT, 'torn-1'), { recursive: true, force: true });
    emitted.length = 0;
    expect(registry.pendingRestoreFailures(PROJECT, ledger)).toEqual([]);
    expect(emitted).toEqual([PROJECT]);
    hub.disposeTimers();
  });
});

describe('RU-15.1 v2 #17 — the runs view leaves out a project whose runner tab cannot open', () => {
  const GONE = 'gone-project';
  let clock = 0;
  let roots = new Map<string, string>();
  let resolveCalls: string[] = [];
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const ids = (rows: { instanceId: string }[]) => rows.map((r) => r.instanceId).sort();

  beforeEach(() => {
    clock = 1_000_000;
    roots = new Map([[PROJECT, projectRoot]]);
    resolveCalls = [];
  });

  function stopOnDisk(projectSlug: string, id: string): void {
    new CheckpointStore(projectSlug, id, runnerRoot).init({
      scriptName: null,
      displayName: `${id} #1`,
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      state: 'error-paused',
      stateReason: 'interrupted by process exit',
      initialSource: 'return 1;',
    });
  }

  function makeViewHub(engineOpts?: MockEngineOptions) {
    const registry = new ScriptRunnerRegistry(runnerRoot);
    const engine = new MockScriptEngine(engineOpts);
    const deps: HubDeps = {
      registry,
      ledger: new SessionOwnershipLedger(),
      traceStore: new RunnerTraceStore({}),
      resolveProjectRoot: async (slug) => {
        resolveCalls.push(slug);
        return roots.get(slug);
      },
      makeEngine: () => engine,
      listRestoreFailures: () => [],
      rootOverride: runnerRoot,
      now: () => clock,
      notifier: { notifyVerdict: () => 'viewing', runnerInterjectionPause: async () => {} },
    };
    const hub = new ScriptRunnerHubService(deps);
    hub.install();
    return { hub, registry, deps };
  }

  it('a stop of a project that does not resolve is not listed or counted — and is again once its folder is back, after the recheck interval', { timeout: LONG }, async () => {
    const { hub, registry } = makeViewHub();
    stopOnDisk(GONE, 'orphan');
    stopOnDisk(PROJECT, 'kept');
    registry.restore(GONE);
    registry.restore(PROJECT);

    expect(ids((await hub.listRuns()).stopped)).toEqual(['kept']);
    expect(hub.countRuns()).toEqual({ running: 0, paused: 0, errors: 1 });
    expect(ids(await hub.listErrorStops())).toEqual(['kept']);
    expect(ids(await hub.listErrorStops())).toEqual(['kept']);
    // One measurement of the slug that does not resolve, not one per read.
    expect(resolveCalls.filter((s) => s === GONE)).toHaveLength(1);
    expect(hub.projectOpens(GONE)).toBe(false);
    expect(hub.knownProjectRoot(GONE)).toBeUndefined();
    expect(hub.projectOpens(PROJECT)).toBe(true);
    expect(hub.knownProjectRoot(PROJECT)).toBe(projectRoot);

    roots.set(GONE, join(projectRoot, 'restored'));
    emitted.length = 0;
    clock += PROJECT_VERDICT_RECHECK_MS - 1;
    expect(ids((await hub.listRuns()).stopped)).toEqual(['kept']);
    clock += 1;
    expect(ids((await hub.listRuns()).stopped)).toEqual(['kept', 'orphan']);
    expect(hub.countRuns()).toEqual({ running: 0, paused: 0, errors: 2 });
    expect(emitted).toEqual([GONE]); // the summary counts again
    hub.disposeTimers();
  });

  it('a run row carries its project folder name — a project the project list leaves out is named, not shown by slug (RU-03.2.2 v2 #29)', { timeout: LONG }, async () => {
    const MOVED = '-root-b13-p-Moved-App';
    roots.set(MOVED, join(projectRoot, 'Moved', 'App'));
    const { hub, registry } = makeViewHub();
    stopOnDisk(MOVED, 'moved');
    stopOnDisk(GONE, 'orphan');
    registry.restore(MOVED);
    registry.restore(GONE);

    const runs = await hub.listRuns();
    expect(ids(runs.stopped)).toEqual(['moved']);
    expect(runs.stopped[0]).toMatchObject({ projectSlug: MOVED, projectName: 'App' });
    expect(await hub.projectName(MOVED)).toBe('App');
    // A root that does not resolve names nothing — and is not measured again per ask.
    expect(await hub.projectName(GONE)).toBeUndefined();
    expect(await hub.projectName(GONE)).toBeUndefined();
    expect(resolveCalls.filter((s) => s === GONE)).toHaveLength(1);
    hub.disposeTimers();
  });

  it('a project with no verdict yet is shown; its measurement runs in the background and a hiding verdict is announced', { timeout: LONG }, async () => {
    const { hub, registry } = makeViewHub();
    stopOnDisk(GONE, 'orphan');
    registry.restore(GONE);
    expect(hub.countRuns()).toEqual({ running: 0, paused: 0, errors: 1 });
    await settle();
    expect(emitted).toEqual([GONE]);
    expect(hub.countRuns()).toEqual({ running: 0, paused: 0, errors: 0 });
    hub.disposeTimers();
  });

  it('a restored project is measured at once — the chip count leaves its stop out before the runs list is ever read', { timeout: LONG }, async () => {
    const { hub, registry } = makeViewHub();
    stopOnDisk(GONE, 'orphan');
    registry.restore(GONE);
    hub.onProjectRestored(GONE);
    await settle();
    expect(emitted).toEqual([GONE, GONE]); // the restore, then the hiding verdict
    expect(resolveCalls).toEqual([GONE]);
    expect(hub.countRuns()).toEqual({ running: 0, paused: 0, errors: 0 });
    expect(resolveCalls).toEqual([GONE]);
    hub.disposeTimers();
  });

  it('a late "does not resolve" from before a launch recorded the root does not hide the launched run', { timeout: LONG }, async () => {
    const { hub, registry, deps } = makeViewHub();
    let release!: (root: string | undefined) => void;
    let first = true;
    deps.resolveProjectRoot = (slug) => {
      if (!first) return Promise.resolve(roots.get(slug));
      first = false;
      return new Promise((resolve) => (release = resolve));
    };
    expect(hub.projectOpens(PROJECT)).toBe(true); // starts the (held) background measurement
    const row = await hub.create(PROJECT, { source: `throw new Error('bad step');` });
    await until(() => stateOf(registry, row.instanceId) === 'error-paused');
    release(undefined);
    await settle();
    expect(hub.knownProjectRoot(PROJECT)).toBe(projectRoot);
    expect(hub.countRuns()).toEqual({ running: 0, paused: 0, errors: 1 });
    expect(ids((await hub.listRuns()).stopped)).toEqual([row.instanceId]);
    hub.disposeTimers();
  });

  it('a run executing is shown even under a "does not resolve" verdict', { timeout: LONG }, async () => {
    const { hub, registry } = makeViewHub({ delayFor: (p) => (p === 'slow' ? 60_000 : 0) });
    const row = await hub.create(PROJECT, { source: `const s = await api.session(); await s.prompt('slow'); return 1;` });
    await until(() => stateOf(registry, row.instanceId) === 'running');
    roots.delete(PROJECT);
    hub.onProjectRestored(PROJECT);
    await settle();
    expect(hub.knownProjectRoot(PROJECT)).toBeUndefined();
    expect(hub.projectOpens(PROJECT)).toBe(true);
    expect(hub.countRuns()).toEqual({ running: 1, paused: 0, errors: 0 });
    expect(ids((await hub.listRuns()).running)).toEqual([row.instanceId]);
    roots.set(PROJECT, projectRoot);
    await hub.abort(PROJECT, row.instanceId);
    hub.disposeTimers();
  });

  it('writes and opens never read the verdict — a project that resolves again launches and lists at once', { timeout: LONG }, async () => {
    const { hub } = makeViewHub();
    roots.delete(PROJECT);
    expect(hub.projectOpens(PROJECT)).toBe(true); // no verdict yet
    await settle();
    expect(hub.projectOpens(PROJECT)).toBe(false);
    roots.set(PROJECT, projectRoot); // within the recheck interval
    const row = await hub.create(PROJECT, { source: 'return 1;' });
    expect((await hub.list(PROJECT)).instances.map((r) => r.instanceId)).toEqual([row.instanceId]);
    expect(hub.projectOpens(PROJECT)).toBe(true);
    expect(hub.knownProjectRoot(PROJECT)).toBe(projectRoot);
    hub.disposeTimers();
  });
});
