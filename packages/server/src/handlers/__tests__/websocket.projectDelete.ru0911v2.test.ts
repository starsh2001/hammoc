/**
 * RU-09.1.1 v2 #27·#30 (owner answer ⓐ, 2026-11-06) on the websocket side: a project delete
 * stops the conversations still answering in the project — the Stop route, their queued
 * messages dropped — and waits for those turns to end, their permission-memory write
 * included, before it goes on; another project's turn is left alone. Harness of
 * websocket.srBv2.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import {
  initializeWebSocket,
  isSessionStreaming,
  pushChainItems,
  getChainItems,
  stopProjectConversations,
} from '../websocket.js';

const { mockState, mockRegistryGet, mockSetCheckpointNotifier } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({}),
    steerImpl: vi.fn().mockResolvedValue(undefined),
    interruptImpl: vi.fn().mockResolvedValue(undefined),
    queuedSteers: 0,
    dropped: [] as Array<{ id: string; content: string }>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rewindImpl: vi.fn() as any,
    chainMax: 5,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    permissionWrite: vi.fn(async (..._args: unknown[]) => {}) as any,
  };
  return { mockState, mockRegistryGet: vi.fn(), mockSetCheckpointNotifier: vi.fn() };
});

// Story 53.2: the display-name ladder's registry rung + the checkpoint state
// notifier are mocked at their module seams — the registry must not touch
// disk here, and the notifier capture lets the suite drive the registered
// dashboard trigger directly.
vi.mock('../../services/scriptRunner/scriptRunnerRegistry.js', () => ({
  sharedScriptRunnerRegistry: {
    get: (...args: unknown[]) => mockRegistryGet(...args),
    list: vi.fn(() => []),
  },
}));
vi.mock('../../services/scriptRunner/checkpointStore.js', () => ({
  setCheckpointStateNotifier: mockSetCheckpointNotifier,
}));

// Keep the REAL fs underneath (i18n.ts loads locale JSONs with readFileSync at
// module init — this suite asserts the interpolated denial messages), only
// stubbing the two calls the chain-test harness stubs.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn().mockReturnValue(true), mkdirSync: vi.fn() };
});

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
    steer(...args: unknown[]) { return mockState.steerImpl(...args); }
    interrupt() { return mockState.interruptImpl(); }
    queuedSteerCount() { return mockState.queuedSteers; }
    takeDroppedSteers() { return mockState.dropped.splice(0); }
    rewindFiles(...args: unknown[]) { return mockState.rewindImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return 'default'; }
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
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    getSessionProvider = vi.fn().mockResolvedValue('claude');
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn(async () => ({
      theme: 'dark',
      defaultModel: '',
      permissionMode: 'default',
      chatTimeoutMs: 300000,
      chainMaxItems: mockState.chainMax,
    })),
    getTerminalEnabled: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock('../../config/index.js', () => ({
  config: {
    chat: { timeoutMs: 300000 },
    websocket: {
      cors: {
        origin: 'http://localhost:5173',
        methods: ['GET', 'POST'],
        credentials: true,
      },
    },
    telegram: { botToken: '', chatId: '', enabled: false },
    terminal: { enabled: true, shellTimeout: 30000, maxSessions: 10 },
  },
}));

vi.mock('../../services/notificationService.js', () => ({
  notificationService: {
    notifyInputRequired: vi.fn().mockResolvedValue(undefined),
    notifyComplete: vi.fn().mockResolvedValue(undefined),
    notifyError: vi.fn().mockResolvedValue(undefined),
  },
  formatAskQuestionPrompt: vi.fn(),
}));

vi.mock('../../utils/snippetResolver.js', () => ({
  isSnippetRef: vi.fn().mockReturnValue(false),
  resolveSnippet: vi.fn(),
  SnippetError: class SnippetError extends Error {
    constructor(public code: string, message: string) {
      super(message);
      this.name = 'SnippetError';
    }
  },
}));

vi.mock('../../utils/networkUtils.js', () => ({
  isLocalIP: vi.fn().mockReturnValue(true),
  extractClientIP: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('../../utils/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/errors.js')>()),
  parseSDKError: vi.fn().mockImplementation((err: unknown) => err),
  AbortedError: class AbortedError extends Error {
    constructor(message?: string) { super(message ?? 'Aborted'); this.name = 'AbortedError'; }
  },
  SDKErrorCode: { UNKNOWN: 'UNKNOWN', CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW', RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED' },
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
    createSession: vi.fn().mockReturnValue({ terminalId: 'term-1', shell: 'bash' }),
    getSession: vi.fn(),
    closeSession: vi.fn(),
    scheduleCleanup: vi.fn(),
    cancelCleanup: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    writeInput: vi.fn(),
    resize: vi.fn(),
  },
}));

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    setSessionUnread: vi.fn().mockResolvedValue(false),
    resolveProjectPath: vi.fn().mockResolvedValue('/mock/project/path'),
    // Unknown-project shape for any path resolution these flows touch; callers
    // skip silently on rejection.
    resolveOriginalPath: vi.fn().mockRejectedValue(new Error('Project not found')),
    findProjectByPath: vi.fn(async (p: string) => ({ projectSlug: p === '/other/path' ? 'other-project' : 'test-project' })),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    checkBmadProject: vi.fn().mockResolvedValue(false),
    updateSessionPermission: vi.fn((...args: unknown[]) => mockState.permissionWrite(...args)),
  },
}));

vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: {
    invalidate: vi.fn(),
    getProjectStatus: vi.fn().mockResolvedValue({
      projectSlug: 'test-project',
      activeSessionCount: 0,
      totalSessionCount: 0,
      queueStatus: 'idle',
      terminalCount: 0,
    }),
  },
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
  }),
}));


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

describe('stopProjectConversations (RU-09.1.1 v2 #27·#30)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const PROJECT = '/test/path';
  const OTHER = '/other/path';

  /** A turn that holds until its interrupt arrives, then ends as the SDK ends an interrupted turn. */
  function holdingTurns() {
    const stops = new Map<string, () => void>();
    mockState.interruptImpl = vi.fn(async () => { for (const stop of stops.values()) stop(); stops.clear(); });
    mockState.sendImpl = vi.fn(async (content: unknown) => {
      if (content === 'B' || content === 'later') return { done: true };
      await new Promise<void>((resolve) => { stops.set(String(content), resolve); });
      return { done: true, isError: true, content: 'interrupted' };
    });
  }

  beforeEach(async () => {
    mockState.permissionWrite = vi.fn(async () => {});
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => { httpServer.listen(0, () => resolve()); });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => { ioServer.close(() => { httpServer.close(() => resolve()); }); });
  });

  it("stops the project's running turn, drops its queued message, and returns once the turn and its permission write ended", { timeout: 20000 }, async () => {
    holdingTurns();
    const sessionId = crypto.randomUUID();
    expect(pushChainItems(sessionId, ['A', 'B'], { workingDirectory: PROJECT }).ok).toBe(true);
    expect(await waitFor(() => isSessionStreaming(sessionId) && mockState.sendImpl.mock.calls.length === 1, 8000)).toBe(true);
    let finishWrite!: () => void;
    let writeDone = false;
    mockState.permissionWrite = vi.fn(() => new Promise<void>((resolve) => {
      finishWrite = () => { writeDone = true; resolve(); };
    }));

    let returned = false;
    const stopping = stopProjectConversations('test-project').then((r) => { returned = true; return r; });
    expect(await waitFor(() => mockState.permissionWrite.mock.calls.length === 1, 8000)).toBe(true);
    expect(isSessionStreaming(sessionId)).toBe(false);
    await sleep(150);
    // Before: the delete went on while the turn-end write was still to land in the folder.
    expect(returned).toBe(false);
    finishWrite();
    expect(await stopping).toMatchObject({ stoppedTurns: 1 });
    expect(writeDone).toBe(true);
    expect(mockState.interruptImpl).toHaveBeenCalled();
    expect(getChainItems(sessionId)).toEqual([]);
    await sleep(600);
    expect(mockState.sendImpl.mock.calls.map((c: unknown[]) => c[0])).toEqual(['A']); // B never sent
  });

  it("leaves another project's turn running", { timeout: 20000 }, async () => {
    holdingTurns();
    const other = crypto.randomUUID();
    expect(pushChainItems(other, ['O'], { workingDirectory: OTHER }).ok).toBe(true);
    expect(await waitFor(() => isSessionStreaming(other), 8000)).toBe(true);
    expect(await stopProjectConversations('test-project')).toMatchObject({ stoppedTurns: 0 });
    expect(mockState.interruptImpl).not.toHaveBeenCalled();
    expect(isSessionStreaming(other)).toBe(true);
    await stopProjectConversations('other-project');
    expect(isSessionStreaming(other)).toBe(false);
  });
});
