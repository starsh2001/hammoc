/**
 * Story 52.2 — session-ownership enforcement suite. Contract 소유권 규칙
 * ①(a pause opens nothing — ISSUE-161: people talk in held sessions freely,
 * only MACHINE input is judged) · ②(handle delegation, one concurrent writer,
 * ID/name load boundary) · ③(approval-response exception), plus explicit
 * release (AC6), the named-session store (AC5), and the ledger's
 * memory-only/replay-reacquire property (Task 1.3).
 *
 * Mock engine throughout (SM Decision 5 — ownership enforcement is host
 * logic, independent of the engine). Tests that pin FIXED external session
 * ids inject a fresh SessionOwnershipLedger per scenario so nothing leaks
 * between tests; cross-instance cases share ONE injected ledger between the
 * two runners, which is exactly the production shape (module-shared ledger).
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readLockTable } from '../lockTable.js';
import { MockScriptEngine } from '../mockEngine.js';
import { NamedSessionStore } from '../namedSessionStore.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { judgeSessionInput, SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();

const LONG = 60_000;

const TWO_SESSION_SRC = `
  const s1 = await api.session();
  const s2 = await api.session();
  const r1 = await s1.prompt('slow-a');
  const r2 = await s2.prompt('b');
  return [r1, r2];
`;

describe('AC1 — 일시정지는 아무것도 열지 않는다 (ISSUE-161)', () => {
  it('a paused instance keeps refusing machine input on every owned session', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow-a' ? 150 : 0) });
    const { runner } = makeRunner('ac1-noarg', engine, { ownershipLedger: ledger });

    const running = runner.start(TWO_SESSION_SRC);
    expect(
      await waitFor(() => runner.ownedSessionIds().length === 2 && runner.events.some((e) => e.startsWith('sent main:0'))),
    ).toBe(true);
    const [sidA, sidB] = runner.ownedSessionIds();

    void runner.pause();
    const out1 = await running;
    expect(out1.status).toBe('paused');

    for (const sid of [sidA, sidB]) {
      expect(judgeSessionInput({ sessionId: sid, kind: 'turn' }, ledger)).toMatchObject({
        allowed: false,
        code: 'SCRIPT_RUNNER_SESSION_LOCKED',
      });
    }

    const out2 = await runner.resume();
    expect(out2.status).toBe('completed');
  });
});

describe('AC2 — 핸들 위임 = 트리 내부 이동 · 한 세션 동시 라이터 1', () => {
  it('delegating a handle into an inline branch never changes the external owner', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('ac2-delegate', engine, {
      ownershipLedger: ledger,
      pauseAfterCompletedCalls: 2,
    });
    const out1 = await runner.start(`
      const s = await api.session();
      await s.prompt('warm');
      const [x] = await api.parallel([
        async () => await s.prompt('in-branch'),
      ]);
      return x;
    `);
    expect(out1.status).toBe('paused'); // parked right after the branch call completed

    const sid = runner.ownedSessionIds()[0];
    // External view (the ledger) — the owner is the top-level instance,
    // before and after the delegation; ownership was taken exactly once.
    expect(ledger.ownerOf(sid)?.instanceId).toBe('ac2-delegate');
    expect(runner.events.filter((e) => e === `session-owned ${sid}`)).toHaveLength(1);
    // Call identity stays call-site scoped (containerRuntime rule): the
    // delegated call recorded on the BRANCH path — intra-tree movement.
    const keys = runner.callOutcomes.map((o) => `${o.key} ${o.prompt}`);
    expect(keys).toContain('main:0 warm');
    expect(keys).toContain('main.p0b0:0 in-branch');

    const out2 = await runner.resume();
    expect(out2.status).toBe('completed');
  });

  it('an overlapping prompt() on the same session is the defined error; sequential reuse is fine', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow-x' ? 150 : 0) });
    const { runner } = makeRunner('ac2-writer', engine, { ownershipLedger: ledger });
    const out = await runner.start(`
      const s = await api.session();
      const [first, second] = await api.parallel([
        async () => await s.prompt('slow-x'),
        async () => { try { return await s.prompt('overlap'); } catch (e) { return 'code=' + e.code; } },
      ]);
      const seq1 = await s.prompt('seq-1');
      const seq2 = await s.prompt('seq-2');
      return { first, second, seq1, seq2 };
    `);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as Record<string, string>) : null;
    expect(value?.first).toBe('r(slow-x)#1');
    expect(value?.second).toBe('code=SCRIPT_RUNNER_CONCURRENT_WRITER'); // one writer per session (계약 ②)
    expect(value?.seq1).toBe('r(seq-1)#2'); // sequential reuse of the same handle is allowed
    expect(value?.seq2).toBe('r(seq-2)#3');
  });
});

describe('AC3 — 소유 중 세션의 ID 로드 = 대기 없이 즉시 실패', () => {
  // RU-14 8th verify: the lock is the MEMBER's — loading a session this
  // member already holds is one more handle on it (no wait, no failure);
  // writing through two handles at once stays CONCURRENT_WRITER. A
  // same-member "already held" failure could not be judged the same way
  // across replay orders and pauses. Another member/tree: still immediate
  // failure (below).
  it('loading a session this member already holds is another handle on it — no wait', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine();
    const { runner } = makeRunner('ac3-self', engine, { ownershipLedger: ledger });
    const out = await runner.start(`
      const a = await api.session({ id: 'ext-self' });
      await a.prompt('p1');
      try { await api.session({ id: 'ext-self' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('no-error');
    // Immediate: the owned case never entered the wait path (deadlock guard).
    expect(runner.events.some((e) => e.startsWith('session-load-waiting'))).toBe(false);
  });

  it('loading a session ANOTHER instance holds fails immediately', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger(); // shared between both runners
    const holder = makeRunner('ac3-holder', new MockScriptEngine(), {
      ownershipLedger: ledger,
      pauseAfterCompletedCalls: 1,
    });
    const held = await holder.runner.start(`
      const a = await api.session({ id: 'ext-other' });
      await a.prompt('hold');
      await a.prompt('more');
      return 'x';
    `);
    expect(held.status).toBe('paused'); // pause keeps the lock — ext-other stays owned

    const loader = makeRunner('ac3-loader', new MockScriptEngine(), { ownershipLedger: ledger });
    const out = await loader.runner.start(`
      try { await api.session({ id: 'ext-other' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_SESSION_OWNED');

    holder.runner.abort('test cleanup');
  });
});

describe('AC4 — 무소속 세션의 ID 로드: 진행 중 턴 배수 후 획득', () => {
  it('waits out the in-flight manual turn, then acquires and starts driving', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine({
      delayFor: (p) => (p === 'warmup' ? 300 : p === 'manual-slow' ? 500 : 0),
    });
    const { runner } = makeRunner('ac4-drain', engine, { ownershipLedger: ledger });

    const running = runner.start(`
      const w = await api.session();
      await w.prompt('warmup');
      const s = await api.session({ id: 'ext-free' });
      return await s.prompt('after');
    `);
    // A person's turn is in flight on the UNOWNED session while the script is
    // still in its warmup call (the server registers every real stream).
    expect(await waitFor(() => runner.events.some((e) => e.startsWith('sent main:0')))).toBe(true);
    let finishTurn!: () => void;
    ledger.noteTurn('ext-free', new Promise<void>((resolve) => { finishTurn = resolve; }));

    expect(await waitFor(() => runner.events.includes('session-load-waiting ext-free'))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runner.events).not.toContain('session-owned ext-free'); // still waiting
    const endedAt = runner.events.length;
    finishTurn();

    const out = await running;
    expect(out.status).toBe('completed');
    // Order: wait registered → the in-flight turn ends → acquisition → first prompt.
    const ownIdx = runner.events.indexOf('session-owned ext-free');
    const promptIdx = runner.events.findIndex((e) => e.startsWith('sent main:1'));
    expect(ownIdx).toBeGreaterThanOrEqual(endedAt);
    expect(promptIdx).toBeGreaterThan(ownIdx);
  });
});

describe('AC5 — 이름 로드와 명명 저장소 (옛 @save/@load 후신)', () => {
  it('saveAs → release → another instance re-acquires by name (the saved-script sharing path)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine(); // shared: the session lives across instances
    const first = makeRunner('named-a', engine, { ownershipLedger: ledger });
    const outA = await first.runner.start(`
      const s = await api.session();
      await s.prompt('a1');
      await s.saveAs('리뷰세션');
      await s.release();
      return 'A-done';
    `);
    expect(outA.status).toBe('completed');

    const created = first.store.load().find((r) => r.type === 'session-created');
    const sidA = created?.type === 'session-created' ? created.sessionId : undefined;
    expect(sidA).toBeTypeOf('string');
    // Persistent, project-scoped, instance-independent binding.
    expect(new NamedSessionStore(TEST_PROJECT).resolve('리뷰세션')).toBe(sidA);

    const second = makeRunner('named-b', engine, { ownershipLedger: ledger });
    const outB = await second.runner.start(`
      const s = await api.session({ name: '리뷰세션' });
      return await s.prompt('b1');
    `);
    expect(outB.status).toBe('completed');
    // Same real session: the loaded record points at A's session and the
    // mock's per-session turn counter continued (a1 was turn #1).
    const loaded = second.store.load().find((r) => r.type === 'session-loaded');
    expect(loaded?.type === 'session-loaded' ? loaded.sessionId : null).toBe(sidA);
    expect(outB.status === 'completed' ? outB.value : null).toBe('r(b1)#2');

    // The store file is a SIBLING of instance dirs — the registry's restore
    // scan (directories only) must never mistake it for an instance.
    const restored = new ScriptRunnerRegistry().restore(TEST_PROJECT);
    expect(restored.map((d) => d.instanceId).sort()).toEqual(['named-a', 'named-b']);
  });

  it('a name load while the owner still holds the session fails immediately (no release, no sharing)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine();
    const holder = makeRunner('named-hold', engine, {
      ownershipLedger: ledger,
      pauseAfterCompletedCalls: 1,
    });
    const held = await holder.runner.start(`
      const s = await api.session();
      await s.saveAs('잡힌세션');
      await s.prompt('h1');
      await s.prompt('h2');
      return 1;
    `);
    expect(held.status).toBe('paused');

    const loader = makeRunner('named-load', engine, { ownershipLedger: ledger });
    const out = await loader.runner.start(`
      try { await api.session({ name: '잡힌세션' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_SESSION_OWNED');
    holder.runner.abort('test cleanup');
  });

  it('an unregistered name is the defined error', { timeout: LONG }, async () => {
    const { runner } = makeRunner('named-ghost', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out = await runner.start(`
      try { await api.session({ name: 'ghost' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_UNKNOWN_SESSION_NAME');
  });

  it('name resolution is fixed at acquisition: rebinding never changes a replay (결정성 경계)', { timeout: LONG }, async () => {
    new NamedSessionStore(TEST_PROJECT).bind('pin', 'ext-pin-1');
    const src = `
      const s = await api.session({ name: 'pin' });
      const one = await s.prompt('one');
      const two = await s.prompt('two');
      return [one, two];
    `;
    const first = makeRunner('named-pin', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      pauseAfterCompletedCalls: 1,
    });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('paused');

    // Rebind the name to a DIFFERENT session while paused (last write wins).
    new NamedSessionStore(TEST_PROJECT).bind('pin', 'ext-pin-2');

    // Restart: fresh runner, fresh ledger. Replay reuses the session ledger
    // (session-loaded record) — the name is NOT re-resolved.
    const second = makeRunner('named-pin', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
    });
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('completed');
    expect(second.runner.events.some((e) => e.includes('session-replayed main#0 ext-pin-1'))).toBe(true);
    const sessionsUsed = second.store
      .load()
      .filter((r) => r.type === 'completed')
      .map((r) => (r.type === 'completed' ? r.sessionId : ''));
    expect(new Set(sessionsUsed)).toEqual(new Set(['ext-pin-1'])); // original session throughout
  });
});

describe('AC6 — release 집행: 반납 · 죽은 핸들의 시끄러운 실패', () => {
  it('an uncaught prompt() on a released handle is the defined error + error-pause', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('rel-uncaught', new MockScriptEngine(), { ownershipLedger: ledger });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('ok');
      await s.release();
      await s.prompt('dead');
      return 'never';
    `);
    expect(out.status).toBe('error-paused'); // ⓐ-2 default — noisy, not silent
    expect(out.status === 'error-paused' ? out.reason : '').toContain('SCRIPT_RUNNER_SESSION_RELEASED');
  });

  it('a caught dead-handle error continues the script (ⓐ-2 on_fail: continue)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('rel-caught', new MockScriptEngine(), { ownershipLedger: ledger });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('ok');
      await s.release();
      let code = '';
      try { await s.prompt('dead'); } catch (e) { code = e.code; }
      const s2 = await api.session();
      const more = await s2.prompt('more');
      return { code, more };
    `);
    expect(out.status).toBe('completed');
    const value = out.status === 'completed' ? (out.value as { code: string; more: string }) : null;
    expect(value?.code).toBe('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(value?.more).toContain('r(more)');
  });

  it('release makes the session unowned, free for anyone, and never double-releases at instance end', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('rel-free', new MockScriptEngine(), { ownershipLedger: ledger });
    const out = await runner.start(`
      const s = await api.session();
      await s.prompt('ok');
      await s.release();
      return 'done';
    `);
    expect(out.status).toBe('completed');
    const sid = runner.events.find((e) => e.startsWith('session-owned '))!.split(' ')[1];
    expect(ledger.isOwned(sid)).toBe(false); // individual hand-back, not held to the end
    expect(runner.events.filter((e) => e === `session-released ${sid}`)).toHaveLength(1);
    // The end-of-instance batch had nothing left — no double release.
    expect(runner.events).not.toContain('ownership-released');
    // Free for machine input too.
    expect(judgeSessionInput({ sessionId: sid, kind: 'turn' }, ledger)).toEqual({ allowed: true });
  });

  it('a host-side (user) release kills the running script handle the same way', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow-hold' ? 300 : 0) });
    const { runner } = makeRunner('rel-host', engine, { ownershipLedger: ledger });
    const running = runner.start(`
      const s = await api.session();
      await s.prompt('slow-hold');
      await s.prompt('next');
      return 'never';
    `);
    expect(await waitFor(() => runner.ownedSessionIds().length === 1)).toBe(true);
    const sid = runner.ownedSessionIds()[0];
    runner.releaseSession(sid); // the user hand-back stand-in (UI is a later epic)
    const out = await running;
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toContain('SCRIPT_RUNNER_SESSION_RELEASED');
    expect(ledger.isOwned(sid)).toBe(false);
  });
});

describe('AC7 — 승인·질문 예외: 그 응답 하나만', () => {
  it('a response aimed at a NON-pending request is blocked (only the awaited one passes)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    ledger.own('sid-x', {
      instanceId: 'i1',
      projectSlug: 'p',
      hooks: { pendingRequestId: () => 'req-real' },
    });
    expect(judgeSessionInput({ sessionId: 'sid-x', kind: 'approval-response', requestId: 'req-fake' }, ledger).allowed).toBe(false);
    expect(judgeSessionInput({ sessionId: 'sid-x', kind: 'approval-response', requestId: 'req-real' }, ledger).allowed).toBe(true);
    expect(judgeSessionInput({ sessionId: 'sid-x', kind: 'turn' }, ledger).allowed).toBe(false);
    expect(judgeSessionInput({ sessionId: 'unowned', kind: 'turn' }, ledger)).toEqual({ allowed: true });
  });
});

describe('Task 1.3 — 원장 비영속 · 재시작 후 replay 재획득', () => {
  it('the ledger does not survive a restart; resume replay re-acquires from the session ledger', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      const one = await s.prompt('one');
      const two = await s.prompt('two');
      return [one, two];
    `;
    const ledger1 = new SessionOwnershipLedger();
    const first = makeRunner('nonpersist', new MockScriptEngine(), {
      ownershipLedger: ledger1,
      pauseAfterCompletedCalls: 1,
    });
    const out1 = await first.runner.start(src);
    expect(out1.status).toBe('paused');
    const sid = first.runner.ownedSessionIds()[0];
    expect(ledger1.isOwned(sid)).toBe(true);

    // "Restart": fresh runner over the same checkpoint, FRESH ledger — the
    // ownership book is memory-only and did not come back (SM Decision 1).
    const ledger2 = new SessionOwnershipLedger();
    expect(ledger2.isOwned(sid)).toBe(false);
    const second = makeRunner('nonpersist', new MockScriptEngine(), {
      ownershipLedger: ledger2,
      pauseAfterCompletedCalls: 1, // park after 'two' so re-acquisition is observable
    });
    const out2 = await second.runner.resume();
    expect(out2.status).toBe('paused');
    // Replay walked the session-created record and re-took ownership.
    expect(ledger2.isOwned(sid)).toBe(true);
    expect(second.runner.ownedSessionIds()).toEqual([sid]);

    const out3 = await second.runner.resume();
    expect(out3.status).toBe('completed');
    expect(ledger2.isOwned(sid)).toBe(false); // one-batch release at the end
  });
});

// ── Story 53.2, Task 1.1 — 원장 변화 관측 표면(선택 구독) ────────────────────
// Pure ledger tests: own / release / releaseAllOwnedBy notifications, payload
// shape (identification fields only, projectSlug lifted from the entry),
// unsubscribe, and listener-fault isolation. No runner involved — the surface
// is observation-only and must not touch judge()/noteTurn() semantics.
describe('Story 53.2 — ownership-change subscription surface', () => {
  const hooks = { pendingRequestId: () => undefined };

  it('notifies own() with identification fields only (projectSlug lifted, hooks never leak)', () => {
    const ledger = new SessionOwnershipLedger();
    const changes: unknown[] = [];
    ledger.subscribe((c) => changes.push(c));

    ledger.own('s1', { instanceId: 'i1', projectSlug: 'proj-a', displayName: 'my-script #3', hooks });
    ledger.own('s2', { instanceId: 'i1', projectSlug: 'proj-a', hooks }); // no displayName (child-acquired shape)

    expect(changes).toEqual([
      { sessionId: 's1', projectSlug: 'proj-a', owner: { instanceId: 'i1', displayName: 'my-script #3' } },
      { sessionId: 's2', projectSlug: 'proj-a', owner: { instanceId: 'i1' } },
    ]);
    expect(Object.keys(changes[1] as object)).not.toContain('hooks');
  });

  it('notifies release() with owner:null and the entry projectSlug; unowned release stays silent', () => {
    const ledger = new SessionOwnershipLedger();
    const changes: Array<{ sessionId: string; projectSlug: string; owner: unknown }> = [];
    ledger.own('s1', { instanceId: 'i1', projectSlug: 'proj-a', hooks });
    ledger.subscribe((c) => changes.push(c));

    expect(ledger.release('s1')).toBe(true);
    expect(ledger.release('never-owned')).toBe(false);

    expect(changes).toEqual([{ sessionId: 's1', projectSlug: 'proj-a', owner: null }]);
  });

  it('releaseAllOwnedBy notifies once PER released session; individually released sessions do not double-notify', () => {
    const ledger = new SessionOwnershipLedger();
    ledger.own('s1', { instanceId: 'i1', projectSlug: 'proj-a', hooks });
    ledger.own('s2', { instanceId: 'i1', projectSlug: 'proj-a', hooks });
    ledger.own('s3', { instanceId: 'other', projectSlug: 'proj-b', hooks });
    ledger.release('s1'); // gone before the batch

    const changes: Array<{ sessionId: string; owner: unknown }> = [];
    ledger.subscribe((c) => changes.push(c));
    const released = ledger.releaseAllOwnedBy('i1');

    expect(released).toEqual(['s2']);
    expect(changes).toEqual([{ sessionId: 's2', projectSlug: 'proj-a', owner: null }]);
    expect(ledger.isOwned('s3')).toBe(true); // other instance untouched, not notified
  });

  it('unsubscribing stops notifications (default state = no listener = no observation)', () => {
    const ledger = new SessionOwnershipLedger();
    const changes: unknown[] = [];
    const unsubscribe = ledger.subscribe((c) => changes.push(c));
    ledger.own('s1', { instanceId: 'i1', projectSlug: 'p', hooks });
    unsubscribe();
    ledger.release('s1');
    expect(changes).toHaveLength(1);
  });

  it('isolates listener exceptions: ledger ops complete and sibling listeners still fire', () => {
    const ledger = new SessionOwnershipLedger();
    const seen: string[] = [];
    ledger.subscribe(() => {
      throw new Error('observer fault');
    });
    ledger.subscribe((c) => seen.push(`${c.sessionId}:${c.owner ? 'own' : 'release'}`));

    expect(() => ledger.own('s1', { instanceId: 'i1', projectSlug: 'p', hooks })).not.toThrow();
    expect(ledger.isOwned('s1')).toBe(true); // enforcement unharmed
    expect(judgeSessionInput({ sessionId: 's1', kind: 'turn' }, ledger).allowed).toBe(false);
    expect(() => ledger.release('s1')).not.toThrow();
    expect(ledger.isOwned('s1')).toBe(false);
    expect(seen).toEqual(['s1:own', 's1:release']);
  });
});

describe('saveAs name check vs. a recorded binding (review 2026-10-02)', () => {
  it('a binding an earlier version recorded with an empty name still replays on resume; a new one is refused', { timeout: 60_000 }, async () => {
    const { store, runner } = makeRunner('saveas-legacy-empty', new MockScriptEngine(), { ownershipLedger: new SessionOwnershipLedger() });
    const first = await runner.start(`const s = await api.session(); await s.prompt('a'); throw new Error('stop');`);
    expect(first.status).toBe('error-paused');
    const sessionId = runner.ownedSessionIds()[0];
    // What the pre-check version wrote for `s.saveAs('')` between the two prompts.
    store.append({ type: 'session-saved', name: '', sessionId });
    const resumed = await runner.resume(
      `const s = await api.session(); await s.prompt('a'); await s.saveAs(''); await s.prompt('b'); ` +
        `try { await s.saveAs(' '); return 'accepted'; } catch (e) { return e.code; }`,
    );
    expect(resumed, runner.events.filter((e) => /saved|error|fail|diverg/.test(e)).join(' | ')).toEqual({
      status: 'completed',
      value: 'SCRIPT_RUNNER_INVALID_STATE',
    });
  });
});

describe('fresh-restart recovery hands the dropped session back (incident 2026-10-09)', () => {
  /** SDK-shaped: the session id exists from the first turn's acceptance, and
   * the judge finds no transcript for it — the engine died before writing a
   * line (a CLI process that failed to start). */
  class DeferredNoTranscriptEngine extends MockScriptEngine {
    override async createSession(): Promise<string | null> {
      return null;
    }
    override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
      return super.send({ ...args, sessionId: args.sessionId ?? `sdk-${randomUUID().slice(0, 8)}` });
    }
    override async judge(): Promise<RecoveryJudgment> {
      return { verdict: 'not-delivered', evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
    }
  }

  it('the session that never materialized leaves the instance when the call re-runs in a new one', { timeout: LONG }, async () => {
    const src = `
      const s = await api.session();
      await s.prompt('A');
      await s.prompt('B');
      return 'ok';`;
    const ledger = new SessionOwnershipLedger();
    const failing = new DeferredNoTranscriptEngine({
      failFor: (p) => (p === 'A' ? { phase: 'after-accept', times: 1 } : undefined),
    });
    const { runner } = makeRunner('fresh-restart-release', failing, { ownershipLedger: ledger });
    expect((await runner.start(src)).status).toBe('error-paused');
    const [dropped] = runner.ownedSessionIds();
    expect(dropped).toBeDefined();

    const { runner: resumed } = makeRunner('fresh-restart-release', new DeferredNoTranscriptEngine(), {
      ownershipLedger: ledger,
      pauseAfterCompletedCalls: 1,
    });
    expect((await resumed.resume(src)).status).toBe('paused');
    expect(resumed.events.some((e) => e.startsWith('recovery-fresh-restart'))).toBe(true);
    // Only the re-created session is held — mid-run, not just at the end.
    const owned = resumed.ownedSessionIds();
    expect(owned).toHaveLength(1);
    expect(owned).not.toContain(dropped);
    expect(judgeSessionInput({ sessionId: dropped, kind: 'turn' }, ledger)).toEqual({ allowed: true });
    // A restart re-registers locks from this table — the dropped one must not come back.
    expect(Object.keys(readLockTable(TEST_PROJECT))).toEqual(owned);

    expect(await resumed.resume(src)).toEqual({ status: 'completed', value: 'ok' });
  });
});
