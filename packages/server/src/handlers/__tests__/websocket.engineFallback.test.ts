/**
 * Story BS-46: engine fallback wiring at the turn-end chokepoint.
 *
 * Same harness as websocket.limitAutoResume.test.ts. The fallback service itself
 * is mocked — its rules are unit-tested in engineFallbackService.test.ts; here only
 * the call sites: what each failure hands it (failure kind, content, tool use),
 * and that the limit auto-resume is booked only when the message did NOT go.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { callerHasPerson, clearChain, getChainItems, initializeWebSocket, pushChainItems, refreshChainCap, shutdownEngineResidency, spawnSessionTurn, startSessionTurn, steerSessionTurn } from '../websocket.js';
import { projectService } from '../../services/projectService.js';

// Shared mock state
// A %snippet that expands to two prompts — the second rides the queue as the turn's tail.
const { mockIsSnippetRef, mockResolveSnippet } = vi.hoisted(() => ({
  mockIsSnippetRef: vi.fn((line: unknown) => typeof line === 'string' && line.startsWith('%')),
  mockResolveSnippet: vi.fn(async () => ['첫 프롬프트', '뒷부분 프롬프트']),
}));
vi.mock('../../utils/snippetResolver.js', () => ({
  isSnippetRef: (...args: unknown[]) => mockIsSnippetRef(...(args as [unknown])),
  resolveSnippet: () => mockResolveSnippet(),
  listSnippets: vi.fn().mockResolvedValue([]),
  SnippetError: class SnippetError extends Error {
    constructor(public code: string, message: string) {
      super(message);
      this.name = 'SnippetError';
    }
  },
}));

const { mockState, mockMaybeScheduleAutoResume, mockHandleFailedTurn, mockWithdrawSessionAutoResume } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    /** The live mode the mocked Claude engine reports (undefined = not attached). */
    permissionMode: undefined as string | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    codexSendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    /** verify45 신규-A: the mocked engines take a steer (the Claude one plants the id it got). */
    steerImpl: vi.fn(async (_content: string, id?: string) => id ?? crypto.randomUUID()),
    /** The steers the mocked Claude engine reports dropped unexecuted (never taken). */
    droppedSteerIds: [] as string[],
    /** RU-02 v2 verify11 신규-A: the mocked Claude engine can be made resident (closable). */
    residentEngine: false,
    /** What the resident engine's close() does (ends the send it is in). */
    closeEngine: undefined as (() => void) | undefined,
  };
  const mockMaybeScheduleAutoResume = vi.fn().mockResolvedValue({ outcome: 'disabled' });
  const mockHandleFailedTurn = vi.fn().mockResolvedValue(false);
  const mockWithdrawSessionAutoResume = vi.fn().mockResolvedValue(undefined);
  return { mockState, mockMaybeScheduleAutoResume, mockHandleFailedTurn, mockWithdrawSessionAutoResume };
});

vi.mock('../../services/engineFallbackService.js', () => ({
  engineFallbackService: {
    handleFailedTurn: (...args: unknown[]) => mockHandleFailedTurn(...args),
  },
}));

vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: {
    maybeScheduleAutoResume: (...args: unknown[]) => mockMaybeScheduleAutoResume(...args),
    noteTurnSuccess: vi.fn(),
    withdrawSessionAutoResume: (...args: unknown[]) => mockWithdrawSessionAutoResume(...args),
  },
  // Pure classifier — mirror the real one so call-site wiring tests see real kinds.
  classifyLimitNotice: (text: string) => (/^\s*API Error:/i.test(text) ? 'transient' : 'usage-limit'),
}));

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
    // SR-A v2 #7: a turn end drops the buffer of a session nobody is viewing.
    destroy: vi.fn(),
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
    // Story 57.2 edition bookkeeping — no buffer here, so no edition is stamped.
    stampSend: vi.fn().mockReturnValue(undefined),
    lastSent: vi.fn().mockReturnValue(undefined),
    socketEdition: vi.fn().mockReturnValue(undefined),
    forgetSocket: vi.fn(),
    // Story 57.3: no buffer -> no record / no edition (behaviour unchanged).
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
    constructor() {
      // Residency is feature-detected (supportsResidency) — only the tests that ask get it.
      if (mockState.residentEngine) {
        Object.assign(this, {
          setResident: () => {},
          isLive: () => true,
          close: async () => { mockState.closeEngine?.(); },
        });
      }
    }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return mockState.permissionMode; }
    steer(content: string, id?: string) { return mockState.steerImpl(content, id); }
    droppedSteerIds() { return mockState.droppedSteerIds; }
  },
}));

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.codexSendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
    // Codex's turn/steer answers no id.
    async steer(content: string) { await mockState.steerImpl(content); }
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

