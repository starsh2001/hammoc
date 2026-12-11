/**
 * Story 54.1 Tasks 5.4 / 6.3 — the injected load-target check and the
 * registry's product runner-option defaults (mock engine, zero cost).
 */
import { describe, expect, it } from 'vitest';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

/** Accepts only ids starting with `mine-`; counts every call. */
function verifier() {
  const calls: string[] = [];
  const verify = (sessionId: string) => {
    calls.push(sessionId);
    if (!sessionId.startsWith('mine-')) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.UNKNOWN_SESSION_ID, `session ${sessionId} belongs to another project`);
    }
  };
  return { calls, verify };
}

describe('54.1 Task 5 — load-target check on session({ id })', () => {
  it('a rejected load fails with the defined error and leaves no ownership trace', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { calls, verify } = verifier();
    const { runner } = makeRunner('lt-reject', new MockScriptEngine(), { ownershipLedger: ledger, verifyLoadTarget: verify });
    const out = await runner.start(`
      try { await api.session({ id: 'theirs-1' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_UNKNOWN_SESSION_ID');
    expect(calls).toEqual(['theirs-1']);
    expect(ledger.isOwned('theirs-1')).toBe(false);
    expect(runner.events.some((e) => e.startsWith('session-loaded'))).toBe(false);
  });

  it('an uncaught rejection error-pauses noisily like any call failure', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { verify } = verifier();
    const { runner } = makeRunner('lt-uncaught', new MockScriptEngine(), { ownershipLedger: ledger, verifyLoadTarget: verify });
    const out = await runner.start(`await api.session({ id: 'theirs-2' }); return 1;`);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_UNKNOWN_SESSION_ID');
    expect(ledger.isOwned('theirs-2')).toBe(false);
  });

  it('checks FRESH acquisitions only — the replay after a pause never calls it', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { calls, verify } = verifier();
    const opts = { ownershipLedger: ledger, verifyLoadTarget: verify, pauseAfterCompletedCalls: 1 };
    const src = `
      const s = await api.session({ id: 'mine-1' });
      await s.prompt('a');
      await s.prompt('b');
      return 'done';
    `;
    const { runner } = makeRunner('lt-replay', new MockScriptEngine(), opts);
    expect((await runner.start(src)).status).toBe('paused');
    expect(calls).toEqual(['mine-1']);
    const out = await runner.resume(src);
    expect(out.status).toBe('completed');
    expect(calls).toEqual(['mine-1']);
  });

  it('the provider guard runs first — an unsupported-provider session fails as unsupported, not unknown', { timeout: LONG }, async () => {
    // Story 55.3: 'codex' joined SUPPORTED_SESSION_PROVIDERS — the guard's
    // refusal example is now a provider the runner has never supported.
    const ledger = new SessionOwnershipLedger();
    const { calls, verify } = verifier();
    const { runner } = makeRunner('lt-order', new MockScriptEngine(), {
      ownershipLedger: ledger,
      verifyLoadTarget: verify,
      resolveSessionProvider: async () => 'gemini',
    });
    const out = await runner.start(`
      try { await api.session({ id: 'theirs-3' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_UNSUPPORTED_ENGINE_SESSION');
    expect(calls).toEqual([]);
  });

  it('a name load is checked on the id it resolves to', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { calls, verify } = verifier();
    const { runner } = makeRunner('lt-name', new MockScriptEngine(), { ownershipLedger: ledger, verifyLoadTarget: verify });
    const out = await runner.start(`
      const s = await api.session({ id: 'mine-2' });
      await s.prompt('x');
      await s.saveAs('poisoned');
      await s.release();
      const t = await api.session({ name: 'poisoned' });
      return await t.prompt('y');
    `);
    expect(out.status).toBe('completed');
    expect(calls).toEqual(['mine-2', 'mine-2']);
  });

  it('without the option loads behave as before', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('lt-absent', new MockScriptEngine(), { ownershipLedger: ledger });
    const out = await runner.start(`const s = await api.session({ id: 'theirs-4' }); return await s.prompt('p');`);
    expect(out.status).toBe('completed');
  });
});

describe('54.1 Task 6 — registry product defaults', () => {
  it('root AND child runners get the check; the child refuses another project id too', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const { calls, verify } = verifier();
    registry.setRunnerOptionsFactory(() => ({ verifyLoadTarget: verify }));
    const ledger = new SessionOwnershipLedger();
    const scripts: Record<string, string> = {
      loader: `try { await api.session({ id: api.args.sid }); return 'no-error'; } catch (e) { return e.code; }`,
    };
    const src = `
      let root;
      try { await api.session({ id: 'theirs-root' }); root = 'no-error'; } catch (e) { root = e.code; }
      const child = await api.run('loader', { sid: 'theirs-child' });
      return { root, child };
    `;
    const { runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine: new MockScriptEngine(),
      runnerOptions: { ownershipLedger: ledger, resolveScript: (name) => scripts[name] },
    });
    const out = await runner.start(src);
    expect(out.status === 'completed' ? out.value : out).toEqual({
      root: 'SCRIPT_RUNNER_UNKNOWN_SESSION_ID',
      child: 'SCRIPT_RUNNER_UNKNOWN_SESSION_ID',
    });
    expect(calls).toEqual(['theirs-root', 'theirs-child']);
    expect(ledger.isOwned('theirs-child')).toBe(false);
  });

  it("the caller's explicit option wins over the default", { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const defaults = verifier();
    registry.setRunnerOptionsFactory(() => ({ verifyLoadTarget: defaults.verify }));
    const explicit: string[] = [];
    const src = `const s = await api.session({ id: 'theirs-5' }); return await s.prompt('p');`;
    const { runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine: new MockScriptEngine(),
      runnerOptions: { ownershipLedger: new SessionOwnershipLedger(), verifyLoadTarget: (sid) => void explicit.push(sid) },
    });
    expect((await runner.start(src)).status).toBe('completed');
    expect(explicit).toEqual(['theirs-5']);
    expect(defaults.calls).toEqual([]);
  });

  it('attachRunner (resume path) gets the defaults as well', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const ledger = new SessionOwnershipLedger();
    const src = `
      const s = await api.session();
      await s.prompt('a');
      try { await api.session({ id: 'theirs-6' }); return 'no-error'; } catch (e) { return e.code; }
    `;
    const { descriptor, runner } = registry.create({
      projectSlug: TEST_PROJECT,
      source: src,
      engine: new MockScriptEngine(),
      runnerOptions: { ownershipLedger: ledger, pauseAfterCompletedCalls: 1 },
    });
    expect((await runner.start(src)).status).toBe('paused');
    const restarted = new ScriptRunnerRegistry();
    const { verify } = verifier();
    restarted.setRunnerOptionsFactory(() => ({ verifyLoadTarget: verify }));
    restarted.restore(TEST_PROJECT, ledger);
    const attached = restarted.attachRunner(TEST_PROJECT, descriptor.instanceId, new MockScriptEngine(), { ownershipLedger: ledger })!;
    const out = await attached.resume(src);
    expect(out.status === 'completed' ? out.value : out).toBe('SCRIPT_RUNNER_UNKNOWN_SESSION_ID');
  });
});
