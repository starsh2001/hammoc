/**
 * RU-13.3 v2 verdict findings (Story 65.4) on the conversation notices `handlers/websocket.ts`
 * sends — numbered as in docs/code-review/RU-13.3.verdict.v2.md:
 *  #22 complete / error / input-required notices carry the conversation's project (the link);
 *  #23 a runner's step sends no complete / error notice (the run reports once — N-11·N-12);
 *  #24 a schedule firing's turn names the firing in its notice;
 *  #25 a person's failed turn tells, in its error notice, what the engine fallback did.
 * The module harness is RU-01.2.1 v2's (websocket.ru0121v2.test.ts), verbatim.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { readdirSync, readFileSync } from 'fs';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { EngineFallbackEvent } from '@hammoc/shared';
import { initializeWebSocket, spawnSessionTurn } from '../websocket.js';
import { preferencesService } from '../../services/preferencesService.js';
import { notificationService } from '../../services/notificationService.js';
import { engineFallbackService } from '../../services/engineFallbackService.js';

const { mockState } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn() as ReturnType<typeof vi.fn>,
    permissionMode: 'default' as string,
    setModel: vi.fn(),
    close: vi.fn(),
    interrupt: vi.fn(),
    interruptImpl: (() => Promise.resolve()) as () => Promise<void>,
    sessionFileExists: false,
    indexReadFails: false,
    snippetPrompts: null as string[] | null,
    claudeLoginSessions: [] as Array<{ started: boolean; disposed: boolean }>,
  };
  return { mockState };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn().mockReturnValue(''),
  readdirSync: vi.fn().mockReturnValue([]),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
  // A settled transcript size: the turn-end flush wait ends after its stability polls.
  statSync: vi.fn().mockReturnValue({ size: 10 }),
}));

vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    },
  ),
}));

vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return mockState.permissionMode; }
    setModel(model: unknown) { mockState.setModel(model); }
    // Residency-capable, like the SDK engine (the registry keeps only such engines).
    setResident() {}
    isLive() { return true; }
    close() { mockState.close(this); }
    interrupt() { mockState.interrupt(this); return mockState.interruptImpl(); }
  },
}));

vi.mock('../../services/claudeLoginService.js', () => ({
  ClaudeLoginSession: class MockClaudeLoginSession {
    private record = { started: false, disposed: false };
    constructor() { mockState.claudeLoginSessions.push(this.record); }
    start() { this.record.started = true; }
    dispose() { this.record.disposed = true; }
  },
  deleteCredentials: vi.fn(() => true),
}));

vi.mock('../../services/accountStorageService.js', () => ({
  accountStorageService: {
    resnapshotAndSave: vi.fn().mockResolvedValue(undefined),
    captureActiveCredential: vi.fn().mockResolvedValue(undefined),
    onDeferredCaptureSettled: vi.fn(() => () => {}),
    clearCliIdentity: vi.fn().mockResolvedValue(undefined),
    setActiveKey: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../services/cliService.js', () => ({
  cliService: { checkAvailability: vi.fn(async () => true) },
}));

vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    getSessionId = vi.fn().mockResolvedValue(null);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn((slug: string, id: string) => `/mock/.claude/projects/${slug}/${id}.jsonl`);
    getProjectDir = vi.fn().mockReturnValue('/mock/.claude/projects/mock-project-slug');
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    getSessionProvider = vi.fn().mockResolvedValue('claude');
    getSessionMessages = vi.fn().mockResolvedValue({ messages: [] });
    getSessionIndexEntry = vi.fn(async () => {
      if (mockState.indexReadFails) throw new Error('EACCES: sessions-index.json');
      return null;
    });
    getCodexSessionSettings = vi.fn().mockResolvedValue(undefined);
    sessionFileExists = vi.fn(() => mockState.sessionFileExists);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
    getLastContextUsage = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

const BASE_PREFS = { theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000, permissionSyncPolicy: 'manual' };
vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn(),
    getTerminalEnabled: vi.fn().mockResolvedValue(true),
    readPreferences: vi.fn(),
  },
}));

vi.mock('../../config/index.js', () => ({
  config: {
    chat: { timeoutMs: 300000 },
    server: { port: 3000, host: '0.0.0.0', trustProxy: false },
    cors: { origin: 'http://localhost:5173', methods: ['GET', 'POST'], credentials: true },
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
    reload: vi.fn().mockResolvedValue(undefined),
  },
  formatAskQuestionPrompt: vi.fn().mockReturnValue('question'),
}));

vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: {
    maybeScheduleAutoResume: vi.fn().mockResolvedValue(undefined),
    noteTurnSuccess: vi.fn(),
    withdrawSessionAutoResume: vi.fn().mockResolvedValue(undefined),
  },
  classifyLimitNotice: () => 'usage-limit',
}));

vi.mock('../../services/engineFallbackService.js', () => ({
  engineFallbackService: { handleFailedTurn: vi.fn().mockResolvedValue(false) },
}));

vi.mock('../../services/lastTurnErrorStore.js', () => ({
  lastTurnErrorStore: { remember: vi.fn(), forget: vi.fn(), read: vi.fn().mockResolvedValue(null) },
}));

vi.mock('../../utils/networkUtils.js', () => ({
  isLocalIP: vi.fn().mockReturnValue(true),
  extractClientIP: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('../../utils/projectHammocDir.js', async () => {
  const { join } = await import('path');
  return { ensureProjectHammocDir: vi.fn(async (projectRoot: string) => join(projectRoot, '.hammoc')) };
});

vi.mock('../../utils/errors.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/errors.js')>();
  const SDKErrorCode = { UNKNOWN: 'UNKNOWN', CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW', RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED', ABORTED: 'ABORTED' };
  return {
    ...actual,
    SDKErrorCode,
    parseSDKError: vi.fn((err: unknown) => {
      if (err instanceof Error) {
        const code = /prompt is too long/i.test(err.message) ? SDKErrorCode.CONTEXT_OVERFLOW : SDKErrorCode.UNKNOWN;
        return Object.assign(err, { code });
      }
      return { message: String(err), code: SDKErrorCode.UNKNOWN };
    }),
    AbortedError: class AbortedError extends Error {
      constructor(message?: string) { super(message ?? 'Aborted'); this.name = 'AbortedError'; }
    },
  };
});

vi.mock('../../services/rateLimitProbeService.js', () => ({
  rateLimitProbeService: {
    startPolling: vi.fn(),
    stopPolling: vi.fn(),
    getCachedResult: vi.fn().mockReturnValue(null),
    getApiHealth: vi.fn().mockReturnValue(null),
    getThrottledUntil: vi.fn().mockReturnValue(null),
    hasOAuthCredentials: vi.fn().mockReturnValue(false),
    invalidateTokenCache: vi.fn(),
  },
}));

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    setSessionUnread: vi.fn().mockResolvedValue(false),
    resolveProjectPath: vi.fn().mockResolvedValue('/mock/project/path'),
    resolveOriginalPath: vi.fn().mockResolvedValue('/mock/project/path'),
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-project' }),
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    getEffectiveClaudeDefaults: vi.fn().mockResolvedValue({}),
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    readSessionPermissions: vi.fn().mockResolvedValue({}),
    updateSessionPermission: vi.fn().mockResolvedValue(undefined),
    checkBmadProject: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock('../../services/imageStorageService.js', () => ({
  imageStorageService: {
    storeImages: vi.fn(async (_slug: string, _sid: string, images: Array<{ mimeType: string; name: string }>) =>
      images.map((img) => ({ url: `/api/mock/images/${img.name}`, mimeType: img.mimeType, name: img.name }))),
    resolveImagePaths: vi.fn().mockReturnValue([]),
    deleteSessionImages: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: { invalidate: vi.fn(), getProjectStatus: vi.fn().mockResolvedValue({ projectSlug: 'test-project', activeSessionCount: 0, totalSessionCount: 0, terminalCount: 0 }) },
}));

vi.mock('../../services/historyParser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/historyParser.js')>();
  return { ...actual, parseJSONLFile: vi.fn().mockResolvedValue([]) };
});

vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

vi.mock('../../utils/snippetResolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/snippetResolver.js')>();
  return {
    ...actual,
    resolveSnippet: vi.fn((...args: Parameters<typeof actual.resolveSnippet>) =>
      mockState.snippetPrompts ? Promise.resolve(mockState.snippetPrompts) : actual.resolveSnippet(...args)),
  };
});

const WD = '/valid/path';
const uuid = () => crypto.randomUUID();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await sleep(20);
  }
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Callbacks = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CanUseTool = (tool: string, input: Record<string, unknown>, options: any) => Promise<PermissionResult>;
/** A send that completes cleanly. */
const completes = (extra: Record<string, unknown> = {}) => async (_c: unknown, cb: Callbacks) => {
  cb.onComplete({ id: 'm-1', sessionId: '', content: 'done', lastMessage: 'done', done: true, ...extra });
  return { done: true, ...extra };
};
/** A send that stays open until the turn is aborted. */
const hangs = (opts: { abortController?: AbortController }) =>
  new Promise((resolve) => opts.abortController?.signal.addEventListener('abort', () => resolve({ done: false })));

