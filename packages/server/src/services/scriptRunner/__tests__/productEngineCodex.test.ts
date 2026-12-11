/**
 * Story 55.3 (Task 3.5) — codex branch of the product adapter: JUNCTION
 * measurement, not a real Codex turn (the 55.1 runnerMcpHandover discipline —
 * 44.x drive paths and the 52.5 judge are each measured on their own; this
 * suite pins what the runner HANDS them).
 *
 *  ⑴ spawn/resume entry-point shapes: provider routing, the 44.3 defaults
 *    chain pass-through (policy axes included — the 2026-10 revision of SM
 *    Decision 4 retired the forced 'never'), and the omission of Claude
 *    vocabulary (permissionMode / promptUuid).
 *  ⑵ availability gate refusals (SM Decision 5 — the queue's two checks).
 *  ⑶ judgment routing: content+occurrence mode over 52.5-shaped rollout
 *    fixtures (turnId never passed — SM Decision 3), unlocatable rollout =
 *    grounded ①, and the rollout harvest fallback.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EffectiveCodexDefaults } from '../../projectService.js';
import {
  assertCodexAvailability,
  buildCodexResumeOptions,
  buildCodexSpawnRequest,
  codexDefaultsForRunLevel,
  harvestLatestCodexTurn,
  judgeCodexSession,
} from '../productEngineCodex.js';
import { useTempHammocHome } from './testUtils.js';

const getHome = useTempHammocHome();

const CHAIN: EffectiveCodexDefaults = {
  model: 'gpt-5-codex',
  effort: 'high',
  approvalPolicy: 'untrusted',
  sandboxPolicy: 'workspace-write',
};

// ------------------------------------------------ rollout fixtures (52.5 shape)

let fixtureSeq = 0;

function writeCodexRollout(lines: object[]): string {
  const dir = join(getHome(), 'fixtures');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `rollout-${fixtureSeq++}.jsonl`);
  const withOrdinals = lines.map((l, i) => ({ timestamp: '2026-09-25T00:00:00.000Z', ordinal: i, ...l }));
  writeFileSync(p, withOrdinals.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return p;
}

const cxTaskStarted = (turnId: string) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
const cxTaskComplete = (turnId: string, lastAgentMessage: string) => ({
  type: 'event_msg',
  payload: { type: 'task_complete', turn_id: turnId, last_agent_message: lastAgentMessage },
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

// ------------------------------------------------------------- entry shapes

describe('⑴ codex entry-point shapes — chain pass-through, policy axes included', () => {
  it('spawn request = provider-routed spawnSessionTurn payload with codexDefaults riding', () => {
    const req = buildCodexSpawnRequest({
      prompt: 'do it',
      workingDirectory: 'D:/proj',
      projectSlug: 'proj',
      defaults: CHAIN,
    });
    expect(req).toEqual({
      prompt: 'do it',
      workingDirectory: 'D:/proj',
      projectSlug: 'proj',
      provider: 'codex',
      codexDefaults: CHAIN,
    });
  });

  it('resume options = universal core + 44.3 chain, NO Claude vocabulary', () => {
    const abort = new AbortController();
    const opts = buildCodexResumeOptions({ sessionId: 'thread-1', abortController: abort, defaults: CHAIN });
    expect(opts).toEqual({
      resume: 'thread-1',
      abortController: abort,
      model: 'gpt-5-codex',
      codexEffort: 'high',
      // The chain's policy axes ride as resolved — no forced 'never'
      // (2026-10: runner turns follow the Codex override chain).
      codexApprovalPolicy: 'untrusted',
      codexSandboxPolicy: 'workspace-write',
    });
    // Claude-only signals are OMITTED, not defaulted: no promptUuid planting
    // (codex has no carrier — judgment stays content+occurrence), no
    // permissionMode vocabulary, no Claude effort.
    expect('promptUuid' in opts).toBe(false);
    expect('permissionMode' in opts).toBe(false);
    expect('effort' in opts).toBe(false);
  });

  it('resume options carry the chain service tier (BS-31)', () => {
    const opts = buildCodexResumeOptions({
      sessionId: 'thread-3',
      abortController: new AbortController(),
      defaults: { ...CHAIN, serviceTier: 'priority' },
    });
    expect(opts.codexServiceTier).toBe('priority');
  });

  it('resume options carry the session Hammoc MCP binding only when one was issued', () => {
    const hammocMcp = { url: 'http://127.0.0.1:3000/mcp', token: 'tok-1' };
    const withBinding = buildCodexResumeOptions({
      sessionId: 'thread-4',
      abortController: new AbortController(),
      defaults: CHAIN,
      hammocMcp,
    });
    expect(withBinding.hammocMcp).toEqual(hammocMcp);
    const without = buildCodexResumeOptions({
      sessionId: 'thread-4',
      abortController: new AbortController(),
      defaults: CHAIN,
      hammocMcp: undefined,
    });
    expect('hammocMcp' in without).toBe(false);
  });

  it('a run level stands for its Codex pair (BS-44: Auto = auto × write, Bypass = never × full); the rest of the chain stays', () => {
    expect(codexDefaultsForRunLevel(CHAIN, 'auto')).toEqual({ ...CHAIN, approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' });
    expect(codexDefaultsForRunLevel(CHAIN, 'bypassPermissions')).toEqual({
      ...CHAIN,
      approvalPolicy: 'never',
      sandboxPolicy: 'danger-full-access',
    });
    expect(codexDefaultsForRunLevel(CHAIN, undefined)).toBe(CHAIN);
  });

  it('resume options omit model/effort when the chain resolved none (engine config default)', () => {
    const opts = buildCodexResumeOptions({
      sessionId: 'thread-2',
      abortController: new AbortController(),
      defaults: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' },
    });
    expect('model' in opts).toBe(false);
    expect('codexEffort' in opts).toBe(false);
    expect('codexServiceTier' in opts).toBe(false);
  });
});

// --------------------------------------------------------- availability gate

describe('⑵ availability gate — the queue ensureSegmentEngine two checks, as a defined engine error', () => {
  // Story BS-41: only the Hammoc-managed copy runs — the messages point at the in-app
  // install/sign-in, never at a terminal command.
  const managed = { pinnedVersion: '0.159.3', platformSupported: true, install: { phase: 'idle' as const } };

  it('not installed → ENGINE_ERROR pointing at the in-app install', () => {
    expect(() =>
      assertCodexAvailability({ cliInstalled: false, authenticated: false, ...managed }),
    ).toThrowError(/not installed.*Settings > Account > Codex/);
    try {
      assertCodexAvailability({ cliInstalled: false, authenticated: false, ...managed, error: 'probe timeout' });
    } catch (e) {
      expect((e as { code?: string }).code).toBe('SCRIPT_RUNNER_ENGINE_ERROR');
      expect((e as Error).message).toContain('probe timeout');
      expect((e as Error).message).not.toMatch(/npm install/);
    }
  });

  it('managed copy still downloading → ENGINE_ERROR saying it is being prepared', () => {
    expect(() =>
      assertCodexAvailability({
        cliInstalled: false,
        authenticated: false,
        ...managed,
        install: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 },
      }),
    ).toThrowError(/being prepared/);
  });

  it('installed but not signed in → ENGINE_ERROR pointing at the in-app sign-in', () => {
    expect(() =>
      assertCodexAvailability({ cliInstalled: true, authenticated: false, ...managed }),
    ).toThrowError(/not signed in.*Settings > Account > Codex/);
  });

  it('installed and authenticated → passes', () => {
    expect(() =>
      assertCodexAvailability({ cliInstalled: true, authenticated: true, ...managed }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------- judgment routing

describe('⑶ judgment routing — content+occurrence mode (turnId never passed), rollout harvest', () => {
  const SID = 'thread-junction';

  it("completed turn judges ③ with the turn's agent message blocks (content+occurrence mode)", async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('do it', 't1'),
      cxAssistant('working…', 't1'),
      cxAssistant('done!', 't1'),
      cxTaskComplete('t1', 'done!'),
    ]);
    const judged = await judgeCodexSession({ rolloutPath: p, sessionId: SID, prompt: 'do it', occurrence: 1 });
    expect(judged.verdict).toBe('completed');
    // RU-14.3 v2 verify12 신규-A (owner Q67 ⓐ): every block joined by a blank line, not last_agent_message alone.
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('working…\n\ndone!');
    expect(judged.evidence.detail).toBe('codex-content-occurrence-mode'); // turnId was NOT passed (SM Decision 3)
  });

  it('unlocatable rollout = grounded ① (the absent-transcript rule)', async () => {
    const judged = await judgeCodexSession({ rolloutPath: null, sessionId: SID, prompt: 'x', occurrence: 1 });
    expect(judged.verdict).toBe('not-delivered');
    expect(judged.evidence.transcriptFound).toBe(false);
  });

  it('started-but-never-completed turn judges ② through the same route', async () => {
    const p = writeCodexRollout([cxTaskStarted('t1'), cxUser('do it', 't1'), cxAssistant('half…', 't1')]);
    const judged = await judgeCodexSession({ rolloutPath: p, sessionId: SID, prompt: 'do it', occurrence: 1 });
    expect(judged.verdict).toBe('interrupted');
  });

  it('harvest returns the LATEST occurrence answer, and no answer when the turn is not complete', async () => {
    const done = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('repeat', 't1'),
      cxAssistant('first', 't1'),
      cxTaskComplete('t1', 'first'),
      cxTaskStarted('t2'),
      cxUser('repeat', 't2'),
      cxAssistant('second', 't2'),
      cxTaskComplete('t2', 'second'),
    ]);
    expect(await harvestLatestCodexTurn(done, SID, 'repeat')).toEqual({ ok: true, response: 'second' });
    expect(await harvestLatestCodexTurn(done, SID, 'never sent')).toEqual({ ok: false });

    const pending = writeCodexRollout([cxTaskStarted('t1'), cxUser('slow', 't1'), cxAssistant('…', 't1')]);
    expect(await harvestLatestCodexTurn(pending, SID, 'slow')).toEqual({ ok: false });
  });

  it("RU-14.3 v2 #5: an async question's answer continues the turn — the harvest is its final answer, not the question", async () => {
    // Codex asked and ended t1; the person's answer opened t2 inside the
    // same Hammoc turn (the runner still holds the session at harvest).
    const answered = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('make the report', 't1'),
      cxAssistant('Which format should I use?', 't1'),
      cxTaskComplete('t1', 'Which format should I use?'),
      cxTaskStarted('t2'),
      cxUser('CSV', 't2'),
      cxAssistant('Wrote report.csv', 't2'),
      cxTaskComplete('t2', 'Wrote report.csv'),
    ]);
    expect(await harvestLatestCodexTurn(answered, SID, 'make the report')).toEqual({ ok: true, response: 'Wrote report.csv' });

    // The follow-up turn still running: no answer yet (the caller retries).
    const following = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('make the report', 't1'),
      cxTaskComplete('t1', 'Which format should I use?'),
      cxTaskStarted('t2'),
      cxUser('CSV', 't2'),
      cxAssistant('working…', 't2'),
    ]);
    expect(await harvestLatestCodexTurn(following, SID, 'make the report')).toEqual({ ok: false });
  });
});

describe('SR-B v2 #26 (ISSUE-174): a Codex turn that ended on an engine error is no answer', () => {
  // The measured shape (rollout 2026-10-31T19-48-08-01a19192…): interim progress
  // text, then a task_complete with no last_agent_message and the limit error.
  const SID = 'thread-errored';
  const LIMIT = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 4:57 PM.';
  const errored = (error: unknown) =>
    writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('review the unit', 't1'),
      cxAssistant('실제 호출 경로를 확인 중입니다…', 't1'),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: null, error } },
    ]);

  it('the judge does not take an errored task_complete for completion (② like the Claude API-error rule)', async () => {
    const judged = await judgeCodexSession({
      rolloutPath: errored({ message: LIMIT, codex_error_info: 'usage_limit_exceeded' }),
      sessionId: SID,
      prompt: 'review the unit',
      occurrence: 1,
    });
    expect(judged.verdict).toBe('interrupted');
    expect(judged.evidence.lastAssistantStop).toBe('task_complete_error');
  });

  it("the harvest fails it with the engine's notice — its message, else its code", async () => {
    expect(await harvestLatestCodexTurn(errored({ message: LIMIT, codex_error_info: 'usage_limit_exceeded' }), SID, 'review the unit')).toEqual({
      ok: false,
      apiError: LIMIT,
    });
    expect(await harvestLatestCodexTurn(errored({ codex_error_info: 'server_overloaded' }), SID, 'review the unit')).toEqual({
      ok: false,
      apiError: 'server_overloaded',
    });
  });

  it('a later normal turn on the same session still completes (the error is per turn)', async () => {
    const p = writeCodexRollout([
      cxTaskStarted('t1'),
      cxUser('go', 't1'),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: null, error: { message: LIMIT } } },
      cxTaskStarted('t2'),
      cxUser('go', 't2'),
      cxAssistant('done', 't2'),
      cxTaskComplete('t2', 'done'),
    ]);
    expect(await harvestLatestCodexTurn(p, SID, 'go')).toEqual({ ok: true, response: 'done' });
    const first = await judgeCodexSession({ rolloutPath: p, sessionId: SID, prompt: 'go', occurrence: 1 });
    expect(first.verdict).toBe('interrupted');
  });
});
