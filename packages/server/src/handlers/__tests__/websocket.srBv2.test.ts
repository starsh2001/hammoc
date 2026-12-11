/**
 * SR-B v2 verdict fixes (Story 65.5) on the websocket entry points — harness of
 * websocket.sessionOwnership.test.ts:
 *  · #2  — a chain push / a person's chain:add into a project being relocated is refused
 *  · #11 — a file rewind occupies its conversation (turn funnel, drain, runner, relocation)
 *  · #13 — a steer the engine refused withdraws its interjection cause
 *  · #14 — removing / clearing a waiting item withdraws its cause
 *  · #15 — a person's chain:add refused by the cap never leaves a cause behind
 *  · #3 / verify 신규-1 — an SDK error result fails a drained item, a person's Stop does not
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import {
  claimRunnerTurn,
  finalizeStream,
  initializeWebSocket,
  isSessionFreeForRunner,
  isSessionStreaming,
  pushChainItems,
  getChainItems,
  removeChainItem,
  clearChain,
  rewindSessionFiles,
  getProjectRelocationActivity,
  stopSessionTurn,
} from '../websocket.js';
import { scriptRunnerHub } from '../../services/scriptRunnerHubService.js';
import { ChatService } from '../../services/chatService.js';
import { ERROR_CODES } from '@hammoc/shared';
import { relocationGate } from '../../services/projectRelocationGate.js';
import { projectService } from '../../services/projectService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rewindImpl: vi.fn() as any,
    chainMax: 2,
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

describe('SR-B v2 — queueing, interjection causes and file-rewind occupancy', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  let testPort = 0;
  let SESSION_ID: string;
  const RECORDED = { status: 'recorded' as const, steps: [{ path: 'main', seq: 0, record: 'interjected-step' as const }], holdRaisedWhileStopped: false };
  let record: MockInstance<typeof scriptRunnerHub.recordInterjection>;
  let drop: MockInstance<typeof scriptRunnerHub.dropInterjection>;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${testPort}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  /** A runner turn holds the session's stream, so queued items stay pending. */
  const runnerTurn = () => {
    const claimed = claimRunnerTurn(SESSION_ID, new AbortController())!;
    claimed.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
    return claimed;
  };

  beforeEach(async () => {
    SESSION_ID = crypto.randomUUID();
    mockState.sendImpl = vi.fn().mockResolvedValue({});
    mockState.steerImpl = vi.fn().mockResolvedValue(undefined);
    mockState.rewindImpl = vi.fn().mockResolvedValue({ canRewind: true, filesChanged: [] });
    mockState.chainMax = 2;
    record = vi.spyOn(scriptRunnerHub, 'recordInterjection').mockResolvedValue(RECORDED);
    drop = vi.spyOn(scriptRunnerHub, 'dropInterjection').mockImplementation(() => undefined);

    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, () => resolve());
    });
    testPort = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    record.mockRestore();
    drop.mockRestore();
    relocationGate.exit('srb-v2-move');
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  describe('#2 — queueing into a project being relocated', () => {
    it('the chain push refuses (nothing queued), and a person\'s chain:add is told the project is moving', { timeout: 20000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      relocationGate.enter({ relocationId: 'srb-v2-move', slugs: ['test-project'], paths: ['/test/path'] });
      expect(pushChainItems(SESSION_ID, ['machine item'], { workingDirectory: '/test/path' })).toEqual({ ok: false, kind: 'relocating' });
      expect(getChainItems(SESSION_ID)).toEqual([]);
      const error = new Promise<{ code: string }>((resolve) => clientSocket.on('error', resolve));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'person item', workingDirectory: '/test/path' });
      expect(await error).toMatchObject({ code: ERROR_CODES.PROJECT_RELOCATING });
      expect(getChainItems(SESSION_ID)).toEqual([]);
      // Another project's folder is not in the window.
      relocationGate.exit('srb-v2-move');
      expect(pushChainItems(SESSION_ID, ['after'], { workingDirectory: '/test/path' }).ok).toBe(true);
      stopSessionTurn(SESSION_ID);
    });
  });

  describe('#15 — a person\'s chain:add refused after (or instead of) its interjection record', () => {
    it('a full chain refuses BEFORE the record — the run is never stopped for it', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      expect(pushChainItems(SESSION_ID, ['a', 'b'], { workingDirectory: '/test/path', runnerTree: OWNER_INSTANCE_ID }).ok).toBe(true);
      const error = new Promise<{ code: string }>((resolve) => clientSocket.on('error', resolve));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'over the cap', workingDirectory: '/test/path' });
      expect(await error).toMatchObject({ code: ERROR_CODES.CHAIN_MAX_EXCEEDED });
      expect(record).not.toHaveBeenCalled();
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });

    it('a chain that filled while the record awaited withdraws the recorded cause', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      let finish!: () => void;
      record.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(RECORDED); }));
      const error = new Promise<{ code: string }>((resolve) => clientSocket.on('error', resolve));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'person item', workingDirectory: '/test/path' });
      expect(await waitFor(() => record.mock.calls.length === 1)).toBe(true);
      const causeId = record.mock.calls[0][1];
      expect(pushChainItems(SESSION_ID, ['a', 'b'], { workingDirectory: '/test/path', runnerTree: OWNER_INSTANCE_ID }).ok).toBe(true);
      finish();
      expect(await error).toMatchObject({ code: ERROR_CODES.CHAIN_MAX_EXCEEDED });
      expect(drop).toHaveBeenCalledWith(SESSION_ID, causeId);
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });
  });

  describe('#14 — removing or clearing a waiting item withdraws its cause', () => {
    it('remove and clear drop the causes of the waiting items they take out', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      expect(pushChainItems(SESSION_ID, ['a', 'b'], {
        workingDirectory: '/test/path',
        itemIds: ['srb-c1', 'srb-c2'],
        interjectionSource: { by: 'agent', via: 'queued', callerSessionId: 'other' },
      }).ok).toBe(true);
      await removeChainItem(SESSION_ID, 'srb-c1').failureRemoval;
      expect(drop).toHaveBeenCalledWith(SESSION_ID, 'srb-c1');
      await clearChain(SESSION_ID).failureClear;
      expect(drop).toHaveBeenCalledWith(SESSION_ID, 'srb-c2');
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });
  });

  describe('#13 — a steer the engine refused withdraws its cause', () => {
    it('steer-failed drops the recorded cause (the re-route records its own)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      mockState.steerImpl = vi.fn().mockRejectedValue(new Error('engine refused'));
      const steerId = crypto.randomUUID();
      const unavailable = new Promise<{ reason: string }>((resolve) => clientSocket.on('steer:unavailable', resolve));
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'not taken', steerId });
      expect(await unavailable).toMatchObject({ reason: 'steer-failed' });
      expect(record).toHaveBeenCalledWith(SESSION_ID, steerId, { by: 'person', via: 'direct' });
      expect(drop).toHaveBeenCalledWith(SESSION_ID, steerId);
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });
  });

  describe('#3 — a queued item whose turn ends in an SDK error result', () => {
    it('is not dropped as sent: it is kept as a failure before the next item runs', { timeout: 60000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const writes = vi.mocked(projectService.writeChainFailures);
      writes.mockClear();
      // A billing error is no limit — nothing else (auto-resume, fallback) picks it up.
      mockState.sendImpl = vi.fn(async (content: unknown) => (content === 'A'
        ? { done: true, isError: true, apiErrorCode: 'billing_error', content: 'billing' }
        : { done: true }));
      expect(pushChainItems(SESSION_ID, ['A', 'B'], { workingDirectory: '/test/path' }).ok).toBe(true);
      const sendsOf = (content: string) => mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).length;
      const filedA = () => writes.mock.calls.some(([, items]) => (items as Array<{ content: string; status: string }>).some((i) => i.content === 'A' && i.status === 'failed'));
      expect(await waitFor(filedA, 50000)).toBe(true);
      // Before: A went once, was removed as 'sent', and B ran at once. A billing error meets a
      // resend again, so it is not retried (RU-01.2.1 v2 #49 — Q42 ⓐ): one attempt, filed as failed.
      expect(sendsOf('A')).toBe(1);
      // RU-01.2.1 v2 #53 (owner answer Q48 ⓑ): the failure stops the chain — B waits for a
      // person to continue instead of running on A's missing result.
      await sleep(1500);
      expect(sendsOf('B')).toBe(0);
      clientSocket.emit('chain:resume', { sessionId: SESSION_ID });
      expect(await waitFor(() => sendsOf('B') === 1, 10000)).toBe(true);
    });

    it('a person\'s Stop is no failure: the stopped item (it used a tool) is not written back as a failed item (SR-B v2 verify 신규-1)', { timeout: 20000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const writes = vi.mocked(projectService.writeChainFailures);
      writes.mockClear();
      // The SDK ends an interrupted turn as an error result (error_during_execution).
      let interrupted!: () => void;
      const stopReached = new Promise<void>((resolve) => { interrupted = resolve; });
      mockState.interruptImpl = vi.fn(async () => { interrupted(); });
      mockState.sendImpl = vi.fn(async (content: unknown, callbacks: { onToolUse: (t: unknown) => void }) => {
        if (content !== 'A') return { done: true };
        callbacks.onToolUse({ id: 'tu-a', name: 'Bash', input: { command: 'ls' }, status: 'pending' });
        await stopReached;
        return { done: true, isError: true, content: 'interrupted' };
      });
      expect(pushChainItems(SESSION_ID, ['A'], { workingDirectory: '/test/path' }).ok).toBe(true);
      expect(await waitFor(() => isSessionStreaming(SESSION_ID) && mockState.sendImpl.mock.calls.length === 1, 8000)).toBe(true);
      await sleep(50);
      stopSessionTurn(SESSION_ID);
      expect(await waitFor(() => !isSessionStreaming(SESSION_ID), 8000)).toBe(true);
      await sleep(200);
      const wroteA = writes.mock.calls.some(([, items]) => (items as Array<{ content: string }>).some((i) => i.content === 'A'));
      // Before: the drain read the interrupt's error result as a failure and wrote A back.
      expect(wroteA).toBe(false);
      expect(getChainItems(SESSION_ID)).toEqual([]);
      mockState.interruptImpl = vi.fn().mockResolvedValue(undefined);
    });
  });

  describe('#11 — a file rewind occupies its conversation', () => {
    it('while it runs: no runner turn, no drained item, no second rewind, no new turn; counted by a relocation; the queue drains after', { timeout: 20000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      let finish!: () => void;
      mockState.rewindImpl = vi.fn(() => new Promise((resolve) => { finish = () => resolve({ canRewind: true, filesChanged: [] }); }));
      const rewinding = rewindSessionFiles({ sessionId: SESSION_ID, workingDirectory: '/test/path', messageUuid: 'm-1', dryRun: false });
      expect(await waitFor(() => mockState.rewindImpl.mock.calls.length === 1)).toBe(true);

      expect(isSessionFreeForRunner(SESSION_ID)).toBe(false);
      expect(getProjectRelocationActivity(encodeClaudeProjectSlug('/test/path')).activeTurns).toBe(1);
      expect(await rewindSessionFiles({ sessionId: SESSION_ID, workingDirectory: '/test/path', messageUuid: 'm-1', dryRun: true })).toEqual({ kind: 'rewinding' });

      // A queued item waits for the rewind.
      expect(pushChainItems(SESSION_ID, ['queued during rewind'], { workingDirectory: '/test/path' }).ok).toBe(true);
      await sleep(600);
      expect(mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'queued during rewind')).toHaveLength(0);

      // A person's send is refused by the turn funnel.
      const error = new Promise<{ message: string }>((resolve) => clientSocket.on('error', resolve));
      clientSocket.emit('chat:send', { content: 'during rewind', workingDirectory: '/test/path', sessionId: SESSION_ID, resume: true });
      expect((await error).message).toMatch(/rewindInProgress|being rewound/);
      expect(mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'during rewind')).toHaveLength(0);

      finish();
      expect(await rewinding).toMatchObject({ kind: 'done' });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'queued during rewind'), 8000)).toBe(true);
    });

    // RU-05.3 v2 #9: the SDK's real rewind answers no file stats — an apply that reports what it
    // put back (the MCP rewind tool) previews first, inside the same mark.
    it('previewFirst: dry-runs then applies under one mark and returns the preview; a refused preview applies nothing', async () => {
      const preview = { canRewind: true, filesChanged: ['/test/path/a.ts', '/test/path/b.ts'], insertions: 5, deletions: 2 };
      let finishApply!: () => void;
      mockState.rewindImpl = vi.fn((opts: { dryRun: boolean }) =>
        opts.dryRun ? Promise.resolve(preview) : new Promise((resolve) => { finishApply = () => resolve({ canRewind: true, skippedLinks: 0 }); }),
      );
      const rewinding = rewindSessionFiles({ sessionId: SESSION_ID, workingDirectory: '/test/path', messageUuid: 'm-1', dryRun: false, previewFirst: true });
      expect(await waitFor(() => mockState.rewindImpl.mock.calls.length === 2)).toBe(true);
      expect(mockState.rewindImpl.mock.calls.map((c: unknown[]) => (c[0] as { dryRun: boolean }).dryRun)).toEqual([true, false]);
      expect(await rewindSessionFiles({ sessionId: SESSION_ID, workingDirectory: '/test/path', messageUuid: 'm-1', dryRun: true })).toEqual({ kind: 'rewinding' });
      finishApply();
      expect(await rewinding).toEqual({ kind: 'done', result: { canRewind: true, skippedLinks: 0 }, preview });

      mockState.rewindImpl = vi.fn().mockResolvedValue({ canRewind: false, error: 'No file checkpoint found for this message.' });
      expect(await rewindSessionFiles({ sessionId: SESSION_ID, workingDirectory: '/test/path', messageUuid: 'm-1', dryRun: false, previewFirst: true })).toEqual({
        kind: 'done',
        result: { canRewind: false, error: 'No file checkpoint found for this message.' },
      });
      expect(mockState.rewindImpl).toHaveBeenCalledTimes(1);
    });
  });
});
