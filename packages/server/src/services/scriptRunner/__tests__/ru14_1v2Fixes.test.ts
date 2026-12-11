/**
 * RU-14.1 v2 verdict fixes — regression suite
 * (docs/code-review/RU-14.1.verdict.v2.md). Numbers reference that verdict.
 * #10 (readProjectFile check/open race) and #12 (a runaway container
 * outliving its host) need a mocked fs / a real process tree and live in
 * their own files.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clampPermissionMode } from '../../../utils/mcpToolPolicy.js';
import { codexPromptOccurrences, judgeCodexSession } from '../productEngineCodex.js';
import { CheckpointStore } from '../checkpointStore.js';
import type { ScriptRunner } from '../hostRunner.js';
import { persistRunnerLocks, readLockTable } from '../lockTable.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { permissionModeWidens } from '../policy.js';
import { getInstanceDir, getProjectDir } from '../paths.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

const getHome = useTempHammocHome();
const LONG = 60_000;

class LoggingEngine extends MockScriptEngine {
  readonly log: Array<{ prompt: string; sessionId: string | null }> = [];
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.log.push({ prompt: args.prompt, sessionId: args.sessionId });
    return super.send(args);
  }
}

function tree(scripts: Record<string, string>, engineOpts?: MockEngineOptions) {
  const registry = new ScriptRunnerRegistry();
  const engine = new LoggingEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n] };
  const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  return { registry, engine, ledger, shared, childSpawner };
}

function childIdOf(root: ScriptRunner): string {
  const store = new CheckpointStore(TEST_PROJECT, root['store'].instanceId);
  const spawn = store.load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
  return spawn.childInstanceId;
}

const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))]);

// ------------------------------------- #1 the judged occurrence is the transcript's

/** A Codex-like session store: the transcript holds an earlier HUMAN 'X',
 * then every runner send the engine accepted. */
class TranscriptEngine extends MockScriptEngine {
  static transcript = new Map<string, string[]>();
  readonly judgedOccurrences: number[] = [];
  constructor(
    opts: MockEngineOptions,
    private verdict: RecoveryJudgment['verdict'] = 'not-delivered',
  ) {
    super(opts);
  }
  async promptOccurrences(args: { sessionId: string; prompt: string }): Promise<number | undefined> {
    return (TranscriptEngine.transcript.get(args.sessionId) ?? []).filter((p) => p === args.prompt).length;
  }
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    const onAccepted = args.onAccepted;
    return super.send({
      ...args,
      onAccepted: async (sid) => {
        // A ② continue sends a nudge, not the instruction's own text.
        if (args.mode !== 'continue') TranscriptEngine.transcript.set(sid, [...(TranscriptEngine.transcript.get(sid) ?? []), args.prompt]);
        await onAccepted?.(sid);
      },
    });
  }
  override async judge(args: { occurrence: number }): Promise<RecoveryJudgment> {
    this.judgedOccurrences.push(args.occurrence);
    return this.verdict === 'interrupted'
      ? { verdict: 'interrupted', evidence: { transcriptFound: true, userRecordCount: 2, assistantInTurn: 0 } }
      : { verdict: 'not-delivered', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 0 } };
  }
}

