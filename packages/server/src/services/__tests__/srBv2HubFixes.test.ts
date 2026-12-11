/**
 * SR-B v2 verdict fixes at the hub (docs/code-review/SR-B.verdict.v2.md):
 *   #8  — the usage-limit auto-resume and an agent's resume refuse a member
 *         under a stopped or stopping ancestor (that ancestor's resume
 *         releases it); a person's resume of the member is unchanged. Verify #8:
 *         a root paused after its body ended (awaiting its children) is such an
 *         ancestor too.
 *   #21 — a resume card raised while the pause is still pending is the same
 *         stop once it lands: approved without asking again.
 *   #22 — the card's stop identity is read in one step, and the resume
 *         itself refuses a stop other than the confirmed one.
 * Real hub + registry + runners on temp roots, a mock engine.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../notificationService.js', () => ({
  notificationService: { shouldNotify: () => false, notifyConfirmationRequired: async () => {} },
}));
vi.mock('../viewerPresenceService.js', () => ({ viewerPresence: { countViewing: () => 0 } }));

import { createRunnerResumeHandler, type RunnerResumeConfirmationDeps } from '../humanConfirmationService.js';
import { RunnerTraceStore } from '../runnerTraceStore.js';
import { HUB_ERRORS, ScriptRunnerHubService, setRunnerInstancesChangeEmitter } from '../scriptRunnerHubService.js';
import { CheckpointStore } from '../scriptRunner/checkpointStore.js';
import { SCRIPT_RUNNER_ERRORS } from '../scriptRunner/errors.js';
import { resetScriptIsolationStatusForTests } from '../scriptRunner/isolationAvailability.js';
import { MockScriptEngine, type MockEngineOptions } from '../scriptRunner/mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunner/scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import type { RecoveryJudgment } from '../scriptRunner/types.js';

const PROJECT = 'hub-srbv2-project';
const LONG = 60_000;

let projectRoot = '';
let runnerRoot = '';

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'hs-srbv2-project-'));
  runnerRoot = mkdtempSync(join(tmpdir(), 'hs-srbv2-runner-'));
  setRunnerInstancesChangeEmitter(() => undefined);
});
afterEach(() => {
  setRunnerInstancesChangeEmitter(undefined);
  resetScriptIsolationStatusForTests();
  for (const dir of [projectRoot, runnerRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows file locks — best effort
    }
  }
});

/** The mock engine plus the recovery judgment an interjected step's resume asks for. */
class JudgingEngine extends MockScriptEngine {
  override async judge(): Promise<RecoveryJudgment> {
    return { verdict: 'completed', response: 'r(work)#1', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
  }
}

function makeHub(engineOpts?: MockEngineOptions) {
  const registry = new ScriptRunnerRegistry(runnerRoot);
  const engine = new JudgingEngine(engineOpts);
  const hub = new ScriptRunnerHubService({
    registry,
    ledger: new SessionOwnershipLedger(),
    traceStore: new RunnerTraceStore({}),
    resolveProjectRoot: async (slug) => (slug === PROJECT ? projectRoot : undefined),
    makeEngine: () => engine,
    listRestoreFailures: () => [],
    rootOverride: runnerRoot,
    notifier: { notifyVerdict: () => 'viewing', runnerInterjectionPause: async () => {} },
  });
  hub.install();
  return { hub, registry, engine };
}

async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const stateOf = (registry: ScriptRunnerRegistry, id: string) => registry.describe(PROJECT, id)?.state;

describe('SR-B v2 #8 — no lone automatic resume under a stopped ancestor', () => {
  const KID = `throw new Error('usage limit reached');`;

  it('the root paused by a person: the auto-resume and an agent’s resume refuse the error-paused member; a person may', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub();
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? KID : undefined) }));
    const root = await hub.create(PROJECT, { source: `return await api.run('kid', {});` });
    await until(() => registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    await until(() => stateOf(registry, kid.instanceId) === 'error-paused');
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, root.instanceId) === 'paused');

    const refusal = { code: SCRIPT_RUNNER_ERRORS.INVALID_STATE, message: expect.stringMatching(/which is stopped — resuming that run resumes this one/) };
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).rejects.toMatchObject(refusal);
    expect(stateOf(registry, kid.instanceId)).toBe('error-paused');
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'agent' })).rejects.toMatchObject({
      ...refusal,
      message: expect.stringMatching(/Tell the person so\.$/),
    });
    expect(stateOf(registry, kid.instanceId)).toBe('error-paused');

    // A person's resume of the member alone is not this rule's business.
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId)).resolves.toBeDefined();
    await hub.abort(PROJECT, root.instanceId);
  });

  it('the root’s pause still pending (its turn out): the auto-resume refuses the member too', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'slow' ? 1_500 : 0) });
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? KID : undefined) }));
    const root = await hub.create(PROJECT, {
      source: `api.run('kid', {}); const s = await api.session(); await s.prompt('slow'); return 'ok';`,
    });
    await until(() => registry.list(PROJECT).some((d) => d.parentInstanceId === root.instanceId));
    const kid = registry.list(PROJECT).find((d) => d.parentInstanceId === root.instanceId)!;
    const rootStore = new CheckpointStore(PROJECT, root.instanceId, runnerRoot);
    await until(() => stateOf(registry, kid.instanceId) === 'error-paused' && rootStore.load().some((r) => r.type === 'sent'));
    await hub.pause(PROJECT, root.instanceId);
    expect(registry.get(PROJECT, root.instanceId)!.runner!.pausePending).toBe(true);

    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      message: expect.stringMatching(/which is stopped/),
    });
    expect(stateOf(registry, kid.instanceId)).toBe('error-paused');
    await hub.abort(PROJECT, root.instanceId);
  });

  it('a root whose body ended (awaiting its children) paused by a person: the auto-resume refuses the member until the root is resumed (verify #8)', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'slow' ? 1_500 : 0) });
    const SIB = `const s = await api.session(); await s.prompt('slow'); return 'sib';`;
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? KID : n === 'sib' ? SIB : undefined) }));
    // The body starts both and ends without waiting for them.
    const root = await hub.create(PROJECT, { source: `api.run('kid', {}); api.run('sib', {}); return 'ok';` });
    await until(() => registry.list(PROJECT).filter((d) => d.parentInstanceId === root.instanceId).length === 2);
    await until(() => stateOf(registry, root.instanceId) === 'awaiting-children');
    const children = registry.list(PROJECT).filter((d) => d.parentInstanceId === root.instanceId);
    // The kid fails at once; the sib is still in its slow turn.
    await until(() => children.some((d) => stateOf(registry, d.instanceId) === 'error-paused'));
    const kid = children.find((d) => stateOf(registry, d.instanceId) === 'error-paused')!;
    const sib = children.find((d) => d.instanceId !== kid.instanceId)!;
    expect(stateOf(registry, sib.instanceId)).toBe('running');

    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, sib.instanceId) === 'paused');
    // The pause landed on the children; the root itself still waits for them.
    expect(stateOf(registry, root.instanceId)).toBe('awaiting-children');
    expect(registry.get(PROJECT, root.instanceId)!.runner!.pausePending).toBe(false);

    // Before: nothing above the member read as stopped and the kid ran on its own.
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.INVALID_STATE,
      message: expect.stringMatching(/which is stopped/),
    });
    expect(stateOf(registry, kid.instanceId)).toBe('error-paused');

    // A person resuming the root releases the tree — its stop no longer holds the member.
    void hub.resumeDetailed(PROJECT, root.instanceId).catch(() => undefined);
    await until(() => stateOf(registry, sib.instanceId) !== 'paused');
    expect(registry.get(PROJECT, root.instanceId)!.runner!.subtreePaused).toBe(false);
    await until(() => stateOf(registry, kid.instanceId) === 'error-paused');
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).resolves.toBeDefined();
    await hub.abort(PROJECT, root.instanceId);
  });

  it('that root’s stop ends once a person has resumed every member it held — a later error of a member auto-resumes again (verify2 신규-2)', { timeout: LONG }, async () => {
    const { hub, registry } = makeHub({ delayFor: (p) => (p === 'slow' ? 1_500 : 0) });
    const SIB = `const s = await api.session(); await s.prompt('slow'); return 'sib';`;
    registry.setRunnerOptionsFactory(() => ({ resolveScript: (n) => (n === 'kid' ? KID : n === 'sib' ? SIB : undefined) }));
    const root = await hub.create(PROJECT, { source: `api.run('kid', {}); api.run('sib', {}); return 'ok';` });
    await until(() => registry.list(PROJECT).filter((d) => d.parentInstanceId === root.instanceId).length === 2);
    await until(() => stateOf(registry, root.instanceId) === 'awaiting-children');
    const children = registry.list(PROJECT).filter((d) => d.parentInstanceId === root.instanceId);
    await until(() => children.some((d) => stateOf(registry, d.instanceId) === 'error-paused'));
    const kid = children.find((d) => stateOf(registry, d.instanceId) === 'error-paused')!;
    const sib = children.find((d) => d.instanceId !== kid.instanceId)!;
    await hub.pause(PROJECT, root.instanceId);
    await until(() => stateOf(registry, sib.instanceId) === 'paused');
    const rootRunner = registry.get(PROJECT, root.instanceId)!.runner!;

    // A person resumes the sib from its own page: the kid the root's stop held is still stopped.
    await hub.resumeDetailed(PROJECT, sib.instanceId);
    await until(() => stateOf(registry, sib.instanceId) !== 'paused');
    expect(rootRunner.subtreePaused).toBe(true);
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).rejects.toMatchObject({
      message: expect.stringMatching(/which is stopped/),
    });

    // Then the kid too — nothing the stop held is stopped any more, the tree runs again.
    await hub.resumeDetailed(PROJECT, kid.instanceId);

    // The kid fails anew (the usage limit again): its auto-resume is not refused.
    // Before: the root kept its stop and refused it, with nothing stopped on screen.
    await until(() => stateOf(registry, kid.instanceId) === 'error-paused');
    expect(stateOf(registry, root.instanceId)).toBe('awaiting-children');
    await expect(hub.resumeDetailed(PROJECT, kid.instanceId, { origin: 'auto-resume' })).resolves.toBeDefined();
    expect(rootRunner.subtreePaused).toBe(false);
    await hub.abort(PROJECT, root.instanceId);
  });
});

