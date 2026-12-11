/**
 * RU-14 14회차 재리뷰 수정 회귀 (2026-09-30) — docs/code-review/RU-14.verdict.14.md
 * 채택 항목 중 단위 수준에서 고정 가능한 축:
 *  · #1 codex 생성 핸들(request 'create:codex')도 "새 세션 재생성" 복구
 *    (1회차 #10)를 받는다 — 소비 판독점이 creation-family 를 본다;
 *  · #2 전달 불명(ENGINE_DELIVERY_UNKNOWN)은 자동 재전송 대상도, 스크립트
 *    전달 대상도 아니다 — error-pause 로 멈추고 기록은 pending 으로 남아
 *    재개가 재판정한다;
 *  · #5 codex 판정기의 ② 넛지 수확 (Claude 판정기 #24 규칙 이식);
 *  · #8 빈 문자열 id/name 은 조용한 신규 생성이 아니라 정의된 에러다.
 * (#3 재개 결과의 롤아웃 1차 확정과 #7 의 소비 지점은 productEngine —
 * harness 전용이라 vitest 비대상. #7 의 locator 축은
 * sessionService.codex.test.ts 가, #5 의 판정기 축은 이 파일이 고정한다.)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { judgeFromCodexRollout } from '../codexTranscriptJudge.js';
import { judgeCodexSession } from '../productEngineCodex.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

const getHome = useTempHammocHome();
const LONG = 60_000;

/** Judge stub: rollout/transcript provably absent → grounded ① evidence. */
class NotDeliveredJudgeEngine extends MockScriptEngine {
  override async judge(): Promise<RecoveryJudgment> {
    return {
      verdict: 'not-delivered',
      evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 },
    };
  }
}

describe('#1 — create:codex 핸들의 신규 세션 재생성 복구', () => {
  const src = `
    const s = await api.session({ engine: 'codex' });
    await s.prompt('boom');
    return 'done';
  `;

  it('첫 턴 크래시 + 기록 부재 판정이 죽은 스레드 재개 대신 fresh-restart 로 간다', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const seedEngine = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { runner } = makeRunner('r14-create-codex', seedEngine, { ownershipLedger: ledger });
    expect((await runner.start(src)).status).toBe('error-paused');

    const engine2 = new NotDeliveredJudgeEngine();
    const { runner: resumed } = makeRunner('r14-create-codex', engine2, { ownershipLedger: ledger });
    const out = await resumed.resume(src);
    expect(out.status).toBe('completed');
    // The creation-family read point now covers 'create:codex': the resend
    // re-CREATES a session instead of resuming the never-materialized one
    // (the pre-fix path — an error-pause loop on every resume).
    expect(resumed.events.some((e) => e.startsWith('recovery-fresh-restart'))).toBe(true);
    // …and the fresh spawn still rides the handle's codex axis.
    expect(engine2.sendEngines).toEqual(['codex']);
  });
});

