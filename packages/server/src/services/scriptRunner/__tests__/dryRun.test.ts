/**
 * Story 52.6 — dry-run suite: one mock scenario's execution preview (AC1),
 * the structured execution tree (AC2), and the zero-trace guarantee with a
 * fresh real run right after (AC3). Mock engine by definition — a dry run is
 * mock processing of every external effect; the real-engine harnesses are
 * untouched.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dryRunScript, type DryRunTraceNode } from '../dryRun.js';
import { MockScriptEngine } from '../mockEngine.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { LOG_PATH_MAX_CHARS, LOG_PATHS_MAX, SCRIPT_LOG_LINE_MAX_CHARS, TRACE_MAX_LOG_NODES } from '../policy.js';

/** parallel() nesting whose innermost path ('main' + '.p0b0' per level) is
 * longer than LOG_PATH_MAX_CHARS. */
const DEEP = Math.ceil(LOG_PATH_MAX_CHARS / '.p0b0'.length) + 1;
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();

const LONG = 60_000;

/** Flatten the tree (child subtrees included) for whole-run assertions. */
function flatten(nodes: DryRunTraceNode[]): DryRunTraceNode[] {
  const out: DryRunTraceNode[] = [];
  for (const node of nodes) {
    out.push(node);
    if (node.kind === 'child') out.push(...flatten(node.nodes));
  }
  return out;
}

