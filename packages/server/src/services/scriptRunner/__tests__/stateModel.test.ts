/**
 * Story 52.1 — AC4 (instance state model, error-pause center) and AC5
 * (retry/timeout levels). Mock engine throughout; failures injected per
 * prompt to drive the defined-error paths.
 */
import { describe, expect, it } from 'vitest';
import { canTransition, isTerminal, INSTANCE_STATES } from '../stateModel.js';
import { MockScriptEngine } from '../mockEngine.js';
import { judgeSessionInput } from '../sessionOwnership.js';
import type { RecoveryJudgment } from '../types.js';
import { makeRunner, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

describe('AC4 — 상태 6종과 전이표', () => {
  it('defines the six states and their transitions', () => {
    expect([...INSTANCE_STATES]).toEqual([
      'running',
      'paused',
      'error-paused',
      'awaiting-children',
      'completed',
      'aborted',
    ]);
    expect(canTransition('created', 'running')).toBe(true);
    expect(canTransition('running', 'paused')).toBe(true);
    expect(canTransition('running', 'error-paused')).toBe(true);
    expect(canTransition('running', 'completed')).toBe(true);
    expect(canTransition('paused', 'running')).toBe(true);
    expect(canTransition('error-paused', 'running')).toBe(true); // resume
    expect(canTransition('error-paused', 'aborted')).toBe(true); // abort
    // 'awaiting-children' is defined; its entry is wired by Story 52.3.
    expect(canTransition('awaiting-children', 'completed')).toBe(true);
    expect(canTransition('running', 'awaiting-children')).toBe(true);
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('aborted')).toBe(true);
    expect(canTransition('completed', 'running')).toBe(false);
    expect(canTransition('paused', 'completed')).toBe(false);
  });

  it('a caught prompt() failure continues the script (ⓐ-2 on_fail: continue)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { runner } = makeRunner('caught', engine, { maxAutoResendRetries: 0 });
    const out = await runner.start(`
      const s = await api.session();
      let caught = '';
      try {
        await s.prompt('boom');
      } catch (e) {
        caught = e.code || 'no-code';
      }
      const ok = await s.prompt('ok');
      return { caught, ok };
    `);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as { caught: string; ok: string }) : null;
    expect(value?.caught).toBe('SCRIPT_RUNNER_ENGINE_ERROR'); // defined error crosses IPC
    expect(value?.ok).toContain('r(ok)');
  });

  it('an uncaught failure stops the instance in error-pause with the reason recorded', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { store, runner } = makeRunner('uncaught', engine, { maxAutoResendRetries: 0 });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('good');
      await s.prompt('boom');
      return 'never';
    `);
    expect(out.status).toBe('error-paused');
    expect(runner.state).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('SCRIPT_RUNNER_ENGINE_ERROR');
    expect(store.readMeta()?.state).toBe('error-paused'); // persisted
    expect(store.readMeta()?.stateReason).toContain('boom');
    expect(runner.ownedSessionIds()).toHaveLength(1); // error-pause KEEPS locks
  });

  it('error-pause → resume replays the checkpoint and continues', { timeout: LONG }, async () => {
    const failingEngine = new MockScriptEngine({
      failFor: (p) => (p === 'flaky-step' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const src = `
      const s = await api.session();
      const a = await s.prompt('good');
      const b = await s.prompt('flaky-step');
      return [a, b];
    `;
    const first = makeRunner('ep-resume', failingEngine, { maxAutoResendRetries: 0 });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('error-paused');

    // Restart with a healthy engine. The failed call has intent+sent records —
    // the recovery ladder consults the judge; 'not-delivered' resends it.
    const healthyEngine = new MockScriptEngine();
    const judgment: RecoveryJudgment = {
      verdict: 'not-delivered',
      evidence: { transcriptFound: true, userRecordCount: 0, assistantInTurn: 0 },
    };
    healthyEngine.judge = async () => judgment;
    const second = makeRunner('ep-resume', healthyEngine);
    expect(second.runner.state).toBe('error-paused');
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('completed');
    const outcomes = second.runner.callOutcomes.map((o) => `${o.prompt}=${o.outcome}`);
    expect(outcomes).toEqual(['good=cache', 'flaky-step=recovered-resend']);
  });

  it('error-pause → abort ends the instance and releases every lock in one batch', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { store, runner } = makeRunner('ep-abort', engine, { maxAutoResendRetries: 0 });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('boom');
      return 'never';
    `);
    expect(out.status).toBe('error-paused');
    const sid = runner.ownedSessionIds()[0];
    expect(sid).toBeDefined();

    runner.abort('operator abort');
    expect(runner.state).toBe('aborted');
    expect(store.readMeta()?.state).toBe('aborted');
    expect(runner.ownedSessionIds()).toHaveLength(0); // one-batch release
    expect(judgeSessionInput({ sessionId: sid, kind: 'turn' })).toEqual({ allowed: true }); // free after release
    await expect(runner.resume()).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_INVALID_STATE' });
  });

  it('a container that dies mid-run becomes error-pause, resumable', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow-step' ? 5_000 : 0) });
    const { runner } = makeRunner('child-death', engine);
    const running = runner.start(`
      const s = await api.session();
      await s.prompt('slow-step');
      return 'done';
    `);
    await waitFor(() => runner.events.some((e) => e.startsWith('sent main:0')));
    // Kill the container process out from under the host (not pause/abort).
    (runner as unknown as { child: { kill(sig: string): void } | null }).child?.kill('SIGKILL');
    const out = await running;
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('container exited');
  });
});