describe('#2 — 전달 불명(ENGINE_DELIVERY_UNKNOWN)은 재전송도 전달도 아니다', () => {
  const src = `
    const s = await api.session();
    try {
      await s.prompt('spawn');
    } catch (e) {
      return 'delivered:' + e.code;
    }
    return 'ok';
  `;

  // Product-shaped (RU-14 verify T-1): the real codex adapter DEFERS session
  // creation to the first prompt's acceptance, so a delivery-unknown first
  // turn leaves an intent with NO session id — the shape the resume path
  // actually sees. A non-deferring mock put an id on the intent and made the
  // resume look like a judged recovery, which the product never has here.
  class DeliveryUnknownOnceEngine extends MockScriptEngine {
    threw = 0;
    override async createSession(): Promise<string | null> {
      return null; // defer — the product codex spawn shape
    }
    override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
      if (args.prompt === 'spawn' && this.threw === 0) {
        this.threw++;
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN,
          'thread id never surfaced within the wait bound',
        );
      }
      return super.send(args);
    }
  }

  it('error-pause 로 멈추고, 자동 재전송·call-failed 기록·스크립트 전달이 전부 없다', { timeout: LONG }, async () => {
    const engine = new DeliveryUnknownOnceEngine();
    const { runner, store } = makeRunner('r14-delivery-unknown', engine);
    const out = await runner.start(src);
    // Host-side stop: the script's catch never ran (a delivered failure
    // would have completed with 'delivered:…').
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain(SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN);
    expect(engine.threw).toBe(1); // the attempt was NOT auto-resent
    expect(store.load().some((r) => r.type === 'call-failed')).toBe(false);
  });

  it('재개는 판정 없이 새로 실행한다 — id 미기록이라 판정 대상이 없고, 재전송은 재개라는 명시 조작 뒤에서만 일어난다 (verify T-1 정정)', { timeout: LONG }, async () => {
    const engine = new DeliveryUnknownOnceEngine();
    const { runner } = makeRunner('r14-delivery-retry', engine);
    expect((await runner.start(src)).status).toBe('error-paused');

    // The judge must NOT be consulted: a delivery-unknown intent carries no
    // session id (deferred product shape), so resume re-runs it fresh — the
    // documented, message-stated semantics; a judged recovery here would be
    // fiction (there is nothing on record to judge against).
    class JudgeForbiddenEngine extends MockScriptEngine {
      judgeCalls = 0;
      override async createSession(): Promise<string | null> {
        return null;
      }
      override async judge(): Promise<RecoveryJudgment> {
        this.judgeCalls++;
        throw new Error('judge must not be called for an id-less pending intent');
      }
    }
    const engine2 = new JudgeForbiddenEngine();
    const { runner: resumed } = makeRunner('r14-delivery-retry', engine2);
    const out = await resumed.resume(src);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('ok');
    expect(engine2.judgeCalls).toBe(0);
  });
});

describe('#5 — codex 판정기의 ② 넛지 수확 (Claude #24 규칙 이식)', () => {
  const SID = 'cx-nudge-session';
  const NUDGE = 'Continue. Finish the previous instruction now.';
  let fixtureSeq = 0;

  function writeRollout(lines: object[]): string {
    const dir = join(getHome(), 'fixtures');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `rollout-r14-${fixtureSeq++}.jsonl`);
    const withOrdinals = lines.map((l, i) => ({ timestamp: '2026-09-30T00:00:00.000Z', ordinal: i, ...l }));
    writeFileSync(p, withOrdinals.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    return p;
  }

  const taskStarted = (turnId: string) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
  const taskComplete = (turnId: string, lastAgentMessage: string) => ({
    type: 'event_msg',
    payload: { type: 'task_complete', turn_id: turnId, last_agent_message: lastAgentMessage },
  });
  const user = (text: string, turnId: string) => ({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  });
  const assistant = (text: string, turnId: string) => ({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  });

  const interruptedThenNudge = () => [
    user('do work', 't1'),
    taskStarted('t1'),
    assistant('progress report', 't1'),
    user(NUDGE, 't2'),
    taskStarted('t2'),
    assistant('final answer', 't2'),
    taskComplete('t2', 'final answer'),
  ];

  it('중단된 원턴 바로 다음의 완료된 넛지 턴을 수확한다 (+continue-harvested)', async () => {
    const p = writeRollout(interruptedThenNudge());
    const judged = await judgeFromCodexRollout({
      rolloutPath: p,
      sessionId: SID,
      prompt: 'do work',
      occurrence: 1,
      continuationPrompt: NUDGE,
    });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('final answer');
    expect(judged.evidence.detail).toContain('continue-harvested');
  });

  it('넛지 미제공이면 종전대로 interrupted (재넛지 경로)', async () => {
    const p = writeRollout(interruptedThenNudge());
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'do work', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
  });

  it('다음 사용자 턴이 넛지가 아니거나 넛지 턴이 미완료면 interrupted', async () => {
    const notNudge = writeRollout([
      user('do work', 't1'),
      taskStarted('t1'),
      user('unrelated steering', 't2'),
      taskStarted('t2'),
      taskComplete('t2', 'steered answer'),
    ]);
    const judgedA = await judgeFromCodexRollout({
      rolloutPath: notNudge,
      sessionId: SID,
      prompt: 'do work',
      occurrence: 1,
      continuationPrompt: NUDGE,
    });
    expect(judgedA.verdict).toBe('interrupted');

    const nudgeUnfinished = writeRollout([
      user('do work', 't1'),
      taskStarted('t1'),
      user(NUDGE, 't2'),
      taskStarted('t2'),
      assistant('still going', 't2'),
    ]);
    const judgedB = await judgeFromCodexRollout({
      rolloutPath: nudgeUnfinished,
      sessionId: SID,
      prompt: 'do work',
      occurrence: 1,
      continuationPrompt: NUDGE,
    });
    expect(judgedB.verdict).toBe('interrupted');
  });

  it('judgeCodexSession 이 continuationPrompt 를 판정기까지 관통시킨다', async () => {
    const p = writeRollout(interruptedThenNudge());
    const judged = await judgeCodexSession({
      rolloutPath: p,
      sessionId: SID,
      prompt: 'do work',
      occurrence: 1,
      continuationPrompt: NUDGE,
    });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('final answer');
  });
});