describe('v2 #1 — recovery judges the occurrence the transcript held when the prompt went out', () => {
  const src = `const s = await api.session({ id: 'S1' }); return await s.prompt('X');`;
  const failX = (times: number): MockEngineOptions => ({
    failFor: (p) => (p === 'X' ? { phase: 'after-accept', times } : undefined),
  });

  it('a same-text turn the person sent earlier shifts the judged occurrence', { timeout: LONG }, async () => {
    TranscriptEngine.transcript = new Map([['S1', ['X']]]);
    const ledger = new SessionOwnershipLedger();
    const { runner: g1 } = makeRunner('v2-occ', new TranscriptEngine(failX(Infinity)), { ownershipLedger: ledger });
    expect((await g1.start(src)).status).toBe('error-paused');
    const engine2 = new TranscriptEngine({});
    const { runner: g2 } = makeRunner('v2-occ', engine2, { ownershipLedger: ledger });
    expect((await g2.resume(src)).status).toBe('completed');
    // The person's earlier 'X' is occurrence 1 — this call's is the 2nd. The
    // runner's own records hold no completion, so it judged occurrence 1:
    // the person's old turn, harvested as this call's answer.
    expect(engine2.judgedOccurrences).toEqual([2]);
  });

  it('a ② continue that dies keeps the original attempt\'s occurrence', { timeout: LONG }, async () => {
    TranscriptEngine.transcript = new Map([['S1', ['X']]]);
    const ledger = new SessionOwnershipLedger();
    const { runner: g1 } = makeRunner('v2-occ-c', new TranscriptEngine(failX(Infinity)), { ownershipLedger: ledger });
    expect((await g1.start(src)).status).toBe('error-paused');
    const engine2 = new TranscriptEngine(failX(Infinity), 'interrupted');
    const { runner: g2 } = makeRunner('v2-occ-c', engine2, { ownershipLedger: ledger });
    expect((await g2.resume(src)).status).toBe('error-paused');
    expect(engine2.judgedOccurrences).toEqual([2]);
    const engine3 = new TranscriptEngine({});
    const { runner: g3 } = makeRunner('v2-occ-c', engine3, { ownershipLedger: ledger });
    expect((await g3.resume(src)).status).toBe('completed');
    // Still the original's occurrence — the transcript now holds both the
    // person's 'X' and the interrupted original, and no third 'X' was sent.
    expect(engine3.judgedOccurrences).toEqual([2]);
  });
});

describe('v2 #1 — the codex count before a send matches the judge\'s occurrence rule', () => {
  const SID = 'cx-occ-session';
  const line = (ordinal: number, payload: object, type = 'response_item') => JSON.stringify({ timestamp: '2026-10-26T00:00:00.000Z', ordinal, type, payload });
  const msg = (role: string, text: string, turnId: string) => ({
    type: 'message',
    role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  });

  it('a person\'s earlier same-text turn is counted, and the next occurrence is not that turn', async () => {
    const dir = join(getHome(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const rollout = join(dir, 'rollout-v2-occ.jsonl');
    writeFileSync(rollout, [
      line(0, msg('user', 'X', 't1')),
      line(1, { type: 'task_started', turn_id: 't1' }, 'event_msg'),
      line(2, msg('assistant', 'OLD HUMAN ANSWER', 't1')),
      line(3, { type: 'task_complete', turn_id: 't1', last_agent_message: 'OLD HUMAN ANSWER' }, 'event_msg'),
    ].join('\n') + '\n', 'utf8');
    const prior = await codexPromptOccurrences(rollout, SID, 'X');
    expect(prior).toBe(1);
    expect(await codexPromptOccurrences(rollout, SID, 'Z')).toBe(0);
    expect(await codexPromptOccurrences(null, SID, 'X')).toBe(0);
    // The runner's 'X' died before reaching the rollout: occurrence prior+1
    // is provably not there — never the person's old answer.
    const judged = await judgeCodexSession({ rolloutPath: rollout, sessionId: SID, prompt: 'X', occurrence: prior + 1 });
    expect(judged.verdict).toBe('not-delivered');
  });
});

// ------------------------------------- #2 saveAs after a divergence runs fresh

describe('v2 #2 — a saveAs the edited timeline reaches again binds the name again', () => {
  it('the later load by that name goes to this run\'s session, not another run\'s rebinding', { timeout: LONG }, async () => {
    const engine = new LoggingEngine();
    const ledger = new SessionOwnershipLedger();
    const body = (first: string) => `
      const s = await api.session();
      await s.prompt('${first}');
      await s.saveAs('alias');
      await s.prompt('p');
      const t = await api.session({ name: 'alias' });
      await t.prompt('target');
      return 1;
    `;
    const { runner: g1 } = makeRunner('v2-saveas', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 2 });
    expect((await g1.start(body('old'))).status).toBe('paused');
    const a = engine.log.find((l) => l.prompt === 'p')!.sessionId;
    expect(a).toBeTruthy();
    // Another run rebinds the shared name meanwhile.
    new NamedSessionStore(TEST_PROJECT).bind('alias', 'B-other');
    const { runner: g2 } = makeRunner('v2-saveas', engine, { ownershipLedger: ledger });
    expect((await g2.resume(body('new'))).status).toBe('completed');
    expect(engine.log.find((l) => l.prompt === 'target')!.sessionId).toBe(engine.log.find((l) => l.prompt === 'new')!.sessionId);
    expect(new NamedSessionStore(TEST_PROJECT).resolve('alias')).not.toBe('B-other');
  });

  it('a replayed saveAs still leaves another run\'s later rebinding alone (2nd-pass #20)', { timeout: LONG }, async () => {
    const engine = new LoggingEngine();
    const ledger = new SessionOwnershipLedger();
    const src = `
      const s = await api.session();
      await s.prompt('one');
      await s.saveAs('alias2');
      await s.prompt('two');
      await s.prompt('three');
      return 1;
    `;
    const { runner: g1 } = makeRunner('v2-saveas-replay', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 2 });
    expect((await g1.start(src)).status).toBe('paused');
    expect(g1.events.some((e) => e.startsWith('session-saved-as alias2'))).toBe(true);
    new NamedSessionStore(TEST_PROJECT).bind('alias2', 'C-other');
    const { runner: g3 } = makeRunner('v2-saveas-replay', engine, { ownershipLedger: ledger });
    expect((await g3.resume(src)).status).toBe('completed');
    expect(g3.events.some((e) => e.startsWith('session-saved-as-replayed alias2'))).toBe(true);
    expect(new NamedSessionStore(TEST_PROJECT).resolve('alias2')).toBe('C-other');
  });
});

