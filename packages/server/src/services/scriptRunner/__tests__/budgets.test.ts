/**
 * Story 52.4 — budget suite: the server-global concurrent-turn cap as a
 * shared semaphore across instances/trees (AC4/Task 4), the per-instance
 * total-call budget with checkpoint reconstruction (AC5/Task 5), and the
 * container CPU/memory budgets — heartbeat-gap kill for synchronous
 * runaways, cumulative-CPU kill for async burn, OOM self-abort isolation,
 * agent-wait non-consumption, and host responsiveness through kills
 * (AC6/Task 6).
 *
 * Timing discipline (52.3 precedent): injected small budgets + generous
 * observation windows; order/arrival assertions over absolute times.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { TurnSlots } from '../turnSlots.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

describe('Task 4 / AC4 — 전역 동시 실행 상한: 공유 세마포어', () => {
  it('two instances share one cap: total turns in flight never exceed it, excess turns wait and finish', { timeout: LONG }, async () => {
    const slots = new TurnSlots(2);
    const engine = new MockScriptEngine({ delayFor: () => 120 });
    const ledger = new SessionOwnershipLedger();
    const srcFor = (tag: string) => `
      const out = await api.parallel([
        async () => { const s = await api.session(); return s.prompt('${tag}1'); },
        async () => { const s = await api.session(); return s.prompt('${tag}2'); },
        async () => { const s = await api.session(); return s.prompt('${tag}3'); },
      ]);
      return out;
    `;
    const a = makeRunner('cap-a', engine, { turnSlots: slots, ownershipLedger: ledger });
    const b = makeRunner('cap-b', engine, { turnSlots: slots, ownershipLedger: ledger });
    const [outA, outB] = await Promise.all([
      a.runner.start(srcFor('a')),
      b.runner.start(srcFor('b')),
    ]);
    expect(outA.status).toBe('completed');
    expect(outB.status).toBe('completed');
    expect(outA.status === 'completed' ? outA.value : null).toEqual([
      'r(a1)#1',
      'r(a2)#1',
      'r(a3)#1',
    ]);
    // Six 120ms turns over a shared cap of 2: the cap was actually contended
    // (high-water mark reached it) and never breached — the GLOBAL
    // observation the per-instance maxConcurrentTurns cannot give.
    expect(slots.maxInUse).toBe(2);
  });

  it('cap 1 with a parent/child tree AND a second instance still deadlock-free (waiting parents hold no slot)', { timeout: LONG }, async () => {
    const slots = new TurnSlots(1);
    const engine = new MockScriptEngine({ delayFor: () => 30 });
    const ledger = new SessionOwnershipLedger();
    const registry = new ScriptRunnerRegistry();
    const scripts: Record<string, string> = {
      kid: `const s = await api.session(); return await s.prompt('kid:' + api.args.t);`,
    };
    const shared = {
      turnSlots: slots,
      ownershipLedger: ledger,
      resolveScript: (name: string) => scripts[name],
    };
    const treeSrc = `
      const mine = await api.session();
      const a = await mine.prompt('p1');
      const kid = await api.run('kid', { t: 'x' });
      const b = await mine.prompt('p2');
      return { a, kid, b };
    `;
    const tree = registry.create({
      projectSlug: TEST_PROJECT,
      source: treeSrc,
      engine,
      runnerOptions: shared,
    });
    const solo = makeRunner('cap-solo', engine, shared);
    const soloSrc = `
      const s = await api.session();
      const a = await s.prompt('s1');
      const b = await s.prompt('s2');
      return [a, b];
    `;
    const [treeOut, soloOut] = await Promise.all([
      tree.runner.start(treeSrc),
      solo.runner.start(soloSrc),
    ]);
    expect(treeOut.status).toBe('completed');
    expect(soloOut.status).toBe('completed');
    expect(treeOut.status === 'completed' ? (treeOut.value as Record<string, unknown>).kid : null).toBe(
      'r(kid:x)#1',
    );
    // The whole tree AND the sibling instance consumed the one shared slot.
    expect(slots.maxInUse).toBe(1);
  });
});

describe('Task 5 / AC5 — 인스턴스별 총 호출 예산', () => {
  it('budget N: N sends complete, call N+1 is the defined error; caught = continue and later calls keep rejecting', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('budget-caught', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      totalCallBudget: 2,
    });
    const out = await runner.start(`
      const s = await api.session();
      const codes = [];
      const a = await s.prompt('a');
      const b = await s.prompt('b');
      try { await s.prompt('c'); } catch (e) { codes.push(e.code); }
      try { await s.prompt('d'); } catch (e) { codes.push(e.code); }
      return { a, b, codes };
    `);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    expect(value?.a).toBe('r(a)#1');
    expect(value?.b).toBe('r(b)#2');
    expect(value?.codes).toEqual([
      'SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED',
      'SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED',
    ]);
    expect(engine.callCount).toBe(2); // the rejected calls never reached the engine
  });

  it('uncaught budget error = error-pause (no silent drop)', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('budget-uncaught', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      totalCallBudget: 1,
    });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('a');
      await s.prompt('b');
      return 'unreachable';
    `);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED');
  });

  it('cache replay costs nothing: a resume finishes on the remaining budget', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('budget-cache', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      totalCallBudget: 2,
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      const s = await api.session();
      const a = await s.prompt('a');
      const b = await s.prompt('b');
      return [a, b];
    `;
    const first = await runner.start(src);
    expect(first.status).toBe('paused'); // 1 of 2 sends used
    const out = await runner.resume();
    // Replaying 'a' consumed no budget — 'b' still fit inside 2.
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toEqual(['r(a)#1', 'r(b)#2']);
    expect(engine.callCount).toBe(2);
  });

  it('the count survives restarts — reconstructed from the checkpoint, not a resettable memory counter', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const first = makeRunner('budget-restart', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      totalCallBudget: 2,
      pauseAfterCompletedCalls: 1,
    });
    const src = `
      const s = await api.session();
      const a = await s.prompt('a');
      const b = await s.prompt('b');
      return [a, b];
    `;
    const paused = await first.runner.start(src);
    expect(paused.status).toBe('paused'); // 1 send on the checkpoint

    // "Restart": a fresh runner over the same checkpoint, with budget 1. If
    // the count were memory-only it would restart at 0 and 'b' would send;
    // reconstruction counts the recorded intent and rejects it.
    const second = makeRunner('budget-restart', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      totalCallBudget: 1,
    });
    expect(second.runner.state).toBe('paused');
    const out = await second.runner.resume();
    expect(out.status).toBe('error-paused');
    expect(second.runner.stateReason()).toContain('SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED');
    expect(engine.callCount).toBe(1); // 'a' replayed from cache, 'b' never sent
  });
});

describe('Task 6 / AC6 — CPU·메모리 예산: 하트비트 감시 · OOM 격리 · 응답성', () => {
  it('a synchronous runaway is killed on heartbeat silence; the host event loop keeps advancing through the kill', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('cpu-sync', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      heartbeatIntervalMs: 50,
      heartbeatGapLimitMs: 600,
    });
    let pings = 0;
    const ping = setInterval(() => pings++, 20);
    try {
      const out = await runner.start(`for (;;) {}`);
      expect(out.status).toBe('error-paused');
      const reason = out.status === 'error-paused' ? out.reason : '';
      expect(reason).toContain('budget kill');
      expect(reason).toContain('heartbeat gap');
    } finally {
      clearInterval(ping);
    }
    expect(runner.stateReason()).toContain('budget kill');
    // Host responsiveness (51.2 HostHealthPing lineage, product-level): the
    // ping counter advanced across the runaway + kill window.
    expect(pings).toBeGreaterThan(5);
  });

  it('an async CPU burner is killed when the self-reported cumulative CPU crosses the budget', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('cpu-burn', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      heartbeatIntervalMs: 50,
      cpuBudgetMs: 300,
    });
    const out = await runner.start(`
      let x = 0;
      for (let i = 0; i < 2000; i++) {
        for (let j = 0; j < 2e6; j++) x += j;
        await new Promise((r) => setImmediate(r));
      }
      return x;
    `);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('JS CPU');
    expect(runner.heartbeatsSeen).toBeGreaterThan(0); // beats kept flowing (async burn ≠ blocked loop)
  });

  it('an OOM runaway self-aborts inside the container (V8 heap cap) and lands in error-pause with the exit detail', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('mem-oom', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      containerMaxOldSpaceMb: 128,
    });
    const out = await runner.start(`
      const hog = [];
      for (;;) { hog.push('x'.repeat(1 << 20) + hog.length); }
    `);
    expect(out.status).toBe('error-paused');
    const reason = out.status === 'error-paused' ? out.reason : '';
    // The abnormal-exit path, with code/signal detail — distinct from the
    // budget-kill reasons above.
    expect(reason).toContain('container exited unexpectedly');
    expect(reason).toMatch(/code=|signal=/);
  });

  it('waiting on an agent turn consumes no CPU budget — beats flow, the reported CPU stays under a budget smaller than the wait', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow' ? 700 : 0) });
    const { runner } = makeRunner('cpu-wait', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      heartbeatIntervalMs: 50,
      cpuBudgetMs: 300,
    });
    const out = await runner.start(`
      const s = await api.session();
      const a = await s.prompt('slow');
      return a;
    `);
    // 700ms of engine wait against a 300ms CPU budget: the wait cost nothing.
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('r(slow)#1');
    expect(runner.heartbeatsSeen).toBeGreaterThanOrEqual(5);
    expect(runner.lastReportedCpuMs).toBeLessThan(300);
  });
});
