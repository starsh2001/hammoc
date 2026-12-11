/**
 * RU-09.1.2 v2 #46 (owner answer Q45 ⓐ, 2026-11-24) on the websocket side: a turn parked on
 * a card waiting for a person's answer (a question, a plan approval) is told apart from a
 * generating turn, the session lists hear the mark come and go, and the confirmed delete's
 * stop — shared with the project delete — returns only once the stopped turn and its
 * permission-memory write have ended (or reports the turn that outlasted the wait). Both
 * engines. Harness of websocket.projectDelete.ru0911v2.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import {
  initializeWebSocket,
  isSessionStreaming,
  isSessionAwaitingAnswer,
  pushChainItems,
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

type CanUse = (tool: string, input: Record<string, unknown>, options: { toolUseID: string; signal: AbortSignal }) => Promise<unknown>;

describe.each(['claude', 'codex'] as const)('a turn waiting for an answer — %s (RU-09.1.2 v2 #46)', (provider) => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const PROJECT = '/test/path';
  let cards: Map<string, Promise<unknown>>;

  /**
   * 'ask' parks a question card, 'plan' a plan-approval card, 'gen' generates; each holds
   * until its interrupt arrives, then ends as an interrupted turn ends. 'stuck' never ends.
   */
  function turns() {
    const stops = new Map<string, () => void>();
    cards = new Map();
    mockState.interruptImpl = vi.fn(async () => { for (const stop of stops.values()) stop(); stops.clear(); });
    mockState.sendImpl = vi.fn(async (content: unknown, _cb: unknown, _opts: unknown, canUseTool: CanUse) => {
      const key = String(content);
      const signal = new AbortController().signal;
      if (key === 'ask') cards.set(key, canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: `q-${provider}`, signal }));
      if (key === 'plan') cards.set(key, canUseTool('ExitPlanMode', { plan: 'Do it' }, { toolUseID: `p-${provider}`, signal }));
      if (key === 'stuck') {
        cards.set(key, canUseTool('AskUserQuestion', { questions: [{ question: 'Stuck?' }] }, { toolUseID: `s-${provider}`, signal }));
        await new Promise<void>(() => {});
      }
      await new Promise<void>((resolve) => { stops.set(key, resolve); });
      return { done: true, isError: true, content: 'interrupted' };
    });
  }

  beforeEach(async () => {
    mockState.provider = provider;
    mockState.permissionWrite = vi.fn(async () => {});
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => { httpServer.listen(0, () => resolve()); });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => { ioServer.close(() => { httpServer.close(() => resolve()); }); });
  });

  it('tells a turn parked on a question or plan card from a generating one', { timeout: 20000 }, async () => {
    turns();
    const asking = crypto.randomUUID();
    const planning = crypto.randomUUID();
    const generating = crypto.randomUUID();
    pushChainItems(asking, ['ask'], { workingDirectory: PROJECT });
    pushChainItems(planning, ['plan'], { workingDirectory: PROJECT });
    pushChainItems(generating, ['gen'], { workingDirectory: PROJECT });
    expect(await waitFor(() => isSessionAwaitingAnswer(asking) && isSessionAwaitingAnswer(planning) && isSessionStreaming(generating), 8000)).toBe(true);
    // Before: the delete only asked isSessionStreaming, which is true for all three.
    expect(isSessionStreaming(asking)).toBe(true);
    expect(isSessionAwaitingAnswer(generating)).toBe(false);
    await stopConversationsAndAwaitTurnEnd([asking, planning, generating]);
  });

  it('sends the session lists the awaiting mark when the card parks and when the stop clears it', { timeout: 20000 }, async () => {
    turns();
    const events: Array<{ room: string; data: { sessionId: string; awaitingAnswer: boolean } }> = [];
    const realTo = ioServer.to.bind(ioServer);
    const spy = vi.spyOn(ioServer, 'to').mockImplementation(((room: string) => {
      const op = realTo(room);
      return {
        emit: (event: string, data: { sessionId: string; awaitingAnswer: boolean }) => {
          if (event === 'session:awaiting-change') events.push({ room, data });
          return op.emit(event as never, data as never);
        },
      };
    }) as never);
    const sessionId = crypto.randomUUID();
    pushChainItems(sessionId, ['ask'], { workingDirectory: PROJECT });
    expect(await waitFor(() => events.some((e) => e.data.sessionId === sessionId && e.data.awaitingAnswer), 8000)).toBe(true);
    expect(events[0].room).toBe('project:test-project');
    await stopConversationsAndAwaitTurnEnd([sessionId]);
    expect(events.filter((e) => e.data.sessionId === sessionId).map((e) => e.data.awaitingAnswer)).toEqual([true, false]);
    spy.mockRestore();
  });

  it('stops the waiting turn and returns once it and its permission write ended', { timeout: 20000 }, async () => {
    turns();
    const sessionId = crypto.randomUUID();
    pushChainItems(sessionId, ['ask'], { workingDirectory: PROJECT });
    expect(await waitFor(() => isSessionAwaitingAnswer(sessionId), 8000)).toBe(true);
    let finishWrite: (() => void) | undefined;
    mockState.permissionWrite = vi.fn(() => new Promise<void>((resolve) => { finishWrite = resolve; }));

    let returned = false;
    const stopping = stopConversationsAndAwaitTurnEnd([sessionId]).then((r) => { returned = true; return r; });
    // The stop starts in the call's synchronous step — the card is refused at once.
    await expect(cards.get('ask')).resolves.toMatchObject({ behavior: 'deny' });
    expect(await waitFor(() => !isSessionStreaming(sessionId), 8000)).toBe(true);
    if (provider === 'claude') {
      // The turn end's permission-memory write is waited out too.
      expect(await waitFor(() => finishWrite !== undefined, 8000)).toBe(true);
      await sleep(150);
      expect(returned).toBe(false);
      finishWrite!();
    }
    expect(await stopping).toEqual({ stoppedTurns: 1, unfinished: [] });
    expect(mockState.interruptImpl).toHaveBeenCalled();
  });

  it('reports a stopped turn that did not end within the wait', { timeout: 20000 }, async () => {
    turns();
    mockState.interruptImpl = vi.fn(async () => {});
    const sessionId = crypto.randomUUID();
    pushChainItems(sessionId, ['stuck'], { workingDirectory: PROJECT });
    expect(await waitFor(() => isSessionAwaitingAnswer(sessionId), 8000)).toBe(true);
    expect(await stopConversationsAndAwaitTurnEnd([sessionId], 200)).toEqual({ stoppedTurns: 1, unfinished: [sessionId] });
  });
});
