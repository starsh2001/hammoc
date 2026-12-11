/**
 * Story 52.5 — judgment-layer suite (mock/fixture, zero cost).
 *
 * ⑴ provider guard (AC5): a session outside the runner's engine support is a
 *    defined immediate failure at load AND at recovery judgment — a Claude
 *    judge silently judging a Codex session is structurally impossible.
 * ⑵ judgment-impossible (AC6): a judge failure rejects as the defined
 *    JUDGMENT_INDETERMINATE error; uncaught → error-pause + reason (the ⓐ-2
 *    default), caught → the script continues. DISTINCT from "no record in
 *    the transcript" (grounded ①).
 * ⑶ CLI UUID-absent mode (AC3): the content+occurrence path judged as a
 *    first-class mode over fixed Claude JSONL, ladder ①②③ + repeated-prompt
 *    occurrence separation with a mid-occurrence fault.
 * ⑷ Codex judge (AC4): ladder + occurrence + turnId-primary over synthesized
 *    rollout fixtures shaped EXACTLY like the 2026-09-25 real-rollout
 *    measurement (task_started/task_complete/turn_aborted, passthrough
 *    turn_id, intermediate assistant records). Parser consumed, not modified.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { judgeFromCodexRollout } from '../codexTranscriptJudge.js';
import { MockScriptEngine, type MockEngineOptions } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { harvestLatestTurn, judgeFromTranscript } from '../transcriptJudge.js';
import type { RecoveryJudgment } from '../types.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

const getHome = useTempHammocHome();

const LONG = 60_000;

// --------------------------------------------------------------- fixtures

let fixtureSeq = 0;

/** Write a Claude-JSONL transcript fixture; returns its path. */
function writeClaudeTranscript(lines: object[]): string {
  const dir = join(getHome(), 'fixtures');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `claude-${fixtureSeq++}.jsonl`);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return p;
}

const userRec = (text: string, uuid?: string) => ({
  type: 'user',
  ...(uuid ? { uuid } : {}),
  message: { role: 'user', content: text },
});
const assistantRec = (text: string, stopReason: string | null) => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: stopReason,
  },
});
const toolResultCarrier = () => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
});

/** Write a Codex rollout fixture (measured 2026-09-25 shape); returns its path. */
function writeCodexRollout(lines: object[]): string {
  const dir = join(getHome(), 'fixtures');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `rollout-${fixtureSeq++}.jsonl`);
  const withOrdinals = lines.map((l, i) => ({ timestamp: '2026-09-25T00:00:00.000Z', ordinal: i, ...l }));
  writeFileSync(p, withOrdinals.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return p;
}

