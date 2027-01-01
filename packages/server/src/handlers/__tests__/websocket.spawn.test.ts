/**
 * Story 40.5 (Task 1): websocket-side spawn primitive + per-turn spawn budget.
 *
 * Harness mirrors websocket.chain.test.ts (mocked engine via chatService, real
 * initializeWebSocket on an ephemeral test port) with two additions: a fuller `fs` mock
 * (statSync so the turn-end JSONL-stability poll settles fast) and a mocked
 * sessionBufferManager (no real JSONL reload). Covers:
 *   · non-fork: immediate server-issued id, engine receives it as a CREATION option,
 *     stream keyed by the returned id, turn-end mirror runs updateSessionIndex
 *   · fork: dedicated temp key (mid-turn parent stream untouched), rekey polling resolves
 *     the SDK-assigned id, detached MCP token rebind (parent binding unharmed)
 *   · fork failure mapping: engine-error (settle-before-init) and id-timeout (honest report)
 * (Story 55.5: the per-turn spawn-budget and origin-park legs retired with the
 * hammoc_session_spawn tool — spawnSessionTurn itself survives for the prompt
 * scheduler and the runner product engine.)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import {
  initializeWebSocket,
  spawnSessionTurn,
  isSessionStreaming,
  pushChainItems,
  claimRunnerTurn,
  createRunnerCanUseTool,
  sessionHasPendingQuestion,
  stopSessionTurn,
  UNATTENDED_DENY_MESSAGE,
  RUN_LEVEL_DENY_MESSAGE,
  listPendingInteractions,
  buildDecisionList,
} from '../websocket.js';
import { RUNNER_SPAWN_TOOL_NAME, SESSION_START_TOOL_NAME } from '../../utils/mcpToolPolicy.js';
import { takeRunLevelGrant } from '../../utils/runLevelGrants.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import { notificationService } from '../../services/notificationService.js';
import { projectService } from '../../services/projectService.js';
import { engineFallbackService } from '../../services/engineFallbackService.js';
import { isSnippetRef, resolveSnippet } from '../../utils/snippetResolver.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Shared mock state
const { mockState } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    codexSendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    updateSessionIndexSpy: vi.fn().mockResolvedValue(undefined),
    // Story 44.2: codex record routing spies (spawn finally mirror)
    upsertCodexSpy: vi.fn().mockResolvedValue(undefined),
    updateCodexTurnEndSpy: vi.fn().mockResolvedValue(undefined),
    getCodexRolloutPathSpy: vi.fn().mockResolvedValue(null),
    // An existing Codex conversation's record (null = none — the claude world).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    codexRecord: null as any,
  };
  return { mockState };
});

// Fuller fs mock than the chain harness: statSync lets the turn-end file-stability poll
// stabilize in ~300ms instead of running to its 5s timeout on every completion.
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

// Real snippet resolution unless a test overrides it (verify6: a runner turn's snippet tail).
vi.mock('../../utils/snippetResolver.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../utils/snippetResolver.js')>();
  return { ...real, isSnippetRef: vi.fn(real.isSnippetRef), resolveSnippet: vi.fn(real.resolveSnippet) };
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

// Mock ChatService (the engine the factory returns for provider 'claude' / mode 'sdk')
vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    private mode: unknown;
    constructor(config?: { permissionMode?: unknown }) { this.mode = config?.permissionMode; }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode(mode: unknown) { this.mode = mode; }
    getPermissionMode() { return this.mode; }
  },
}));

// Story 44.2: codex engine mock (factory routes provider 'codex' here) + availability probe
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
    // Story 44.5: websocket init registers the pass-through usage broadcast
    setRateLimitsBroadcast: vi.fn(),
  },
}));

vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    // Resume ground-truth guard inputs (chat:send) — default: no record on disk.
    sessionFileExists = vi.fn().mockReturnValue(false);
    getSessionIndexEntry = vi.fn(async () => mockState.codexRecord);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn(async () => mockState.codexRecord?.provider ?? 'claude');
    getCodexSessionSettings = vi.fn(async () => mockState.codexRecord?.codexSettings);
    updateSessionIndex = (...args: unknown[]) => mockState.updateSessionIndexSpy(...args);
    upsertCodexSessionEntry = (...args: unknown[]) => mockState.upsertCodexSpy(...args);
    updateCodexSessionTurnEnd = (...args: unknown[]) => mockState.updateCodexTurnEndSpy(...args);
    getCodexRolloutPath = (...args: unknown[]) => mockState.getCodexRolloutPathSpy(...args);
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
    setSessionUnread: vi.fn().mockResolvedValue(false),
    moveSessionOrigin: vi.fn().mockResolvedValue(undefined),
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

describe('Story 40.5: spawnSessionTurn', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const TEST_PORT = 3096;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  /** Default engine: honor the supplied id (init under options.sessionId) and finish clean. */
  function honorSuppliedId() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId, {});
      return { done: true };
    });
  }

  async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  beforeEach(async () => {
    mockState.sendImpl = honorSuppliedId();
    mockState.codexSendImpl = vi.fn().mockResolvedValue({ done: true });
    mockState.updateSessionIndexSpy.mockClear();
    mockState.upsertCodexSpy.mockClear();
    mockState.updateCodexTurnEndSpy.mockClear();
    mockState.getCodexRolloutPathSpy.mockClear().mockResolvedValue(null);
    mockState.codexRecord = null;

    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterEach(async () => {
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  describe('non-fork spawn', () => {
    it('returns a server-issued UUID immediately, keyed to the running stream, and the engine receives it as a CREATION option', async () => {
      const res = await spawnSessionTurn({
        prompt: 'first prompt',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
      });
      expect(res.ok).toBe(true);
      const sessionId = (res as { ok: true; sessionId: string }).sessionId;
      expect(sessionId).toMatch(UUID_RE);
      // The stream is registered under the RETURNED id from the start (no rekey needed).
      expect(isSessionStreaming(sessionId)).toBe(true);
      // Story 66.4 (AC 8 ④): a new conversation — a join during its first turn is told "no history" at once.
      expect(sessionBufferManager.confirmNoHistory).toHaveBeenCalledWith(sessionId);

      // Detached turn completes → engine got the id as a creation option (not resume/fork).
      await waitFor(() => !isSessionStreaming(sessionId));
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
      const options = mockState.sendImpl.mock.calls[0][2] as Record<string, unknown>;
      expect(options.sessionId).toBe(sessionId);
      expect(options.resume).toBeUndefined();
      expect(options.forkSession).toBeUndefined();
      expect(mockState.sendImpl.mock.calls[0][0]).toBe('first prompt');
    });

    it('runs the turn-end mirror including updateSessionIndex (the step the drain finally lacks)', async () => {
      const res = await spawnSessionTurn({
        prompt: 'index me',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
      });
      const sessionId = (res as { ok: true; sessionId: string }).sessionId;
      // Scope the wait to THIS spawn's id — a prior test's detached completion may land
      // during this test and satisfy a bare call-count predicate.
      await waitFor(() =>
        mockState.updateSessionIndexSpy.mock.calls.some((c: unknown[]) => c[1] === sessionId),
      );
      expect(mockState.updateSessionIndexSpy).toHaveBeenCalledWith('test-slug', sessionId);
      expect(isSessionStreaming(sessionId)).toBe(false);
    });

  });

  // ── ISSUE-161: the caller holds the spawned turn ITSELF ─────────────────────
  describe('spawned turn handle (ISSUE-161)', () => {
    it("stop() ends only that turn — the session's queued items survive and run after it — and ended settles", { timeout: 20000 }, async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (content: unknown, callbacks: any, options: any) => {
        if (content !== 'runner turn') return { done: true };
        callbacks.onSessionInit(options.sessionId, {});
        await new Promise<void>((resolve) => options.abortController.signal.addEventListener('abort', () => resolve()));
        return { done: true };
      });
      const res = await spawnSessionTurn({
        prompt: 'runner turn',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
      });
      expect(res.ok).toBe(true);
      const { sessionId, turn } = res as Extract<typeof res, { ok: true }>;
      expect(pushChainItems(sessionId, ['queued after'], { workingDirectory: '/test/path' }).ok).toBe(true);

      await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
      turn.stop();
      await expect(turn.ended).resolves.toEqual({ unfinished: false });
      // The session-wide Stop would have cleared the chain; this stop did not.
      await waitFor(() => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'queued after'), 5000);
    });

    it("a Stop from the conversation is reported on the turn's end as stopped (2026-10-11)", { timeout: 20000 }, async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit(options.sessionId, {});
        await new Promise<void>((resolve) => options.abortController.signal.addEventListener('abort', () => resolve()));
        return { done: true };
      });
      const res = await spawnSessionTurn({
        prompt: 'stopped from the chat',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
      });
      const { sessionId, turn } = res as Extract<typeof res, { ok: true }>;
      await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
      // The chat Stop button's route (chat:abort) — also hammoc_session_stop's.
      expect(stopSessionTurn(sessionId).hadRunningStream).toBe(true);
      await expect(turn.ended).resolves.toEqual({ unfinished: false, stopped: true });
    });
  });

  // ── BS-46: an explicitly chosen Claude spawn stays Claude ────────────────────
  it('an explicit Claude spawn runs on Claude even where the project defaults to Codex (BS-46)', async () => {
    vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('codex');
    try {
      const res = await spawnSessionTurn({
        prompt: 'claude on purpose',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        provider: 'claude',
      });
      expect(res.ok).toBe(true);
      await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
      expect(mockState.codexSendImpl).not.toHaveBeenCalled();
    } finally {
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('claude');
    }
  });

  // ── Story 44.2: codex non-fork spawn — id polling + record routing ──────────
  describe('codex non-fork spawn (Story 44.2)', () => {
    it('polls the birth rekey and returns the REAL threadId — never the server streamKey', async () => {
      const CODEX_THREAD_ID = crypto.randomUUID();
      // Codex engine: honors nothing — births its own app-server threadId after a
      // beat (the 41.3-measured behavior the poll exists for).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any) => {
        await new Promise((r) => setTimeout(r, 100));
        callbacks.onSessionInit(CODEX_THREAD_ID, {});
        return { done: true };
      });

      const res = await spawnSessionTurn({
        prompt: 'codex first prompt',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        provider: 'codex',
      });

      expect(res.ok).toBe(true);
      const sessionId = (res as { ok: true; sessionId: string }).sessionId;
      expect(sessionId).toBe(CODEX_THREAD_ID);
      // Routed to the CODEX engine, not the Claude one
      expect(mockState.codexSendImpl).toHaveBeenCalledTimes(1);
      expect(mockState.sendImpl).not.toHaveBeenCalled();

      await waitFor(() => !isSessionStreaming(CODEX_THREAD_ID));
    });

    it("SR-B v2 #10: the birth rekey moves the conversation's dashboard record to the real thread id", async () => {
      const CODEX_THREAD_ID = crypto.randomUUID();
      const move = vi.mocked(projectService.moveSessionOrigin);
      move.mockClear();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any) => {
          callbacks.onSessionInit(CODEX_THREAD_ID, {});
          return { done: true };
        });
        const res = await spawnSessionTurn({
          prompt: 'dashboard step',
          workingDirectory: '/test/path',
          projectSlug: 'test-slug',
          permissionMode: 'default',
          provider: 'codex',
        });
        expect(res).toMatchObject({ ok: true, sessionId: CODEX_THREAD_ID });
        await waitFor(() => move.mock.calls.length > 0);
        expect(move).toHaveBeenCalledWith('test-slug', expect.any(String), CODEX_THREAD_ID);
        expect(move.mock.calls[0][1]).not.toBe(CODEX_THREAD_ID);
        await waitFor(() => !isSessionStreaming(CODEX_THREAD_ID));
      } finally {
        move.mockClear();
      }
    });

    it('a runner/MCP codex spawn carries the Hammoc MCP binding, attributed to the real thread id after the birth rekey (BS-38)', async () => {
      const CODEX_THREAD_ID = crypto.randomUUID();
      let token = '';
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any, options: Record<string, unknown>) => {
        token = (options.hammocMcp as { token: string } | undefined)?.token ?? '';
        callbacks.onSessionInit(CODEX_THREAD_ID, {});
        return { done: true };
      });

      const res = await spawnSessionTurn({
        prompt: 'codex runner turn',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        provider: 'codex',
      });

      expect(res.ok).toBe(true);
      expect(token).not.toBe('');
      expect(mcpSessionRegistry.resolve(token)).toMatchObject({ sessionId: CODEX_THREAD_ID, projectPath: '/test/path' });
      await waitFor(() => !isSessionStreaming(CODEX_THREAD_ID));
    });

    it('turn-end runs the CODEX record path (updateCodexSessionTurnEnd), never updateSessionIndex', async () => {
      const CODEX_THREAD_ID = crypto.randomUUID();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any) => {
        callbacks.onSessionInit(CODEX_THREAD_ID, {});
        return { done: true };
      });
      mockState.getCodexRolloutPathSpy.mockResolvedValue('/mock/rollout.jsonl');

      const res = await spawnSessionTurn({
        prompt: 'codex record me',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        provider: 'codex',
      });
      expect(res.ok).toBe(true);

      await waitFor(() =>
        mockState.updateCodexTurnEndSpy.mock.calls.some((c: unknown[]) => c[1] === CODEX_THREAD_ID),
      );
      expect(mockState.updateCodexTurnEndSpy).toHaveBeenCalledWith(
        'test-slug', CODEX_THREAD_ID, { codexRolloutPath: '/mock/rollout.jsonl' },
      );
      // The Claude index path must NOT run for a codex spawn
      expect(
        mockState.updateSessionIndexSpy.mock.calls.some((c: unknown[]) => c[1] === CODEX_THREAD_ID),
      ).toBe(false);
    });

    it('codexDefaults.serviceTier rides the spawn options and the session record; absent ⇒ omitted (BS-31)', async () => {
      mockState.getCodexRolloutPathSpy.mockResolvedValue('/mock/rollout.jsonl');
      const captured: Array<Record<string, unknown>> = [];
      const ids: string[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any, options: Record<string, unknown>) => {
        captured.push(options);
        const id = crypto.randomUUID();
        ids.push(id);
        callbacks.onSessionInit(id, {});
        return { done: true };
      });

      for (const serviceTier of ['priority', undefined]) {
        const res = await spawnSessionTurn({
          prompt: 'codex tier spawn',
          workingDirectory: '/test/path',
          projectSlug: 'test-slug',
          permissionMode: 'default',
          provider: 'codex',
          codexDefaults: { approvalPolicy: 'never', sandboxPolicy: 'workspace-write', ...(serviceTier ? { serviceTier } : {}) },
        });
        expect(res.ok).toBe(true);
      }

      expect(captured[0]).toMatchObject({ codexServiceTier: 'priority' });
      expect('codexServiceTier' in captured[1]).toBe(false);
      await waitFor(() => mockState.upsertCodexSpy.mock.calls.length >= 2);
      const tierArg = (id: string) => mockState.upsertCodexSpy.mock.calls.find((c: unknown[]) => c[1] === id)?.[5];
      expect(tierArg(ids[0])).toBe('priority');
      expect(tierArg(ids[1])).toBeUndefined();
      for (const id of ids) await waitFor(() => !isSessionStreaming(id));
    });

    it('maps a codex send that fails before init to engine-error (honest, no dead id)', async () => {
      mockState.codexSendImpl = vi.fn(async () => ({ done: false }));
      const res = await spawnSessionTurn({
        prompt: 'doomed codex spawn',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        provider: 'codex',
      });
      expect(res).toMatchObject({ ok: false, kind: 'engine-error' });
    // No init means no rollout: allow the bounded 5s transcript flush wait.
    }, 7000);

    it("SR-B v2 #12: a person's codex turn that fails before init reports where the engine fallback moved its message", async () => {
      mockState.codexSendImpl = vi.fn(async () => ({ done: false }));
      const offer = vi.spyOn(engineFallbackService, 'handleFailedTurn').mockImplementation(async (failed, onDecided) => {
        onDecided?.({
          sessionId: failed.sessionId,
          projectSlug: failed.projectSlug,
          outcome: 'moved',
          fromProvider: 'codex',
          toProvider: 'claude',
          reason: 'error',
          toSessionId: 'claude-moved-1',
        });
        return true;
      });
      try {
        const res = await spawnSessionTurn({
          prompt: 'hami message',
          workingDirectory: '/test/path',
          projectSlug: 'test-slug',
          permissionMode: 'default',
          provider: 'codex',
          personTurn: true,
        });
        expect(offer).toHaveBeenCalled();
        expect(res).toMatchObject({ ok: false, kind: 'engine-error', movedTo: 'claude-moved-1' });
      } finally {
        offer.mockRestore();
      }
    }, 7000);
  });

  describe('RU-01.2.1 v2 #36 / verify5: a Codex turn that does not speak for the conversation keeps its policy', () => {
    const NEVER_FULL = { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } as const;
    const ASK_READ = { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } as const;
    const REQUEST_WRITE = { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' } as const;

    /** The engine reports the policies it was handed as the session's settings (codexChatEngine's init). */
    function codexEchoesPolicy(idFor: () => string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return vi.fn(async (_content: unknown, callbacks: any, options: Record<string, unknown>) => {
        callbacks.onSessionInit(idFor(), { codexSettings: { serviceTier: '', approvalPolicy: options.codexApprovalPolicy, sandboxPolicy: options.codexSandboxPolicy } });
        return { done: true };
      });
    }
    const recordedPolicy = (id: string) => {
      const settings = mockState.upsertCodexSpy.mock.calls.find((c: unknown[]) => c[1] === id)?.[6] as Record<string, unknown> | undefined;
      return settings && { approvalPolicy: settings.approvalPolicy, sandboxPolicy: settings.sandboxPolicy };
    };
    /** An existing Codex conversation whose controls the person set to `policy`, viewed by a client. */
    async function viewedConversation(policy: { approvalPolicy: string; sandboxPolicy: string }) {
      const id = crypto.randomUUID();
      mockState.codexRecord = { sessionId: id, provider: 'codex', firstPrompt: 'hi', messageCount: 2, created: '', modified: '', codexSettings: { serviceTier: '', ...policy } };
      mockState.codexSendImpl = codexEchoesPolicy(() => id);
      clientSocket = await connectClient();
      const broadcasts: Array<Record<string, unknown>> = [];
      clientSocket.on('session:resumed', (data: { codexSettings?: Record<string, unknown> }) => { if (data.codexSettings) broadcasts.push(data.codexSettings); });
      clientSocket.emit('session:join', id);
      await new Promise((r) => setTimeout(r, 50));
      return { id, broadcasts };
    }

    afterEach(() => {
      vi.mocked(projectService.getEffectiveCodexDefaults).mockResolvedValue({ ...REQUEST_WRITE });
    });

    it("#36: a capped chain item runs narrowed, but the record and the broadcast keep the person's on-request × write", async () => {
      vi.mocked(projectService.getEffectiveCodexDefaults).mockResolvedValue({ ...NEVER_FULL });
      const { id, broadcasts } = await viewedConversation(REQUEST_WRITE);
      pushChainItems(id, ['CAPPED'], { workingDirectory: '/test/path', codexPolicyCap: { ...ASK_READ } });
      await waitFor(() => recordedPolicy(id) !== undefined && broadcasts.length > 0);
      expect(mockState.codexSendImpl.mock.calls[0][2]).toMatchObject({ codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'read-only' });
      expect(recordedPolicy(id)).toEqual(REQUEST_WRITE);
      expect(broadcasts[0]).toMatchObject(REQUEST_WRITE);
      await waitFor(() => !isSessionStreaming(id));
    });

    it.each([
      ["a Bypass caller's chain item (its cap narrows nothing)", { codexPolicyCap: { ...NEVER_FULL } }],
      ['a person-origin report (no cap, empty axes)', { personOrigin: true }],
    ])("verify5 widening: %s runs at the project defaults without widening the person's Ask × Read", async (_label, itemOpts) => {
      vi.mocked(projectService.getEffectiveCodexDefaults).mockResolvedValue({ ...NEVER_FULL });
      const { id, broadcasts } = await viewedConversation(ASK_READ);
      pushChainItems(id, ['WIDE'], { workingDirectory: '/test/path', ...itemOpts });
      await waitFor(() => recordedPolicy(id) !== undefined && broadcasts.length > 0);
      expect(mockState.codexSendImpl.mock.calls[0][2]).toMatchObject({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
      expect(recordedPolicy(id)).toEqual(ASK_READ);
      expect(broadcasts[0]).toMatchObject(ASK_READ);
      await waitFor(() => !isSessionStreaming(id));
    });

    it("a person's direct send still records the policy its controls sent", async () => {
      const { id, broadcasts } = await viewedConversation(ASK_READ);
      clientSocket.emit('chat:send', { content: 'direct', workingDirectory: '/test/path', sessionId: id, resume: true, provider: 'codex', codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
      await waitFor(() => recordedPolicy(id) !== undefined && broadcasts.length > 0);
      expect(recordedPolicy(id)).toEqual(NEVER_FULL);
      expect(broadcasts[0]).toMatchObject(NEVER_FULL);
      await waitFor(() => !isSessionStreaming(id));
    });

    it("#36: a new conversation another conversation's tool opens records the project defaults, not the caller's cap", async () => {
      const ids: string[] = [];
      mockState.codexSendImpl = codexEchoesPolicy(() => { const id = crypto.randomUUID(); ids.push(id); return id; });
      const res = await spawnSessionTurn({
        prompt: 'opened by a tool', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default',
        provider: 'codex', codexDefaults: { ...REQUEST_WRITE }, codexPolicyCap: { ...ASK_READ },
      });
      expect(res.ok).toBe(true);
      expect(mockState.codexSendImpl.mock.calls[0][2]).toMatchObject({ codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'read-only' });
      await waitFor(() => recordedPolicy(ids[0]) !== undefined);
      expect(recordedPolicy(ids[0])).toEqual(REQUEST_WRITE);
      await waitFor(() => !isSessionStreaming(ids[0]));
    });

    it("verify5 runner: a runner's Codex new conversation runs at its run level but records the project defaults", async () => {
      const ids: string[] = [];
      mockState.codexSendImpl = codexEchoesPolicy(() => { const id = crypto.randomUUID(); ids.push(id); return id; });
      const res = await spawnSessionTurn({
        prompt: 'runner work', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'dontAsk',
        provider: 'codex', runnerTurn: true, codexDefaults: { ...NEVER_FULL },
      });
      expect(res.ok).toBe(true);
      expect(mockState.codexSendImpl.mock.calls[0][2]).toMatchObject({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
      await waitFor(() => recordedPolicy(ids[0]) !== undefined);
      expect(recordedPolicy(ids[0])).toEqual(REQUEST_WRITE);
      await waitFor(() => !isSessionStreaming(ids[0]));
    });

    describe("verify6: a runner turn's snippet tail drains as an ordinary turn but keeps the run's settings out of the conversation", () => {
      beforeEach(() => {
        vi.mocked(isSnippetRef).mockImplementation((line: string) => line === '%steps');
        vi.mocked(resolveSnippet).mockImplementation(async () => ['step one', 'step two']);
      });
      afterEach(async () => {
        const real = await vi.importActual<typeof import('../../utils/snippetResolver.js')>('../../utils/snippetResolver.js');
        vi.mocked(isSnippetRef).mockImplementation(real.isSnippetRef);
        vi.mocked(resolveSnippet).mockImplementation(real.resolveSnippet);
      });

      it("Codex: the tail runs at the run level, but records and broadcasts the conversation's policy", async () => {
        const ids: string[] = [];
        const policies: Array<Record<string, unknown>> = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockState.codexSendImpl = vi.fn(async (_content: unknown, callbacks: any, options: Record<string, unknown>) => {
          const id = ids[0] ?? crypto.randomUUID();
          if (!ids[0]) ids.push(id);
          // The first turn wrote the conversation's record (the project defaults — verify5).
          mockState.codexRecord = { sessionId: id, provider: 'codex', firstPrompt: 'step one', messageCount: 2, created: '', modified: '', codexSettings: { serviceTier: '', ...REQUEST_WRITE } };
          policies.push({ approvalPolicy: options.codexApprovalPolicy, sandboxPolicy: options.codexSandboxPolicy });
          callbacks.onSessionInit(id, { codexSettings: { serviceTier: '', approvalPolicy: options.codexApprovalPolicy, sandboxPolicy: options.codexSandboxPolicy } });
          return { done: true };
        });
        const res = await spawnSessionTurn({
          prompt: '%steps', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'dontAsk',
          provider: 'codex', runnerTurn: true, codexDefaults: { ...NEVER_FULL },
        });
        expect(res.ok).toBe(true);
        await waitFor(() => mockState.codexSendImpl.mock.calls.some((c: unknown[]) => c[0] === 'step two'), 8000);
        await waitFor(() => mockState.upsertCodexSpy.mock.calls.filter((c: unknown[]) => c[1] === ids[0]).length >= 2, 8000);
        // The tail ran at the run level the runner turn sent...
        expect(policies[1]).toEqual(NEVER_FULL);
        // ...but neither turn's record speaks for the conversation with it.
        const recorded = mockState.upsertCodexSpy.mock.calls
          .filter((c: unknown[]) => c[1] === ids[0])
          .map((c: unknown[]) => { const s = c[6] as Record<string, unknown>; return { approvalPolicy: s.approvalPolicy, sandboxPolicy: s.sandboxPolicy }; });
        expect(recorded).toEqual([REQUEST_WRITE, REQUEST_WRITE]);
        await waitFor(() => !isSessionStreaming(ids[0]), 8000);
      }, 15000);

      it("Claude: the tail's turn end does not write the runner's mode into the conversation's permission memory", async () => {
        vi.mocked(projectService.updateSessionPermission).mockClear();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
          callbacks.onSessionInit(options.sessionId ?? options.resume, {});
          return { done: true };
        });
        const res = await spawnSessionTurn({
          prompt: '%steps', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'bypassPermissions',
          runnerTurn: true,
        });
        expect(res.ok).toBe(true);
        const id = (res as { sessionId: string }).sessionId;
        // The tail replays the runner's mode as its own turn...
        await waitFor(() => mockState.sendImpl.mock.calls.some((c: unknown[]) => c[0] === 'step two'), 8000);
        // Both turn ends ran: each updates the session index right after its permission write.
        await waitFor(() => mockState.updateSessionIndexSpy.mock.calls.filter((c: unknown[]) => c.includes(id)).length >= 2, 8000);
        // ...but no turn end writes it as the conversation's own.
        expect(vi.mocked(projectService.updateSessionPermission).mock.calls.filter((c) => c[1] === id)).toEqual([]);
      }, 15000);
    });
  });

  describe('fork spawn', () => {
    it('uses a dedicated temp key (mid-turn parent untouched), resolves the rekeyed id, and rebinds the detached MCP token', async () => {
      const PARENT_ID = crypto.randomUUID();
      const FORK_ID = crypto.randomUUID();

      // Parent = a mid-turn ACTIVE stream (hanging engine call), like a real MCP call site.
      let releaseParent!: (v: { done: boolean }) => void;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (content: unknown, callbacks: any, options: any) => {
        if (content === 'parent turn') return new Promise((resolve) => { releaseParent = resolve; });
        if (options.forkSession) {
          callbacks.onSessionInit(FORK_ID, {});
          return { done: true };
        }
        callbacks.onSessionInit(options.sessionId, {});
        return { done: true };
      });

      clientSocket = await connectClient();
      clientSocket.emit('session:join', PARENT_ID);
      await new Promise((r) => setTimeout(r, 50));
      clientSocket.emit('chat:send', {
        content: 'parent turn',
        workingDirectory: '/test/path',
        sessionId: PARENT_ID,
      });
      await waitFor(() => isSessionStreaming(PARENT_ID));
      const parentToken = mcpSessionRegistry.issueForSession(PARENT_ID, { projectSlug: 'test-slug' });
      const sizeBefore = mcpSessionRegistry.size;
      vi.mocked(sessionBufferManager.confirmNoHistory).mockClear();

      const res = await spawnSessionTurn({
        prompt: 'fork prompt',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        fork: { sourceSessionId: PARENT_ID },
      });

      expect(res.ok).toBe(true);
      const forkId = (res as { ok: true; sessionId: string }).sessionId;
      expect(forkId).toBe(FORK_ID);
      expect(forkId).not.toBe(PARENT_ID);
      // Story 66.4 (AC 8 ④): a fork is never "no history" — its copied turns are read on a join.
      expect(sessionBufferManager.confirmNoHistory).not.toHaveBeenCalled();
      // The parent's running stream was never clobbered by the fork's stream keying.
      expect(isSessionStreaming(PARENT_ID)).toBe(true);

      // Engine got the fork flag shape: resume the SOURCE with forkSession (HEAD fork).
      const forkCall = mockState.sendImpl.mock.calls.find(
        (c: unknown[]) => (c[2] as Record<string, unknown>).forkSession === true,
      )!;
      expect(forkCall).toBeTruthy();
      const forkOptions = forkCall[2] as Record<string, unknown>;
      expect(forkOptions.resume).toBe(PARENT_ID);
      expect(forkOptions.sessionId).toBeUndefined(); // resume shape — not a creation id

      // Story 40.5 binding precision: the parent's token still resolves to the parent…
      expect(mcpSessionRegistry.resolve(parentToken)?.sessionId).toBe(PARENT_ID);
      // …the fork minted ONE detached token, rebound to the fork id at init…
      expect(mcpSessionRegistry.size).toBe(sizeBefore + 1);
      // …and the fork's next-turn idempotent issue REUSES it (reverse index registered).
      const forkToken = mcpSessionRegistry.issueForSession(FORK_ID, { projectSlug: 'test-slug' });
      expect(forkToken).not.toBe(parentToken);
      expect(mcpSessionRegistry.size).toBe(sizeBefore + 1); // no second mint

      // Cleanup: end the parent turn and let both streams unwind.
      releaseParent({ done: true });
      await waitFor(() => !isSessionStreaming(PARENT_ID) && !isSessionStreaming(FORK_ID));
      mcpSessionRegistry.revokeBySession(PARENT_ID);
      mcpSessionRegistry.revokeBySession(FORK_ID);
    });

    it('Story 61.12: a fork point rides as resumeSessionAt (the screen fork shape); none = HEAD fork', async () => {
      const SOURCE_ID = crypto.randomUUID();
      const POINT = crypto.randomUUID();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any) => {
        callbacks.onSessionInit(crypto.randomUUID(), {});
        return { done: true };
      });
      const base = { workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default' as const };
      const atPoint = await spawnSessionTurn({ ...base, prompt: 'at point', fork: { sourceSessionId: SOURCE_ID, atMessageUuid: POINT } });
      const head = await spawnSessionTurn({ ...base, prompt: 'at head', fork: { sourceSessionId: SOURCE_ID } });
      expect(atPoint.ok && head.ok).toBe(true);
      const optionsOf = (prompt: string) =>
        mockState.sendImpl.mock.calls.find((c: unknown[]) => c[0] === prompt)![2] as Record<string, unknown>;
      expect(optionsOf('at point')).toMatchObject({ resume: SOURCE_ID, forkSession: true, resumeSessionAt: POINT });
      expect(optionsOf('at head')).toMatchObject({ resume: SOURCE_ID, forkSession: true });
      expect(optionsOf('at head').resumeSessionAt).toBeUndefined();
      if (atPoint.ok) await atPoint.turn.ended;
      if (head.ok) await head.turn.ended;
    });

    it('maps a send that fails before init to engine-error (with the buffered error message)', async () => {
      // done:false = silent termination — handleChatSend emits engineTerminated and fails.
      mockState.sendImpl = vi.fn(async () => ({ done: false }));
      const res = await spawnSessionTurn({
        prompt: 'doomed fork',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        fork: { sourceSessionId: crypto.randomUUID() },
      });
      expect(res).toMatchObject({ ok: false, kind: 'engine-error' });
      expect((res as { ok: false; kind: 'engine-error'; message: string }).message).toBeTruthy();
    });

    it('reports id-timeout honestly when the fork never rekeys within the deadline', async () => {
      let releaseFork!: (v: { done: boolean }) => void;
      mockState.sendImpl = vi.fn(
        async () => new Promise<{ done: boolean }>((resolve) => { releaseFork = resolve; }),
      );
      const res = await spawnSessionTurn({
        prompt: 'slow fork',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
        fork: { sourceSessionId: crypto.randomUUID() },
        forkIdTimeoutMs: 600,
      });
      expect(res).toEqual({ ok: false, kind: 'id-timeout' });
      // Unwind the parked detached turn so it doesn't leak into later tests.
      releaseFork({ done: true });
      await new Promise((r) => setTimeout(r, 500));
    });
  });

  describe('Story 58.2: unattended stream — auto-deny where the callback would park', () => {
    type CanUse = (tool: string, input: Record<string, unknown>, opts: { toolUseID: string; signal?: AbortSignal }) =>
      Promise<{ behavior: string; message?: string; interrupt?: boolean }>;
    const DENY = { behavior: 'deny', message: UNATTENDED_DENY_MESSAGE, interrupt: false };

    afterEach(() => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(false);
      vi.mocked(notificationService.notifyInputRequired).mockClear();
    });

    it('spawnSessionTurn({ unattended }) — chat canUseTool denies questions, plan exit and edits without parking; MCP reads stay free', async () => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      const results: Record<string, unknown> = {};
      let sessionIdSeen = '';
      let pendingDuring: boolean | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any, canUseTool: CanUse) => {
        callbacks.onSessionInit(options.sessionId, {});
        sessionIdSeen = options.sessionId;
        results.ask = await canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'u-1' });
        results.exit = await canUseTool('ExitPlanMode', { plan: 'p' }, { toolUseID: 'u-2' });
        results.edit = await canUseTool('Edit', { file_path: '/x' }, { toolUseID: 'u-3' });
        results.read = await canUseTool('mcp__hammoc__hammoc_project_list', {}, { toolUseID: 'u-4' });
        pendingDuring = sessionHasPendingQuestion(options.sessionId);
        return { done: true };
      });
      const onPermissionPark = vi.fn();
      const res = await spawnSessionTurn({
        prompt: 'query',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'plan',
        runnerTurn: true,
        unattended: true,
        onPermissionPark,
      });
      expect(res.ok).toBe(true);
      await waitFor(() => results.read !== undefined);
      expect(results.ask).toEqual(DENY);
      expect(results.exit).toEqual(DENY);
      expect(results.edit).toEqual(DENY);
      expect(results.read).toMatchObject({ behavior: 'allow' });
      expect(pendingDuring).toBe(false);
      expect(onPermissionPark).not.toHaveBeenCalled();
      expect(notificationService.notifyInputRequired).not.toHaveBeenCalled();
      await waitFor(() => !isSessionStreaming(sessionIdSeen));
    });

    it('createRunnerCanUseTool — flagged stream denies with nothing emitted or pending', async () => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'test-slug')!;
      claimed.stream.unattended = true;
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      expect(await canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'r-1' })).toEqual(DENY);
      expect(await canUseTool('Bash', { command: 'ls' }, { toolUseID: 'r-2' })).toEqual(DENY);
      expect(claimed.stream.pendingPermissions.size).toBe(0);
      expect(claimed.stream.buffer.some((e) => e.event === 'permission:request')).toBe(false);
      expect(onPark).not.toHaveBeenCalled();
      expect(notificationService.notifyInputRequired).not.toHaveBeenCalled();
      claimed.stream.status = 'completed';
    });

    it('createRunnerCanUseTool — an unflagged stream still parks (control)', async () => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'test-slug')!;
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      const pending = canUseTool('Bash', { command: 'ls' }, { toolUseID: 'r-3' });
      await waitFor(() => onPark.mock.calls.length > 0);
      expect(onPark).toHaveBeenCalledWith('r-3');
      expect(claimed.stream.pendingPermissions.has('r-3')).toBe(true);
      expect(claimed.stream.buffer.some((e) => e.event === 'permission:request')).toBe(true);
      expect(notificationService.notifyInputRequired).toHaveBeenCalled();
      claimed.stream.pendingPermissions.get('r-3')!.resolve({ approved: false });
      expect(await pending).toEqual({ behavior: 'deny', message: 'User denied permission', interrupt: true });
      claimed.stream.status = 'completed';
    });

    it('createRunnerCanUseTool — a run-level turn denies approvals without parking, but a question still parks', async () => {
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'test-slug')!;
      claimed.stream.denyApprovals = true;
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      expect(await canUseTool('Bash', { command: 'ls' }, { toolUseID: 'l-1' })).toEqual({
        behavior: 'deny',
        message: RUN_LEVEL_DENY_MESSAGE,
        interrupt: false,
      });
      expect(onPark).not.toHaveBeenCalled();
      const question = canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'l-2' });
      await waitFor(() => onPark.mock.calls.length > 0);
      expect(claimed.stream.pendingPermissions.has('l-2')).toBe(true);
      claimed.stream.pendingPermissions.get('l-2')!.resolve({ approved: true, response: 'A' });
      await question;
      claimed.stream.status = 'completed';
    });

    it('BS-44: a run-level Codex turn (Auto × Write) refuses every approval the auto-review hands to a person', async () => {
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'test-slug')!;
      Object.assign(claimed.stream, { denyApprovals: true, provider: 'codex', codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write' });
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      // The Codex approval bridge's names: command, patch, and a side-effect Hammoc tool.
      for (const [i, name] of ['command_execution', 'file_change', 'mcp__hammoc__hammoc_chain_push'].entries()) {
        expect(await canUseTool(name, {}, { toolUseID: `cx-${i}` })).toEqual({
          behavior: 'deny',
          message: RUN_LEVEL_DENY_MESSAGE,
          interrupt: false,
        });
      }
      expect(onPark).not.toHaveBeenCalled();
      expect(claimed.stream.buffer.some((e) => e.event === 'permission:request')).toBe(false);
      claimed.stream.status = 'completed';
    });

    it('createRunnerCanUseTool — a runner launch below a run level offers the level, and the pick is handed to the launch', async () => {
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'test-slug')!;
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      const launch = canUseTool(RUNNER_SPAWN_TOOL_NAME, { source: 'return 1;' }, { toolUseID: 'g-1' });
      await waitFor(() => onPark.mock.calls.length > 0);
      const request = claimed.stream.buffer.find((e) => e.event === 'permission:request');
      expect((request?.data as { runLevelChoice?: boolean }).runLevelChoice).toBe(true);
      claimed.stream.pendingPermissions.get('g-1')!.resolve({ approved: true, response: 'bypassPermissions' });
      expect(await launch).toEqual({ behavior: 'allow', updatedInput: { source: 'return 1;' } });
      expect(takeRunLevelGrant(claimed.stream.sessionId)).toBe('bypassPermissions');

      // An approval that names no level is refused — the level is the person's pick.
      const bare = canUseTool(RUNNER_SPAWN_TOOL_NAME, { source: 'return 2;' }, { toolUseID: 'g-2' });
      await waitFor(() => claimed.stream.pendingPermissions.has('g-2'));
      claimed.stream.pendingPermissions.get('g-2')!.resolve({ approved: true });
      expect(await bare).toMatchObject({ behavior: 'deny', interrupt: false });
      expect(takeRunLevelGrant(claimed.stream.sessionId)).toBeUndefined();
      claimed.stream.status = 'completed';
    });

    it('Story 60.3: starting a new conversation below a run level offers the level too, and the pick goes to the same queue', async () => {
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'test-slug')!;
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      const launch = canUseTool(SESSION_START_TOOL_NAME, { message: 'go' }, { toolUseID: 'ss-1' });
      await waitFor(() => onPark.mock.calls.length > 0);
      const request = claimed.stream.buffer.find((e) => e.event === 'permission:request');
      expect(request?.data).toMatchObject({ runLevelChoice: true, standalone: true });
      claimed.stream.pendingPermissions.get('ss-1')!.resolve({ approved: true, response: 'auto' });
      expect(await launch).toEqual({ behavior: 'allow', updatedInput: { message: 'go' } });
      expect(takeRunLevelGrant(claimed.stream.sessionId)).toBe('auto');
      claimed.stream.status = 'completed';
    });

    it('Story 60.3: a parked card records its tool and wait start, and listPendingInteractions reads it with its project', async () => {
      const before = Date.now();
      const a = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'proj-a')!;
      const b = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'proj-b')!;
      const unknown = claimRunnerTurn(crypto.randomUUID(), new AbortController())!; // no project known
      const parked = [a, b, unknown].map((c) => {
        const onPark = vi.fn();
        c.stream.onPermissionPark = onPark;
        return { c, onPark, canUseTool: createRunnerCanUseTool(c.stream, c.emit) as unknown as CanUse };
      });
      const p1 = parked[0].canUseTool('Bash', { command: 'ls' }, { toolUseID: 'pi-1' });
      const p2 = parked[1].canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'pi-2' });
      const p3 = parked[2].canUseTool('Bash', { command: 'pwd' }, { toolUseID: 'pi-3' });
      await waitFor(() => parked.every((p) => p.onPark.mock.calls.length > 0));

      expect(a.stream.pendingPermissions.get('pi-1')).toMatchObject({ interactionType: 'permission', toolName: 'Bash' });
      expect(a.stream.pendingPermissions.get('pi-1')!.requestedAt).toBeGreaterThanOrEqual(before);
      expect(b.stream.pendingPermissions.get('pi-2')).toMatchObject({ interactionType: 'question', toolName: 'AskUserQuestion' });

      const listed = listPendingInteractions().filter((p) => p.requestId.startsWith('pi-'));
      expect(listed).toHaveLength(2); // the project-less stream's card is skipped
      expect(listed.some((p) => 'precedingMessage' in p)).toBe(false); // no text came before the cards
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ projectSlug: 'proj-a', sessionId: a.stream.sessionId, requestId: 'pi-1', interactionType: 'permission', toolName: 'Bash' }),
          expect.objectContaining({ projectSlug: 'proj-b', sessionId: b.stream.sessionId, requestId: 'pi-2', interactionType: 'question', toolName: 'AskUserQuestion' }),
        ]),
      );

      a.stream.pendingPermissions.get('pi-1')!.resolve({ approved: false });
      b.stream.pendingPermissions.get('pi-2')!.resolve({ approved: true, response: 'A' });
      unknown.stream.pendingPermissions.get('pi-3')!.resolve({ approved: false });
      await Promise.all([p1, p2, p3]);
      for (const { c } of parked) c.stream.status = 'completed';
      expect(listPendingInteractions().filter((p) => p.requestId.startsWith('pi-'))).toHaveLength(0);
    });

    it('a parked card is listed with the message right above it — the last text block before the card, none after', async () => {
      const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), 'proj-ctx')!;
      const onPark = vi.fn();
      claimed.stream.onPermissionPark = onPark;
      const canUseTool = createRunnerCanUseTool(claimed.stream, claimed.emit) as unknown as CanUse;
      const chunk = (messageId: string, content: string) =>
        claimed.emit('message:chunk', { sessionId: claimed.stream.sessionId, messageId, content, done: false });
      // An earlier block, a tool card, the block the question is about (in deltas), then a blank block the chat drops.
      chunk('b1', 'Looking at the code.');
      claimed.emit('tool:call', { id: 't1', name: 'Read', input: {} });
      chunk('b2', 'Two ways: **A** keeps the API, ');
      chunk('b2', 'B is simpler.');
      chunk('b3', '\n\n');
      const question = canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'ctx-1' });
      await waitFor(() => onPark.mock.calls.length > 0);
      chunk('b4', 'Text after the card.');

      const [item] = listPendingInteractions().filter((p) => p.requestId === 'ctx-1');
      expect(item).toMatchObject({ precedingMessage: 'Two ways: **A** keeps the API, B is simpler.' });

      claimed.stream.pendingPermissions.get('ctx-1')!.resolve({ approved: true, response: 'A' });
      await question;
      claimed.stream.status = 'completed';
    });

    it('buildDecisionList cuts a long message above a card like the Hami news preview', () => {
      const base = {
        projectSlug: 'p', sessionId: 's', requestId: 'r', interactionType: 'question' as const,
        toolName: 'AskUserQuestion', requestedAt: 1, provider: 'claude' as const, request: {} as never,
      };
      const { items: [long] } = buildDecisionList([{ ...base, precedingMessage: 'x'.repeat(4500) }]);
      expect(long).toMatchObject({ precedingMessage: `${'x'.repeat(4000)}…`, precedingMessageTruncated: true });
      const { items: [short] } = buildDecisionList([{ ...base, precedingMessage: 'short' }]);
      expect(short).toEqual({ ...base, precedingMessage: 'short' });
    });
  });
});
