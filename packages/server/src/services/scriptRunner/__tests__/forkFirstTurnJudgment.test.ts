/**
 * RU-14.3 v2 #3 — a fork's first turn is judged by content (no prompt uuid is
 * planted on the spawn leg), and the fork's transcript opens with the history
 * it copied from its origin — with the origin's uuids kept (61.12 measurement).
 * The same prompt text in that copy is not this call's turn:
 *  ⑴ new prompt not on disk yet → not delivered (it used to harvest the
 *    origin's old answer as this call's result);
 *  ⑵ new prompt on disk, no answer yet → interrupted on THAT prompt (it used
 *    to attach to the copy and read the new prompt as someone else's);
 *  - the product judge reads the origin's uuids (a gone origin is no
 *    evidence — indeterminate), and the host passes the origin for a fork's
 *    first turn only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  createRunnerCanUseTool: vi.fn(() => undefined),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));

import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ProductScriptEngine } from '../productEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { forkCopiedUuids, judgeFromTranscript } from '../transcriptJudge.js';
import type { RecoveryJudgment, ScriptEngine } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

const userRec = (text: string, uuid: string) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const assistantRec = (text: string, uuid: string, stopReason: string | null) => ({
  type: 'assistant',
  uuid,
  message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stopReason },
});

function writeTranscript(path: string, lines: object[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return path;
}

/** The origin: prompt P answered A. The fork copies both with their uuids. */
const ORIGIN = [userRec('P', 'o-u1'), assistantRec('A', 'o-a1', 'end_turn')];

describe('the judge leaves the copied history out', () => {
  it('⑴ the new prompt not on disk yet → not delivered (not the copied answer)', async () => {
    const fork = writeTranscript(`${home()}/fixtures/fork-1.jsonl`, [...ORIGIN]);
    const copiedUuids = new Set(['o-u1', 'o-a1']);
    // Pre-fix behavior: the copy passes for this call and A is "harvested".
    expect((await judgeFromTranscript({ transcriptPath: fork, prompt: 'P', occurrence: 1 })).verdict).toBe('completed');
    const judged = await judgeFromTranscript({ transcriptPath: fork, prompt: 'P', occurrence: 1, copiedUuids });
    expect(judged.verdict).toBe('not-delivered');
  });

  it('⑵ the new prompt on disk, unanswered → interrupted on that prompt, no foreign message', async () => {
    const fork = writeTranscript(`${home()}/fixtures/fork-2.jsonl`, [...ORIGIN, userRec('P', 'f-u1')]);
    const judged = await judgeFromTranscript({
      transcriptPath: fork,
      prompt: 'P',
      occurrence: 1,
      copiedUuids: new Set(['o-u1', 'o-a1']),
    });
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.interjectedAfter).toBeUndefined();
    expect(judged.evidence.followedByOtherPrompt).toBeUndefined();
  });

  it('the fork\'s own answered turn is completed with its own answer', async () => {
    const fork = writeTranscript(`${home()}/fixtures/fork-3.jsonl`, [
      ...ORIGIN,
      userRec('P', 'f-u1'),
      assistantRec('B', 'f-a1', 'end_turn'),
    ]);
    const judged = await judgeFromTranscript({
      transcriptPath: fork,
      prompt: 'P',
      occurrence: 1,
      copiedUuids: new Set(['o-u1', 'o-a1']),
    });
    expect(judged).toMatchObject({ verdict: 'completed', response: 'B' });
  });

  it("the origin's uuids are read from its transcript; a gone origin is no evidence", async () => {
    const origin = writeTranscript(`${home()}/fixtures/origin.jsonl`, ORIGIN);
    expect(await forkCopiedUuids(origin)).toEqual(new Set(['o-u1', 'o-a1']));
    await expect(forkCopiedUuids(`${home()}/fixtures/no-such-origin.jsonl`)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE,
    });
  });
});

describe('the product judge reads the origin for a fork first turn', () => {
  it('judges ⑴ as not delivered with forkOriginSessionId, completed (the old wrong answer) without', async () => {
    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home(), transcriptQuietMs: 0 });
    writeTranscript(engine.transcriptPathFor('S-origin'), ORIGIN);
    writeTranscript(engine.transcriptPathFor('S-fork'), ORIGIN);
    const base = { sessionId: 'S-fork', prompt: 'P', occurrence: 1, promptUuid: 'runner-u1' };
    expect((await engine.judge(base)).verdict).toBe('completed');
    expect((await engine.judge({ ...base, forkOriginSessionId: 'S-origin' })).verdict).toBe('not-delivered');
  });
});

describe('the host passes the origin for a fork first turn', () => {
  it('a fork first turn that crashed after acceptance is judged with its origin', { timeout: LONG }, async () => {
    const ledger = new SessionOwnershipLedger();
    const src = `
      const s = await api.session();
      await s.prompt('ctx');
      const f = await api.session({ fork: s });
      await f.prompt('boom');
      return 'done';`;
    const seed = new MockScriptEngine({
      deferForks: true,
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const { store, runner } = makeRunner('fork-first-turn-judge', seed, { ownershipLedger: ledger });
    expect((await runner.start(src)).status).toBe('error-paused');
    const origin = store.load().find((r) => r.type === 'session-created' && r.seq === 0);
    if (origin?.type !== 'session-created') throw new Error('missing origin');

    const judged: Array<Record<string, unknown>> = [];
    class Records extends MockScriptEngine {
      override async judge(args?: Parameters<ScriptEngine['judge']>[0]): Promise<RecoveryJudgment> {
        judged.push(args as unknown as Record<string, unknown>);
        return { verdict: 'completed', response: 'r', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
      }
    }
    const { runner: resumed } = makeRunner('fork-first-turn-judge', new Records({ deferForks: true }), { ownershipLedger: ledger });
    expect((await resumed.resume(src)).status).toBe('completed');
    expect(judged.find((j) => j.prompt === 'boom')).toMatchObject({ prompt: 'boom', forkOriginSessionId: origin.sessionId });
  });
});