describe('AC5 — 재시도·행 경고 수위 (per-turn timeout retired 2026-10-01)', () => {
  it('a pre-acceptance engine failure is auto-resent once and succeeds', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'flaky' ? { phase: 'before-accept', times: 1 } : undefined),
    });
    const { store, runner } = makeRunner('resend-ok', engine);
    const out = await runner.start(`
      const s = await api.session();
      return await s.prompt('flaky');
    `);
    expect(out.status).toBe('completed'); // no error-pause
    expect(engine.callCount).toBe(2); // failed attempt + one automatic resend
    expect(runner.events.some((e) => e.startsWith('auto-resend main:0'))).toBe(true);
    const records = store.load();
    // One call = one intent, one sent (the failed attempt provably produced neither a
    // 'sent' anchor nor an engine-side record — same promptUuid is reused).
    expect(records.filter((r) => r.type === 'intent')).toHaveLength(1);
    expect(records.filter((r) => r.type === 'sent')).toHaveLength(1);
  });

  it('a post-acceptance failure is NEVER auto-resent (error-pause instead)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'fatal' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { runner } = makeRunner('no-resend', engine);
    const out = await runner.start(`
      const s = await api.session();
      return await s.prompt('fatal');
    `);
    expect(out.status).toBe('error-paused');
    expect(engine.callCount).toBe(1); // delivery was not "confirmed unsent" — no retry
  });

  it('exhausted resends end in error-pause', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({
      failFor: (p) => (p === 'dead' ? { phase: 'before-accept', times: Infinity } : undefined),
    });
    const { runner } = makeRunner('resend-exhausted', engine);
    const out = await runner.start(`
      const s = await api.session();
      return await s.prompt('dead');
    `);
    expect(out.status).toBe('error-paused');
    expect(engine.callCount).toBe(2); // initial attempt + MAX_AUTO_RESEND_RETRIES
  });

  it('a long turn fires the hang-risk warning but is never cut (timeout retired)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow' ? 800 : 0) });
    const { runner } = makeRunner('hang-warning', engine, { engineTurnWarningMs: 100 });
    const out = await runner.start(`
      const s = await api.session();
      return await s.prompt('slow');
    `);
    // The turn ran well past the warning threshold and still completed —
    // the host warned instead of aborting (owner decision 2026-10-01).
    expect(out.status).toBe('completed');
    expect(engine.callCount).toBe(1);
    expect(runner.events.some((e) => e.startsWith('engine-turn-hang-risk main:0'))).toBe(true);
  });

  it('a turn under the warning threshold emits no hang-risk warning', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('no-warning', engine, { engineTurnWarningMs: 5_000 });
    const out = await runner.start(`
      const s = await api.session();
      return await s.prompt('quick');
    `);
    expect(out.status).toBe('completed');
    expect(runner.events.some((e) => e.startsWith('engine-turn-hang-risk'))).toBe(false);
  });
});
