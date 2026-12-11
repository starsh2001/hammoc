/**
 * Codex-branch junctions of the product adapter (RU-14 verify T-2): the
 * verify review showed these axes were unpinned while ProductScriptEngine is
 * perfectly vitest-drivable (the ru14Round10 mock idiom). Pinned here:
 *  · #2 — `id-timeout` classifies as ENGINE_DELIVERY_UNKNOWN (never a
 *    resendable ENGINE_ERROR), the spawn carries the runner's own long
 *    id-wait bound, and the wait honors the host abort signal;
 *  · #3 — a resume turn's result is harvested from the ROLLOUT, not the
 *    concatenated stream chunks (since RU-14.3 v2 verify12 신규-A: every
 *    agent message block of the turn, joined by a blank line);
 *  · #5 — the codex judge is wired with the exact CONTINUE_NUDGE text;
 *  · #7 — a locate failure PROPAGATES from the judgment path (the host
 *    folds it into JUDGMENT_INDETERMINATE) while the harvest poll treats
 *    it as this iteration's miss and retries.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const RUNNER_CAN_USE_TOOL = vi.hoisted(() => async () => ({ behavior: 'allow' as const }));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  stopRunningStream: vi.fn(() => true),
  broadcastStreamChange: vi.fn(),
  createRunnerCanUseTool: vi.fn(() => RUNNER_CAN_USE_TOOL),
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({ buildStreamCallbacks: vi.fn() }));
vi.mock('../../chatService.js', () => ({ ChatService: vi.fn() }));
vi.mock('../../chatEngineFactory.js', () => ({ createChatEngine: vi.fn() }));
vi.mock('../../codexCliService.js', () => ({
  codexCliService: {
    getStatus: vi.fn(async () => ({
      cliInstalled: true,
      authenticated: true,
      pinnedVersion: '0.159.3',
      platformSupported: true,
      install: { phase: 'idle' },
    })),
  },
}));
vi.mock('../../projectService.js', () => ({
  projectService: {
    getEffectiveCodexDefaults: vi.fn(async () => ({ approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' })),
  },
}));
vi.mock('../../sessionService.js', () => ({
  sessionService: {
    getSessionsDir: () => '',
    getCodexRolloutPath: vi.fn(),
    getCodexSessionSettings: vi.fn(async () => undefined),
    getSessionIndexEntry: vi.fn(async () => null),
    upsertCodexSessionEntry: vi.fn(async () => {}),
    updateCodexSessionTurnEnd: vi.fn(async () => {}),
  },
}));

import type { ChatOptions } from '@hammoc/shared';
import { buildStreamCallbacks } from '../../../handlers/streamCallbacks.js';
import { createChatEngine } from '../../chatEngineFactory.js';
import { spawnSessionTurn } from '../../../handlers/websocket.js';
import { hammocMcpEndpointUrl } from '../../hammocMcpService.js';
import { sessionService } from '../../sessionService.js';
import { mcpSessionRegistry } from '../../../utils/mcpSessionRegistry.js';
import {
  CODEX_SPAWN_ID_WAIT_MS,
  CONTINUE_NUDGE,
  legacyQuotedContinueNudge,
  ProductScriptEngine,
  quotedContinueNudge,
} from '../productEngine.js';
import type { EngineSendArgs } from '../types.js';
import { classifyRunnerErrorPause } from '../../runnerLimitResumeObserver.js';
import { TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;

const spawnMock = spawnSessionTurn as ReturnType<typeof vi.fn>;
const locateMock = sessionService.getCodexRolloutPath as ReturnType<typeof vi.fn>;
const callbacksMock = buildStreamCallbacks as ReturnType<typeof vi.fn>;
const chatEngineMock = createChatEngine as ReturnType<typeof vi.fn>;

beforeEach(() => {
  spawnMock.mockReset();
  locateMock.mockReset();
  callbacksMock.mockReset();
  chatEngineMock.mockReset();
});

function makeEngine() {
  return new ProductScriptEngine({
    projectSlug: TEST_PROJECT,
    workingDirectory: home(),
    transcriptQuietMs: 0, // fixtures are freshly written — no quiet wait
  });
}

// ------------------------------------------------------- rollout fixtures

let fixtureSeq = 0;

function writeRollout(lines: object[]): string {
  const dir = join(home(), 'fixtures');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `rollout-adapter-${fixtureSeq++}.jsonl`);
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

// -------------------------------------------------------------------- #2

describe('#2 — id-timeout 분류와 확장 대기', () => {
  it('id-timeout 은 ENGINE_DELIVERY_UNKNOWN 이고, 스폰은 러너의 긴 id 대기 한도를 싣는다', { timeout: LONG }, async () => {
    spawnMock.mockResolvedValue({ ok: false, kind: 'id-timeout' });
    const engine = makeEngine();
    await expect(
      engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', engine: 'codex' } as EngineSendArgs),
    ).rejects.toMatchObject({
      code: 'SCRIPT_RUNNER_ENGINE_DELIVERY_UNKNOWN',
      message: expect.stringContaining('SEND THIS PROMPT AGAIN'),
    });
    expect(spawnMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex', forkIdTimeoutMs: CODEX_SPAWN_ID_WAIT_MS }),
    );
  });

  it('다른 스폰 실패는 종전대로 재전송 가능한 ENGINE_ERROR 다', { timeout: LONG }, async () => {
    spawnMock.mockResolvedValue({ ok: false, kind: 'engine-error', message: 'codex exploded' });
    const engine = makeEngine();
    await expect(
      engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', engine: 'codex' } as EngineSendArgs),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_ENGINE_ERROR', message: expect.stringContaining('codex exploded') });
  });

  it('확장된 id 대기는 호스트 abort 신호에 즉시 물러난다', { timeout: LONG }, async () => {
    spawnMock.mockReturnValue(new Promise(() => undefined)); // never settles
    const abort = new AbortController();
    abort.abort();
    const engine = makeEngine();
    await expect(
      engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', engine: 'codex', abortSignal: abort.signal } as EngineSendArgs),
    ).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_ENGINE_ERROR', message: expect.stringContaining('aborted') });
  });

  it('2차 검증 신규-A: abort 로 물러난 뒤 늦게 id 가 드러난 분리 턴도 정지된다', { timeout: LONG }, async () => {
    const stopMock = vi.fn();
    let surface!: (v: unknown) => void;
    spawnMock.mockReturnValue(new Promise((r) => { surface = r; }));
    const abort = new AbortController();
    const engine = makeEngine();
    const sending = engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', engine: 'codex', abortSignal: abort.signal } as EngineSendArgs);
    abort.abort(); // the host cuts the attempt mid id-wait
    await expect(sending).rejects.toMatchObject({ message: expect.stringContaining('aborted') });
    expect(stopMock).not.toHaveBeenCalled();
    // The detached turn's thread id surfaces AFTER the adapter left the race:
    // the stop duty still lands (pre-race, waitForSettle did this).
    surface({ ok: true, sessionId: 'cx-late', turn: { ended: new Promise(() => undefined), stop: stopMock } });
    await vi.waitFor(() => expect(stopMock).toHaveBeenCalledTimes(1));
  });

  it('abort 없이 정상 확보된 id 는 정지되지 않는다 (정지 의무는 물러난 경우에만)', { timeout: LONG }, async () => {
    const stopMock = vi.fn();
    const rollout = writeRollout([
      user('go', 't1'),
      taskStarted('t1'),
      assistant('ok', 't1'),
      taskComplete('t1', 'ok'),
    ]);
    spawnMock.mockResolvedValue({ ok: true, sessionId: 'cx-normal', turn: { ended: Promise.resolve({ unfinished: false }), stop: stopMock } });
    locateMock.mockResolvedValue(rollout);
    const engine = makeEngine();
    const result = await engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', engine: 'codex', abortSignal: new AbortController().signal } as EngineSendArgs);
    expect(result.response).toBe('ok');
    expect(stopMock).not.toHaveBeenCalled();
  });
});

// -------------------------------------------------------------------- #3

describe('#3 — 재개 결과는 롤아웃의 최종 답변이다 (청크 연결이 아니라)', () => {
  it('publishes and persists the executed settings on a runner resume', async () => {
    const sessionId = 'cx-resume-settings';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    const originalInit = vi.fn();
    callbacksMock.mockReturnValue({ callbacks: { onSessionInit: originalInit } });
    const codexSettings = { model: 'gpt-5.4', effort: 'high', serviceTier: '', approvalPolicy: 'on-request' as const, sandboxPolicy: 'workspace-write' as const };
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: vi.fn(async (_prompt, callbacks) => {
      callbacks.onSessionInit(sessionId, { model: 'gpt-5.4', codexSettings });
      return { isError: false };
    }) });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex' } as EngineSendArgs);
    expect(stream).toHaveProperty('provider', 'codex');
    expect(callbacksMock).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex' }), expect.anything());
    expect(originalInit).toHaveBeenCalledWith(sessionId, expect.objectContaining({ codexSettings }));
    expect(sessionService.upsertCodexSessionEntry).toHaveBeenCalledWith(TEST_PROJECT, sessionId, 'go', undefined, undefined, undefined, codexSettings);
    // The turn end writes the record too — the write that lands one the init
    // upsert could only park (2026-10-07 lost codex record).
    expect(sessionService.updateCodexSessionTurnEnd).toHaveBeenCalledWith(TEST_PROJECT, sessionId);
    // RU-09.1.1 v2 #45: and the turn-end ledger hears how it ended, as for the Claude leg.
    expect(websocket.finalizeStream).toHaveBeenCalledWith(sessionId, 'en', stream, { success: true, signal: expect.any(AbortSignal) });
  });

  // RU-08 v2 verify48 신규-A: an empty project chain used to send no model, which the engine
  // reads as "Default" — the person's pick was dropped for the config default and the record
  // write erased it. The conversation's pick runs instead (BS-46, as on the Claude leg).
  it("RU-08 v2 verify48 신규-A: an empty chain runs the conversation's pick and keeps its record", async () => {
    const sessionId = 'cx-resume-pick';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream: {}, emit: vi.fn() });
    callbacksMock.mockReturnValue({ callbacks: {} });
    vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValueOnce({
      sessionId, firstPrompt: 'p', messageCount: 2, created: '', modified: '', provider: 'codex', codexModel: 'gpt-6.1-sol', codexEffort: 'high',
    });
    const codexSettings = { model: 'gpt-6.1-sol', effort: 'high', serviceTier: '', approvalPolicy: 'on-request' as const, sandboxPolicy: 'workspace-write' as const };
    const sendMock = vi.fn(async (_prompt: string, callbacks: { onSessionInit: (sid: string, meta: unknown) => void }) => {
      callbacks.onSessionInit(sessionId, { model: 'gpt-6.1-sol', codexSettings });
      return { isError: false };
    });
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex' } as EngineSendArgs);
    expect(sendMock.mock.calls[0][2]).toMatchObject({ model: 'gpt-6.1-sol', codexEffort: 'high' });
    expect(sessionService.upsertCodexSessionEntry).toHaveBeenCalledWith(TEST_PROJECT, sessionId, 'go', 'gpt-6.1-sol', 'high', undefined, codexSettings);
  });

  it("RU-15.2 v2 verify24 신규-A: a resume turn's user:message carries the runner mark", async () => {
    const sessionId = 'cx-resume-mark';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    const emit = vi.fn();
    // The claim marks its stream as the runner's (pinned in the websocket ownership suite).
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream: { runnerTurn: true }, emit });
    callbacksMock.mockReturnValue({ callbacks: {} });
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: vi.fn(async () => ({ isError: false })) });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex' } as EngineSendArgs).catch(() => undefined);
    expect(emit).toHaveBeenCalledWith('user:message', expect.objectContaining({ content: 'go', sessionId, runnerTurn: true }));
  });

  it('RU-09.1.1 v2 #45: a resume turn that ended on an engine error tells the ledger why', async () => {
    const sessionId = 'cx-resume-error';
    const websocket = await import('../../../handlers/websocket.js');
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    callbacksMock.mockReturnValue({ callbacks: {} });
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: vi.fn(async () => ({ isError: true, content: 'usage limit reached' })) });
    await expect(makeEngine().send({ sessionId, prompt: 'go', engine: 'codex' } as EngineSendArgs)).rejects.toThrow('usage limit reached');
    expect(websocket.finalizeStream).toHaveBeenCalledWith(sessionId, 'en', stream, { success: false, signal: expect.any(AbortSignal), errorSummary: 'usage limit reached' });
  });
  it("RU-14.3 v2 #12: a host stop takes the conversation's Stop path and fails the step as a host abort", async () => {
    const sessionId = 'cx-resume-host-stop';
    // The rollout holds a completed answer — the step must still not take it.
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('partial', 't1'), taskComplete('t1', 'partial')]));
    const websocket = await import('../../../handlers/websocket.js');
    const stream: { userInterrupted?: boolean } = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    // The Stop path raises the stop flag (a codex engine is then stopped through the abort).
    const stopMock = websocket.stopRunningStream as ReturnType<typeof vi.fn>;
    stopMock.mockReset();
    stopMock.mockImplementation((s: { userInterrupted?: boolean }) => {
      s.userInterrupted = true;
      return true;
    });
    callbacksMock.mockReturnValue({ callbacks: {} });
    const host = new AbortController();
    let turnAbort: AbortController | undefined;
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: vi.fn(async (_prompt: string, _callbacks: unknown, options: ChatOptions) => {
      turnAbort = options.abortController;
      host.abort();
      return { isError: false };
    }) });
    await expect(
      makeEngine().send({ sessionId, prompt: 'go', engine: 'codex', abortSignal: host.signal } as EngineSendArgs),
    ).rejects.toMatchObject({ message: 'turn aborted by host policy' });
    expect(stopMock).toHaveBeenCalledWith(stream);
    // Not aborted outright — the Stop path decides how the engine stops.
    expect(turnAbort?.signal.aborted).toBe(false);
  });
  it("carries the session's Hammoc MCP binding and records the turn's policies for the child cap", async () => {
    const sessionId = 'cx-resume-mcp';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    callbacksMock.mockReturnValue({ callbacks: {} });
    const sendMock = vi.fn(async () => ({ isError: false }));
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex' } as EngineSendArgs);
    const [, , options] = sendMock.mock.calls[0] as unknown as [unknown, unknown, ChatOptions];
    expect(options.hammocMcp?.url).toBe(hammocMcpEndpointUrl());
    expect(mcpSessionRegistry.resolve(options.hammocMcp!.token)).toEqual({ sessionId, projectSlug: TEST_PROJECT, projectPath: home() });
    // The child-permission cap reads these (getSessionPermissionMode) — the
    // resolved chain's policies, as on a browser turn.
    expect(stream).toMatchObject({ codexApprovalPolicy: 'on-request', codexSandboxPolicy: 'workspace-write' });
  });
  it('a run level overrides the chain policies: approval never, the level’s sandbox — and approvals are denied', async () => {
    const sessionId = 'cx-resume-level';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    callbacksMock.mockReturnValue({ callbacks: {} });
    const sendMock = vi.fn(async () => ({ isError: false }));
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex', runLevel: 'bypassPermissions' } as EngineSendArgs);
    const [, , options] = sendMock.mock.calls[0] as unknown as [unknown, unknown, ChatOptions];
    expect(options).toMatchObject({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
    expect(stream).toMatchObject({ denyApprovals: true, codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
  });
  it('RU-01.2.1 v2 verify5 runner: a run level runs the turn but the record and the broadcast keep the conversation’s policy', async () => {
    const sessionId = 'cx-resume-level-record';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    const originalInit = vi.fn();
    callbacksMock.mockReturnValue({ callbacks: { onSessionInit: originalInit } });
    // The person picked Ask × Read in this conversation; the project defaults differ.
    vi.mocked(sessionService.getCodexSessionSettings).mockResolvedValueOnce({ serviceTier: '', approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' });
    const sendMock = vi.fn(async (_prompt: string, callbacks: { onSessionInit: (sid: string, meta: unknown) => void }, options: ChatOptions) => {
      callbacks.onSessionInit(sessionId, { model: 'gpt-5.4', codexSettings: { model: 'gpt-5.4', serviceTier: '', approvalPolicy: options.codexApprovalPolicy, sandboxPolicy: options.codexSandboxPolicy } });
      return { isError: false };
    });
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex', runLevel: 'bypassPermissions' } as EngineSendArgs);
    expect(sendMock.mock.calls[0][2]).toMatchObject({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
    const kept = { model: 'gpt-5.4', serviceTier: '', approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' };
    expect(sessionService.upsertCodexSessionEntry).toHaveBeenCalledWith(TEST_PROJECT, sessionId, 'go', undefined, undefined, undefined, kept);
    expect(originalInit).toHaveBeenCalledWith(sessionId, expect.objectContaining({ codexSettings: kept }));
    // The child cap still reads the policies the turn ran under.
    expect(stream).toMatchObject({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
  });
  it('BS-44: the Auto run level runs Codex at auto × write — the auto-review judges, approvals are still denied', async () => {
    const sessionId = 'cx-resume-auto-level';
    locateMock.mockResolvedValue(writeRollout([user('go', 't1'), taskStarted('t1'), assistant('done', 't1'), taskComplete('t1', 'done')]));
    const websocket = await import('../../../handlers/websocket.js');
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    callbacksMock.mockReturnValue({ callbacks: {} });
    const sendMock = vi.fn(async () => ({ isError: false }));
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });
    await makeEngine().send({ sessionId, prompt: 'go', engine: 'codex', runLevel: 'auto' } as EngineSendArgs);
    const [, , options] = sendMock.mock.calls[0] as unknown as [unknown, unknown, ChatOptions];
    expect(options).toMatchObject({ codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write' });
    expect(stream).toMatchObject({ denyApprovals: true, codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write' });
  });
  it('해설 청크가 섞인 스트림에서도 기록 파일 수확이 1차 — 그 턴의 모든 응답 블록을 빈 줄로 이은 값을 돌려준다', { timeout: LONG }, async () => {
    const sessionId = 'cx-resume-1';
    const rollout = writeRollout([
      user('do work', 't1'),
      taskStarted('t1'),
      assistant('interim commentary ', 't1'),
      assistant('final answer', 't1'),
      taskComplete('t1', 'final answer'),
    ]);
    locateMock.mockResolvedValue(rollout);
    const websocket = await import('../../../handlers/websocket.js');
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream: {}, emit: vi.fn() });
    // The stream flows EVERY agentMessage delta — commentary included.
    callbacksMock.mockImplementation((_base: unknown, hooks: { onTextChunkReceived: (c: { content: string }) => void }) => {
      hooks.onTextChunkReceived({ content: 'interim commentary ' });
      hooks.onTextChunkReceived({ content: 'final answer' });
      return { callbacks: {} };
    });
    const sendMock = vi.fn(async () => ({ isError: false }));
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });

    const engine = makeEngine();
    const result = await engine.send({ sessionId, prompt: 'do work', promptUuid: 'u1', engine: 'codex' } as EngineSendArgs);
    // RU-14 14th-pass #3 fixed the rollout as the source (not the bare
    // concatenation 'interim commentary final answer'). RU-14.3 v2 verify12
    // 신규-A (owner Q67 ⓐ): the value is every agent message block of the turn
    // joined by a blank line — no longer task_complete's last block only.
    expect(result.response).toBe('interim commentary \n\nfinal answer');
    // 2026-10-02: the chain's approval policy rides as resolved (no forced
    // 'never') and the approval callback is wired, so an asking policy parks
    // instead of being auto-denied by the engine's no-callback branch.
    const [, , options, canUseTool] = sendMock.mock.calls[0] as unknown as [unknown, unknown, Record<string, unknown>, unknown];
    expect(options.codexApprovalPolicy).toBe('on-request');
    expect(canUseTool).toBe(RUNNER_CAN_USE_TOOL);
  });
  it('RU-14.3 v2 verify12 신규-A: a rollout that never becomes locatable — the streamed blocks split by itemId, joined by a blank line', { timeout: LONG }, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      locateMock.mockResolvedValue(null);
      const websocket = await import('../../../handlers/websocket.js');
      (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream: {}, emit: vi.fn() });
      callbacksMock.mockImplementation((_base: unknown, hooks: { onTextChunkReceived: (c: { content: string; messageId: string }) => void }) => {
        hooks.onTextChunkReceived({ content: 'ALPHA', messageId: 'item-1' });
        hooks.onTextChunkReceived({ content: 'OME', messageId: 'item-2' });
        hooks.onTextChunkReceived({ content: 'GA', messageId: 'item-2' });
        return { callbacks: {} };
      });
      chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: vi.fn(async () => ({ isError: false })) });
      const sent = makeEngine().send({ sessionId: 'cx-resume-nofile', prompt: 'go', promptUuid: 'u1', engine: 'codex' } as EngineSendArgs);
      await vi.runAllTimersAsync();
      expect((await sent).response).toBe('ALPHA\n\nOMEGA');
    } finally {
      vi.useRealTimers();
    }
  });
});

// -------------------------------------------------------------------- #5

describe('#5 — 판정 배선이 실제 CONTINUE_NUDGE 문구를 넘긴다', () => {
  it('원턴 중단 + 직후 넛지 턴 완료 = completed(+continue-harvested)', { timeout: LONG }, async () => {
    const sessionId = 'cx-judge-1';
    const rollout = writeRollout([
      user('do work', 't1'),
      taskStarted('t1'),
      assistant('progress', 't1'),
      user(CONTINUE_NUDGE, 't2'),
      taskStarted('t2'),
      assistant('nudged answer', 't2'),
      taskComplete('t2', 'nudged answer'),
    ]);
    locateMock.mockResolvedValue(rollout);
    const engine = makeEngine();
    const judged = await engine.judge({ sessionId, prompt: 'do work', occurrence: 1, promptUuid: '', engine: 'codex' });
    expect(judged.verdict).toBe('completed');
    expect(judged.verdict === 'completed' ? judged.response : '').toBe('nudged answer');
    expect(judged.evidence.detail).toContain('continue-harvested');
  });

  // Story 59.1 (AC11): the requery and the ISSUE-161 quote it replaced are
  // both the runner's own — a conversation holding either is harvested, not
  // read as someone else's message and asked once more.
  it('새 재질의·옛 인용 넛지 모두 러너 넛지로 인식 — 원턴 완료 뒤 재질의 턴도 수확', { timeout: LONG }, async () => {
    expect(quotedContinueNudge('do work')).toMatch(/^Your work on the instruction quoted below was interjected: /);
    expect(quotedContinueNudge('do work').endsWith('\n\n<instruction>\ndo work\n</instruction>')).toBe(true);
    for (const nudge of [quotedContinueNudge('do work'), legacyQuotedContinueNudge('do work')]) {
      const rollout = writeRollout([
        user('do work', 't1'),
        taskStarted('t1'),
        assistant('mixed', 't1'),
        taskComplete('t1', 'mixed'),
        user('also check X', 'u1'),
        taskStarted('u1'),
        taskComplete('u1', 'noted'),
        user(nudge, 't2'),
        taskStarted('t2'),
        assistant('requeried answer', 't2'),
        taskComplete('t2', 'requeried answer'),
      ]);
      locateMock.mockResolvedValue(rollout);
      const judged = await makeEngine().judge({ sessionId: 'cx-judge-591', prompt: 'do work', occurrence: 1, promptUuid: '', engine: 'codex' });
      expect(judged.verdict === 'completed' ? judged.response : judged.verdict).toBe('requeried answer');
      expect(judged.evidence.interjectedAfter).toBeUndefined();
    }
  });
});

// -------------------------------------------------------------------- #7

describe('#7 — 탐색 실패의 두 얼굴: 판정은 전파, 수확은 재시도', () => {
  it('판정 경로의 locate 실패는 그대로 던져진다 (호스트가 JUDGMENT_INDETERMINATE 로 접는 입력)', { timeout: LONG }, async () => {
    locateMock.mockRejectedValue(new Error('codex rollout store unreadable while locating session x: EBUSY'));
    const engine = makeEngine();
    await expect(
      engine.judge({ sessionId: 'cx-x', prompt: 'p', occurrence: 1, promptUuid: '', engine: 'codex' }),
    ).rejects.toThrow(/unreadable/);
  });

  it('스폰 수확 폴은 일시 locate 실패를 이번 회차의 미스로 삼키고 다음 회차에 수확한다', { timeout: LONG }, async () => {
    const sessionId = 'cx-spawn-1';
    const rollout = writeRollout([
      user('go', 't1'),
      taskStarted('t1'),
      assistant('spawn answer', 't1'),
      taskComplete('t1', 'spawn answer'),
    ]);
    spawnMock.mockResolvedValue({ ok: true, sessionId, turn: { ended: Promise.resolve({ unfinished: false }), stop: vi.fn() } });
    locateMock
      .mockRejectedValueOnce(new Error('transient EBUSY'))
      .mockResolvedValue(rollout);
    const engine = makeEngine();
    const result = await engine.send({ sessionId: null, prompt: 'go', promptUuid: 'u1', engine: 'codex' } as EngineSendArgs);
    expect(result.response).toBe('spawn answer');
    expect(locateMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

// ------------------------------------------------------------- RU-14.3 v2 #6

describe('RU-14.3 v2 #6 — a setup failure after the claim still ends the claimed stream', () => {
  it('a settings read that fails ends the stream (the session is not left busy) and records no reply', async () => {
    const { projectService } = await import('../../projectService.js');
    (projectService.getEffectiveCodexDefaults as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('EACCES: settings unreadable'));
    const websocket = await import('../../../handlers/websocket.js');
    const finalize = websocket.finalizeStream as ReturnType<typeof vi.fn>;
    finalize.mockClear();
    vi.mocked(sessionService.updateCodexSessionTurnEnd).mockClear();
    const stream = {};
    (websocket.claimRunnerTurn as ReturnType<typeof vi.fn>).mockReturnValue({ stream, emit: vi.fn() });
    callbacksMock.mockReturnValue({ callbacks: {} });
    const sendMock = vi.fn(async () => ({ isError: false }));
    chatEngineMock.mockReturnValue({ sendMessageWithCallbacks: sendMock });

    await expect(
      makeEngine().send({ sessionId: 'cx-setup-fail', prompt: 'go', engine: 'codex' } as EngineSendArgs),
    ).rejects.toThrow('EACCES');
    expect(finalize).toHaveBeenCalledWith('cx-setup-fail', 'en', stream, expect.objectContaining({ success: false }));
    expect(sendMock).not.toHaveBeenCalled();
    // No turn ran — the conversation's reply count is not bumped.
    expect(sessionService.updateCodexSessionTurnEnd).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------- SR-B v2 #26 (ISSUE-174)

describe('SR-B v2 #26 — a new-conversation Codex turn that ended on an engine error fails the call', () => {
  it("the spawn harvest throws the Codex API-error envelope with the engine's notice (error-pause, observer reads Codex)", { timeout: LONG }, async () => {
    const limit = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 5th, 2026 4:57 PM.';
    const sessionId = 'cx-spawn-limit';
    const rollout = writeRollout([
      taskStarted('t1'),
      user('review', 't1'),
      assistant('실제 호출 경로를 확인 중입니다…', 't1'),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: null, error: { message: limit, codex_error_info: 'usage_limit_exceeded' } } },
    ]);
    spawnMock.mockResolvedValue({ ok: true, sessionId, turn: { ended: Promise.resolve({ unfinished: false }), stop: vi.fn() } });
    locateMock.mockResolvedValue(rollout);
    const engine = makeEngine();
    const sent = engine.send({ sessionId: null, prompt: 'review', promptUuid: 'u1', engine: 'codex' } as EngineSendArgs);
    await expect(sent).rejects.toMatchObject({
      code: 'SCRIPT_RUNNER_ENGINE_ERROR',
      message: `codex turn ended in an API error: ${limit}`,
    });
    const err = await sent.catch((e: Error & { code: string }) => e);
    // The error-pause reason the host records — the limit observer identifies the engine.
    expect(classifyRunnerErrorPause(`${err.code}: ${err.message}`)).toEqual({ kind: 'codex' });
  });
});
