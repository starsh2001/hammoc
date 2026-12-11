/**
 * Story 53.1 — contract-⑥ entry-boundary wiring suite (WS entry points).
 *
 * Covers the runner-ownership judgment wired into the real handlers:
 *  · chat:send  — denial with the owner identity, before any stream exists
 *  · chat:steer — denial (error + steer:unavailable 'runner-locked') and the
 *    targeted-pause steering exception passing THROUGH the judgment (contract ①)
 *  · chain drain — an ownership denial PARKS the item (SR-B #2 refinement of
 *    SM Decision 3: a runner hold is a WAIT, not a failure) and the ledger
 *    release re-arms the drain; every other denial still rides the retry →
 *    persist-failure ladder
 *  · permission:respond — contract ③: only the response matching the owner's
 *    pending requestId passes the gate; unowned sessions pass unconditionally
 *  · turn observation (AC4-⑴ server half) — a real active stream registers as
 *    an in-flight turn on the SHARED ownership ledger and settles at turn end,
 *    which is exactly the window the runner's unowned-load wait consumes.
 *
 * Fake owners are registered on the module-shared ledger (the production
 * shape) and released in afterEach so nothing leaks across tests/suites.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import {
  claimRunnerTurn,
  createHeadlessStream,
  finalizeStream,
  holdRunnerTurn,
  initializeWebSocket,
  isRunnerOwnTurnInFlight,
  isSessionFreeForRunner,
  isSessionStreaming,
  pushChainItems,
  recordQueuedInterjections,
  reportDroppedSteers,
  spawnSessionTurn,
  getActiveStreamStartTimes,
  stopSessionTurn,
} from '../websocket.js';
import { scriptRunnerHub } from '../../services/scriptRunnerHubService.js';
import { ChatService } from '../../services/chatService.js';
import { ERROR_CODES } from '@hammoc/shared';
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

describe('WebSocket session-ownership boundary (Story 53.1)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  let testPort = 0;
  let SESSION_ID: string;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${testPort}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  beforeEach(async () => {
    SESSION_ID = crypto.randomUUID();
    mockState.sendImpl = vi.fn().mockResolvedValue({});
    mockState.steerImpl = vi.fn().mockResolvedValue(undefined);
    mockState.interruptImpl = vi.fn().mockResolvedValue(undefined);
    mockState.queuedSteers = 0;
    mockState.dropped = [];

    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      // Port 0: the OS picks a free port, so parallel test files never collide.
      httpServer.listen(0, () => resolve());
    });
    testPort = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    // Shared-ledger hygiene: drop every fake owner this suite registered.
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  describe('chat:send — a person is never locked out (ISSUE-161)', () => {
    it("a person's send on a runner-owned session runs", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      const errors: Array<{ message: string }> = [];
      clientSocket.on('error', (data) => errors.push(data));
      clientSocket.emit('chat:send', { content: 'my own turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'my own turn'))).toBe(true);
      // (The stub engine's empty result raises its own turn errors — none of
      // them is an ownership refusal.)
      expect(errors.some((e) => e.message.includes(OWNER_DISPLAY_NAME))).toBe(false);
    });

    it('editing a message into a new branch stays refused while a runner owns the session', async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (data) => resolve(data));
      });
      clientSocket.emit('chat:send', {
        content: 'edited',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
        resume: true,
        resumeSessionAt: 'assistant-uuid-1',
      });
      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      expect(error.message).toContain(OWNER_DISPLAY_NAME);
      await sleep(150);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });
  });

  describe('chat:steer', () => {
    it("a person's steer into their own turn on a runner-owned session reaches the engine", async () => {
      let releaseTurn!: () => void;
      mockState.sendImpl = vi.fn(() => new Promise((resolve) => { releaseTurn = () => resolve({}); }));
      mockState.steerImpl = vi.fn(async (_content: string, id?: string) => id);
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);
      const steered = new Promise<unknown>((resolve) => clientSocket.on('user:steered', resolve));
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'more', steerId: crypto.randomUUID() });
      await steered;
      expect(mockState.steerImpl).toHaveBeenCalledWith('more', expect.any(String));
      releaseTurn();
    });

    it('correlates concurrent engine rejection replies with each original steer id', async () => {
      let releaseTurn!: () => void;
      const rejections = new Map<string, (error: Error) => void>();
      mockState.sendImpl = vi.fn(() => new Promise((resolve) => { releaseTurn = () => resolve({}); }));
      mockState.steerImpl = vi.fn((_content: string, id: string) => new Promise((_resolve, reject) => {
        rejections.set(id, reject);
      }));
      clientSocket = await connectClient();
      const unavailable: Array<{ sessionId: string; reason: string; steerId?: string }> = [];
      clientSocket.on('steer:unavailable', (data) => unavailable.push(data));
      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);

      try {
        const firstId = crypto.randomUUID();
        const secondId = crypto.randomUUID();
        clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'A', steerId: firstId });
        clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'B', steerId: secondId });
        expect(await waitFor(() => rejections.size === 2)).toBe(true);
        rejections.get(secondId)!(new Error('second steer rejected'));
        rejections.get(firstId)!(new Error('first steer rejected'));
        expect(await waitFor(() => unavailable.length === 2)).toBe(true);

        expect(unavailable).toEqual([
          { sessionId: SESSION_ID, reason: 'steer-failed', steerId: secondId },
          { sessionId: SESSION_ID, reason: 'steer-failed', steerId: firstId },
        ]);
      } finally {
        releaseTurn();
      }
    });

    it('Story BS-26 — a steer the engine rejects because its turn already sealed falls back via steer:unavailable, even while the stream still reads as running', async () => {
      // The gap this closes: the engine decided the turn is over (and sealed its
      // window) but chat:send's finally — which flips the stream off 'running' —
      // has not run yet (it can sit in a background wait for minutes).
      let releaseTurn!: () => void;
      mockState.sendImpl = vi.fn(() => new Promise((resolve) => { releaseTurn = () => resolve({}); }));
      mockState.steerImpl = vi.fn().mockRejectedValue(new Error('steer: no turn in flight (acceptance window sealed)'));
      clientSocket = await connectClient();
      const steered: unknown[] = [];
      clientSocket.on('user:steered', (data) => steered.push(data));

      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);

      const unavailablePromise = new Promise<{ sessionId: string; reason: string }>((resolve) => {
        clientSocket.on('steer:unavailable', (data) => resolve(data));
      });
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'late steer' });

      const unavailable = await unavailablePromise;
      // Story BS-32: the engine also receives the client's steer id (none sent here).
      expect(mockState.steerImpl).toHaveBeenCalledWith('late steer', undefined);
      expect(unavailable).toEqual({ sessionId: SESSION_ID, reason: 'steer-failed' });
      expect(steered).toHaveLength(0);
      releaseTurn();
    });

    it('Story BS-32 — the client steer id reaches the engine and rides user:steered as the id the engine planted', async () => {
      const STEER_ID = crypto.randomUUID();
      let releaseTurn!: () => void;
      mockState.sendImpl = vi.fn(() => new Promise((resolve) => { releaseTurn = () => resolve({}); }));
      mockState.steerImpl = vi.fn(async (_content: string, id?: string) => id);
      clientSocket = await connectClient();
      const steered = new Promise<{ steerId?: string }>((resolve) => clientSocket.on('user:steered', resolve));

      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'mine', steerId: STEER_ID });

      expect((await steered).steerId).toBe(STEER_ID);
      expect(mockState.steerImpl).toHaveBeenCalledWith('mine', STEER_ID);
      releaseTurn();
    });

    it('Story BS-32 — a stop with a queued steer skips the interrupt for the hard stop, and steer:dropped precedes the turn-end messages', async () => {
      const STEER_ID = crypto.randomUUID();
      let turnSignal: AbortSignal | undefined;
      // The engine's turn ends only when the hard stop reaches it.
      mockState.sendImpl = vi.fn((_content: unknown, _callbacks: unknown, options: { abortController?: AbortController }) => {
        turnSignal = options?.abortController?.signal;
        return new Promise((resolve) => {
          turnSignal?.addEventListener('abort', () => {
            mockState.dropped = [{ id: STEER_ID, content: 'stop me' }];
            resolve({});
          });
        });
      });
      clientSocket = await connectClient();
      const order: string[] = [];
      let droppedPayload: unknown;
      clientSocket.onAny((event: string, data: unknown) => {
        order.push(event);
        if (event === 'steer:dropped') droppedPayload = data;
      });

      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);
      mockState.queuedSteers = 1;
      clientSocket.emit('chat:abort');

      // The turn-end messages follow the JSONL stability poll (~5s with no file here).
      expect(await waitFor(() => order.includes('stream:complete-messages'), 12_000)).toBe(true);
      expect(mockState.interruptImpl).not.toHaveBeenCalled();
      expect(turnSignal?.aborted).toBe(true);
      expect(turnSignal?.reason).toBe('user-abort');
      expect(droppedPayload).toEqual({ sessionId: SESSION_ID, steers: [{ id: STEER_ID, content: 'stop me' }] });
      expect(order.indexOf('steer:dropped')).toBeLessThan(order.indexOf('stream:complete-messages'));
    }, 15_000);

    it('Story BS-32 — a stop with no queued steer still interrupts and sends no steer:dropped', async () => {
      let releaseTurn!: () => void;
      mockState.sendImpl = vi.fn(() => new Promise((resolve) => { releaseTurn = () => resolve({}); }));
      mockState.interruptImpl = vi.fn(async () => { releaseTurn(); });
      clientSocket = await connectClient();
      const order: string[] = [];
      clientSocket.onAny((event: string) => order.push(event));

      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);
      clientSocket.emit('chat:abort');

      expect(await waitFor(() => order.includes('stream:complete-messages'), 12_000)).toBe(true);
      expect(mockState.interruptImpl).toHaveBeenCalledTimes(1);
      expect(order).not.toContain('steer:dropped');
    }, 15_000);
  });

  describe('chain drain (contract ⑥ #3 — SR-B #2 refinement: park + release re-arm)', () => {
    it('denied drains PARK as pending (no retry burn, no failure record, NO 1s polling) and deliver on ownership release', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      let chainUpdates = 0;
      clientSocket.on('chain:update', () => { chainUpdates++; });

      // Story 59.4: only the holding tree's OWN input parks.
      const res = pushChainItems(SESSION_ID, ['locked drain item'], { workingDirectory: '/test/path', runnerTree: OWNER_INSTANCE_ID });
      expect(res).toEqual({ ok: true, chainLength: 1 });

      // The first drain attempt fires at ~1s and PARKS: pre-refinement, the
      // retry ladder exhausted into a persisted failure within ~3s while the
      // hold was still on — a report died seconds after it arrived.
      await sleep(3500);
      const { projectService } = await import('../../services/projectService.js');
      expect(
        vi.mocked(projectService.writeChainFailures).mock.calls.some(([, items]) =>
          (items as Array<{ content: string }>).some((i) => i.content === 'locked drain item'),
        ),
      ).toBe(false);
      // The judgment sits BEFORE stream creation: the engine never saw the item.
      expect(mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'locked drain item')).toHaveLength(0);
      // 2nd verify 신규-4: the park is a WAIT, not a 1s poll — one attempt
      // total (push + sending + park broadcasts), not one per second.
      expect(chainUpdates).toBeLessThanOrEqual(3);

      // The ownership RELEASE is the wait's end — the ledger subscription
      // (wake signal ONE) re-arms the drain and the parked item delivers.
      // With the finally's poll gone, this subscription is what this pins.
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      const delivered = await waitFor(
        () => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'locked drain item'),
        12000,
      );
      expect(delivered).toBe(true);
    });

    it('release during the runner\'s own turn stream defers delivery to that stream\'s finalize (2nd verify #2 residue)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);

      // The runner's own headless turn stream is alive (the productEngine
      // shape) — instance shutdown pushes the report, THEN releases, and only
      // then does the runner turn's finally clean the stream up.
      const abort = new AbortController();
      createHeadlessStream(SESSION_ID, abort);
      const res = pushChainItems(SESSION_ID, ['report during run'], { workingDirectory: '/test/path', runnerTree: OWNER_INSTANCE_ID });
      expect(res.ok).toBe(true);

      // Release WHILE the stream is alive: wake signal ONE must skip (a drain
      // would collide with the running turn) — nothing delivers yet.
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      await sleep(1500);
      expect(mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'report during run')).toBe(false);

      // The runner stream's cleanup (finalizeStream) is wake signal TWO —
      // pre-fix this path scheduled nothing and the report parked forever.
      await finalizeStream(SESSION_ID);
      const delivered = await waitFor(
        () => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'report during run'),
        12000,
      );
      expect(delivered).toBe(true);
    });
  });

  describe('turn observation (AC4-⑴ server half)', () => {
    it('observes the real turn on the shared ledger and settles it at turn end', { timeout: 15000 }, async () => {
      let release!: (v: Record<string, never>) => void;
      mockState.sendImpl = vi.fn((content: unknown) => {
        if (content === 'long turn') return new Promise((resolve) => { release = resolve; });
        return Promise.resolve({});
      });

      clientSocket = await connectClient();
      clientSocket.emit('chat:send', {
        content: 'long turn',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });
      await sleep(200);

      // The running stream is registered as an in-flight turn under its REAL
      // session id on the SHARED ledger — the exact window the runner's
      // unowned-load path (hostRunner passLoadBoundary) waits on.
      expect(sharedSessionOwnershipLedger.inFlightTurns(SESSION_ID)).toBe(1);
      let idle = false;
      void sharedSessionOwnershipLedger.waitForIdle(SESSION_ID).then(() => { idle = true; });
      await sleep(100);
      expect(idle).toBe(false); // blocked while the real turn runs

      // A response to a request nothing parked is simply already settled —
      // ownership locks no answer (ISSUE-161).
      ownSession(SESSION_ID);
      const resolvedPromise = new Promise<{ requestId: string }>((resolve) => {
        clientSocket.on('permission:already-resolved', (data) => resolve(data));
      });
      clientSocket.emit('permission:respond', { requestId: 'req-none', approved: true });
      expect((await resolvedPromise).requestId).toBe('req-none');

      // Turn end settles the observation and unblocks waitForIdle.
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      release({});
      expect(await waitFor(() => sharedSessionOwnershipLedger.inFlightTurns(SESSION_ID) === 0, 10000)).toBe(true);
      expect(await waitFor(() => idle, 5000)).toBe(true);
    });
  });

  // ── ISSUE-161 stage 2: runner ↔ user turn ORDERING ──────────────────────
  describe('ISSUE-161 — runner/user turn ordering', () => {
    const sendsOf = (content: string) =>
      mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).length;

    it('a runner turn is steered like any other (Story 59.2) — the claim marks it, the steer reaches its engine', { timeout: 20000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = claimRunnerTurn(SESSION_ID, new AbortController());
      expect(claimed).not.toBeNull();
      expect(claimed!.stream.runnerTurn).toBe(true);
      claimed!.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
      mockState.steerImpl = vi.fn(async (_content: string, id?: string) => id);
      const steerId = crypto.randomUUID();
      const steered = new Promise<{ steerId?: string }>((resolve) => clientSocket.on('user:steered', resolve));
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'into the runner', steerId });
      expect((await steered).steerId).toBe(steerId);
      expect(mockState.steerImpl).toHaveBeenCalledWith('into the runner', steerId);
      await finalizeStream(SESSION_ID, 'en', claimed!.stream);
    });

    it("a queued turn waits for the runner's answer collection, then goes before the runner's next turn", { timeout: 40000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);

      const first = claimRunnerTurn(SESSION_ID, new AbortController())!;
      const release = holdRunnerTurn(SESSION_ID);
      expect(pushChainItems(SESSION_ID, ['queued turn'], { workingDirectory: '/test/path' }).ok).toBe(true);

      // The runner's turn ends — but its answer is not collected yet: the
      // queued turn must not start (it would be read as the runner's result).
      await finalizeStream(SESSION_ID, 'en', first.stream);
      await sleep(1500);
      expect(sendsOf('queued turn')).toBe(0);
      // …and the runner's NEXT turn may not jump the queue either.
      expect(isSessionFreeForRunner(SESSION_ID)).toBe(false);
      expect(claimRunnerTurn(SESSION_ID, new AbortController())).toBeNull();

      // Answer collected → the queued turn runs; once it is over the runner may go.
      release();
      expect(await waitFor(() => sendsOf('queued turn') === 1, 5000)).toBe(true);
      expect(await waitFor(() => isSessionFreeForRunner(SESSION_ID), 20000)).toBe(true);
    });

    it("a person's queued item runs on a runner-owned session; the run's own item ahead of it stays parked", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);

      expect(pushChainItems(SESSION_ID, ['machine report'], { workingDirectory: '/test/path', runnerTree: OWNER_INSTANCE_ID }).ok).toBe(true);
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'my queued turn', workingDirectory: '/test/path' });

      expect(await waitFor(() => sendsOf('my queued turn') === 1, 8000)).toBe(true);
      await sleep(1500);
      expect(sendsOf('machine report')).toBe(0);

      // The release lets the machine item through.
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      expect(await waitFor(() => sendsOf('machine report') === 1, 12000)).toBe(true);
    });

    it("a runner turn's error card comes back on a later join; the runner's next claim clears it", { timeout: 20000 }, async () => {
      const joinStatus = async (): Promise<Record<string, unknown>> => {
        const viewer = await connectClient();
        try {
          const status = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:status', resolve));
          viewer.emit('session:join', SESSION_ID);
          return await status;
        } finally {
          viewer.disconnect();
        }
      };
      const card = { subtype: 'error_api_rate_limit', result: "You've hit your session limit · resets 12am (Asia/Seoul)" };

      const first = claimRunnerTurn(SESSION_ID, new AbortController())!;
      first.emit('result:error', card);
      await finalizeStream(SESSION_ID, 'en', first.stream);
      expect(await joinStatus()).toMatchObject({ active: false, lastResultError: card });

      const next = claimRunnerTurn(SESSION_ID, new AbortController())!;
      await finalizeStream(SESSION_ID, 'en', next.stream);
      expect(await joinStatus()).not.toHaveProperty('lastResultError');
    });

    // RU-03.2.1 v2 verify23 #29: the screen read a conversation's owner only from its
    // session-list window (the newest sessions) — the join's answer now carries it.
    it('the join answer carries the runner owner — running and not running; null when unowned', { timeout: 20000 }, async () => {
      const joinStatus = async (): Promise<Record<string, unknown>> => {
        const viewer = await connectClient();
        try {
          const status = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:status', resolve));
          viewer.emit('session:join', SESSION_ID);
          return await status;
        } finally {
          viewer.disconnect();
        }
      };
      const owner = { instanceId: OWNER_INSTANCE_ID, displayName: OWNER_DISPLAY_NAME };

      expect(await joinStatus()).toMatchObject({ active: false, runnerOwner: null });

      ownSession(SESSION_ID);
      expect(await joinStatus()).toMatchObject({ active: false, runnerOwner: owner });

      const { stream } = createHeadlessStream(SESSION_ID, new AbortController());
      expect(await joinStatus()).toMatchObject({ active: true, runnerOwner: owner });
      // Just ended, still flushing: the third join answer.
      stream.status = 'completed';
      stream.buffer.push({ event: 'message:chunk', data: {}, ts: Date.now() });
      expect(await joinStatus()).toMatchObject({ active: true, runnerOwner: owner });
      stream.status = 'running';
      await finalizeStream(SESSION_ID, 'en', stream);
    });

    it("finalizing the runner's own stream never ends a stream that replaced it", { timeout: 20000 }, async () => {
      const runner = claimRunnerTurn(SESSION_ID, new AbortController())!;
      const replacement = createHeadlessStream(SESSION_ID, new AbortController());
      await finalizeStream(SESSION_ID, 'en', runner.stream);
      expect(runner.stream.status).toBe('completed');
      expect(isSessionStreaming(SESSION_ID)).toBe(true);
      await finalizeStream(SESSION_ID, 'en', replacement.stream);
      expect(isSessionStreaming(SESSION_ID)).toBe(false);
    });

    it("a card parked on the live stream is answerable on a runner-owned session (the user's own turn)", { timeout: 20000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const { stream } = createHeadlessStream(SESSION_ID, new AbortController());
      const resolve = vi.fn();
      stream.pendingPermissions.set('req-user', { resolve, interactionType: 'permission' } as never);
      // The runner itself waits on nothing — the hooks admit no response.
      ownSession(SESSION_ID);
      const errors: unknown[] = [];
      clientSocket.on('error', (data) => errors.push(data));

      clientSocket.emit('permission:respond', { requestId: 'req-user', approved: true });
      expect(await waitFor(() => resolve.mock.calls.length > 0)).toBe(true);
      expect(resolve).toHaveBeenCalledWith({ approved: true, response: undefined });
      expect(errors).toHaveLength(0);
      await finalizeStream(SESSION_ID, 'en', stream);
    });
  });

  // ── Story 59.2: a person's input into a held conversation is an interjection ──
  describe('Story 59.2 — interjections from the chat and chain paths', () => {
    const sendsOf = (content: string) =>
      mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).length;
    const RECORDED = { status: 'recorded' as const, steps: [{ path: 'main', seq: 0, record: 'interjected-step' as const }], holdRaisedWhileStopped: false };
    const FAILED = { status: 'write-failed' as const, failedRecord: 'interjected-step' as const };
    let record: MockInstance<typeof scriptRunnerHub.recordInterjection>;
    let drop: MockInstance<typeof scriptRunnerHub.dropInterjection>;
    beforeEach(() => {
      record = vi.spyOn(scriptRunnerHub, 'recordInterjection').mockResolvedValue(RECORDED);
      drop = vi.spyOn(scriptRunnerHub, 'dropInterjection').mockImplementation(() => undefined);
    });
    afterEach(() => {
      record.mockRestore();
      drop.mockRestore();
    });
    const runnerTurn = () => {
      const claimed = claimRunnerTurn(SESSION_ID, new AbortController())!;
      claimed.stream.chatService = new ChatService({ workingDirectory: '/test/path' } as never) as never;
      return claimed;
    };

    it("a steer into a runner turn is recorded BEFORE the engine gets it, and marks the turn as the person's for the MCP checks", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      const order: string[] = [];
      record.mockImplementation(async () => { order.push('record'); return RECORDED; });
      mockState.steerImpl = vi.fn(async (_content: string, id?: string) => { order.push('steer'); return id; });
      expect(isRunnerOwnTurnInFlight(SESSION_ID)).toBe(true);
      const steerId = crypto.randomUUID();
      const steered = new Promise<unknown>((resolve) => clientSocket.on('user:steered', resolve));
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'wrong, again', steerId });
      await steered;
      // Story 59.3: a steer is a person cutting in directly.
      expect(record).toHaveBeenCalledWith(SESSION_ID, steerId, { by: 'person', via: 'direct' });
      expect(order).toEqual(['record', 'steer']);
      expect(claimed.stream.runnerTurn).toBe(true);
      expect(claimed.stream.interjectedTurn).toBe(true);
      expect(isRunnerOwnTurnInFlight(SESSION_ID)).toBe(false);
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
      // A turn nobody steered into stays the runner's own.
      const next = runnerTurn();
      expect(isRunnerOwnTurnInFlight(SESSION_ID)).toBe(true);
      await finalizeStream(SESSION_ID, 'en', next.stream);
    });

    it('a runner turn a person steered into still refuses a live permission-mode change (hard constraint 1)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      claimed.stream.interjectedTurn = true;
      const setMode = vi.spyOn(claimed.stream.chatService!, 'setPermissionMode');
      clientSocket.emit('permission:mode-change', { mode: 'acceptEdits', projectSlug: 'test-project' });
      await sleep(300);
      expect(setMode).not.toHaveBeenCalled();
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });

    it('a steer whose record fails never reaches the engine — steer:unavailable interjection-unrecorded', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      const claimed = runnerTurn();
      record.mockResolvedValue(FAILED);
      const steerId = crypto.randomUUID();
      const unavailable = new Promise<{ reason: string; steerId?: string }>((resolve) => clientSocket.on('steer:unavailable', resolve));
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 'kept out', steerId });
      expect(await unavailable).toEqual({ sessionId: SESSION_ID, reason: 'interjection-unrecorded', steerId });
      expect(mockState.steerImpl).not.toHaveBeenCalled();
      expect(claimed.stream.interjectedTurn).toBeUndefined();
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });

    it('a conversation no run holds: steer, send and chain never call the hub', { timeout: 20000 }, async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = runnerTurn();
      mockState.steerImpl = vi.fn(async (_content: string, id?: string) => id);
      const steered = new Promise<unknown>((resolve) => clientSocket.on('user:steered', resolve));
      clientSocket.emit('chat:steer', { sessionId: SESSION_ID, content: 's', steerId: crypto.randomUUID() });
      await steered;
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'queued', workingDirectory: '/test/path' });
      expect(await waitFor(() => sendsOf('queued') === 1, 8000)).toBe(true);
      expect(record).not.toHaveBeenCalled();
    });

    it('a send into a held conversation is recorded — no hold needed (a paused step whose answer is undelivered)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('chat:send', { content: 'that was wrong', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => sendsOf('that was wrong') === 1)).toBe(true);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0][0]).toBe(SESSION_ID);
      expect(record.mock.calls[0][1]).toMatch(/^send-/);
      // Story 59.3: a send is queued behind the step.
      expect(record.mock.calls[0][2]).toEqual({ by: 'person', via: 'queued' });
    });

    it('a send waiting out a runner hold is recorded inside the wait and goes once the hold is released', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      const release = holdRunnerTurn(SESSION_ID);
      clientSocket.emit('chat:send', { content: 'after the hold', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => record.mock.calls.length === 1)).toBe(true);
      await sleep(300);
      expect(sendsOf('after the hold')).toBe(0);
      expect(isSessionFreeForRunner(SESSION_ID)).toBe(false);
      release();
      expect(await waitFor(() => sendsOf('after the hold') === 1)).toBe(true);
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('a send whose record fails is refused with INTERJECTION_UNRECORDED and its text handed back', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      record.mockResolvedValue(FAILED);
      clientSocket = await connectClient();
      const error = new Promise<{ code: string; restoreContent?: string; restoreSource?: string }>((resolve) => clientSocket.on('error', resolve));
      clientSocket.emit('chat:send', { content: 'keep me', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await error).toMatchObject({ code: ERROR_CODES.INTERJECTION_UNRECORDED, restoreContent: 'keep me', restoreSource: 'send' });
      await sleep(200);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
      expect(isSessionStreaming(SESSION_ID)).toBe(false);
    });

    it("a person's chain:add is recorded under its item id when queued AND again right before the drain hands it on", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'my correction', workingDirectory: '/test/path' });
      expect(await waitFor(() => sendsOf('my correction') === 1, 8000)).toBe(true);
      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls[0][1]).toMatch(/^chain-/);
      expect(record.mock.calls[1][1]).toBe(record.mock.calls[0][1]);
      // Story 59.3: both the queuing and the drain-time record are queued.
      expect(record.mock.calls.map((call) => call[2])).toEqual([{ by: 'person', via: 'queued' }, { by: 'person', via: 'queued' }]);
    });

    it('a push landing while chain:add awaits its record is kept (SR-B #3 — the array is read again after the await)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      let finish!: () => void;
      record.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(RECORDED); }));
      const updates: Array<{ items: Array<{ content: string }> }> = [];
      clientSocket.on('chain:update', (data) => updates.push(data));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'person item', workingDirectory: '/test/path' });
      expect(await waitFor(() => record.mock.calls.length === 1)).toBe(true);
      expect(pushChainItems(SESSION_ID, ['machine item'], { workingDirectory: '/test/path' }).ok).toBe(true);
      finish();
      expect(await waitFor(() => updates.some((u) => u.items.length === 2))).toBe(true);
      expect(updates.find((u) => u.items.length === 2)!.items.map((i) => i.content)).toEqual(['machine item', 'person item']);
      stopSessionTurn(SESSION_ID);
    });

    it('an item removed while chain:add awaits its record stays removed (the pre-await array is never written back)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const updates: Array<{ items: Array<{ id: string; content: string }> }> = [];
      clientSocket.on('chain:update', (data) => updates.push(data));
      expect(pushChainItems(SESSION_ID, ['machine item'], { workingDirectory: '/test/path' }).ok).toBe(true);
      expect(await waitFor(() => updates.some((u) => u.items.length === 1))).toBe(true);
      const machineId = updates.find((u) => u.items.length === 1)!.items[0].id;
      let finish!: () => void;
      record.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(RECORDED); }));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'person item', workingDirectory: '/test/path' });
      expect(await waitFor(() => record.mock.calls.length === 1)).toBe(true);
      clientSocket.emit('chain:remove', { sessionId: SESSION_ID, id: machineId });
      expect(await waitFor(() => updates.at(-1)?.items.length === 0)).toBe(true);
      const seen = updates.length;
      finish();
      expect(await waitFor(() => updates.length > seen)).toBe(true);
      expect(updates.slice(seen).every((u) => u.items.every((i) => i.content !== 'machine item'))).toBe(true);
      expect(updates[seen].items.map((i) => i.content)).toEqual(['person item']);
      stopSessionTurn(SESSION_ID);
    });

    it('a fork send from a held conversation is no interjection — its message lands in the new conversation', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('chat:send', { content: 'forked away', workingDirectory: '/test/path', sessionId: SESSION_ID, resume: true, forkSession: true });
      expect(await waitFor(() => sendsOf('forked away') === 1)).toBe(true);
      expect(record).not.toHaveBeenCalled();
    });

    it('a chain:add whose record fails queues nothing and hands the text back', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      record.mockResolvedValue(FAILED);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const error = new Promise<{ code: string; restoreContent?: string; restoreSource?: string }>((resolve) => clientSocket.on('error', resolve));
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'not queued', workingDirectory: '/test/path' });
      expect(await error).toMatchObject({ code: ERROR_CODES.INTERJECTION_UNRECORDED, restoreContent: 'not queued', restoreSource: 'chain' });
      await sleep(1500);
      expect(sendsOf('not queued')).toBe(0);
    });

    it('a drain-time record failure leaves the item failed (persisted), never sent', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      record.mockResolvedValueOnce(RECORDED).mockResolvedValueOnce(FAILED);
      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.writeChainFailures).mockClear();
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'judged at drain', workingDirectory: '/test/path' });
      expect(await waitFor(() => vi.mocked(projectService.writeChainFailures).mock.calls.length > 0, 8000)).toBe(true);
      const persisted = vi.mocked(projectService.writeChainFailures).mock.calls.at(-1)![1] as Array<{ content: string; status: string }>;
      expect(persisted.at(-1)).toMatchObject({ content: 'judged at drain', status: 'failed' });
      expect(sendsOf('judged at drain')).toBe(0);
    });

    it('a runner watch report a person registered is no interjection — never recorded, drained in turn', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      expect(pushChainItems(SESSION_ID, ['watch report'], { workingDirectory: '/test/path', personOrigin: true, bypassCap: true }).ok).toBe(true);
      expect(await waitFor(() => sendsOf('watch report') === 1, 8000)).toBe(true);
      expect(record).not.toHaveBeenCalled();
    });

    it('a question-card answer is no interjection', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const { stream } = claimRunnerTurn(SESSION_ID, new AbortController())!;
      const resolve = vi.fn();
      stream.pendingPermissions.set('req-q', { resolve, interactionType: 'question' } as never);
      clientSocket.emit('permission:respond', { requestId: 'req-q', approved: true, response: 'yes' });
      expect(await waitFor(() => resolve.mock.calls.length > 0)).toBe(true);
      expect(record).not.toHaveBeenCalled();
      await finalizeStream(SESSION_ID, 'en', stream);
    });

    it("steers the chat-turn path dropped leave the run's pause request (spawn leg) — on a held conversation", async () => {
      const STEER_ID = crypto.randomUUID();
      mockState.sendImpl = vi.fn((_c: unknown, _cb: unknown, options: { abortController?: AbortController }) => new Promise((resolve) => {
        options?.abortController?.signal.addEventListener('abort', () => {
          mockState.dropped = [{ id: STEER_ID, content: 'dropped' }];
          resolve({});
        });
      }));
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      const dropped = new Promise<unknown>((resolve) => clientSocket.on('steer:dropped', resolve));
      clientSocket.emit('chat:send', { content: 'a turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
      expect(await waitFor(() => mockState.sendImpl.mock.calls.length > 0)).toBe(true);
      mockState.queuedSteers = 1;
      clientSocket.emit('chat:abort');
      await dropped;
      expect(drop).toHaveBeenCalledWith(SESSION_ID, STEER_ID);
    }, 15_000);

    it("a resume leg's dropped steers go back to the sender as steer:dropped and leave the pause request", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      const claimed = claimRunnerTurn(SESSION_ID, new AbortController())!;
      claimed.stream.chatService = { takeDroppedSteers: () => [{ id: 's-1', content: 'too late' }] } as never;
      const dropped = new Promise<unknown>((resolve) => clientSocket.on('steer:dropped', resolve));
      reportDroppedSteers(claimed.stream);
      expect(await dropped).toEqual({ sessionId: SESSION_ID, steers: [{ id: 's-1', content: 'too late' }] });
      expect(drop).toHaveBeenCalledWith(SESSION_ID, 's-1');

      // Not held: the viewers still hear it, the hub does not.
      drop.mockClear();
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      claimed.stream.chatService = { takeDroppedSteers: () => [{ id: 's-2', content: 'x' }] } as never;
      reportDroppedSteers(claimed.stream);
      expect(drop).not.toHaveBeenCalled();
      await finalizeStream(SESSION_ID, 'en', claimed.stream);
    });
  });

  // ── Story 59.4: machine inputs follow the same interjection rule ──
  describe('Story 59.4 — machine inputs into a held conversation', () => {
    const sendsOf = (content: string) =>
      mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).length;
    const RECORDED = { status: 'recorded' as const, steps: [{ path: 'main', seq: 0, record: 'interjected-step' as const }], holdRaisedWhileStopped: false };
    const FAILED = { status: 'write-failed' as const, failedRecord: 'interjected-step' as const };
    const OTHER_TREE = 'inst-59-other-tree';
    const AGENT = { by: 'agent' as const, via: 'queued' as const, callerSessionId: 'caller-conv' };
    const SCHEDULE = { by: 'schedule' as const, via: 'queued' as const, promptHead: 'nightly' };
    let record: MockInstance<typeof scriptRunnerHub.recordInterjection>;
    let drop: MockInstance<typeof scriptRunnerHub.dropInterjection>;
    beforeEach(() => {
      record = vi.spyOn(scriptRunnerHub, 'recordInterjection').mockResolvedValue(RECORDED);
      drop = vi.spyOn(scriptRunnerHub, 'dropInterjection').mockImplementation(() => undefined);
    });
    afterEach(() => {
      record.mockRestore();
      drop.mockRestore();
    });
    const joined = async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
    };

    it("the run's own item waits for the release — and the runner never waits for it", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      await joined();
      expect(pushChainItems(SESSION_ID, ['own item'], { workingDirectory: '/test/path', runnerTree: OWNER_INSTANCE_ID, interjectionSource: AGENT }).ok).toBe(true);
      await sleep(1800);
      expect(sendsOf('own item')).toBe(0);
      expect(isSessionFreeForRunner(SESSION_ID)).toBe(true); // no self-deadlock
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      expect(await waitFor(() => sendsOf('own item') === 1, 8000)).toBe(true);
      expect(record).not.toHaveBeenCalled();
    });

    it("another conversation's AI takes its turn and is recorded again right before the drain (source agent)", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      await joined();
      expect(pushChainItems(SESSION_ID, ['agent item'], { workingDirectory: '/test/path', interjectionSource: AGENT, itemIds: ['chain-agent-1'] }).ok).toBe(true);
      // The runner's next turn yields to it, as to a person's item.
      expect(isSessionFreeForRunner(SESSION_ID)).toBe(false);
      expect(await waitFor(() => sendsOf('agent item') === 1, 8000)).toBe(true);
      expect(record).toHaveBeenCalledWith(SESSION_ID, 'chain-agent-1', AGENT);
    });

    // RU-01.2.1 v2 #20: while the drain waits on an item's interjection record the item
    // is already 'sending' with no stream of its own — a person's turn started meanwhile
    // is not that item's turn, and removing the item must not stop it.
    it("removing an item waiting on its record never stops a person's turn that started meanwhile", { timeout: 20000 }, async () => {
      let releaseRecord!: (v: typeof RECORDED) => void;
      record.mockImplementation(() => new Promise((resolve) => { releaseRecord = resolve; }));
      ownSession(SESSION_ID);
      await joined();
      expect(pushChainItems(SESSION_ID, ['waiting item'], { workingDirectory: '/test/path', interjectionSource: AGENT, itemIds: ['chain-ru20-1'] }).ok).toBe(true);
      expect(await waitFor(() => record.mock.calls.length === 1, 4000)).toBe(true);
      // The person's own turn takes the session while the record is pending.
      const { stream: personTurn } = createHeadlessStream(SESSION_ID, new AbortController(), 'test-slug');
      const { removeChainItem } = await import('../websocket.js');
      const removed = removeChainItem(SESSION_ID, 'chain-ru20-1');
      expect(removed.stoppedTurn).toBe(false);
      expect(personTurn.userInterrupted).toBeFalsy();
      expect(personTurn.abortController.signal.aborted).toBe(false);
      releaseRecord(RECORDED);
      await sleep(50);
      expect(sendsOf('waiting item')).toBe(0);
      await finalizeStream(SESSION_ID, 'en', personTurn);
    });

    it('a schedule firing is recorded the same way (source schedule)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      await joined();
      expect(pushChainItems(SESSION_ID, ['scheduled item'], { workingDirectory: '/test/path', interjectionSource: SCHEDULE }).ok).toBe(true);
      expect(await waitFor(() => sendsOf('scheduled item') === 1, 8000)).toBe(true);
      expect(record).toHaveBeenCalledWith(SESSION_ID, expect.any(String), SCHEDULE);
    });

    it("another tree's marked item is this tree's interjection — drained and recorded", { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      await joined();
      expect(pushChainItems(SESSION_ID, ['other tree item'], { workingDirectory: '/test/path', runnerTree: OTHER_TREE, interjectionSource: AGENT }).ok).toBe(true);
      expect(await waitFor(() => sendsOf('other tree item') === 1, 8000)).toBe(true);
      expect(record).toHaveBeenCalledWith(SESSION_ID, expect.any(String), AGENT);
    });

    it('an item queued before a run took the conversation is recorded at the drain', { timeout: 20000 }, async () => {
      await joined();
      const { stream } = createHeadlessStream(SESSION_ID, new AbortController()); // keeps the drain off
      expect(pushChainItems(SESSION_ID, ['early item'], { workingDirectory: '/test/path', interjectionSource: AGENT }).ok).toBe(true);
      ownSession(SESSION_ID);
      await finalizeStream(SESSION_ID, 'en', stream);
      expect(await waitFor(() => sendsOf('early item') === 1, 8000)).toBe(true);
      expect(record).toHaveBeenCalledWith(SESSION_ID, expect.any(String), AGENT);
    });

    it('a drain-time record failure keeps the machine item out (failed, persisted)', { timeout: 20000 }, async () => {
      ownSession(SESSION_ID);
      record.mockResolvedValue(FAILED);
      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.writeChainFailures).mockClear();
      await joined();
      expect(pushChainItems(SESSION_ID, ['unrecorded item'], { workingDirectory: '/test/path', interjectionSource: SCHEDULE }).ok).toBe(true);
      expect(await waitFor(() => vi.mocked(projectService.writeChainFailures).mock.calls.length > 0, 8000)).toBe(true);
      expect(sendsOf('unrecorded item')).toBe(0);
    });

    it("a runner spawn turn's snippet tail is pinned to the tree that takes the conversation and waits for its release", { timeout: 25000 }, async () => {
      const { isSnippetRef, resolveSnippet } = await import('../../utils/snippetResolver.js');
      vi.mocked(isSnippetRef).mockReturnValueOnce(true);
      vi.mocked(resolveSnippet).mockResolvedValueOnce(['first prompt', 'tail prompt']);
      let endTurn!: () => void;
      mockState.sendImpl = vi.fn((content: unknown) =>
        content === 'first prompt' ? new Promise((resolve) => { endTurn = () => resolve({}); }) : Promise.resolve({}));
      const before = new Set(getActiveStreamStartTimes().keys());
      const spawned = spawnSessionTurn({
        prompt: '%snip',
        workingDirectory: '/test/path',
        projectSlug: 'test-project',
        permissionMode: 'default',
        runnerTurn: true,
        forkIdTimeoutMs: 15000,
      });
      expect(await waitFor(() => sendsOf('first prompt') === 1)).toBe(true);
      const spawnedId = [...getActiveStreamStartTimes().keys()].find((k) => !before.has(k))!;
      ownSession(spawnedId); // the run takes the conversation once its id exists
      endTurn();
      await spawned.catch(() => undefined);
      // The turn's end re-arms the drain: the pinned tail parks while its run holds on.
      await finalizeStream(spawnedId);
      await sleep(2000);
      expect(sendsOf('tail prompt')).toBe(0);
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
      expect(await waitFor(() => sendsOf('tail prompt') === 1, 8000)).toBe(true);
      expect(record).not.toHaveBeenCalled();
    });
  });

  describe('Story 59.4 — recordQueuedInterjections', () => {
    it('a failed record withdraws the causes this call already wrote', async () => {
      ownSession(SESSION_ID);
      const record = vi.spyOn(scriptRunnerHub, 'recordInterjection')
        .mockResolvedValueOnce({ status: 'recorded', steps: [], holdRaisedWhileStopped: false })
        .mockResolvedValueOnce({ status: 'write-failed', failedRecord: 'interjected-step' });
      const drop = vi.spyOn(scriptRunnerHub, 'dropInterjection').mockImplementation(() => undefined);
      try {
        const source = { by: 'agent' as const, via: 'queued' as const, callerSessionId: 'c' };
        expect(await recordQueuedInterjections(SESSION_ID, ['a', 'b', 'c'], source)).toEqual({ ok: false });
        expect(record).toHaveBeenCalledTimes(2);
        expect(drop.mock.calls).toEqual([[SESSION_ID, 'a']]);
        // No step in progress (not an interjection) hands the items on.
        record.mockResolvedValue({ status: 'not-interjection' });
        expect(await recordQueuedInterjections(SESSION_ID, ['d'], source)).toEqual({ ok: true });
      } finally {
        record.mockRestore();
        drop.mockRestore();
      }
    });

    it('Story 60.2 — requireConsent reaches the hub on every cause and a refusal withdraws nothing', async () => {
      ownSession(SESSION_ID);
      const record = vi.spyOn(scriptRunnerHub, 'recordInterjection')
        .mockResolvedValueOnce({ status: 'not-interjection' })
        .mockResolvedValueOnce({ status: 'consent-required', steps: [], running: true });
      const drop = vi.spyOn(scriptRunnerHub, 'dropInterjection').mockImplementation(() => undefined);
      try {
        const source = { by: 'agent' as const, via: 'queued' as const, callerSessionId: 'c' };
        const result = await recordQueuedInterjections(SESSION_ID, ['a', 'b', 'c'], source, { requireConsent: true });
        expect(result).toMatchObject({ ok: false, consentRequired: { running: true } });
        expect(record.mock.calls.map((c) => c[3])).toEqual([{ requireConsent: true }, { requireConsent: true }]);
        // The first cause was no interjection — nothing to withdraw.
        expect(drop).not.toHaveBeenCalled();
      } finally {
        record.mockRestore();
        drop.mockRestore();
      }
    });
  });

  // ── Story 53.2: ownership-state surface (Task 2.1/2.2 + 3.3 registration) ──
  describe('session:ownership-change broadcast (Story 53.2)', () => {
    type OwnershipEvent = {
      sessionId: string;
      projectSlug: string;
      owner: { instanceId: string; displayName?: string } | null;
    };

    async function joinProjectRoom(socket: ClientSocket, projectSlug: string): Promise<void> {
      socket.emit('project:join', projectSlug);
      await sleep(80); // room join is synchronous server-side; allow transport round-trip
    }

    it('flows acquire and release into the owning project room ONLY (ladder rung 1: ledger displayName)', async () => {
      clientSocket = await connectClient();
      const otherClient = await connectClient();
      try {
        await joinProjectRoom(clientSocket, 'test-project');
        await joinProjectRoom(otherClient, 'other-project');

        const events: OwnershipEvent[] = [];
        const otherEvents: OwnershipEvent[] = [];
        clientSocket.on('session:ownership-change', (d: OwnershipEvent) => events.push(d));
        otherClient.on('session:ownership-change', (d: OwnershipEvent) => otherEvents.push(d));

        ownSession(SESSION_ID); // acquire (displayName carried by the ledger entry)
        sharedSessionOwnershipLedger.release(SESSION_ID); // individual hand-back

        expect(await waitFor(() => events.length === 2)).toBe(true);
        expect(events[0]).toEqual({
          sessionId: SESSION_ID,
          projectSlug: 'test-project',
          owner: { instanceId: OWNER_INSTANCE_ID, displayName: OWNER_DISPLAY_NAME },
        });
        expect(events[1]).toEqual({ sessionId: SESSION_ID, projectSlug: 'test-project', owner: null });
        await sleep(100);
        expect(otherEvents).toHaveLength(0); // scoped: the other project room saw nothing
      } finally {
        otherClient.disconnect();
      }
    });

    it('batch release (tree end) emits one event per released session', async () => {
      clientSocket = await connectClient();
      await joinProjectRoom(clientSocket, 'test-project');
      const releases: OwnershipEvent[] = [];
      clientSocket.on('session:ownership-change', (d: OwnershipEvent) => {
        if (d.owner === null) releases.push(d);
      });

      const secondSession = crypto.randomUUID();
      ownSession(SESSION_ID);
      ownSession(secondSession);
      sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);

      expect(await waitFor(() => releases.length === 2)).toBe(true);
      expect(releases.map((r) => r.sessionId).sort()).toEqual([SESSION_ID, secondSession].sort());
    });

    it('ladder rung 2: a missing ledger displayName resolves through the registry ROOT descriptor', async () => {
      mockRegistryGet.mockReturnValue({ descriptor: { displayName: 'root-script #7' } });
      clientSocket = await connectClient();
      await joinProjectRoom(clientSocket, 'test-project');
      const eventPromise = new Promise<OwnershipEvent>((resolve) => {
        clientSocket.on('session:ownership-change', (d: OwnershipEvent) => resolve(d));
      });

      // The child-acquired shape: root identity, no displayName in the entry.
      sharedSessionOwnershipLedger.own(SESSION_ID, {
        instanceId: OWNER_INSTANCE_ID,
        projectSlug: 'test-project',
        hooks: { pendingRequestId: () => undefined },
      });

      const event = await eventPromise;
      expect(event.owner).toEqual({ instanceId: OWNER_INSTANCE_ID, displayName: 'root-script #7' });
      expect(mockRegistryGet).toHaveBeenCalledWith('test-project', OWNER_INSTANCE_ID);
    });

    it('ladder rung 3: unresolvable display name is OMITTED (client falls back to instanceId)', async () => {
      mockRegistryGet.mockReturnValue(undefined);
      clientSocket = await connectClient();
      await joinProjectRoom(clientSocket, 'test-project');
      const eventPromise = new Promise<OwnershipEvent>((resolve) => {
        clientSocket.on('session:ownership-change', (d: OwnershipEvent) => resolve(d));
      });

      sharedSessionOwnershipLedger.own(SESSION_ID, {
        instanceId: OWNER_INSTANCE_ID,
        projectSlug: 'test-project',
        hooks: { pendingRequestId: () => undefined },
      });

      const event = await eventPromise;
      expect(event.owner).toEqual({ instanceId: OWNER_INSTANCE_ID });
    });

    // ── Story 54.3 Task 5: the hub list broadcast ──
    it('a state notification emits runner:instances-change to the project room only (54.3 Task 5.1)', async () => {
      clientSocket = await connectClient();
      await joinProjectRoom(clientSocket, 'test-project');
      const otherClient = await connectClient();
      try {
        await joinProjectRoom(otherClient, 'other-project');
        const mine: Array<{ projectSlug: string }> = [];
        const others: Array<{ projectSlug: string }> = [];
        clientSocket.on('runner:instances-change', (d: { projectSlug: string }) => mine.push(d));
        otherClient.on('runner:instances-change', (d: { projectSlug: string }) => others.push(d));

        const notifier = mockSetCheckpointNotifier.mock.calls[0][0] as (projectSlug: string) => void;
        notifier('test-project');

        expect(await waitFor(() => mine.length === 1)).toBe(true);
        expect(mine[0]).toEqual({ projectSlug: 'test-project' });
        await sleep(100);
        expect(mine).toHaveLength(1);
        expect(others).toHaveLength(0);
      } finally {
        otherClient.disconnect();
      }
    });

    it('the hub fires the same event for list changes outside the chokepoint (54.3 Task 5.2)', async () => {
      clientSocket = await connectClient();
      await joinProjectRoom(clientSocket, 'test-project');
      const events: Array<{ projectSlug: string }> = [];
      clientSocket.on('runner:instances-change', (d: { projectSlug: string }) => events.push(d));

      const { scriptRunnerHub } = await import('../../services/scriptRunnerHubService.js');
      scriptRunnerHub.notifyInstancesChange('test-project');

      expect(await waitFor(() => events.length === 1)).toBe(true);
      expect(events[0]).toEqual({ projectSlug: 'test-project' });
    });

    it('registers the checkpoint state notifier onto the debounced dashboard trigger (Task 3.3)', async () => {
      // initializeWebSocket wired the notifier once for the process (the
      // one-shot guard) — capture what it registered and drive it directly.
      expect(mockSetCheckpointNotifier).toHaveBeenCalled();
      const notifier = mockSetCheckpointNotifier.mock.calls[0][0] as (projectSlug: string) => void;

      const { dashboardService } = await import('../../services/dashboardService.js');
      vi.mocked(dashboardService.getProjectStatus).mockClear();
      notifier('test-project');
      // 300ms debounce → the dashboard status recompute fires for the project.
      expect(
        await waitFor(() =>
          vi.mocked(dashboardService.getProjectStatus).mock.calls.some((c) => c[0] === 'test-project'),
        ),
      ).toBe(true);
    });
  });
});
