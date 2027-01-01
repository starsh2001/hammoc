/**
 * RU-08 v2 verify48 신규-A — which Codex model / effort a resumed turn runs on.
 *
 * #48 made a model-less Codex turn mean "the person picked Default": the engine re-asserts the
 * Codex config default and the record write erases the explicit pick. But a turn the server
 * opens on its own (a schedule, the limit auto-resume, a tool push, a drained queue item) is
 * model-less too — it ran on the config default and erased the person's pick. Now three
 * states, as on the Claude side (RU-01.2.1 v2 #58): a named value runs as named, an axis sent
 * at Default (modelDefault / effortDefault) stays empty, and an axis the turn says nothing
 * about takes the conversation's recorded pick. Harness as websocket.codexWriterLock.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { initializeWebSocket } from '../websocket.js';
import { sessionService } from '../../services/sessionService.js';

const { mockState, mockHandleFailedTurn } = vi.hoisted(() => ({
  mockState: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
  },
  mockHandleFailedTurn: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../services/engineFallbackService.js', () => ({
  engineFallbackService: {
    handleFailedTurn: (...args: unknown[]) => mockHandleFailedTurn(...args),
  },
}));

vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: {
    maybeScheduleAutoResume: vi.fn().mockResolvedValue({ outcome: 'disabled' }),
    noteTurnSuccess: vi.fn(),
    withdrawSessionAutoResume: vi.fn().mockResolvedValue(undefined),
  },
  classifyLimitNotice: () => 'usage-limit',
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
    stampSend: vi.fn().mockReturnValue(undefined),
    lastSent: vi.fn().mockReturnValue(undefined),
    socketEdition: vi.fn().mockReturnValue(undefined),
    forgetSocket: vi.fn(),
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
    sendMessageWithCallbacks() { return Promise.resolve({ done: true }); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
}));

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
}));

vi.mock('../../services/codexCliService.js', () => ({
  codexCliService: {
    getStatus: vi.fn().mockResolvedValue({
      cliInstalled: true,
      authenticated: true,
      pinnedVersion: '0.164.0',
      platformSupported: true,
      install: { phase: 'idle' },
    }),
    resolveCodexPath: vi.fn().mockReturnValue('C:\\mock\\codex.exe'),
    setRateLimitsBroadcast: vi.fn(),
  },
  codexHomeDir: () => '/mock/.codex',
}));

vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    sessionFileExists = vi.fn().mockReturnValue(true);
    getSessionIndexEntry = vi.fn().mockResolvedValue(null);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn().mockResolvedValue('codex');
    getCodexSessionSettings = vi.fn().mockResolvedValue(undefined);
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
  }
  // handleChatSend makes its own instance — every instance is the one the tests read.
  const shared = new MockSessionService();
  return { SessionService: function SharedSessionService() { return shared; }, sessionService: shared };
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
    getEffectiveProvider: vi.fn().mockResolvedValue('codex'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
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

const RECORD = {
  firstPrompt: 'p', messageCount: 2, created: '2026-12-09T00:00:00Z', modified: '2026-12-09T00:00:00Z',
  provider: 'codex' as const, codexModel: 'gpt-6.1-sol', codexEffort: 'high',
};

describe('RU-08 v2 verify48 신규-A: a Codex turn that says nothing runs on the recorded pick', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;

  beforeEach(async () => {
    vi.mocked(sessionService.getSessionIndexEntry).mockImplementation(async (_slug: string, id: string) => ({ sessionId: id, ...RECORD }) as never);
    vi.mocked(sessionService.upsertCodexSessionEntry).mockClear();
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    clientSocket = await new Promise<ClientSocket>((resolve) => {
      const socket = ioc(`http://localhost:${port}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  });

  afterEach(async () => {
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  /** One resumed Codex turn; the options the engine got and the record write's model / effort. */
  async function turn(payload: Record<string, unknown>, resume = true) {
    const sid = crypto.randomUUID();
    const seen: Array<{ model?: string; codexEffort?: string }> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, cb: any, o: { model?: string; codexEffort?: string }) => {
      seen.push({ model: o?.model, codexEffort: o?.codexEffort });
      cb.onSessionInit(sid, {});
      cb.onComplete({ id: 'm-1', sessionId: sid, content: 'done', lastMessage: 'done', done: true });
      return { done: true };
    });
    clientSocket.emit('chat:send', {
      content: 'go', workingDirectory: '/test/path', sessionId: sid, ...(resume ? { resume: true } : {}),
      codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access', ...payload,
    });
    const deadline = Date.now() + 8000;
    while (vi.mocked(sessionService.upsertCodexSessionEntry).mock.calls.length === 0) {
      if (Date.now() > deadline) throw new Error('no record write');
      await new Promise((r) => setTimeout(r, 25));
    }
    const write = vi.mocked(sessionService.upsertCodexSessionEntry).mock.calls[0];
    return { options: seen[0], recorded: { model: write[3], effort: write[4] } };
  }

  it('a turn that names neither axis (a schedule, auto-resume, tool push) runs on the pick and keeps it', async () => {
    const { options, recorded } = await turn({});
    expect(options).toEqual({ model: 'gpt-6.1-sol', codexEffort: 'high' });
    expect(recorded).toEqual({ model: 'gpt-6.1-sol', effort: 'high' });
  }, 20000);

  it('an axis sent at Default stays empty — the engine re-asserts the config default, the record is cleared', async () => {
    const { options, recorded } = await turn({ modelDefault: true, effortDefault: true });
    expect(options).toEqual({ model: undefined, codexEffort: undefined });
    expect(recorded).toEqual({ model: undefined, effort: undefined });
  }, 20000);

  it('each axis on its own: a named model runs as named, an unsaid level takes the pick', async () => {
    const { options, recorded } = await turn({ model: 'gpt-6-astra' });
    expect(options).toEqual({ model: 'gpt-6-astra', codexEffort: 'high' });
    expect(recorded).toEqual({ model: 'gpt-6-astra', effort: 'high' });
    vi.mocked(sessionService.upsertCodexSessionEntry).mockClear();
    const second = await turn({ effortDefault: true });
    expect(second.options).toEqual({ model: 'gpt-6.1-sol', codexEffort: undefined });
  }, 20000);
});