describe('#8 — 빈 문자열 id/name 은 정의된 에러 (조용한 신규 생성 금지)', () => {
  it('session({ id: "" }) / ({ name: "" }) / ({ id: "   " }) 전부 INVALID_STATE', { timeout: LONG }, async () => {
    const { runner, store } = makeRunner('r14-empty-id', new MockScriptEngine());
    const out = await runner.start(`
      const codes = [];
      try { await api.session({ id: '' }); } catch (e) { codes.push(e.code); }
      try { await api.session({ name: '' }); } catch (e) { codes.push(e.code); }
      try { await api.session({ id: '   ' }); } catch (e) { codes.push(e.code); }
      return codes;
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : []).toEqual([
      'SCRIPT_RUNNER_INVALID_STATE',
      'SCRIPT_RUNNER_INVALID_STATE',
      'SCRIPT_RUNNER_INVALID_STATE',
    ]);
    // No acquisition slipped through as a silent creation.
    expect(store.load().some((r) => r.type === 'session-created')).toBe(false);
  });
});

describe('검증 신규-2 — 잘못된 id 의 실패는 정직한 요청 키로 기록된다', () => {
  it("caught 된 id:'' 실패 뒤 그 줄을 api.session() 으로 고치면 분기해 새로 실행된다 (옛 실패 재생 금지)", { timeout: LONG }, async () => {
    const bad = `
      try { await api.session({ id: '' }); } catch (e) { /* took the other road */ }
      const t = await api.session();
      await t.prompt('warm');
      await t.prompt('second');
      return 'done';
    `;
    const { runner, store } = makeRunner('r14v-honest-key', new MockScriptEngine(), { pauseAfterCompletedCalls: 1 });
    expect((await runner.start(bad)).status).toBe('paused');
    // The caught failure is on record — under the HONEST key ('id:'), never 'create'.
    const failed = store.load().find((r) => r.type === 'call-failed');
    expect(failed).toBeDefined();
    expect((failed as { prompt?: string }).prompt).toBe('id:');

    // Edit the failed line to a plain creation and resume: the request
    // differs, so the path DIVERGES and everything re-runs fresh — pre-fix
    // the failure was recorded as 'create' and replayed onto the edited call.
    const fixed = `
      const s = await api.session();
      await s.prompt('warm');
      await s.prompt('second');
      return 'done2';
    `;
    const { runner: resumed } = makeRunner('r14v-honest-key', new MockScriptEngine());
    const out2 = await resumed.resume(fixed);
    expect(out2.status).toBe('completed');
    expect(out2.status === 'completed' ? out2.value : null).toBe('done2');
    expect(resumed.events.some((e) => e.startsWith('path-diverged'))).toBe(true);
  });
});
