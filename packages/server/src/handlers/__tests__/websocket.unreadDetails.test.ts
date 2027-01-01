/**
 * Story 63.2: the websocket wiring of the unread details sidecar.
 *
 * Where a turn end puts its unread mark (no screen viewing — 63.1), the mark
 * carries the turn end's facts: this turn's outcome record (time, result,
 * error gist) and who held the conversation at that moment (nobody / a
 * one-step conversation run ⇒ conversation, a machine query ⇒ machine, any
 * other run ⇒ run). A finalize told of no turn records no outcome while the
 * ledger still holds the conversation's EARLIER turn — that earlier record must
 * not be used ('unknown' at this turn's end). A runner's resume step tells its
 * own (RU-09.1.1 v2 #45).
 * Same on Claude and Codex.
 *
 * Harness mirrors websocket.viewerPresence.test.ts (mocked engines, real
 * initializeWebSocket on an ephemeral port).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import {
  initializeWebSocket,
  spawnSessionTurn,
  isSessionStreaming,
  claimRunnerTurn,
  finalizeStream,
} from '../websocket.js';
import { projectService, type UnreadDetail } from '../../services/projectService.js';
import { sharedSessionOwnershipLedger } from '../../services/scriptRunner/sessionOwnership.js';
import { sharedScriptRunnerRegistry, type InstanceDescriptor } from '../../services/scriptRunner/scriptRunnerRegistry.js';
import { recordTurnOutcome } from '../../utils/sessionTurnLedger.js';

const { mockState } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    codexSendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
  };
  return { mockState };
});

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
  statSync: vi.fn().mockReturnValue({ size: 10, mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) }),
  readFileSync: vi.fn().mockReturnValue(''),
  readdirSync: vi.fn().mockReturnValue([]),
  unlinkSync: vi.fn(),
}));

vi.mock('../../services/sessionBufferManager.js', () => ({
  sessionBufferManager: {
    release: vi.fn(), reclaim: vi.fn().mockResolvedValue(undefined), verifyTakenOver: vi.fn().mockResolvedValue(true), // Story 66.2: buffer retention
    setCanonicalReplacedListener: vi.fn(),
    create: vi.fn(),
    rekey: vi.fn(),
    setStreaming: vi.fn(),
    setMessages: vi.fn(),
    get: vi.fn().mockReturnValue(undefined),
    reloadFromJSONL: vi.fn().mockResolvedValue([]),
    loadOnce: vi.fn(), // RU-01.2.1 v2 #59 (undefined = no first load)
    fillOnce: vi.fn(), // Story 66.4 (undefined = nothing to read for)
    reading: vi.fn(() => false), // Story 66.4
    confirmNoHistory: vi.fn(), // Story 66.4
    stampSend: vi.fn().mockReturnValue(undefined),
    lastSent: vi.fn().mockReturnValue(undefined),
    socketEdition: vi.fn().mockReturnValue(undefined),
    forgetSocket: vi.fn(),
    destroy: vi.fn(),
    socketRecord: vi.fn().mockReturnValue(undefined),
    stampSocketSend: vi.fn().mockReturnValue(undefined),
  },
}));

vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    }
  ),
}));

vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
}));

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.codexSendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
}));

vi.mock('../../services/codexCliService.js', () => ({
  codexCliService: {
    getStatus: vi.fn().mockResolvedValue({
      cliInstalled: true,
      authenticated: true,
      pinnedVersion: '0.159.3',
      platformSupported: true,
      install: { phase: 'idle' },
    }),
    setRateLimitsBroadcast: vi.fn(),
  },
}));

vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    sessionFileExists = vi.fn().mockReturnValue(false);
    getSessionIndexEntry = vi.fn().mockResolvedValue(null);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn().mockResolvedValue('claude');
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn().mockResolvedValue({
      theme: 'dark',
      defaultModel: '',
      permissionMode: 'default',
      chatTimeoutMs: 300000,
    }),
    readPreferences: vi.fn().mockResolvedValue({}),
    getTerminalEnabled: vi.fn().mockReturnValue(true),
  },
}));

vi.mock('../../config/index.js', () => ({
  config: {
    chat: { timeoutMs: 300000 },
    websocket: {
      cors: { origin: 'http://localhost:5173', methods: ['GET', 'POST'], credentials: true },
    },
    telegram: { botToken: '', chatId: '', enabled: false },
    terminal: { enabled: true, shellTimeout: 30000, maxSessions: 10 },
    server: { port: 3001 },
    pkg: { version: '0.0.0-test' },
  },
}));

// The real rule is `count === 0 || alwaysNotify` (covered in notificationService.test.ts);
// here it records the count each notification seat passes.
vi.mock('../../services/notificationService.js', () => ({
  notificationService: {
    shouldNotify: vi.fn((count: number) => count === 0),
    notifyInputRequired: vi.fn().mockResolvedValue(undefined),
    notifyComplete: vi.fn().mockResolvedValue(undefined),
    notifyError: vi.fn().mockResolvedValue(undefined),
  },
  formatAskQuestionPrompt: vi.fn(),
}));

vi.mock('../../utils/networkUtils.js', () => ({
  isLocalIP: vi.fn().mockReturnValue(true),
  isLoopbackIP: vi.fn().mockReturnValue(true),
  extractClientIP: vi.fn().mockReturnValue('127.0.0.1'),
  extractRequestIP: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('../../utils/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/errors.js')>()),
  parseSDKError: vi.fn().mockImplementation((err: unknown) => err),
  AbortedError: class AbortedError extends Error {
    constructor(message?: string) { super(message ?? 'Aborted'); this.name = 'AbortedError'; }
  },
  SDKErrorCode: { UNKNOWN: 'UNKNOWN', CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW' },
}));

vi.mock('../../services/rateLimitProbeService.js', () => ({
  rateLimitProbeService: {
    startPolling: vi.fn(),
    stopPolling: vi.fn(),
    getCachedResult: vi.fn().mockReturnValue(null),
    getApiHealth: vi.fn().mockReturnValue(null),
    getThrottledUntil: vi.fn().mockReturnValue(null),
  },
}));

vi.mock('../../services/ptyService.js', () => ({
  ptyService: {
    createSession: vi.fn(), getSession: vi.fn(), closeSession: vi.fn(),
    scheduleCleanup: vi.fn(), cancelCleanup: vi.fn(),
    onData: vi.fn(), onExit: vi.fn(), writeInput: vi.fn(), resize: vi.fn(),
  },
}));

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    setSessionUnread: vi.fn().mockResolvedValue(true),
    resolveProjectPath: vi.fn().mockResolvedValue('/mock/project/path'),
    resolveOriginalPath: vi.fn().mockResolvedValue('/mock/project/path'),
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-slug' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({ approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' }),
    checkBmadProject: vi.fn().mockResolvedValue(false),
    updateSessionPermission: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: {
    invalidate: vi.fn(),
    getProjectStatus: vi.fn().mockResolvedValue({
      projectSlug: 'test-slug', activeSessionCount: 0, totalSessionCount: 0,
      queueStatus: 'idle', terminalCount: 0,
    }),
  },
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn(),
  }),
}));

type Provider = 'claude' | 'codex';

describe('Story 63.2: unread details at the turn end', { timeout: 20000 }, () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const owned: string[] = [];

  async function waitFor(cond: () => boolean, timeoutMs = 10000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** A detached turn that ends the way `end` says. */
  async function runTurn(provider: Provider, end: 'complete' | 'error', personTurn = false) {
    const threadId = crypto.randomUUID();
    let sessionId = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const impl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      sessionId = provider === 'codex' ? threadId : options.sessionId;
      callbacks.onSessionInit(sessionId, {});
      if (end === 'complete') {
        callbacks.onComplete({ lastMessage: 'done' });
        return { done: true };
      }
      // done:false = silent engine termination — the send fails with a buffered error.
      return { done: false };
    });
    if (provider === 'codex') mockState.codexSendImpl = impl;
    else mockState.sendImpl = impl;
    const startedAt = Date.now();
    const res = await spawnSessionTurn({ prompt: 'work', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default', provider, ...(personTurn ? { personTurn: true } : {}) });
    expect(res.ok).toBe(true);
    await waitFor(() => sessionId !== '' && !isSessionStreaming(sessionId));
    return { sessionId, startedAt };
  }

  const detailFor = (sessionId: string): UnreadDetail | undefined =>
    vi.mocked(projectService.setSessionUnread).mock.calls.find((c) => c[1] === sessionId && c[2] === true)?.[3] as UnreadDetail | undefined;

  /** A runner resume step: the claim, then the product engine's finalizeStream. */
  async function runnerStep(sessionId: string, turn?: { success: boolean }) {
    const abortController = new AbortController();
    const claimed = claimRunnerTurn(sessionId, abortController, 'test-slug')!;
    expect(claimed).toBeTruthy();
    const claimedAt = claimed.stream.startedAt;
    await finalizeStream(sessionId, 'en', claimed.stream, turn && { ...turn, signal: abortController.signal });
    await waitFor(() => detailFor(sessionId) !== undefined);
    return { claimedAt, detail: detailFor(sessionId)! };
  }

  function hold(sessionId: string, root: Partial<InstanceDescriptor> | undefined) {
    sharedSessionOwnershipLedger.own(sessionId, { instanceId: 'ROOT', projectSlug: 'test-slug', hooks: { pendingRequestId: () => undefined } });
    owned.push(sessionId);
    vi.spyOn(sharedScriptRunnerRegistry, 'get').mockImplementation((_slug, id) =>
      id === 'ROOT' && root ? { descriptor: { instanceId: 'ROOT', projectSlug: 'test-slug', ...root } as InstanceDescriptor } : undefined);
  }

  beforeEach(async () => {
    vi.mocked(projectService.setSessionUnread).mockClear();
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      // Port 0: the OS picks a free port, so parallel test files never collide.
      httpServer.listen(0, () => resolve());
    });
  });

  afterEach(async () => {
    for (const id of owned.splice(0)) sharedSessionOwnershipLedger.release(id);
    vi.mocked(sharedScriptRunnerRegistry.get).mockRestore?.();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  for (const provider of ['claude', 'codex'] as const) {
    it(`${provider}: an unwatched turn end writes its time, result and the conversation source`, async () => {
      const { sessionId, startedAt } = await runTurn(provider, 'complete');
      await waitFor(() => detailFor(sessionId) !== undefined);
      const detail = detailFor(sessionId)!;
      expect(detail).toMatchObject({ outcome: 'success', source: 'conversation' });
      expect(detail.endedAt).toBeGreaterThanOrEqual(startedAt);
      expect(detail).not.toHaveProperty('errorSummary');
    });

    // Story 63.5: Hami's side tab starts a person's turn the same way — no screen joins it,
    // so its end is unread, no run holds it → conversation (in the residence, a Hami reply).
    it(`${provider}: a person's background conversation (Hami's side tab) ends unread, source conversation`, async () => {
      const { sessionId } = await runTurn(provider, 'complete', true);
      await waitFor(() => detailFor(sessionId) !== undefined);
      expect(detailFor(sessionId)).toMatchObject({ outcome: 'success', source: 'conversation' });
    });

    it(`${provider}: an error turn end carries the error result and its gist`, async () => {
      const { sessionId } = await runTurn(provider, 'error');
      await waitFor(() => detailFor(sessionId) !== undefined);
      expect(detailFor(sessionId)).toMatchObject({ outcome: 'error', source: 'conversation' });
      expect(detailFor(sessionId)!.errorSummary).toBeTruthy();
    });
  }

  it('a runner-held step turn end → source run (the holder is judged at the turn end)', async () => {
    const sessionId = crypto.randomUUID();
    hold(sessionId, {});
    expect((await runnerStep(sessionId)).detail.source).toBe('run');
  });

  it('held by a one-step conversation run → conversation; by a machine query → machine', async () => {
    const conv = crypto.randomUUID();
    hold(conv, { conversationRun: true });
    expect((await runnerStep(conv)).detail.source).toBe('conversation');

    vi.mocked(sharedScriptRunnerRegistry.get).mockRestore();
    const ask = crypto.randomUUID();
    hold(ask, { unattended: true });
    expect((await runnerStep(ask)).detail.source).toBe('machine');
  });

  it('RU-09.1.1 v2 #45 — a resume step after an earlier recorded turn: its own time and result', async () => {
    const sessionId = crypto.randomUUID();
    hold(sessionId, { conversationRun: true });
    recordTurnOutcome({ sessionId, outcome: 'success', endedAt: Date.now() - 60_000, projectSlug: 'test-slug' });
    const { claimedAt, detail } = await runnerStep(sessionId, { success: false });
    expect(detail.outcome).toBe('error');
    expect(detail.endedAt).toBeGreaterThanOrEqual(claimedAt);
  });

  it('SM decision 14 — a finalize told of no turn after an earlier recorded turn: not the earlier time or result, but unknown at this turn end', async () => {
    const sessionId = crypto.randomUUID();
    hold(sessionId, { conversationRun: true });
    const earlier = Date.now() - 60_000;
    recordTurnOutcome({ sessionId, outcome: 'success', endedAt: earlier, projectSlug: 'test-slug' });
    const { claimedAt, detail } = await runnerStep(sessionId);
    expect(detail.outcome).toBe('unknown');
    expect(detail.endedAt).toBeGreaterThanOrEqual(claimedAt);
  });
});
