/**
 * RU-14.3 v2 #9 — a runner turn on an existing conversation (the resume legs:
 * a script's second prompt, a loaded session, a ② requery) records its tool
 * calls in observability like every other conversation turn (Story 31.3). The
 * spawn leg gets the recorder from handleChatSend; the resume legs build their
 * callbacks themselves and used to pass none, so only a conversation's first
 * runner turn was recorded.
 *
 * These cases run the REAL callback builder (the other adapter suites mock it
 * whole and so never see its recorder): a fake engine turn drives tool-use /
 * tool-result callbacks and the observability append is observed — a completed
 * call, a result after a Stop (the engine's filler — left unanswered), and a
 * turn that throws with a call still open (flushed as unanswered).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamCallbacks } from '@hammoc/shared';

const claimed = vi.hoisted(() => ({
  stream: {} as { userInterrupted?: boolean; sockets: Set<unknown>; pendingPermissions: Map<string, unknown> },
}));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(() => {
    claimed.stream = { sockets: new Set(), pendingPermissions: new Map() };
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

import { observabilityService } from '../../observabilityService.js';
import { ProductScriptEngine } from '../productEngine.js';
import type { EngineSendArgs } from '../types.js';
import { TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const makeEngine = () => new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home() });
const TOOL = 'mcp__hammoc__hammoc_board_list';

let recordCall: ReturnType<typeof vi.spyOn<typeof observabilityService, 'recordCall'>>;
beforeEach(() => {
  recordCall = vi.spyOn(observabilityService, 'recordCall').mockResolvedValue(undefined);
});
afterEach(() => {
  recordCall.mockRestore();
});

/** The two resume legs: Claude (ChatService) and Codex (createChatEngine). */
const LEGS = [
  { name: 'Claude', args: (sessionId: string) => ({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal' }) },
  { name: 'Codex', args: (sessionId: string) => ({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal', engine: 'codex' }) },
] as const;

describe.each(LEGS)('$name resume leg — tool calls reach observability', ({ args }) => {
  it('a completed call is recorded once, for the project and the session', async () => {
    turn.run = async (cb) => {
      cb.onToolUse?.({ id: 'toolu_ok', name: TOOL, input: { q: 1 } });
      cb.onToolResult?.('toolu_ok', { success: true, output: 'rows' });
      // An API-error result ends either leg at once (no answer harvest) — the
      // call was recorded on its result already.
      return { isError: true, content: 'limit' };
    };
    await makeEngine().send(args('S-ok') as EngineSendArgs).catch(() => undefined);
    await vi.waitFor(() => expect(recordCall).toHaveBeenCalledTimes(1));
    expect(recordCall.mock.calls[0][0]).toMatchObject({
      id: 'toolu_ok',
      projectSlug: TEST_PROJECT,
      sessionId: 'S-ok',
      serverName: 'hammoc',
      success: true,
    });
  });

  it('a result after a Stop is the engine filler — the call is recorded as unanswered, not failed', async () => {
    turn.run = async (cb) => {
      cb.onToolUse?.({ id: 'toolu_stop', name: TOOL, input: {} });
      claimed.stream.userInterrupted = true;
      cb.onToolResult?.('toolu_stop', { success: false, error: 'interrupted' });
      return { isError: true, content: 'interrupted' };
    };
    await makeEngine().send(args('S-stop') as EngineSendArgs).catch(() => undefined);
    await vi.waitFor(() => expect(recordCall).toHaveBeenCalledTimes(1));
    expect(recordCall.mock.calls[0][0]).toMatchObject({ id: 'toolu_stop', success: null, durationMs: null });
  });

  it('a turn that throws with a call open flushes it as unanswered', async () => {
    turn.run = async (cb) => {
      cb.onToolUse?.({ id: 'toolu_dead', name: TOOL, input: {} });
      throw new Error('engine died');
    };
    await expect(makeEngine().send(args('S-dead') as EngineSendArgs)).rejects.toThrow('engine died');
    await vi.waitFor(() => expect(recordCall).toHaveBeenCalledTimes(1));
    expect(recordCall.mock.calls[0][0]).toMatchObject({ id: 'toolu_dead', sessionId: 'S-dead', success: null });
  });
});
