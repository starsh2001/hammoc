/**
 * Story 52.1 AC8 — the seven 51.3 mock-suite regression cases, rewritten as
 * unit tests against the PRODUCT runner (expected values and verdicts
 * inherited from the spike; test bodies rewritten — the spike tree stays the
 * untouched baseline).
 *
 * Product-state adaptation: the spike replayed DONE runs; the product state
 * model makes 'completed' terminal, so replay legs park the run just before
 * script end (pauseAfterCompletedCalls) and resume over the same checkpoint
 * with a fresh runner — the same cache-replay mechanism, measured through
 * the product lifecycle.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerError } from '../errors.js';
import { TurnSlots } from '../turnSlots.js';
import { judgeSessionInput } from '../sessionOwnership.js';
import {
  makeRunner,
  outcomesByKey,
  sleep,
  useTempHammocHome,
  waitFor,
} from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

describe('AC3 — 호출 식별: 같은 프롬프트 반복 = 회차별 별도 호출', () => {
  it('records three separate calls and replays each occurrence its own record', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      const out = [];
      for (let i = 0; i < 3; i++) out.push(await s.prompt('ping'));
      return out;
    `;
    const engine1 = new MockScriptEngine();
    const first = makeRunner('ac3', engine1, { pauseAfterCompletedCalls: 3 });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('paused');
    expect(engine1.callCount).toBe(3); // same prompt ×3 = three engine turns
    const keys = first.runner.callOutcomes.map((o) => o.key).join(',');
    expect(keys).toBe('main:0,main:1,main:2');
    const recorded = first.store
      .load()
      .filter((r) => r.type === 'completed')
      .map((r) => (r.type === 'completed' ? r.response : ''));
    expect(new Set(recorded).size).toBe(3); // each occurrence has its own response

    // Restart: fresh runner over the same checkpoint replays occurrence-wise.
    const engine2 = new MockScriptEngine();
    const second = makeRunner('ac3', engine2);
    expect(second.runner.state).toBe('paused');
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('completed');
    expect(engine2.callCount).toBe(0); // replay sends nothing to the engine
    expect(out2.status === 'completed' ? out2.value : null).toEqual(recorded);
    expect(second.runner.callOutcomes.every((o) => o.outcome === 'cache')).toBe(true);
    expect(second.runner.callOutcomes).toHaveLength(3);
  });
});

describe('AC4 — 병렬 replay: 브랜치별 경로 매칭 (A1→B1→B2→A2 반례)', () => {
  it('replays every call from cache despite the cross-branch completion order', { timeout: LONG }, async () => {
    const src = `
      const [a, b] = await api.parallel([
        async () => {
          const s = await api.session();
          const a1 = await s.prompt('A1');
          const a2 = await s.prompt('A2:' + a1);
          return a2;
        },
        async () => {
          const s = await api.session();
          const b1 = await s.prompt('B1');
          const b2 = await s.prompt('B2:' + b1);
          return b2;
        },
      ]);
      const s2 = await api.session();
      const next = await s2.prompt('after:' + a + '|' + b);
      return { a, b, next };
    `;
    const delayFor = (p: string) =>
      p.startsWith('A1') ? 20 : p.startsWith('B1') ? 60 : p.startsWith('B2') ? 60 : p.startsWith('A2') ? 250 : 0;

    const engine1 = new MockScriptEngine({ delayFor });
    const first = makeRunner('ac4', engine1, { pauseAfterCompletedCalls: 5 });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('paused');

    // The counterexample: global completion order A1→B1→B2→A2.
    const order = first.runner.events
      .filter((e) => e.startsWith('completed ') && e.includes('prompt='))
      .map((e) => e.split('prompt=')[1])
      .filter((p) => /^(A1|B1|B2|A2)/.test(p))
      .map((p) => p.slice(0, 2));
    expect(order.join(',')).toBe('A1,B1,B2,A2');

    const completedOf = (path: string, seq: number) => {
      const rec = first.store
        .load()
        .filter((r) => r.type === 'completed' && r.path === path && r.seq === seq)
        .pop();
      return rec?.type === 'completed' ? rec.response : undefined;
    };

    const engine2 = new MockScriptEngine({ delayFor });
    const second = makeRunner('ac4', engine2);
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('completed');
    expect(engine2.callCount).toBe(0); // per-branch path matching keeps ALL cache
    expect(out2.status === 'completed' ? out2.value : null).toEqual({
      a: completedOf('main.p0b0', 1),
      b: completedOf('main.p0b1', 1),
      next: completedOf('main', 0), // same results → same subsequent step
    });
  });
});

// ---------------------------------------------------------------------- AC6

const AC6_BASE = `
  const s = await api.session();
  const a = await s.prompt('A');
  const b = await s.prompt('B');
  const cc = await s.prompt('C');
  const d = await s.prompt('D');
  return [a, b, cc, d];
`;

async function runEditCase(
  tag: string,
  editedSource: string,
  expected: Array<[string, string]>, // [key, `${prompt}=${outcome}`]
): Promise<void> {
  const engine = new MockScriptEngine();
  const { runner } = makeRunner(`ac6-${tag}`, engine, { pauseAfterCompletedCalls: 3 });
  const out1 = await runner.start(AC6_BASE);
  expect(out1.status).toBe('paused'); // checkpoint: #1=A #2=B #3=C completed, D unexecuted
  expect(runner.callOutcomes.map((o) => o.prompt).join(',')).toBe('A,B,C');

  const before = runner.callOutcomes.length;
  const out2 = await runner.resume(editedSource);
  expect(out2.status).toBe('completed');
  const got = runner.callOutcomes.slice(before).map((o) => `${o.key} ${o.prompt}=${o.outcome}`);
  expect(got).toEqual(expected.map(([k, v]) => `${k} ${v}`));
}

describe('AC6 — 편집 후 재개: 경로별 접두사 3예제', () => {
  it('insert X between A and B — first mismatch discards the rest of the path', { timeout: LONG }, async () => {
    await runEditCase(
      'add',
      `
        const s = await api.session();
        const a = await s.prompt('A');
        const x = await s.prompt('X');
        const b = await s.prompt('B');
        const cc = await s.prompt('C');
        const d = await s.prompt('D');
        return [a, x, b, cc, d];
      `,
      [
        ['main:0', 'A=cache'],
        ['main:1', 'X=fresh'],
        ['main:2', 'B=fresh'], // B had completed but its seq shifted — re-runs
        ['main:3', 'C=fresh'],
        ['main:4', 'D=fresh'],
      ],
    );
  });

  it('delete B — content-equal C at a different seq is unusable', { timeout: LONG }, async () => {
    await runEditCase(
      'delete',
      `
        const s = await api.session();
        const a = await s.prompt('A');
        const cc = await s.prompt('C');
        const d = await s.prompt('D');
        return [a, cc, d];
      `,
      [
        ['main:0', 'A=cache'],
        ['main:1', 'C=fresh'],
        ['main:2', 'D=fresh'],
      ],
    );
  });

  it('shared-function edit — discard is path-scoped from the first mismatch', { timeout: LONG }, async () => {
    const base = (v: string) => `
      const sm = await api.session();
      const f = async (s) => await s.prompt('common-${v}');
      const out = await api.parallel([
        async () => { const s = await api.session(); const p = await s.prompt('P'); const x = await f(s); return [p, x]; },
        async () => { const s = await api.session(); const x = await f(s); const q = await s.prompt('Q'); return [x, q]; },
        async () => { const s = await api.session(); const r1 = await s.prompt('R1'); const r2 = await s.prompt('R2'); return [r1, r2]; },
      ]);
      const fin = await sm.prompt('final');
      return { out, fin };
    `;
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('ac6-shared', engine, { pauseAfterCompletedCalls: 6 });
    const out1 = await runner.start(base('v1'));
    expect(out1.status).toBe('paused'); // all six branch calls done, 'final' not yet

    const before = runner.callOutcomes.length;
    const out2 = await runner.resume(base('v2')); // shared fn prompt edited
    expect(out2.status).toBe('completed');
    const m = outcomesByKey(runner, before);
    expect(m.get('main.p0b0:0')).toBe('cache'); // P before the mismatch stays cached
    expect(m.get('main.p0b0:1')).toBe('fresh'); // edited common call runs fresh
    expect(m.get('main.p0b1:0')).toBe('fresh'); // first mismatch at seq 0
    expect(m.get('main.p0b1:1')).toBe('fresh'); // Q re-runs though content matches
    expect(m.get('main.p0b2:0')).toBe('cache'); // untouched path keeps its cache
    expect(m.get('main.p0b2:1')).toBe('cache');
    expect(m.get('main:0')).toBe('fresh'); // final (never completed) runs fresh
  });
});

describe('AC7 — 소유권: 기계 입력 잠금 · 일시정지는 소유 유지 · 종료 시 일괄 해제', () => {
  // ISSUE-161: a person's input is never locked out of a held session (their
  // turns and the runner's take turns — websocket suites); the ledger keeps
  // refusing MACHINE input until the instance lets go.
  it('refuses machine input while held (paused too), replays on resume, releases at end', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      const r1 = await s.prompt('step1');
      const r2 = await s.prompt('step2');
      return [r1, r2];
    `;
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'step1' ? 150 : 0) });
    const { runner } = makeRunner('ac7', engine);

    const running = runner.start(src);
    const gotSession = await waitFor(
      () => runner.ownedSessionIds().length === 1 && runner.events.some((e) => e.startsWith('sent main:0')),
    );
    expect(gotSession).toBe(true);
    const sid = runner.ownedSessionIds()[0];
    expect(judgeSessionInput({ sessionId: sid, kind: 'turn' })).toMatchObject({ code: 'SCRIPT_RUNNER_SESSION_LOCKED' });

    const pausedAt = runner.pause();
    const out1 = await running;
    expect(out1.status).toBe('paused');
    await pausedAt;
    expect(runner.ownedSessionIds()).toContain(sid); // pause keeps ownership
    expect(judgeSessionInput({ sessionId: sid, kind: 'turn' }).allowed).toBe(false);

    const out2 = await runner.resume();
    expect(out2.status).toBe('completed');
    const outcomes = outcomesByKey(runner);
    expect(outcomes.get('main:0')).toBe('cache'); // resume replays step1
    expect(outcomes.get('main:1')).toBe('fresh'); // runs step2 fresh

    expect(runner.ownedSessionIds()).toHaveLength(0); // one-batch release at end
    expect(judgeSessionInput({ sessionId: sid, kind: 'turn' })).toEqual({ allowed: true });
  });
});

describe('AC8 — 전역 동시 실행 상한 1: 부모 대기 중 슬롯 반납, 무교착', () => {
  it('cap 1 runs a parent-awaits-children script to completion', { timeout: LONG }, async () => {
    const src = `
      const s0 = await api.session();
      await s0.prompt('parent-pre');
      const [x, y] = await api.parallel([
        async () => { const s = await api.session(); return await s.prompt('child-a'); },
        async () => { const s = await api.session(); return await s.prompt('child-b'); },
      ]);
      const s1 = await api.session();
      return await s1.prompt('parent-post:' + x + '|' + y);
    `;
    const engine = new MockScriptEngine({ delayFor: () => 30 });
    // Story 52.6, Task 4.2: the legacy per-instance `concurrencyCap` option is
    // retired — a cap-1 scenario injects a TurnSlots(1) directly. The verified
    // mechanism (cap enforcement + parent slot yield) is unchanged.
    const { runner } = makeRunner('ac8', engine, { turnSlots: new TurnSlots(1) });

    const result = await Promise.race([
      runner.start(src),
      sleep(20_000).then(() => ({ status: 'error-paused', reason: 'DEADLOCK: no finish within 20s' }) as const),
    ]);
    expect(result.status).toBe('completed');
    expect(engine.callCount).toBe(4); // all four turns executed
    expect(runner.maxConcurrentTurns).toBe(1); // awaiting parent holds no slot
  });
});

describe('state guards', () => {
  it('start() twice is a defined INVALID_STATE error', { timeout: LONG }, async () => {
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('guard', engine);
    await runner.start(`return 1;`);
    expect(() => runner.start(`return 2;`)).toThrowError(ScriptRunnerError);
  });
});