vi.mock('../../services/notificationService.js', () => ({
  notificationService: {
    shouldNotify: vi.fn().mockReturnValue(false),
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
  SDKErrorCode: {
    UNKNOWN: 'UNKNOWN',
    CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW',
    RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  },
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
    setSessionUnread: vi.fn().mockResolvedValue(false),
    resolveProjectPath: vi.fn().mockResolvedValue('/mock/project/path'),
    resolveOriginalPath: vi.fn().mockResolvedValue('/mock/project/path'),
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-slug' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    // A Codex turn's start (verify45 신규-A runs one).
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({}),
    checkBmadProject: vi.fn().mockResolvedValue(false),
    updateSessionPermission: vi.fn().mockResolvedValue(undefined),
    moveSessionOrigin: vi.fn().mockResolvedValue(undefined),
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

describe('Story BS-46: engine fallback wiring', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  // 3090: unique across the handler suites (see websocket.limitAutoResume.test.ts).
  const TEST_PORT = 3090;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** Emit chat:send and wait for the turn to fully end (error or complete). */
  async function sendAndSettle(sessionId: string, extra: Record<string, unknown> = {}): Promise<void> {
    const turnEnded = new Promise<void>((resolve) => {
      const done = () => resolve();
      clientSocket.on('error', done);
      clientSocket.on('stream:complete', done);
      clientSocket.on('chat:complete', done);
    });
    clientSocket.emit('chat:send', {
      content: 'hello',
      workingDirectory: '/test/path',
      sessionId,
      ...extra,
    });
    await Promise.race([turnEnded, new Promise((r) => setTimeout(r, 1500))]);
  }

  const limitResult = (sessionId: string) => ({
    id: 'r1', sessionId, content: "You've hit your session limit · resets 5pm (Asia/Seoul)",
    done: true, isError: true, apiErrorCode: 'rate_limit',
  });

  beforeEach(async () => {
    mockMaybeScheduleAutoResume.mockClear();
    mockWithdrawSessionAutoResume.mockClear();
    mockHandleFailedTurn.mockReset();
    mockHandleFailedTurn.mockResolvedValue(false);
    mockState.permissionMode = undefined;
    mockState.steerImpl.mockClear();
    mockState.droppedSteerIds = [];
    mockState.codexSendImpl = vi.fn().mockResolvedValue({ done: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? options.resume, {});
      return { done: true };
    });

    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
    clientSocket = await connectClient();
  });

  // SR-B v2 #3: an item whose turn ends in an error result is retried by the queue (as a thrown
  // failure always was) — a test's leftover retries must not run into the next test's mocks.
  const sessionsUsed: string[] = [];
  const newSession = (): string => {
    const id = crypto.randomUUID();
    sessionsUsed.push(id);
    return id;
  };

  afterEach(async () => {
    for (const id of sessionsUsed.splice(0)) clearChain(id);
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  it('a limit error RESULT goes to the fallback first; it moved → no auto-resume', async () => {
    const SESSION_ID = newSession();
    mockHandleFailedTurn.mockResolvedValue(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return limitResult(SESSION_ID);
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
    await new Promise((r) => setTimeout(r, 100));

    expect(mockHandleFailedTurn).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID,
      provider: 'claude',
      projectSlug: 'mock-project-slug',
      workingDirectory: '/test/path',
      content: 'hello',
      failure: { kind: 'api-error', code: 'rate_limit' },
      toolCalls: 0,
    }), expect.any(Function)); // RU-13.3 v2 #25: the decision also reaches the turn's error notice
    expect(mockMaybeScheduleAutoResume).not.toHaveBeenCalled();
    // SR-B v2 #4: an auto-resume an earlier failure of this conversation booked is withdrawn —
    // it would "continue" the moved message here alongside the other engine.
    expect(mockWithdrawSessionAutoResume).toHaveBeenCalledWith(SESSION_ID, expect.any(String));
  });

  it("the moved message takes the failed conversation's dashboard record with it (SR-B v2 verify #10)", async () => {
    const SESSION_ID = newSession();
    const move = vi.mocked(projectService.moveSessionOrigin);
    move.mockClear();
    mockHandleFailedTurn.mockImplementation(async (_failed: unknown, tell: (e: unknown) => void) => {
      tell({ outcome: 'moved', toSessionId: 'codex-thread-new' });
      return true;
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return limitResult(SESSION_ID);
    });
    await sendAndSettle(SESSION_ID);
    await waitFor(() => move.mock.calls.length === 1);
    // Before: the record stayed on the failed conversation — the dashboard showed the step
    // as its stopped work while the moved one ran untracked.
    expect(move).toHaveBeenCalledWith('mock-project-slug', SESSION_ID, 'codex-thread-new');
  });

  it('when the message did not go, the auto-resume is booked as before', async () => {
    const SESSION_ID = newSession();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return limitResult(SESSION_ID);
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);
    expect(mockHandleFailedTurn).toHaveBeenCalledTimes(1);
    expect(mockMaybeScheduleAutoResume).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID, errorKind: 'usage-limit',
    }));
    expect(mockWithdrawSessionAutoResume).not.toHaveBeenCalled();
  });

  it('counts the tool calls the turn made before it failed', async () => {
    const SESSION_ID = newSession();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      callbacks.onToolUse({ id: 'tu1', name: 'Bash', input: { command: 'ls' }, status: 'pending' });
      return limitResult(SESSION_ID);
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
    expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({ toolCalls: 1 });
  });

  it('a thrown engine error hands its parsed code', async () => {
    const SESSION_ID = newSession();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      throw Object.assign(new Error('socket hang up'), { code: 'NETWORK_ERROR' });
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
    expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({
      sessionId: SESSION_ID, failure: { kind: 'thrown', code: 'NETWORK_ERROR' }, content: 'hello',
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(mockMaybeScheduleAutoResume).not.toHaveBeenCalled();
  });

  it('an engine that ended without any result is handed as engine-terminated', async () => {
    const SESSION_ID = newSession();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return { done: false };
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
    expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({ failure: { kind: 'engine-terminated' } });
  });

  it('an engine-fallback resend is never handed on again', async () => {
    const SESSION_ID = newSession();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return limitResult(SESSION_ID);
    });

    await sendAndSettle(SESSION_ID, { fallbackResend: true });
    await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);
    expect(mockHandleFailedTurn).not.toHaveBeenCalled();
  });

  describe('only a message a person sent is handed on, never wider than its turn', () => {
    const limitedSend = (sessionId: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume ?? sessionId, {});
        return limitResult(sessionId);
      });

    it("a person's send carries its live mode — a Plan turn reaches Codex capped read-only", async () => {
      const SESSION_ID = newSession();
      mockState.permissionMode = 'plan';
      mockState.sendImpl = limitedSend(SESSION_ID);

      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({
        sessionId: SESSION_ID,
        ceiling: { permissionMode: 'plan', codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } },
      });
    });

    it('a mode the engine cannot report is read as the fully-asking one', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = limitedSend(SESSION_ID);

      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({
        ceiling: { permissionMode: 'default', codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } },
      });
    });

    it('a message the person queued is handed on', async () => {
      const SESSION_ID = newSession();
      mockState.permissionMode = 'bypassPermissions';
      mockState.sendImpl = limitedSend(SESSION_ID);
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: '줄 세워 둔 내 메시지', workingDirectory: '/test/path' });
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({
        content: '줄 세워 둔 내 메시지',
        ceiling: { permissionMode: 'bypassPermissions', codexPolicyCap: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } },
      });
    });

    it('a message a tool queued is not — its auto-resume is booked as before', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = limitedSend(SESSION_ID);

      expect(pushChainItems(SESSION_ID, ['다른 대화가 넣은 지시'], { workingDirectory: '/test/path', permissionMode: 'default' })).toMatchObject({ ok: true });
      await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);
      expect(mockState.sendImpl).toHaveBeenCalled();
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
    });

    it('nor a report (a watch report, a usage-limit continuation) queued for the person', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = limitedSend(SESSION_ID);

      expect(pushChainItems(SESSION_ID, ['맡긴 일이 끝났습니다'], { workingDirectory: '/test/path', personOrigin: true })).toMatchObject({ ok: true });
      await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
    });

    it('nor a turn the server started in a new conversation (a schedule, a runner)', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = limitedSend(SESSION_ID);

      await spawnSessionTurn({ prompt: '예약한 일', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default', provider: 'claude', lang: 'en' });
      await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);
      expect(mockState.sendImpl).toHaveBeenCalled();
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
    });

    it("but a new conversation the server opened for a person's message is (Story 63.5 Hami's side tab)", async () => {
      const SESSION_ID = newSession();
      mockState.permissionMode = 'auto';
      mockState.sendImpl = limitedSend(SESSION_ID);

      await spawnSessionTurn({ prompt: '사이드 탭에서 맡긴 일', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'auto', provider: 'claude', lang: 'en', personTurn: true });
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({
        content: '사이드 탭에서 맡긴 일',
        ceiling: { permissionMode: 'auto' },
      });
    });

    it('nor a turn a tool started in an existing conversation (Story 61.6 hammoc_session_send)', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = limitedSend(SESSION_ID);

      expect(startSessionTurn({ sessionId: SESSION_ID, projectSlug: 'test-slug', workingDirectory: '/test/path', data: { content: '다른 대화가 보낸 메시지', permissionMode: 'default' } })).toEqual({ ok: true });
      await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);
      expect(mockState.sendImpl).toHaveBeenCalled();
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
    });

    /** The tail prompt fails; the first one answers. */
    const tailFails = (sessionId: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.fn(async (content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume ?? sessionId, {});
        return String(content).includes('뒷부분') ? limitResult(sessionId) : { done: true };
      });

    it("the tail of a person's snippet is still that person's message", async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = tailFails(SESSION_ID);

      await sendAndSettle(SESSION_ID, { content: '%two' });
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1, 6000);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({ content: expect.stringContaining('뒷부분 프롬프트') });
    });

    it('the tail of a snippet a tool queued is not', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = tailFails(SESSION_ID);

      expect(pushChainItems(SESSION_ID, ['%two'], { workingDirectory: '/test/path', permissionMode: 'default' })).toMatchObject({ ok: true });
      await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1, 6000);
      expect(mockState.sendImpl).toHaveBeenCalledTimes(2);
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
    });
  });

  describe('Story 64.2: a turn the schedule fired has no person behind its tool calls', () => {
    /** Records, mid-turn, whether a tool call from the conversation would have a person behind it. */
    const probeSend = (sessionId: string, seen: boolean[]) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        const id = options.sessionId ?? options.resume ?? sessionId;
        callbacks.onSessionInit(id, {});
        seen.push(callerHasPerson(id));
        return { done: true };
      });

    it('a scheduled chain item (session target) reaches its stream', async () => {
      const SESSION_ID = newSession();
      const seen: boolean[] = [];
      mockState.sendImpl = probeSend(SESSION_ID, seen);
      expect(pushChainItems(SESSION_ID, ['예약한 일'], { workingDirectory: '/test/path', permissionMode: 'default', scheduled: true })).toMatchObject({ ok: true });
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual([false]);
    });

    it("a scheduled new conversation too; a tool-queued item is still a person's conversation", async () => {
      const SPAWNED = newSession();
      const seen: boolean[] = [];
      mockState.sendImpl = probeSend(SPAWNED, seen);
      await spawnSessionTurn({ prompt: '예약한 새 대화', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default', provider: 'claude', lang: 'en', scheduled: true });
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual([false]);

      const SESSION_ID = newSession();
      mockState.sendImpl = probeSend(SESSION_ID, seen);
      expect(pushChainItems(SESSION_ID, ['다른 대화가 넣은 지시'], { workingDirectory: '/test/path', permissionMode: 'default' })).toMatchObject({ ok: true });
      await waitFor(() => seen.length === 2);
      expect(seen[1]).toBe(true);
    });
  });

  describe('a queued message that fails by an error is retried by the queue', () => {
    const throwingSend = (sessionId: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume ?? sessionId, {});
        throw Object.assign(new Error('socket hang up'), { code: 'NETWORK_ERROR' });
      });

    async function queueAsPerson(sessionId: string): Promise<void> {
      clientSocket.emit('session:join', sessionId);
      await new Promise((r) => setTimeout(r, 50));
      clientSocket.emit('chain:add', { sessionId, content: '내가 넣은 메시지', workingDirectory: '/test/path' });
    }

    it('— but not once its message went to the other engine (it would run twice)', async () => {
      const SESSION_ID = newSession();
      mockHandleFailedTurn.mockResolvedValue(true);
      mockState.sendImpl = throwingSend(SESSION_ID);

      await queueAsPerson(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      // Two drain intervals (1 s each) — a retry would have run by now.
      await new Promise((r) => setTimeout(r, 2600));
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
      expect(mockHandleFailedTurn).toHaveBeenCalledTimes(1);
    });

    it('and as before when it stayed', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = throwingSend(SESSION_ID);

      await queueAsPerson(SESSION_ID);
      // All three attempts (CHAIN_MAX_RETRIES), each offered and kept — nothing left running after the test.
      await waitFor(() => mockState.sendImpl.mock.calls.length === 3 && mockHandleFailedTurn.mock.calls.length === 3, 8000);
    });
  });

  // RU-02 v2 verify11 신규-A: the in-app restart / update (and a shutdown signal) closes every
  // resident engine, a turn still generating included — that turn ends without a result. It is
  // the server's close, not an engine death: no error, no fallback to the other engine, no retry.
  describe('a turn the server shutdown closes is no engine death (RU-02 v2 verify11 신규-A)', () => {
    /** The first send parks until the engine is closed and then ends result-less; any later send succeeds. */
    const sendUntilClosed = (sessionId: string) => {
      let calls = 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume ?? sessionId, {});
        if (++calls > 1) return { done: true };
        await new Promise<void>((resolve) => { mockState.closeEngine = resolve; });
        return { done: false };
      });
    };

    beforeEach(() => { mockState.residentEngine = true; });
    afterEach(() => {
      mockState.residentEngine = false;
      mockState.closeEngine = undefined;
    });

    it("a person's turn in progress: no engine-terminated error, not handed to the other engine", async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = sendUntilClosed(SESSION_ID);
      const errors: unknown[] = [];
      clientSocket.on('error', (e: unknown) => errors.push(e));
      clientSocket.emit('chat:send', { content: 'hello', workingDirectory: '/test/path', sessionId: SESSION_ID });
      await waitFor(() => mockState.closeEngine !== undefined);

      await shutdownEngineResidency();
      await new Promise((r) => setTimeout(r, 300));
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    });

    it('a queued item in progress: kept queued — not retried, not handed on', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = sendUntilClosed(SESSION_ID);
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: '내가 넣은 메시지', workingDirectory: '/test/path' });
      await waitFor(() => mockState.closeEngine !== undefined);

      await shutdownEngineResidency();
      // Two drain intervals (1 s each) — a retry would have run by now.
      await new Promise((r) => setTimeout(r, 2600));
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
      expect(getChainItems(SESSION_ID)).toMatchObject([{ content: '내가 넣은 메시지', status: 'pending' }]);
    });

    // RU-02 v2 verify12 신규-B: a runner reads its turn's end from the spawned handle, not from
    // the turn-end gate — the handle must say the server closed it, or the runner reads the
    // result-less end as the engine failing.
    it("a runner's spawned turn in progress: its end says the server closed it", async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = sendUntilClosed(SESSION_ID);
      const spawned = await spawnSessionTurn({ prompt: '러너 단계', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default', provider: 'claude', lang: 'en', runnerTurn: true });
      expect(spawned.ok).toBe(true);
      await waitFor(() => mockState.closeEngine !== undefined);

      await shutdownEngineResidency();
      if (!spawned.ok) return;
      await expect(spawned.turn.ended).resolves.toMatchObject({ serverClosing: true });
      expect(mockHandleFailedTurn).not.toHaveBeenCalled();
    });

    it('a spawned turn that ends on its own carries no server close (control)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId, {});
        return { done: true };
      });
      const spawned = await spawnSessionTurn({ prompt: '러너 단계', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default', provider: 'claude', lang: 'en', runnerTurn: true });
      if (!spawned.ok) throw new Error('spawn failed');
      const ended = await spawned.turn.ended;
      expect(ended.serverClosing).toBeUndefined();
    });
  });

  describe('an unspecified Claude model/effort (server-started turns)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ps = projectService as any;
    afterEach(() => { delete ps.getEffectiveClaudeDefaults; });

    it("comes from the project — what the chat client would send", async () => {
      const SESSION_ID = newSession();
      ps.getEffectiveClaudeDefaults = vi.fn().mockResolvedValue({ model: 'haiku', effort: 'low' });
      let seen: { model?: string; effort?: string } = {};
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        seen = { model: options.model, effort: options.effort };
        callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
        return { done: true };
      });

      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
      expect(seen).toEqual({ model: 'haiku', effort: 'low' });
    });

    it('an explicit model/effort on the send wins', async () => {
      const SESSION_ID = newSession();
      ps.getEffectiveClaudeDefaults = vi.fn().mockResolvedValue({ model: 'haiku', effort: 'low' });
      let seen: { model?: string; effort?: string } = {};
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        seen = { model: options.model, effort: options.effort };
        callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
        return { done: true };
      });

      await sendAndSettle(SESSION_ID, { model: 'claude-opus-5-5', effort: 'high' });
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
      expect(seen).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
      expect(ps.getEffectiveClaudeDefaults).not.toHaveBeenCalled();
    });
  });

  describe('what the person steered into the failed turn goes along (RU-01.2.1 v2 verify45 신규-A)', () => {
    // Before: only the turn's opening message was handed on — a message steered in while it
    // ran, which the engine took and the failed turn never answered, stayed behind.
    const steeringSend = (sessionId: string, steer: () => Promise<unknown>) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume ?? sessionId, {});
        await steer();
        return limitResult(sessionId);
      });

    it('a Claude turn: the steer the engine took follows the opening message', async () => {
      const SESSION_ID = newSession();
      mockState.sendImpl = steeringSend(SESSION_ID, () => steerSessionTurn(SESSION_ID, '그리고 B 도'));
      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockState.steerImpl).toHaveBeenCalledWith('그리고 B 도', undefined);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({ content: 'hello', followUps: ['그리고 B 도'] });
    });

    it("a Codex turn too (the steer list is the server's, not the engine's)", async () => {
      const SESSION_ID = newSession();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume ?? SESSION_ID, {});
        await steerSessionTurn(SESSION_ID, '그리고 B 도');
        throw Object.assign(new Error('socket hang up'), { code: 'NETWORK_ERROR' });
      });
      await sendAndSettle(SESSION_ID, { provider: 'codex' });
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({
        provider: 'codex', content: 'hello', followUps: ['그리고 B 도'], failure: { kind: 'thrown', code: 'NETWORK_ERROR' },
      });
    });

    it('a steer the engine never took is not carried — the turn end hands it back to its tab instead', async () => {
      const SESSION_ID = newSession();
      mockState.steerImpl.mockImplementation(async (content: string) => (content === '안 받힌 것' ? 'steer-dropped' : 'steer-taken'));
      mockState.droppedSteerIds = ['steer-dropped'];
      mockState.sendImpl = steeringSend(SESSION_ID, async () => {
        await steerSessionTurn(SESSION_ID, '받힌 것');
        await steerSessionTurn(SESSION_ID, '안 받힌 것');
      });
      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({ followUps: ['받힌 것'] });
    });

    it("another AI's steer and a Codex question's answer are not the person's follow-ups", async () => {
      const SESSION_ID = newSession();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any, canUseTool: any) => {
        callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
        await steerSessionTurn(SESSION_ID, '다른 AI 의 말', { source: { by: 'agent', via: 'direct', callerSessionId: 'caller-1' } });
        void canUseTool('AskUserQuestion', { questions: [{ question: 'Which codename?', header: '', options: [] }], codexAsync: true }, { toolUseID: 'q-1', signal: options.abortController?.signal });
        await new Promise((r) => setTimeout(r, 50));
        await steerSessionTurn(SESSION_ID, 'Which codename? → alpha');
        await steerSessionTurn(SESSION_ID, '사람의 덧붙임');
        return limitResult(SESSION_ID);
      });
      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockState.steerImpl).toHaveBeenCalledTimes(3);
      expect(mockHandleFailedTurn.mock.calls[0][0]).toMatchObject({ followUps: ['사람의 덧붙임'] });
    });

    it("the next turn starts with none — an earlier turn's steer is not its follow-up", async () => {
      const SESSION_ID = newSession();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
        if (mockState.sendImpl.mock.calls.length === 1) {
          await steerSessionTurn(SESSION_ID, '첫 턴의 덧붙임');
          return { done: true };
        }
        return limitResult(SESSION_ID);
      });
      await sendAndSettle(SESSION_ID);
      await new Promise((r) => setTimeout(r, 100));
      await sendAndSettle(SESSION_ID);
      await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
      expect(mockHandleFailedTurn.mock.calls[0][0]).not.toHaveProperty('followUps');
    });
  });

  describe("the fallback queues the person's messages through the real queue (RU-01.2.1 v2 verify46)", () => {
    // Before: the moved follow-ups went through the queue's tool-facing guards — a steer over
    // 100,000 characters (or past a lowered item cap) was refused there with a log line, and
    // the person's message was answered nowhere while the screen said it moved.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ps = projectService as any;
    const long = 'x'.repeat(100_001);
    let release: () => void = () => {};
    let service: { handleFailedTurn: (turn: unknown, onDecided?: (e: { toSessionId?: string }) => void) => Promise<boolean> };

    beforeEach(async () => {
      ps.getEffectiveClaudeDefaults = vi.fn().mockResolvedValue({});
      // The real offer wiring (start / queue — the code under test); only the environment around it is stubbed.
      const actual = await vi.importActual<typeof import('../../services/engineFallbackService.js')>('../../services/engineFallbackService.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wired = (actual.engineFallbackService as any).deps;
      service = new actual.EngineFallbackService({
        ...wired,
        fallbackEnabled: async () => true,
        isAvailable: async () => true,
        recordMove: async () => {},
        notify: () => {},
      }) as never;
      // The new conversation's opening turn stays running, so what is queued behind it stays visible.
      const held = new Promise<void>((resolve) => { release = resolve; });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId ?? options.resume, {});
        await held;
        return { done: true };
      });
    });

    afterEach(() => {
      delete ps.getEffectiveClaudeDefaults;
      refreshChainCap({});
      // Emptied before the held turns end, so no queued item drains into the next test.
      for (const id of sessionsUsed) clearChain(id);
      release();
    });

    const failed = (sessionId: string, extra: Record<string, unknown> = {}) => ({
      sessionId,
      projectSlug: 'test-slug',
      workingDirectory: '/test/path',
      provider: 'codex',
      content: '질문 A',
      // A usage limit (this harness's error-code table has no network code).
      failure: { kind: 'thrown', code: 'RATE_LIMIT_EXCEEDED' },
      toolCalls: 0,
      ceiling: { permissionMode: 'default', codexPolicyCap: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write' } },
      lang: 'en',
      ...extra,
    });

    const moveTo = async (turn: unknown): Promise<string> => {
      let to: string | undefined;
      expect(await service.handleFailedTurn(turn, (e) => { to = e.toSessionId; })).toBe(true);
      expect(to).toBeDefined();
      sessionsUsed.push(to!);
      return to!;
    };

    it('ⓐ a new conversation gets a steer over 100,000 characters behind the opening message', async () => {
      const to = await moveTo(failed(newSession(), { followUps: [long] }));
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
      expect(mockState.sendImpl.mock.calls[0][0]).toBe('질문 A');
      expect(getChainItems(to).map((i) => i.content)).toEqual([long]);
    });

    it('ⓐ and every follow-up when they pass a lowered item cap — they have no other place to go', async () => {
      refreshChainCap({ chainMaxItems: 1 });
      const to = await moveTo(failed(newSession(), { followUps: ['B', 'C'] }));
      expect(getChainItems(to).map((i) => i.content)).toEqual(['B', 'C']);
    });

    it('ⓑ a failure within the window queues the message and the long steer on the earlier target', async () => {
      const from = newSession();
      const to = await moveTo(failed(from));
      // The same conversation: the second failure did not open another.
      expect(await moveTo(failed(from, { content: '다시 A', followUps: [long] }))).toBe(to);
      expect(getChainItems(to).map((i) => i.content)).toEqual(['다시 A', long]);
    });

    it('a moved steer over 100,000 characters that fails there can be sent again (RU-01.2.1 v2 verify47 신규-A)', async () => {
      // Before: "send again" re-ran the 100,000-character check a new message meets, so the
      // failure the fallback had queued was refused on every press ("too long") and put back.
      const files = new Map<string, unknown[]>();
      const read = ps.readChainFailures;
      const write = ps.writeChainFailures;
      ps.readChainFailures = vi.fn(async (id: string) => [...(files.get(id) ?? [])]);
      ps.writeChainFailures = vi.fn(async (id: string, list: unknown[]) => { files.set(id, [...list]); });
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockState.sendImpl = vi.fn(async (content: unknown, callbacks: any, options: any) => {
          callbacks.onSessionInit(options.sessionId ?? options.resume, {});
          const call = mockState.sendImpl.mock.calls.length;
          if (call === 2) {
            // The moved steer's turn acts and then fails — kept as a failure for a person.
            callbacks.onToolUse({ id: 'tu-long', name: 'Bash', input: { command: 'ls' }, status: 'pending' });
            throw Object.assign(new Error('socket hang up'), { code: 'NETWORK_ERROR' });
          }
          return { done: true, content };
        });
        const to = await moveTo(failed(newSession(), { followUps: [long] }));
        await waitFor(() => (files.get(to)?.length ?? 0) === 1, 5000);

        const errors: Array<{ message?: string }> = [];
        clientSocket.on('error', (e: { message?: string }) => errors.push(e));
        clientSocket.emit('session:join', to);
        await new Promise((r) => setTimeout(r, 100));
        const failure = files.get(to)![0] as { id: string };
        clientSocket.emit('chain:retry', { sessionId: to, id: failure.id, workingDirectory: '/test/path' });

        // The chain the failure stopped runs it again, first.
        await waitFor(() => mockState.sendImpl.mock.calls.length === 3, 5000);
        expect(mockState.sendImpl.mock.calls[2][0]).toBe(long);
        expect(errors).toEqual([]);
        expect(files.get(to)).toEqual([]);
      } finally {
        ps.readChainFailures = read;
        ps.writeChainFailures = write;
      }
    }, 15000);
  });

  it('a clean turn hands nothing', async () => {
    const SESSION_ID = newSession();
    await sendAndSettle(SESSION_ID);
    await new Promise((r) => setTimeout(r, 200));
    expect(mockHandleFailedTurn).not.toHaveBeenCalled();
  });
});