// ------------------------------------- #3 a child resumed alone draws from the tree pool

describe('v2 #3 — a child attached on its own after a restart spends from the tree pool', () => {
  it('the standalone child runner shares the root\'s pool, seeded from the whole tree', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree(
      { c: `const s = await api.session(); await s.prompt('k1'); await s.prompt('k2'); return 1;` },
      { delayFor: (p) => (p === 'k1' ? 300 : 0) },
    );
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: `return await api.run('c');`, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(`return await api.run('c');`);
    await waitFor(() => engine.log.some((l) => l.prompt === 'k1'));
    await runner.pause();
    const childId = childIdOf(runner);
    await waitFor(() => registry.get(TEST_PROJECT, childId)!.runner!.state === 'paused');
    // "Restart": only the child is attached (a person resumes it first).
    const reg2 = new ScriptRunnerRegistry();
    reg2.restore(TEST_PROJECT);
    const shared2 = { ...shared, ownershipLedger: new SessionOwnershipLedger() };
    const child2 = reg2.attachRunner(TEST_PROJECT, childId, engine, shared2)!;
    const root2 = reg2.get(TEST_PROJECT, runner['store'].instanceId)?.runner;
    expect(root2).toBeDefined();
    expect(child2['budgetPool']).toBe(root2!['budgetPool']);
    // The spawn and k1's intent — the whole tree's recorded spend.
    expect(child2['budgetPool'].used).toBe(2);
  });
});

// ------------------------------------- #4 the release cascade keeps a live owner's lock

