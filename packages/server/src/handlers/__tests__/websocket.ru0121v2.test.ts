/**
 * RU-01.2.1 v2 verdict findings (Story 65.4) — one regression test per finding fixed in
 * `handlers/websocket.ts`, numbered as in docs/code-review/RU-01.2.1.verdict.v2.md.
 * Findings covered elsewhere: #20 (websocket.sessionOwnership), #23 (websocket.harnessRooms),
 * #29 (preferencesApplyService), #30 (the pair-test batch itself).
 * The `verify2` block: findings #31–#34 of docs/code-review/RU-01.2.1.verify2.v2.md (#34's
 * client half: useStreaming.steerDropped, ChatInput.composerGuards); the `verify3` tests
 * inside it cover docs/code-review/RU-01.2.1.verify3.v2.md #32 (its engine half:
 * chatService.test "setPermissionMode on a live query") and new-1.
 * Also docs/code-review/RU-03.2.1.verify10.v2.md #20 (server half — its client half: ChatPage.ru0321).
 * The `verify10` block: docs/code-review/RU-01.2.1.verify10.v2.md #38 and #40 (#39's wiring:
 * websocket.viewerPresence; its stores: humanConfirmationService, backupSetupService,
 * viewerPresenceService; #38's fallback records: sessionHandoffStore, engineFallbackService).
 * The `verify15` block: docs/code-review/RU-01.2.1.verify15.v2.md #42 and #42 신규-R.
 * The `RU-14.3 v2 #10` block: docs/code-review/RU-14.3.verify5.v2.md #10 (the runner's resume
 * leg: productEngineRunnerTurn; the reuse comparison: residencyActivation, chatService).
 * The `RU-09.1.1 v2 #54 신규-A` block: docs/code-review/RU-09.1.1.verify66.v2.md #54 신규-A (the
 * close follower: engineResidencyRegistry.relocation, projectRelocationService.followClosedEngine).
 * The `verify25 #45` block: docs/code-review/RU-01.2.1.verify25.v2.md #45 (the refusal on the
 * response: streamHandler; its eviction: chatService; the retry rule: stopStrategy; the fallback
 * kind: engineFallbackService; 신규-A, the runner's resume leg: productEngineResultError).
 * The `verify43 #53` block: docs/code-review/RU-01.2.1.verify43.v2.md 신규-A (the client half:
 * PromptChainBanner, chainStore; the MCP word: hammocMcpChainSnippetTools, hammocMcpSessionTidyTools).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import {
  initializeWebSocket,
  createHeadlessStream,
  createRunnerCanUseTool,
  rekeyStream,
  isSessionStreaming,
  finalizeStream,
  pushChainItems,
  getChainItems,
  removeChainItem,
  clearChain,
  applySessionPermissionMode,
  getQueuedChainPermissionModes,
  getChainFailureLockCount,
  spawnSessionTurn,
  startSessionTurn,
  setChainDrainFailureInjection,
  UNATTENDED_DISALLOWED_TOOLS,
  getChainHalt,
  isSessionFreeForRunner,
  stopSessionTurn,
} from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';
import { projectService } from '../../services/projectService.js';
import { preferencesService } from '../../services/preferencesService.js';
import { notificationService } from '../../services/notificationService.js';
import { imageStorageService } from '../../services/imageStorageService.js';
import { accountStorageService } from '../../services/accountStorageService.js';
import { lastTurnErrorStore } from '../../services/lastTurnErrorStore.js';
import { limitAutoResumeService } from '../../services/limitAutoResumeService.js';
import { engineFallbackService } from '../../services/engineFallbackService.js';
import { sessionHandoffStore } from '../../services/sessionHandoffStore.js';
import { cliService } from '../../services/cliService.js';
import { EngineResidencyRegistry } from '../../services/engineResidencyRegistry.js';
import { SnippetError } from '../../utils/snippetResolver.js';
import { peekSessionSelection } from '../../utils/sessionSelectionLedger.js';
import { getTurnOutcome } from '../../utils/sessionTurnLedger.js';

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
    /** The index entry a SessionService made inside a handler reads (verify53). */
    indexEntry: null as Record<string, unknown> | null,
    snippetPrompts: null as string[] | null,
    snippetError: null as Error | null,
    claudeLoginSessions: [] as Array<{ started: boolean; disposed: boolean }>,
    // verify2 #32: the live-query setters can refuse; every send records its engine.
    setModelImpl: (() => undefined) as (model: unknown) => unknown,
    setPermissionModeImpl: (() => undefined) as (mode: unknown) => unknown,
    engines: [] as unknown[],
    // RU-14.3 v2 #10: when set, each engine reports the creation params its first send brought
    // (ChatService.getQueryCreationParams); null = engines report none.
    creationParams: null as Map<unknown, Record<string, unknown>> | null,
    // verify18 #43: the engine's queued-steer count, its withdrawal, and its dropped-steer box.
    queuedSteers: 0,
    withdraw: vi.fn(),
    withdrawImpl: (() => Promise.resolve()) as () => Promise<void>,
    dropped: [] as Array<{ id: string; content: string }>,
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
    // RU-09.1.1 v2 #54 신규-A: the folder the engine was created for (the reuse decision compares it).
    private readonly wd: string | undefined;
    constructor(config?: { workingDirectory?: string }) { this.wd = config?.workingDirectory; }
    getWorkingDirectory() { return this.wd; }
    sendMessageWithCallbacks(...args: unknown[]) {
      mockState.engines.push(this);
      const opts = (args[2] ?? {}) as Record<string, unknown>;
      if (mockState.creationParams && !mockState.creationParams.has(this)) {
        mockState.creationParams.set(this, {
          effort: opts.effort,
          thinking: opts.thinking,
          maxThinkingTokens: opts.maxThinkingTokens,
          ...(opts.disallowedTools ? { disallowedTools: opts.disallowedTools } : {}),
        });
      }
      return mockState.sendImpl(...args);
    }
    getQueryCreationParams() { return mockState.creationParams?.get(this) ?? null; }
    setPermissionMode(mode: unknown) { return mockState.setPermissionModeImpl(mode); }
    getPermissionMode() { return mockState.permissionMode; }
    setModel(model: unknown) { mockState.setModel(model); return mockState.setModelImpl(model); }
    // Residency-capable, like the SDK engine (the registry keeps only such engines).
    setResident() {}
    isLive() { return true; }
    close() { mockState.close(this); }
    interrupt() { mockState.interrupt(this); return mockState.interruptImpl(); }
    queuedSteerCount() { return mockState.queuedSteers; }
    withdrawQueuedSteers() { mockState.withdraw(this); return mockState.withdrawImpl(); }
    takeDroppedSteers() { return mockState.dropped.splice(0); }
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
      return mockState.indexEntry;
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
  // The real rule (a CLI "API Error: …" notice is transient) — #49's retry reads it.
  classifyLimitNotice: (notice: string) => (/^\s*API Error:/i.test(notice) ? 'transient' : 'usage-limit'),
}));

