/**
 * Story 61.6: the conversation-flow cores the Hammoc MCP tools share with the chat screen —
 * a turn started in an existing conversation without a socket (idle → right away; busy or
 * run-held → refused synchronously so the caller queues), a steer recorded under another
 * AI's source (no interjectedTurn; the consent refusal before the engine), and a queued
 * item's model reaching its turn. Same harness as websocket.sessionOwnership.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import {
  claimRunnerTurn,
  finalizeStream,
  initializeWebSocket,
  isRunnerOwnTurnInFlight,
  isSessionStreaming,
  pushChainItems,
  startSessionTurn,
  steerSessionTurn,
  stopRunningStream,
} from '../websocket.js';
import { getTurnOutcome } from '../../utils/sessionTurnLedger.js';
import { scriptRunnerHub } from '../../services/scriptRunnerHubService.js';
import { ChatService } from '../../services/chatService.js';
import {
  sharedSessionOwnershipLedger,
  type SessionOwnerHooks,
} from '../../services/scriptRunner/sessionOwnership.js';

// Shared mock state
const { mockState, mockRegistryGet, mockSetCheckpointNotifier } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({}),
    steerImpl: vi.fn().mockResolvedValue(undefined),
    // Story BS-32: the engine's queued-steer count and dropped-steer box.
    interruptImpl: vi.fn().mockResolvedValue(undefined),
    queuedSteers: 0,
    dropped: [] as Array<{ id: string; content: string }>,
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
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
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
    getEffectivePreferences: vi.fn().mockResolvedValue({
      theme: 'dark',
      defaultModel: '',
      permissionMode: 'default',
      chatTimeoutMs: 300000,
    }),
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
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-project' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    checkBmadProject: vi.fn().mockResolvedValue(false),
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

const OWNER_INSTANCE_ID = 'inst-53-guard';
const OWNER_DISPLAY_NAME = 'guard-script #1';

function ownSession(sessionId: string, hooks?: Partial<SessionOwnerHooks>): void {
  sharedSessionOwnershipLedger.own(sessionId, {
    instanceId: OWNER_INSTANCE_ID,
    projectSlug: 'test-project',
    displayName: OWNER_DISPLAY_NAME,
    hooks: {
      pendingRequestId: () => undefined,
      ...hooks,
    },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

describe('Story 61.6 — conversation-flow cores (send without a socket, steer by another AI, queued model / effort)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const TEST_PORT = 3085;
  let SESSION_ID: string;
  const RECORDED = { status: 'recorded' as const, steps: [{ path: 'main', seq: 0, record: 'interjected-step' as const }], holdRaisedWhileStopped: false };
  let record: MockInstance<typeof scriptRunnerHub.recordInterjection>;
  const releases: Array<() => void> = [];
  const hangingSend = () =>
    vi.fn(() => new Promise((resolve) => { releases.push(() => resolve({})); }));

  beforeEach(async () => {
    SESSION_ID = crypto.randomUUID();
    mockState.sendImpl = vi.fn().mockResolvedValue({});
    mockState.steerImpl = vi.fn(async (_content: string, id?: string) => id);
    record = vi.spyOn(scriptRunnerHub, 'recordInterjection').mockResolvedValue(RECORDED);
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(TEST_PORT, () => resolve()));
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    await sleep(100);
    record.mockRestore();
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  const start = (data: Parameters<typeof startSessionTurn>[0]['data']) =>
    startSessionTurn({ sessionId: SESSION_ID, projectSlug: 'test-project', workingDirectory: '/test/path', data });

  it('an idle conversation gets a turn right away — resumed, with the picked model', async () => {
    expect(start({ content: 'from another AI', permissionMode: 'default', model: 'claude-picked', modelExplicit: true, effort: 'high', effortExplicit: true })).toEqual({ ok: true });
    expect(isSessionStreaming(SESSION_ID)).toBe(true);
    expect(await waitFor(() => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'from another AI'))).toBe(true);
    const call = mockState.sendImpl.mock.calls.find((c: unknown[]) => c[0] === 'from another AI')!;
    expect(call[2]).toMatchObject({ resume: SESSION_ID, model: 'claude-picked' });
    expect(await waitFor(() => !isSessionStreaming(SESSION_ID))).toBe(true);
  });

  it('a busy conversation is refused synchronously (the caller queues) — no second turn', async () => {
    mockState.sendImpl = hangingSend();
    expect(start({ content: 'first' })).toEqual({ ok: true });
    expect(start({ content: 'second' })).toEqual({ ok: false, kind: 'busy' });
    expect(await waitFor(() => mockState.sendImpl.mock.calls.length === 1)).toBe(true);
    await sleep(100);
    expect(mockState.sendImpl.mock.calls.map((c: unknown[]) => c[0])).toEqual(['first']);
  });

  it('a conversation a run holds is refused even when idle — its rules ride the queue path', async () => {
    ownSession(SESSION_ID);
    expect(start({ content: 'into the run' })).toEqual({ ok: false, kind: 'runner-held' });
    await sleep(100);
    expect(mockState.sendImpl).not.toHaveBeenCalled();
    expect(isSessionStreaming(SESSION_ID)).toBe(false);
  });

  it("another AI's steer into a runner turn is recorded under its source and leaves the turn the runner's", async () => {
    ownSession(SESSION_ID);
    const claimed = claimRunnerTurn(SESSION_ID, new AbortController())!;
    claimed.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
    const source = { by: 'agent' as const, via: 'direct' as const, callerSessionId: crypto.randomUUID() };
    const res = await steerSessionTurn(SESSION_ID, 'skip the tests', { source, requireConsent: true });
    expect(res.ok).toBe(true);
    expect(record).toHaveBeenCalledWith(SESSION_ID, expect.any(String), source, { requireConsent: true });
    expect(mockState.steerImpl).toHaveBeenCalledWith('skip the tests', expect.any(String));
    expect(claimed.stream.interjectedTurn).toBeUndefined();
    expect(isRunnerOwnTurnInFlight(SESSION_ID)).toBe(true);
    await finalizeStream(SESSION_ID, 'en', claimed.stream);
  });

  it('a steer that needs consent records nothing and never reaches the engine', async () => {
    ownSession(SESSION_ID);
    const claimed = claimRunnerTurn(SESSION_ID, new AbortController())!;
    claimed.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
    record.mockResolvedValue({ status: 'consent-required', steps: [], running: true } as never);
    const res = await steerSessionTurn(SESSION_ID, 'stop that', { source: { by: 'agent', via: 'direct', callerSessionId: 'x' }, requireConsent: true });
    expect(res).toEqual({ ok: false, reason: 'consent-required', label: OWNER_DISPLAY_NAME, running: true });
    expect(mockState.steerImpl).not.toHaveBeenCalled();
    await finalizeStream(SESSION_ID, 'en', claimed.stream);
  });

  it('a steer that answers an open Codex async question closes its card — any other steer leaves it open', async () => {
    const claimed = claimRunnerTurn(SESSION_ID, new AbortController())!;
    claimed.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
    const park = (id: string, question: string) => {
      const resolve = vi.fn();
      claimed.stream.pendingPermissions.set(id, {
        resolve,
        interactionType: 'question',
        toolName: 'AskUserQuestion',
        requestedAt: Date.now(),
        request: {
          id,
          sessionId: SESSION_ID,
          toolCall: { id, name: 'AskUserQuestion', input: { questions: [{ question, header: '', options: [] }], codexAsync: true } },
          requiresApproval: true,
        },
      } as never);
      return resolve;
    };
    const codename = park('q-codename', 'Which codename?');
    const color = park('q-color', 'Which color?');

    expect((await steerSessionTurn(SESSION_ID, 'unrelated note')).ok).toBe(true);
    expect(codename).not.toHaveBeenCalled();
    expect(claimed.stream.pendingPermissions.size).toBe(2);

    expect((await steerSessionTurn(SESSION_ID, 'Which codename? → alpha')).ok).toBe(true);
    // Settled empty: the steer already carried the answer, so the engine sends nothing more.
    expect(codename).toHaveBeenCalledWith({ approved: false });
    expect(color).not.toHaveBeenCalled();
    expect([...claimed.stream.pendingPermissions.keys()]).toEqual(['q-color']);
    expect(claimed.stream.buffer.some((e) => e.event === 'permission:resolved'
      && (e.data as { requestId: string; response: unknown }).requestId === 'q-codename'
      && (e.data as { response: unknown }).response === 'alpha')).toBe(true);
    claimed.stream.pendingPermissions.clear();
    await finalizeStream(SESSION_ID, 'en', claimed.stream);
  });

  it('a steer with no running turn says so (the caller queues)', async () => {
    expect(await steerSessionTurn(SESSION_ID, 'hello')).toEqual({ ok: false, reason: 'no-active-turn' });
    expect(record).not.toHaveBeenCalled();
  });

  it('a queued item carries the picked model to its turn', async () => {
    const res = pushChainItems(SESSION_ID, ['queued with a model'], {
      workingDirectory: '/test/path',
      permissionMode: 'default',
      turn: { model: 'claude-queued', modelExplicit: true, effort: 'low', effortExplicit: true },
    });
    expect(res).toMatchObject({ ok: true });
    expect(await waitFor(() => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'queued with a model'))).toBe(true);
    const call = mockState.sendImpl.mock.calls.find((c: unknown[]) => c[0] === 'queued with a model')!;
    expect(call[2]).toMatchObject({ model: 'claude-queued' });
  });

  // RU-14.3 v2 #12: a runner resume turn's host stop takes the Stop path — on a live engine
  // an interrupt (the engine writes its partial answer and the interrupt line), never an
  // abort of the turn's own controller, which closed the engine before it wrote anything.
  it('stopping a claimed runner turn interrupts its live engine — viewers told, the ledger reads it as stopped', async () => {
    mockState.interruptImpl.mockClear();
    const turnAbort = new AbortController();
    const claimed = claimRunnerTurn(SESSION_ID, turnAbort)!;
    claimed.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
    const viewer = { emit: vi.fn() };
    claimed.stream.sockets.add(viewer as never);
    expect(stopRunningStream(claimed.stream)).toBe(true);
    expect(mockState.interruptImpl).toHaveBeenCalledTimes(1);
    expect(turnAbort.signal.aborted).toBe(false);
    expect(viewer.emit).toHaveBeenCalledWith('stream:detached', { sessionId: SESSION_ID, reason: 'user-abort' });
    expect(claimed.stream.userInterrupted).toBe(true);
    await finalizeStream(SESSION_ID, 'en', claimed.stream, { success: false, signal: turnAbort.signal });
    expect(getTurnOutcome(SESSION_ID)?.outcome).toBe('aborted');
    // A host stop that lands after the turn ended reaches nothing.
    expect(stopRunningStream(claimed.stream)).toBe(false);
  });

  it('stopping a claimed runner turn before its engine is up aborts the turn as a stop', async () => {
    const turnAbort = new AbortController();
    const claimed = claimRunnerTurn(SESSION_ID, turnAbort)!;
    expect(stopRunningStream(claimed.stream)).toBe(true);
    expect(turnAbort.signal.reason).toBe('user-abort');
    await finalizeStream(SESSION_ID, 'en', claimed.stream);
  });
});