const cxTaskStarted = (turnId: string) => ({
  type: 'event_msg',
  payload: { type: 'task_started', turn_id: turnId },
});
const cxTaskComplete = (turnId: string, lastAgentMessage: string) => ({
  type: 'event_msg',
  payload: { type: 'task_complete', turn_id: turnId, last_agent_message: lastAgentMessage },
});
const cxTurnAborted = (turnId: string) => ({
  type: 'event_msg',
  payload: { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' },
});
const cxUser = (text: string, turnId: string) => ({
  type: 'response_item',
  payload: {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  },
});
const cxAssistant = (text: string, turnId: string) => ({
  type: 'response_item',
  payload: {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  },
});

/** Mock engine with an injectable judge — the runner-level judgment seams. */
class JudgingEngine extends MockScriptEngine {
  constructor(
    private judgeImpl: (args: {
      sessionId: string;
      prompt: string;
      occurrence: number;
      promptUuid?: string;
    }) => Promise<RecoveryJudgment>,
    opts?: MockEngineOptions,
  ) {
    super(opts);
  }
  override judge(args: {
    sessionId: string;
    prompt: string;
    occurrence: number;
    promptUuid?: string;
  }): Promise<RecoveryJudgment> {
    return this.judgeImpl(args);
  }
}

/** Drive an instance into error-pause with an unfinished (intent+sent) record
 * for 'boom' — the judge-path setup shared by the AC5/AC6 runner tests. */
async function seedUnfinishedBoom(instanceId: string, ledger: SessionOwnershipLedger) {
  const engine = new MockScriptEngine({
    failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
  });
  const { runner } = makeRunner(instanceId, engine, { ownershipLedger: ledger });
  const out = await runner.start(`
    const s = await api.session();
    await s.prompt('warm');
    await s.prompt('boom');
    return 'done';
  `);
  expect(out.status).toBe('error-paused');
  return { source: `
    const s = await api.session();
    await s.prompt('warm');
    await s.prompt('boom');
    return 'done';
  ` };
}

// ---------------------------------------------------- AC3: CLI UUID-absent mode

describe('AC3 — CLI 판정: UUID 부재 내용 대조 모드 (1급 경로)', () => {
  it('ladder ① — no user record for the prompt', async () => {
    const p = writeClaudeTranscript([userRec('other prompt'), assistantRec('irrelevant', 'end_turn')]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 1 });
    expect(judged.verdict).toBe('not-delivered');
    expect(judged.evidence.detail).toBe('uuid-absent-content-mode');
  });

  it('ladder ② — user record present, no terminally-stopped assistant', async () => {
    const p = writeClaudeTranscript([
      userRec('target'),
      assistantRec('partial…', null), // mid-kill leaves a null stop_reason
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.assistantInTurn).toBe(1);
  });

  it('ladder ③ — terminal answer harvested; tool-result carriers are not turn boundaries', async () => {
    const p = writeClaudeTranscript([
      userRec('target'),
      toolResultCarrier(), // type:'user' but NOT a turn boundary
      assistantRec('the ', null),
      assistantRec('answer', 'end_turn'),
      userRec('next prompt'),
      assistantRec('other turn', 'end_turn'),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 1 });
    expect(judged.verdict).toBe('completed');
    // Two assistant records = two text blocks: RU-14.3 v2 verify12 신규-A (owner
    // Q67 ⓐ) joins blocks with a blank line (it was a bare 'the answer').
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('the \n\nanswer');
  });

  it('empty/absent transcript stays grounded ① (not judgment-impossible)', async () => {
    const judged = await judgeFromTranscript({
      transcriptPath: join(getHome(), 'no-such-transcript.jsonl'),
      prompt: 'target',
      occurrence: 1,
    });
    expect(judged.verdict).toBe('not-delivered');
    expect(judged.evidence.transcriptFound).toBe(false);
  });

  it('회차 구분 — the same prompt N times judges per occurrence, mid-occurrence fault included', async () => {
    const p = writeClaudeTranscript([
      userRec('repeat me'),
      assistantRec('answer #1', 'end_turn'),
      userRec('repeat me'),
      assistantRec('half…', null), // occurrence 2 died mid-turn
      userRec('repeat me'),
      assistantRec('answer #3', 'end_turn'),
    ]);
    const occ1 = await judgeFromTranscript({ transcriptPath: p, prompt: 'repeat me', occurrence: 1 });
    const occ2 = await judgeFromTranscript({ transcriptPath: p, prompt: 'repeat me', occurrence: 2 });
    const occ3 = await judgeFromTranscript({ transcriptPath: p, prompt: 'repeat me', occurrence: 3 });
    const occ4 = await judgeFromTranscript({ transcriptPath: p, prompt: 'repeat me', occurrence: 4 });
    expect(occ1.verdict).toBe('completed');
    expect(occ1.verdict === 'completed' ? occ1.response : '').toBe('answer #1');
    expect(occ2.verdict).toBe('interrupted');
    expect(occ3.verdict).toBe('completed');
    expect(occ3.verdict === 'completed' ? occ3.response : '').toBe('answer #3');
    expect(occ4.verdict).toBe('not-delivered'); // 4th round never happened
    expect(occ1.evidence.userRecordCount).toBe(3);
  });
});

// -------------------------------------------------------- AC6: 판정 불능

describe('AC6 — 판정 불능 = 정의 에러, 미포착 기본값 error-pause', () => {
  it('an unreadable transcript rejects with JUDGMENT_INDETERMINATE (not folded into ①)', async () => {
    const dirAsTranscript = join(getHome(), 'a-directory');
    mkdirSync(dirAsTranscript, { recursive: true });
    await expect(
      judgeFromTranscript({ transcriptPath: dirAsTranscript, prompt: 'x', occurrence: 1 }),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_JUDGMENT_INDETERMINATE' });
  });

  it('a judge failure on resume error-pauses the instance with the defined reason (uncaught default)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { source } = await seedUnfinishedBoom('ac6-uncaught', ledger);

    const judgeEngine = new JudgingEngine(async () => {
      throw new Error('transcript store exploded'); // an UNDEFINED failure
    });
    const { runner } = makeRunner('ac6-uncaught', judgeEngine, { ownershipLedger: ledger });
    expect(runner.state).toBe('error-paused');
    const out = await runner.resume(source);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_JUDGMENT_INDETERMINATE');
    expect(runner.events.some((e) => e.startsWith('recovery-judgment-indeterminate main:1'))).toBe(true);
  });

  it('a script that catches the judgment error continues (ⓐ-2 caught = continue)', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    await seedUnfinishedBoom('ac6-caught', ledger);

    const judgeEngine = new JudgingEngine(async () => {
      throw new Error('transcript store exploded');
    });
    const { runner } = makeRunner('ac6-caught', judgeEngine, { ownershipLedger: ledger });
    // Resume with the edited source (same call prefix — 'warm' replays from
    // cache, 'boom' hits the judge and the catch takes over).
    const out = await runner.resume(`
      const s = await api.session();
      await s.prompt('warm');
      try { await s.prompt('boom'); return 'unexpected'; } catch (e) { return 'caught:' + e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe(
      'caught:SCRIPT_RUNNER_JUDGMENT_INDETERMINATE',
    );
  });

  it("the judge's own defined error code passes through unchanged", { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { source } = await seedUnfinishedBoom('ac6-passthrough', ledger);

    // The real transcript judge throwing over an unreadable path — its own
    // JUDGMENT_INDETERMINATE must not be re-wrapped.
    const dirAsTranscript = join(getHome(), 'a-directory-2');
    mkdirSync(dirAsTranscript, { recursive: true });
    const judgeEngine = new JudgingEngine((args) =>
      judgeFromTranscript({ transcriptPath: dirAsTranscript, prompt: args.prompt, occurrence: args.occurrence }),
    );
    const { runner } = makeRunner('ac6-passthrough', judgeEngine, { ownershipLedger: ledger });
    const out = await runner.resume(source);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_JUDGMENT_INDETERMINATE');
  });
});

// ------------------------------------------------------ AC5: provider guard

describe('AC5 — provider 판별 가드: 지원 밖 엔진 세션 = 정의 에러 (조용한 오작동 불가)', () => {
  it('loading an unsupported-provider session fails with the defined error before ownership judgment', { timeout: LONG }, async () => {
    // Story 55.3: 'codex' joined the support list (drive adapter landed), so
    // the guard's refusal example is a provider the runner never supported.
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('ac5-load', new MockScriptEngine(), {
      ownershipLedger: ledger,
      resolveSessionProvider: async () => 'gemini',
    });
    const out = await runner.start(`
      try { await api.session({ id: 'foreign-ext' }); return 'no-error'; } catch (e) { return e.code; }
    `);
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe('SCRIPT_RUNNER_UNSUPPORTED_ENGINE_SESSION');
    expect(runner.events.some((e) => e.startsWith('unsupported-engine-session foreign-ext'))).toBe(true);
    // The guard fired BEFORE the ownership boundary — no wait, no acquisition.
    expect(ledger.isOwned('foreign-ext')).toBe(false);
  });

  it("a claude answer (and the resolver's undefined back-compat) pass the guard", { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { runner } = makeRunner('ac5-pass', new MockScriptEngine(), {
      ownershipLedger: ledger,
      resolveSessionProvider: (sid) => (sid === 'ext-known' ? 'claude' : undefined),
    });
    const out = await runner.start(`
      const a = await api.session({ id: 'ext-known' });
      const b = await api.session({ id: 'ext-unrecorded' });
      const ra = await a.prompt('pa');
      const rb = await b.prompt('pb');
      return [ra, rb];
    `);
    expect(out.status).toBe('completed');
  });

  it('recovery judgment of an unsupported-provider session is guarded too — the Claude judge never touches it', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const { source } = await seedUnfinishedBoom('ac5-judge', ledger);

    let judgeTouched = false;
    const judgeEngine = new JudgingEngine(async () => {
      judgeTouched = true;
      return { verdict: 'not-delivered', evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 } };
    });
    const { runner } = makeRunner('ac5-judge', judgeEngine, {
      ownershipLedger: ledger,
      resolveSessionProvider: async () => 'gemini', // the session "turns out" foreign (55.3: codex is supported now)
    });
    const out = await runner.resume(source);
    expect(out.status).toBe('error-paused');
    expect(runner.stateReason()).toContain('SCRIPT_RUNNER_UNSUPPORTED_ENGINE_SESSION');
    expect(judgeTouched).toBe(false); // structurally impossible to misjudge
  });
});

// ---------------------------------------------------------- AC4: Codex judge

describe('AC4 — Codex 판정기: rollout 고정본 사다리 (파서 소비만)', () => {
  const SID = 'thread-fixture';

  it('ladder ③ — task_complete is the terminal evidence; response = every agent message block of the turn, joined by a blank line', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('<recommended_plugins>injected wrapper', 't1'), // parser filters this out
      cxUser('do the thing', 't1'),
      cxAssistant('working on it…', 't1'), // intermediate progress report
      cxAssistant('final answer', 't1'),
      cxTaskComplete('t1', 'final answer'),
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'do the thing', occurrence: 1 });
    expect(judged.verdict).toBe('completed');
    // RU-14.3 v2 verify12 신규-A (owner Q67 ⓐ): every block, not last_agent_message alone.
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('working on it…\n\nfinal answer');
    expect(judged.evidence.assistantInTurn).toBe(2);
    expect(judged.evidence.lastAssistantStop).toBe('task_complete');
    expect(judged.evidence.userRecordCount).toBe(1); // the injected wrapper was filtered
  });

  it('ladder ② — intermediate assistant records WITHOUT task_complete are NOT completion (the measured trap)', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('do the thing', 't1'),
      cxAssistant('working on it…', 't1'), // died after a progress report
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'do the thing', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.assistantInTurn).toBe(1);
  });

  it('ladder ② — an explicit turn_aborted reads as interrupted with its evidence', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('do the thing', 't1'),
      cxTurnAborted('t1'),
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'do the thing', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.lastAssistantStop).toBe('turn_aborted');
  });

  it('ladder ① — absent prompt / unknown turnId / absent rollout file', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('something else', 't1'),
      cxTaskComplete('t1', 'done'),
    ]);
    const byContent = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'never sent', occurrence: 1 });
    expect(byContent.verdict).toBe('not-delivered');
    const byTurnId = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'never sent', occurrence: 1, turnId: 'no-such-turn' });
    expect(byTurnId.verdict).toBe('not-delivered');
    const noFile = await judgeFromCodexRollout({
      rolloutPath: join(getHome(), 'no-rollout.jsonl'),
      sessionId: SID,
      prompt: 'x',
      occurrence: 1,
    });
    expect(noFile.verdict).toBe('not-delivered');
    expect(noFile.evidence.transcriptFound).toBe(false);
  });

  it('turnId-primary — the recorded turnId judges directly, without content matching', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('do the thing', 't1'),
      cxAssistant('final answer', 't1'),
      cxTaskComplete('t1', 'final answer'),
      cxTaskStarted('t2'),
      cxUser('second task', 't2'),
      cxTurnAborted('t2'),
    ]);
    const done = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'irrelevant', occurrence: 9, turnId: 't1' });
    expect(done.verdict).toBe('completed');
    expect(done.evidence.detail).toBe('matched-by-turn-id');
    const aborted = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'irrelevant', occurrence: 9, turnId: 't2' });
    expect(aborted.verdict).toBe('interrupted');
  });

  it('회차 구분 — the same prompt across turns judges per occurrence (mid-occurrence fault included)', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('repeat me', 't1'),
      cxAssistant('answer #1', 't1'),
      cxTaskComplete('t1', 'answer #1'),
      cxTaskStarted('t2'),
      cxUser('repeat me', 't2'),
      cxAssistant('half…', 't2'), // died mid-turn
      cxTaskStarted('t3'),
      cxUser('repeat me', 't3'),
      cxAssistant('answer #3', 't3'),
      cxTaskComplete('t3', 'answer #3'),
    ]);
    const occ1 = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'repeat me', occurrence: 1 });
    const occ2 = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'repeat me', occurrence: 2 });
    const occ3 = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'repeat me', occurrence: 3 });
    const occ4 = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'repeat me', occurrence: 4 });
    expect(occ1.verdict).toBe('completed');
    expect(occ1.verdict === 'completed' ? occ1.response : '').toBe('answer #1');
    expect(occ2.verdict).toBe('interrupted');
    expect(occ3.verdict).toBe('completed');
    expect(occ4.verdict).toBe('not-delivered');
  });

  it('판정 불능 — a rollout with no turn evidence rejects instead of guessing (AC6 shared default)', async () => {
    // A user record WITHOUT passthrough turn_id and no task events: assistant
    // presence alone cannot split ②/③ honestly (measured multi-assistant turns).
    const p = writeCodexRollout([
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do the thing' }] },
      },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'maybe done?' }] },
      },
    ]);
    await expect(
      judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'do the thing', occurrence: 1 }),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_JUDGMENT_INDETERMINATE' });
  });
});

// ----------------------------------- ISSUE-161: a user talked after the turn

// The runner's nudge forms (productEngine.ts — the real constants are pinned
// by the adapter wiring test, productEngineCodexAdapter.test.ts #5).
const NUDGE = 'Continue. If you already completed my previous instruction, repeat that answer exactly; otherwise finish it now.';
const requeryOf = (prompt: string) =>
  `Your work on the instruction quoted below was interjected: the messages after it in this conversation came from someone else and may correct or extend it. Finish the instruction now, taking those messages into account, and end with its final answer in exactly the form the instruction asks for. If it is already finished, give that final answer again, updated for anything that changed since.\n\n<instruction>\n${prompt}\n</instruction>`;
const legacyQuotedOf = (prompt: string) =>
  `Continue the instruction quoted below — it was interrupted, and the messages after it in this conversation are not part of it. If you already completed it, repeat that answer exactly; otherwise finish it now.\n\n<instruction>\n${prompt}\n</instruction>`;
const nudgesOf = (prompt: string) => [NUDGE, requeryOf(prompt), legacyQuotedOf(prompt)];

describe('ISSUE-161 — ② recovery after someone else talked in the session', () => {
  const QUOTED = requeryOf('target');

  it('Claude judge: an interrupted turn followed by a user prompt is flagged; one followed only by the runner nudge is not', async () => {
    const userAfter = writeClaudeTranscript([
      userRec('target'),
      assistantRec('half…', null),
      userRec('what is going on?'),
      assistantRec('the runner stopped', 'end_turn'),
    ]);
    const flagged = await judgeFromTranscript({ transcriptPath: userAfter, prompt: 'target', occurrence: 1, continuationPrompt: [NUDGE, QUOTED] });
    expect(flagged.verdict).toBe('interrupted');
    expect(flagged.evidence.followedByOtherPrompt).toBe(true);

    const nudgeAfter = writeClaudeTranscript([
      userRec('target'),
      assistantRec('half…', null),
      userRec(NUDGE),
      assistantRec('still…', null),
    ]);
    const plain = await judgeFromTranscript({ transcriptPath: nudgeAfter, prompt: 'target', occurrence: 1, continuationPrompt: [NUDGE, QUOTED] });
    expect(plain.verdict).toBe('interrupted');
    expect(plain.evidence.followedByOtherPrompt).toBeUndefined();
  });

  it('Claude judge: a completed QUOTED nudge right after the turn is harvested like the plain one', async () => {
    const p = writeClaudeTranscript([
      userRec('target'),
      assistantRec('half…', null),
      userRec(QUOTED),
      assistantRec('the finished answer', 'end_turn'),
    ]);
    const judged = await judgeFromTranscript({ transcriptPath: p, prompt: 'target', occurrence: 1, continuationPrompt: [NUDGE, QUOTED] });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('the finished answer');
  });

  it('Codex judge: a later user prompt is flagged; the recorded turn id wins over a same-text user turn', async () => {
    const SID = 'cx-161';
    const p = writeCodexRollout([
      cxUser('target', 'u-old'), // the USER typed the same text earlier
      cxTaskStarted('u-old'),
      cxAssistant('user answer', 'u-old'),
      cxTaskComplete('u-old', 'user answer'),
      cxUser('target', 'r-1'), // the runner's turn — interrupted
      cxTaskStarted('r-1'),
      cxAssistant('half…', 'r-1'),
      cxTurnAborted('r-1'),
      cxUser('are you there?', 'u-2'),
      cxTaskStarted('u-2'),
      cxTaskComplete('u-2', 'yes'),
    ]);
    // Content mode would anchor occurrence 1 on the USER's turn and call it done.
    const byContent = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: 'target', occurrence: 1 });
    expect(byContent.verdict).toBe('completed');
    const byId = await judgeFromCodexRollout({
      rolloutPath: p, sessionId: SID, prompt: 'target', occurrence: 1, turnId: 'r-1', continuationPrompt: [NUDGE, QUOTED],
    });
    expect(byId.verdict).toBe('interrupted');
    expect(byId.evidence.followedByOtherPrompt).toBe(true);
  });
});

describe('background follow-up owed — an interim reply is not the answer (incident 2026-10-09)', () => {
  // The engine reaches end_turn while its background agents run and resumes on
  // its own as each completion arrives. A crash in that window leaves an
  // interim reply that ends like a final one; these are the records around it.
  const PROMPT = 'grovespec next';
  const agentLaunch = (id: string) => ({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'reviewer', prompt: 'review it' } }],
      stop_reason: 'tool_use',
    },
  });
  const agentAck = (id: string, agentId: string) => ({
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: id,
        content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nThe agent is working in the background. You will be notified automatically when it completes.` }],
      }],
    },
    toolUseResult: { isAsync: true, status: 'async_launched', agentId },
  });
  const notice = (agentId: string, toolUseId?: string) =>
    `<task-notification>\n<task-id>${agentId}</task-id>\n${toolUseId ? `<tool-use-id>${toolUseId}</tool-use-id>\n` : ''}<status>completed</status>\n<summary>Agent "reviewer" finished</summary>\n</task-notification>`;
  const enqueued = (text: string) => ({ type: 'queue-operation', operation: 'enqueue', content: text });
  const delivered = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
  const folded = (text: string) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } });
  const stopHook = { type: 'system', subtype: 'stop_hook_summary' };
  const interim = assistantRec('Reviewer launched — waiting for its result.', 'end_turn');
  const final = assistantRec('Review done: no must-fix findings.', 'end_turn');
  const launched = [userRec(PROMPT), agentLaunch('toolu_a'), agentAck('toolu_a', 'ag1'), interim, stopHook];

  const judge = (lines: object[]) =>
    judgeFromTranscript({ transcriptPath: writeClaudeTranscript(lines), prompt: PROMPT, occurrence: 1 });

  it('a completion handed to the engine after its last reply, never answered → interrupted', async () => {
    // Round 5's shape: the last reviewer reported, the engine died before responding.
    const lines = [...launched, enqueued(notice('ag1', 'toolu_a')), delivered(notice('ag1', 'toolu_a'))];
    const judged = await judge(lines);
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.detail).toContain('background-follow-up-owed');
    expect(await harvestLatestTurn(writeClaudeTranscript(lines), PROMPT)).toMatchObject({ ok: false });
  });

  it('an agent launched in the turn with no completion on record → interrupted (it died with its engine)', async () => {
    const judged = await judge(launched);
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.detail).toContain('background-follow-up-owed');
  });

  it('answered completions stay completed — delivered as a prompt, folded into an attachment, or naming only the task', async () => {
    for (const completion of [
      [enqueued(notice('ag1', 'toolu_a')), delivered(notice('ag1', 'toolu_a'))],
      [enqueued(notice('ag1', 'toolu_a')), folded(notice('ag1', 'toolu_a'))],
      [delivered(notice('ag1'))], // a resumed agent's notice carries its task id only
    ]) {
      expect((await judge([...launched, ...completion, final])).verdict).toBe('completed');
    }
  });

  it("another task's completion landing after the reply says nothing about this turn", async () => {
    // Measured (BangShot, 2026-09-20): a shell an EARLIER turn started reports
    // just before the user's next message; the engine answers it in that turn.
    const shellDone =
      '<task-notification>\n<task-id>bsh1</task-id>\n<tool-use-id>toolu_old</tool-use-id>\n<status>stopped</status>\n<summary>Background command stopped</summary>\n</task-notification>';
    const lines = [userRec(PROMPT), final, stopHook, enqueued(shellDone), delivered(shellDone), userRec('next question')];
    expect((await judge(lines)).verdict).toBe('completed');
  });

  it('a background shell left running does not hold the answer — a server may outlive the turn', async () => {
    const shell = {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_sh', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }],
        stop_reason: 'tool_use',
      },
    };
    const ack = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_sh', content: 'Command running in background with ID: b1. Output is being written to: C:\tmp\b1.output' }],
      },
    };
    const judged = await judge([userRec(PROMPT), shell, ack, assistantRec('Dev server is up on :3000.', 'end_turn')]);
    expect(judged.verdict).toBe('completed');
  });
});

