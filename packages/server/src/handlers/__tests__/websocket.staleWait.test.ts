/* eslint-disable @typescript-eslint/no-explicit-any -- the engine/callback mocks are
   structural stand-ins for SDK shapes; typing them adds noise without adding safety. */
/**
 * Story 47.3: waits that CAN'T resolve (AC2 order inversion, AC3 one shared bound,
 * AC5 observable waits) and the no-regression axis (AC6).
 *
 * Harness copied from websocket.stopReach.test.ts (mocked engine + the real
 * initializeWebSocket on an ephemeral port + a full fs mock) and specialized on the WAIT
 * axis. Two deliberate differences:
 *
 *  - the mocked engine sets `lastTurnTrackerHoldExpired` the way the real one does — inside
 *    sendMessageWithCallbacks, before returning — because that flag is the single predicate
 *    both the expiry hand-off (backgroundTaskService adoption; formerly the reaper) and
 *    this story's ledger-drop hang off.
 *  - the POLLER is mocked and its options captured. The story's assertion has to be "the
 *    poller was never CALLED", not "the wait finished quickly": a mocked wait is fast by
 *    construction, so a duration-based assertion would pass with the fix reverted. Same
 *    reason the bound assertion reads the captured `timeoutMs` instead of comparing
 *    constants.
 *
 * Queue coverage note: the fourth wait entry point is the queue runner, which never passes
 * through this file's handler and cannot be driven from this harness (queueService is
 * mocked out here). Its equivalents of (a) and (c) live in
 * services/__tests__/queueService.test.ts under the same story heading — the two files are
 * one case list split by harness, not by intent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { statSync } from 'fs';
import {
  initializeWebSocket,
  spawnSessionTurn,
  pushChainItems,
  isSessionStreaming,
} from '../websocket.js';
import { LEDGER_HOLD_INACTIVITY_MS } from '../../services/streamHandler.js';
import { resetTurnLedger } from '../../utils/sessionTurnLedger.js';

const { mockState } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    /** What the engine reports for THIS turn's tracker-hold grace expiry. */
    holdExpired: false,
    getPrefsImpl: vi.fn() as any,
    sends: [] as Array<{ options: any; resolve: (value: { done: boolean }) => void }>,
    /** Every options object the background poller was invoked with. */
    pollerCalls: [] as any[],
    /** RU-01.2.1 v2 #57: when set, the poller's result (a watch test holds it open). */
    pollerImpl: undefined as undefined | ((opts: any) => Promise<boolean>),
    /** RU-01.2.1 v2 #57: what the engine's interrupt does (a held send ends on it). */
    onInterrupt: undefined as undefined | (() => void),
    logSpies: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
  };
  return { mockState };
});

vi.mock('../../utils/backgroundTaskPoller.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/backgroundTaskPoller.js')>();
  return {
    ...actual,
    waitForBackgroundTasksAndFollowUp: vi.fn(async (opts: any) => {
      mockState.pollerCalls.push(opts);
      return mockState.pollerImpl ? mockState.pollerImpl(opts) : true;
    }),
  };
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
    /** Real shape: assigned inside the send, from the stream handler's verdict. */
    lastTurnTrackerHoldExpired = false;
    async sendMessageWithCallbacks(...args: unknown[]) {
      const result = await mockState.sendImpl(...args);
      this.lastTurnTrackerHoldExpired = mockState.holdExpired;
      return result;
    }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
    /** Resident-capable like the real engine (RU-01.2.1 v2 #57 watches a resident engine). */
    setResident() {}
    isLive() { return true; }
    interrupt() { mockState.onInterrupt?.(); return Promise.resolve(undefined); }
    close() { return Promise.resolve(undefined); }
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

