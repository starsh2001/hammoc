/**
 * Story BS-53 on the websocket side: a safe-restart hold keeps queued items from draining,
 * the held items can be read out for the restart record, a release drains them again, the
 * next server puts a queue back with its continue turn first, and a turn stopped for the
 * restart keeps its queue. Harness of websocket.awaitingDelete.ru0912v2.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import {
  initializeWebSocket,
  isSessionStreaming,
  pushChainItems,
  setRestartHold,
  heldChainItemCount,
  takeHeldChainItems,
  restoreChainItemsAfterRestart,
  listTurnsForRestart,
  stopTurnForRestart,
  stopConversationsAndAwaitTurnEnd,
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
    provider: 'claude' as 'claude' | 'codex',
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

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    interrupt() { return mockState.interruptImpl(); }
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
    resolveCodexPath: vi.fn().mockReturnValue('/mock/codex'),
    setRateLimitsBroadcast: vi.fn(),
  },
  codexHomeDir: () => '/mock/.codex',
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
    getSessionProvider = vi.fn(async () => mockState.provider);
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getCodexSessionSettings = vi.fn().mockResolvedValue(undefined);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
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
    shouldNotify: vi.fn().mockReturnValue(false),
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
    getEffectiveProvider: vi.fn(async () => mockState.provider),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({ approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' }),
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


describe('safe restart — chain hold and restore (Story BS-53)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const PROJECT = '/test/path';
  let sent: string[];
  let release: Map<string, () => void>;

  beforeEach(async () => {
    mockState.provider = 'claude';
    sent = [];
    release = new Map();
    mockState.interruptImpl = vi.fn(async () => { for (const stop of release.values()) stop(); release.clear(); });
    mockState.sendImpl = vi.fn(async (content: unknown) => {
      const key = String(content);
      sent.push(key);
      if (key.startsWith('hold:')) await new Promise<void>((resolve) => { release.set(key, resolve); });
      return { done: true, content: 'ok' };
    });
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => { httpServer.listen(0, () => resolve()); });
  });

  afterEach(async () => {
    setRestartHold(false);
    for (const stop of release.values()) stop();
    await new Promise<void>((resolve) => { ioServer.close(() => { httpServer.close(() => resolve()); }); });
  });

  it('holds queued items, hands them out for the record, and drains them again on release', { timeout: 20000 }, async () => {
    const sessionId = crypto.randomUUID();
    setRestartHold(true);
    pushChainItems(sessionId, ['first', 'second'], { workingDirectory: PROJECT });
    await sleep(1500);
    expect(sent).toEqual([]);
    expect(heldChainItemCount()).toBeGreaterThanOrEqual(2);
    const taken = takeHeldChainItems().find((q) => q.sessionId === sessionId);
    expect(taken?.items.map((i) => i.content)).toEqual(['first', 'second']);
    // A read: the queue still holds them.
    expect(takeHeldChainItems().find((q) => q.sessionId === sessionId)?.items).toHaveLength(2);

    setRestartHold(false);
    expect(await waitFor(() => sent.length === 2, 8000)).toBe(true);
    expect(sent).toEqual(['first', 'second']);
  });

  it('puts a queue back with the continue turn first, ahead of what was queued since', { timeout: 40000 }, async () => {
    const sessionId = crypto.randomUUID();
    setRestartHold(true);
    pushChainItems(sessionId, ['carried'], { workingDirectory: PROJECT });
    const carried = takeHeldChainItems().find((q) => q.sessionId === sessionId)!.items;
    // The "next server": the queue starts over (here: emptied by a stop) and gets them back.
    await stopConversationsAndAwaitTurnEnd([sessionId]);
    expect(takeHeldChainItems().find((q) => q.sessionId === sessionId)).toBeUndefined();
    pushChainItems(sessionId, ['queued-after-boot'], { workingDirectory: PROJECT });
    restoreChainItemsAfterRestart(sessionId, { continuation: { content: 'continue', workingDirectory: PROJECT }, items: carried });
    setRestartHold(false);
    expect(await waitFor(() => sent.length === 3, 25000)).toBe(true);
    expect(sent).toEqual(['continue', 'carried', 'queued-after-boot']);
  });

  it('lists the running turn and stops it without clearing its queue', { timeout: 20000 }, async () => {
    const sessionId = crypto.randomUUID();
    pushChainItems(sessionId, ['hold:one', 'after'], { workingDirectory: PROJECT });
    expect(await waitFor(() => isSessionStreaming(sessionId) && sent.length === 1, 8000)).toBe(true);
    setRestartHold(true);
    const listed = listTurnsForRestart().find((t) => t.sessionId === sessionId);
    expect(listed).toMatchObject({ awaitingAnswer: false, runnerHeld: false });

    expect(stopTurnForRestart(sessionId)).toBe(true);
    expect(await waitFor(() => !isSessionStreaming(sessionId), 8000)).toBe(true);
    expect(takeHeldChainItems().find((q) => q.sessionId === sessionId)?.items.map((i) => i.content)).toEqual(['after']);
    expect(sent).toEqual(['hold:one']);
  });
});