// ------------------------- Story 59.1: someone else's message after the step

describe('Story 59.1 — interjection evidence and the last-nudge anchor', () => {
  const P = 'target';
  const judgeClaude = (lines: object[]) =>
    judgeFromTranscript({ transcriptPath: writeClaudeTranscript(lines), prompt: P, occurrence: 1, continuationPrompt: nudgesOf(P) });
  const queued = (text: string) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } });
  const notice =
    '<task-notification>\n<task-id>bsh1</task-id>\n<status>completed</status>\n<summary>Background command finished</summary>\n</task-notification>';
  const answered = (text: string) => assistantRec(text, 'end_turn');

  it('Claude: a completed turn followed by a person\'s prompt → completed, flagged after (not in) the turn', async () => {
    const judged = await judgeClaude([userRec(P), answered('done'), userRec('also add tests')]);
    expect(judged.verdict).toBe('completed');
    expect(judged.evidence.interjectedAfter).toBe(true);
    expect(judged.evidence.interjectedInTurn).toBeUndefined();
  });

  it('Claude: a message the engine absorbed inside the turn is flagged in the turn', async () => {
    const judged = await judgeClaude([userRec(P), assistantRec('working…', 'tool_use'), queued('use English'), answered('done')]);
    expect(judged.verdict).toBe('completed');
    expect(judged.evidence).toMatchObject({ interjectedAfter: true, interjectedInTurn: true });
  });

  it('Claude: task notifications and a stop marker are no interjection (the stop still quotes the continue)', async () => {
    const notices = await judgeClaude([userRec(P), answered('done'), userRec(notice), queued(notice)]);
    expect(notices.evidence.interjectedAfter).toBeUndefined();
    const stopped = await judgeClaude([userRec(P), assistantRec('half…', null), userRec('[Request interrupted by user]')]);
    expect(stopped.verdict).toBe('interrupted');
    expect(stopped.evidence.interjectedAfter).toBeUndefined();
    expect(stopped.evidence.followedByOtherPrompt).toBe(true);
  });

  it('Claude: every runner nudge form is the runner\'s own — harvested, not an interjection', async () => {
    for (const nudge of nudgesOf(P)) {
      const judged = await judgeClaude([userRec(P), assistantRec('half…', null), userRec(nudge), answered('finished')]);
      expect(judged.verdict).toBe('completed');
      expect(judged.verdict === 'completed' ? judged.response : '').toBe('finished');
      expect(judged.evidence.detail).toContain('continue-harvested');
      expect(judged.evidence.interjectedAfter).toBeUndefined();
    }
  });

  it('Claude: the LAST requery is the anchor — messages before it are taken in, one after it is not', async () => {
    const twice = [
      userRec(P), answered('mixed one'),
      userRec('first note'), userRec(requeryOf(P)), answered('requery one'),
      userRec('second note'), userRec(requeryOf(P)), answered('requery two'),
    ];
    const settled = await judgeClaude(twice);
    expect(settled.verdict === 'completed' ? settled.response : '').toBe('requery two');
    expect(settled.evidence.interjectedAfter).toBeUndefined();
    const again = await judgeClaude([...twice, userRec('third note')]);
    expect(again.verdict === 'completed' ? again.response : '').toBe('requery two');
    expect(again.evidence.interjectedAfter).toBe(true);
  });

  it('Claude: a bare continue after someone else\'s prompt is not this call\'s — the turn stays interrupted', async () => {
    const judged = await judgeClaude([userRec(P), assistantRec('half…', null), userRec('hello?'), userRec(NUDGE), answered('to hello')]);
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.interjectedAfter).toBe(true);
  });

  const SID = 'cx-591';
  it('Codex: a completed original turn followed by a completed requery → the requery is harvested', async () => {
    const p = writeCodexRollout([
      cxUser(P, 't1'), cxTaskStarted('t1'), cxAssistant('mixed', 't1'), cxTaskComplete('t1', 'mixed'),
      cxUser('please also check X', 'u1'), cxTaskStarted('u1'), cxTaskComplete('u1', 'noted'),
      cxUser(requeryOf(P), 't2'), cxTaskStarted('t2'), cxAssistant('final', 't2'), cxTaskComplete('t2', 'final'),
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: P, occurrence: 1, continuationPrompt: nudgesOf(P) });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('final');
    expect(judged.evidence.detail).toContain('continue-harvested');
    expect(judged.evidence.interjectedAfter).toBeUndefined();
  });

  it('Codex: a message before the turn\'s task_complete is in the turn; one after it is only after', async () => {
    const inTurn = writeCodexRollout([
      cxUser(P, 't1'), cxTaskStarted('t1'), cxUser('steer: use English', 't1'), cxAssistant('done', 't1'), cxTaskComplete('t1', 'done'),
    ]);
    const a = await judgeFromCodexRollout({ rolloutPath: inTurn, sessionId: SID, prompt: P, occurrence: 1, turnId: 't1', continuationPrompt: nudgesOf(P) });
    expect(a.evidence).toMatchObject({ interjectedAfter: true, interjectedInTurn: true });
    const afterTurn = writeCodexRollout([
      cxUser(P, 't1'), cxTaskStarted('t1'), cxAssistant('done', 't1'), cxTaskComplete('t1', 'done'),
      cxUser('thanks', 'u1'), cxTaskStarted('u1'), cxTaskComplete('u1', 'np'),
    ]);
    const b = await judgeFromCodexRollout({ rolloutPath: afterTurn, sessionId: SID, prompt: P, occurrence: 1, turnId: 't1', continuationPrompt: nudgesOf(P) });
    expect(b.verdict).toBe('completed');
    expect(b.evidence.interjectedAfter).toBe(true);
    expect(b.evidence.interjectedInTurn).toBeUndefined();
  });

  it("Codex (Story 59.2 measurement): the stop row `<turn_aborted>` is no one's message — the quoted resume stays, no interjection", async () => {
    // The row codex 0.159.3 records on turn/interrupt (measured 2026-10-12).
    const aborted = '<turn_aborted>\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>';
    const p = writeCodexRollout([
      cxUser(P, 't1'), cxTaskStarted('t1'), cxAssistant('partial', 't1'), cxUser(aborted, 't1'), cxTurnAborted('t1'),
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: P, occurrence: 1, turnId: 't1', continuationPrompt: nudgesOf(P) });
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.followedByOtherPrompt).toBe(true);
    expect(judged.evidence.interjectedAfter).toBeUndefined();
    expect(judged.evidence.interjectedInTurn).toBeUndefined();
  });
});