describe('AC1 — 시나리오 실행: 성공·실패·재시도 주입', () => {
  it('a success scenario previews the path with injected responses; sessions/fork/saveAs are mock effects', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      const r1 = await s.prompt('greet');
      await s.saveAs('kept');
      const f = await api.session({ fork: s });
      const r2 = await f.prompt('branch');
      return { r1, r2 };
    `;
    const result = await dryRunScript(src, {
      respond: (prompt) => `mock:${prompt}`,
    });
    expect(result.outcome.status).toBe('completed');
    expect(result.outcome.status === 'completed' ? result.outcome.value : null).toEqual({
      r1: 'mock:greet',
      r2: 'mock:branch',
    });

    const kinds = result.trace.map((n) => n.kind);
    expect(kinds).toEqual(['session', 'call', 'session-saved', 'session', 'call']);
    const [created, call1, saved, forked, call2] = result.trace;
    expect(created).toMatchObject({ kind: 'session', path: 'main', seq: 0, action: 'created' });
    expect(call1).toMatchObject({
      kind: 'call',
      path: 'main',
      seq: 0,
      prompt: 'greet',
      status: 'completed',
      response: 'mock:greet',
      resends: 0,
    });
    expect(saved).toMatchObject({ kind: 'session-saved', name: 'kept' });
    expect(forked).toMatchObject({ kind: 'session', path: 'main', seq: 1, action: 'forked' });
    expect(call2).toMatchObject({ kind: 'call', prompt: 'branch', response: 'mock:branch' });
    // Mock-issued ids only — no real session exists behind any of them.
    expect(created.kind === 'session' && created.sessionId.startsWith('mock-')).toBe(true);
    expect(forked.kind === 'session' && forked.sessionId.startsWith('fork-')).toBe(true);
  });

  it('a failure injection previews the error-pause path — the failed call is in the trace', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      await s.prompt('boom');
      return 'unreached';
    `;
    const result = await dryRunScript(src, {
      failFor: (prompt) =>
        prompt === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined,
    });
    expect(result.outcome.status).toBe('error-paused');
    expect(result.outcome.status === 'error-paused' ? result.outcome.reason : '').toContain(
      'SCRIPT_RUNNER_ENGINE_ERROR',
    );
    const failed = result.trace.find((n) => n.kind === 'call');
    expect(failed).toMatchObject({
      kind: 'call',
      prompt: 'boom',
      status: 'failed',
      errorCode: 'SCRIPT_RUNNER_ENGINE_ERROR',
    });
  });

  it('a retry injection (pre-accept failure) previews the automatic resend — counted on the completed call', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      return await s.prompt('flaky');
    `;
    const result = await dryRunScript(src, {
      failFor: (prompt) =>
        prompt === 'flaky' ? { phase: 'before-accept', times: 1 } : undefined,
    });
    expect(result.outcome.status).toBe('completed');
    const call = result.trace.find((n) => n.kind === 'call');
    expect(call).toMatchObject({ kind: 'call', prompt: 'flaky', status: 'completed', resends: 1 });
  });

  it('a child instance parking in error-pause is reported as the preview verdict (no user exists to resume it)', { timeout: LONG }, async () => {
    const result = await dryRunScript(`return await api.run('kid', null);`, {
      scripts: { kid: `const s = await api.session(); return await s.prompt('kid-boom');` },
      failFor: (prompt) =>
        prompt === 'kid-boom' ? { phase: 'after-accept', times: Infinity } : undefined,
    });
    expect(result.outcome.status).toBe('error-paused');
    expect(result.outcome.status === 'error-paused' ? result.outcome.reason : '').toContain(
      'child instance parked',
    );
    const child = result.trace.find((n) => n.kind === 'child');
    expect(child?.kind).toBe('child');
    const failed = child?.kind === 'child' ? child.nodes.find((n) => n.kind === 'call') : undefined;
    expect(failed).toMatchObject({ kind: 'call', prompt: 'kid-boom', status: 'failed' });
  });
});

describe('AC2 — 실행 트리: 병렬 계층 · 자식 서브트리 · 전역 순서', () => {
  it('parallel branches and child instances land as one renderable tree with a global order', { timeout: LONG }, async () => {
    const src = `
      const [x, y] = await api.parallel([
        async () => { const s = await api.session(); return await s.prompt('a'); },
        () => api.run('kid', { n: 1 }),
      ]);
      const tail = await (await api.session()).prompt('tail');
      return { x, y, tail };
    `;
    const result = await dryRunScript(src, {
      scripts: { kid: `const s = await api.session(); return await s.prompt('kid:' + api.args.n);` },
    });
    expect(result.outcome.status).toBe('completed');

    // Branch hierarchy is the logical path; the child call sits on its branch.
    const branchCall = result.trace.find((n) => n.kind === 'call' && n.path === 'main.p0b0');
    expect(branchCall).toMatchObject({ kind: 'call', prompt: 'a', status: 'completed' });
    const child = result.trace.find((n) => n.kind === 'child');
    expect(child).toMatchObject({
      kind: 'child',
      path: 'main.p0b1',
      seq: 0,
      scriptName: 'kid',
      args: { n: 1 },
    });
    // The child's subtree traces its own session/call on ITS OWN 'main'.
    const childNodes = child?.kind === 'child' ? child.nodes : [];
    expect(childNodes.map((n) => n.kind)).toEqual(['session', 'call']);
    expect(childNodes[1]).toMatchObject({ kind: 'call', path: 'main', prompt: 'kid:1' });

    // Global order: unique, and monotonically increasing within every list —
    // cross-branch order is reconstructable from the single index.
    const all = flatten(result.trace);
    const orders = all.map((n) => n.order);
    expect(new Set(orders).size).toBe(orders.length);
    const inListOrders = (nodes: DryRunTraceNode[]) => nodes.map((n) => n.order);
    for (const list of [result.trace, childNodes]) {
      const seq = inListOrders(list);
      expect([...seq].sort((p, q) => p - q)).toEqual(seq);
    }
    // The tail call follows the join — it is ordered after both branches' calls.
    const tail = result.trace.find((n) => n.kind === 'call' && n.prompt === 'tail');
    expect(tail && branchCall && tail.order > branchCall.order).toBe(true);
  });

  it('api.log lines land in the tree on the path that logged them, numbered per path', { timeout: LONG }, async () => {
    const src = `
      for (let i = 1; i <= 2; i++) api.log('step ' + i + '/2');
      await api.parallel([async () => { api.log('in branch'); }]);
    `;
    const result = await dryRunScript(src);
    expect(result.outcome.status).toBe('completed');
    expect(result.trace.filter((n) => n.kind === 'log')).toMatchObject([
      { path: 'main', seq: 0, message: 'step 1/2' },
      { path: 'main', seq: 1, message: 'step 2/2' },
      { path: 'main.p0b0', seq: 0, message: 'in branch' },
    ]);
  });

  it('a logging loop cannot grow the preview: lines are capped and only the most recent are kept', { timeout: LONG }, async () => {
    const src = `
      const big = 'x'.repeat(5000);
      for (let i = 0; i < 1000; i++) api.log(i + ':' + big);
    `;
    const result = await dryRunScript(src);
    expect(result.outcome.status).toBe('completed');
    const logs = result.trace.filter((n) => n.kind === 'log');
    expect(logs).toHaveLength(TRACE_MAX_LOG_NODES);
    expect(logs.at(-1)).toMatchObject({ seq: 999, messageTruncated: true });
    expect(logs.every((n) => n.kind === 'log' && n.message.length === SCRIPT_LOG_LINE_MAX_CHARS)).toBe(true);
  });

  it('a log past the per-generation path budget, and a path-less container diagnostic, are not traced', { timeout: LONG }, async () => {
    const src = `
      api.log('start'); // main registers its path before the branches use the budget up
      await api.parallel(Array.from({ length: ${LOG_PATHS_MAX + 1} }, (_, i) => async () => {
        if (i === ${LOG_PATHS_MAX}) { await new Promise((r) => setTimeout(r, 20)); api.log('late'); }
        else api.log('b' + i);
      }));
      Promise.reject(new Error('left unhandled'));
      await new Promise((r) => setTimeout(r, 50));
      api.log('end');
    `;
    const result = await dryRunScript(src);
    expect(result.outcome.status).toBe('completed');
    const logs = result.trace.flatMap((n) => (n.kind === 'log' ? [n.message] : []));
    expect(logs).toHaveLength(TRACE_MAX_LOG_NODES);
    expect(logs).not.toContain('late');
    expect(logs).not.toContain(`b${LOG_PATHS_MAX - 1}`); // the path past the budget
    expect(logs.some((m) => m.includes('unhandled'))).toBe(false);
    expect(logs.at(-1)).toBe('end');
  });

  it('a cut never splits a surrogate pair, and a log on an over-long path is not traced', { timeout: LONG }, async () => {
    const src = `
      api.log('a'.repeat(${SCRIPT_LOG_LINE_MAX_CHARS - 1}) + '\u{1F600}tail');
      const nest = (depth) => api.parallel([async () => {
        if (depth === 0) { api.log('deep'); return; }
        if (depth === ${DEEP} - 1) api.log('shallow');
        await nest(depth - 1);
      }]);
      await nest(${DEEP});
    `;
    const result = await dryRunScript(src);
    expect(result.outcome.status).toBe('completed');
    const logs = result.trace.flatMap((n) => (n.kind === 'log' ? [n] : []));
    expect(logs).toHaveLength(2);
    expect(logs[0].message).toBe('a'.repeat(SCRIPT_LOG_LINE_MAX_CHARS - 1));
    expect(logs[0].messageTruncated).toBe(true);
    expect(logs[1]).toMatchObject({ message: 'shallow' });
    expect(logs[1].path.length).toBeLessThanOrEqual(LOG_PATH_MAX_CHARS);
  });
});

describe('AC3 — 흔적 0: 제품 표면 무접촉 · 임시 루트 삭제 · 직후 실실행 fresh', () => {
  const src = `
    const s = await api.session();
    const a = await s.prompt('one');
    await s.saveAs('kept');
    const kid = await api.run('kid', null);
    return { a, kid };
  `;
  const scripts = { kid: `const s = await api.session(); return await s.prompt('from-kid');` };

  it('leaves zero traces: no product instances, named store untouched, registry empty, temp root deleted', { timeout: LONG }, async () => {
    const result = await dryRunScript(src, { scripts });
    expect(result.outcome.status).toBe('completed');

    // Product checkpoint root (under the temp HAMMOC home): no instance dirs.
    expect(existsSync(join(home(), '.hammoc', 'script-runner'))).toBe(false);
    // Product named-session store: unchanged (never even created).
    expect(new NamedSessionStore(TEST_PROJECT).resolve('kept')).toBeUndefined();
    expect(existsSync(new NamedSessionStore('dry-run').filePath)).toBe(false);
    // Product registry: nothing to restore, in any project.
    const registry = new ScriptRunnerRegistry();
    expect(registry.restore(TEST_PROJECT)).toEqual([]);
    expect(registry.restore('dry-run')).toEqual([]);
    // The disposable root itself is gone.
    expect(existsSync(result.tempRoot)).toBe(false);
  });

  it('a real run right after the dry run starts from a blank slate — every call fresh, named store empty', { timeout: LONG }, async () => {
    const dry = await dryRunScript(src, { scripts });
    expect(dry.outcome.status).toBe('completed');

    // Real execution (mock engine + PRODUCT-path store under the temp home):
    // nothing from the dry run — cache, sessions, names — carries over.
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('post-dry', engine, {
      ownershipLedger: new SessionOwnershipLedger(),
      resolveScript: () => undefined,
    });
    const realSrc = `
      const s = await api.session();
      const a = await s.prompt('one');
      await s.saveAs('kept');
      let missing = '';
      try { await api.session({ name: 'other' }); } catch (e) { missing = e.code; }
      return { a, missing };
    `;
    const out = await runner.start(realSrc);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, unknown>) : null;
    expect(value?.a).toBe('r(one)#1'); // fresh session, first turn
    expect(value?.missing).toBe('SCRIPT_RUNNER_UNKNOWN_SESSION_NAME'); // no leaked bindings
    expect(runner.callOutcomes.every((o) => o.outcome === 'fresh')).toBe(true);
    expect(engine.callCount).toBe(1); // the one real prompt — nothing replayed from the dry run
  });
});

describe('Story 54.5 — root invocation arguments', () => {
  it('a scenario with args hands them to the script as api.args', { timeout: LONG }, async () => {
    const result = await dryRunScript(`
      const s = await api.session();
      return { args: api.args, said: await s.prompt('topic=' + api.args.topic) };`, {
      args: { topic: 'cats' },
      respond: (prompt) => `echo ${prompt}`,
    });
    expect(result.outcome).toEqual({ status: 'completed', value: { args: { topic: 'cats' }, said: 'echo topic=cats' } });
  });

  it('without args, api.args stays null (unchanged behavior)', { timeout: LONG }, async () => {
    const result = await dryRunScript(`return api.args;`);
    expect(result.outcome).toEqual({ status: 'completed', value: null });
  });
});
