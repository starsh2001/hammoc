/**
 * Story 55.3 — session({ engine }) surface + supported-provider revision +
 * per-session engine transport (mock engine, zero cost).
 *
 * ⑴ AC1: option validation — out-of-vocabulary values and any combination
 *    with id/name/fork are defined errors (no silent ignore); an explicit
 *    'claude' is the SAME path as no option, records included (proved
 *    dynamically: a claude↔no-option source edit replays, never diverges).
 * ⑵ AC1/AC2: engine:'codex' is fixed in the acquisition record
 *    ('create:codex') — resume/replay reuses it without reinterpretation,
 *    and an edit that changes the engine diverges the path like an edited
 *    prompt.
 * ⑶ AC3: codex-provider sessions now pass the load/judgment guard and the
 *    engine axis reaches the adapter (EngineSendArgs.engine / judge.engine);
 *    providers outside SUPPORTED_SESSION_PROVIDERS are still refused.
 * ⑷ Fork stays SDK(Claude)-only: a codex origin is FORK_UNSUPPORTED.
 *
 * JUNCTION coverage only (55.1 discipline): no real Codex turn runs here —
 * the mock observes what the host hands the engine port.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { RecoveryJudgment } from '../types.js';
import { makeRunner, outcomesByKey, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

describe('AC1 — session({ engine }) validation (defined errors, no silent ignore)', () => {
  it('rejects an out-of-vocabulary engine value', { timeout: LONG }, async () => {
    const { runner } = makeRunner('se-vocab', new MockScriptEngine());
    const out = await runner.start(`
      try { await api.session({ engine: 'gpt' }); return 'no-error'; } catch (e) { return e.code + '|' + e.message; }
    `);
    expect(out.status).toBe('completed');
    const value = String(out.status === 'completed' ? out.value : '');
    expect(value).toContain('SCRIPT_RUNNER_INVALID_STATE');
    expect(value).toContain("'claude' or 'codex'");
  });

  it('rejects engine combined with id, name or fork — even engine:"claude"', { timeout: LONG }, async () => {
    const { runner } = makeRunner('se-combo', new MockScriptEngine());
    const out = await runner.start(`
      const codes = [];
      try { await api.session({ id: 'x', engine: 'codex' }); } catch (e) { codes.push(e.code); }
      try { await api.session({ name: 'n', engine: 'claude' }); } catch (e) { codes.push(e.code); }
      const origin = await api.session();
      await origin.prompt('warm');
      try { await api.session({ fork: origin, engine: 'codex' }); } catch (e) { codes.push(e.code); }
      return codes;
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : []).toEqual([
      'SCRIPT_RUNNER_INVALID_STATE',
      'SCRIPT_RUNNER_INVALID_STATE',
      'SCRIPT_RUNNER_INVALID_STATE',
    ]);
  });

  it("explicit engine:'claude' is the no-option path — a claude↔no-option edit REPLAYS (identical records)", { timeout: LONG }, async () => {
    const withClaude = `
      const s = await api.session({ engine: 'claude' });
      await s.prompt('p1');
      await s.prompt('p2');
      return 'done';
    `;
    const noOption = withClaude.replace("{ engine: 'claude' }", '');
    const { runner } = makeRunner('se-claude-eq', new MockScriptEngine(), { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(withClaude)).status).toBe('paused');
    // Resume with the engine option REMOVED: were the records different in
    // any way (request key included), this would diverge and re-run p1 fresh.
    const engine2 = new MockScriptEngine();
    const { runner: resumed } = makeRunner('se-claude-eq', engine2);
    const out = await resumed.resume(noOption);
    expect(out.status).toBe('completed');
    expect(outcomesByKey(resumed).get('main:0')).toBe('cache');
    expect(engine2.sendEngines).toEqual([undefined]); // only p2 ran — on the Claude path
    expect(resumed.events.some((e) => e.startsWith('path-diverged') || e.includes('session-created'))).toBe(false);
  });
});

describe('AC1/AC2 — codex creation is fixed at acquisition and reused on resume', () => {
  const src = `
    const s = await api.session({ engine: 'codex' });
    await s.prompt('p1');
    await s.prompt('p2');
    return 'done';
  `;

  it('every send of the handle carries the codex axis', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('se-codex-axis', engine);
    expect((await runner.start(src)).status).toBe('completed');
    expect(engine.sendEngines).toEqual(['codex', 'codex']);
  });

  it('resume replays the acquisition and later sends still ride codex — reuse, not reinterpretation', { timeout: LONG }, async () => {
    const { runner } = makeRunner('se-codex-resume', new MockScriptEngine(), { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(src)).status).toBe('paused');
    const engine2 = new MockScriptEngine();
    const { runner: resumed } = makeRunner('se-codex-resume', engine2);
    const out = await resumed.resume(src);
    expect(out.status).toBe('completed');
    expect(outcomesByKey(resumed).get('main:0')).toBe('cache');
    expect(resumed.events.some((e) => e.startsWith('session-replayed'))).toBe(true);
    expect(engine2.sendEngines).toEqual(['codex']); // p2 only, still on the codex axis
  });

  it('an edit that changes the engine choice DIVERGES the acquisition (call content)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('se-codex-edit', new MockScriptEngine(), { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(src)).status).toBe('paused');
    const engine2 = new MockScriptEngine();
    const { runner: resumed } = makeRunner('se-codex-edit', engine2);
    const out = await resumed.resume(src.replace("{ engine: 'codex' }", ''));
    expect(out.status).toBe('completed');
    // The acquisition re-ran fresh on the default (Claude) path.
    expect(resumed.events.some((e) => e.startsWith('path-diverged session main:0'))).toBe(true);
    expect(engine2.sendEngines).toEqual([undefined, undefined]);
  });

  it('session({ fork }) on a codex origin is FORK_UNSUPPORTED (SDK-only affordance)', { timeout: LONG }, async () => {
    const { runner } = makeRunner('se-codex-fork', new MockScriptEngine());
    const out = await runner.start(`
      const s = await api.session({ engine: 'codex' });
      await s.prompt('warm');
      try { await api.session({ fork: s }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_FORK_UNSUPPORTED');
  });
});

describe('AC3 — supported-provider revision: codex loads drive; unknown providers still refuse', () => {
  it('a codex-provider id load passes the guard and hands the codex axis to the adapter', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('se-load-codex', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveSessionProvider: async (sid) => (sid === 'cx-1' ? 'codex' : 'claude'),
    });
    const out = await runner.start(`
      const s = await api.session({ id: 'cx-1' });
      return await s.prompt('drive');
    `);
    expect(out.status).toBe('completed');
    expect(runner.events.some((e) => e.startsWith('session-loaded'))).toBe(true);
    expect(engine.sendEngines).toEqual(['codex']);
  });

  it('a provider outside the support list is still the defined immediate failure', { timeout: LONG }, async () => {
    const { runner } = makeRunner('se-load-foreign', new MockScriptEngine(), {
      resolveSessionProvider: async () => 'gemini',
    });
    const out = await runner.start(`
      try { await api.session({ id: 'g-1' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_UNSUPPORTED_ENGINE_SESSION');
  });

  it('recovery judgment of a codex handle reaches the judge WITH the engine axis', { timeout: LONG }, async () => {
    // Seed an unfinished (intent+sent) record on a codex-created session.
    const seedSrc = `
      const s = await api.session({ engine: 'codex' });
      await s.prompt('warm');
      await s.prompt('boom');
      return 'done';
    `;
    const ledger = new SessionOwnershipLedger();
    const seedEngine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { runner } = makeRunner('se-judge-axis', seedEngine, { ownershipLedger: ledger });
    expect((await runner.start(seedSrc)).status).toBe('error-paused');

    const judgeArgs: Array<{ engine?: string }> = [];
    class CapturingEngine extends MockScriptEngine {
      override async judge(args: { engine?: string }): Promise<RecoveryJudgment> {
        judgeArgs.push(args);
        return { verdict: 'not-delivered', evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
      }
    }
    const engine2 = new CapturingEngine();
    const { runner: resumed } = makeRunner('se-judge-axis', engine2, { ownershipLedger: ledger });
    const out = await resumed.resume(seedSrc);
    expect(out.status).toBe('completed');
    expect(judgeArgs).toHaveLength(1);
    expect(judgeArgs[0].engine).toBe('codex');
    // The ① resend rode the codex axis too.
    expect(engine2.sendEngines).toContain('codex');
  });
});
