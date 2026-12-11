/**
 * RU-14.3 v2 #11 — a runner turn on an existing conversation that a person
 * stopped on purpose (a denied approval's interrupt, the conversation's Stop,
 * `hammoc_session_stop`, a chain cancel) or that the runner host aborted ends
 * with the engine's `error_during_execution` result. That is the intended stop:
 * the runner reports TURN_STOPPED (or the host's own error), and — like the chat
 * send (Story 38.3) — no `result:error` reaches the conversation, which would
 * otherwise keep an error card as the session's last turn error. An error
 * result on a turn nobody stopped (usage limit, overload) still broadcasts.
 *
 * Runs the REAL callback builder (the other adapter suites mock it whole): a
 * fake engine turn calls onResultError and the claimed stream's emit is
 * observed. The Codex leg shares the builder; its engine does not call
 * onResultError today, but the rule holds for it all the same.
 */
import { describe, expect, it, vi } from 'vitest';
import type { StreamCallbacks } from '@hammoc/shared';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';

const claimed = vi.hoisted(() => ({
  stream: {} as { userInterrupted?: boolean; sockets: Set<unknown>; pendingPermissions: Map<string, unknown> },
  emit: (() => undefined) as (event: string, data?: unknown) => void,
  events: [] as Array<{ event: string; data: unknown }>,
}));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(() => {
    claimed.stream = { sockets: new Set(), pendingPermissions: new Map() };
    claimed.events = [];
    claimed.emit = (event: string, data?: unknown) => {
      claimed.events.push({ event, data });
    };
    return { stream: claimed.stream, emit: claimed.emit };
  }),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  // RU-14.3 v2 #12: a host abort takes the conversation's Stop path, which raises the stop flag.
  stopRunningStream: vi.fn((stream: { userInterrupted?: boolean }) => {
    stream.userInterrupted = true;
    return true;
  }),
  broadcastStreamChange: vi.fn(),
  createRunnerCanUseTool: vi.fn(() => undefined),
}));
/** What the engine's turn does with the callbacks it was handed — set per case. */
const turn = vi.hoisted(() => ({
  run: async (_cb: StreamCallbacks): Promise<unknown> => ({ isError: false }),
}));
vi.mock('../../chatService.js', () => ({
  ChatService: vi.fn(() => ({
    lastTurnUnfinished: false,
    sendMessageWithCallbacks: (_prompt: string, cb: StreamCallbacks) => turn.run(cb),
  })),
}));
vi.mock('../../chatEngineFactory.js', () => ({
  createChatEngine: vi.fn(() => ({ sendMessageWithCallbacks: (_prompt: string, cb: StreamCallbacks) => turn.run(cb) })),
}));
vi.mock('../../codexCliService.js', () => ({
  codexCliService: {
    getStatus: vi.fn(async () => ({ cliInstalled: true, authenticated: true, pinnedVersion: '0.159.3', platformSupported: true, install: { phase: 'idle' } })),
  },
}));
vi.mock('../../projectService.js', () => ({
  projectService: {
    getEffectivePermissionMode: vi.fn(async () => 'default'),
    getEffectiveCodexDefaults: vi.fn(async () => ({ approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' })),
    getEffectiveClaudeDefaults: vi.fn(async () => ({})),
    checkBmadProject: vi.fn(async () => false),
  },
}));
vi.mock('../../sessionService.js', () => ({
  sessionService: {
    getSessionsDir: () => '',
    getSessionIndexEntry: vi.fn(async () => null),
    getCodexRolloutPath: vi.fn(async () => null),
    upsertCodexSessionEntry: vi.fn(async () => {}),
    updateCodexSessionTurnEnd: vi.fn(async () => {}),
    updateSessionIndex: vi.fn(async () => {}),
  },
}));

import { ProductScriptEngine } from '../productEngine.js';
import type { EngineSendArgs } from '../types.js';
import { TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const makeEngine = () => new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
const STOP_RESULT = { subtype: 'error_during_execution', errors: ['during execution'] };
const resultErrors = () => claimed.events.filter((e) => e.event === 'result:error');

/** The two resume legs: Claude (ChatService) and Codex (createChatEngine). */
const LEGS = [
  { name: 'Claude', args: (sessionId: string) => ({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal' }) },
  { name: 'Codex', args: (sessionId: string) => ({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal', engine: 'codex' }) },
] as const;

describe.each(LEGS)('$name resume leg — an intended stop leaves no error card', ({ args }) => {
  it('a denied approval (the interrupt flag on the claimed stream) — TURN_STOPPED, no result:error', async () => {
    turn.run = async (cb) => {
      claimed.stream.userInterrupted = true;
      cb.onResultError?.(STOP_RESULT);
      return { isError: true, content: 'during execution' };
    };
    await expect(makeEngine().send(args('S-deny') as EngineSendArgs)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.TURN_STOPPED,
    });
    expect(resultErrors()).toEqual([]);
  });

  it('the conversation Stop flag set before the engine reports the result — no result:error', async () => {
    turn.run = async (cb) => {
      cb.onTextChunk?.({ sessionId: 'S-stop', messageId: 'm', content: 'partial', done: false });
      claimed.stream.userInterrupted = true;
      cb.onResultError?.(STOP_RESULT);
      return { isError: true, content: 'during execution' };
    };
    await expect(makeEngine().send(args('S-stop') as EngineSendArgs)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.TURN_STOPPED,
    });
    expect(resultErrors()).toEqual([]);
  });

  it('a runner host abort, then the error result — the host error stands, no result:error', async () => {
    const host = new AbortController();
    turn.run = async (cb) => {
      host.abort();
      cb.onResultError?.(STOP_RESULT);
      return { isError: true, content: 'during execution' };
    };
    await expect(
      makeEngine().send({ ...(args('S-abort') as EngineSendArgs), abortSignal: host.signal }),
    ).rejects.toMatchObject({ code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR });
    expect(resultErrors()).toEqual([]);
  });

  it('control — an error result on a turn nobody stopped is still broadcast', async () => {
    turn.run = async (cb) => {
      cb.onResultError?.({ subtype: 'error_api_rate_limit', errors: ['limit'] });
      return { isError: true, content: 'limit' };
    };
    await expect(makeEngine().send(args('S-limit') as EngineSendArgs)).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
    });
    expect(resultErrors()).toEqual([
      { event: 'result:error', data: expect.objectContaining({ subtype: 'error_api_rate_limit', sessionId: 'S-limit' }) },
    ]);
  });
});

/**
 * RU-01.2.1 verify25 신규-A — the engine refusing to start (SDK 0.3.322 startup-failure
 * result: empty body, the explanation in `errors`) on the runner's Claude resume leg. The
 * step used to fail as `engine turn ended in an API error: ` — the run's error pause and the
 * turn-end record had no cause.
 */
describe('Claude resume leg — an engine that refused to start', () => {
  const ENGINE_WORDS = 'Configuration error in /home/u/.claude.json: JSON Parse error. Fix the JSON, or move the file aside.';

  it("fails the step with the engine's own words, and the turn-end record carries them", async () => {
    turn.run = async (cb) => {
      cb.onResultError?.({ subtype: 'error_during_execution', errors: [ENGINE_WORDS], numTurns: 0, result: '' });
      return { done: true, isError: true, content: '', startupFailure: { reason: 'config_file_invalid', message: ENGINE_WORDS } };
    };
    const failure = await makeEngine().send(LEGS[0].args('S-refused') as EngineSendArgs).catch((e: Error) => e);

    expect(failure).toMatchObject({ code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR });
    expect((failure as Error).message).toContain(ENGINE_WORDS);
    expect((failure as Error).message).toContain('config_file_invalid');
    // Not the API-error envelope the limit observer reads as a possible limit notice.
    expect((failure as Error).message).not.toContain('turn ended in an API error');
    const { finalizeStream } = await import('../../../handlers/websocket.js');
    const turnEnd = vi.mocked(finalizeStream).mock.calls.at(-1)?.[3] as { success: boolean; errorSummary?: string };
    expect(turnEnd).toMatchObject({ success: false, errorSummary: ENGINE_WORDS });
  });
});

/**
 * RU-01.2.1 verify26 신규-B — the same refusal on the runner's first-turn leg (a new
 * conversation, run as a detached turn). The engine wrote nothing, so the leg used to poll
 * the transcript 20 × 500ms and stop with a causeless "no completed answer". The turn-end
 * record now names the refusal; the leg fails at once with the resume leg's envelope.
 */
describe('Claude first-turn leg — an engine that refused to start', () => {
  const ENGINE_WORDS = 'Configuration error in /home/u/.claude.json: JSON Parse error. Fix the JSON, or move the file aside.';

  it("fails the step at once with the engine's own words, without polling the transcript", { timeout: 20_000 }, async () => {
    const websocket = await import('../../../handlers/websocket.js');
    vi.mocked(websocket.spawnSessionTurn).mockResolvedValue({
      ok: true,
      sessionId: 'SP-refused',
      turn: { ended: Promise.resolve({ unfinished: false }), stop: vi.fn() },
    } as never);
    const { recordTurnOutcome } = await import('../../../utils/sessionTurnLedger.js');
    recordTurnOutcome({
      sessionId: 'SP-refused',
      outcome: 'error',
      endedAt: Date.now(),
      errorSummary: ENGINE_WORDS,
      startupFailureReason: 'config_file_invalid',
    });
    const startedAt = Date.now();
    const failure = await makeEngine()
      .send({ sessionId: null, prompt: 'go', promptUuid: 'u-first', mode: 'normal' } as EngineSendArgs)
      .catch((e: Error) => e);

    expect(failure).toMatchObject({ code: SCRIPT_RUNNER_ERRORS.ENGINE_ERROR });
    expect((failure as Error).message).toBe(`engine refused to start (config_file_invalid): ${ENGINE_WORDS}`);
    // The harvest loop alone takes 20 × 500ms.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});
