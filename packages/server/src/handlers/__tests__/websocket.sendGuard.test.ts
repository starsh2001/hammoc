/**
 * chat:send guard on a RUNNING stream (2026-09-13 incident).
 *
 * A direct send can only reach a running stream when the SENDER's client state
 * is stale — the client locks direct sends while it believes a turn is live.
 * The old handler honored the send by aborting the running turn and evicting
 * the resident engine ("another-client" replacement), which silently killed
 * background agents parked inside that engine during a Stop-hook hold.
 *
 * The guard rejects the send instead: `error` (TURN_IN_PROGRESS) first — its
 * client handler tears down the stale streaming state — then the same
 * stream:status / stream:buffer-replay payloads session:join emits for a live
 * stream, so the sender's UI snaps back to the running turn. The running turn
 * itself must be untouched, and a send after the turn ends must work normally.
 *
 * Harness mirrors websocket.spawn.test.ts (mocked engine via chatService, real
 * initializeWebSocket on an ephemeral test port).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { ERROR_CODES } from '@hammoc/shared';
import { initializeWebSocket, isSessionStreaming } from '../websocket.js';
import { stoppedTurnStore } from '../../services/stoppedTurnStore.js';

// Shared mock state
const { mockState } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    updateSessionIndexSpy: vi.fn().mockResolvedValue(undefined),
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

vi.mock('../../services/stoppedTurnStore.js', () => ({
  stoppedTurnStore: { remember: vi.fn(async () => {}), read: vi.fn(async () => []), move: vi.fn(async () => {}), forget: vi.fn(async () => {}) },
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
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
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
    sessionFileExists = vi.fn().mockReturnValue(false);
    getSessionIndexEntry = vi.fn().mockResolvedValue(null);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn().mockResolvedValue('claude');
    updateSessionIndex = (...args: unknown[]) => mockState.updateSessionIndexSpy(...args);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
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

describe('chat:send guard — a running stream rejects the send instead of being replaced', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const TEST_PORT = 3089;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? options.resume, {});
      return { done: true };
    });
    mockState.updateSessionIndexSpy.mockClear();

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

  it('rejects with TURN_IN_PROGRESS, resyncs the sender (error BEFORE stream:status), and leaves the running turn and its engine untouched', async () => {
    const SESSION_ID = crypto.randomUUID();
    let releaseTurn!: (v: { done: boolean }) => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? options.resume ?? SESSION_ID, {});
      if (content === 'hold turn') return new Promise((resolve) => { releaseTurn = resolve; });
      return { done: true };
    });

    clientSocket = await connectClient();
    clientSocket.emit('session:join', SESSION_ID);
    await new Promise((r) => setTimeout(r, 50));

    // Ordered event log — the guard's contract is error FIRST (the client's
    // error handler tears down streaming state), THEN the rebuild payloads.
    const received: Array<{ event: string; data: unknown }> = [];
    clientSocket.on('error', (data) => received.push({ event: 'error', data }));
    clientSocket.on('stream:status', (data) => received.push({ event: 'stream:status', data }));
    clientSocket.on('stream:buffer-replay', (data) => received.push({ event: 'stream:buffer-replay', data }));

    clientSocket.emit('chat:send', {
      content: 'hold turn',
      workingDirectory: '/test/path',
      sessionId: SESSION_ID,
    });
    await waitFor(() => isSessionStreaming(SESSION_ID));
    const engineCallsBefore = mockState.sendImpl.mock.calls.length;
    received.length = 0; // drop events from the first send's own lifecycle

    // The stale-state send: same session, while the turn is still running.
    clientSocket.emit('chat:send', {
      content: 'stale client send',
      workingDirectory: '/test/path',
      sessionId: SESSION_ID,
      resume: true,
    });

    await waitFor(() => received.some((e) => e.event === 'stream:status'));

    const errorIdx = received.findIndex((e) => e.event === 'error');
    const statusIdx = received.findIndex((e) => e.event === 'stream:status');
    const replayIdx = received.findIndex((e) => e.event === 'stream:buffer-replay');
    expect(errorIdx).toBeGreaterThanOrEqual(0);
    expect(received[errorIdx].data).toMatchObject({ code: ERROR_CODES.TURN_IN_PROGRESS });
    expect(statusIdx).toBeGreaterThan(errorIdx);
    expect(received[statusIdx].data).toMatchObject({ active: true, sessionId: SESSION_ID });
    expect(replayIdx).toBeGreaterThan(statusIdx);

    // The running turn is untouched: still streaming, and the engine was never
    // asked to run the rejected prompt (no second sendMessageWithCallbacks).
    expect(isSessionStreaming(SESSION_ID)).toBe(true);
    expect(mockState.sendImpl.mock.calls.length).toBe(engineCallsBefore);

    // After the turn ends normally, a resend goes through.
    releaseTurn({ done: true });
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    clientSocket.emit('chat:send', {
      content: 'send after turn end',
      workingDirectory: '/test/path',
      sessionId: SESSION_ID,
      resume: true,
    });
    await waitFor(() => mockState.sendImpl.mock.calls.length === engineCallsBefore + 1);
    expect(mockState.sendImpl.mock.calls[engineCallsBefore][0]).toBe('send after turn end');
    await waitFor(() => !isSessionStreaming(SESSION_ID));
  });

  it('RU-08 v2 verify43 #43 · #44: a stopped turn replaced by a re-send before its stop finished is kept, once, ending before the new message', async () => {
    const SESSION_ID = crypto.randomUUID();
    vi.mocked(stoppedTurnStore.remember).mockClear();
    let releaseStopped!: (v: { done: boolean }) => void;
    let resendAt = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId ?? options.resume ?? SESSION_ID, {});
      if (content === 'long answer') {
        callbacks.onTextChunk({ sessionId: SESSION_ID, messageId: 'msg-1', content: 'Paragraph 1: alpha', done: false });
        // The stop has not reached the engine yet: the turn stays running until released.
        return new Promise((resolve) => { releaseStopped = resolve; });
      }
      resendAt = Date.now();
      return { done: true };
    });

    clientSocket = await connectClient();
    clientSocket.emit('session:join', SESSION_ID);
    await new Promise((r) => setTimeout(r, 50));
    clientSocket.emit('chat:send', { content: 'long answer', workingDirectory: '/test/path', sessionId: SESSION_ID });
    await waitFor(() => isSessionStreaming(SESSION_ID));

    clientSocket.emit('chat:abort');
    await new Promise((r) => setTimeout(r, 50));
    expect(isSessionStreaming(SESSION_ID)).toBe(true); // still stopping
    clientSocket.emit('chat:send', { content: 'next message', workingDirectory: '/test/path', sessionId: SESSION_ID, resume: true });
    await waitFor(() => resendAt > 0);

    expect(stoppedTurnStore.remember).toHaveBeenCalledTimes(1);
    const [keptFor, record] = vi.mocked(stoppedTurnStore.remember).mock.calls[0];
    expect(keptFor).toBe(SESSION_ID);
    expect(Date.parse(record.endedAt)).toBeLessThanOrEqual(resendAt);
    expect(record.texts).toEqual(['Paragraph 1: alpha']);

    // The replaced turn's own end afterwards keeps nothing more.
    releaseStopped({ done: true });
    await waitFor(() => !isSessionStreaming(SESSION_ID));
    await new Promise((r) => setTimeout(r, 100));
    expect(stoppedTurnStore.remember).toHaveBeenCalledTimes(1);
  });
});