describe('v2 #4 — a member never releases a lock whose owner lives outside its own subtree', () => {
  it('the root\'s failed release record leaves the session locked', { timeout: LONG }, async () => {
    const { registry, engine, ledger, shared, childSpawner } = tree(
      { c: `const t = await api.session(); await t.prompt('k1'); await t.prompt('k2'); return 1;` },
      { delayFor: (p) => (p === 'k1' ? 300 : 0) },
    );
    const src = `const s = await api.session(); await s.prompt('a'); return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => engine.log.some((l) => l.prompt === 'k1'));
    await runner.pause();
    const childId = childIdOf(runner);
    await waitFor(() => registry.get(TEST_PROJECT, childId)!.runner!.state === 'paused');
    const s = engine.log.find((l) => l.prompt === 'a')!.sessionId ?? runner.ownedSessionIds()[0];
    expect(ledger.isOwned(s)).toBe(true);
    const store = runner['store'];
    const append = store.append.bind(store);
    store.append = (record) => {
      if (record.type === 'session-user-released') throw new Error('ENOSPC: no space left on device');
      append(record);
    };
    expect(() => runner.releaseSession(s)).toThrow();
    // "A failed record changes nothing — the person retries" (11th pass).
    expect(ledger.isOwned(s)).toBe(true);
  });
});

// ------------------------------------- #5 a failed lock-table write is retried on its own

describe('v2 #5 — a lock-table write that failed lands without waiting for another change', () => {
  it('the retry writes the lock after the blocker clears', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    persistRunnerLocks(ledger);
    mkdirSync(getInstanceDir(TEST_PROJECT, 'member-1'), { recursive: true });
    const table = `${getProjectDir(TEST_PROJECT)}/session-locks.json`;
    // A file held by an indexer: the temp path cannot be written.
    mkdirSync(`${table}.tmp`, { recursive: true });
    ledger.own('S5', { instanceId: 'member-1', memberInstanceId: 'member-1', projectSlug: TEST_PROJECT, hooks: { pendingRequestId: () => undefined } });
    expect(existsSync(table) && 'S5' in readLockTable(TEST_PROJECT)).toBe(false);
    rmSync(`${table}.tmp`, { recursive: true, force: true });
    expect(await waitFor(() => existsSync(table) && 'S5' in readLockTable(TEST_PROJECT), 5000)).toBe(true);
    expect(JSON.parse(readFileSync(table, 'utf8')).S5.memberInstanceId).toBe('member-1');
  });
});

// ------------------------------------- #6 a spawn whose record failed ends its child

describe('v2 #6 — a child whose spawn record could not be written is aborted', () => {
  it('no \'created\' orphan outside the tree', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({ c: `return 1;` });
    const src = `return await api.run('c');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const store = runner['store'];
    const append = store.append.bind(store);
    store.append = (record) => {
      if (record.type === 'child-spawned') throw new Error('ENOSPC: no space left on device');
      append(record);
    };
    expect((await within(runner.start(src), 10_000)).status).toBe('error-paused');
    const rootId = store.instanceId;
    const children = registry.list(TEST_PROJECT).filter((d) => d.parentInstanceId === rootId);
    expect(children).toHaveLength(1);
    expect(children[0].state).toBe('aborted');
  });
});

// ------------------------------------- #7 a slot wait ends with its container

describe('v2 #7 — a turn-slot wait can be called off', () => {
  it('an aborted waiter leaves the queue and never takes a slot', async () => {
    const slots = new TurnSlots(1);
    await slots.acquire();
    const off = new AbortController();
    const waiting = slots.acquire(off.signal);
    off.abort(new Error('stopped'));
    await expect(within(waiting, 1000)).rejects.toThrow('stopped');
    expect(slots['waiters']).toHaveLength(0);
    slots.release();
    expect(slots.slotsInUse).toBe(0);
  });

  it('stopping a run drops its prompt from the slot queue', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    await slots.acquire(); // every slot held elsewhere, for a long time
    const { runner } = makeRunner('v2-slots', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger(), turnSlots: slots });
    void runner.start(`const s = await api.session(); return await s.prompt('q');`);
    expect(await waitFor(() => slots['waiters'].length === 1, 10_000)).toBe(true);
    runner.abort('stopped by the person');
    expect(await waitFor(() => slots['waiters'].length === 0, 2000)).toBe(true);
    slots.release();
  });
});

// ------------------------------------- #8 / #9 acquisition request keys

