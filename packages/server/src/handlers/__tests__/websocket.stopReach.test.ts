/* eslint-disable @typescript-eslint/no-explicit-any -- the engine/callback mocks are
   structural stand-ins for SDK shapes; typing them adds noise without adding safety. */
/**
 * Story 47.2: stop REACHABILITY — liveness-aware routing (AC1), promotion to a hard stop
 * when an interrupt does not reach (AC2), state coherence after a stop (AC4), the [STOP]
 * path log (AC5) and the no-regression axes (AC6).
 *
 * Harness copied from websocket.turnLedger.test.ts (mocked engine + the real
 * initializeWebSocket on an ephemeral port + a full fs mock so the turn-end JSONL
 * stability poll settles fast) and specialized on the stop axis. Two things it does that
 * the ledger suite structurally cannot:
 *
 *  - `isLive` is installed PER CASE and can be absent entirely. The ledger suite's mocked
 *    engine has no isLive member at all, so absence=live applies and the strategy never
 *    flips there — that suite cannot see this story's liveness axis by construction.
 *  - the mocked send resolves on `options.abortController.signal`, which makes "the hard
 *    stop actually reached this turn" an observed event rather than an assumption.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { statSync } from 'fs';
import {
  initializeWebSocket,
  isSessionStreaming,
  FILE_POLL_TIMEOUT_MS,
} from '../websocket.js';
import { STOP_REACH_DEADLINE_MS } from '../../utils/stopStrategy.js';
import { getTurnOutcome, resetTurnLedger } from '../../utils/sessionTurnLedger.js';
import { observabilityService } from '../../services/observabilityService.js';

// Shared mock state
const { mockState } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    interruptSpy: vi.fn().mockResolvedValue(undefined) as any,
    /**
     * Installed as an OWN property on each mocked engine when set; when null the member
     * is absent entirely — the CLI/Codex shape, which the liveness convention must read
     * as "live" (a class method would always be present, hence the per-instance install).
     */
    isLiveImpl: null as null | (() => boolean),
    /** The engine's turn-end eviction flag (ChatEngine.lastTurnTrackerHoldExpired). */
    holdExpired: false,
    /** Installs the residency members (setResident/close) so the engine registers as resident. */
    resident: false,
    getPrefsImpl: vi.fn() as any,
    /** Every in-flight send, so a case can inspect its abort signal or end it by hand. */
    sends: [] as Array<{ options: any; resolve: (value: { done: boolean }) => void }>,
    logSpies: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
  };
  return { mockState };
});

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
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    }
  ),
}));

vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    constructor() {
      if (mockState.isLiveImpl) {
        (this as any).isLive = () => mockState.isLiveImpl!();
      }
      if (mockState.resident) {
        (this as any).setResident = () => {};
        (this as any).close = async () => {};
      }
    }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
    interrupt(...args: unknown[]) { return mockState.interruptSpy(...args); }
    get lastTurnTrackerHoldExpired() { return mockState.holdExpired; }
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
    // Resume ground-truth guard input (chat:send) — default: no JSONL on disk.
    sessionFileExists = vi.fn().mockReturnValue(false);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn().mockResolvedValue('claude');
    getSessionIndexEntry = vi.fn().mockResolvedValue(null);
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: (...args: unknown[]) => mockState.getPrefsImpl(...args),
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
    readSessionPermissions: vi.fn().mockResolvedValue({}),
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
  createLogger: vi.fn().mockReturnValue(mockState.logSpies),
}));

/**
 * The client force-ends its streaming state this long after `stream:detached`
 * (packages/client/src/hooks/useStreaming.ts, the user-abort branch). It lives in ANOTHER
 * workspace, so it cannot be imported here — hence a literal with its source named, while
 * the server-side half of the same arithmetic IS derived below. That asymmetry is the
 * point: derive everything reachable, and name the source of what is not.
 */
const CLIENT_STREAM_WATCHDOG_MS = 10_000;

