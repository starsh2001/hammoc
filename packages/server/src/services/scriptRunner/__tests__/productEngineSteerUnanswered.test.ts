/**
 * RU-01.1.1 verify17 #16 (runner resume leg) — a person's interjection on a runner turn
 * the engine took and then never answered (a hold's bound expired on the earlier reply)
 * gets the chat path's turn error card here too: the leg hands the engine's count to the
 * turn-end steer report, which sends the card after the dropped steers. An error result
 * or a stop is the turn's own outcome and carries no such card.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  /** The engine's count of steers it took and the turn never answered (RU-01.1.1 v2 #16). */
  unansweredSteers: 0,
}));
vi.mock('../../chatService.js', () => ({
  ChatService: vi.fn(() => ({
    lastTurnUnfinished: false,
    get lastTurnUnansweredSteers() { return turn.unansweredSteers; },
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
const args = (sessionId: string) => ({ sessionId, prompt: 'next', promptUuid: `u-${sessionId}`, mode: 'normal' }) as EngineSendArgs;

describe('Claude resume leg — a taken steer the turn never answered', () => {
  beforeEach(() => {
    turn.unansweredSteers = 0;
  });

  it('a turn ending on a reply hands the count to the turn-end steer report', { timeout: 20_000 }, async () => {
    const { reportDroppedSteers } = await import('../../../handlers/websocket.js');
    vi.mocked(reportDroppedSteers).mockClear();
    turn.unansweredSteers = 1;
    turn.run = async () => ({ done: true, isError: false, content: 'earlier reply' });
    await makeEngine().send(args('S-unanswered')).catch(() => undefined);
    expect(vi.mocked(reportDroppedSteers)).toHaveBeenCalledWith(claimed.stream, 1, 'en');
  });

  it("an error result is the turn's own card — no unanswered-steer card", async () => {
    const { reportDroppedSteers } = await import('../../../handlers/websocket.js');
    vi.mocked(reportDroppedSteers).mockClear();
    turn.unansweredSteers = 1;
    turn.run = async () => ({ done: true, isError: true, content: 'API Error' });
    await makeEngine().send(args('S-error')).catch(() => undefined);
    expect(vi.mocked(reportDroppedSteers)).toHaveBeenCalledWith(claimed.stream, 0, 'en');
  });

  it('a stopped turn — no unanswered-steer card', async () => {
    const { reportDroppedSteers } = await import('../../../handlers/websocket.js');
    vi.mocked(reportDroppedSteers).mockClear();
    turn.unansweredSteers = 1;
    turn.run = async () => {
      claimed.stream.userInterrupted = true;
      return { done: true, isError: false, content: 'partial' };
    };
    await makeEngine().send(args('S-stopped')).catch(() => undefined);
    expect(vi.mocked(reportDroppedSteers)).toHaveBeenCalledWith(claimed.stream, 0, 'en');
  });
});
