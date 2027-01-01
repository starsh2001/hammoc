/**
 * RU-08 v2 #19 — a Codex send refused by another program's thread writer lock.
 *
 * The real CodexWriterLockService runs here with its process lookup and kill
 * replaced, so the whole server path is exercised: the refusal becomes a card
 * naming the holder (not the generic upstream text, not an engine fallback),
 * the person's send is kept, and the card's quit-and-resend ends only the
 * confirmed holder and sends the same message again once the lock is free.
 * Harness as websocket.engineFallback.test.ts (errors.js is the real one here).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { initializeWebSocket } from '../websocket.js';
import { SDKError, SDKErrorCode } from '../../utils/errors.js';
import { lastTurnErrorStore } from '../../services/lastTurnErrorStore.js';

const { mockState, mockHandleFailedTurn, lockFake } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
  };
  const mockHandleFailedTurn = vi.fn().mockResolvedValue(false);
  const lockFake = {
    /** Holder chains the next lookups return, in order (the last one repeats). */
    probeAnswers: [] as Array<Array<Array<{ pid: number; ppid: number | null; path: string; commandLine: string }>> | null>,
    kill: vi.fn(),
    /** While set, every lookup waits for it (verify38 #41 — a send that starts mid-retry). */
    probeGate: null as Promise<void> | null,
    /** projectService.takeResentFromDraftBySlug (RU-01.2.1 v2 verify41 #52). */
    takeResentFromDraft: vi.fn(),
    putBackResentDraft: vi.fn(),
  };
  return { mockState, mockHandleFailedTurn, lockFake };
});

vi.mock('../../services/codexWriterLockService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/codexWriterLockService.js')>();
  return {
    ...actual,
    codexWriterLockService: new actual.CodexWriterLockService({
      probe: async () => {
        if (lockFake.probeGate) await lockFake.probeGate;
        return lockFake.probeAnswers.length > 1 ? lockFake.probeAnswers.shift()! : lockFake.probeAnswers[0] ?? [];
      },
      kill: (pid: number) => lockFake.kill(pid),
      sleep: async () => {},
      codexHome: () => '/mock/.codex',
      releaseWaitMs: 50,
      pollMs: 1,
      settleMs: 0,
    }),
  };
});

vi.mock('../../services/engineFallbackService.js', () => ({
  engineFallbackService: {
    handleFailedTurn: (...args: unknown[]) => mockHandleFailedTurn(...args),
  },
}));

vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: {
    maybeScheduleAutoResume: vi.fn().mockResolvedValue({ outcome: 'disabled' }),
    noteTurnSuccess: vi.fn(),
    withdrawSessionAutoResume: vi.fn().mockResolvedValue(undefined),
  },
  classifyLimitNotice: () => 'usage-limit',
}));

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
    stampSend: vi.fn().mockReturnValue(undefined),
    lastSent: vi.fn().mockReturnValue(undefined),
    socketEdition: vi.fn().mockReturnValue(undefined),
    forgetSocket: vi.fn(),
    socketRecord: vi.fn().mockReturnValue(undefined),
    stampSocketSend: vi.fn().mockReturnValue(undefined),
  },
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
    sendMessageWithCallbacks() { return Promise.resolve({ done: true }); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
}));

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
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
    resolveCodexPath: vi.fn().mockReturnValue('C:\\mock\\codex.exe'),
    setRateLimitsBroadcast: vi.fn(),
  },
  codexHomeDir: () => '/mock/.codex',
}));

vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    sessionFileExists = vi.fn().mockReturnValue(true);
    getSessionIndexEntry = vi.fn().mockResolvedValue(null);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn().mockResolvedValue('codex');
    getCodexSessionSettings = vi.fn().mockResolvedValue(undefined);
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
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
    getEffectiveProvider: vi.fn().mockResolvedValue('codex'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
    checkBmadProject: vi.fn().mockResolvedValue(false),
    updateSessionPermission: vi.fn().mockResolvedValue(undefined),
    takeResentFromDraftBySlug: (...args: unknown[]) => lockFake.takeResentFromDraft(...args),
    putBackResentDraftBySlug: (...args: unknown[]) => lockFake.putBackResentDraft(...args),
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

const APP_CHAIN = [
  { pid: 4242, ppid: 4000, path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0_x64__abc\\app\\resources\\codex.exe', commandLine: 'codex.exe app-server' },
  { pid: 4000, ppid: 1, path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0_x64__abc\\app\\ChatGPT.exe', commandLine: 'ChatGPT.exe' },
];

describe('RU-08 v2 #19: Codex writer lock refusal', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  // 3083: unique across the handler suites (see websocket.limitAutoResume.test.ts).
  const TEST_PORT = 3083;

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
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function sendAndGetError(sessionId: string): Promise<any> {
    const error = new Promise((resolve) => clientSocket.once('error', resolve));
    clientSocket.emit('chat:send', {
      content: 'hello codex',
      workingDirectory: '/test/path',
      sessionId,
      resume: true,
      codexEffort: 'high',
    });
    return await Promise.race([error, new Promise((_, reject) => setTimeout(() => reject(new Error('no error event')), 3000))]);
  }

  function retry(sessionId: string, pid: number): Promise<unknown> {
    return new Promise((resolve) => {
      clientSocket.emit('codex:writer-lock:retry', { sessionId, pid }, resolve);
    });
  }

  const lockRefusal = (sessionId: string) =>
    new SDKError(`Codex RPC thread/resume failed: thread ${sessionId} already has an active writer`, SDKErrorCode.CODEX_WRITER_LOCKED);

  beforeEach(async () => {
    mockHandleFailedTurn.mockReset();
    mockHandleFailedTurn.mockResolvedValue(false);
    lockFake.kill.mockReset();
    lockFake.takeResentFromDraft.mockReset();
    lockFake.takeResentFromDraft.mockResolvedValue(null);
    lockFake.putBackResentDraft.mockReset();
    lockFake.putBackResentDraft.mockResolvedValue(undefined);
    lockFake.probeAnswers = [];
    lockFake.probeGate = null;
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
    clientSocket = await connectClient();
  });

  afterEach(async () => {
    if (clientSocket?.connected) clientSocket.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  it('the refusal card names the holder, folds the upstream text and keeps the send; no engine fallback', async () => {
    const SESSION_ID = crypto.randomUUID();
    lockFake.probeAnswers = [[APP_CHAIN]];
    mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });

    const err = await sendAndGetError(SESSION_ID);

    expect(err.codexWriterLock).toEqual({
      sessionId: SESSION_ID,
      holder: { kind: 'codex-app', pid: 4242 },
      canResend: true,
      detail: `Codex RPC thread/resume failed: thread ${SESSION_ID} already has an active writer`,
    });
    expect(err.message).not.toContain('already has an active writer');
    // Handed on with its own code, which the fallback's classifier refuses (the
    // other engine must not run a message the card can still resend here).
    await waitFor(() => mockHandleFailedTurn.mock.calls.length === 1);
    const failure = mockHandleFailedTurn.mock.calls[0][0].failure;
    expect(failure).toEqual({ kind: 'thrown', code: 'CODEX_WRITER_LOCKED' });
    const { classifyEngineFailure } = await vi.importActual<typeof import('../../services/engineFallbackService.js')>('../../services/engineFallbackService.js');
    expect(classifyEngineFailure(failure)).toBeNull();
  });

  it('quit-and-resend ends only the confirmed holder and sends the same message again', async () => {
    const SESSION_ID = crypto.randomUUID();
    lockFake.probeAnswers = [[APP_CHAIN]];
    mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
    await sendAndGetError(SESSION_ID);
    expect(mockState.sendImpl).toHaveBeenCalledTimes(1);

    // Held at the retry's look, gone after the kill.
    lockFake.probeAnswers = [[APP_CHAIN], []];
    mockState.sendImpl = vi.fn(async () => ({ done: true }));
    const result = await retry(SESSION_ID, 4242);

    expect(result).toEqual({ ok: true });
    expect(lockFake.kill).toHaveBeenCalledTimes(1);
    expect(lockFake.kill).toHaveBeenCalledWith(4242);
    await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
    const [content, , options] = mockState.sendImpl.mock.calls[0];
    expect(content).toBe('hello codex');
    expect(options).toMatchObject({ resume: SESSION_ID, codexEffort: 'high' });

    // The kept send went out — a second press has nothing to resend.
    expect(await retry(SESSION_ID, 4242)).toEqual({ ok: false, reason: 'expired' });
  });

  it('ends nothing when another process holds the lock now', async () => {
    const SESSION_ID = crypto.randomUUID();
    lockFake.probeAnswers = [[APP_CHAIN]];
    mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
    await sendAndGetError(SESSION_ID);

    const terminal = [{ pid: 777, ppid: 1, path: '/usr/local/bin/codex', commandLine: 'codex resume' }];
    lockFake.probeAnswers = [[terminal]];
    expect(await retry(SESSION_ID, 4242)).toEqual({ ok: false, reason: 'changed', holder: { kind: 'terminal', pid: 777 } });
    expect(lockFake.kill).not.toHaveBeenCalled();
  });

  it("a lock held by Hammoc's own process gets no quit offer and is never ended", async () => {
    const SESSION_ID = crypto.randomUUID();
    const own = [{ pid: 5151, ppid: process.pid, path: 'C:\\codex.exe', commandLine: 'codex.exe app-server' }, { pid: process.pid, ppid: 1, path: 'node.exe', commandLine: 'node server' }];
    lockFake.probeAnswers = [[own]];
    mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });

    const err = await sendAndGetError(SESSION_ID);
    expect(err.codexWriterLock.holder).toEqual({ kind: 'hammoc', pid: 5151 });
    expect(await retry(SESSION_ID, 5151)).toEqual({ ok: false, reason: 'not-allowed', holder: { kind: 'hammoc', pid: 5151 } });
    expect(lockFake.kill).not.toHaveBeenCalled();
  });

  it('a holder that cannot be found leaves the card without one', async () => {
    const SESSION_ID = crypto.randomUUID();
    lockFake.probeAnswers = [null];
    mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });

    const err = await sendAndGetError(SESSION_ID);
    expect(err.codexWriterLock.holder).toBeNull();
  });

  it('when the program takes the lock right back, the resent send says so (no automatic repeat)', async () => {
    const SESSION_ID = crypto.randomUUID();
    lockFake.probeAnswers = [[APP_CHAIN]];
    mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
    await sendAndGetError(SESSION_ID);

    // Free at the settle check, taken again by the time the resent turn resumes.
    lockFake.probeAnswers = [[APP_CHAIN], [], [], [APP_CHAIN]];
    const second = new Promise<{ codexWriterLock?: { reacquired?: boolean } }>((resolve) => clientSocket.once('error', resolve));
    expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
    const err = await second;
    expect(err.codexWriterLock?.reacquired).toBe(true);
    expect(mockState.sendImpl).toHaveBeenCalledTimes(2);
  });

  // RU-01.2.1 v2 verify38 #52: the lock refused the turn before the message reached the
  // Codex record — the tab that sent it gets its text back, whatever the card offers.
  describe('verify38 #52 the refused text goes back to the sending tab', () => {
    const OWN = [{ pid: 5151, ppid: process.pid, path: 'C:\\codex.exe', commandLine: 'codex.exe app-server' }, { pid: process.pid, ppid: 1, path: 'node.exe', commandLine: 'node server' }];

    for (const [name, answer] of [
      ['a holder with a quit button', [APP_CHAIN]],
      ['a holder that cannot be found', null],
      ["Hammoc's own process", [OWN]],
    ] as const) {
      it(`${name}: the sender's error carries the text, the card stays as it was`, async () => {
        const SESSION_ID = crypto.randomUUID();
        lockFake.probeAnswers = [answer as never];
        mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });

        const err = await sendAndGetError(SESSION_ID);
        expect(err).toMatchObject({ code: 'CHAT_ERROR', restoreContent: 'hello codex', restoreSource: 'send' });
        expect(err.codexWriterLock.sessionId).toBe(SESSION_ID);
        expect(err.message).not.toContain('already has an active writer');
      });
    }

    it('another tab viewing the conversation gets the card without the text', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      const watcher = await connectClient();
      try {
        clientSocket.emit('session:join', SESSION_ID, 'test-project');
        watcher.emit('session:join', SESSION_ID, 'test-project');
        await new Promise((r) => setTimeout(r, 150));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const watcherErrors: any[] = [];
        watcher.on('error', (e) => watcherErrors.push(e));

        const err = await sendAndGetError(SESSION_ID);
        expect(err.restoreContent).toBe('hello codex');
        await waitFor(() => watcherErrors.length > 0);
        expect(watcherErrors[0].codexWriterLock).toEqual(err.codexWriterLock);
        expect(watcherErrors[0].restoreContent).toBeUndefined();
        expect(watcherErrors[0].restoreSource).toBeUndefined();
      } finally {
        watcher.disconnect();
      }
    });

    it('a resend the lock refuses again brings the text back to the tab that resent it', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      await sendAndGetError(SESSION_ID);

      lockFake.probeAnswers = [[APP_CHAIN], [], [], [APP_CHAIN]];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const second = new Promise<any>((resolve) => clientSocket.once('error', resolve));
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      const err = await second;
      expect(err.codexWriterLock?.reacquired).toBe(true);
      // The card's resend took the text out of the input box (client side), so the
      // refusal hands it back once more — the kept copy alone would expire.
      expect(err).toMatchObject({ restoreContent: 'hello codex', restoreSource: 'send' });
    });

    // RU-01.2.1 v2 verify39 #52: the returned copy also sits in boxes that never saw the
    // return (a redrawn box filled from the saved draft, another tab or device) — every
    // viewer is told what went, before a refusal of the resend hands it back.
    it('verify39 a resend that goes out tells every viewer of the conversation what went, before a refusal of it', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      const watcher = await connectClient();
      try {
        clientSocket.emit('session:join', SESSION_ID, 'test-project');
        watcher.emit('session:join', SESSION_ID, 'test-project');
        await new Promise((r) => setTimeout(r, 150));
        await sendAndGetError(SESSION_ID);

        const order: string[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const watcherResent: any[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const senderResent: any[] = [];
        watcher.on('codex:writer-lock:resent', (e) => watcherResent.push(e));
        clientSocket.on('codex:writer-lock:resent', (e) => { senderResent.push(e); order.push('resent'); });
        clientSocket.on('error', () => order.push('error'));

        lockFake.probeAnswers = [[APP_CHAIN], [], [], [APP_CHAIN]];
        expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
        await waitFor(() => order.includes('error') && watcherResent.length > 1);
        const went = { sessionId: SESSION_ID, id: expect.any(String), content: 'hello codex' };
        expect(senderResent).toEqual([went]);
        expect(order).toEqual(['resent', 'error']);
        // RU-01.2.1 v2 verify40 신규-A: the refusal hands the text back to the sender only — the
        // other viewer, whose box took its copy back for that resend, is told it came back.
        expect(watcherResent).toEqual([went, { ...went, id: senderResent[0].id, back: true }]);
      } finally {
        watcher.disconnect();
      }
    });

    it('verify39 a resend that does not go out tells no one', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      clientSocket.emit('session:join', SESSION_ID, 'test-project');
      await new Promise((r) => setTimeout(r, 150));
      await sendAndGetError(SESSION_ID);
      const resent = vi.fn();
      clientSocket.on('codex:writer-lock:resent', resent);

      const terminal = [{ pid: 777, ppid: 1, path: '/usr/local/bin/codex', commandLine: 'codex resume' }];
      lockFake.probeAnswers = [[terminal]];
      expect(await retry(SESSION_ID, 4242)).toMatchObject({ ok: false, reason: 'changed' });
      await new Promise((r) => setTimeout(r, 100));
      expect(resent).not.toHaveBeenCalled();
    });

    // RU-01.2.1 v2 verify40 #52: a tab on another screen or offline when the resend went
    // still holds the copy (its draft) — opening the conversation hands it the kept resend.
    it('verify40 a tab that opens the conversation after the resend went is told what went; after a refusal of it, that it came back', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      clientSocket.emit('session:join', SESSION_ID, 'test-project');
      await new Promise((r) => setTimeout(r, 150));
      await sendAndGetError(SESSION_ID);

      // The resend goes out and runs.
      lockFake.probeAnswers = [[APP_CHAIN], []];
      mockState.sendImpl = vi.fn(async () => ({ done: true }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const went = new Promise<any>((resolve) => clientSocket.once('codex:writer-lock:resent', resolve));
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      const resend = await went;

      const late = await connectClient();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const lateResent: any[] = [];
        late.on('codex:writer-lock:resent', (e) => lateResent.push(e));
        late.emit('session:join', SESSION_ID, 'test-project');
        await waitFor(() => lateResent.length > 0);
        expect(lateResent).toEqual([{ sessionId: SESSION_ID, id: resend.id, content: 'hello codex' }]);
      } finally {
        late.disconnect();
      }
    });

    it('verify40 a refused resend: a tab that opens the conversation later learns it came back', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      clientSocket.emit('session:join', SESSION_ID, 'test-project');
      await new Promise((r) => setTimeout(r, 150));
      await sendAndGetError(SESSION_ID);

      lockFake.probeAnswers = [[APP_CHAIN], [], [], [APP_CHAIN]];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const senderResent: any[] = [];
      clientSocket.on('codex:writer-lock:resent', (e) => senderResent.push(e));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const refused = new Promise<any>((resolve) => clientSocket.once('error', resolve));
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      expect(await refused).toMatchObject({ restoreContent: 'hello codex' });
      await new Promise((r) => setTimeout(r, 100));
      // The tab that pressed the button gets the text back by the refusal, not by `back`.
      expect(senderResent).toEqual([{ sessionId: SESSION_ID, id: expect.any(String), content: 'hello codex' }]);

      const late = await connectClient();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const lateResent: any[] = [];
        late.on('codex:writer-lock:resent', (e) => lateResent.push(e));
        late.emit('session:join', SESSION_ID, 'test-project');
        await waitFor(() => lateResent.length > 0);
        expect(lateResent).toEqual([{ sessionId: SESSION_ID, id: senderResent[0].id, content: 'hello codex', back: true }]);
      } finally {
        late.disconnect();
      }
    });

    // RU-01.2.1 v2 verify41 #52: the returned copy is also the conversation's saved draft — a
    // box opened later without a tab's copy (a reload, another device, after the kept resend
    // is gone) would be filled with what went. It is taken out of the draft before the send,
    // so a refusal of the resend saves the text back after it.
    it('verify41 a resend that goes out takes its text out of the saved draft before it is sent', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      await sendAndGetError(SESSION_ID);
      expect(lockFake.takeResentFromDraft).not.toHaveBeenCalled();

      const order: string[] = [];
      let releaseDraft!: () => void;
      lockFake.takeResentFromDraft.mockImplementation(() => new Promise<void>((resolve) => {
        order.push('draft');
        releaseDraft = () => { order.push('draft done'); resolve(); };
      }));
      lockFake.probeAnswers = [[APP_CHAIN], []];
      mockState.sendImpl = vi.fn(async () => { order.push('send'); return { done: true }; });
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      await waitFor(() => order.includes('draft'));
      await new Promise((r) => setTimeout(r, 100));
      expect(order).toEqual(['draft']);

      releaseDraft();
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
      expect(order).toEqual(['draft', 'draft done', 'send']);
      expect(lockFake.takeResentFromDraft).toHaveBeenCalledWith('mock-project-slug', SESSION_ID, 'hello codex');
    });

    it('verify41 a draft that cannot be tidied does not hold back the resend', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      await sendAndGetError(SESSION_ID);

      lockFake.takeResentFromDraft.mockRejectedValue(new Error('Project not found'));
      lockFake.probeAnswers = [[APP_CHAIN], []];
      mockState.sendImpl = vi.fn(async () => ({ done: true }));
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
      expect(mockState.sendImpl.mock.calls[0][0]).toBe('hello codex');
    });

    // The tab that pressed the button may be gone before the refusal, and no box may have
    // held the text — the saved draft is where it comes back.
    it('verify41 a refused resend puts back what it took out of the saved draft; one that went does not', async () => {
      const SESSION_ID = crypto.randomUUID();
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(SESSION_ID); });
      await sendAndGetError(SESSION_ID);

      const change = { before: 'my notes\n\nhello codex', after: 'my notes' };
      lockFake.takeResentFromDraft.mockResolvedValue(change);
      lockFake.probeAnswers = [[APP_CHAIN], [], [], [APP_CHAIN]];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const refused = new Promise<any>((resolve) => clientSocket.once('error', resolve));
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      await refused;
      await waitFor(() => lockFake.putBackResentDraft.mock.calls.length === 1);
      expect(lockFake.putBackResentDraft).toHaveBeenCalledWith('mock-project-slug', SESSION_ID, change);

      // The next resend goes out and runs — nothing is put back.
      lockFake.probeAnswers = [[APP_CHAIN], []];
      mockState.sendImpl = vi.fn(async () => ({ done: true }));
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: true });
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(lockFake.putBackResentDraft).toHaveBeenCalledTimes(1);
    });
  });

  // RU-08 v2 verify38 #41: the conversation's saved card is what a tab opened later (a reload,
  // a second tab) starts from — a retry that learned of another holder rewrites it.
  describe('verify38 #41 the saved card follows the holder a retry found', () => {
    const TERMINAL = [{ pid: 777, ppid: 1, path: '/usr/local/bin/codex', commandLine: 'codex resume' }];

    /** The card a tab that opens the conversation now is handed (session:join reads this saved card). */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cardOfNewTab = (sessionId: string): Promise<any> => lastTurnErrorStore.read(sessionId);

    async function refuseOnce(sessionId: string): Promise<void> {
      lockFake.probeAnswers = [[APP_CHAIN]];
      mockState.sendImpl = vi.fn(async () => { throw lockRefusal(sessionId); });
      await sendAndGetError(sessionId);
      expect((await cardOfNewTab(sessionId))?.codexWriterLock?.holder).toEqual({ kind: 'codex-app', pid: 4242 });
    }

    it('reacquired: a new tab confirms the new holder, and the card says the lock came back', async () => {
      const SESSION_ID = crypto.randomUUID();
      await refuseOnce(SESSION_ID);

      // Ended, free for a moment, then a terminal Codex takes it.
      lockFake.probeAnswers = [[APP_CHAIN], [], [TERMINAL]];
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: false, reason: 'reacquired', holder: { kind: 'terminal', pid: 777 } });

      const card = await cardOfNewTab(SESSION_ID);
      expect(card.codexWriterLock).toEqual({
        sessionId: SESSION_ID,
        holder: { kind: 'terminal', pid: 777 },
        canResend: true,
        reacquired: true,
        detail: `Codex RPC thread/resume failed: thread ${SESSION_ID} already has an active writer`,
      });
      // The harness runs without loaded translations — the text is its key (the refusal's rule).
      expect(card.result).toBe('ws.codexWriterLock.reacquired');
      // The new tab's confirmation names the holder there now: it ends that one.
      lockFake.probeAnswers = [[TERMINAL], []];
      mockState.sendImpl = vi.fn(async () => ({ done: true }));
      expect(await retry(SESSION_ID, card.codexWriterLock.holder.pid)).toEqual({ ok: true });
      expect(lockFake.kill).toHaveBeenLastCalledWith(777);
    });

    it('changed: the card names the holder there now, as held (not taken back)', async () => {
      const SESSION_ID = crypto.randomUUID();
      await refuseOnce(SESSION_ID);

      lockFake.probeAnswers = [[TERMINAL]];
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: false, reason: 'changed', holder: { kind: 'terminal', pid: 777 } });
      expect(lockFake.kill).not.toHaveBeenCalled();

      const card = await cardOfNewTab(SESSION_ID);
      expect(card.codexWriterLock.holder).toEqual({ kind: 'terminal', pid: 777 });
      expect(card.codexWriterLock.reacquired).toBeUndefined();
      expect(card.codexWriterLock.canResend).toBe(true);
      expect(card.result).toBe('ws.codexWriterLock.held');
    });

    it('still-held: the saved card stays as it was', async () => {
      const SESSION_ID = crypto.randomUUID();
      await refuseOnce(SESSION_ID);
      const before = await cardOfNewTab(SESSION_ID);

      lockFake.probeAnswers = [[APP_CHAIN]];
      expect(await retry(SESSION_ID, 4242)).toEqual({ ok: false, reason: 'still-held', holder: { kind: 'codex-app', pid: 4242 } });

      expect(await cardOfNewTab(SESSION_ID)).toEqual(before);
    });

    it('a send that starts while the retry looks: its turn cleared the card, and the retry does not bring it back', async () => {
      const SESSION_ID = crypto.randomUUID();
      await refuseOnce(SESSION_ID);

      let open!: () => void;
      lockFake.probeGate = new Promise<void>((resolve) => { open = resolve; });
      lockFake.probeAnswers = [[TERMINAL]];
      const pending = retry(SESSION_ID, 4242);
      await new Promise((r) => setTimeout(r, 50));

      // Another send of the conversation goes through meanwhile — a new turn.
      mockState.sendImpl = vi.fn(async () => ({ done: true }));
      clientSocket.emit('chat:send', { content: 'next', workingDirectory: '/test/path', sessionId: SESSION_ID, resume: true });
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);

      open();
      expect(await pending).toEqual({ ok: false, reason: 'changed', holder: { kind: 'terminal', pid: 777 } });
      expect(await cardOfNewTab(SESSION_ID)).toBeNull();
    });
  });
});
