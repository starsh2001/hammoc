/**
 * RU-14 10th-pass verdict fixes — regression suite
 * (docs/code-review/RU-14.verdict.10.md). Numbers reference that verdict.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({ buildStreamCallbacks: vi.fn() }));
vi.mock('../../chatService.js', () => ({ ChatService: vi.fn() }));
vi.mock('../../sessionService.js', () => ({ sessionService: { getSessionsDir: () => '' } }));

import { CheckpointStore } from '../checkpointStore.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { ProductScriptEngine } from '../productEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

class CountingEngine extends MockScriptEngine {
  readonly sends = new Map<string, number>();
  override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.sends.set(args.prompt, (this.sends.get(args.prompt) ?? 0) + 1);
    return super.send(args);
  }
}

function tree(scripts: Record<string, string>, engineOpts?: MockEngineOptions) {
  const registry = new ScriptRunnerRegistry();
  const engine = new CountingEngine(engineOpts);
  const ledger = new SessionOwnershipLedger();
  const shared = { ownershipLedger: ledger, resolveScript: (n: string) => scripts[n] };
  const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
  return { registry, engine, ledger, shared, childSpawner };
}

const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))]);

// ------------------------------------------ #1 the spawn path refuses an unfinished turn

describe('10th #1 — a spawned turn that ended without a turn-ending result is not an answer', () => {
  it("the spawned turn's own end carries the stream signal to the detached caller", { timeout: LONG }, async () => {
    const websocket = await import('../../../handlers/websocket.js');
    // ISSUE-161: read from THIS turn's end — not the session's last-turn
    // ledger, which a user turn after it would overwrite.
    (websocket.spawnSessionTurn as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      sessionId: 'SP10',
      turn: { ended: Promise.resolve({ unfinished: true }), stop: vi.fn() },
    });
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
    await expect(
      engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_ENGINE_ERROR', message: expect.stringContaining('without a turn-ending result') });
  });
});

// ------------------------------------------ #3 a checkpoint write failure is host-side

describe('10th #3 — a failed checkpoint append never becomes the call\'s failure', () => {
  it('the completed turn is not recorded as an error; the instance error-pauses and the resume replays it', { timeout: LONG }, async () => {
    const engine = new CountingEngine();
    const src = `const s = await api.session(); const r = await s.prompt('a'); return r;`;
    const { store, runner } = makeRunner('wrfail10', engine, {});
    const append = store.append.bind(store);
    let failOnce = true;
    store.append = (r) => {
      if (r.type === 'completed' && failOnce) {
        failOnce = false;
        throw new Error('EBUSY: resource busy');
      }
      append(r);
    };
    const out = await runner.start(src);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toMatch(/checkpoint write failed/);
    // Nothing was handed to the script — no call-failed on disk.
    expect(store.load().filter((r) => r.type === 'call-failed')).toEqual([]);
    // The resume re-judges: the mock judge is not wired, so a resend engine
    // answers again — what matters is the call is NOT a frozen failure.
    const judging = new (class extends CountingEngine {
      override async judge() {
        return { verdict: 'not-delivered' as const, evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
      }
    })();
    const { runner: again } = makeRunner('wrfail10', judging, {});
    const out2 = await again.resume(src);
    expect(out2.status).toBe('completed');
  });
});

// ------------------------------------------ #4 resume reaches error-paused children

describe('10th #4 — resuming an awaiting-children root resumes its error-paused child', () => {
  it('the fixed child completes and the root settles', { timeout: LONG }, async () => {
    const scripts: Record<string, string> = {
      kid: `const c = await api.session(); await c.prompt('bad'); return await c.prompt('k2');`,
    };
    const registry = new ScriptRunnerRegistry();
    const engine = new (class extends CountingEngine {
      override async judge() {
        return { verdict: 'not-delivered' as const, evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
      }
    })({ failFor: (p) => (p === 'bad' ? { phase: 'after-accept', times: 1 } : undefined) });
    const shared = { ownershipLedger: new SessionOwnershipLedger(), resolveScript: (n: string) => scripts[n] };
    const childSpawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const src = `api.run('kid'); const s = await api.session(); await s.prompt('x'); return 'root-done';`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    expect(await waitFor(() => runner.state === 'awaiting-children', 10_000)).toBe(true);
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    const kid = registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!;
    expect(await waitFor(() => kid.state === 'error-paused', 10_000)).toBe(true);
    runner.cascadeResume();
    const out = await within(done, 15_000);
    expect(out.status === 'completed' ? out.value : out).toBe('root-done');
    expect(engine.sends.get('k2')).toBe(1);
  });
});

// ------------------------------------------ #5 a retracted CHILD_ABORTED retries fresh

describe('10th #5 — an aborted child whose failure was retracted is replaced on resume', () => {
  it('the resume spawns a fresh child instead of re-throwing forever', { timeout: LONG }, async () => {
    const scripts: Record<string, string> = { kid: `const c = await api.session(); await c.prompt('k1'); return 5;` };
    const { registry, engine, shared, childSpawner } = tree(scripts, { delayFor: (p) => (p === 'k1' ? 800 : 0) });
    const src = `return await api.run('kid');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!.abort('user');
    expect((await within(done, 10_000)).status).toBe('error-paused'); // CHILD_ABORTED escaped, retracted
    const out = await within(runner.resume(src), 15_000);
    expect(out.status === 'completed' ? out.value : out).toBe(5);
    expect(runner.events.some((e) => e.startsWith('child-aborted-superseded'))).toBe(true);
  });
});

describe("10th verify — an aborted child's replacement takes over its sessions; an undelivered abort is delivered once", () => {
  it("the superseded child's loaded session is released for the replacement (F1)", { timeout: LONG }, async () => {
    const scripts: Record<string, string> = { kid: `const c = await api.session({ id: 'EXT-1' }); await c.prompt('k1'); return 6;` };
    const { registry, engine, shared, childSpawner } = tree(scripts, { delayFor: (p) => (p === 'k1' ? 800 : 0) });
    const src = `return await api.run('kid');`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!.abort('user');
    expect((await within(done, 10_000)).status).toBe('error-paused'); // delivered, uncaught, retracted
    const out = await within(runner.resume(src), 15_000);
    expect(out.status === 'completed' ? out.value : out).toBe(6); // the fresh kid loaded EXT-1 again
    expect(runner.events.some((e) => e.startsWith('superseded-child-lock-released'))).toBe(true);
  });

  it("a caught abort lets the script take the dead child's session over (verify-2 L2)", { timeout: LONG }, async () => {
    const scripts: Record<string, string> = { kid: `const c = await api.session({ id: 'EXT-2' }); await c.prompt('k1'); return 6;` };
    const { registry, engine, shared, childSpawner } = tree(scripts, { delayFor: (p) => (p === 'k1' ? 800 : 0) });
    const src = `try { return await api.run('kid'); } catch (e) {
      const s = await api.session({ id: 'EXT-2' }); return await s.prompt('p2'); }`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    const done = runner.start(src);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!.abort('user');
    const out = await within(done, 10_000);
    expect(out.status === 'completed' ? out.value : out).toMatch(/^r\(p2\)#/);
  });

  it('an abort the paused parent never received is delivered exactly once on resume (F2)', { timeout: LONG }, async () => {
    const scripts: Record<string, string> = { kid: `const c = await api.session(); await c.prompt('k1'); return 5;` };
    const { registry, engine, shared, childSpawner } = tree(scripts, { delayFor: (p) => (p === 'k1' ? 1000 : 0) });
    const src = `try { return await api.run('kid'); } catch (e) { return 'caught:' + e.code; }`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared, childSpawner } });
    void runner.start(src);
    await waitFor(() => (engine.sends.get('k1') ?? 0) === 1);
    const pausing = runner.pause();
    const spawn = new CheckpointStore(TEST_PROJECT, runner['store'].instanceId).load().find((r) => r.type === 'child-spawned') as { childInstanceId: string };
    registry.get(TEST_PROJECT, spawn.childInstanceId)!.runner!.abort('user');
    await pausing;
    // The parent was paused when the abort landed — nothing was delivered.
    const out = await within(runner.resume(src), 15_000);
    expect(out.status === 'completed' ? out.value : out).toBe('caught:SCRIPT_RUNNER_CHILD_ABORTED');
    // The cancelled work did NOT silently re-run.
    expect(engine.sends.get('k1')).toBe(1);
  });
});

// ------------------------------------------ #6 relock trusts a live runner

describe('10th #6 — a lost lock-table write does not re-lock what a live runner released', () => {
  it('a runtime restore leaves the released session free and heals the table', { timeout: LONG }, async () => {
    const { registry, engine, shared } = tree({}, { delayFor: (p) => (p === 'slow' ? 1200 : 0) });
    const src = `const s = await api.session(); await s.prompt('a'); await s.release();
      const t = await api.session(); await t.prompt('slow'); return 1;`;
    const { descriptor, runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine, runnerOptions: { ...shared } });
    const done = runner.start(src);
    expect(await waitFor(() => (engine.sends.get('slow') ?? 0) === 1, 10_000)).toBe(true);
    void runner.pause();
    const [sidS, sidT] = runner.events.filter((e) => e.startsWith('session-owned ')).map((e) => e.split(' ')[1]);
    expect(shared.ownershipLedger.isOwned(sidS)).toBe(false); // released by the script
    expect(shared.ownershipLedger.isOwned(sidT)).toBe(true);
    // The release's table write was lost: put the entry back by hand.
    const { readLockTable } = await import('../lockTable.js');
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const tablePath = join(home(), '.hammoc', 'script-runner', TEST_PROJECT, 'session-locks.json');
    const table = readLockTable(TEST_PROJECT);
    table[sidS] = { instanceId: descriptor.instanceId, memberInstanceId: descriptor.instanceId };
    writeFileSync(tablePath, JSON.stringify(table, null, 2), 'utf8');
    // A runtime restore (the child-attach path calls this) must not re-lock.
    registry.restore(TEST_PROJECT, shared.ownershipLedger);
    expect(shared.ownershipLedger.isOwned(sidS)).toBe(false);
    expect(readLockTable(TEST_PROJECT)[sidS]).toBeUndefined(); // healed
    expect(shared.ownershipLedger.isOwned(sidT)).toBe(true); // the live lock untouched
    await done;
  });
});

// ------------------------------------------ #8 a late completion records nothing

describe('10th #8 — a completion outliving its generation is not indexed', () => {
  it('an old turn resolving after the next generation launched records nothing (no stale replay)', { timeout: LONG }, async () => {
    let releaseTurn: (() => void) | undefined;
    const engine = new (class extends CountingEngine {
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        if (args.prompt === 'slow-old') {
          // Ignores the abort signal — resolves only when the test says so.
          await new Promise<void>((r) => (releaseTurn = r));
        }
        return super.send(args);
      }
    })();
    // The script throws while the turn is in flight → error-pause aborts the
    // attempt, but the engine ignores it; the turn resolves later.
    const v1 = `const s = await api.session(); const p = s.prompt('slow-old'); p.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100)); throw new Error('boom');`;
    const v2 = `const s = await api.session(); return await s.prompt('edited');`;
    const { store, runner } = makeRunner('lategen10', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const g1 = await runner.start(v1);
    expect(g1.status).toBe('error-paused');
    expect(releaseTurn).toBeDefined();
    // The NEXT generation launches; only then does the old turn resolve.
    const g2 = runner.resume(v2);
    expect(await waitFor(() => runner['generation'] === 2, 10_000)).toBe(true);
    releaseTurn!();
    const out = await within(g2, 10_000);
    expect(out.status === 'completed' ? out.value : out).toMatch(/^r\(edited\)#/);
    const completed = store.load().filter((r) => r.type === 'completed') as Array<{ prompt: string }>;
    expect(completed.some((r) => r.prompt === 'slow-old')).toBe(false);
  });
});