describe('Story 47.2: stop reachability', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const extraSockets: ClientSocket[] = [];
  const TEST_PORT = 3092;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await cond())) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const stopLines = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('[STOP]'));

  /** The poller's own lines — its prefix carries a session fragment, hence the loose match. */
  const bgLines = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('[BG-WAIT'));

  function setStableMockStat(size = 10): void {
    (statSync as any).mockReturnValue({ size, mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) });
  }

  /**
   * Start a browser turn that hangs until its abort signal fires.
   *
   * `emitOutput` pushes a chunk through the callbacks so the stream's replay buffer is
   * NOT empty — required by the rejoin case, where an empty buffer would take the
   * inactive branch for the wrong reason and pass vacuously.
   *
   * `ignoreAbort` keeps the send parked even after the abort, i.e. a turn that stays
   * 'running' no matter what. Only the identity-guard case needs it, and it needs it to
   * be honest: a replacement send aborts the previous stream, so an abort-aware turn
   * would have already left 'running' by the deadline and the status check alone would
   * suppress the promotion — the case would pass with the guard deleted.
   */
  async function startTurn(sessionId: string, opts: { emitOutput?: boolean; ignoreAbort?: boolean } = {}): Promise<void> {
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      if (opts.emitOutput) {
        callbacks.onTextChunk?.({ sessionId: options.sessionId, messageId: 'chunk-1', content: 'partial output', done: false });
      }
      return await new Promise<{ done: boolean }>((resolve) => {
        mockState.sends.push({ options, resolve });
        const signal = options.abortController?.signal;
        if (!signal || opts.ignoreAbort) return;
        if (signal.aborted) resolve({ done: false });
        else signal.addEventListener('abort', () => resolve({ done: false }));
      });
    });
    clientSocket = await connectClient();
    clientSocket.emit('session:join', sessionId);
    await sleep(50);
    clientSocket.emit('chat:send', { content: 'held turn', workingDirectory: '/test/path', sessionId });
    await waitFor(() => isSessionStreaming(sessionId));
  }

  /** Join with a FRESH socket and report the stream:status the server answers with. */
  async function joinStatus(sessionId: string): Promise<{ active: boolean }> {
    const socket = await connectClient();
    extraSockets.push(socket);
    const status = new Promise<{ active: boolean }>((resolve, reject) => {
      socket.on('stream:status', (data: any) => resolve(data));
      setTimeout(() => reject(new Error('no stream:status within 3s')), 3000);
    });
    socket.emit('session:join', sessionId);
    return status;
  }

  beforeEach(async () => {
    resetTurnLedger();
    mockState.sendImpl = vi.fn().mockResolvedValue({ done: true });
    mockState.interruptSpy = vi.fn().mockResolvedValue(undefined);
    mockState.isLiveImpl = null;
    mockState.holdExpired = false;
    mockState.resident = false;
    mockState.sends = [];
    for (const spy of Object.values(mockState.logSpies)) spy.mockClear();
    mockState.getPrefsImpl = vi.fn().mockResolvedValue({
      theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000,
    });
    setStableMockStat();

    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterEach(async () => {
    // Release anything still parked so a case's hanging send cannot outlive it.
    for (const send of mockState.sends) send.resolve({ done: false });
    if (clientSocket?.connected) clientSocket.disconnect();
    for (const socket of extraSockets) if (socket.connected) socket.disconnect();
    extraSockets.length = 0;
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  // ── Deadline arithmetic ────────────────────────────────────────────────────

  describe('STOP_REACH_DEADLINE_MS', () => {
    it('leaves room for the turn-end flush inside the client watchdog', () => {
      // A promotion has to happen early enough that the confirmed broadcast — which the
      // server delays by up to the JSONL stability ceiling — still beats the client's
      // watchdog. The flush ceiling is DERIVED from the handler rather than repeated, so
      // raising one without the other cannot pass silently.
      expect(STOP_REACH_DEADLINE_MS).toBeLessThanOrEqual(CLIENT_STREAM_WATCHDOG_MS - FILE_POLL_TIMEOUT_MS);
    });
  });

  // ── (a) liveness routing ───────────────────────────────────────────────────

  it('(a) a DEAD engine hard-stops up front — interrupt is never attempted', async () => {
    mockState.isLiveImpl = () => false;
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    clientSocket.emit('chat:abort');
    await waitFor(() => mockState.sends[0].options.abortController.signal.aborted);

    // The old proxy ("does the class have interrupt?") routed here and reached nothing.
    expect(mockState.interruptSpy).not.toHaveBeenCalled();
    expect(mockState.sends[0].options.abortController.signal.reason).toBe('user-abort');
    await waitFor(() => !isSessionStreaming(SESSION_ID));
  });

  it('(a2) an absent isLive member reads as LIVE, so the interrupt route survives', async () => {
    // Scope, so a later reader does not over-read this case: the engine here is an SDK one
    // that HAS interrupt — what is locked is the absence=live convention, not a CLI or
    // Codex verdict. Those two engines' actual strategies are the pure suite's (iii)/(iv);
    // reaching them end to end is not what this case does.
    mockState.isLiveImpl = null;
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    clientSocket.emit('chat:abort');
    await waitFor(() => mockState.interruptSpy.mock.calls.length > 0);

    // Absence must read as live — reading it as death would silently flip this branch.
    expect(stopLines(mockState.logSpies.info).some((l) => l.includes('liveness=absent') && l.includes('strategy=interrupt'))).toBe(true);
  });

  // ── (b) promotion ──────────────────────────────────────────────────────────

  it('(b) an interrupt that answers but does not END the turn is promoted to a hard stop', async () => {
    // The exact hole AC2 names: interrupt() resolves, so nothing throws, so the catch
    // fallback never runs — and the turn keeps running.
    mockState.isLiveImpl = () => true;
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    clientSocket.emit('chat:abort');
    await waitFor(() => mockState.interruptSpy.mock.calls.length > 0);
    expect(mockState.sends[0].options.abortController.signal.aborted).toBe(false);

    // Deadline expires with the turn still running → abort + eviction reach it.
    await waitFor(() => mockState.sends[0].options.abortController.signal.aborted, STOP_REACH_DEADLINE_MS + 5000);
    await waitFor(() => !isSessionStreaming(SESSION_ID));

    const promotions = stopLines(mockState.logSpies.warn).filter((l) => l.includes('promoted to hard stop'));
    expect(promotions).toHaveLength(1);
    expect(promotions[0]).toContain('cause=deadline');
    expect(promotions[0]).toContain(`session=${SESSION_ID}`);
  }, 15000);

  // ── (c) state coherence (AC4) ──────────────────────────────────────────────

  it('(c) after a stop the session converges to not-streaming, and a rejoin past the flush window reports inactive', async () => {
    mockState.isLiveImpl = () => false;
    const SESSION_ID = crypto.randomUUID();
    // Keep the JSONL "growing" so the turn-end stability poll cannot settle: that holds
    // the flush window open long enough to observe it deterministically.
    let size = 10;
    (statSync as any).mockImplementation(() => ({ size: (size += 10), mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) }));
    await startTurn(SESSION_ID, { emitOutput: true });

    clientSocket.emit('chat:abort');
    await waitFor(() => !isSessionStreaming(SESSION_ID));

    // Leaving 'running' and leaving the active stream list are DIFFERENT events. In
    // between, a completed-but-flushing stream with buffered output deliberately answers
    // active:true so a joining browser sees the conversation immediately (the confirmed
    // messages follow). AC4 is about a session stuck running forever, not about this
    // self-resolving window — asserting active:false here would only pass because a
    // mocked engine emitted nothing.
    expect((await joinStatus(SESSION_ID)).active).toBe(true);

    // Let the file settle → the flush completes and the stream leaves the active list.
    setStableMockStat(999);
    let lastStatus = { active: true };
    await waitFor(async () => {
      lastStatus = await joinStatus(SESSION_ID);
      return lastStatus.active === false;
    }, 10000);
    expect(lastStatus.active).toBe(false);
  }, 20000);

  // ── (d) identity guard ─────────────────────────────────────────────────────

  it('(d) the deadline never touches the NEXT turn (stop → immediate re-send)', async () => {
    mockState.isLiveImpl = () => true;
    const SESSION_ID = crypto.randomUUID();
    // The stuck turn never leaves 'running' — so the deadline's other guard (status) is
    // no help here and identity is the only thing standing between it and the next turn.
    await startTurn(SESSION_ID, { ignoreAbort: true });

    clientSocket.emit('chat:abort');
    await waitFor(() => mockState.interruptSpy.mock.calls.length > 0);

    // Re-sending right after a stop is ordinary user behavior, and it builds a NEW
    // ActiveStream on the same session key. Without the identity guard the first turn's
    // deadline would promote against this session — evicting the engine the new turn is
    // running on.
    clientSocket.emit('chat:send', { content: 'second turn', workingDirectory: '/test/path', sessionId: SESSION_ID });
    await waitFor(() => mockState.sends.length === 2);
    const secondSend = mockState.sends[1];

    await sleep(STOP_REACH_DEADLINE_MS + 1500);

    expect(stopLines(mockState.logSpies.warn).filter((l) => l.includes('promoted to hard stop'))).toHaveLength(0);
    expect(secondSend.options.abortController.signal.aborted).toBe(false);
    expect(isSessionStreaming(SESSION_ID)).toBe(true);
  }, 15000);

  // ── (e) healthy interrupt (AC6) ────────────────────────────────────────────

  it('(e) an interrupt that ends the turn is NOT promoted — the session keeps its engine', async () => {
    // LIMIT OF THIS CASE: the mocked interrupt ends the turn IMMEDIATELY, so this locks
    // only that the promotion is conditional — never that STOP_REACH_DEADLINE_MS is long
    // enough for a real interrupt. Nothing with a mocked engine can show that; scenario
    // C-07-05's log expectation ("no promotion warn, 'reached in time' info present") is
    // where a too-short deadline would surface.
    mockState.isLiveImpl = () => true;
    mockState.interruptSpy = vi.fn(async () => {
      mockState.sends[0].resolve({ done: false });
    });
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    clientSocket.emit('chat:abort');
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    await sleep(STOP_REACH_DEADLINE_MS + 800);

    expect(mockState.sends[0].options.abortController.signal.aborted).toBe(false);
    expect(stopLines(mockState.logSpies.warn).filter((l) => l.includes('promoted to hard stop'))).toHaveLength(0);
    expect(stopLines(mockState.logSpies.info).some((l) => l.includes('reached in time'))).toBe(true);
    expect(getTurnOutcome(SESSION_ID)?.outcome).toBe('aborted');
  }, 15000);

  // ── (f) path log (AC5) ─────────────────────────────────────────────────────

  it('(f) the [STOP] path log carries entry, decision and liveness for both routes', async () => {
    mockState.isLiveImpl = () => false;
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    clientSocket.emit('chat:abort');
    await waitFor(() => mockState.sends[0].options.abortController.signal.aborted);

    const lines = stopLines(mockState.logSpies.info);
    // Asserted by AXIS, not by exact wording, so rephrasing a log line does not break it.
    const entry = lines.find((l) => l.includes('chat:abort received'));
    expect(entry).toBeDefined();
    expect(entry).toContain(`session=${SESSION_ID}`);
    expect(entry).toContain('status=running');

    const decision = lines.find((l) => l.includes('decision:'));
    expect(decision).toBeDefined();
    expect(decision).toContain('strategy=abort');
    expect(decision).toContain('liveness=dead');
    expect(decision).toContain('canInterrupt=true');
    expect(decision).toContain('reason=user-abort');
  });

  it('(f2) a stop that does nothing still leaves a trace', async () => {
    // A silent no-op was read as "the user never pressed Stop" in forensics.
    const socket = await connectClient();
    extraSockets.push(socket);
    socket.emit('chat:abort');
    await waitFor(() => stopLines(mockState.logSpies.info).some((l) => l.includes('chat:abort ignored')));
  });

  // ── (g) dead-engine timeout keeps its label (AC6) ──────────────────────────

  it('(g) a dead engine hard-stopped by the inactivity timeout is still recorded as a timeout', async () => {
    // Design decision 10: liveness decides the stop PRIMITIVE, never the turn's label.
    // If it leaked into the label, this turn would be filed as success/error — a stop
    // that reached but lied about what happened.
    mockState.isLiveImpl = () => false;
    mockState.getPrefsImpl = vi.fn().mockResolvedValue({
      theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 5000,
    });
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    // The hanging engine produces no activity → the timer fires at ~5s and, with a dead
    // engine, routes to a hard abort rather than interrupt.
    await waitFor(() => mockState.sends[0].options.abortController.signal.aborted, 10000);
    expect(mockState.interruptSpy).not.toHaveBeenCalled();
    expect(mockState.sends[0].options.abortController.signal.reason).toBe('timeout');

    await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
    expect(getTurnOutcome(SESSION_ID)!.outcome).toBe('timeout');
  }, 20000);

  // ── (h) the AC3 wiring seam ────────────────────────────────────────────────

  it('(h) a stop pressed DURING a background hold ends the hold, without waiting for the deadline', async () => {
    // The seam that was actually broken, and the one place the two halves meet. The poller
    // has always re-checked every iteration (its own suite proves it honours the signal)
    // and the predicate has always returned the right booleans (the pure suite proves
    // that) — what was missing was the browser path handing a `keepRunning` over at all,
    // so a hold ignored the Stop button for its full 30 minute cap.
    //
    // The interrupt route is what makes this sharp: it deliberately never touches the abort
    // signal, so the poller's OTHER exit stays closed and only `keepRunning` can end the
    // hold. Drop the argument and the hold survives until the reach deadline promotes the
    // stop instead — which is why the decisive assertions below are the two log lines, not
    // the clock.
    mockState.isLiveImpl = () => true;
    const SESSION_ID = crypto.randomUUID();

    // Main generation ENDS while a background task is still pending — the state the amber
    // waiting card represents, and the only one that reaches the hold.
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      callbacks.onTaskStarted?.({ taskId: 'task-1', toolUseId: 'tu-held-1', taskType: 'bash' });
      mockState.sends.push({ options, resolve: () => {} });
      return { done: true };
    });
    clientSocket = await connectClient();
    clientSocket.emit('session:join', SESSION_ID);
    await sleep(50);
    clientSocket.emit('chat:send', { content: 'launch a background task', workingDirectory: '/test/path', sessionId: SESSION_ID });

    // Parked in the hold: the poller announced the wait and the turn is still running.
    await waitFor(() => bgLines(mockState.logSpies.info).some((l) => l.includes('waiting for 1 background task')));
    expect(isSessionStreaming(SESSION_ID)).toBe(true);

    clientSocket.emit('chat:abort');

    await waitFor(() => bgLines(mockState.logSpies.info).some((l) => l.includes('background wait interrupted')));
    await waitFor(() => !isSessionStreaming(SESSION_ID));

    // Ended by the hold's own stop check, not by a promoted hard stop. A dropped argument
    // inverts exactly these two lines.
    expect(stopLines(mockState.logSpies.warn).filter((l) => l.includes('promoted to hard stop'))).toHaveLength(0);
    expect(stopLines(mockState.logSpies.info).some((l) => l.includes('reached in time'))).toBe(true);
  }, 15000);

  // ── (i) a promotion does not leave contradictory evidence ──────────────────

  it('(i) a promoted stop never also reports that it reached in time', async () => {
    // The two promotion routes share a vocabulary but not a trigger. This one fires from
    // the interrupt's own rejection, while the deadline timer is still armed — so if the
    // promotion does not disarm it, the turn end settles the timer and logs "reached in
    // time" about a turn that was promoted seconds earlier. That line is the one C-07-05
    // reads as its evidence that the deadline is long enough, so a false positive there is
    // worse than no line at all. (The other branch of the same omission: if the abort does
    // not end the turn, the deadline promotes a second time.)
    mockState.isLiveImpl = () => true;
    mockState.interruptSpy = vi.fn().mockRejectedValue(new Error('interrupt exploded'));
    const SESSION_ID = crypto.randomUUID();
    await startTurn(SESSION_ID);

    clientSocket.emit('chat:abort');
    await waitFor(() => mockState.sends[0].options.abortController.signal.aborted);
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    // Past the deadline the disarmed timer would otherwise have fired at.
    await sleep(STOP_REACH_DEADLINE_MS + 800);

    const promotions = stopLines(mockState.logSpies.warn).filter((l) => l.includes('promoted to hard stop'));
    expect(promotions).toHaveLength(1);
    expect(promotions[0]).toContain('cause=interrupt-threw');
    expect(stopLines(mockState.logSpies.info).some((l) => l.includes('reached in time'))).toBe(false);
  }, 15000);

  // ── (j) a stop during the turn's setup (SR-A v2 #1) ────────────────────────

  it('(j) a stop pressed before the engine is attached is honored before the send — even on an engine deaf to the abort', async () => {
    // The engine below never looks at the abort signal — the shape of a reused resident engine,
    // whose live query was built by an earlier turn and is not wired to this turn's controller.
    // The stop lands in the setup's awaits (the preferences read is held open), when there is
    // no engine to interrupt yet; it used to raise the flag only, and the send then ran the
    // whole turn the user had stopped.
    let releasePrefs!: () => void;
    const prefsGate = new Promise<void>((r) => { releasePrefs = r; });
    const prefs = { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000 };
    mockState.getPrefsImpl = vi.fn(async () => { await prefsGate; return prefs; });
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      return await new Promise<{ done: boolean }>((resolve) => { mockState.sends.push({ options, resolve }); });
    });
    const SESSION_ID = crypto.randomUUID();
    clientSocket = await connectClient();
    clientSocket.emit('session:join', SESSION_ID);
    await sleep(50);
    clientSocket.emit('chat:send', { content: 'oops', workingDirectory: '/test/path', sessionId: SESSION_ID });
    await waitFor(() => isSessionStreaming(SESSION_ID));

    clientSocket.emit('chat:abort');
    await sleep(100);
    releasePrefs();

    await waitFor(() => !isSessionStreaming(SESSION_ID));
    expect(mockState.sendImpl).not.toHaveBeenCalled();
  });

  // ── (k) a stop that ends the engine's in-stream hold (RU-01.1.1 v2 #13) ────

  it('(k) a stop heard by the engine hold ends the turn in time, and the eviction it forces is named as the stop', async () => {
    // The engine (chatService → streamHandler) now ends its background hold on the
    // interrupt itself; a read it leaves parked still evicts the resident engine. The
    // eviction must not be logged as a grace expiry — and the stop must not promote.
    mockState.isLiveImpl = () => true;
    mockState.resident = true;
    const SESSION_ID = crypto.randomUUID();
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      // The background Bash the hold waits on, pending in this turn's ledger.
      callbacks.onTaskStarted?.({ toolUseId: 'tu-bg-bash', taskId: 'task-bg-1', taskType: 'local_bash' });
      callbacks.onBackgroundState?.({ waiting: true, pendingCount: 1 });
      return await new Promise<{ done: boolean }>((resolve) => {
        mockState.sends.push({ options, resolve });
        mockState.interruptSpy = vi.fn(async () => {
          mockState.holdExpired = true; // streamHandler.holdStopped, folded in by chatService
          callbacks.onBackgroundState?.({ waiting: false, pendingCount: 0 });
          callbacks.onComplete?.({ id: 'held', sessionId: options.sessionId, content: 'working on it', done: true });
          resolve({ done: true });
        });
      });
    });
    clientSocket = await connectClient();
    clientSocket.emit('session:join', SESSION_ID);
    await sleep(50);
    clientSocket.emit('chat:send', { content: 'launch a background task', workingDirectory: '/test/path', sessionId: SESSION_ID });
    await waitFor(() => isSessionStreaming(SESSION_ID) && mockState.sends.length > 0);

    clientSocket.emit('chat:abort');
    await waitFor(() => !isSessionStreaming(SESSION_ID));

    expect(stopLines(mockState.logSpies.warn).filter((l) => l.includes('promoted to hard stop'))).toHaveLength(0);
    expect(stopLines(mockState.logSpies.info).some((l) => l.includes('reached in time'))).toBe(true);
    const evictionLines = () => mockState.logSpies.info.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[RESIDENCY] evicting after'));
    await waitFor(() => evictionLines().length > 0);
    const evictions = evictionLines();
    expect(evictions).toHaveLength(1);
    expect(evictions[0]).toContain('a stop ended a background hold');
    // The ledger drop the same flag drives names the stop too (RU-01.1.1 v2 verify8 신규-E).
    const ledgerDrops = mockState.logSpies.warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('condemned this turn'));
    expect(ledgerDrops).toHaveLength(1);
    expect(ledgerDrops[0]).toContain('a stop that ended the background hold');
    expect(ledgerDrops[0]).toContain('bg-bash(task-started');
    expect(ledgerDrops[0]).not.toContain('tracker-hold expiry');
  });

  // ── (l) MCP-call orphans however the turn ends (RU-01.1.1 v2 #12) ───────────

  describe('(l) open MCP calls at the turn end are recorded as unanswered', () => {
    let recorded: Array<Record<string, unknown>>;
    beforeEach(() => {
      recorded = [];
      vi.spyOn(observabilityService, 'recordCall').mockImplementation(async (r) => { recorded.push(r as never); });
    });
    afterEach(() => { vi.mocked(observabilityService.recordCall).mockRestore(); });
    const orphan = expect.objectContaining({ id: 'tu-open', durationMs: null, resultBytes: null, success: null, projectSlug: 'test-slug' });

    it('(l1) the engine dies mid-tool — the stream throws, no result callback runs', async () => {
      const SESSION_ID = crypto.randomUUID();
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit?.(options.sessionId, {});
        callbacks.onToolUse?.({ id: 'tu-open', name: 'mcp__pw__navigate', input: {}, status: 'pending' });
        throw new Error('Claude Code process terminated by signal SIGKILL');
      });
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      clientSocket.emit('chat:send', { content: 'navigate', workingDirectory: '/test/path', sessionId: SESSION_ID });

      await waitFor(() => recorded.length > 0);
      await sleep(50);
      expect(recorded).toEqual([orphan]);
    });

    it('(l2) a Stop while the tool runs — the engine filler result is not a failed call', async () => {
      mockState.isLiveImpl = () => true;
      const SESSION_ID = crypto.randomUUID();
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit?.(options.sessionId, {});
        callbacks.onToolUse?.({ id: 'tu-open', name: 'Bash', input: { command: 'npm test' }, status: 'pending' });
        return await new Promise<{ done: boolean }>((resolve) => {
          mockState.sends.push({ options, resolve });
          mockState.interruptSpy = vi.fn(async () => {
            // What the engine sends on an interrupt: a refusal filled into the open tool,
            // then the interrupted turn's error result.
            callbacks.onToolResult?.('tu-open', { success: false, error: 'The user does not want to proceed with this tool use.' });
            callbacks.onResultError?.({ subtype: 'error_during_execution' });
            callbacks.onComplete?.({ id: 'r', sessionId: options.sessionId, content: '', done: true, isError: true });
            resolve({ done: true });
          });
        });
      });
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await sleep(50);
      clientSocket.emit('chat:send', { content: 'run tests', workingDirectory: '/test/path', sessionId: SESSION_ID });
      await waitFor(() => mockState.sends.length > 0);

      clientSocket.emit('chat:abort');
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      await waitFor(() => recorded.length > 0);
      await sleep(50);
      expect(recorded).toEqual([orphan]);
    });
  });
});