describe('RU-13.3 v2 verdict findings — conversation notices', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const clients: ClientSocket[] = [];

  async function connect(): Promise<ClientSocket> {
    const socket = await new Promise<ClientSocket>((resolve) => {
      const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
      s.on('connect', () => resolve(s));
    });
    clients.push(socket);
    return socket;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockState.sendImpl = vi.fn(completes());
    mockState.permissionMode = 'default';
    mockState.interruptImpl = () => Promise.resolve();
    mockState.sessionFileExists = false;
    mockState.indexReadFails = false;
    mockState.snippetPrompts = null;
    mockState.claudeLoginSessions = [];
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(preferencesService.readPreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(readdirSync).mockReturnValue([] as never);
    vi.mocked(readFileSync).mockReturnValue('' as never);
    vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  it('#22 a completed turn\'s notice carries its project, so the link opens the conversation', async () => {
    const client = await connect();
    const sid = uuid();
    client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length > 0)).toBe(true);
    const [id, , , ctx] = vi.mocked(notificationService.notifyComplete).mock.calls[0];
    expect(id).toBe(sid);
    expect(ctx).toMatchObject({ projectSlug: 'mock-project-slug' });
  });

  it('#22 an approval wait\'s notice carries its project too', async () => {
    mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }, canUseTool: CanUseTool) => {
      void canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'tu-1' });
      return hangs(opts);
    });
    const client = await connect();
    const sid = uuid();
    client.emit('chat:send', { content: 'run ls', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => vi.mocked(notificationService.notifyInputRequired).mock.calls.length > 0)).toBe(true);
    const [id, tool, , ctx] = vi.mocked(notificationService.notifyInputRequired).mock.calls[0];
    expect([id, tool]).toEqual([sid, 'Bash']);
    expect(ctx).toMatchObject({ projectSlug: 'mock-project-slug' });
    client.emit('chat:abort', { sessionId: sid });
  });

  it('#22 a failed turn\'s notice carries its project (no engine fallback decision)', async () => {
    mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'billing_error', content: 'Credit balance is too low', lastMessage: 'Credit balance is too low' }));
    const client = await connect();
    const sid = uuid();
    client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => vi.mocked(notificationService.notifyError).mock.calls.length > 0)).toBe(true);
    expect(notificationService.notifyError).toHaveBeenCalledWith(sid, 'Credit balance is too low', { projectSlug: 'mock-project-slug' });
    expect(notificationService.notifyComplete).not.toHaveBeenCalled();
  });

  describe('#23 a runner step sends no turn notice', () => {
    it('completed step', async () => {
      const res = await spawnSessionTurn({ prompt: 'step', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'bypassPermissions', provider: 'claude', lang: 'en', runnerTurn: true });
      expect(res.ok).toBe(true);
      if (res.ok) await res.turn.ended;
      expect(notificationService.notifyComplete).not.toHaveBeenCalled();
    });

    it('step ending on an error result', async () => {
      mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'billing_error', content: 'Credit balance is too low', lastMessage: 'Credit balance is too low' }));
      const res = await spawnSessionTurn({ prompt: 'step', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'bypassPermissions', provider: 'claude', lang: 'en', runnerTurn: true });
      if (res.ok) await res.turn.ended;
      expect(notificationService.notifyError).not.toHaveBeenCalled();
    });

    it('step whose engine ended without a result', async () => {
      mockState.sendImpl = vi.fn(async () => ({ done: false }));
      const res = await spawnSessionTurn({ prompt: 'step', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'bypassPermissions', provider: 'claude', lang: 'en', runnerTurn: true });
      if (res.ok) await res.turn.ended;
      expect(notificationService.notifyError).not.toHaveBeenCalled();
    });

    it('the same turn outside a runner still notifies (control)', async () => {
      const res = await spawnSessionTurn({ prompt: 'step', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'bypassPermissions', provider: 'claude', lang: 'en' });
      if (res.ok) await res.turn.ended;
      expect(await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length > 0)).toBe(true);
    });
  });

  it('#24 a schedule firing\'s turn names the firing in its notice', async () => {
    const scheduleNotice = { promptHead: 'nightly report', fireAt: 1_800_000_000_000 };
    const res = await spawnSessionTurn({ prompt: 'nightly report', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'default', provider: 'claude', lang: 'en', scheduled: true, scheduleNotice });
    if (res.ok) await res.turn.ended;
    expect(await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length > 0)).toBe(true);
    const ctx = vi.mocked(notificationService.notifyComplete).mock.calls[0][3];
    expect(ctx).toMatchObject({ schedule: scheduleNotice });
  });

  it('#25 a person\'s failed turn tells where the engine fallback sent the message', async () => {
    const decided: EngineFallbackEvent = {
      sessionId: 'x', projectSlug: 'mock-project-slug', outcome: 'moved', fromProvider: 'claude', toProvider: 'codex', reason: 'error', toSessionId: 'codex-thread-1',
    };
    vi.mocked(engineFallbackService.handleFailedTurn).mockImplementation((async (_turn: unknown, onDecided?: (e: EngineFallbackEvent) => void) => {
      onDecided?.(decided);
      return true;
    }) as never);
    mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'billing_error', content: 'Credit balance is too low', lastMessage: 'Credit balance is too low' }));
    const client = await connect();
    const sid = uuid();
    client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => vi.mocked(notificationService.notifyError).mock.calls.length > 0)).toBe(true);
    // One notice, sent with the decision — not a bare one before it.
    await sleep(100);
    expect(notificationService.notifyError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notificationService.notifyError).mock.calls[0][2]).toMatchObject({ fallback: decided });
  });
});