describe('v2 #8 — a name holding a key separator is not another call\'s key', () => {
  it('editing {name:\'x+mode:default\'} to {name:\'x\', permissionMode:\'default\'} diverges', { timeout: LONG }, async () => {
    const names = new NamedSessionStore(TEST_PROJECT);
    names.bind('x+mode:default', 'A8');
    names.bind('x', 'B8');
    const engine = new LoggingEngine();
    const ledger = new SessionOwnershipLedger();
    const body = (opts: string) => `const s = await api.session(${opts}); await s.prompt('one'); await s.prompt('two'); return 1;`;
    const { runner: g1 } = makeRunner('v2-key', engine, { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 });
    expect((await g1.start(body(`{ name: 'x+mode:default' }`))).status).toBe('paused');
    const from = engine.log.length;
    const { runner: g2 } = makeRunner('v2-key', engine, { ownershipLedger: ledger });
    expect((await g2.resume(body(`{ name: 'x', permissionMode: 'default' }`))).status).toBe('completed');
    expect(engine.log.slice(from).map((l) => `${l.sessionId}:${l.prompt}`)).toEqual(['B8:one', 'B8:two']);
  });
});

describe('v2 #9 — an id no primitive conversion fits is the call\'s own defined error', () => {
  it('the script catches it instead of the run error-pausing', { timeout: LONG }, async () => {
    const { runner } = makeRunner('v2-badid', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(`
      try { await api.session({ id: { toString: null } }); } catch (e) { return 'caught:' + e.code; }
      return 'not thrown';
    `);
    expect(out.status === 'completed' ? out.value : out).toBe('caught:SCRIPT_RUNNER_INVALID_STATE');
  });

  // Verify v2 #9 residual: the run() family built its failure key the same
  // way, from a name no primitive conversion fits.
  it('a run() name no primitive conversion fits is caught too', { timeout: LONG }, async () => {
    const { registry, engine, shared, childSpawner } = tree({ c: `return 1;` });
    const src = `
      try { await api.run({ toString: null }); } catch (e) { return 'caught:' + e.code; }
      return 'not thrown';
    `;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const out = await runner.start(src);
    expect(out.status === 'completed' ? out.value : out).toBe('caught:SCRIPT_RUNNER_INVALID_STATE');
    // The delivered failure is recorded under a key no string name can
    // produce (every string-name key holds a NUL separator).
    const failed = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId)
      .load()
      .find((r) => r.type === 'call-failed') as { op?: string; prompt: string } | undefined;
    expect(failed?.op).toBe('child');
    expect(failed?.prompt.includes('\u0000')).toBe(false);
  });
});

describe('v2 #11 — auto is its own step between acceptEdits and Bypass', () => {
  it('an acceptEdits ceiling refuses auto; an auto ceiling allows acceptEdits but not Bypass', () => {
    expect(permissionModeWidens('acceptEdits', 'auto')).toBe(true);
    expect(permissionModeWidens('auto', 'acceptEdits')).toBe(false);
    expect(permissionModeWidens('auto', 'bypassPermissions')).toBe(true);
    // The MCP clamp and the R3 judgment read the same order (RU-05.1 v2 #3).
    expect(clampPermissionMode('acceptEdits', 'auto').ok).toBe(false);
    expect(clampPermissionMode('auto', 'acceptEdits')).toEqual({ ok: true, mode: 'acceptEdits' });
    expect(clampPermissionMode('auto', 'bypassPermissions').ok).toBe(false);
  });

  it('the narrower of two distinct ceilings does not depend on argument order', () => {
    const ranked = ['default', 'acceptEdits', 'auto', 'bypassPermissions'];
    for (const a of ranked) {
      for (const b of ranked) {
        if (a === b) continue;
        expect(permissionModeWidens(a, b) !== permissionModeWidens(b, a), `${a} vs ${b}`).toBe(true);
      }
    }
  });

  it('a run under an acceptEdits ceiling cannot open an auto session', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('v2-11-ceiling', engine, { permissionModeCeiling: 'acceptEdits' });
    const out = await runner.start(`
      const results = [];
      try { await api.session({ permissionMode: 'auto' }); results.push('opened'); } catch (e) { results.push(e.code); }
      const s = await api.session({ permissionMode: 'acceptEdits' });
      await s.prompt('equal');
      results.push('equal-ok');
      return results;
    `);
    expect(out.status === 'completed' ? out.value : out).toEqual(['SCRIPT_RUNNER_INVALID_STATE', 'equal-ok']);
    expect(engine.sendPermissionModes).toEqual(['acceptEdits']);
  });
});
