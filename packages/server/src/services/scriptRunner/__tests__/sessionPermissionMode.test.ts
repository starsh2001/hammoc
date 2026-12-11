/**
 * 2026-10 unattended-mode change — session({ permissionMode }) surface,
 * per-turn mode/ceiling transport, and the approval-path wiring that makes
 * contract ③'s approval-response exception reachable.
 *
 * ⑴ Policy: the runner's mode vocabulary/widen judgment cannot drift from
 *    the product sources (shared PermissionMode / utils clampPermissionMode).
 * ⑵ Validation: out-of-vocabulary values, the codex combination, and a
 *    ceiling-widening request are defined errors — never a silent ignore.
 * ⑶ Transport: the acquisition-fixed mode and the instance ceiling ride
 *    every EngineSendArgs; absent mode = adapter-side default resolution.
 * ⑷ Replay identity: the mode is call content — same-mode resumes replay,
 *    a mode edit diverges (the 55.3 engine-option principle).
 * ⑸ Approval park: a parked request registers with the ownership hooks
 *    (exactly its response passes the gate, multi-request included) and the
 *    host's turn-timeout clock stops while the wait is open.
 * ⑹ Story 58.2: `plan` widens no ceiling (the project_ask guarantee), and
 *    the unattended flag takes the ceiling's path — meta (only when set),
 *    restart re-read, every send, child inheritance.
 *
 * JUNCTION coverage only: the mock engine observes what the host hands the
 * engine port; no real turn runs here.
 */
import { describe, expect, it } from 'vitest';
import { PERMISSION_MODE_VALUES, clampPermissionMode } from '../../../utils/mcpToolPolicy.js';
import { MockScriptEngine } from '../mockEngine.js';
import { SESSION_PERMISSION_MODES, permissionModeWidens } from '../policy.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { CheckpointStore } from '../checkpointStore.js';
import { judgeSessionInput, SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment, ScriptEngine } from '../types.js';
import { makeRunner, outcomesByKey, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

describe('⑴ policy — no drift from the product-side permission sources', () => {
  it('SESSION_PERMISSION_MODES equals the shared PermissionMode vocabulary', () => {
    expect([...SESSION_PERMISSION_MODES].sort()).toEqual([...PERMISSION_MODE_VALUES].sort());
  });

  it('permissionModeWidens(c, r) is exactly clampPermissionMode(c, r) refusing', () => {
    for (const ceiling of PERMISSION_MODE_VALUES) {
      for (const requested of PERMISSION_MODE_VALUES) {
        expect(
          permissionModeWidens(ceiling, requested),
          `ceiling=${ceiling} requested=${requested}`,
        ).toBe(!clampPermissionMode(ceiling, requested).ok);
      }
    }
  });
});

describe('⑵ session({ permissionMode }) validation — defined errors', () => {
  it('rejects an out-of-vocabulary value', { timeout: LONG }, async () => {
    const { runner } = makeRunner('pm-vocab', new MockScriptEngine());
    const out = await runner.start(`
      try { await api.session({ permissionMode: 'yolo' }); return 'no-error'; } catch (e) { return e.code + '|' + e.message; }
    `);
    expect(out.status).toBe('completed');
    const value = String(out.status === 'completed' ? out.value : '');
    expect(value).toContain('SCRIPT_RUNNER_INVALID_STATE');
    expect(value).toContain("'dontAsk'");
  });

  it("rejects the codex combination — creation AND a load resolving to codex", { timeout: LONG }, async () => {
    const { runner } = makeRunner('pm-codex', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveSessionProvider: async (sid) => (sid === 'cx-1' ? 'codex' : 'claude'),
    });
    const out = await runner.start(`
      const codes = [];
      try { await api.session({ engine: 'codex', permissionMode: 'default' }); } catch (e) { codes.push(e.code); }
      try { await api.session({ id: 'cx-1', permissionMode: 'default' }); } catch (e) { codes.push(e.code); }
      return codes;
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : []).toEqual([
      'SCRIPT_RUNNER_INVALID_STATE',
      'SCRIPT_RUNNER_INVALID_STATE',
    ]);
  });

  it('a ceilinged instance refuses a wider mode and allows narrow/equal ones', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('pm-ceiling', engine, { permissionModeCeiling: 'default' });
    const out = await runner.start(`
      const results = [];
      try { await api.session({ permissionMode: 'bypassPermissions' }); results.push('no-error'); } catch (e) { results.push(e.code + '|' + e.message.includes('ceiling')); }
      const ok = await api.session({ permissionMode: 'plan' });
      await ok.prompt('narrow');
      results.push('narrow-ok');
      return results;
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : []).toEqual([
      'SCRIPT_RUNNER_INVALID_STATE|true',
      'narrow-ok',
    ]);
  });
});