describe('Story 47.3: waits that cannot resolve', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const extraSockets: ClientSocket[] = [];
  // Ports are per-file and the runner parallelises files — 3093 is taken by
  // websocket.directCommandResult.test.ts, which only shows up in a full run.
  const TEST_PORT = 3091;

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

  const bgLines = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('[BG-WAIT'));

  /**
   * A turn whose main generation ENDS with a background task still pending — the amber
   * waiting-card state, and the only shape that reaches a post-turn wait at all.
   */
  function backgroundLaunchingSend(toolUseId = 'tu-held-1'): void {
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      callbacks.onTaskStarted?.({ taskId: 'task-1', toolUseId, taskType: 'bash' });
      mockState.sends.push({ options, resolve: () => {} });
      return { done: true };
    });
  }

  async function sendTurn(sessionId: string, content = 'launch a background task'): Promise<void> {
    clientSocket = await connectClient();
    clientSocket.emit('session:join', sessionId);
    await sleep(50);
    clientSocket.emit('chat:send', { content, workingDirectory: '/test/path', sessionId });
  }

  beforeEach(async () => {
    resetTurnLedger();
    mockState.sendImpl = vi.fn().mockResolvedValue({ done: true });
    mockState.holdExpired = false;
    mockState.sends = [];
    mockState.pollerCalls = [];
    mockState.pollerImpl = undefined;
    mockState.onInterrupt = undefined;
    for (const spy of Object.values(mockState.logSpies)) spy.mockClear();
    mockState.getPrefsImpl = vi.fn().mockResolvedValue({
      theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000,
    });
    (statSync as any).mockReturnValue({ size: 10, mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) });

    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterEach(async () => {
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

  // ── (a) the order inversion, on the browser chat path ──────────────────────

  it('(a) an EXPIRED turn does not start the poller at all — it drops the ledger instead', async () => {
    // The defect: the expiry schedules a reap of the engine's process tree, and then the
    // turn waited up to 30 minutes for completion notices from the tasks it had just
    // condemned. The assertion is call-presence, never duration: the poller is mocked, so
    // "it finished fast" would be true with the fix reverted.
    mockState.holdExpired = true;
    backgroundLaunchingSend();
    const SESSION_ID = crypto.randomUUID();
    await sendTurn(SESSION_ID);

    // Wait for the turn to have RUN before judging — `isSessionStreaming` is false
    // before it starts too, so waiting on that alone would pass vacuously.
    await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    expect(mockState.pollerCalls).toHaveLength(0);

    // AC5: the drop names WHAT it dropped, so a post-mortem needs no JSONL dig.
    const dropped = bgLines(mockState.logSpies.warn).filter((l) => l.includes('condemned'));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain('task-started');
  }, 15000);

  it('(a2) a FAILED turn (fatal API error rides the same flag) never entered a wait to begin with', async () => {
    // `lastTurnTrackerHoldExpired` is `trackerHoldExpired || fatalApiError`, so the drop
    // condition covers error turns too. That is deliberate — narrowing it would split the
    // predicate away from the expiry hand-off's, which is the drift this story removes. This case
    // pins that the wider condition is harmless: a failed turn never calls markMainEnded,
    // so it could not have been waiting, and dropping an unreachable ledger changes nothing.
    mockState.holdExpired = true;
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      callbacks.onTaskStarted?.({ taskId: 'task-err', toolUseId: 'tu-err-1', taskType: 'bash' });
      return { done: false }; // the shape handleChatSend classifies as a failed turn
    });
    const SESSION_ID = crypto.randomUUID();
    await sendTurn(SESSION_ID, 'a turn that fails');

    await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    expect(mockState.pollerCalls).toHaveLength(0);
  }, 15000);

  // ── (b) the same machinery on a healthy turn is untouched (AC6) ────────────

  it('(b) a normal turn still waits — with the pending task handed to the poller', async () => {
    mockState.holdExpired = false;
    backgroundLaunchingSend('tu-alive-1');
    const SESSION_ID = crypto.randomUUID();
    await sendTurn(SESSION_ID);

    await waitFor(() => mockState.pollerCalls.length > 0);
    const opts = mockState.pollerCalls[0];
    expect(opts.tracker.hasPending('tu-alive-1')).toBe(true);
    expect(typeof opts.keepRunning).toBe('function');
    expect(bgLines(mockState.logSpies.warn).filter((l) => l.includes('condemned'))).toHaveLength(0);
  }, 15000);

  // ── (c) one bound for both safety nets (AC3) ──────────────────────────────

  it('(c) the watchdog preference moves the POLLER bound, not just the stream-side hold', async () => {
    // Before this story the preference reached only the ledger hold: a user on a 45-minute
    // watchdog got 45 minutes on one net and a hardcoded 30 on the other. Asserting the
    // value that actually reaches the poller — not a comparison between two constants — is
    // what makes this case fail if the wiring is dropped.
    mockState.getPrefsImpl = vi.fn().mockResolvedValue({
      theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000,
      backgroundWatchdogMinutes: 45,
    });
    backgroundLaunchingSend('tu-bound-1');
    const SESSION_ID = crypto.randomUUID();
    await sendTurn(SESSION_ID);

    await waitFor(() => mockState.pollerCalls.length > 0);
    expect(mockState.pollerCalls[0].timeoutMs).toBe(45 * 60_000);
  }, 15000);

  it('(c2) with no preference set, both nets fall back to the SAME default', async () => {
    backgroundLaunchingSend('tu-bound-2');
    const SESSION_ID = crypto.randomUUID();
    await sendTurn(SESSION_ID);

    await waitFor(() => mockState.pollerCalls.length > 0);
    // Either the call passes the resolved default explicitly or it omits the option and the
    // poller's own imported default applies — both are the ledger constant, never a second
    // literal. (`resolveLedgerHoldInactivityMs(undefined)` is that constant.)
    const passed = mockState.pollerCalls[0].timeoutMs;
    expect(passed === undefined || passed === LEDGER_HOLD_INACTIVITY_MS).toBe(true);
  }, 15000);

  // ── (e) the other two browser wait entry points ───────────────────────────

  it('(e1) an expired CHAIN DRAIN turn does not start the poller either', async () => {
    // Without this case, applying the AC2 fix to chat:send alone turns the whole suite
    // green while the chain path keeps manufacturing orphans — i.e. the tests would be
    // certifying the defect. Three browser entries share one predicate; all three are
    // locked, or none of them are.
    mockState.holdExpired = true;
    backgroundLaunchingSend('tu-chain-1');
    const SESSION_ID = crypto.randomUUID();

    const res = pushChainItems(SESSION_ID, ['drained prompt'], { workingDirectory: '/test/path' });
    expect(res).toEqual({ ok: true, chainLength: 1 });

    // The drain fires after its 1s schedule delay.
    await waitFor(() => bgLines(mockState.logSpies.warn).some((l) => l.includes('condemned')), 8000);
    expect(mockState.pollerCalls).toHaveLength(0);
  }, 15000);

  it('(e2) an expired SPAWN turn does not start the poller either', async () => {
    mockState.holdExpired = true;
    backgroundLaunchingSend('tu-spawn-1');

    const res = await spawnSessionTurn({
      prompt: 'spawned turn',
      workingDirectory: '/test/path',
      projectSlug: 'test-slug',
      permissionMode: 'default',
    });
    expect(res.ok).toBe(true);

    await waitFor(() => bgLines(mockState.logSpies.warn).some((l) => l.includes('condemned')), 8000);
    expect(mockState.pollerCalls).toHaveLength(0);
  }, 15000);

  // ── cycle blocking: 47.1 + 47.3 AC2 together (epic DoD) ───────────────────

  it('an expired turn leaves no orphan, and the NEXT turn streams normally', async () => {
    // The epic's DoD names one check that neither story can satisfy alone. 47.1 defends the
    // CONSUMER — a stale result arriving before this turn's anchor is discarded. 47.3 AC2
    // removes the PRODUCER — the turn stops waiting for tasks it condemned, so the "stopped"
    // notices that a later boot injects (and the synthetic results that ride 21-28ms behind
    // them, §29(d)) are never manufactured in the first place. Verifying only one half
    // leaves the loop open: 47.1 alone keeps producing orphans, 47.3 alone has no defence
    // against the ones already on disk.
    mockState.holdExpired = true;
    backgroundLaunchingSend('tu-orphan-1');
    const SESSION_ID = crypto.randomUUID();
    await sendTurn(SESSION_ID, 'turn one, expires with a background task');

    await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
    await waitFor(() => bgLines(mockState.logSpies.warn).some((l) => l.includes('condemned')));
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    expect(mockState.pollerCalls).toHaveLength(0);

    // Turn 2 on the same session: a healthy turn that produces output.
    mockState.holdExpired = false;
    const chunks: string[] = [];
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit?.(options.sessionId, {});
      callbacks.onTextChunk?.({ sessionId: options.sessionId, messageId: 'm2', content: 'second turn output', done: false });
      return { done: true };
    });
    clientSocket.on('chat:chunk', (data: any) => chunks.push(String(data?.content ?? '')));
    clientSocket.emit('chat:send', { content: 'turn two', workingDirectory: '/test/path', sessionId: SESSION_ID });

    await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    // The second turn ran on its own terms: no leftover wait, no ledger inherited from the
    // expired turn.
    expect(mockState.pollerCalls).toHaveLength(0);
    expect(bgLines(mockState.logSpies.warn).filter((l) => l.includes('condemned'))).toHaveLength(1);
  }, 20000);

  // ── RU-01.2.1 v2 #57: a stopped turn's detached follow-up reaches the open screens ──

  describe('RU-01.2.1 v2 #57 (G-3 r10-88): the follow-up after a stop', () => {
    /** A turn that launches a background task and runs until the engine is interrupted. */
    function stoppableBackgroundSend(toolUseId: string, canUseToolOut?: { fn?: any }): void {
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any, canUseTool: any) => {
        callbacks.onSessionInit?.(options.sessionId, {});
        callbacks.onTaskStarted?.({ taskId: `task-${toolUseId}`, toolUseId, taskType: 'bash' });
        if (canUseToolOut) canUseToolOut.fn = canUseTool;
        await new Promise<void>((resolve) => { mockState.onInterrupt = resolve; });
        mockState.onInterrupt = undefined;
        return { done: true };
      });
    }

    /** Hold every watch open until the test settles it. */
    function holdWatches(): Array<{ opts: any; settle: (v: boolean) => void }> {
      const watches: Array<{ opts: any; settle: (v: boolean) => void }> = [];
      mockState.pollerImpl = (opts: any) => new Promise<boolean>((resolve) => {
        watches.push({ opts, settle: resolve });
      });
      return watches;
    }

    async function stopTurn(sessionId: string): Promise<void> {
      clientSocket.emit('chat:abort');
      await waitFor(() => !isSessionStreaming(sessionId));
    }

    it('① a stop over a pending background task arms a watch; the follow-up opens a turn, streams live and ends with the list', async () => {
      const watches = holdWatches();
      stoppableBackgroundSend('tu-stop-1');
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => mockState.sendImpl.mock.calls.length > 0 && !!mockState.onInterrupt);
      const statuses: any[] = [];
      const chunks: string[] = [];
      const notices: any[] = [];
      clientSocket.on('stream:status', (d: any) => statuses.push(d));
      clientSocket.on('message:chunk', (d: any) => chunks.push(String(d?.content ?? '')));
      clientSocket.on('system:task-notification', (d: any) => notices.push(d));
      await stopTurn(SESSION_ID);

      // The stop did not hold the turn on the task, but the transcript tail is watched.
      await waitFor(() => watches.length === 1);
      const { opts, settle } = watches[0];
      expect(typeof opts.onFirstNotification).toBe('function');
      expect(opts.callbacks).toBeUndefined();
      expect(opts.tracker.hasPending('tu-stop-1')).toBe(true);
      expect(opts.keepRunning()).toBe(true);
      // Holding no turn: nothing streams until the follow-up begins.
      expect(isSessionStreaming(SESSION_ID)).toBe(false);

      // The engine resumes on the task's notice: the screen is told a turn runs, and sees it live.
      const callbacks = await opts.onFirstNotification();
      expect(callbacks).toBeDefined();
      expect(isSessionStreaming(SESSION_ID)).toBe(true);
      await waitFor(() => statuses.some((s) => s.active === true && s.sessionId === SESSION_ID));
      callbacks.onTaskNotification({ taskId: 'task-tu-stop-1', status: 'killed', summary: 'stopped', toolUseId: 'tu-stop-1' });
      callbacks.onTextChunk({ sessionId: '', messageId: 'bg-t0', content: 'the follow-up answer', done: false });
      await waitFor(() => chunks.includes('the follow-up answer') && notices.length === 1);
      expect(opts.keepRunning()).toBe(true);

      // The follow-up reaches end_turn with nothing left: the turn ends.
      settle(true);
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      // Nothing re-arms after a follow-up that was not stopped.
      await sleep(100);
      expect(watches).toHaveLength(1);
    }, 20000);

    it('② Stop on the follow-up stops it, and the tasks still pending arm the next watch', async () => {
      const watches = holdWatches();
      stoppableBackgroundSend('tu-stop-2');
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => !!mockState.onInterrupt);
      await stopTurn(SESSION_ID);
      await waitFor(() => watches.length === 1);
      const first = watches[0];
      await first.opts.onFirstNotification();
      expect(isSessionStreaming(SESSION_ID)).toBe(true);

      let interrupted = false;
      mockState.onInterrupt = () => { interrupted = true; };
      clientSocket.emit('chat:abort');
      await waitFor(() => interrupted);
      expect(first.opts.keepRunning()).toBe(false);
      first.settle(false);
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      await waitFor(() => watches.length === 2);
      expect(watches[1].opts.tracker.hasPending('tu-stop-2')).toBe(true);
      expect(watches[1].opts.keepRunning()).toBe(true);
    }, 20000);

    it('③ a new turn on the conversation releases the watch — nothing opens for it afterwards', async () => {
      const watches = holdWatches();
      stoppableBackgroundSend('tu-stop-3');
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => !!mockState.onInterrupt);
      await stopTurn(SESSION_ID);
      await waitFor(() => watches.length === 1);

      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit?.(options.sessionId, {});
        return { done: true };
      });
      clientSocket.emit('chat:send', { content: 'next message', workingDirectory: '/test/path', sessionId: SESSION_ID });
      await waitFor(() => mockState.sendImpl.mock.calls.length > 0);
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      expect(watches[0].opts.keepRunning()).toBe(false);
      expect(await watches[0].opts.onFirstNotification()).toBeUndefined();
      expect(isSessionStreaming(SESSION_ID)).toBe(false);
      watches[0].settle(false);
    }, 20000);

    it('④ the engine going away releases the watch', async () => {
      const { evictResidentEngine } = await import('../websocket.js');
      const watches = holdWatches();
      stoppableBackgroundSend('tu-stop-4');
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => !!mockState.onInterrupt);
      await stopTurn(SESSION_ID);
      await waitFor(() => watches.length === 1);
      expect(watches[0].opts.keepRunning()).toBe(true);
      await evictResidentEngine(SESSION_ID);
      expect(watches[0].opts.keepRunning()).toBe(false);
      watches[0].settle(false);
    }, 20000);

    it('⑤ a card the follow-up raised before its first notice is adopted — the watch, not the card, ends the stream', async () => {
      const watches = holdWatches();
      const held: { fn?: any } = {};
      stoppableBackgroundSend('tu-stop-5', held);
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => !!mockState.onInterrupt);
      await stopTurn(SESSION_ID);
      await waitFor(() => watches.length === 1);
      const { opts, settle } = watches[0];

      const requests: any[] = [];
      clientSocket.on('permission:request', (r: any) => requests.push(r));
      const answer = held.fn('Bash', { command: 'ls' }, { toolUseID: 'tu-card-5', signal: new AbortController().signal });
      await waitFor(() => requests.length === 1);
      expect(isSessionStreaming(SESSION_ID)).toBe(true);
      expect(opts.keepRunning()).toBe(true);
      expect(await opts.onFirstNotification()).toBeDefined();

      clientSocket.emit('permission:respond', { requestId: 'tu-card-5', approved: true, interactionType: 'permission' });
      expect((await answer).behavior).toBe('allow');
      await sleep(150);
      expect(isSessionStreaming(SESSION_ID)).toBe(true); // the follow-up runs on
      settle(true);
      await waitFor(() => !isSessionStreaming(SESSION_ID));
    }, 20000);

    it('⑥ a turn that was not stopped keeps its own wait — no watch', async () => {
      backgroundLaunchingSend('tu-nostop-6');
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => mockState.pollerCalls.length > 0);
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      await sleep(100);
      expect(mockState.pollerCalls).toHaveLength(1);
      expect(mockState.pollerCalls[0].onFirstNotification).toBeUndefined();
      // A post-turn wait holds its turn for every task: no per-follow-up end.
      expect(mockState.pollerCalls[0].onFollowUpEnd).toBeUndefined();
    }, 20000);

    it('⑦ with two tasks left, the first follow-up ends its stream at its end; the watch goes on and the next notice reopens (verify56 신규-A)', async () => {
      const watches = holdWatches();
      mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
        callbacks.onSessionInit?.(options.sessionId, {});
        callbacks.onTaskStarted?.({ taskId: 'task-a', toolUseId: 'tu-stop-7a', taskType: 'bash' });
        callbacks.onTaskStarted?.({ taskId: 'task-b', toolUseId: 'tu-stop-7b', taskType: 'bash' });
        await new Promise<void>((resolve) => { mockState.onInterrupt = resolve; });
        mockState.onInterrupt = undefined;
        return { done: true };
      });
      const SESSION_ID = crypto.randomUUID();
      await sendTurn(SESSION_ID);
      await waitFor(() => !!mockState.onInterrupt);
      await stopTurn(SESSION_ID);
      await waitFor(() => watches.length === 1);
      const { opts, settle } = watches[0];
      expect(opts.tracker.pending).toBe(2);

      // Task A's notice: its follow-up runs as a turn.
      expect(await opts.onFirstNotification()).toBeDefined();
      expect(isSessionStreaming(SESSION_ID)).toBe(true);

      // A's follow-up reaches end_turn with B still pending: the turn ends, the input is free.
      opts.onFollowUpEnd();
      expect(opts.keepRunning()).toBe(true); // ending its own stream does not release the watch
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      expect(opts.keepRunning()).toBe(true);
      await sleep(100);
      expect(watches).toHaveLength(1); // the same watch goes on — nothing to re-arm

      // B's notice opens the next follow-up as a turn again; its end closes the watch.
      expect(await opts.onFirstNotification()).toBeDefined();
      expect(isSessionStreaming(SESSION_ID)).toBe(true);
      settle(true);
      await waitFor(() => !isSessionStreaming(SESSION_ID));
    }, 20000);
  });
});