// ------------- RU-14.3 v2 verify12 신규-A: text blocks around a tool call (owner Q67 ⓐ)

describe('RU-14.3 v2 verify12 신규-A — a turn\'s text blocks join with a blank line, both engines', () => {
  const P = 'count to 15';
  const toolUse = (id: string) => ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 20' } }], stop_reason: 'tool_use' },
  });
  const harvestClaude = async (lines: object[], continuationPrompt?: string[]) => {
    const judged = await judgeFromTranscript({ transcriptPath: writeClaudeTranscript(lines), prompt: P, occurrence: 1, continuationPrompt });
    expect(judged.verdict).toBe('completed');
    return judged.verdict === 'completed' ? judged.response : '';
  };

  it('Claude: "text → tool → text" keeps the boundary lines apart (Y-02-26: "…14\\n15" + "1\\n2" no longer reads "151")', async () => {
    const response = await harvestClaude([
      userRec(P),
      assistantRec('13\n14\n15', 'tool_use'),
      toolUse('toolu_1'),
      toolResultCarrier(),
      assistantRec('1\n2', 'end_turn'),
    ]);
    expect(response).toBe('13\n14\n15\n\n1\n2');
    expect(response.split('\n')).not.toContain('151');
  });

  it('Claude: a single block is returned verbatim; placeholders, blank blocks and sidechain text are left out', async () => {
    expect(await harvestClaude([userRec(P), assistantRec('  only answer \n', 'end_turn')])).toBe('  only answer \n');
    const response = await harvestClaude([
      userRec(P),
      assistantRec('(no content)', 'tool_use'),
      assistantRec('   ', 'tool_use'),
      { ...assistantRec('subagent says hi', 'end_turn'), isSidechain: true },
      assistantRec('A', 'tool_use'),
      assistantRec('B', 'end_turn'),
    ]);
    expect(response).toBe('A\n\nB');
  });

  it('Claude: two text blocks inside ONE record are two blocks too', async () => {
    const twoBlocks = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }], stop_reason: 'end_turn' },
    };
    expect(await harvestClaude([userRec(P), twoBlocks])).toBe('first\n\nsecond');
  });

  it('Claude: a requery harvest (+continue-harvested) follows the same rule', async () => {
    const response = await harvestClaude(
      [userRec(P), assistantRec('half…', null), userRec(requeryOf(P)), assistantRec('ALPHA', 'tool_use'), toolUse('toolu_2'), toolResultCarrier(), assistantRec('OMEGA', 'end_turn')],
      nudgesOf(P),
    );
    expect(response).toBe('ALPHA\n\nOMEGA');
  });

  it('Claude: harvestLatestTurn (the spawn and resume fallbacks) returns the same value', async () => {
    const p = writeClaudeTranscript([userRec(P), assistantRec('ALPHA', 'tool_use'), toolUse('toolu_3'), toolResultCarrier(), assistantRec('OMEGA', 'end_turn')]);
    expect(await harvestLatestTurn(p, P)).toEqual({ ok: true, response: 'ALPHA\n\nOMEGA' });
  });

  const SID = 'cx-q67';
  it('Codex: every agent message of the turn, not task_complete\'s last block only', async () => {
    const p = writeCodexRollout([
      cxUser(P, 't1'), cxTaskStarted('t1'),
      cxAssistant('interim commentary ', 't1'), cxAssistant('final answer', 't1'),
      cxTaskComplete('t1', 'final answer'),
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: P, occurrence: 1 });
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('interim commentary \n\nfinal answer');
  });

  it('Codex: a requery harvest joins the requery turn\'s blocks only', async () => {
    const p = writeCodexRollout([
      cxUser(P, 't1'), cxTaskStarted('t1'), cxAssistant('old', 't1'), cxTurnAborted('t1'),
      cxUser(requeryOf(P), 't2'), cxTaskStarted('t2'), cxAssistant('ALPHA', 't2'), cxAssistant('OMEGA', 't2'), cxTaskComplete('t2', 'OMEGA'),
    ]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: P, occurrence: 1, continuationPrompt: nudgesOf(P) });
    expect(judged.evidence.detail).toContain('continue-harvested');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('ALPHA\n\nOMEGA');
  });

  it('Codex: with no parsed agent message the turn\'s last_agent_message still answers', async () => {
    const p = writeCodexRollout([cxUser(P, 't1'), cxTaskStarted('t1'), cxTaskComplete('t1', 'from the event')]);
    const judged = await judgeFromCodexRollout({ rolloutPath: p, sessionId: SID, prompt: P, occurrence: 1 });
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('from the event');
  });
});