describe('⑶ transport — mode and ceiling reach the engine port', () => {
  it('the acquisition-fixed mode rides every send; absent = undefined (adapter default)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('pm-axis', engine);
    const out = await runner.start(`
      const fixed = await api.session({ permissionMode: 'acceptEdits' });
      await fixed.prompt('p1');
      await fixed.prompt('p2');
      const plain = await api.session();
      await plain.prompt('p3');
      return 'done';
    `);
    expect(out.status).toBe('completed');
    expect(engine.sendPermissionModes).toEqual(['acceptEdits', 'acceptEdits', undefined]);
  });

  it('the instance ceiling rides every send', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('pm-ceiling-axis', engine, { permissionModeCeiling: 'default' });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('p1');
      return 'done';
    `);
    expect(out.status).toBe('completed');
    expect(engine.sendPermissionCeilings).toEqual(['default']);
  });
});

describe('⑷ replay identity — the mode is call content', () => {
  const src = `
    const s = await api.session({ permissionMode: 'default' });
    await s.prompt('p1');
    await s.prompt('p2');
    return 'done';
  `;

  it('a same-mode resume replays the acquisition (reuse, not reinterpretation)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('pm-resume', new MockScriptEngine(), { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(src)).status).toBe('paused');
    const engine2 = new MockScriptEngine();
    const { runner: resumed } = makeRunner('pm-resume', engine2);
    const out = await resumed.resume(src);
    expect(out.status).toBe('completed');
    expect(outcomesByKey(resumed).get('main:0')).toBe('cache');
    expect(resumed.events.some((e) => e.startsWith('session-replayed'))).toBe(true);
    expect(engine2.sendPermissionModes).toEqual(['default']); // p2 only, still on the fixed mode
  });

  it('a mode edit DIVERGES the acquisition like an edited prompt', { timeout: LONG }, async () => {
    const { runner } = makeRunner('pm-edit', new MockScriptEngine(), { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(src)).status).toBe('paused');
    const engine2 = new MockScriptEngine();
    const { runner: resumed } = makeRunner('pm-edit', engine2);
    const out = await resumed.resume(src.replace("{ permissionMode: 'default' }", ''));
    expect(out.status).toBe('completed');
    expect(resumed.events.some((e) => e.startsWith('path-diverged session main:0'))).toBe(true);
    expect(engine2.sendPermissionModes).toEqual([undefined, undefined]);
  });
});

/** Engine whose one send PARKS on an approval until the test settles it —
 * the junction stand-in for a runner turn waiting on a human response. */
class ParkingEngine implements ScriptEngine {
  readonly name = 'parking';
  callCount = 0;
  parked = false;
  private settleWait: (() => void) | null = null;
  private args: EngineSendArgs | null = null;

  async createSession(): Promise<string | null> {
    return 'park-session';
  }

  async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.callCount++;
    this.args = args;
    await args.onAccepted?.('park-session');
    args.onApprovalRequest?.('park-session', 'req-1');
    args.onApprovalRequest?.('park-session', 'req-2');
    this.parked = true;
    await new Promise<void>((resolve) => {
      this.settleWait = resolve;
      args.abortSignal?.addEventListener('abort', () => resolve());
    });
    return { sessionId: 'park-session', response: 'approved-and-done' };
  }

  /** The test's "user answered" trigger. */
  settle(): void {
    this.args?.onApprovalSettled?.('park-session', 'req-1');
    this.args?.onApprovalSettled?.('park-session', 'req-2');
    this.settleWait?.();
  }

  async judge(): Promise<RecoveryJudgment> {
    throw new Error('not a recovery scenario');
  }
}

describe('⑸ approval park — ownership gate + turn-clock stop', () => {
  it('exactly the parked requests pass the gate while parked; the clock stops', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new ParkingEngine();
    // Warning threshold far shorter than the parked wait: only the clock
    // stop keeps the false hang-risk warning from firing.
    const { runner } = makeRunner('pm-park', engine, {
      ownershipLedger: ledger,
      engineTurnWarningMs: 300,
    });
    const done = runner.start(`
      const s = await api.session();
      return await s.prompt('need-approval');
    `);
    expect(await waitFor(() => engine.parked, 20_000)).toBe(true);

    // The session is runner-owned: a plain turn is refused…
    expect(judgeSessionInput({ sessionId: 'park-session', kind: 'turn' }, ledger).allowed).toBe(false);
    // …but BOTH parked requests' responses pass (contract ③, multi-request),
    // and an unrelated request id does not.
    expect(
      judgeSessionInput({ sessionId: 'park-session', kind: 'approval-response', requestId: 'req-1' }, ledger).allowed,
    ).toBe(true);
    expect(
      judgeSessionInput({ sessionId: 'park-session', kind: 'approval-response', requestId: 'req-2' }, ledger).allowed,
    ).toBe(true);
    expect(
      judgeSessionInput({ sessionId: 'park-session', kind: 'approval-response', requestId: 'req-x' }, ledger).allowed,
    ).toBe(false);

    // Parked well past the 300ms warning threshold — the stopped clock is
    // what keeps the false hang-risk warning from firing.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(runner.state).toBe('running');
    expect(runner.events.some((e) => e.startsWith('engine-turn-hang-risk'))).toBe(false);

    engine.settle();
    const out = await done;
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('approved-and-done');

    // Settled: BOTH wait states were consumed (the settle, not the tree-end
    // release, is what cleared them), and the completed tree handed the
    // session back — unowned, so the gate no longer applies at all.
    expect(runner.events.filter((e) => e.startsWith('pending-request-consumed'))).toHaveLength(2);
    expect(ledger.isOwned('park-session')).toBe(false);
  });

  it('the single-id hook fallback still judges (stand-in owners)', () => {
    const ledger = new SessionOwnershipLedger();
    ledger.own('s-1', {
      instanceId: 'i-1',
      projectSlug: 'p',
      hooks: { pendingRequestId: () => 'only-req' },
    });
    expect(judgeSessionInput({ sessionId: 's-1', kind: 'approval-response', requestId: 'only-req' }, ledger).allowed).toBe(true);
    expect(judgeSessionInput({ sessionId: 's-1', kind: 'approval-response', requestId: 'other' }, ledger).allowed).toBe(false);
  });
});

describe('⑹ Story 58.2 — plan never widens; the unattended flag rides the ceiling path', () => {
  it('permissionModeWidens(ceiling, plan) is false for every ceiling (+ the dontAsk fallback)', () => {
    for (const ceiling of [...SESSION_PERMISSION_MODES, 'dontAsk']) {
      expect(permissionModeWidens(ceiling, 'plan'), `ceiling=${ceiling}`).toBe(false);
    }
  });

  const ONE_TURN = `
    const s = await api.session({ permissionMode: 'plan' });
    return await s.prompt('q');
  `;

  it('persists in meta only when set, and rides every send', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine();
    const flagged = registry.create({ projectSlug: TEST_PROJECT, source: ONE_TURN, engine, unattended: true });
    const plain = registry.create({ projectSlug: TEST_PROJECT, source: ONE_TURN, engine });
    const flaggedMeta = new CheckpointStore(TEST_PROJECT, flagged.descriptor.instanceId).readMeta();
    const plainMeta = new CheckpointStore(TEST_PROJECT, plain.descriptor.instanceId).readMeta();
    expect(flaggedMeta?.unattended).toBe(true);
    expect(plainMeta).not.toHaveProperty('unattended');

    expect((await flagged.runner.start(ONE_TURN)).status).toBe('completed');
    expect((await plain.runner.start(ONE_TURN)).status).toBe('completed');
    expect(engine.sendUnattended).toEqual([true, undefined]);
  });

  it('a runner rebuilt over the persisted meta (restart) still sends unattended', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const created = registry.create({ projectSlug: TEST_PROJECT, source: ONE_TURN, engine: new MockScriptEngine(), unattended: true });
    const engine = new MockScriptEngine();
    const { runner } = makeRunner(created.descriptor.instanceId, engine);
    expect((await runner.start(ONE_TURN)).status).toBe('completed');
    expect(engine.sendUnattended).toEqual([true]);
  });

  it('children inherit it — in their own meta and on their sends', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine();
    const shared = { ownershipLedger: new SessionOwnershipLedger(), resolveScript: (name: string) => (name === 'kid' ? ONE_TURN : undefined) };
    const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const src = `
      const s = await api.session();
      await s.prompt('root');
      return await api.run('kid', {});
    `;
    const root = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine,
      unattended: true,
      runnerOptions: { ...shared, childSpawner: spawner },
    });
    expect((await root.runner.start(src)).status).toBe('completed');
    const kids = registry.list(TEST_PROJECT).filter((d) => d.parentInstanceId === root.descriptor.instanceId);
    expect(kids).toHaveLength(1);
    expect(new CheckpointStore(TEST_PROJECT, kids[0].instanceId).readMeta()?.unattended).toBe(true);
    expect(engine.sendUnattended).toEqual([true, true]);
  });
});

describe('run level — fixed at launch, rides the ceiling path', () => {
  const ONE_TURN = `
    const s = await api.session();
    return await s.prompt('q');
  `;

  it('persists in meta, survives a restart and rides every send', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const created = registry.create({ projectSlug: TEST_PROJECT, source: ONE_TURN, engine: new MockScriptEngine(), runLevel: 'auto' });
    expect(new CheckpointStore(TEST_PROJECT, created.descriptor.instanceId).readMeta()?.runLevel).toBe('auto');
    const engine = new MockScriptEngine();
    const { runner } = makeRunner(created.descriptor.instanceId, engine);
    expect((await runner.start(ONE_TURN)).status).toBe('completed');
    expect(engine.sendRunLevels).toEqual(['auto']);
  });

  it('children inherit it — in their own meta and on their sends', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const engine = new MockScriptEngine();
    const shared = { ownershipLedger: new SessionOwnershipLedger(), resolveScript: (name: string) => (name === 'kid' ? ONE_TURN : undefined) };
    const spawner = registry.childSpawner(TEST_PROJECT, engine, shared);
    const src = `
      const s = await api.session();
      await s.prompt('root');
      return await api.run('kid', {});
    `;
    const root = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine,
      runLevel: 'bypassPermissions',
      runnerOptions: { ...shared, childSpawner: spawner },
    });
    expect((await root.runner.start(src)).status).toBe('completed');
    const kids = registry.list(TEST_PROJECT).filter((d) => d.parentInstanceId === root.descriptor.instanceId);
    expect(new CheckpointStore(TEST_PROJECT, kids[0].instanceId).readMeta()?.runLevel).toBe('bypassPermissions');
    expect(engine.sendRunLevels).toEqual(['bypassPermissions', 'bypassPermissions']);
  });
});
