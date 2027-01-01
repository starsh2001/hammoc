/**
 * Story 50.3 (Task 6.3): limit auto-resume trigger wiring — bare-session branch.
 *
 * The two handleChatSend anchors:
 *  - SDK path: the turn ends as an ERROR RESULT (`isError` + `apiErrorCode:
 *    'rate_limit'` — the synthetic assistant frame) → trigger called with the
 *    session signal after the turn's end-state is final.
 *  - CLI path: the engine ends a limit turn by THROW (SDKError with
 *    RATE_LIMIT_EXCEEDED, on the resume-retry skip list) → trigger called from the
 *    final catch with the scraped sentence verbatim.
 * Non-rate-limit errors and clean turns must NOT call the trigger (AC1).
 *
 * Harness mirrors websocket.sendGuard.test.ts (mocked engine via chatService, real
 * initializeWebSocket on an ephemeral test port). The trigger service itself is
 * mocked — its judgment ladder is unit-tested in limitAutoResumeService.test.ts;
 * here only the call sites are under test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { initializeWebSocket } from '../websocket.js';

// Shared mock state
const { mockState, mockMaybeScheduleAutoResume } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
  };
  const mockMaybeScheduleAutoResume = vi.fn().mockResolvedValue({ outcome: 'disabled' });
  return { mockState, mockMaybeScheduleAutoResume };
});

vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: {
    maybeScheduleAutoResume: (...args: unknown[]) => mockMaybeScheduleAutoResume(...args),
    noteTurnSuccess: vi.fn(),
    withdrawSessionAutoResume: vi.fn().mockResolvedValue(undefined),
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
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
}));

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks() { return Promise.resolve({ done: true }); }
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

describe('Story 50.3: limit auto-resume trigger wiring (bare-session branch)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  // 3087: unique across the handler suites — this file previously shared 3097
  // with websocket.turnLedger.test.ts, which made batch runs flaky (EADDRINUSE
  // when the two files' servers overlapped in parallel workers).
  const TEST_PORT = 3087;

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
  async function sendAndSettle(sessionId: string): Promise<void> {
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
    });
    await Promise.race([turnEnded, new Promise((r) => setTimeout(r, 1500))]);
  }

  beforeEach(async () => {
    mockMaybeScheduleAutoResume.mockClear();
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

  afterEach(async () => {
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  it('SDK path: a rate_limit error RESULT calls the trigger with the session signal', async () => {
    const SESSION_ID = crypto.randomUUID();
    const notice = "You've hit your session limit · resets 5pm (Asia/Seoul)";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return {
        id: 'r1', sessionId: SESSION_ID, content: notice,
        done: true, isError: true, apiErrorCode: 'rate_limit',
      };
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);

    expect(mockMaybeScheduleAutoResume).toHaveBeenCalledWith({
      kind: 'session',
      provider: 'claude',
      projectSlug: 'mock-project-slug',
      workingDirectory: '/test/path',
      sessionId: SESSION_ID,
      noticeText: notice,
      errorKind: 'usage-limit',
    });
  });

  it('SDK path: an overloaded error RESULT calls the trigger with the TRANSIENT kind', async () => {
    const SESSION_ID = crypto.randomUUID();
    const notice = 'API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return {
        id: 'r1', sessionId: SESSION_ID, content: notice,
        done: true, isError: true, apiErrorCode: 'overloaded',
      };
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);

    expect(mockMaybeScheduleAutoResume).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'session', sessionId: SESSION_ID, errorKind: 'transient' }),
    );
  });

  it('SDK path: a non-rate_limit error result (billing_error) does NOT call the trigger (AC1)', async () => {
    const SESSION_ID = crypto.randomUUID();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      return {
        id: 'r1', sessionId: SESSION_ID, content: 'billing problem',
        done: true, isError: true, apiErrorCode: 'billing_error',
      };
    });

    await sendAndSettle(SESSION_ID);
    await new Promise((r) => setTimeout(r, 200));
    expect(mockMaybeScheduleAutoResume).not.toHaveBeenCalled();
  });

  it('CLI throw path: a RATE_LIMIT_EXCEEDED throw calls the trigger with the scraped sentence', async () => {
    const SESSION_ID = crypto.randomUUID();
    const scraped = "You've hit your weekly limit · resets 1am (Asia/Seoul)";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      throw Object.assign(new Error(scraped), { code: 'RATE_LIMIT_EXCEEDED' });
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);

    expect(mockMaybeScheduleAutoResume).toHaveBeenCalledWith({
      kind: 'session',
      provider: 'claude',
      projectSlug: 'mock-project-slug',
      workingDirectory: '/test/path',
      sessionId: SESSION_ID,
      noticeText: scraped,
      errorKind: 'usage-limit',
    });
  });

  it('CLI throw path: an "API Error: 529 Overloaded" scrape classifies as TRANSIENT', async () => {
    const SESSION_ID = crypto.randomUUID();
    const scraped529 = 'API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      throw Object.assign(new Error(scraped529), { code: 'RATE_LIMIT_EXCEEDED' });
    });

    await sendAndSettle(SESSION_ID);
    await waitFor(() => mockMaybeScheduleAutoResume.mock.calls.length === 1);

    expect(mockMaybeScheduleAutoResume).toHaveBeenCalledWith(
      expect.objectContaining({ noticeText: scraped529, errorKind: 'transient' }),
    );
  });

  it('CLI throw path: a non-rate-limit throw does NOT call the trigger', async () => {
    const SESSION_ID = crypto.randomUUID();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? SESSION_ID, {});
      throw Object.assign(new Error('spawn failed'), { code: 'UNKNOWN' });
    });

    await sendAndSettle(SESSION_ID);
    await new Promise((r) => setTimeout(r, 200));
    expect(mockMaybeScheduleAutoResume).not.toHaveBeenCalled();
  });

  it('a clean turn never calls the trigger', async () => {
    const SESSION_ID = crypto.randomUUID();
    await sendAndSettle(SESSION_ID);
    await new Promise((r) => setTimeout(r, 200));
    expect(mockMaybeScheduleAutoResume).not.toHaveBeenCalled();
  });
});