describe('SR-B v2 #21 / #22 — which stop a resume card is about', () => {
  const SRC = `const s = await api.session(); await s.prompt('work'); return 'done';`;
  const caller = { sessionId: '11111111-1111-4111-8111-111111111111', projectSlug: PROJECT };
  const sessionOf = (store: CheckpointStore) =>
    (store.load().find((r) => r.type === 'session-created') as { sessionId: string }).sessionId;

  function handlerDeps(hub: ScriptRunnerHubService, over: Partial<RunnerResumeConfirmationDeps> = {}): RunnerResumeConfirmationDeps {
    return {
      instanceRow: async (slug, id) => (await hub.detail(slug, id, { withTrace: false })).instance,
      stopStamp: (slug, id) => hub.resumeStopStamp(slug, id),
      describeHeld: (slug, id) => hub.describeHeld(slug, id),
      conversationTitle: async () => undefined,
      resumeAsPerson: (slug, id, expectedStop, source) =>
        hub.resumeDetailed(slug, id, { origin: 'human', expectedStop, ...(source !== undefined ? { source } : {}) }),
      ...over,
    };
  }

  /** A run whose 'work' turn is out, with the store and its conversation. */
  async function runningWork(made: ReturnType<typeof makeHub>) {
    const row = await made.hub.create(PROJECT, { source: SRC });
    const store = new CheckpointStore(PROJECT, row.instanceId, runnerRoot);
    await until(() => store.load().some((r) => r.type === 'sent'));
    return { id: row.instanceId, store, sid: sessionOf(store) };
  }

  it('#21: a card raised while the pause is pending is the same stop after it lands — approved, not asked again', { timeout: LONG }, async () => {
    const made = makeHub({ delayFor: (p) => (p === 'work' ? 800 : 0) });
    const { id, sid } = await runningWork(made);
    expect(await made.hub.recordInterjection(sid, 'c1')).toMatchObject({ status: 'recorded' });
    expect(made.registry.get(PROJECT, id)!.runner!.pausePending).toBe(true);

    const handler = createRunnerResumeHandler(handlerDeps(made.hub));
    const target = { projectSlug: PROJECT, instanceId: id };
    const { snapshot } = await handler.describe(target, caller, {});
    await until(() => stateOf(made.registry, id) === 'paused');

    expect(await handler.approve(target, snapshot, {}, caller)).toEqual({ status: 'approved' });
    await until(() => stateOf(made.registry, id) !== 'paused');
    await made.hub.abort(PROJECT, id);
  });

  it('#22: the stop changing while the approval reads the run → asked again, the new stop not resumed', { timeout: LONG }, async () => {
    const made = makeHub({ delayFor: (p) => (p === 'work' ? 800 : 0) });
    const { id, sid } = await runningWork(made);
    await made.hub.recordInterjection(sid, 'c1');
    await until(() => stateOf(made.registry, id) === 'paused');

    // Another screen resumes the first stop and the same conversation stops the run again —
    // inside the approval's read of the run (after the row, before the rest).
    let armed = false;
    let interleaved = false;
    const deps = handlerDeps(made.hub);
    const readRow = deps.instanceRow;
    deps.instanceRow = async (slug, instanceId) => {
      const row = await readRow(slug, instanceId);
      if (armed && !interleaved) {
        interleaved = true;
        const calls = made.engine.callCount;
        await made.hub.resume(PROJECT, id);
        await until(() => made.engine.callCount > calls);
        expect(await made.hub.recordInterjection(sid, 'c2')).toMatchObject({ status: 'recorded' });
        await until(() => stateOf(made.registry, id) === 'paused');
      }
      return row;
    };
    const handler = createRunnerResumeHandler(deps);
    const target = { projectSlug: PROJECT, instanceId: id };
    const { snapshot } = await handler.describe(target, caller, {});
    armed = true;

    const result = await handler.approve(target, snapshot, {}, caller);
    expect(interleaved).toBe(true);
    expect(result.status).toBe('reask');
    expect(stateOf(made.registry, id)).toBe('paused');
    expect(made.hub.interjectionHeld(PROJECT, id)).toBe(true);
    await made.hub.abort(PROJECT, id);
  });

  it('#22: the resume itself refuses a confirmed stop that is no longer current; the stamp holds across a pending pause landing', { timeout: LONG }, async () => {
    const made = makeHub({ delayFor: (p) => (p === 'work' ? 800 : 0) });
    const { id, sid } = await runningWork(made);
    await made.hub.recordInterjection(sid, 'c1');
    const pending = made.hub.resumeStopStamp(PROJECT, id);
    await until(() => stateOf(made.registry, id) === 'paused');
    const first = made.hub.resumeStopStamp(PROJECT, id);
    expect(first).toEqual(pending);
    expect(first.held).toBe(true);

    const calls = made.engine.callCount;
    await made.hub.resume(PROJECT, id);
    await until(() => made.engine.callCount > calls);
    await made.hub.recordInterjection(sid, 'c2');
    await until(() => stateOf(made.registry, id) === 'paused');
    expect(made.hub.resumeStopStamp(PROJECT, id).stamp).not.toBe(first.stamp);

    await expect(made.hub.resumeDetailed(PROJECT, id, { origin: 'human', expectedStop: first.stamp })).rejects.toMatchObject({
      code: HUB_ERRORS.STOP_CHANGED,
    });
    expect(stateOf(made.registry, id)).toBe('paused');
    expect(made.hub.interjectionHeld(PROJECT, id)).toBe(true);
    await made.hub.abort(PROJECT, id);
  });
});