vi.mock('../../services/engineFallbackService.js', () => ({
  engineFallbackService: { handleFailedTurn: vi.fn().mockResolvedValue(false), rekeySession: vi.fn() },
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
  const SDKErrorCode = { UNKNOWN: 'UNKNOWN', CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW', RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED', ABORTED: 'ABORTED', AUTHENTICATION_ERROR: 'AUTHENTICATION_ERROR' };
  return {
    ...actual,
    SDKErrorCode,
    parseSDKError: vi.fn((err: unknown) => {
      if (err instanceof Error) {
        const code = /prompt is too long/i.test(err.message) ? SDKErrorCode.CONTEXT_OVERFLOW
          : /authentication/i.test(err.message) ? SDKErrorCode.AUTHENTICATION_ERROR
          : /rate limit/i.test(err.message) ? SDKErrorCode.RATE_LIMIT_EXCEEDED
          : SDKErrorCode.UNKNOWN;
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
      mockState.snippetError ? Promise.reject(mockState.snippetError)
        : mockState.snippetPrompts ? Promise.resolve(mockState.snippetPrompts) : actual.resolveSnippet(...args)),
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
// 1×1 transparent PNG.
const PNG = { mimeType: 'image/png', name: 'a.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' };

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
const sendsOf = (content: string) => mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).length;

describe('RU-01.2.1 v2 verdict findings', () => {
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
    mockState.indexEntry = null;
    mockState.snippetPrompts = null;
    mockState.snippetError = null;
    mockState.claudeLoginSessions = [];
    mockState.setModelImpl = () => undefined;
    mockState.setPermissionModeImpl = () => undefined;
    mockState.engines = [];
    mockState.creationParams = null;
    mockState.queuedSteers = 0;
    mockState.withdrawImpl = () => Promise.resolve();
    mockState.dropped = [];
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(preferencesService.readPreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(readdirSync).mockReturnValue([] as never);
    vi.mocked(readFileSync).mockReturnValue('' as never);
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  it('#1 the phantom-checkpoint cleanup keeps another conversation that started meanwhile', async () => {
    let listing = 0;
    vi.mocked(readdirSync).mockImplementation((() => (listing++ === 0 ? [] : ['other.jsonl', 'phantom.jsonl'])) as never);
    vi.mocked(readFileSync).mockImplementation(((p: string) => {
      if (String(p).endsWith('other.jsonl')) return '{"type":"queue-operation"}\n{"type":"file-history-snapshot"}\n';
      if (String(p).endsWith('phantom.jsonl')) return '{"type":"file-history-snapshot"}\n{"type":"file-history-snapshot"}\n';
      return '';
    }) as never);
    const client = await connect();
    const sid = uuid();
    client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => vi.mocked(unlinkSync).mock.calls.length > 0)).toBe(true);
    await sleep(50);
    const removed = vi.mocked(unlinkSync).mock.calls.map((c) => String(c[0]));
    expect(removed.some((p) => p.endsWith('phantom.jsonl'))).toBe(true);
    expect(removed.some((p) => p.endsWith('other.jsonl'))).toBe(false);
  });

  it("#2 a fork's multi-prompt snippet tail is queued on the fork, never on the parent", async () => {
    const parent = uuid();
    const fork = uuid();
    mockState.snippetPrompts = ['FIRST', 'SECOND'];
    mockState.sendImpl = vi.fn((_c: unknown, cb: Callbacks, opts: { abortController?: AbortController }) => {
      cb.onSessionInit(fork, {});
      return hangs(opts);
    });
    const client = await connect();
    client.emit('session:join', parent, 'test-project');
    await sleep(100);
    client.emit('chat:send', { content: '%multi', workingDirectory: WD, sessionId: parent, resume: true, forkSession: true, resumeSessionAt: 'a-1' });
    expect(await waitFor(() => getChainItems(fork).length > 0)).toBe(true);
    expect(getChainItems(fork).map((i) => i.content)).toEqual(['SECOND']);
    expect(getChainItems(parent)).toEqual([]);
  });

  it('#3 an item queued while the drain turn flushes, after a clear, still gets run', async () => {
    const sid = uuid();
    const original = sessionBufferManager.reloadFromJSONL.bind(sessionBufferManager);
    let releaseReload: (() => void) | undefined;
    const spy = vi.spyOn(sessionBufferManager, 'reloadFromJSONL').mockImplementation(async (...args) => {
      if (sendsOf('A') === 1 && !releaseReload) {
        return new Promise((resolve) => { releaseReload = () => resolve([]); });
      }
      return original(...args);
    });
    try {
      expect(pushChainItems(sid, ['A'], { workingDirectory: WD }).ok).toBe(true);
      expect(await waitFor(() => releaseReload !== undefined, 5000)).toBe(true);
      // The drain turn is in its turn-end flush: still listed, so an add books no drain of its own.
      clearChain(sid);
      expect(pushChainItems(sid, ['C'], { workingDirectory: WD }).ok).toBe(true);
      releaseReload!();
      expect(await waitFor(() => sendsOf('C') === 1, 5000)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }, 15000);

  it('#4 a turn started during the join\'s async window is not ended on screen by a late "not running"', async () => {
    const sid = uuid();
    let releaseRead: (() => void) | undefined;
    vi.mocked(lastTurnErrorStore.read).mockImplementationOnce(() => new Promise((resolve) => { releaseRead = () => resolve(null); }));
    const client = await connect();
    const statuses: Array<{ active: boolean; sessionId: string }> = [];
    client.on('stream:status', (d) => statuses.push(d));
    client.emit('session:join', sid, 'test-project');
    expect(await waitFor(() => releaseRead !== undefined)).toBe(true);
    const { stream } = createHeadlessStream(sid, new AbortController(), 'test-project');
    releaseRead!();
    expect(await waitFor(() => statuses.length > 0)).toBe(true);
    await sleep(50);
    expect(statuses.at(-1)).toMatchObject({ active: true, sessionId: sid });
    await finalizeStream(sid, 'en', stream);
  }, 15000);

  it("#5 a model-less turn on a resident engine runs the conversation's default model, not the SDK's", async () => {
    vi.mocked(projectService.getEffectiveClaudeDefaults).mockResolvedValue({ model: 'claude-project-default' } as never);
    const client = await connect();
    const sid = uuid();
    const ended: string[] = [];
    client.on('stream:complete-messages', (d) => ended.push(d.sessionId));
    client.emit('chat:send', { content: 'first', workingDirectory: WD, sessionId: sid, model: 'claude-picked' });
    expect(await waitFor(() => ended.includes(sid), 8000)).toBe(true);
    mockState.setModel.mockClear();
    client.emit('chat:send', { content: 'second', workingDirectory: WD, sessionId: sid, resume: true });
    expect(await waitFor(() => sendsOf('second') === 1, 8000)).toBe(true);
    expect(mockState.setModel).toHaveBeenCalledTimes(1);
    expect(mockState.setModel).toHaveBeenCalledWith('claude-project-default');
  }, 20000);

  it('#6 answering one of two parallel approval requests keeps the inactivity timer paused for the other', async () => {
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...BASE_PREFS, chatTimeoutMs: 5000 } as never);
    const parked: Array<Promise<PermissionResult>> = [];
    mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }, canUseTool: CanUseTool) => {
      const signal = new AbortController().signal;
      parked.push(canUseTool('Bash', { command: 'a' }, { signal, toolUseID: 'p-1' }));
      parked.push(canUseTool('Bash', { command: 'b' }, { signal, toolUseID: 'p-2' }));
      return hangs(opts);
    });
    const client = await connect();
    const requests: string[] = [];
    client.on('permission:request', (r) => requests.push(r.id));
    client.emit('chat:send', { content: 'two tools', workingDirectory: WD, sessionId: uuid() });
    expect(await waitFor(() => requests.length === 2)).toBe(true);
    client.emit('permission:respond', { requestId: 'p-1', approved: true, interactionType: 'permission' });
    await parked[0];
    await sleep(5600);
    expect(mockState.interrupt).not.toHaveBeenCalled();
    client.emit('permission:respond', { requestId: 'p-2', approved: true, interactionType: 'permission' });
    await parked[1];
  }, 20000);

  it('#7 the turn-ending result reaches the screen as message:complete (the boundary the BS-19 rescue reads)', async () => {
    const client = await connect();
    const received: unknown[] = [];
    client.on('message:complete', (d) => received.push(d));
    client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: uuid() });
    expect(await waitFor(() => received.length > 0)).toBe(true);
    expect(received).toHaveLength(1);
  });

  describe('auto-compact recovery (resume overflow → /compact → retry)', () => {
    const overflowThen = (retry: (opts: { abortController?: AbortController }, cb: Callbacks) => unknown) =>
      vi.fn(async (content: string, cb: Callbacks, opts: { abortController?: AbortController }) => {
        if (content === '/compact') return completes()(content, cb);
        if (mockState.sendImpl.mock.calls.length === 1) throw new Error('prompt is too long');
        return retry(opts, cb);
      });

    it('#8 an error result of the retry is routed like the first send (fallback / auto-resume, no success record)', async () => {
      mockState.sendImpl = overflowThen(async () => ({ done: true, isError: true, apiErrorCode: 'rate_limit', content: 'Usage limit reached' }));
      const client = await connect();
      const sid = uuid();
      const ended: string[] = [];
      client.on('stream:complete-messages', (d) => ended.push(d.sessionId));
      client.emit('chat:send', { content: 'long chat', workingDirectory: WD, sessionId: sid, resume: true });
      expect(await waitFor(() => ended.includes(sid), 8000)).toBe(true);
      await sleep(50);
      expect(engineFallbackService.handleFailedTurn).toHaveBeenCalledTimes(1);
      expect(limitAutoResumeService.maybeScheduleAutoResume).toHaveBeenCalledTimes(1);
      expect(limitAutoResumeService.noteTurnSuccess).not.toHaveBeenCalled();
    }, 15000);

    it("#17 the retry gets hang detection back after the /compact turn's result disposed it", async () => {
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...BASE_PREFS, chatTimeoutMs: 5000 } as never);
      mockState.sendImpl = overflowThen((opts) => hangs(opts));
      const client = await connect();
      client.emit('chat:send', { content: 'long chat', workingDirectory: WD, sessionId: uuid(), resume: true });
      expect(await waitFor(() => sendsOf('long chat') === 2, 4000)).toBe(true);
      expect(await waitFor(() => mockState.interrupt.mock.calls.length > 0, 7000)).toBe(true);
    }, 15000);
  });

  it('#9 a throw before the engine send (attachment store, ENOSPC) surfaces as an error card', async () => {
    vi.mocked(imageStorageService.storeImages).mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    const client = await connect();
    const errors: Array<{ message: string }> = [];
    client.on('error', (e) => errors.push(e));
    client.emit('chat:send', { content: 'see this', workingDirectory: WD, sessionId: uuid(), images: [PNG] });
    expect(await waitFor(() => errors.length > 0)).toBe(true);
    expect(errors[0].message).toContain('ENOSPC');
    expect(mockState.sendImpl).not.toHaveBeenCalled();
  });

  it('#10 a question parked when Stop is pressed is refused, never answered blank and allowed', async () => {
    let answer: Promise<PermissionResult> | undefined;
    mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }, canUseTool: CanUseTool) => {
      answer = canUseTool('AskUserQuestion', {
        questions: [{ question: 'Which one?', header: '', options: [{ label: 'A', description: '' }], multiSelect: false }],
      }, { signal: new AbortController().signal, toolUseID: 'q-10' });
      return hangs(opts);
    });
    const client = await connect();
    const requests: string[] = [];
    client.on('permission:request', (r) => requests.push(r.id));
    client.emit('chat:send', { content: 'ask me', workingDirectory: WD, sessionId: uuid() });
    expect(await waitFor(() => requests.length === 1)).toBe(true);
    client.emit('chat:abort');
    const result = await answer!;
    expect(result.behavior).toBe('deny');
  });

  it('#11 session:join refuses ids that are not plain path segments', async () => {
    const client = await connect();
    const statuses: unknown[] = [];
    client.on('stream:status', (d) => statuses.push(d));
    client.emit('session:join', '../../secrets', 'test-project');
    client.emit('session:join', uuid(), '../../../etc');
    await sleep(300);
    expect(statuses).toEqual([]);
  });

  it("#13 a fork leaves the parent's other tabs where they are", async () => {
    const parent = uuid();
    const fork = uuid();
    mockState.sendImpl = vi.fn((_c: unknown, cb: Callbacks, opts: { abortController?: AbortController }) => {
      cb.onSessionInit(fork, {});
      return hangs(opts);
    });
    const forker = await connect();
    const watcher = await connect();
    forker.emit('session:join', parent, 'test-project');
    watcher.emit('session:join', parent, 'test-project');
    await sleep(150);
    const forkedSeen: string[] = [];
    forker.on('session:forked', () => forkedSeen.push('forker'));
    watcher.on('session:forked', () => forkedSeen.push('watcher'));
    forker.emit('chat:send', { content: 'branch off', workingDirectory: WD, sessionId: parent, resume: true, forkSession: true, resumeSessionAt: 'a-1' });
    expect(await waitFor(() => forkedSeen.includes('forker'))).toBe(true);
    await sleep(100);
    expect(forkedSeen).toEqual(['forker']);
    expect(isSessionStreaming(parent)).toBe(false);
  });

  it('#14 removing a queued item whose turn waits on an approval settles the wait first (like Stop)', async () => {
    const sid = uuid();
    let parked: Promise<PermissionResult> | undefined;
    mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }, canUseTool: CanUseTool) => {
      parked = canUseTool('Bash', { command: 'rm -rf build' }, { signal: new AbortController().signal, toolUseID: 't-14' });
      return hangs(opts);
    });
    expect(pushChainItems(sid, ['needs approval'], { workingDirectory: WD }).ok).toBe(true);
    expect(await waitFor(() => parked !== undefined, 5000)).toBe(true);
    const [item] = getChainItems(sid);
    expect(removeChainItem(sid, item.id).stoppedTurn).toBe(true);
    const result = await Promise.race([parked!, sleep(500).then(() => 'still parked' as const)]);
    expect(result).toMatchObject({ behavior: 'deny' });
  }, 15000);

  it("#15 a replaced turn's late session init leaves its replacement's key alone", async () => {
    const key = `pending-${uuid()}`;
    const real = uuid();
    const { stream: replaced } = createHeadlessStream(key, new AbortController(), 'test-project');
    const { stream: replacement } = createHeadlessStream(key, new AbortController(), 'test-project');
    // RU-03.1 v2 #21: nothing moved, so the late birth names no provisional key —
    // the replacement's page must not follow the dead turn's id.
    expect(rekeyStream(replaced, real)).toBeUndefined();
    expect(isSessionStreaming(key)).toBe(true);
    expect(isSessionStreaming(real)).toBe(false);
    expect(replaced.sessionId).toBe(real);
    await finalizeStream(key, 'en', replacement);
  }, 15000);

  it('RU-03.1 v2 #21 a rekey that moves the stream returns the key it moved off', async () => {
    const key = uuid();
    const real = uuid();
    const { stream } = createHeadlessStream(key, new AbortController(), 'test-project');
    expect(rekeyStream(stream, real)).toBe(key);
    expect(rekeyStream(stream, real)).toBeUndefined();
    await finalizeStream(real, 'en', stream);
  }, 15000);

  it("#16 a late interrupt failure of a replaced turn does not close the new turn's engine", async () => {
    const sid = uuid();
    let rejectInterrupt: ((e: Error) => void) | undefined;
    mockState.interruptImpl = () => new Promise((_resolve, reject) => { rejectInterrupt = reject; });
    mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }) => hangs(opts));
    const client = await connect();
    client.emit('chat:send', { content: 'first', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => sendsOf('first') === 1)).toBe(true);
    client.emit('chat:abort');
    expect(await waitFor(() => rejectInterrupt !== undefined)).toBe(true);
    client.emit('chat:send', { content: 'second', workingDirectory: WD, sessionId: sid, resume: true });
    expect(await waitFor(() => sendsOf('second') === 1)).toBe(true);
    await sleep(50);
    const closedBefore = mockState.close.mock.calls.length;
    rejectInterrupt!(new Error('interrupt failed late'));
    await sleep(100);
    expect(mockState.close.mock.calls.length).toBe(closedBefore);
  }, 15000);

  it('#18 a queued item whose failed attempt already used a tool is not resent', async () => {
    const sid = uuid();
    mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks) => {
      cb.onToolUse({ id: 'tool-18', name: 'Bash', input: { command: 'make migrate' } });
      throw new Error('engine crashed');
    });
    expect(pushChainItems(sid, ['migrate then commit'], { workingDirectory: WD }).ok).toBe(true);
    expect(await waitFor(() => vi.mocked(projectService.writeChainFailures).mock.calls.length > 0, 6000)).toBe(true);
    await sleep(1500);
    expect(sendsOf('migrate then commit')).toBe(1);
  }, 15000);

  it("#19 a mode change never widens a machine item past its caller's ceiling (narrowing still follows)", async () => {
    const sid = uuid();
    const { stream } = createHeadlessStream(sid, new AbortController(), 'test-project');
    expect(pushChainItems(sid, ['from another AI'], { workingDirectory: WD, permissionMode: 'default' }).ok).toBe(true);
    await applySessionPermissionMode(sid, 'bypassPermissions', { reason: 'test' });
    expect(getQueuedChainPermissionModes(sid)).toEqual(['default']);
    await applySessionPermissionMode(sid, 'plan', { reason: 'test' });
    expect(getQueuedChainPermissionModes(sid)).toEqual(['plan']);
    clearChain(sid);
    await finalizeStream(sid, 'en', stream);
  }, 15000);

  it("#21 a runner-spawned turn does not write the run's mode into the conversation's memory", async () => {
    mockState.permissionMode = 'bypassPermissions';
    const res = await spawnSessionTurn({ prompt: 'run step', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'bypassPermissions', runnerTurn: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    await res.turn.ended;
    expect(projectService.updateSessionPermission).not.toHaveBeenCalled();
  }, 15000);

  // RU-05.3 v2 #2 (the same turn-end rule as #21): a turn another conversation's tool opened
  // or queued runs at that conversation's ceiling — never this conversation's memory.
  describe("RU-05.3 v2 #2 — turns at another conversation's ceiling", () => {
    const remembered = (sid: string) => vi.mocked(projectService.updateSessionPermission).mock.calls.filter((c) => c[1] === sid);

    it("a turn hammoc_session_send opened does not write its mode into the conversation's memory", async () => {
      mockState.permissionMode = 'bypassPermissions';
      const sid = uuid();
      expect(startSessionTurn({ sessionId: sid, projectSlug: 'test-project', workingDirectory: WD, data: { content: 'from another AI', permissionMode: 'bypassPermissions' } })).toEqual({ ok: true });
      expect(await waitFor(() => sendsOf('from another AI') === 1)).toBe(true);
      expect(await waitFor(() => !isSessionStreaming(sid))).toBe(true);
      await sleep(300);
      expect(remembered(sid)).toEqual([]);
    }, 15000);

    it("a machine-queued item's turn does not either; a person's queued turn still does", async () => {
      mockState.permissionMode = 'bypassPermissions';
      const machine = uuid();
      expect(pushChainItems(machine, ['queued by another AI'], { workingDirectory: WD, permissionMode: 'bypassPermissions' }).ok).toBe(true);
      expect(await waitFor(() => sendsOf('queued by another AI') === 1)).toBe(true);
      expect(await waitFor(() => !isSessionStreaming(machine))).toBe(true);
      await sleep(300);
      expect(remembered(machine)).toEqual([]);

      const person = uuid();
      expect(pushChainItems(person, ['a person asked for this'], { workingDirectory: WD, permissionMode: 'bypassPermissions', personOrigin: true }).ok).toBe(true);
      expect(await waitFor(() => remembered(person).length > 0, 6000)).toBe(true);
      expect(remembered(person)[0]?.[2]).toBe('bypassPermissions');
    }, 15000);
  });

  it("RU-05.3 v2 #5 a conversation's mode changes run one at a time; a change whose judgment moved meanwhile applies nothing", async () => {
    const sid = uuid();
    const persisted = () => vi.mocked(projectService.updateSessionPermission).mock.calls.filter((c) => c[1] === sid).map((c) => c[2]);
    // The person's change is slow to land (its memory write).
    vi.mocked(projectService.updateSessionPermission).mockImplementationOnce(() => sleep(100).then(() => undefined));
    const person = applySessionPermissionMode(sid, 'plan', { projectSlug: 'test-project', reason: 'person' });
    let seenAtCheck: unknown[] | undefined;
    const tool = applySessionPermissionMode(sid, 'auto', {
      projectSlug: 'test-project',
      reason: 'tool',
      stillJudged: async () => {
        seenAtCheck = persisted();
        return false;
      },
    });
    expect(await person).toMatchObject({ ok: true, appliedMode: 'plan' });
    expect(await tool).toEqual({ ok: false, changedMeanwhile: true });
    expect(seenAtCheck).toEqual(['plan']);
    expect(persisted()).toEqual(['plan']);
  }, 15000);

  it("#22 a Claude SDK turn that ends on an error result is notified as an error, not \"response complete\"", async () => {
    vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
    mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'billing_error', content: 'Credit balance is too low', lastMessage: 'Credit balance is too low' }));
    const client = await connect();
    const sid = uuid();
    client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid });
    expect(await waitFor(() => vi.mocked(notificationService.notifyError).mock.calls.length > 0)).toBe(true);
    // RU-13.3 v2 #22: the notice also carries the conversation's project (its link).
    expect(notificationService.notifyError).toHaveBeenCalledWith(sid, 'Credit balance is too low', { projectSlug: 'mock-project-slug' });
    expect(notificationService.notifyComplete).not.toHaveBeenCalled();
  });

  describe('#24 auth:start overtaken during its awaits', () => {
    it('a second start leaves exactly one live login session', async () => {
      let release: (() => void) | undefined;
      vi.mocked(accountStorageService.resnapshotAndSave).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(undefined); }));
      const client = await connect();
      client.emit('auth:start');
      expect(await waitFor(() => release !== undefined)).toBe(true);
      client.emit('auth:start');
      expect(await waitFor(() => mockState.claudeLoginSessions.length === 1)).toBe(true);
      release!();
      await sleep(100);
      expect(mockState.claudeLoginSessions.filter((s) => s.started && !s.disposed)).toHaveLength(1);
    });

    it('a disconnect leaves no login session behind', async () => {
      let release: (() => void) | undefined;
      vi.mocked(accountStorageService.resnapshotAndSave).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(undefined); }));
      const client = await connect();
      client.emit('auth:start');
      expect(await waitFor(() => release !== undefined)).toBe(true);
      client.disconnect();
      await sleep(100);
      release!();
      await sleep(100);
      expect(mockState.claudeLoginSessions).toHaveLength(0);
    });
  });

  it('#25 a late session:leave naming the previous conversation keeps the socket on the current stream', async () => {
    const previous = uuid();
    const current = uuid();
    const client = await connect();
    client.emit('session:join', previous, 'test-project');
    await sleep(100);
    const { stream } = createHeadlessStream(current, new AbortController(), 'test-project');
    const statuses: Array<{ active: boolean; sessionId: string }> = [];
    client.on('stream:status', (d) => statuses.push(d));
    client.emit('session:join', current, 'test-project');
    expect(await waitFor(() => statuses.some((s) => s.sessionId === current && s.active))).toBe(true);
    client.emit('session:leave', previous);
    await sleep(100);
    expect(stream.sockets.size).toBe(1);
    await finalizeStream(current, 'en', stream);
  }, 15000);

  it('#26 an unreadable sessions index fails the send instead of reading as "no record"', async () => {
    mockState.indexReadFails = true;
    const client = await connect();
    const errors: Array<{ message: string }> = [];
    client.on('error', (e) => errors.push(e));
    client.emit('chat:send', { content: 'continue', workingDirectory: WD, sessionId: uuid() });
    expect(await waitFor(() => errors.length > 0)).toBe(true);
    expect(errors[0].message).toContain('sessions-index');
    expect(mockState.sendImpl).not.toHaveBeenCalled();
  });

  // RU-03.2.1 v2 verify10 #20 — the server half: a typed `/session/new` address.
  it('RU-03.2.1 verify10 #20 a send naming a non-UUID conversation is refused before any engine, its text returned', async () => {
    const client = await connect();
    const errors: Array<{ code: string; restoreContent?: string; restoreSource?: string }> = [];
    client.on('error', (e) => errors.push(e));
    client.emit('chat:send', { content: 'hello there', workingDirectory: WD, sessionId: 'new' });
    expect(await waitFor(() => errors.length > 0)).toBe(true);
    expect(errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', restoreContent: 'hello there', restoreSource: 'send' });
    expect(mockState.sendImpl).not.toHaveBeenCalled();
  });

  it('#27 a send refused for its resume shape leaves no attachment and no message on screen', async () => {
    const client = await connect();
    const errors: unknown[] = [];
    const shown: unknown[] = [];
    client.on('error', (e) => errors.push(e));
    client.on('user:message', (m) => shown.push(m));
    client.emit('chat:send', { content: 'rewind me', workingDirectory: WD, sessionId: uuid(), rewindToMessageUuid: 'u-1', images: [PNG] });
    expect(await waitFor(() => errors.length > 0)).toBe(true);
    await sleep(50);
    expect(imageStorageService.storeImages).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
  });

  it('#28 the failure-file lock entry of a joined conversation is dropped once its read settles', async () => {
    const client = await connect();
    client.emit('session:join', uuid(), 'test-project');
    client.emit('session:join', uuid(), 'test-project');
    await sleep(200);
    expect(getChainFailureLockCount()).toBe(0);
  });

  // docs/code-review/RU-01.2.1.verify2.v2.md — findings #31–#34 (G-1 audit, Story 65.6).
  describe('verify2', () => {
    type Ended = { sessionId: string; aborted?: boolean; messages?: Array<{ id: string }> };
    const endsOf = (client: ClientSocket) => {
      const ends: Ended[] = [];
      client.on('stream:complete-messages', (d) => ends.push(d as Ended));
      return ends;
    };
    const errorsOf = (client: ClientSocket) => {
      const errors: Array<{ code: string; restoreContent?: string; restoreSource?: string; turnUnaffected?: boolean }> = [];
      client.on('error', (e) => errors.push(e));
      return errors;
    };
    /** A turn that runs until the engine's interrupt ends it (a resident SDK engine's Stop). */
    const endsOnInterrupt = () => {
      let end: (() => void) | undefined;
      mockState.interruptImpl = () => { end?.(); return Promise.resolve(); };
      return vi.fn((_c: unknown, cb: Callbacks) => new Promise((resolve) => {
        end = () => {
          cb.onComplete({ id: 'm-1', sessionId: '', content: 'half', lastMessage: 'half', done: true });
          resolve({ done: true });
        };
      }));
    };

    it('#31 a Stop that interrupts a Claude SDK turn ends it marked as stopped', async () => {
      mockState.sendImpl = endsOnInterrupt();
      const client = await connect();
      const sid = uuid();
      const ends = endsOf(client);
      client.emit('chat:send', { content: 'long answer', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => sendsOf('long answer') === 1)).toBe(true);
      client.emit('chat:abort');
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      expect(mockState.interrupt).toHaveBeenCalled();
      expect(ends.find((e) => e.sessionId === sid)).toMatchObject({ aborted: true });
    }, 15000);

    it('#31 removing the queued item whose turn is running ends that turn marked as stopped', async () => {
      mockState.sendImpl = endsOnInterrupt();
      const sid = uuid();
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      const ends = endsOf(client);
      expect(pushChainItems(sid, ['queued work'], { workingDirectory: WD }).ok).toBe(true);
      expect(await waitFor(() => sendsOf('queued work') === 1, 5000)).toBe(true);
      const [item] = getChainItems(sid);
      expect(removeChainItem(sid, item.id).stoppedTurn).toBe(true);
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      expect(ends.find((e) => e.sessionId === sid)).toMatchObject({ aborted: true });
    }, 15000);

    it('#31 a turn that finished, or timed out, is not marked as stopped', async () => {
      const client = await connect();
      const done = uuid();
      const ends = endsOf(client);
      client.emit('chat:send', { content: 'quick', workingDirectory: WD, sessionId: done });
      expect(await waitFor(() => ends.some((e) => e.sessionId === done), 8000)).toBe(true);
      expect(ends.find((e) => e.sessionId === done)?.aborted).toBeUndefined();

      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ ...BASE_PREFS, chatTimeoutMs: 5000 } as never);
      mockState.sendImpl = endsOnInterrupt();
      const stuck = uuid();
      client.emit('chat:send', { content: 'stuck', workingDirectory: WD, sessionId: stuck });
      expect(await waitFor(() => ends.some((e) => e.sessionId === stuck), 9000)).toBe(true);
      expect(ends.find((e) => e.sessionId === stuck)?.aborted).toBeUndefined();
    }, 25000);

    describe('#32 a reused resident engine that refuses this turn\'s settings', () => {
      /** One finished turn, then a second one on the same conversation (the resident engine). */
      async function twoTurns(second: Record<string, unknown>) {
        const sid = uuid();
        mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks) => {
          cb.onSessionInit(sid, {});
          cb.onComplete({ id: 'm-1', sessionId: sid, content: 'done', lastMessage: 'done', done: true });
          return { done: true };
        });
        const client = await connect();
        const ends = endsOf(client);
        const errors = errorsOf(client);
        client.emit('chat:send', { content: 'first', workingDirectory: WD, sessionId: sid, model: 'claude-first', modelExplicit: true, permissionMode: 'default' });
        expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
        client.emit('chat:send', { content: 'second', workingDirectory: WD, sessionId: sid, resume: true, permissionMode: 'default', ...second });
        expect(await waitFor(() => ends.filter((e) => e.sessionId === sid).length === 2, 8000)).toBe(true);
        return { sid, errors, engines: mockState.engines };
      }

      it('a refused model switch runs the turn on a fresh engine (the old one is closed)', async () => {
        mockState.setModelImpl = (model) => (model === 'haiku' ? Promise.reject(new Error("'haiku[1m]' isn't available")) : undefined);
        const { engines } = await twoTurns({ model: 'haiku', modelExplicit: true });
        expect(engines).toHaveLength(2);
        expect(engines[1]).not.toBe(engines[0]);
        expect(mockState.close).toHaveBeenCalledWith(engines[0]);
      }, 20000);

      it('a refused permission-mode switch does the same', async () => {
        mockState.setPermissionModeImpl = (mode) => (mode === 'bypassPermissions'
          ? Promise.reject(new Error('Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions'))
          : undefined);
        const { engines } = await twoTurns({ permissionMode: 'bypassPermissions' });
        expect(engines[1]).not.toBe(engines[0]);
      }, 20000);

      it('an accepted switch keeps the resident engine', async () => {
        const { engines, errors } = await twoTurns({ model: 'haiku', modelExplicit: true });
        expect(engines[1]).toBe(engines[0]);
        expect(errors).toEqual([]);
      }, 20000);

      it('while it still generates, the turn stays on it, is told so, and the refused model is not recorded', async () => {
        mockState.setModelImpl = (model) => (model === 'claude-second' ? Promise.reject(new Error('restricted_by_org')) : undefined);
        const generating = vi.spyOn(EngineResidencyRegistry.prototype, 'isGenerating').mockResolvedValue(true);
        try {
          const { sid, engines, errors } = await twoTurns({ model: 'claude-second', modelExplicit: true });
          expect(engines[1]).toBe(engines[0]);
          expect(errors).toEqual([expect.objectContaining({ code: 'CHAT_ERROR', turnUnaffected: true })]);
          expect(peekSessionSelection('mock-project-slug', sid)?.model).toBe('claude-first');
        } finally {
          generating.mockRestore();
        }
      }, 20000);

      // verify3 #32: the warning names only the setting the engine refused.
      it('while it still generates, the warning names only what was refused', async () => {
        const generating = vi.spyOn(EngineResidencyRegistry.prototype, 'isGenerating').mockResolvedValue(true);
        const refuseModel = (model: unknown) => (model === 'claude-second' ? Promise.reject(new Error('restricted_by_org')) : undefined);
        const refuseBypass = (mode: unknown) => (mode === 'bypassPermissions' ? Promise.reject(new Error('bypass_not_launched')) : undefined);
        const second = { model: 'claude-second', modelExplicit: true, permissionMode: 'bypassPermissions' };
        const warning = async () => {
          const { errors } = await twoTurns(second);
          expect(errors).toHaveLength(1);
          return (errors[0] as { message?: string }).message ?? '';
        };
        try {
          mockState.setModelImpl = refuseModel;
          expect(await warning()).toBe('ws.error.turnModelNotApplied');

          mockState.setModelImpl = () => undefined;
          mockState.setPermissionModeImpl = refuseBypass;
          expect(await warning()).toBe('ws.error.turnPermissionModeNotApplied');

          mockState.setModelImpl = refuseModel;
          expect(await warning()).toBe('ws.error.turnSettingsNotApplied');
        } finally {
          generating.mockRestore();
        }
      }, 40000);
    });

    describe('#33 the BS-19 rescue at the end of a turn', () => {
      const synthesized = (e?: Ended) => (e?.messages ?? []).filter((m) => m.id.startsWith('bs19-'));

      it('adds nothing to a turn that ended on an error result (a denied tool, max turns)', async () => {
        mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks) => {
          cb.onTextChunk({ sessionId: '', messageId: 'blk-1', content: 'Let me write the file.', done: false });
          cb.onResultError({ subtype: 'error_during_execution', result: 'during execution' });
          cb.onComplete({ id: 'm-1', sessionId: '', content: '', lastMessage: '', done: true, isError: true });
          return { done: true, isError: true };
        });
        const client = await connect();
        const sid = uuid();
        const ends = endsOf(client);
        client.emit('chat:send', { content: 'write it', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
        expect(synthesized(ends.find((e) => e.sessionId === sid))).toEqual([]);
      }, 15000);

      it('still reports a successful turn that produced nothing', async () => {
        mockState.sendImpl = vi.fn(completes({ content: '', lastMessage: '' }));
        const client = await connect();
        const sid = uuid();
        const ends = endsOf(client);
        client.emit('chat:send', { content: '/security-review', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
        expect(synthesized(ends.find((e) => e.sessionId === sid))).toHaveLength(1);
      }, 15000);
    });

    describe('#34 a send refused before its turn starts', () => {
      async function senderAndWatcher(sid: string) {
        const sender = await connect();
        const watcher = await connect();
        sender.emit('session:join', sid, 'test-project');
        watcher.emit('session:join', sid, 'test-project');
        await sleep(150);
        return { sender, watcher, senderErrors: errorsOf(sender), watcherErrors: errorsOf(watcher) };
      }

      it('hands the text back to the tab that sent it — and to no other tab', async () => {
        vi.mocked(cliService.checkAvailability).mockResolvedValueOnce(false);
        const sid = uuid();
        const { sender, senderErrors, watcherErrors } = await senderAndWatcher(sid);
        sender.emit('chat:send', { content: 'please keep me', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => senderErrors.length > 0 && watcherErrors.length > 0)).toBe(true);
        expect(senderErrors).toEqual([expect.objectContaining({ restoreContent: 'please keep me', restoreSource: 'send' })]);
        expect(watcherErrors).toEqual([expect.not.objectContaining({ restoreContent: expect.anything() })]);
        expect(mockState.sendImpl).not.toHaveBeenCalled();
      });

      it('a snippet that fails to resolve hands back what was typed, not its expansion', async () => {
        mockState.snippetError = new SnippetError('PARSE_ERROR', 'circular reference', 'cyca');
        const sid = uuid();
        const { sender, senderErrors } = await senderAndWatcher(sid);
        sender.emit('chat:send', { content: '%cyca now', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => senderErrors.length > 0)).toBe(true);
        expect(senderErrors[0]).toMatchObject({ restoreContent: '%cyca now', restoreSource: 'send' });
      });

      it('a send refused because a turn is still running gets its text back', async () => {
        mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }) => hangs(opts));
        const sid = uuid();
        const client = await connect();
        const errors = errorsOf(client);
        client.emit('chat:send', { content: 'first', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => sendsOf('first') === 1)).toBe(true);
        client.emit('chat:send', { content: 'too early', workingDirectory: WD, sessionId: sid, resume: true });
        expect(await waitFor(() => errors.length > 0)).toBe(true);
        expect(errors[0]).toMatchObject({ code: 'TURN_IN_PROGRESS', restoreContent: 'too early', restoreSource: 'send' });
      });

      it('a queue add refused for its snippet gets its text back, the turn untouched', async () => {
        mockState.snippetError = new SnippetError('NOT_FOUND', 'no such snippet', 'nope');
        const sid = uuid();
        const { sender, senderErrors } = await senderAndWatcher(sid);
        sender.emit('chain:add', { sessionId: sid, content: '%nope then this', workingDirectory: WD });
        expect(await waitFor(() => senderErrors.length > 0)).toBe(true);
        expect(senderErrors[0]).toMatchObject({ turnUnaffected: true, restoreContent: '%nope then this', restoreSource: 'chain' });
      });

      // verify3 new-1: a multi-prompt snippet's tail is queued only once nothing can refuse the send.
      it('a multi-prompt snippet refused for its text attachment leaves nothing queued', async () => {
        mockState.snippetPrompts = ['FIRST', 'SECOND', 'THIRD'];
        vi.mocked(mkdirSync).mockImplementation(((dir: string) => {
          if (String(dir).includes('uploads')) throw new Error('ENOSPC: no space left on device');
          return undefined;
        }) as never);
        try {
          const sid = uuid();
          const { sender, senderErrors } = await senderAndWatcher(sid);
          const chainUpdates: unknown[] = [];
          sender.on('chain:update', (d) => chainUpdates.push(d));
          const notes = { mimeType: 'text/plain', name: 'notes.txt', data: Buffer.from('notes').toString('base64') };
          sender.emit('chat:send', { content: '%plan-and-build', workingDirectory: WD, sessionId: sid, images: [notes] });
          expect(await waitFor(() => senderErrors.length > 0)).toBe(true);
          expect(senderErrors[0]).toMatchObject({ restoreContent: '%plan-and-build', restoreSource: 'send' });
          await sleep(1500); // past the queue drain's start delay
          expect(getChainItems(sid)).toEqual([]);
          expect(chainUpdates).toEqual([]);
          expect(mockState.sendImpl).not.toHaveBeenCalled();
        } finally {
          vi.mocked(mkdirSync).mockImplementation((() => undefined) as never);
        }
      }, 15000);

      it('a multi-prompt snippet that is sent queues its tail as before', async () => {
        mockState.snippetPrompts = ['FIRST', 'SECOND', 'THIRD'];
        mockState.sendImpl = vi.fn((_c: unknown, _cb: Callbacks, opts: { abortController?: AbortController }) => hangs(opts));
        const sid = uuid();
        const client = await connect();
        client.emit('chat:send', { content: '%plan-and-build', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => sendsOf('FIRST') === 1)).toBe(true);
        expect(getChainItems(sid).map((i) => i.content)).toEqual(['SECOND', 'THIRD']);
      });

      it('a turn no tab sent (another conversation\'s tool) hands nothing back to the viewers', async () => {
        vi.mocked(cliService.checkAvailability).mockResolvedValueOnce(false);
        const sid = uuid();
        const { watcherErrors } = await senderAndWatcher(sid);
        expect(startSessionTurn({ sessionId: sid, projectSlug: 'test-project', workingDirectory: WD, data: { content: 'from another AI' } })).toEqual({ ok: true });
        expect(await waitFor(() => watcherErrors.length > 0)).toBe(true);
        expect(watcherErrors[0].restoreContent).toBeUndefined();
      });
    });
  });

  // docs/code-review/RU-01.2.1.verify10.v2.md — findings #38 and #40 (G-1 audit, Story 65.6).
  describe('verify10', () => {
    describe('#38 a failure filed under the provisional id follows a non-fork rekey', () => {
      type Failure = { id: string; content: string; status: string; createdAt: string };
      const failure = (id: string): Failure => ({ id, content: `hi ${id}`, status: 'failed', createdAt: '2026-11-05T00:00:00.000Z' });
      let files: Map<string, Failure[]>;
      beforeEach(() => {
        files = new Map();
        vi.mocked(projectService.readChainFailures).mockImplementation((async (id: string) => [...(files.get(id) ?? [])]) as never);
        vi.mocked(projectService.writeChainFailures).mockImplementation((async (id: string, list: Failure[]) => {
          if (list.length === 0) files.delete(id);
          else files.set(id, [...list]);
        }) as never);
      });
      afterEach(() => {
        vi.mocked(projectService.readChainFailures).mockReset().mockResolvedValue([]);
        vi.mocked(projectService.writeChainFailures).mockReset().mockResolvedValue(undefined);
      });

      it('moves the failure to the confirmed id, removes the old file and lists it there', async () => {
        const provisional = uuid();
        const thread = uuid();
        files.set(provisional, [failure('chain-a')]);
        const client = await connect();
        const updates: Array<{ sessionId: string; items: Array<{ id: string }> }> = [];
        client.on('chain:update', (d) => updates.push(d));
        client.emit('session:join', provisional, 'test-project');
        await sleep(100);
        const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
        expect(rekeyStream(stream, thread)).toBe(provisional);
        expect(await waitFor(() => !files.has(provisional))).toBe(true);
        expect(files.get(thread)?.map((f) => f.id)).toEqual(['chain-a']);
        expect(await waitFor(() => updates.some((u) => u.sessionId === thread && u.items.some((i) => i.id === 'chain-a')))).toBe(true);
        await finalizeStream(thread, 'en', stream);
      });

      it('keeps one copy when the confirmed id already lists the same item', async () => {
        const provisional = uuid();
        const thread = uuid();
        files.set(provisional, [failure('chain-a'), failure('chain-b')]);
        files.set(thread, [failure('chain-a')]);
        const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
        rekeyStream(stream, thread);
        expect(await waitFor(() => !files.has(provisional))).toBe(true);
        expect(files.get(thread)?.map((f) => f.id)).toEqual(['chain-a', 'chain-b']);
        await finalizeStream(thread, 'en', stream);
      });

      it("a fork keyed by its parent's id leaves the parent's failures where they are", async () => {
        const parent = uuid();
        const fork = uuid();
        files.set(parent, [failure('chain-p')]);
        const { stream } = createHeadlessStream(parent, new AbortController(), 'test-project');
        stream.isFork = true;
        stream.forkParentId = parent;
        rekeyStream(stream, fork);
        await sleep(150);
        expect(files.get(parent)?.map((f) => f.id)).toEqual(['chain-p']);
        expect(files.has(fork)).toBe(false);
        await finalizeStream(fork, 'en', stream);
      });

      it('a failed write to the confirmed id keeps the failure under the old id (never lost) and the rekey completes', async () => {
        const provisional = uuid();
        const thread = uuid();
        files.set(provisional, [failure('chain-a')]);
        vi.mocked(projectService.writeChainFailures).mockRejectedValueOnce(new Error('ENOSPC'));
        const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
        expect(rekeyStream(stream, thread)).toBe(provisional);
        expect(isSessionStreaming(thread)).toBe(true);
        await sleep(150);
        expect(files.get(provisional)?.map((f) => f.id)).toEqual(['chain-a']);
        await finalizeStream(thread, 'en', stream);
      });

      it("the engine fallback's records and earlier target follow the confirmed id too", async () => {
        const move = vi.spyOn(sessionHandoffStore, 'move').mockResolvedValue(undefined);
        try {
          const provisional = uuid();
          const thread = uuid();
          const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
          rekeyStream(stream, thread);
          expect(await waitFor(() => move.mock.calls.length > 0)).toBe(true);
          expect(move).toHaveBeenCalledWith(provisional, thread);
          expect(engineFallbackService.rekeySession).toHaveBeenCalledWith(provisional, thread);
          await finalizeStream(thread, 'en', stream);
        } finally {
          move.mockRestore();
        }
      });
    });

    describe('#40 a chain item gets one error notice, not one per attempt', () => {
      beforeEach(() => {
        vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      });
      afterEach(() => {
        vi.mocked(notificationService.shouldNotify).mockReturnValue(false);
        vi.mocked(engineFallbackService.handleFailedTurn).mockReset().mockResolvedValue(false);
      });
      const errorNotices = () => vi.mocked(notificationService.notifyError).mock.calls;
      // An engine failure as the engines report it: onError, then the throw.
      const failsWith = (message: string) => vi.fn(async (_c: unknown, cb: Callbacks) => {
        const err = new Error(message);
        cb.onError(err);
        throw err;
      });
      const failureFiled = () => waitFor(() => vi.mocked(projectService.writeChainFailures).mock.calls.length > 0, 10000);

      it('every attempt failing (engine throw) → one notice, after the last attempt', async () => {
        const sid = uuid();
        mockState.sendImpl = failsWith('auth failed');
        expect(pushChainItems(sid, ['scheduled hi'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('scheduled hi')).toBe(3);
        expect(errorNotices()).toHaveLength(1);
        expect(errorNotices()[0][0]).toBe(sid);
        expect(errorNotices()[0][1]).toBe('auth failed');
      }, 20000);

      it('every attempt ending on an error result → one notice', async () => {
        const sid = uuid();
        // A transient error result (#49: only those are retried).
        mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'overloaded', content: 'Overloaded', lastMessage: 'Overloaded' }));
        expect(pushChainItems(sid, ['busy'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('busy')).toBe(3);
        expect(errorNotices()).toHaveLength(1);
        expect(errorNotices()[0][1]).toBe('Overloaded');
      }, 20000);

      it('every attempt ending without a result → one notice', async () => {
        const sid = uuid();
        mockState.sendImpl = vi.fn(async () => ({ done: false }));
        expect(pushChainItems(sid, ['silent'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('silent')).toBe(3);
        expect(errorNotices()).toHaveLength(1);
      }, 20000);

      it('a second attempt that succeeds → no error notice, one completion', async () => {
        const sid = uuid();
        let attempt = 0;
        mockState.sendImpl = vi.fn(async (c: unknown, cb: Callbacks) => {
          if (++attempt === 1) {
            const err = new Error('transient');
            cb.onError(err);
            throw err;
          }
          return completes()(c, cb);
        });
        expect(pushChainItems(sid, ['retry me'], { workingDirectory: WD }).ok).toBe(true);
        expect(await waitFor(() => sendsOf('retry me') === 2 && getChainItems(sid).length === 0, 10000)).toBe(true);
        expect(await waitFor(() => vi.mocked(notificationService.notifyComplete).mock.calls.length === 1)).toBe(true);
        await sleep(300);
        expect(errorNotices()).toHaveLength(0);
      }, 20000);

      it('a first attempt that used a tool before failing → one notice right away', async () => {
        const sid = uuid();
        mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks) => {
          cb.onToolUse({ id: 'tool-40', name: 'Bash', input: { command: 'make' } });
          throw new Error('engine crashed');
        });
        expect(pushChainItems(sid, ['acted'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('acted')).toBe(1);
        expect(errorNotices()).toHaveLength(1);
      }, 15000);

      it('a failure thrown before the engine send, three times → one notice (it used to be none)', async () => {
        const sid = uuid();
        setChainDrainFailureInjection(sid, 3);
        expect(pushChainItems(sid, ['never sent'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('never sent')).toBe(0);
        expect(errorNotices()).toHaveLength(1);
        expect(errorNotices()[0][1]).toBe('Injected chain drain failure (debug)');
        expect(errorNotices()[0][2]).toMatchObject({ projectSlug: 'test-project' });
      }, 20000);

      it("a person's item the fallback moved → one notice that says where it went", async () => {
        const sid = uuid();
        const moved = { sessionId: sid, projectSlug: 'test-project', fromProvider: 'claude', toProvider: 'codex', reason: 'error', outcome: 'moved', toSessionId: uuid() };
        vi.mocked(engineFallbackService.handleFailedTurn).mockImplementation((async (_t: unknown, onDecided?: (e: unknown) => void) => {
          onDecided?.(moved);
          return true;
        }) as never);
        mockState.sendImpl = failsWith('auth failed');
        const client = await connect();
        client.emit('session:join', sid, 'test-project');
        await sleep(100);
        client.emit('chain:add', { sessionId: sid, content: 'by a person', workingDirectory: WD });
        expect(await waitFor(() => errorNotices().length > 0, 10000)).toBe(true);
        await sleep(1500);
        expect(sendsOf('by a person')).toBe(1);
        expect(errorNotices()).toHaveLength(1);
        expect(errorNotices()[0][2]).toMatchObject({ fallback: moved });
      }, 20000);

      it("a person's item the fallback kept, failing every attempt → one notice", async () => {
        const sid = uuid();
        mockState.sendImpl = failsWith('auth failed');
        const client = await connect();
        client.emit('session:join', sid, 'test-project');
        await sleep(100);
        client.emit('chain:add', { sessionId: sid, content: 'kept here', workingDirectory: WD });
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('kept here')).toBe(3);
        expect(errorNotices()).toHaveLength(1);
      }, 20000);

      it('a turn sent directly is still notified once', async () => {
        mockState.sendImpl = failsWith('auth failed');
        const client = await connect();
        const sid = uuid();
        client.emit('chat:send', { content: 'direct', workingDirectory: WD, sessionId: sid });
        expect(await waitFor(() => errorNotices().length > 0)).toBe(true);
        await sleep(300);
        expect(errorNotices()).toHaveLength(1);
      });
    });

    // docs/code-review/RU-01.2.1.verify32.v2.md 신규-B — owner answer Q42 ⓐ: only a transient
    // failure is retried; one a resend meets again is a failed item on its first failure (each
    // attempt wrote the message and its error answer into the conversation).
    describe('#49 a chain item is retried only for a failure a resend may not meet again', () => {
      beforeEach(() => {
        vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      });
      afterEach(() => {
        vi.mocked(notificationService.shouldNotify).mockReturnValue(false);
        vi.mocked(engineFallbackService.handleFailedTurn).mockReset().mockResolvedValue(false);
      });
      const errorNotices = () => vi.mocked(notificationService.notifyError).mock.calls;
      const filed = () => vi.mocked(projectService.writeChainFailures).mock.calls;
      const failureFiled = () => waitFor(() => filed().length > 0, 10000);
      /** The item as the failure record filed it. */
      const filedItem = (content: string) => filed()
        .flatMap((c) => c[1] as Array<{ content: string; retryCount?: number; status: string }>)
        .find((i) => i.content === content);
      const throws = (message: string) => vi.fn(async (_c: unknown, cb: Callbacks) => {
        const err = new Error(message);
        cb.onError(err);
        throw err;
      });

      it('an unknown model (error result model_not_found) → one attempt, a failed item, one notice', async () => {
        const sid = uuid();
        mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'model_not_found', content: "There's an issue with the selected model", lastMessage: "There's an issue with the selected model" }));
        expect(pushChainItems(sid, ['Say hi.'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('Say hi.')).toBe(1);
        expect(filedItem('Say hi.')).toMatchObject({ status: 'failed', retryCount: 1 });
        expect(errorNotices()).toHaveLength(1);
      }, 15000);

      it('a thrown authentication error (CLI / Codex path) → one attempt', async () => {
        const sid = uuid();
        mockState.sendImpl = throws('authentication failed — run claude login');
        expect(pushChainItems(sid, ['needs login'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('needs login')).toBe(1);
        expect(errorNotices()).toHaveLength(1);
      }, 15000);

      it('a usage limit (thrown) → one attempt; a transient "API Error" scraped as a limit keeps its retries', async () => {
        const sid = uuid();
        mockState.sendImpl = throws('You have hit your rate limit · resets 5pm');
        expect(pushChainItems(sid, ['capped'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('capped')).toBe(1);

        vi.mocked(projectService.writeChainFailures).mockClear();
        const sid2 = uuid();
        mockState.sendImpl = throws('API Error: 529 Overloaded (rate limit)');
        expect(pushChainItems(sid2, ['blip'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('blip')).toBe(3);
      }, 20000);

      it('a refused start (startup failure) → one attempt', async () => {
        const sid = uuid();
        mockState.sendImpl = vi.fn(completes({ isError: true, content: 'refused', lastMessage: 'refused', startupFailure: { reason: 'config', message: 'refused' } }));
        expect(pushChainItems(sid, ['wont start'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('wont start')).toBe(1);
      }, 15000);

      it('a send refused before the turn (nothing reached the conversation) → one attempt', async () => {
        const sid = uuid();
        const missing = '/no/such/dir';
        const exists = vi.mocked(existsSync);
        exists.mockImplementation((p) => p !== missing);
        try {
          expect(pushChainItems(sid, ['nowhere'], { workingDirectory: missing }).ok).toBe(true);
          expect(await failureFiled()).toBe(true);
          await sleep(300);
          expect(filedItem('nowhere')).toMatchObject({ status: 'failed', retryCount: 1 });
          expect(errorNotices()).toHaveLength(1);
        } finally {
          exists.mockReset().mockReturnValue(true);
        }
      }, 15000);

      it('a transient error result (overloaded) and an engine that ended without a result keep three attempts', async () => {
        const sid = uuid();
        mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'overloaded', content: 'Overloaded', lastMessage: 'Overloaded' }));
        expect(pushChainItems(sid, ['overloaded'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('overloaded')).toBe(3);

        vi.mocked(projectService.writeChainFailures).mockClear();
        const sid2 = uuid();
        mockState.sendImpl = vi.fn(async () => ({ done: false }));
        expect(pushChainItems(sid2, ['died'], { workingDirectory: WD }).ok).toBe(true);
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('died')).toBe(3);
      }, 25000);

      it("a person's item the fallback kept, on a failure that meets itself again → one attempt", async () => {
        const sid = uuid();
        mockState.sendImpl = vi.fn(completes({ isError: true, apiErrorCode: 'invalid_request', content: 'Prompt is too long', lastMessage: 'Prompt is too long' }));
        const client = await connect();
        client.emit('session:join', sid, 'test-project');
        await sleep(100);
        client.emit('chain:add', { sessionId: sid, content: 'too long', workingDirectory: WD });
        expect(await failureFiled()).toBe(true);
        await sleep(300);
        expect(sendsOf('too long')).toBe(1);
        expect(engineFallbackService.handleFailedTurn).toHaveBeenCalledTimes(1);
        expect(errorNotices()).toHaveLength(1);
      }, 15000);
    });
  });

  // docs/code-review/RU-01.2.1.verify15.v2.md — #42 and its runner branch (#42 신규-R).
  describe('verify15 — a person refusing an approval stops the turn, like Stop', () => {
    beforeEach(() => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
    });
    afterEach(() => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(false);
    });
    type Ended = { sessionId: string; aborted?: boolean };
    const endsOf = (client: ClientSocket) => {
      const ends: Ended[] = [];
      client.on('stream:complete-messages', (d) => ends.push(d as Ended));
      return ends;
    };
    const resultErrorsOf = (client: ClientSocket) => {
      const errors: unknown[] = [];
      client.on('result:error', (d) => errors.push(d));
      return errors;
    };
    /**
     * A turn that asks to run a tool and ends the way the engines end a refused turn:
     * the Claude SDK with its `error_during_execution` result (`sdk`), Codex with a clean
     * partial answer (`codex`). An approval ends it as a finished turn.
     */
    const asksApproval = (engine: 'sdk' | 'codex') => vi.fn(async (_c: unknown, cb: Callbacks, _o: unknown, canUseTool: CanUseTool) => {
      cb.onTextChunk({ sessionId: '', messageId: 'blk-1', content: 'Running it.', done: false });
      const answer = await canUseTool('Bash', { command: 'make' }, { signal: new AbortController().signal, toolUseID: 'perm-42' });
      if (answer.behavior === 'deny' && answer.interrupt && engine === 'sdk') {
        cb.onResultError({ subtype: 'error_during_execution', result: 'during execution', errors: ['[ede_diagnostic] stop_reason=tool_use'] });
        cb.onComplete({ id: 'm-1', sessionId: '', content: 'Running it.', lastMessage: 'Running it.', done: true, isError: true });
        return { done: true, isError: true };
      }
      if (answer.behavior === 'deny' && answer.interrupt) {
        cb.onComplete({ id: 'm-1', sessionId: '', content: 'Running it.', lastMessage: 'Running it.', done: true });
        return { done: true };
      }
      const after = answer.behavior === 'allow' ? 'built' : 'not run';
      cb.onComplete({ id: 'm-1', sessionId: '', content: after, lastMessage: after, done: true });
      return { done: true };
    });
    const respondTo = (client: ClientSocket, approved: boolean) => {
      client.on('permission:request', (r: { id: string }) => {
        client.emit('permission:respond', { requestId: r.id, approved, interactionType: 'permission' });
      });
    };

    it.each(['sdk', 'codex'] as const)('#42 a refused %s chat turn ends stopped: no error card, no error or completion notice', async (engine) => {
      mockState.sendImpl = asksApproval(engine);
      const client = await connect();
      const sid = uuid();
      const ends = endsOf(client);
      const resultErrors = resultErrorsOf(client);
      respondTo(client, false);
      client.emit('chat:send', { content: 'build it', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      await sleep(200);
      expect(ends.find((e) => e.sessionId === sid)).toMatchObject({ aborted: true });
      expect(resultErrors).toEqual([]);
      expect(lastTurnErrorStore.remember).not.toHaveBeenCalled();
      expect(notificationService.notifyError).not.toHaveBeenCalled();
      expect(notificationService.notifyComplete).not.toHaveBeenCalled();
      expect(engineFallbackService.handleFailedTurn).not.toHaveBeenCalled();
    }, 15000);

    it.each(['sdk', 'codex'] as const)('#42 a refused %s queue item is sent — not filed as a failure, not notified', async (engine) => {
      mockState.sendImpl = asksApproval(engine);
      const sid = uuid();
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      respondTo(client, false);
      const ends = endsOf(client);
      expect(pushChainItems(sid, ['build it'], { workingDirectory: WD }).ok).toBe(true);
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      expect(await waitFor(() => getChainItems(sid).length === 0, 5000)).toBe(true);
      await sleep(300);
      expect(sendsOf('build it')).toBe(1);
      expect(projectService.writeChainFailures).not.toHaveBeenCalled();
      expect(notificationService.notifyError).not.toHaveBeenCalled();
    }, 15000);

    it('#42 an approval leaves the turn unstopped — its later error result is still an error (control)', async () => {
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks, _o: unknown, canUseTool: CanUseTool) => {
        await canUseTool('Bash', { command: 'make' }, { signal: new AbortController().signal, toolUseID: 'perm-42' });
        cb.onResultError({ subtype: 'error_max_turns', result: 'max turns' });
        cb.onComplete({ id: 'm-1', sessionId: '', content: 'max turns', lastMessage: 'max turns', done: true, isError: true });
        return { done: true, isError: true };
      });
      const client = await connect();
      const sid = uuid();
      const ends = endsOf(client);
      const resultErrors = resultErrorsOf(client);
      respondTo(client, true);
      client.emit('chat:send', { content: 'build it', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      expect(await waitFor(() => vi.mocked(notificationService.notifyError).mock.calls.length > 0)).toBe(true);
      expect(resultErrors).toHaveLength(1);
      expect(ends.find((e) => e.sessionId === sid)?.aborted).toBeUndefined();
    }, 15000);

    it('#42 신규-R a refused runner step (spawn leg) ends as a stopped turn', async () => {
      const refused = asksApproval('sdk');
      let asked = false;
      mockState.sendImpl = vi.fn((c: unknown, cb: Callbacks, o: Record<string, unknown>, canUseTool: CanUseTool) => {
        cb.onSessionInit(o.sessionId as string, {});
        asked = true;
        return refused(c, cb, o, canUseTool);
      });
      const res = await spawnSessionTurn({ prompt: 'build it', workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'default', runnerTurn: true });
      if (!res.ok) throw new Error('spawn failed');
      const client = await connect();
      client.emit('session:join', res.sessionId, 'test-project');
      expect(await waitFor(() => asked)).toBe(true);
      await sleep(150);
      client.emit('permission:respond', { requestId: 'perm-42', approved: false, interactionType: 'permission' });
      expect(await res.turn.ended).toMatchObject({ stopped: true });
    }, 15000);

    it('#42 신규-R a refused runner step (resume leg — either engine) is marked stopped on its stream', async () => {
      const sid = uuid();
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      respondTo(client, false);
      const { stream, emit } = createHeadlessStream(sid, new AbortController(), 'test-project');
      try {
        const result = await createRunnerCanUseTool(stream, emit)('Bash', { command: 'make' }, { signal: new AbortController().signal, toolUseID: 'perm-42r' });
        expect(result).toMatchObject({ behavior: 'deny', interrupt: true });
        // The runner reads this flag to end the step TURN_STOPPED (productEngine).
        expect(stream.userInterrupted).toBe(true);
      } finally {
        await finalizeStream(sid, 'en', stream);
      }
    }, 15000);
  });

  // RU-01.2.1 v2 verify18 #43: the engine takes a turn-ending refusal of a parked approval as
  // its own interrupt and then runs a steer still on its queue (probe-bs26 d3) — while the
  // turn end told its sender it was never run. The steers go back off the engine's queue
  // first, and only then is the refusal answered (d5: nothing runs, the engine stays).
  describe('verify18 — a turn-ending refusal never hands the engine a queued steer', () => {
    const STEER = { id: 'b7f1c1de-0000-4000-8000-000000000043', content: 'and also this' };
    /** The engine's withdrawal, held until the test lets it answer. */
    const heldWithdrawal = () => {
      let release!: () => void;
      mockState.withdrawImpl = () => new Promise<void>((resolve) => {
        release = () => {
          mockState.queuedSteers = 0;
          mockState.dropped = [STEER];
          resolve();
        };
      });
      return () => release();
    };
    /** A Claude SDK turn parked on an approval; `answer` is what reached the engine, if anything yet. */
    const parksOnApproval = () => {
      const seen: { answer?: PermissionResult } = {};
      const impl = vi.fn(async (_c: unknown, cb: Callbacks, opts: { abortController?: AbortController }, canUseTool: CanUseTool) => {
        const answer = await canUseTool('Write', { file_path: 'a.txt', content: 'hi' }, { signal: new AbortController().signal, toolUseID: 'perm-43' });
        seen.answer = answer;
        if (answer.behavior === 'deny' && answer.interrupt) {
          cb.onResultError({ subtype: 'error_during_execution', result: 'during execution', errors: [] });
          cb.onComplete({ id: 'm-1', sessionId: '', content: '', lastMessage: '', done: true, isError: true });
          return { done: true, isError: true };
        }
        return hangs(opts);
      });
      return { impl, seen };
    };
    const droppedOf = (client: ClientSocket) => {
      const dropped: unknown[] = [];
      client.on('steer:dropped', (d) => dropped.push(d));
      return dropped;
    };
    const respondTo = (client: ClientSocket, approved: boolean) => {
      client.on('permission:request', (r: { id: string }) => {
        client.emit('permission:respond', { requestId: r.id, approved, interactionType: 'permission' });
      });
    };

    it("#43 a person's refusal reaches the engine only after its queued steer is withdrawn, and the steer comes back", async () => {
      const release = heldWithdrawal();
      const { impl, seen } = parksOnApproval();
      mockState.sendImpl = impl;
      mockState.queuedSteers = 1;
      const client = await connect();
      const sid = uuid();
      const dropped = droppedOf(client);
      const ends: Array<{ sessionId: string }> = [];
      client.on('stream:complete-messages', (d) => ends.push(d));
      respondTo(client, false);
      client.emit('chat:send', { content: 'write it', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => mockState.withdraw.mock.calls.length > 0)).toBe(true);
      await sleep(150);
      // Answered now, the refusal would be the engine's interrupt with the steer still queued.
      expect(seen.answer).toBeUndefined();
      release();
      expect(await waitFor(() => seen.answer !== undefined)).toBe(true);
      expect(seen.answer).toMatchObject({ behavior: 'deny', interrupt: true });
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      expect(dropped).toEqual([{ sessionId: sid, steers: [STEER] }]);
      // The refusal's own interrupt ended the turn — no second stop on top of it.
      expect(mockState.interrupt).not.toHaveBeenCalled();
    }, 15000);

    it('#43 with no queued steer the refusal goes at once; an approval never withdraws a steer (control)', async () => {
      for (const [approved, queued] of [[false, 0], [true, 1]] as const) {
        const { impl, seen } = parksOnApproval();
        mockState.sendImpl = impl;
        mockState.queuedSteers = queued;
        const client = await connect();
        respondTo(client, approved);
        client.emit('chat:send', { content: 'write it', workingDirectory: WD, sessionId: uuid() });
        expect(await waitFor(() => seen.answer !== undefined)).toBe(true);
        expect(seen.answer?.behavior).toBe(approved ? 'allow' : 'deny');
        client.emit('chat:abort');
        client.disconnect();
      }
      expect(mockState.withdraw).not.toHaveBeenCalled();
    }, 15000);

    it('#43 신규-S a Stop over a parked approval withdraws the queued steer before the engine gets the refusal or the interrupt', async () => {
      const release = heldWithdrawal();
      const { impl, seen } = parksOnApproval();
      mockState.sendImpl = impl;
      const client = await connect();
      const sid = uuid();
      const dropped = droppedOf(client);
      const requests: unknown[] = [];
      client.on('permission:request', (r) => requests.push(r));
      const resolved: unknown[] = [];
      client.on('permission:resolved', (r) => resolved.push(r));
      client.emit('chat:send', { content: 'write it', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => requests.length === 1)).toBe(true);
      mockState.queuedSteers = 1;
      client.emit('chat:abort');
      expect(await waitFor(() => mockState.withdraw.mock.calls.length > 0)).toBe(true);
      // The screens see the card closed at once; the engine hears nothing yet.
      expect(await waitFor(() => resolved.length === 1)).toBe(true);
      await sleep(150);
      expect(seen.answer).toBeUndefined();
      expect(mockState.interrupt).not.toHaveBeenCalled();
      release();
      expect(await waitFor(() => seen.answer !== undefined)).toBe(true);
      expect(seen.answer).toMatchObject({ behavior: 'deny' });
      // Nothing left queued: the Stop is the plain interrupt, the engine kept.
      expect(await waitFor(() => mockState.interrupt.mock.calls.length > 0)).toBe(true);
      expect(await waitFor(() => dropped.length > 0, 8000)).toBe(true);
      expect(dropped).toEqual([{ sessionId: sid, steers: [STEER] }]);
    }, 15000);

    it('#43 신규-S removing a queued item whose turn waits on an approval withdraws the queued steer first', async () => {
      const release = heldWithdrawal();
      const { impl, seen } = parksOnApproval();
      mockState.sendImpl = impl;
      const sid = uuid();
      expect(pushChainItems(sid, ['write it'], { workingDirectory: WD }).ok).toBe(true);
      expect(await waitFor(() => impl.mock.calls.length > 0, 5000)).toBe(true);
      await sleep(50);
      mockState.queuedSteers = 1;
      const [item] = getChainItems(sid);
      expect(removeChainItem(sid, item.id).stoppedTurn).toBe(true);
      expect(await waitFor(() => mockState.withdraw.mock.calls.length > 0)).toBe(true);
      await sleep(150);
      expect(seen.answer).toBeUndefined();
      release();
      expect(await waitFor(() => seen.answer !== undefined)).toBe(true);
      expect(seen.answer).toMatchObject({ behavior: 'deny' });
    }, 15000);

    it('#43 신규-S a Stop over a parked approval with no queued steer answers at once (control)', async () => {
      const { impl, seen } = parksOnApproval();
      mockState.sendImpl = impl;
      const client = await connect();
      const requests: unknown[] = [];
      client.on('permission:request', (r) => requests.push(r));
      client.emit('chat:send', { content: 'write it', workingDirectory: WD, sessionId: uuid() });
      expect(await waitFor(() => requests.length === 1)).toBe(true);
      client.emit('chat:abort');
      expect(await waitFor(() => seen.answer !== undefined)).toBe(true);
      expect(mockState.withdraw).not.toHaveBeenCalled();
      expect(mockState.interrupt).toHaveBeenCalled();
    }, 15000);
  });

  // RU-14.3 v2 #10: the query session's read-only promise rested on the engine's plan mode
  // alone, which lets an allow-rule Bash command run with no approval callback. An unattended
  // turn's engine is now created without the shell tools — and since the tool set is a creation
  // option, a person's later turn on that conversation must not reuse that engine.
  describe('RU-14.3 v2 #10 — an unattended query turn has no shell', () => {
    const optionsOf = new Map<unknown, Record<string, unknown>>();

    async function queryThenPersonTurn(unattended: boolean) {
      optionsOf.clear();
      mockState.creationParams = new Map();
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks, opts: Record<string, unknown>) => {
        optionsOf.set(mockState.engines[mockState.engines.length - 1], opts);
        const sid = (opts.resume ?? opts.sessionId) as string;
        cb.onSessionInit(sid, {});
        cb.onComplete({ id: 'm-1', sessionId: sid, content: 'done', lastMessage: 'done', done: true });
        return { done: true };
      });
      const res = await spawnSessionTurn({
        prompt: 'query',
        workingDirectory: WD,
        projectSlug: 'test-project',
        permissionMode: 'plan',
        runnerTurn: true,
        ...(unattended ? { unattended: true } : {}),
      });
      if (!res.ok) throw new Error('spawn failed');
      await res.turn.ended;
      const sid = res.sessionId;
      expect(await waitFor(() => !isSessionStreaming(sid), 8000)).toBe(true);
      const client = await connect();
      const ends: Array<{ sessionId?: string }> = [];
      client.on('stream:complete-messages', (d) => ends.push(d as { sessionId?: string }));
      client.emit('chat:send', { content: 'by a person', workingDirectory: WD, sessionId: sid, resume: true, permissionMode: 'default' });
      expect(await waitFor(() => ends.some((e) => e.sessionId === sid), 8000)).toBe(true);
      return mockState.engines;
    }

    it('the spawned query turn is created without the shell tools; a person\'s next turn gets a fresh engine with them', async () => {
      const engines = await queryThenPersonTurn(true);
      expect(engines).toHaveLength(2);
      expect(optionsOf.get(engines[0])?.disallowedTools).toEqual([...UNATTENDED_DISALLOWED_TOOLS]);
      expect(UNATTENDED_DISALLOWED_TOOLS).toEqual(expect.arrayContaining(['Bash', 'PowerShell']));
      expect(engines[1]).not.toBe(engines[0]);
      expect(optionsOf.get(engines[1])).not.toHaveProperty('disallowedTools');
      expect(mockState.close).toHaveBeenCalledWith(engines[0]);
    }, 20000);

    it('an unflagged runner turn keeps the shell tools, and the next turn reuses its engine (control)', async () => {
      const engines = await queryThenPersonTurn(false);
      expect(optionsOf.get(engines[0])).not.toHaveProperty('disallowedTools');
      expect(engines[1]).toBe(engines[0]);
    }, 20000);
  });

  // RU-09.1.1 v2 #54 신규-A: an engine keeps the transcript path of the folder it was created in.
  // One that outlived a move made outside Hammoc was reused for a turn from the new place, and
  // that turn landed in the old project's records.
  describe('RU-09.1.1 v2 #54 신규-A — a resident engine bound to another folder is not reused', () => {
    async function twoTurns(secondDirectory: string) {
      const client = await connect();
      const sid = uuid();
      const ended: string[] = [];
      client.on('stream:complete-messages', (d) => ended.push(d.sessionId));
      client.emit('chat:send', { content: 'first', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => ended.includes(sid), 8000)).toBe(true);
      client.emit('chat:send', { content: 'second', workingDirectory: secondDirectory, sessionId: sid, resume: true });
      expect(await waitFor(() => sendsOf('second') === 1, 8000)).toBe(true);
      return mockState.engines;
    }

    it('a turn from the folder the project was moved to gets a fresh engine, and the old one is closed', async () => {
      const engines = await twoTurns('/moved/path');
      expect(engines).toHaveLength(2);
      expect(engines[1]).not.toBe(engines[0]);
      expect(mockState.close.mock.calls.some((c: unknown[]) => c[0] === engines[0])).toBe(true);
    }, 20000);

    it('a turn from the same folder reuses the engine (control)', async () => {
      const engines = await twoTurns(WD);
      expect(engines[1]).toBe(engines[0]);
      // By identity: an earlier test's engine closing now looks the same to a deep comparison.
      expect(mockState.close.mock.calls.some((c: unknown[]) => c[0] === engines[0])).toBe(false);
    }, 20000);
  });

  describe('verify25 #45 — a turn the engine refused to start (SDK 0.3.322 startup_failure_reason)', () => {
    const ENGINE_WORDS = 'Configuration error in /home/u/.claude.json: JSON Parse error: Unterminated string\nFix the JSON in /home/u/.claude.json, or move the file aside to start with default settings.';
    const startupFailure = { reason: 'config_file_invalid', message: ENGINE_WORDS };
    // The measured callback order (verify25 A): the result error carries the engine's words,
    // no session init, then the turn returns an error response with an empty body.
    const refuses = async (_c: unknown, cb: Callbacks) => {
      cb.onResultError({ subtype: 'error_during_execution', errors: [ENGINE_WORDS], numTurns: 0, result: '' });
      const response = { id: 'msg-refused', sessionId: '', content: '', lastMessage: ENGINE_WORDS, done: true, isError: true, startupFailure };
      cb.onComplete(response);
      return response;
    };

    async function send(opts: { resume: boolean }) {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      mockState.sendImpl = vi.fn(refuses);
      const client = await connect();
      const sid = uuid();
      const resultErrors: Array<{ errors?: string[] }> = [];
      const errors: Array<{ message: string }> = [];
      const ended: string[] = [];
      client.on('result:error', (d) => resultErrors.push(d));
      client.on('error', (d) => errors.push(d));
      client.on('stream:complete-messages', (d) => ended.push(d.sessionId));
      client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid, ...(opts.resume ? { resume: true } : {}) });
      expect(await waitFor(() => ended.includes(sid), 8000)).toBe(true);
      await sleep(50);
      return { sid, resultErrors, errors };
    }

    const failureKinds = () => vi.mocked(engineFallbackService.handleFailedTurn).mock.calls
      .map((c) => (c[0] as { failure: { kind: string } }).failure.kind);

    it("resuming a conversation with history: the engine's words stay the turn's card, no placeholder, no resume-less resend", async () => {
      vi.mocked(readFileSync).mockReturnValue('{"type":"user"}\n' as never);
      const { sid, resultErrors, errors } = await send({ resume: true });

      expect(resultErrors).toEqual([expect.objectContaining({ errors: [ENGINE_WORDS] })]);
      expect(errors.filter((e) => /Resume returned error result/.test(e.message))).toEqual([]);
      expect(sendsOf('hi')).toBe(1);
      expect(notificationService.notifyError).toHaveBeenCalledWith(sid, ENGINE_WORDS, expect.anything());
      expect(failureKinds()).toEqual(['startup-refused']);
    }, 15000);

    it('resuming a conversation with no record: the same — the stub recovery does not delete the file and resend', async () => {
      const { resultErrors } = await send({ resume: true });

      expect(resultErrors).toEqual([expect.objectContaining({ errors: [ENGINE_WORDS] })]);
      expect(sendsOf('hi')).toBe(1);
      expect(unlinkSync).not.toHaveBeenCalled();
      expect(failureKinds()).toEqual(['startup-refused']);
    }, 15000);

    it('a new conversation is classified the same way for the engine fallback', async () => {
      const { resultErrors } = await send({ resume: false });

      expect(resultErrors).toEqual([expect.objectContaining({ errors: [ENGINE_WORDS] })]);
      expect(failureKinds()).toEqual(['startup-refused']);
    }, 15000);

    // verify26 신규-B: the turn-end record (the representative's news, the MCP session
    // status, the runner's first-turn leg) used to read the refused turn as a success.
    it.each([
      { name: 'resuming a conversation with history', resume: true },
      { name: 'a new conversation', resume: false },
    ])('$name: the turn-end record is an error that names the refusal in the engine\'s words', async ({ resume }) => {
      if (resume) vi.mocked(readFileSync).mockReturnValue('{"type":"user"}\n' as never);
      const { sid } = await send({ resume });

      expect(getTurnOutcome(sid)).toMatchObject({ outcome: 'error', errorSummary: ENGINE_WORDS, startupFailureReason: 'config_file_invalid' });
    }, 15000);

    it('control — an ordinary error result (its only card a result error) is an error with the card\'s words, no refusal', async () => {
      vi.mocked(notificationService.shouldNotify).mockReturnValue(true);
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks) => {
        cb.onResultError({ subtype: 'error_api_billing_error', result: 'Credit balance is too low' });
        const response = { id: 'msg-billing', sessionId: '', content: 'Credit balance is too low', lastMessage: 'Credit balance is too low', done: true, isError: true, apiErrorCode: 'billing_error' };
        cb.onComplete(response);
        return response;
      });
      const client = await connect();
      const sid = uuid();
      const ended: string[] = [];
      client.on('stream:complete-messages', (d) => ended.push(d.sessionId));
      client.emit('chat:send', { content: 'hi', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => ended.includes(sid), 8000)).toBe(true);
      await sleep(50);

      const record = getTurnOutcome(sid);
      expect(record).toMatchObject({ outcome: 'error', errorSummary: 'Credit balance is too low' });
      expect(record?.startupFailureReason).toBeUndefined();
    }, 15000);
  });

  // docs/code-review/RU-01.2.1.verify43.v2.md 신규-A (#53, owner answer Q48 ⓑ): a failure stops
  // the chain — the items queued behind it wait for a person instead of running on its missing result.
  describe('verify43 #53 a failure stops the chain', () => {
    type Failure = { id: string; content: string; status: string; createdAt: number };
    let files: Map<string, Failure[]>;
    beforeEach(() => {
      files = new Map();
      vi.mocked(projectService.readChainFailures).mockImplementation((async (id: string) => [...(files.get(id) ?? [])]) as never);
      vi.mocked(projectService.writeChainFailures).mockImplementation((async (id: string, list: Failure[]) => {
        if (list.length === 0) files.delete(id);
        else files.set(id, [...list]);
      }) as never);
    });
    afterEach(() => {
      vi.mocked(projectService.readChainFailures).mockReset().mockResolvedValue([]);
      vi.mocked(projectService.writeChainFailures).mockReset().mockResolvedValue(undefined);
    });
    const ERROR_RESULT = { isError: true, apiErrorCode: 'invalid_request', content: 'Bad request', lastMessage: 'Bad request' };
    type Send = (c: unknown, cb: Callbacks) => Promise<unknown>;
    /** 'implement' fails (by default an error result a resend meets again) the first `times` times; everything else completes. */
    const implementFails = (times = Infinity, failure: Send = completes(ERROR_RESULT)) => {
      let left = times;
      return vi.fn(async (c: unknown, cb: Callbacks) => {
        if (c === 'implement' && left-- > 0) return failure(c, cb);
        return completes()(c, cb);
      });
    };
    const order = () => mockState.sendImpl.mock.calls.map((c: unknown[]) => c[0]);
    const failedFor = (sid: string) => waitFor(() => (files.get(sid) ?? []).some((f) => f.content === 'implement'), 10000);

    it('a queued item failing for good (Claude error result) holds the item behind it until a person continues', async () => {
      mockState.sendImpl = implementFails();
      const sid = uuid();
      expect(pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD }).ok).toBe(true);
      expect(await failedFor(sid)).toBe(true);
      await sleep(1500);
      expect(sendsOf('commit')).toBe(0);
      expect(getChainHalt(sid)).toEqual({ cause: 'item', failedItemId: files.get(sid)![0].id });
      expect(getChainItems(sid).map((i) => [i.content, i.status])).toEqual([['commit', 'pending']]);

      // Every tab sees the stop (a tab joining now too), and "continue" lets the item go.
      const client = await connect();
      const updates: Array<{ sessionId: string; halt?: unknown }> = [];
      client.on('chain:update', (u) => updates.push(u));
      client.emit('session:join', sid, 'test-project');
      expect(await waitFor(() => updates.some((u) => u.sessionId === sid && u.halt !== undefined))).toBe(true);
      client.emit('chain:resume', { sessionId: sid });
      expect(await waitFor(() => sendsOf('commit') === 1, 5000)).toBe(true);
      expect(getChainHalt(sid)).toBeUndefined();
      expect(files.get(sid)?.map((f) => f.content)).toEqual(['implement']); // the failure stays a failure
    }, 20000);

    it('a thrown failure (the CLI / Codex path) stops it the same way', async () => {
      mockState.sendImpl = implementFails(Infinity, async (_c: unknown, cb: Callbacks) => {
        const err = new Error('authentication failed — run claude login');
        cb.onError(err);
        throw err;
      });
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD });
      expect(await failedFor(sid)).toBe(true);
      await sleep(1500);
      expect(sendsOf('commit')).toBe(0);
      expect(getChainHalt(sid)?.cause).toBe('item');
    }, 20000);

    it('a turn sent directly that failed holds what was queued while it ran', async () => {
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      mockState.sendImpl = vi.fn(async (c: unknown, cb: Callbacks) => {
        if (c === 'implement') { await released; return completes(ERROR_RESULT)(c, cb); }
        return completes()(c, cb);
      });
      const sid = uuid();
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      client.emit('chat:send', { content: 'implement', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => sendsOf('implement') === 1)).toBe(true);
      client.emit('chain:add', { sessionId: sid, content: 'commit', workingDirectory: WD });
      expect(await waitFor(() => getChainItems(sid).length === 1)).toBe(true);
      release();
      expect(await waitFor(() => getChainHalt(sid) !== undefined, 5000)).toBe(true);
      await sleep(1500);
      expect(sendsOf('commit')).toBe(0);
      expect(getChainHalt(sid)).toEqual({ cause: 'turn' });
    }, 20000);

    it("a person's stop is no failure: removing the running item lets the next one run", async () => {
      // A resident SDK engine's stop: the interrupt ends the running turn.
      let end: (() => void) | undefined;
      mockState.interruptImpl = () => { end?.(); return Promise.resolve(); };
      mockState.sendImpl = vi.fn((c: unknown, cb: Callbacks) => (c === 'implement'
        ? new Promise((resolve) => {
          end = () => {
            cb.onComplete({ id: 'm-1', sessionId: '', content: 'half', lastMessage: 'half', done: true });
            resolve({ done: true });
          };
        })
        : completes()(c, cb)));
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD });
      expect(await waitFor(() => sendsOf('implement') === 1, 5000)).toBe(true);
      removeChainItem(sid, getChainItems(sid)[0].id);
      expect(await waitFor(() => sendsOf('commit') === 1, 8000)).toBe(true);
      expect(getChainHalt(sid)).toBeUndefined();
    }, 20000);

    it('Stop on a stopped chain leaves no stop behind (Stop clears the chain)', async () => {
      mockState.sendImpl = implementFails();
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD });
      expect(await failedFor(sid)).toBe(true);
      await sleep(1200);
      expect(getChainHalt(sid)).toBeDefined();
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      client.emit('chat:send', { content: 'next', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => sendsOf('next') === 1)).toBe(true);
      expect(getChainHalt(sid)).toBeDefined(); // a turn sent directly does not lift it
      stopSessionTurn(sid);
      expect(getChainHalt(sid)).toBeUndefined();
    }, 20000);

    it('a transient failure a retry gets past does not stop the chain', async () => {
      mockState.sendImpl = implementFails(1, completes({ isError: true, apiErrorCode: 'overloaded', content: 'Overloaded', lastMessage: 'Overloaded' }));
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD });
      expect(await waitFor(() => sendsOf('commit') === 1, 10000)).toBe(true);
      expect(order()).toEqual(['implement', 'implement', 'commit']);
      expect(getChainHalt(sid)).toBeUndefined();
    }, 20000);

    it('sending the failed item again puts it first and lifts the stop', async () => {
      mockState.sendImpl = implementFails(1);
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit', 'push'], { workingDirectory: WD });
      expect(await failedFor(sid)).toBe(true);
      await sleep(1200);
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      client.emit('chain:retry', { sessionId: sid, id: files.get(sid)![0].id, workingDirectory: WD });
      expect(await waitFor(() => sendsOf('push') === 1, 10000)).toBe(true);
      expect(order()).toEqual(['implement', 'implement', 'commit', 'push']);
      expect(getChainHalt(sid)).toBeUndefined();
    }, 25000);

    it('a stopped chain does not make the runner wait: the session is free for its next turn', async () => {
      mockState.sendImpl = implementFails();
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD });
      expect(isSessionFreeForRunner(sid)).toBe(false);
      expect(await failedFor(sid)).toBe(true);
      // Free while 'commit' still waits behind the failure — the runner does not wait on a person.
      expect(await waitFor(() => isSessionFreeForRunner(sid), 5000)).toBe(true);
      expect(getChainItems(sid).map((i) => [i.content, i.status])).toEqual([['commit', 'pending']]);
    }, 20000);

    it("the stop follows a non-fork rekey (a Codex thread's id confirmed)", async () => {
      mockState.sendImpl = implementFails();
      const provisional = uuid();
      const thread = uuid();
      pushChainItems(provisional, ['implement', 'commit'], { workingDirectory: WD });
      expect(await failedFor(provisional)).toBe(true);
      expect(await waitFor(() => !isSessionStreaming(provisional), 5000)).toBe(true);
      const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
      rekeyStream(stream, thread);
      expect(getChainHalt(thread)?.cause).toBe('item');
      expect(getChainHalt(provisional)).toBeUndefined();
      await finalizeStream(thread, 'en', stream);
      await sleep(1500);
      expect(sendsOf('commit')).toBe(0);
    }, 20000);

    it('the usage-limit auto-resume continuation runs through the stop, and its success lifts it', async () => {
      mockState.sendImpl = implementFails();
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit'], { workingDirectory: WD });
      expect(await failedFor(sid)).toBe(true);
      await sleep(1200);
      expect(getChainHalt(sid)).toBeDefined();
      // An MCP push into the stopped chain is told so; the continuation is not held.
      expect(pushChainItems(sid, ['note'], { workingDirectory: WD })).toMatchObject({ ok: true, halted: true });
      expect(pushChainItems(sid, ['continue'], { workingDirectory: WD, personOrigin: true, resumesHalt: true })).toEqual({ ok: true, chainLength: 3 });
      expect(await waitFor(() => sendsOf('note') === 1, 10000)).toBe(true);
      expect(order()).toEqual(['implement', 'continue', 'commit', 'note']);
      expect(getChainHalt(sid)).toBeUndefined();
    }, 25000);

    it('removing the last waiting item lifts the stop; clear lifts it too', async () => {
      mockState.sendImpl = implementFails();
      const sid = uuid();
      pushChainItems(sid, ['implement', 'commit', 'push'], { workingDirectory: WD });
      expect(await failedFor(sid)).toBe(true);
      await sleep(1200);
      const [commit, push] = getChainItems(sid);
      removeChainItem(sid, commit.id);
      expect(getChainHalt(sid)).toBeDefined(); // 'push' still waits behind the failure
      removeChainItem(sid, push.id);
      expect(getChainHalt(sid)).toBeUndefined();

      const sid2 = uuid();
      pushChainItems(sid2, ['implement', 'commit'], { workingDirectory: WD });
      expect(await failedFor(sid2)).toBe(true);
      await sleep(1200);
      expect(getChainHalt(sid2)).toBeDefined();
      clearChain(sid2);
      expect(getChainHalt(sid2)).toBeUndefined();
    }, 25000);
  });

  // docs/code-review/RU-08.verify45.v2.md 신규-B (verdict #47, owner answer Q70 ⓑ) — the socket
  // whose request stopped the turn gets the turn end's list without the turn's stop card (its
  // own card stands for it); every other socket gets the card and no "stopped" flag. Before,
  // only the Stop button was a stop at all and no stop remembered the socket: every socket got
  // card + flag, and a 1.9.0 screen showed two cards. The Stop button itself and the send
  // shapes: websocket.turnEndDiff "RU-08 v2 #47".
  describe('RU-08 v2 #47 — a queue removal or a refused approval stops the turn for the socket that asked', () => {
    type Ended = { sessionId: string; aborted?: boolean; messages?: Array<{ id: string; subtype?: string }> };
    const endsOf = (client: ClientSocket) => {
      const ends: Ended[] = [];
      client.on('stream:complete-messages', (d) => ends.push(d as Ended));
      return ends;
    };
    const cards = (e: Ended | undefined) => (e?.messages ?? []).filter((m) => m.subtype === 'abort').map((m) => m.id);
    /** The stopped turn's reload: its question and the turn's stop card (dated within the turn). */
    let reloadSpy: ReturnType<typeof vi.spyOn> | undefined;
    beforeEach(() => {
      reloadSpy = vi.spyOn(sessionBufferManager, 'reloadFromJSONL').mockImplementation(async () => [
        { id: 'q', type: 'user', content: 'question', timestamp: new Date(Date.now() - 1000).toISOString() },
        { id: 'turn-card', type: 'system', subtype: 'abort', content: 'Response was interrupted.', timestamp: new Date().toISOString() },
      ]);
    });
    afterEach(() => { reloadSpy?.mockRestore(); });
    async function watching(sid: string): Promise<{ watcher: ClientSocket; watcherEnds: Ended[] }> {
      const watcher = await connect();
      watcher.emit('session:join', sid, 'test-project');
      await sleep(100);
      return { watcher, watcherEnds: endsOf(watcher) };
    }
    const expectSplit = (mine: Ended | undefined, theirs: Ended | undefined) => {
      expect(mine).toMatchObject({ aborted: true });
      expect(cards(mine)).toEqual([]);
      expect(mine?.messages?.map((m) => m.id)).toEqual(['q']);
      expect(theirs?.aborted).toBeUndefined();
      expect(cards(theirs)).toEqual(['turn-card']);
    };

    it('removing the running queue item from the panel', async () => {
      let end: (() => void) | undefined;
      mockState.interruptImpl = () => { end?.(); return Promise.resolve(); };
      mockState.sendImpl = vi.fn((_c: unknown, cb: Callbacks) => new Promise((resolve) => {
        end = () => {
          cb.onComplete({ id: 'm-1', sessionId: '', content: 'half', lastMessage: 'half', done: true });
          resolve({ done: true });
        };
      }));
      const sid = uuid();
      const remover = await connect();
      remover.emit('session:join', sid, 'test-project');
      await sleep(100);
      const { watcherEnds } = await watching(sid);
      const removerEnds = endsOf(remover);
      expect(pushChainItems(sid, ['queued work'], { workingDirectory: WD }).ok).toBe(true);
      expect(await waitFor(() => sendsOf('queued work') === 1, 5000)).toBe(true);
      const [item] = getChainItems(sid);
      remover.emit('chain:remove', { sessionId: sid, id: item.id });
      expect(await waitFor(() => removerEnds.length > 0 && watcherEnds.length > 0, 8000)).toBe(true);
      expectSplit(removerEnds[0], watcherEnds[0]);
    }, 15000);

    it('refusing the approval the turn waits on', async () => {
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks, _o: unknown, canUseTool: CanUseTool) => {
        await canUseTool('Bash', { command: 'make' }, { signal: new AbortController().signal, toolUseID: 'perm-47' });
        cb.onComplete({ id: 'm-1', sessionId: '', content: 'Running it.', lastMessage: 'Running it.', done: true });
        return { done: true };
      });
      const sid = uuid();
      const { watcherEnds } = await watching(sid);
      const sender = await connect();
      const senderEnds = endsOf(sender);
      sender.on('permission:request', (r: { id: string }) => {
        sender.emit('permission:respond', { requestId: r.id, approved: false, interactionType: 'permission' });
      });
      sender.emit('chat:send', { content: 'build it', workingDirectory: WD, sessionId: sid });
      expect(await waitFor(() => senderEnds.length > 0 && watcherEnds.length > 0, 8000)).toBe(true);
      expectSplit(senderEnds[0], watcherEnds[0]);
    }, 15000);
  });

  // RU-01.2.1 v2 #58 (G-3 r10-95 ⓒ — the Claude side of RU-08 #48): picking "Default" after an
  // explicit model / effort sent nothing the server could tell from "no pick", so the turn ran on
  // the recorded pick (BS-46's fill for turns the server opens itself), the record survived, and
  // reopening restored the old pick. An axis sent at Default now clears it and follows the chain.
  describe('#58 an axis sent at "Default" leaves the recorded pick behind', () => {
    const RECORD = {
      firstPrompt: 'p', messageCount: 2, created: '2026-12-09T00:00:00Z', modified: '2026-12-09T00:00:00Z',
      claudeModel: 'claude-opus-record', claudeEffort: 'high' as const,
    };
    let restoreIndex: () => void = () => undefined;
    beforeEach(async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const read = vi.mocked(sessionService.getSessionIndexEntry);
      const original = read.getMockImplementation();
      read.mockImplementation(async (_slug: string, id: string) => ({ sessionId: id, ...RECORD }) as never);
      restoreIndex = () => { if (original) read.mockImplementation(original); };
      vi.mocked(projectService.getEffectiveClaudeDefaults).mockResolvedValue({} as never);
    });
    afterEach(() => {
      restoreIndex();
      vi.mocked(projectService.getEffectiveClaudeDefaults).mockResolvedValue({} as never);
    });

    /** One resume turn on a conversation whose record holds Opus · High; the options it ran with. */
    async function turn(payload: Record<string, unknown>, opts: { sid?: string; hold?: boolean } = {}) {
      const sid = opts.sid ?? uuid();
      const seen: Array<{ model?: string; effort?: string }> = [];
      let release: () => void = () => undefined;
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks, o: { model?: string; effort?: string }) => {
        seen.push({ model: o?.model, effort: o?.effort });
        cb.onSessionInit(sid, {});
        if (opts.hold) await new Promise<void>((r) => { release = r; });
        cb.onComplete({ id: 'm-1', sessionId: sid, content: 'done', lastMessage: 'done', done: true });
        return { done: true };
      });
      const client = await connect();
      client.emit('chat:send', { content: 'go', workingDirectory: WD, sessionId: sid, resume: true, ...payload });
      expect(await waitFor(() => seen.length === 1, 8000)).toBe(true);
      return { sid, options: seen[0], release: () => release() };
    }

    it('a turn sent at Default on both axes runs the default chain and parks the clear', async () => {
      const { sid, options } = await turn({ modelDefault: true, effortDefault: true });
      expect(options.model).toBeUndefined();
      expect(options.effort).toBeUndefined();
      expect(peekSessionSelection('mock-project-slug', sid)).toEqual({ model: null, effort: null });
    }, 20000);

    it('Default follows the Hammoc defaults, never the record', async () => {
      vi.mocked(projectService.getEffectiveClaudeDefaults).mockResolvedValue({ model: 'claude-project-default', effort: 'low' } as never);
      const { options } = await turn({ model: 'claude-project-default', modelDefault: true, effortDefault: true });
      expect(options).toEqual({ model: 'claude-project-default', effort: 'low' });
    }, 20000);

    it('a turn that says nothing about the axes (one the server opens) still runs on the record', async () => {
      const { sid, options } = await turn({});
      expect(options).toEqual({ model: 'claude-opus-record', effort: 'high' });
      expect(peekSessionSelection('mock-project-slug', sid)).toBeUndefined();
    }, 20000);

    it('Default on the model only: the effort pick is new, the model record is cleared', async () => {
      const { sid, options } = await turn({ modelDefault: true, effort: 'low', effortExplicit: true });
      expect(options).toEqual({ model: undefined, effort: 'low' });
      expect(peekSessionSelection('mock-project-slug', sid)).toEqual({ model: null, effort: 'low' });
    }, 20000);

    it('a join during the Default turn restores no pick', async () => {
      const { sid, release } = await turn({ modelDefault: true, effortDefault: true }, { hold: true });
      const viewer = await connect();
      const status = new Promise<Record<string, unknown>>((r) => viewer.once('stream:status', (d) => r(d)));
      viewer.emit('session:join', sid, 'test-project');
      const payload = await status;
      expect(payload).toMatchObject({ active: true, sessionId: sid });
      expect('claudeModel' in payload).toBe(false);
      expect('claudeEffort' in payload).toBe(false);
      release();
    }, 20000);

    it('a queued item carries Default to its drained turn', async () => {
      const sid = uuid();
      const seen: Array<{ model?: string; effort?: string }> = [];
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks, o: { model?: string; effort?: string }) => {
        seen.push({ model: o?.model, effort: o?.effort });
        cb.onSessionInit(sid, {});
        cb.onComplete({ id: 'm-1', sessionId: sid, content: 'done', lastMessage: 'done', done: true });
        return { done: true };
      });
      mockState.sessionFileExists = true;
      const client = await connect();
      client.emit('session:join', sid, 'test-project');
      await sleep(100);
      client.emit('chain:add', { sessionId: sid, content: 'queued', workingDirectory: WD, modelDefault: true, effortDefault: true });
      expect(await waitFor(() => seen.length === 1, 8000)).toBe(true);
      expect(seen[0]).toEqual({ model: undefined, effort: undefined });
      expect(peekSessionSelection('mock-project-slug', sid)).toEqual({ model: null, effort: null });
    }, 20000);

    it('a resident engine is switched to the default chain, not to the record', async () => {
      vi.mocked(projectService.getEffectiveClaudeDefaults).mockResolvedValue({ model: 'claude-project-default' } as never);
      const sid = uuid();
      await turn({ model: 'claude-opus-record', modelExplicit: true }, { sid });
      expect(await waitFor(() => !isSessionStreaming(sid), 8000)).toBe(true);
      mockState.setModel.mockClear();
      await turn({ model: 'claude-project-default', modelDefault: true }, { sid });
      expect(mockState.setModel).toHaveBeenCalledWith('claude-project-default');
      expect(mockState.setModel).not.toHaveBeenCalledWith('claude-opus-record');
    }, 20000);

    // verify53: a screen set back to Default must not take a picked turn's reported model as
    // Default's name — the turn-start signal says whether the turn runs on a pick.
    /** The user:message that opens one resume send. */
    async function opened(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
      const sid = uuid();
      mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks) => {
        cb.onSessionInit(sid, {});
        cb.onComplete({ id: 'm-1', sessionId: sid, content: 'done', lastMessage: 'done', done: true });
        return { done: true };
      });
      const client = await connect();
      const shown = new Promise<Record<string, unknown>>((r) => client.once('user:message', (d) => r(d)));
      client.emit('chat:send', { content: 'go', workingDirectory: WD, sessionId: sid, resume: true, ...payload });
      return shown;
    }

    it('verify53: the turn-start signal says whether the turn runs on a picked model', async () => {
      // The handler reads the index through its own SessionService.
      mockState.indexEntry = { ...RECORD };
      expect(await opened({ model: 'claude-opus-4', modelExplicit: true })).toMatchObject({ modelPicked: true });
      expect(await opened({ modelDefault: true })).toMatchObject({ modelPicked: false });
      // Says nothing and sends no model: it runs on the recorded pick.
      expect(await opened({})).toMatchObject({ modelPicked: true });
      // The client's default-chain model, not marked explicit, is no pick.
      expect(await opened({ model: 'claude-project-default' })).toMatchObject({ modelPicked: false });
    }, 20000);

    it('verify53: a turn that says nothing on a conversation with no recorded model is no pick', async () => {
      mockState.indexEntry = { ...RECORD, claudeModel: undefined };
      expect(await opened({})).toMatchObject({ modelPicked: false });
    }, 20000);
  });
});
