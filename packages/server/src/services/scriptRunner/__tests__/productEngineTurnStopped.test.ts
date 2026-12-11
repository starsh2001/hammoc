/**
 * A runner turn stopped from its conversation (2026-10-11 — PMS run 0a3f421f,
 * stopped at 02:33 KST while its turn waited on a question card): the
 * session's Stop route (the chat Stop button, `hammoc_session_stop`) ending
 * the turn fails the call as SCRIPT_RUNNER_TURN_STOPPED on all four legs —
 * not as an engine error, an API error or a missing answer, and never with
 * the reply streamed so far taken as the answer. The host does not resend it,
 * names the stop in the pause reason, and a resume continues the call in the
 * same session.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const claimed = vi.hoisted(() => ({ stream: {} as { userInterrupted?: boolean } }));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(() => {
    claimed.stream = {};
    return { stream: claimed.stream, emit: vi.fn() };
  }),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
  createRunnerCanUseTool: vi.fn(() => undefined),
}));
const hooks = vi.hoisted(() => ({
  current: undefined as undefined | { onTextChunkReceived?: (chunk: { content: string }) => void },
}));
vi.mock('../../../handlers/streamCallbacks.js', () => ({
  buildStreamCallbacks: vi.fn((_ctx: unknown, h: typeof hooks.current) => {
    hooks.current = h;
    return { callbacks: {} };
  }),
}));
/** What the engine's turn does — set per case. */
const turn = vi.hoisted(() => ({ run: async (): Promise<unknown> => ({ isError: false }), prompts: [] as string[] }));
vi.mock('../../chatService.js', () => ({
  ChatService: vi.fn(() => ({
    lastTurnUnfinished: false,
    sendMessageWithCallbacks: (prompt: string) => {
      turn.prompts.push(prompt);
      return turn.run();
    },
  })),
}));
vi.mock('../../chatEngineFactory.js', () => ({
  createChatEngine: vi.fn(() => ({ sendMessageWithCallbacks: () => turn.run() })),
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
    // RU-14.3 v2 #2: the Claude resume leg reads the chat send's settings too.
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

import { spawnSessionTurn } from '../../../handlers/websocket.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { CONTINUE_NUDGE, ProductScriptEngine, quotedContinueNudge } from '../productEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment } from '../types.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 60_000;
const STOPPED = { code: SCRIPT_RUNNER_ERRORS.TURN_STOPPED, message: expect.stringContaining('stopped from its conversation') };

const spawnMock = spawnSessionTurn as ReturnType<typeof vi.fn>;
const makeEngine = () => new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
/** The Stop route marks the claimed stream before the turn ends (stopRunningStream). */
const stopFromConversation = () => {
  claimed.stream.userInterrupted = true;
};

beforeEach(() => {
  spawnMock.mockReset();
  turn.run = async () => ({ isError: false });
});

describe('spawn legs — the turn end says the conversation stopped it', () => {
  it('Claude: TURN_STOPPED, before any harvest of what the turn left', async () => {
    spawnMock.mockResolvedValue({
      ok: true,
      sessionId: 'SP-stop',
      turn: { ended: Promise.resolve({ unfinished: false, stopped: true }), stop: vi.fn() },
    });
    await expect(
      makeEngine().send({ sessionId: null, prompt: 'grovespec next', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });

  it('Claude: the stop outranks "ended without a turn-ending result"', async () => {
    spawnMock.mockResolvedValue({
      ok: true,
      sessionId: 'SP-stop-hold',
      turn: { ended: Promise.resolve({ unfinished: true, stopped: true }), stop: vi.fn() },
    });
    await expect(
      makeEngine().send({ sessionId: null, prompt: 'go', promptUuid: 'u2', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });

  it('Codex: TURN_STOPPED', async () => {
    spawnMock.mockResolvedValue({
      ok: true,
      sessionId: 'cx-stop',
      turn: { ended: Promise.resolve({ unfinished: false, stopped: true }), stop: vi.fn() },
    });
    await expect(
      makeEngine().send({ sessionId: null, prompt: 'go', promptUuid: 'u3', engine: 'codex' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });
});

describe('resume legs — the claimed stream says the conversation stopped it', () => {
  it('Claude: the interrupt result is not an API error', async () => {
    turn.run = async () => {
      stopFromConversation();
      return { isError: true, content: 'You have hit your session limit — partial reply' };
    };
    await expect(
      makeEngine().send({ sessionId: 'S-stop', prompt: 'next', promptUuid: 'u4', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });

  it('Claude: the text streamed before the stop is not the answer', async () => {
    turn.run = async () => {
      hooks.current?.onTextChunkReceived?.({ content: 'half an answer' });
      stopFromConversation();
      return { isError: false };
    };
    await expect(
      makeEngine().send({ sessionId: 'S-half', prompt: 'next', promptUuid: 'u5', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });

  it('Claude: a hard stop that throws is still a stop', async () => {
    turn.run = async () => {
      stopFromConversation();
      throw new Error('This operation was aborted');
    };
    await expect(
      makeEngine().send({ sessionId: 'S-hard', prompt: 'next', promptUuid: 'u6', mode: 'normal' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });

  it('Claude: the resume after a stop sends the requery quoting the instruction (Story 59.1)', async () => {
    turn.run = async () => {
      hooks.current?.onTextChunkReceived?.({ content: 'the answer' });
      return { isError: false };
    };
    const engine = makeEngine();
    await engine.send({ sessionId: 'S-q', prompt: 'grovespec next', promptUuid: 'u9', mode: 'continue', quoteOriginal: true } as EngineSendArgs);
    expect(turn.prompts.at(-1)).toBe(quotedContinueNudge('grovespec next'));
    expect(turn.prompts.at(-1)).toMatch(/^Your work on the instruction quoted below was interjected: /);
    await engine.send({ sessionId: 'S-q', prompt: 'grovespec next', promptUuid: 'u10', mode: 'continue' } as EngineSendArgs);
    expect(turn.prompts.at(-1)).toBe(CONTINUE_NUDGE);
  });

  it('Claude: without a stop the streamed answer is the result (control)', async () => {
    turn.run = async () => {
      hooks.current?.onTextChunkReceived?.({ content: 'the answer' });
      return { isError: false };
    };
    const result = await makeEngine().send({ sessionId: 'S-ok', prompt: 'next', promptUuid: 'u7', mode: 'normal' } as EngineSendArgs);
    expect(result.response).toBe('the answer');
  });

  it('Codex: the text streamed before the stop is not the answer', async () => {
    turn.run = async () => {
      hooks.current?.onTextChunkReceived?.({ content: 'half' });
      stopFromConversation();
      return { isError: false };
    };
    await expect(
      makeEngine().send({ sessionId: 'cx-half', prompt: 'go', promptUuid: 'u8', engine: 'codex' } as EngineSendArgs),
    ).rejects.toMatchObject(STOPPED);
  });
});

describe('host — a stopped turn pauses the run, and a resume continues it', () => {
  /** Accepted, then stopped from its conversation, once; the resume's judge
   * finds the call's turn interrupted. */
  class StoppedOnceEngine extends MockScriptEngine {
    readonly sent: EngineSendArgs[] = [];
    stoppedSession: string | null = null;
    override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
      this.sent.push(args);
      if (this.stoppedSession === null) {
        const sessionId = (await this.createSession())!;
        this.stoppedSession = sessionId;
        await args.onAccepted?.(sessionId);
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.TURN_STOPPED,
          `the turn on session ${sessionId} was stopped from its conversation before it answered`,
        );
      }
      return super.send(args);
    }
    override async judge(): Promise<RecoveryJudgment> {
      return { verdict: 'interrupted', evidence: { transcriptFound: true, userRecordCount: 1, assistantInTurn: 1 } };
    }
  }

  it('never resent; the pause reason carries the code; resume continues in the same session', { timeout: LONG }, async () => {
    const src = `const s = await api.session(); return await s.prompt('grovespec next');`;
    const engine = new StoppedOnceEngine();
    const { runner } = makeRunner('turn-stopped', engine, { ownershipLedger: new SessionOwnershipLedger() });
    const out = await runner.start(src);
    expect(out.status).toBe('error-paused');
    expect(out.status === 'error-paused' ? out.reason : '').toMatch(/^SCRIPT_RUNNER_TURN_STOPPED: the turn on session /);
    expect(engine.sent).toHaveLength(1);

    const resumed = await runner.resume();
    expect(resumed.status).toBe('completed');
    expect(engine.sent).toHaveLength(2);
    expect(engine.sent[1]).toMatchObject({ mode: 'continue', sessionId: engine.stoppedSession });
  });
});
