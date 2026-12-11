/**
 * Story 63.1: the websocket wiring of "is someone viewing this conversation".
 *
 * Unread marks and the conversation notifications follow the screens'
 * presence:report, not session-room membership:
 *   · a turn ending with a socket in the room that is not viewing → waiting mark
 *     AND unread mark; viewing → no unread mark
 *   · a screen starting to view clears the unread mark; session:join alone does not
 *   · complete / error / input-required notifications get the viewing count
 *   · the runner interjection counter returns the viewing count
 *   · a rekey carries the reports to the new id
 *   · the same on Claude and Codex, and in Hami's residence
 *
 * Harness mirrors websocket.spawn.test.ts (mocked engines, real initializeWebSocket
 * on an ephemeral port).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import type { PresenceReport } from '@hammoc/shared';
import {
  initializeWebSocket,
  spawnSessionTurn,
  isSessionStreaming,
  claimRunnerTurn,
  rekeyStream,
  steerSessionTurn,
  stopSessionTurn,
  getProjectRelocationActivity,
  countResidentEnginesForCredentialChange,
  hydrateSessionBuffer,
  startSessionTurn,
  isSessionFreeForRunner,
  getPendingQuestionCountsByProject,
  kickSessionViewers,
} from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';
import { relocationGate } from '../../services/projectRelocationGate.js';
import { notificationService } from '../../services/notificationService.js';
import { projectService } from '../../services/projectService.js';
import { preferencesService } from '../../services/preferencesService.js';
import { viewerPresence } from '../../services/viewerPresenceService.js';
import { getRepresentativeResidenceSlug } from '../../utils/representativeResidence.js';

const { mockState, captured } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    codexSendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    permissionMode: undefined as string | undefined,
  };
  const captured = { viewerCounter: undefined as ((sessionId: string) => number) | undefined };
  return { mockState, captured };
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
    setCanonicalReplacedListener: vi.fn(),
    create: vi.fn(),
    rekey: vi.fn(),
    setStreaming: vi.fn(),
    setMessages: vi.fn(),
    get: vi.fn().mockReturnValue(undefined),
    reloadFromJSONL: vi.fn().mockResolvedValue([]),
    loadOnce: vi.fn(), // RU-01.2.1 v2 #59 (undefined = no first load)
    stampSend: vi.fn().mockReturnValue(undefined),
    lastSent: vi.fn().mockReturnValue(undefined),
    socketEdition: vi.fn().mockReturnValue(undefined),
    forgetSocket: vi.fn(),
    destroy: vi.fn(),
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
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return mockState.permissionMode; }
    steer(_content: string, id?: string) { return Promise.resolve(id ?? 'steer-1'); }
  },
}));

vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.codexSendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
    steer(_content: string, id?: string) { return Promise.resolve(id ?? 'steer-1'); }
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

// The real rule is `count === 0 || alwaysNotify` (covered in notificationService.test.ts);
// here it records the count each notification seat passes.
vi.mock('../../services/notificationService.js', () => ({
  notificationService: {
    shouldNotify: vi.fn((count: number) => count === 0),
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
    setSessionUnread: vi.fn().mockResolvedValue(true),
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

// Capture the runner interjection counter the socket layer installs.
vi.mock('../../services/scriptRunnerHubService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/scriptRunnerHubService.js')>();
  return {
    ...actual,
    setRunnerSessionViewerCounter: (counter: ((sessionId: string) => number) | undefined) => {
      captured.viewerCounter = counter;
      actual.setRunnerSessionViewerCounter(counter);
    },
  };
});

type Provider = 'claude' | 'codex';
type TurnEnd = 'complete' | 'error' | 'no-result';

describe('Story 63.1: viewer presence wiring', { timeout: 20000 }, () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const clients: ClientSocket[] = [];
  const TEST_PORT = 3084;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      clients.push(socket);
      socket.on('connect', () => resolve(socket));
    });
  }

  async function waitFor(cond: () => boolean, timeoutMs = 10000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** Let in-flight socket events reach the server's handlers. */
  const settle = () => new Promise((r) => setTimeout(r, 150));

  function report(socket: ClientSocket, sessionId: string | null, projectSlug: string, foreground: boolean, active: boolean) {
    const r: PresenceReport = { sessionId, projectSlug: sessionId ? projectSlug : null, foreground, active };
    socket.emit('presence:report', r);
  }

  /**
   * Start a detached turn on a known conversation id that waits for `release()`,
   * then ends the way `end` says. Codex births its own id (onSessionInit with
   * the thread id), so its id is fixed up front too.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function startTurn(provider: Provider, projectSlug: string, end: TurnEnd = 'complete', beforeEnd?: (callbacks: any) => void) {
    const threadId = crypto.randomUUID();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let sessionId = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const impl = vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      sessionId = provider === 'codex' ? threadId : options.sessionId;
      callbacks.onSessionInit(sessionId, {});
      await gate;
      beforeEnd?.(callbacks);
      if (end === 'complete') {
        callbacks.onComplete({ lastMessage: 'done' });
        return { done: true };
      }
      if (end === 'error') {
        callbacks.onError(new Error('boom'));
        return { done: true };
      }
      return { done: false };
    });
    if (provider === 'codex') mockState.codexSendImpl = impl;
    else mockState.sendImpl = impl;
    const res = await spawnSessionTurn({
      prompt: 'work',
      workingDirectory: '/test/path',
      projectSlug,
      permissionMode: 'default',
      provider,
    });
    expect(res.ok).toBe(true);
    await waitFor(() => sessionId !== '');
    return { sessionId, release, ended: () => waitFor(() => !isSessionStreaming(sessionId)) };
  }

  beforeEach(async () => {
    vi.mocked(notificationService.shouldNotify).mockClear();
    vi.mocked(notificationService.notifyComplete).mockClear();
    vi.mocked(notificationService.notifyError).mockClear();
    vi.mocked(notificationService.notifyInputRequired).mockClear();
    vi.mocked(projectService.setSessionUnread).mockClear();
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  const unreadSetFor = (sessionId: string, unread: boolean) =>
    vi.mocked(projectService.setSessionUnread).mock.calls.some((c) => c[1] === sessionId && c[2] === unread);

  for (const provider of ['claude', 'codex'] as const) {
    describe(`provider ${provider}`, () => {
      it('⑴ a socket in the room that is not viewing (hidden) gets the waiting mark AND the unread mark, and the complete notice goes out', async () => {
        const socket = await connectClient();
        const waiting: unknown[] = [];
        socket.on('session:waiting-change', (d) => waiting.push(d));
        const turn = await startTurn(provider, 'test-slug');
        socket.emit('session:join', turn.sessionId, 'test-slug');
        report(socket, turn.sessionId, 'test-slug', false, true);
        await settle();
        turn.release();
        await turn.ended();
        await waitFor(() => unreadSetFor(turn.sessionId, true));
        await waitFor(() => waiting.some((d) => (d as { sessionId: string; waiting: boolean }).sessionId === turn.sessionId
          && (d as { waiting: boolean }).waiting));
        expect(notificationService.shouldNotify).toHaveBeenCalledWith(0);
        expect(notificationService.notifyComplete).toHaveBeenCalledWith(turn.sessionId, 'done', 'work', expect.anything());
      });

      it('the complete notice quotes the turn\'s last user message — a steer that reached the turn replaces its own', async () => {
        const turn = await startTurn(provider, 'test-slug');
        expect(await steerSessionTurn(turn.sessionId, 'also check the logs')).toMatchObject({ ok: true });
        turn.release();
        await turn.ended();
        await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length > 0);
        expect(notificationService.notifyComplete).toHaveBeenCalledWith(turn.sessionId, 'done', 'also check the logs', expect.anything());
      });

      if (provider === 'codex') {
        it('a Codex question\'s answer is the turn\'s last user message too', async () => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const turn = await startTurn(provider, 'test-slug', 'complete', (callbacks: any) => callbacks.onUserInput('Postgres'));
          turn.release();
          await turn.ended();
          await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length > 0);
          expect(notificationService.notifyComplete).toHaveBeenCalledWith(turn.sessionId, 'done', 'Postgres', expect.anything());
        });
      }

      it('⑵ a screen viewing the conversation keeps it read and silent', async () => {
        const socket = await connectClient();
        const turn = await startTurn(provider, 'test-slug');
        socket.emit('session:join', turn.sessionId, 'test-slug');
        report(socket, turn.sessionId, 'test-slug', true, true);
        await waitFor(() => viewerPresence.countViewing(turn.sessionId) === 1);
        turn.release();
        await turn.ended();
        await settle();
        expect(unreadSetFor(turn.sessionId, true)).toBe(false);
        expect(notificationService.shouldNotify).toHaveBeenCalledWith(1);
        expect(notificationService.shouldNotify).not.toHaveBeenCalledWith(0);
        expect(notificationService.notifyComplete).not.toHaveBeenCalled();
      });

      it('⑸ the error notice gets the viewing count (owner away → 0, viewing → 1)', async () => {
        const socket = await connectClient();
        const away = await startTurn(provider, 'test-slug', 'error');
        socket.emit('session:join', away.sessionId, 'test-slug');
        report(socket, away.sessionId, 'test-slug', true, false);
        await settle();
        away.release();
        await away.ended();
        await waitFor(() => vi.mocked(notificationService.notifyError).mock.calls.length > 0);
        expect(notificationService.shouldNotify).toHaveBeenLastCalledWith(0);

        vi.mocked(notificationService.shouldNotify).mockClear();
        vi.mocked(notificationService.notifyError).mockClear();
        const seen = await startTurn(provider, 'test-slug', 'error');
        socket.emit('session:join', seen.sessionId, 'test-slug');
        report(socket, seen.sessionId, 'test-slug', true, true);
        await waitFor(() => viewerPresence.countViewing(seen.sessionId) === 1);
        seen.release();
        await seen.ended();
        await settle();
        expect(notificationService.shouldNotify).toHaveBeenCalledWith(1);
        expect(notificationService.notifyError).not.toHaveBeenCalled();
      });
    });
  }

  it('⑸ a turn that ends without a result notifies by the viewing count', async () => {
    const socket = await connectClient();
    const turn = await startTurn('claude', 'test-slug', 'no-result');
    socket.emit('session:join', turn.sessionId, 'test-slug');
    report(socket, turn.sessionId, 'test-slug', false, false);
    await settle();
    turn.release();
    await turn.ended();
    await waitFor(() => vi.mocked(notificationService.notifyError).mock.calls.length > 0);
    expect(notificationService.shouldNotify).toHaveBeenCalledWith(0);
  });

  it('⑸ the input-required notice gets the viewing count', async () => {
    const socket = await connectClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let sessionId = '';
    type CanUse = (tool: string, input: Record<string, unknown>, opts: { toolUseID: string }) => Promise<unknown>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, callbacks: any, options: any, canUseTool: CanUse) => {
      sessionId = options.sessionId;
      callbacks.onSessionInit(sessionId, {});
      await gate;
      void canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-1' });
      return new Promise(() => {}); // parked on the approval for the rest of the test
    });
    const res = await spawnSessionTurn({ prompt: 'p', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default' });
    expect(res.ok).toBe(true);
    await waitFor(() => sessionId !== '');
    socket.emit('session:join', sessionId, 'test-slug');
    report(socket, sessionId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(sessionId) === 1);
    release();
    await waitFor(() => vi.mocked(notificationService.shouldNotify).mock.calls.length > 0);
    expect(notificationService.shouldNotify).toHaveBeenCalledWith(1);
    expect(notificationService.notifyInputRequired).not.toHaveBeenCalled();
  });

  it('⑶ a screen starting to view clears the unread mark; ⑷ session:join alone does not', async () => {
    const socket = await connectClient();
    const unreadEvents: Array<{ sessionId: string; unread: boolean }> = [];
    socket.on('session:unread-change', (d) => unreadEvents.push(d));
    const sessionId = crypto.randomUUID();

    socket.emit('session:join', sessionId, 'test-slug');
    report(socket, sessionId, 'test-slug', false, true); // hidden tab re-joining
    await settle();
    expect(unreadSetFor(sessionId, false)).toBe(false);

    report(socket, sessionId, 'test-slug', true, true); // brought to the front
    await waitFor(() => unreadSetFor(sessionId, false));
    expect(projectService.setSessionUnread).toHaveBeenCalledWith('test-slug', sessionId, false);
    await waitFor(() => unreadEvents.some((e) => e.sessionId === sessionId && e.unread === false));

    // Same report again — not a transition, no second write.
    vi.mocked(projectService.setSessionUnread).mockClear();
    report(socket, sessionId, 'test-slug', true, true);
    await settle();
    expect(projectService.setSessionUnread).not.toHaveBeenCalled();

    // Away and back — clears again (the person came back to it).
    report(socket, sessionId, 'test-slug', true, false);
    report(socket, sessionId, 'test-slug', true, true);
    await waitFor(() => unreadSetFor(sessionId, false));
  });

  it('RU-03.1 v2 #26 the reporting socket hears its own clear even before it re-enters the project room', async () => {
    const reporter = await connectClient(); // fresh reconnect: no session:join / project:join yet
    const listViewer = await connectClient();
    const roomReporter = await connectClient();
    listViewer.emit('project:join', 'test-slug');
    roomReporter.emit('project:join', 'test-slug');
    await settle();
    const heard = (s: ClientSocket) => {
      const got: Array<{ sessionId: string; unread: boolean }> = [];
      s.on('session:unread-change', (d) => got.push(d));
      return got;
    };
    const byReporter = heard(reporter);
    const byListViewer = heard(listViewer);
    const byRoomReporter = heard(roomReporter);

    const first = crypto.randomUUID();
    report(reporter, first, 'test-slug', true, true);
    await waitFor(() => byListViewer.some((e) => e.sessionId === first && e.unread === false));
    await waitFor(() => byReporter.some((e) => e.sessionId === first && e.unread === false));

    // A reporter already in the room is told once, not twice.
    const second = crypto.randomUUID();
    report(roomReporter, second, 'test-slug', true, true);
    await waitFor(() => byListViewer.some((e) => e.sessionId === second));
    await settle();
    expect(byRoomReporter.filter((e) => e.sessionId === second)).toHaveLength(1);
    // The out-of-room reporter of the first clear is not told about the second.
    expect(byReporter.some((e) => e.sessionId === second)).toBe(false);
  });

  it('a malformed report is ignored and keeps the previous state', async () => {
    const socket = await connectClient();
    const sessionId = crypto.randomUUID();
    report(socket, sessionId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(sessionId) === 1);
    socket.emit('presence:report', { sessionId, foreground: 'yes' } as unknown as PresenceReport);
    await settle();
    expect(viewerPresence.countViewing(sessionId)).toBe(1);
  });

  it('a disconnected socket stops viewing', async () => {
    const socket = await connectClient();
    const sessionId = crypto.randomUUID();
    report(socket, sessionId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(sessionId) === 1);
    socket.disconnect();
    await waitFor(() => viewerPresence.countViewing(sessionId) === 0);
  });

  it('⑹ the runner interjection counter is the viewing count (open but away → 0)', async () => {
    expect(captured.viewerCounter).toBeTypeOf('function');
    const socket = await connectClient();
    const sessionId = crypto.randomUUID();
    socket.emit('session:join', sessionId, 'test-slug');
    report(socket, sessionId, 'test-slug', true, true);
    await waitFor(() => captured.viewerCounter!(sessionId) === 1);
    report(socket, sessionId, 'test-slug', true, false);
    await waitFor(() => captured.viewerCounter!(sessionId) === 0);
    // Still in the room — the room no longer counts.
    expect(ioServer.sockets.adapter.rooms.get(`session:${sessionId}`)?.size).toBe(1);
  });

  it('a rekey carries the stream sockets\' reports to the new id', async () => {
    const socket = await connectClient();
    const oldId = crypto.randomUUID();
    const newId = crypto.randomUUID();
    socket.emit('session:join', oldId, 'test-slug');
    report(socket, oldId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(oldId) === 1);
    await settle();
    const claimed = claimRunnerTurn(oldId, new AbortController(), 'test-slug')!;
    expect(claimed.stream.sockets.size).toBe(1);
    rekeyStream(claimed.stream, newId);
    expect(viewerPresence.countViewing(newId)).toBe(1);
    expect(viewerPresence.countViewing(oldId)).toBe(0);
    claimed.stream.status = 'completed';
  });

  // RU-01.2.2 v2 #2: the client reports the old id again before it learns the new one.
  it('a late report still naming the rekeyed-away id keeps the new id viewed', async () => {
    const socket = await connectClient();
    const oldId = crypto.randomUUID();
    const newId = crypto.randomUUID();
    socket.emit('session:join', oldId, 'test-slug');
    report(socket, oldId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(oldId) === 1);
    await settle();
    const claimed = claimRunnerTurn(oldId, new AbortController(), 'test-slug')!;
    rekeyStream(claimed.stream, newId);
    report(socket, oldId, 'test-slug', false, true);
    await waitFor(() => viewerPresence.countViewing(newId) === 0);
    report(socket, oldId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(newId) === 1);
    expect(viewerPresence.countViewing(oldId)).toBe(0);
    claimed.stream.status = 'completed';
  });

  // RU-01.2.2 v2 verify #2: the same gap on a fork rekey (parent id → fork id).
  it('a late report still naming a fork\'s parent id keeps the fork viewed', async () => {
    const socket = await connectClient();
    const parentId = crypto.randomUUID();
    const forkId = crypto.randomUUID();
    socket.emit('session:join', parentId, 'test-slug');
    report(socket, parentId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(parentId) === 1);
    await settle();
    const claimed = claimRunnerTurn(parentId, new AbortController(), 'test-slug')!;
    claimed.stream.isFork = true;
    rekeyStream(claimed.stream, forkId);
    report(socket, parentId, 'test-slug', false, true);
    await waitFor(() => viewerPresence.countViewing(forkId) === 0);
    report(socket, parentId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(forkId) === 1);
    expect(viewerPresence.countViewing(parentId)).toBe(0);
    claimed.stream.status = 'completed';
  });

  it("⑻ Hami's residence follows the same rule (no residence branch)", async () => {
    const residence = getRepresentativeResidenceSlug();
    const socket = await connectClient();
    const turn = await startTurn('claude', residence);
    socket.emit('session:join', turn.sessionId, residence);
    report(socket, turn.sessionId, residence, false, true);
    await settle();
    turn.release();
    await turn.ended();
    await waitFor(() => unreadSetFor(turn.sessionId, true));
    expect(notificationService.shouldNotify).toHaveBeenCalledWith(0);
  });

  // ── SR-A v2 verdict findings (docs/code-review/SR-A.verdict.v2.md) ─────────

  type CanUse = (tool: string, input: Record<string, unknown>, opts: { toolUseID: string }) => Promise<unknown>;

  /** A spawned turn that parks a Bash approval once `release()` is called, then waits forever. */
  async function parkedApprovalTurn() {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let sessionId = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, callbacks: any, options: any, canUseTool: CanUse) => {
      sessionId = options.sessionId;
      callbacks.onSessionInit(sessionId, {});
      await gate;
      void canUseTool('Bash', { command: 'ls' }, { toolUseID: `tu-${sessionId}` });
      return new Promise(() => {});
    });
    const res = await spawnSessionTurn({ prompt: 'p', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default' });
    expect(res.ok).toBe(true);
    await waitFor(() => sessionId !== '');
    return { sessionId: () => sessionId, release };
  }

  it('SR-A v2 #18 a card that parked while someone was viewing notifies once nobody is', async () => {
    const socket = await connectClient();
    const turn = await parkedApprovalTurn();
    const sessionId = turn.sessionId();
    socket.emit('session:join', sessionId, 'test-slug');
    report(socket, sessionId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(sessionId) === 1);
    turn.release();
    await waitFor(() => vi.mocked(notificationService.shouldNotify).mock.calls.length > 0);
    expect(notificationService.notifyInputRequired).not.toHaveBeenCalled();

    report(socket, sessionId, 'test-slug', false, true); // the tab went to the background
    await waitFor(() => vi.mocked(notificationService.notifyInputRequired).mock.calls.length === 1);
    report(socket, sessionId, 'test-slug', false, false);
    await settle();
    expect(notificationService.notifyInputRequired).toHaveBeenCalledTimes(1); // once, not per report
  });

  describe('RU-01.2.1 v2 #39 a card kept outside the stream (confirmation, backup input) owes its notice too', () => {
    /** A screen viewing `sessionId`, with a card notice owed for it. */
    async function viewedWithOwedCard() {
      const socket = await connectClient();
      const sessionId = crypto.randomUUID();
      socket.emit('session:join', sessionId, 'test-slug');
      report(socket, sessionId, 'test-slug', true, true);
      await waitFor(() => viewerPresence.countViewing(sessionId) === 1);
      const notice = vi.fn();
      viewerPresence.owe(`card-${sessionId}`, sessionId, notice);
      return { socket, sessionId, notice };
    }

    it('the screen report leaving the conversation sends it, once', async () => {
      const { socket, sessionId, notice } = await viewedWithOwedCard();
      report(socket, sessionId, 'test-slug', true, false); // the 5-minute input window ran out
      await waitFor(() => notice.mock.calls.length === 1);
      report(socket, null, 'test-slug', true, true);
      await settle();
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it('the viewing screen disconnecting sends it', async () => {
      const { socket, notice } = await viewedWithOwedCard();
      socket.disconnect();
      await waitFor(() => notice.mock.calls.length === 1);
    });

    it('the viewing screen being kicked sends it', async () => {
      const { sessionId, notice } = await viewedWithOwedCard();
      expect(kickSessionViewers(sessionId)).toBe(1);
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it('a report that still views the conversation keeps it held', async () => {
      const { socket, sessionId, notice } = await viewedWithOwedCard();
      report(socket, sessionId, 'test-slug', true, true);
      await settle();
      expect(notice).not.toHaveBeenCalled();
      viewerPresence.forgive(`card-${sessionId}`);
    });
  });

  it('SR-A v2 #14 a card settled by a stop is recorded as resolved for every viewer and replay', async () => {
    const socket = await connectClient();
    const turn = await parkedApprovalTurn();
    const sessionId = turn.sessionId();
    const resolved: Array<{ requestId: string; cancelled?: boolean }> = [];
    socket.on('permission:resolved', (d: { requestId: string; cancelled?: boolean }) => resolved.push(d));
    const requested: unknown[] = [];
    socket.on('permission:request', (d: unknown) => requested.push(d));
    socket.emit('session:join', sessionId, 'test-slug');
    await settle();
    turn.release();
    await waitFor(() => requested.length === 1);

    stopSessionTurn(sessionId);

    await waitFor(() => resolved.length === 1);
    expect(resolved[0]).toMatchObject({ requestId: `tu-${sessionId}`, cancelled: true });
  });

  it('SR-A v2 #7 a turn nobody watched drops its session buffer at the turn end', async () => {
    const turn = await startTurn('claude', 'test-slug');
    vi.mocked(sessionBufferManager.destroy).mockClear();
    turn.release();
    await turn.ended();
    await waitFor(() => vi.mocked(sessionBufferManager.destroy).mock.calls.some((c) => c[0] === turn.sessionId));
  });

  it('SR-A v2 #7 a turn someone is viewing keeps its buffer', async () => {
    const socket = await connectClient();
    const turn = await startTurn('claude', 'test-slug');
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    vi.mocked(sessionBufferManager.destroy).mockClear();
    turn.release();
    await turn.ended();
    await settle();
    expect(vi.mocked(sessionBufferManager.destroy).mock.calls.some((c) => c[0] === turn.sessionId)).toBe(false);
  });

  it('SR-A v2 #13 a screen joining while a headless turn loads its history gets the history once it lands', async () => {
    const sessionId = crypto.randomUUID();
    const claimed = claimRunnerTurn(sessionId, new AbortController(), 'test-slug')!;
    let loaded = false;
    const earlier = [{ id: 'h1', type: 'user', content: 'earlier turn', timestamp: '2026-11-01T00:00:00.000Z' }];
    vi.mocked(sessionBufferManager.get).mockImplementation(
      ((id: string) => (id === sessionId ? { messages: loaded ? earlier : [] } : undefined)) as never,
    );
    let finishLoad!: () => void;
    vi.mocked(sessionBufferManager.reloadFromJSONL).mockImplementationOnce(
      () => new Promise((resolve) => { finishLoad = () => { loaded = true; resolve([] as never); }; }),
    );
    try {
      const hydrating = hydrateSessionBuffer(sessionId, 'test-slug');
      const socket = await connectClient();
      const histories: unknown[] = [];
      socket.on('stream:history', (d: unknown) => histories.push(d));
      socket.emit('session:join', sessionId, 'test-slug');
      await waitFor(() => claimed.stream.sockets.size === 1);
      expect(histories).toHaveLength(0);

      finishLoad();
      await hydrating;
      await waitFor(() => histories.length === 1);
    } finally {
      vi.mocked(sessionBufferManager.get).mockReset();
      vi.mocked(sessionBufferManager.get).mockReturnValue(undefined);
      claimed.stream.status = 'completed';
    }
  });

  // Verify round 1: the gap between the claim (empty buffer) and the load starting — the runner's
  // resume leg waits there for a resident engine's detached follow-up (SR-A v2 #3).
  it('SR-A v2 #13 a screen joining after the claim but before the history load starts still gets the history', async () => {
    const sessionId = crypto.randomUUID();
    const claimed = claimRunnerTurn(sessionId, new AbortController(), 'test-slug')!;
    let loaded = false;
    const earlier = [{ id: 'h1', type: 'user', content: 'earlier turn', timestamp: '2026-11-01T00:00:00.000Z' }];
    vi.mocked(sessionBufferManager.get).mockImplementation(
      ((id: string) => (id === sessionId ? { messages: loaded ? earlier : [] } : undefined)) as never,
    );
    // Keyed to this session: a late turn-end reload of an earlier case must not "load" it.
    vi.mocked(sessionBufferManager.reloadFromJSONL).mockImplementation(async (id: string) => {
      if (id === sessionId) loaded = true;
      return [] as never;
    });
    try {
      const socket = await connectClient();
      const histories: unknown[] = [];
      socket.on('stream:history', (d: unknown) => histories.push(d));
      socket.emit('session:join', sessionId, 'test-slug');
      await waitFor(() => claimed.stream.sockets.size === 1);
      expect(histories).toHaveLength(0);

      await hydrateSessionBuffer(sessionId, 'test-slug');
      await waitFor(() => histories.length === 1);
    } finally {
      vi.mocked(sessionBufferManager.get).mockReset();
      vi.mocked(sessionBufferManager.get).mockReturnValue(undefined);
      vi.mocked(sessionBufferManager.reloadFromJSONL).mockReset();
      vi.mocked(sessionBufferManager.reloadFromJSONL).mockResolvedValue([] as never);
      claimed.stream.status = 'completed';
    }
  });

  // Verify round 2: the claim lands while the join is still reading the permission memory, so the
  // join's re-check (not the direct live join) hands the screen to the running stream.
  it('SR-A v2 #13 a screen whose join re-check finds a fresh headless turn still gets the history', async () => {
    const sessionId = crypto.randomUUID();
    let loaded = false;
    const earlier = [{ id: 'h1', type: 'user', content: 'earlier turn', timestamp: '2026-11-01T00:00:00.000Z' }];
    vi.mocked(sessionBufferManager.get).mockImplementation(
      ((id: string) => (id === sessionId ? { messages: loaded ? earlier : [] } : undefined)) as never,
    );
    vi.mocked(sessionBufferManager.reloadFromJSONL).mockImplementation(async (id: string) => {
      if (id === sessionId) loaded = true;
      return [] as never;
    });
    let claimed: ReturnType<typeof claimRunnerTurn> = null;
    try {
      const socket = await connectClient();
      // Hold every preference read from here on — the join's permission-memory read among them.
      const heldPrefs: Array<() => void> = [];
      vi.mocked(preferencesService.readPreferences).mockImplementation(
        () => new Promise((resolve) => { heldPrefs.push(() => resolve({} as never)); }),
      );
      const histories: unknown[] = [];
      socket.on('stream:history', (d: unknown) => histories.push(d));
      const statuses: Array<{ active: boolean }> = [];
      socket.on('stream:status', (d: { active: boolean }) => statuses.push(d));
      socket.emit('session:join', sessionId, 'test-slug');
      await waitFor(() => heldPrefs.length > 0 && ioServer.sockets.adapter.rooms.get(`session:${sessionId}`)?.size === 1);
      claimed = claimRunnerTurn(sessionId, new AbortController(), 'test-slug')!;
      expect(claimed.stream.sockets.size).toBe(1); // already in the room, not yet given the history
      vi.mocked(preferencesService.readPreferences).mockResolvedValue({} as never);
      for (const release of heldPrefs) release();
      await waitFor(() => statuses.some((s) => s.active));
      expect(histories).toHaveLength(0);

      await hydrateSessionBuffer(sessionId, 'test-slug');
      await waitFor(() => histories.length === 1);
    } finally {
      vi.mocked(preferencesService.readPreferences).mockResolvedValue({} as never);
      vi.mocked(sessionBufferManager.get).mockReset();
      vi.mocked(sessionBufferManager.get).mockReturnValue(undefined);
      vi.mocked(sessionBufferManager.reloadFromJSONL).mockReset();
      vi.mocked(sessionBufferManager.reloadFromJSONL).mockResolvedValue([] as never);
      if (claimed) claimed.stream.status = 'completed';
    }
  });

  it('SR-A v2 #15 the account-switch count includes a runner resume turn on an engine outside the registry', async () => {
    const sessionId = crypto.randomUUID();
    const before = await countResidentEnginesForCredentialChange();
    const claimed = claimRunnerTurn(sessionId, new AbortController(), 'test-slug')!;
    claimed.stream.chatService = {} as never;
    expect(await countResidentEnginesForCredentialChange()).toEqual({ total: before.total + 1, busy: before.busy + 1 });
    claimed.stream.provider = 'codex'; // the Claude credential is not a Codex turn's
    expect(await countResidentEnginesForCredentialChange()).toEqual(before);
    claimed.stream.status = 'completed';
  });

  it('SR-A v2 #21 a web fork under its provisional key carries the parent-id reports to the fork id', async () => {
    const socket = await connectClient();
    const parentId = crypto.randomUUID();
    const forkId = crypto.randomUUID();
    socket.emit('session:join', parentId, 'test-slug');
    report(socket, parentId, 'test-slug', true, true);
    await waitFor(() => viewerPresence.countViewing(parentId) === 1);
    await settle();
    const claimed = claimRunnerTurn(`pending-fork-${crypto.randomUUID()}`, new AbortController(), 'test-slug')!;
    claimed.stream.isFork = true;
    claimed.stream.forkParentId = parentId;
    claimed.stream.sockets.add(ioServer.sockets.sockets.get(socket.id!)! as never);
    rekeyStream(claimed.stream, forkId);
    expect(viewerPresence.countViewing(forkId)).toBe(1);
    claimed.stream.status = 'completed';
  });

  it('SR-A v2 #22 a turn still finishing counts as active for a relocation', () => {
    const slug = `reloc-${crypto.randomUUID()}`;
    const claimed = claimRunnerTurn(crypto.randomUUID(), new AbortController(), slug)!;
    claimed.stream.status = 'completed'; // engine done, turn-end flush not over
    expect(getProjectRelocationActivity(slug).activeTurns).toBe(1);
  });

  it('SR-A v2 #22 a relocation waits for the unread write of a turn end', async () => {
    const slug = `reloc-${crypto.randomUUID()}`;
    let finishWrite: (() => void) | undefined;
    // Only this project's write is held — a late turn end of an earlier case must not take it.
    vi.mocked(projectService.setSessionUnread).mockImplementation(
      (s: string) => (s === slug ? new Promise((resolve) => { finishWrite = () => resolve(true); }) : Promise.resolve(true)),
    );
    try {
      const turn = await startTurn('claude', slug);
      turn.release();
      await turn.ended();
      await waitFor(() => finishWrite !== undefined);
      let settled = false;
      const settling = relocationGate.settleRequests([slug]).then(() => { settled = true; });
      await settle();
      expect(settled).toBe(false);
      finishWrite!();
      await settling;
      expect(settled).toBe(true);
    } finally {
      vi.mocked(projectService.setSessionUnread).mockReset();
      vi.mocked(projectService.setSessionUnread).mockResolvedValue(true);
    }
  });

  // ── SR-A v2 #2 addendum (owner decision 2026-11-02): a request raised after the turn ended ──

  type LateCanUse = (tool: string, input: Record<string, unknown>, opts: { toolUseID: string; signal: AbortSignal }) => Promise<{ behavior: string; message?: string }>;

  /** A spawned turn that ends at once and hands back its permission callback — what a resident
   * engine still calls when its detached follow-up asks for a person after the turn's stream is gone. */
  async function endedTurnCallback() {
    let canUseTool: LateCanUse | undefined;
    let sessionId = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, callbacks: any, options: any, cut: LateCanUse) => {
      sessionId = options.sessionId;
      canUseTool = cut;
      callbacks.onSessionInit(sessionId, {});
      callbacks.onComplete({ lastMessage: 'done' });
      return { done: true };
    });
    const res = await spawnSessionTurn({ prompt: 'p', workingDirectory: '/test/path', projectSlug: 'test-slug', permissionMode: 'default' });
    expect(res.ok).toBe(true);
    await waitFor(() => sessionId !== '' && isSessionFreeForRunner(sessionId)); // its turn end is over
    return { sessionId, canUseTool: canUseTool! };
  }

  it('SR-A v2 #2 a request raised after the turn ended opens a turn with the card, and the answer reaches the engine', async () => {
    const turn = await endedTurnCallback();
    const socket = await connectClient();
    const statuses: Array<{ active: boolean }> = [];
    const requests: Array<{ id: string; standalone?: boolean }> = [];
    socket.on('stream:status', (d: { active: boolean }) => statuses.push(d));
    socket.on('permission:request', (d: { id: string; standalone?: boolean }) => requests.push(d));
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    statuses.length = 0;

    const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-late', signal: new AbortController().signal });
    await waitFor(() => requests.length === 1);
    expect(isSessionStreaming(turn.sessionId)).toBe(true);
    expect(statuses.some((s) => s.active)).toBe(true); // the open screen is told a turn runs
    expect(requests[0]).toMatchObject({ id: 'tu-late', standalone: true }); // no tool card to attach to
    expect(notificationService.notifyInputRequired).toHaveBeenCalledWith(turn.sessionId, 'Bash', 'Bash', expect.anything());

    // A screen opening the conversation now gets the card as a waiting one.
    const later = await connectClient();
    const replays: Array<{ events: Array<{ event: string }> }> = [];
    later.on('stream:buffer-replay', (d: { events: Array<{ event: string }> }) => replays.push(d));
    later.emit('session:join', turn.sessionId, 'test-slug');
    await waitFor(() => replays.length === 1);
    expect(replays[0].events.some((e) => e.event === 'permission:request')).toBe(true);

    socket.emit('permission:respond', { requestId: 'tu-late', approved: true, interactionType: 'permission' });
    await expect(answer).resolves.toMatchObject({ behavior: 'allow' });
    await waitFor(() => !isSessionStreaming(turn.sessionId)); // the card's turn ends with its last card
  });

  it('RU-01.2.1 v2 #48 a screen already showing the conversation gets the turn-open status paired with a buffer replay before the card', async () => {
    const turn = await endedTurnCallback();
    const socket = await connectClient();
    const order: string[] = [];
    const replays: Array<{ sessionId: string; events: unknown[]; turnOpen?: boolean }> = [];
    socket.on('stream:status', (d: { active: boolean }) => { if (d.active) order.push('status'); });
    socket.on('stream:buffer-replay', (d: { sessionId: string; events: unknown[]; turnOpen?: boolean }) => { order.push('replay'); replays.push(d); });
    socket.on('permission:request', () => order.push('request'));
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    order.length = 0;
    replays.length = 0;

    const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-viewing', signal: new AbortController().signal });
    await waitFor(() => order.includes('request'));
    // The screen's restore marker is lifted only by the replay — it must come between the two.
    expect(order).toEqual(['status', 'replay', 'request']);
    expect(replays[0]).toMatchObject({ sessionId: turn.sessionId, events: [], turnOpen: true });

    socket.emit('permission:respond', { requestId: 'tu-viewing', approved: true, interactionType: 'permission' });
    await expect(answer).resolves.toMatchObject({ behavior: 'allow' });
    await waitFor(() => !isSessionStreaming(turn.sessionId));
  });

  it('SR-A v2 #2 an engine that goes away withdraws its card and the card turn ends', async () => {
    const turn = await endedTurnCallback();
    const socket = await connectClient();
    const resolved: Array<{ requestId: string; cancelled?: boolean }> = [];
    socket.on('permission:resolved', (d: { requestId: string; cancelled?: boolean }) => resolved.push(d));
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    const engine = new AbortController();
    const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-gone', signal: engine.signal });
    await waitFor(() => isSessionStreaming(turn.sessionId));

    engine.abort();
    await expect(answer).resolves.toMatchObject({ behavior: 'deny' });
    await waitFor(() => resolved.some((r) => r.requestId === 'tu-gone' && r.cancelled === true));
    await waitFor(() => !isSessionStreaming(turn.sessionId));
  });

  it("SR-A v2 #2 a request raised while a runner step waits the follow-up out is that step's human wait", async () => {
    const turn = await endedTurnCallback();
    const claimed = claimRunnerTurn(turn.sessionId, new AbortController(), 'test-slug')!;
    const parked: string[] = [];
    const settledIds: string[] = [];
    claimed.stream.onPermissionPark = (id) => parked.push(id);
    claimed.stream.onPermissionSettle = (id) => settledIds.push(id);
    try {
      const socket = await connectClient();
      socket.emit('session:join', turn.sessionId, 'test-slug');
      await waitFor(() => claimed.stream.sockets.size === 1);
      const answer = turn.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'tu-ask', signal: new AbortController().signal });
      await waitFor(() => parked.includes('tu-ask'));
      expect(claimed.stream.pendingPermissions.has('tu-ask')).toBe(true);

      socket.emit('permission:respond', { requestId: 'tu-ask', approved: true, interactionType: 'question', response: 'this one' });
      await expect(answer).resolves.toMatchObject({ behavior: 'allow' });
      expect(settledIds).toEqual(['tu-ask']);
      expect(isSessionStreaming(turn.sessionId)).toBe(true); // the runner's step goes on
    } finally {
      claimed.stream.status = 'completed';
    }
  });

  it("SR-A v2 #2 an unattended run's step denies such a request instead of parking it", async () => {
    const turn = await endedTurnCallback();
    const claimed = claimRunnerTurn(turn.sessionId, new AbortController(), 'test-slug')!;
    claimed.stream.unattended = true;
    try {
      const answer = await turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-unattended', signal: new AbortController().signal });
      expect(answer.behavior).toBe('deny');
      expect(claimed.stream.pendingPermissions.size).toBe(0);
    } finally {
      claimed.stream.status = 'completed';
    }
  });

  it("SR-A v2 #2 a card raised onto a person's turn holds that turn's inactivity timeout", async () => {
    const turn = await endedTurnCallback();
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(
      { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 5000 } as never,
    );
    let timedOut = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, _callbacks: any, options: any) => {
      await new Promise<void>((resolve) => {
        options.abortController.signal.addEventListener('abort', () => {
          timedOut = options.abortController.signal.reason === 'timeout';
          resolve();
        });
      });
      return { done: false };
    });
    try {
      expect(startSessionTurn({ sessionId: turn.sessionId, projectSlug: 'test-slug', workingDirectory: '/test/path', data: { content: 'next' } })).toEqual({ ok: true });
      await waitFor(() => vi.mocked(mockState.sendImpl).mock.calls.length === 1);
      const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-on-turn', signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 5600)); // past the 5s inactivity timeout
      expect(timedOut).toBe(false);
      expect(isSessionStreaming(turn.sessionId)).toBe(true);

      stopSessionTurn(turn.sessionId);
      await expect(answer).resolves.toMatchObject({ behavior: 'deny' });
    } finally {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(
        { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000 } as never,
      );
      stopSessionTurn(turn.sessionId);
    }
  });

  // ── SR-A v2 verify5 신규-A: a card riding another turn is not bound to that turn's life ──

  it("SR-A v2 verify5 신규-A a card riding a person's turn that ends before anyone answers is raised again, not refused", async () => {
    const turn = await endedTurnCallback();
    let endSend!: () => void;
    mockState.sendImpl = vi.fn(async () => {
      await new Promise<void>((resolve) => { endSend = resolve; });
      return { done: false };
    });
    const socket = await connectClient();
    const requests: Array<{ id: string }> = [];
    socket.on('permission:request', (d: { id: string }) => requests.push(d));
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    try {
      expect(startSessionTurn({ sessionId: turn.sessionId, projectSlug: 'test-slug', workingDirectory: '/test/path', data: { content: 'next' } })).toEqual({ ok: true });
      await waitFor(() => vi.mocked(mockState.sendImpl).mock.calls.length === 1);
      let settledWith: unknown;
      const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-ride', signal: new AbortController().signal })
        .then((r) => { settledWith = r; return r; });
      await waitFor(() => requests.length === 1);
      const notices = vi.mocked(notificationService.notifyInputRequired).mock.calls.length;

      endSend(); // the person's turn ends with the card still unanswered
      await waitFor(() => requests.length === 2); // raised again, on a stream of its own
      expect(requests[1]).toMatchObject({ id: 'tu-ride' });
      expect(settledWith).toBeUndefined(); // nobody refused it
      expect(isSessionStreaming(turn.sessionId)).toBe(true);
      expect(vi.mocked(notificationService.notifyInputRequired).mock.calls.length).toBe(notices); // no second notice

      socket.emit('permission:respond', { requestId: 'tu-ride', approved: true, interactionType: 'permission' });
      await expect(answer).resolves.toMatchObject({ behavior: 'allow' });
      await waitFor(() => !isSessionStreaming(turn.sessionId));
    } finally {
      stopSessionTurn(turn.sessionId);
    }
  });

  it("SR-A v2 verify5 신규-A answering a card raised onto a person's turn re-arms that turn's inactivity timeout", async () => {
    const turn = await endedTurnCallback();
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(
      { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 5000 } as never,
    );
    let timedOut = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, _callbacks: any, options: any) => {
      await new Promise<void>((resolve) => {
        options.abortController.signal.addEventListener('abort', () => {
          timedOut = options.abortController.signal.reason === 'timeout';
          resolve();
        });
      });
      return { done: false };
    });
    const socket = await connectClient();
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    try {
      expect(startSessionTurn({ sessionId: turn.sessionId, projectSlug: 'test-slug', workingDirectory: '/test/path', data: { content: 'next' } })).toEqual({ ok: true });
      await waitFor(() => vi.mocked(mockState.sendImpl).mock.calls.length === 1);
      const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-rearm', signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 5600)); // the timer it held ran out meanwhile
      expect(timedOut).toBe(false);

      socket.emit('permission:respond', { requestId: 'tu-rearm', approved: true, interactionType: 'permission' });
      await expect(answer).resolves.toMatchObject({ behavior: 'allow' });
      // The engine stays silent after the answer — the turn's hang detection is back.
      await waitFor(() => timedOut, 8000);
    } finally {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(
        { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000 } as never,
      );
      stopSessionTurn(turn.sessionId);
    }
  });

  // ── RU-01.2.1 v2 verify16 신규-A: refusing a card that rides another turn does not stop that turn ──

  it("RU-01.2.1 v2 verify16 신규-A refusing a card riding a runner step leaves the step unstopped", async () => {
    const turn = await endedTurnCallback();
    const claimed = claimRunnerTurn(turn.sessionId, new AbortController(), 'test-slug')!;
    const parked: string[] = [];
    claimed.stream.onPermissionPark = (id) => parked.push(id);
    try {
      const socket = await connectClient();
      socket.emit('session:join', turn.sessionId, 'test-slug');
      await waitFor(() => claimed.stream.sockets.size === 1);
      const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-refuse-step', signal: new AbortController().signal });
      await waitFor(() => parked.includes('tu-refuse-step'));

      socket.emit('permission:respond', { requestId: 'tu-refuse-step', approved: false, interactionType: 'permission' });
      await expect(answer).resolves.toMatchObject({ behavior: 'deny' }); // the follow-up is refused
      // The step is not the one refused — the runner must not end it TURN_STOPPED (productEngine).
      expect(claimed.stream.userInterrupted).not.toBe(true);
      expect(isSessionStreaming(turn.sessionId)).toBe(true);
    } finally {
      claimed.stream.status = 'completed';
    }
  });

  it("RU-01.2.1 v2 verify16 신규-A refusing a card riding a person's turn leaves that turn to finish as its own", async () => {
    const turn = await endedTurnCallback();
    let endSend!: () => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockState.sendImpl = vi.fn(async (_c: unknown, callbacks: any) => {
      await new Promise<void>((resolve) => { endSend = resolve; });
      callbacks.onComplete({ lastMessage: 'done' });
      return { done: true };
    });
    const socket = await connectClient();
    const requests: Array<{ id: string }> = [];
    const ends: Array<{ sessionId: string; aborted?: boolean }> = [];
    socket.on('permission:request', (d: { id: string }) => requests.push(d));
    socket.on('stream:complete-messages', (d: { sessionId: string; aborted?: boolean }) => ends.push(d));
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    vi.mocked(notificationService.notifyComplete).mockClear();
    try {
      expect(startSessionTurn({ sessionId: turn.sessionId, projectSlug: 'test-slug', workingDirectory: '/test/path', data: { content: 'next' } })).toEqual({ ok: true });
      await waitFor(() => vi.mocked(mockState.sendImpl).mock.calls.length === 1);
      const answer = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'tu-refuse-ride', signal: new AbortController().signal });
      await waitFor(() => requests.length === 1);

      socket.emit('permission:respond', { requestId: 'tu-refuse-ride', approved: false, interactionType: 'permission' });
      await expect(answer).resolves.toMatchObject({ behavior: 'deny' });
      endSend(); // the person's turn then answers as usual
      await waitFor(() => ends.some((e) => e.sessionId === turn.sessionId));
      await waitFor(() => !isSessionStreaming(turn.sessionId));
      expect(ends.find((e) => e.sessionId === turn.sessionId)?.aborted).toBeUndefined();
      await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length > 0);
    } finally {
      stopSessionTurn(turn.sessionId);
    }
  });

  // ── SR-A v2 verify6 신규-B: the ended turn's slow wrap-up leaves the card turn's project link ──

  it("SR-A v2 verify6 신규-B a card raised again while the ended turn still writes its permission mode keeps its project's question count", async () => {
    const turn = await endedTurnCallback();
    let endSend!: () => void;
    mockState.sendImpl = vi.fn(async () => {
      await new Promise<void>((resolve) => { endSend = resolve; });
      return { done: false };
    });
    const socket = await connectClient();
    const requests: Array<{ id: string }> = [];
    socket.on('permission:request', (d: { id: string }) => requests.push(d));
    socket.emit('session:join', turn.sessionId, 'test-slug');
    await settle();
    try {
      socket.emit('chat:send', { content: 'next', workingDirectory: '/test/path', sessionId: turn.sessionId }); // a person's send
      await waitFor(() => vi.mocked(mockState.sendImpl).mock.calls.length === 1);
      const answer = turn.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'tu-link', signal: new AbortController().signal });
      await waitFor(() => requests.length === 1);

      // The person's turn ends with its permission mode to write, and the write is slow —
      // the card is raised again (on a stream of its own) while it is still going.
      mockState.permissionMode = 'default';
      let written = false;
      vi.mocked(projectService.updateSessionPermission).mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 350));
        written = true;
      });
      endSend();
      await waitFor(() => requests.length === 2);
      expect([...getPendingQuestionCountsByProject().values()]).toEqual([1]);
      await waitFor(() => written);
      await settle(); // the ended turn's wrap-up runs on past the write
      expect(isSessionStreaming(turn.sessionId)).toBe(true);
      expect([...getPendingQuestionCountsByProject().values()]).toEqual([1]); // still counted

      socket.emit('permission:respond', { requestId: 'tu-link', approved: true, interactionType: 'question', response: 'this one' });
      await expect(answer).resolves.toMatchObject({ behavior: 'allow' });
      await waitFor(() => !isSessionStreaming(turn.sessionId));
    } finally {
      mockState.permissionMode = undefined;
      stopSessionTurn(turn.sessionId);
    }
  });
});
