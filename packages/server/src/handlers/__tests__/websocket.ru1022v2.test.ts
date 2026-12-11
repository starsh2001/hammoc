/**
 * RU-10.2.2 v2 verify16 #31 (server half) — a snippet send tells the engine the person's
 * screen language. The resolved snippet replaces what the person sent, so the engine had no
 * trace of their language and a bundled question-and-answer snippet (`%backup-setup`) asked in
 * English. The line is engine-only (bubble and replay show the snippet as before) and is
 * resolved per send, so a language changed in Settings counts on the same connection.
 * Helpers: utils/__tests__/humanLanguageNote.test.ts; replay: historyParser.test,
 * codexHistoryParser.textAttachment. The harness (mocks and helpers) is websocket.ru033v2.test.ts's.
 *
 * RU-10.2.2 v2 verify17 신규-A — the engine fallback carried the ENGINE copy (snippet + language
 * line + attachment note) as the failed turn's message, and the resend showed it as the person's
 * message: the new conversation's bubble ended in the engine-only line. The failed turn now hands
 * on the person's copy with the language beside it, and the resend (new conversation or queue)
 * rebuilds the line for its engine only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { existsSync, readdirSync, readFileSync } from 'fs';
import type { PromptChainItem } from '@hammoc/shared';
import { initializeWebSocket, getActiveStreamMetaByProject, getChainItems, spawnSessionTurn, pushChainItems } from '../websocket.js';
import { engineFallbackService } from '../../services/engineFallbackService.js';
import { projectService } from '../../services/projectService.js';
import { preferencesService } from '../../services/preferencesService.js';
import { relocationGate } from '../../services/projectRelocationGate.js';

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
    snippetError: null as Error | null,
    claudeLoginSessions: [] as Array<{ started: boolean; disposed: boolean }>,
    // verify2 #32: the live-query setters can refuse; every send records its engine.
    setModelImpl: (() => undefined) as (model: unknown) => unknown,
    setPermissionModeImpl: (() => undefined) as (mode: unknown) => unknown,
    engines: [] as unknown[],
    // RU-14.3 v2 #10: when set, each engine reports the creation params its first send brought
    // (ChatService.getQueryCreationParams); null = engines report none.
    creationParams: null as Map<unknown, Record<string, unknown>> | null,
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
/** A send that completes cleanly. */
const completes = (extra: Record<string, unknown> = {}) => async (_c: unknown, cb: Callbacks) => {
  cb.onComplete({ id: 'm-1', sessionId: '', content: 'done', lastMessage: 'done', done: true, ...extra });
  return { done: true, ...extra };
};
/** A send that stays open until the turn is aborted. */
const hangs = (opts: { abortController?: AbortController }) =>
  new Promise((resolve) => opts.abortController?.signal.addEventListener('abort', () => resolve({ done: false })));
const sendsOf = (content: string) => mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).length;
/** The options a recorded engine send got (sendMessageWithCallbacks' third argument). */
const sendOptionsOf = (content: string) =>
  mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === content).map((c: unknown[]) => c[2] as { images?: Array<{ name: string }> });

describe('RU-10.2.2 v2 verify16 #31 — snippet sends carry the screen language', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const clients: ClientSocket[] = [];
  const SNIPPET_BODY = 'You are setting up Hammoc\'s session backup for me.';

  async function connect(acceptLanguage?: string): Promise<ClientSocket> {
    const socket = await new Promise<ClientSocket>((resolve) => {
      const s = ioc(`http://localhost:${port}`, {
        transports: ['websocket'],
        forceNew: true,
        ...(acceptLanguage ? { extraHeaders: { 'accept-language': acceptLanguage } } : {}),
      });
      s.on('connect', () => resolve(s));
    });
    clients.push(socket);
    return socket;
  }

  /** Send `content` on `client` and return what the engine got and what the bubble showed. */
  async function send(client: ClientSocket, content: string) {
    const before = mockState.sendImpl.mock.calls.length;
    const bubbles: string[] = [];
    const onUser = (d: { content: string }) => bubbles.push(d.content);
    client.on('user:message', onUser);
    client.emit('chat:send', { content, workingDirectory: WD, sessionId: uuid() });
    expect(await waitFor(() => mockState.sendImpl.mock.calls.length === before + 1)).toBe(true);
    expect(await waitFor(() => bubbles.length > 0)).toBe(true);
    client.off('user:message', onUser);
    return { engine: mockState.sendImpl.mock.calls[before][0] as string, bubble: bubbles[0] };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockState.sendImpl = vi.fn(completes());
    mockState.permissionMode = 'default';
    mockState.sessionFileExists = false;
    mockState.snippetPrompts = [SNIPPET_BODY];
    mockState.snippetError = null;
    mockState.engines = [];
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

  it('a snippet send tells the engine the saved screen language; the bubble shows the snippet alone', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ ...BASE_PREFS, language: 'ko' } as never);
    const client = await connect('en-US');
    const { engine, bubble } = await send(client, '%backup-setup');
    expect(engine.startsWith(SNIPPET_BODY)).toBe(true);
    expect(engine).toContain('Korean (ko)');
    expect(bubble).toBe(SNIPPET_BODY);
  });

  it('with no saved language, the browser language of the sending tab is told', async () => {
    const client = await connect('ko-KR,ko;q=0.9,en;q=0.8');
    const { engine } = await send(client, '%backup-setup');
    expect(engine).toContain('Korean (ko)');
  });

  it('a language changed in Settings counts on the same connection\'s next send', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ ...BASE_PREFS, language: 'ko' } as never);
    const client = await connect();
    await sleep(100); // the connection settles its own language first
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ ...BASE_PREFS, language: 'ja' } as never);
    const { engine } = await send(client, '%backup-setup');
    expect(engine).toContain('Japanese (ja)');
    expect(engine).not.toContain('Korean');
  });

  it('a send that is not a snippet reaches the engine as typed', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ ...BASE_PREFS, language: 'ko' } as never);
    const client = await connect('ko-KR');
    const { engine, bubble } = await send(client, '백업 설정해 줘');
    expect(engine).toBe('백업 설정해 줘');
    expect(bubble).toBe('백업 설정해 줘');
  });
});

describe('RU-10.2.2 v2 verify17 신규-A — the engine fallback keeps the language line engine-only', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const clients: ClientSocket[] = [];
  const SNIPPET_BODY = 'You are setting up Hammoc\'s session backup for me.';
  const failsWithErrorResult = async (_c: unknown, cb: Callbacks, opts: { sessionId?: string; resume?: string }) => {
    cb.onSessionInit?.(opts.sessionId ?? opts.resume, {});
    return { done: true, isError: true, apiErrorCode: 'overloaded', content: 'API Error: 529 Overloaded' };
  };
  /** Engine sends whose text begins with the snippet. */
  const snippetSends = () => mockState.sendImpl.mock.calls
    .map((c: unknown[]) => c[0] as string)
    .filter((text: string) => text.startsWith(SNIPPET_BODY));

  async function connect(acceptLanguage?: string): Promise<ClientSocket> {
    const socket = await new Promise<ClientSocket>((resolve) => {
      const s = ioc(`http://localhost:${port}`, {
        transports: ['websocket'],
        forceNew: true,
        ...(acceptLanguage ? { extraHeaders: { 'accept-language': acceptLanguage } } : {}),
      });
      s.on('connect', () => resolve(s));
    });
    clients.push(socket);
    return socket;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockState.sendImpl = vi.fn(completes());
    mockState.permissionMode = 'default';
    mockState.sessionFileExists = false;
    mockState.snippetPrompts = [SNIPPET_BODY];
    mockState.snippetError = null;
    mockState.engines = [];
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({ ...BASE_PREFS, language: 'ko' } as never);
    vi.mocked(readdirSync).mockReturnValue([] as never);
    vi.mocked(readFileSync).mockReturnValue('' as never);
    vi.mocked(engineFallbackService.handleFailedTurn).mockResolvedValue(false);
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  it('a failed snippet send hands on the person\'s copy, with the language beside it', async () => {
    mockState.sendImpl = vi.fn(failsWithErrorResult);
    const client = await connect('en-US');
    client.emit('chat:send', { content: '%backup-setup', workingDirectory: WD, sessionId: uuid() });
    const handed = vi.mocked(engineFallbackService.handleFailedTurn);
    expect(await waitFor(() => handed.mock.calls.length === 1)).toBe(true);
    // The failed engine itself got the line.
    expect(mockState.sendImpl.mock.calls[0][0]).toContain('Korean (ko)');
    expect(handed.mock.calls[0][0]).toMatchObject({ content: SNIPPET_BODY, humanLanguage: 'ko' });
  });

  it('a failed send with a text attachment hands on the message without the path note (the resend rebuilds it)', async () => {
    // No file of that name in uploads yet: the attachment is written fresh.
    vi.mocked(existsSync).mockImplementation((p) => !String(p).includes('uploads'));
    mockState.sendImpl = vi.fn(failsWithErrorResult);
    const client = await connect();
    const notes = { mimeType: 'text/plain', name: 'notes.txt', data: Buffer.from('hello').toString('base64') };
    client.emit('chat:send', { content: '%backup-setup', workingDirectory: WD, sessionId: uuid(), images: [notes] });
    const handed = vi.mocked(engineFallbackService.handleFailedTurn);
    expect(await waitFor(() => handed.mock.calls.length === 1)).toBe(true);
    expect(mockState.sendImpl.mock.calls[0][0]).toContain('notes.txt');
    const turn = handed.mock.calls[0][0] as { content: string; images?: Array<{ name: string }> };
    expect(turn.content).toBe(SNIPPET_BODY);
    expect(turn.images?.map((img) => img.name)).toEqual(['notes.txt']);
  });

  it('the resend into a new conversation tells its engine the language; the prompt stays the person\'s copy', async () => {
    mockState.sendImpl = vi.fn(async (_c: unknown, cb: Callbacks, opts: { sessionId?: string }) => {
      cb.onSessionInit?.(opts.sessionId, {});
      cb.onComplete({ id: 'm-1', sessionId: '', content: 'done', lastMessage: 'done', done: true });
      return { done: true };
    });
    const started = await spawnSessionTurn({
      prompt: SNIPPET_BODY, workingDirectory: WD, projectSlug: 'test-project', permissionMode: 'default',
      provider: 'claude', lang: 'en', fallbackResend: true, humanLanguage: 'ko',
    });
    expect(started.ok).toBe(true);
    expect(await waitFor(() => snippetSends().length === 1)).toBe(true);
    expect(snippetSends()[0].startsWith(`${SNIPPET_BODY}\n\n[Hammoc screen language`)).toBe(true);
    expect(snippetSends()[0]).toContain('Korean (ko)');
  });

  it('the resend queued on an existing conversation tells its engine the language; the queue shows the person\'s copy', async () => {
    const sessionId = uuid();
    const queued = pushChainItems(sessionId, [SNIPPET_BODY], { workingDirectory: WD, personOrigin: true, humanLanguage: 'ko' });
    expect(queued.ok).toBe(true);
    expect((getChainItems(sessionId) as PromptChainItem[]).map((item) => item.content)).toEqual([SNIPPET_BODY]);
    expect(await waitFor(() => snippetSends().length === 1)).toBe(true);
    expect(snippetSends()[0]).toContain('Korean (ko)');
  });

  it('a resend naming an unsupported language tells nothing', async () => {
    const sessionId = uuid();
    pushChainItems(sessionId, [SNIPPET_BODY], { workingDirectory: WD, personOrigin: true, humanLanguage: 'xx' });
    expect(await waitFor(() => snippetSends().length === 1)).toBe(true);
    expect(snippetSends()[0]).toBe(SNIPPET_BODY);
  });
});

/**
 * RU-10.2.2 v2 verify18 신규-A — an engine-fallback item carries its screen language beside
 * the person's copy (verify17 신규-A). When that item failed again on the conversation it was
 * moved to, the failure record kept the text and attachments but dropped the language, so a
 * person's "send again" reached the engine with no language line. The record now keeps it
 * (disk and memory-kept failures alike) and the resend gives it back.
 */
describe('RU-10.2.2 v2 verify18 신규-A — a sent-again fallback item keeps its screen language', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const clients: ClientSocket[] = [];
  const BODY = 'You are setting up Hammoc\'s session backup for me.';
  type Failure = PromptChainItem & { humanLanguage?: string };
  let files: Map<string, Failure[]>;
  let writeFails = false;
  const sendsOfBody = () => mockState.sendImpl.mock.calls
    .map((c: unknown[]) => c[0] as string)
    .filter((text: string) => text.startsWith(BODY));
  /** The first send uses a tool and fails (kept as a failure at once), later ones complete. */
  const failsOnceAfterATool = () => {
    let calls = 0;
    return vi.fn(async (_c: unknown, cb: Callbacks, opts: { sessionId?: string; resume?: string }) => {
      calls += 1;
      if (calls === 1) {
        cb.onToolUse({ id: 'tool-1', name: 'Bash', input: { command: 'make' } });
        throw new Error('engine crashed');
      }
      cb.onSessionInit?.(opts.sessionId ?? opts.resume, {});
      cb.onComplete({ id: 'm-1', sessionId: '', content: 'done', lastMessage: 'done', done: true });
      return { done: true };
    });
  };

  async function joined(sid: string) {
    const client = await new Promise<ClientSocket>((resolve) => {
      const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
      s.on('connect', () => resolve(s));
    });
    clients.push(client);
    const updates: Array<{ sessionId: string; items: PromptChainItem[] }> = [];
    client.on('chain:update', (d) => updates.push(d));
    client.emit('session:join', sid, 'test-project');
    await sleep(100);
    return { client, updates };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockState.sendImpl = failsOnceAfterATool();
    mockState.permissionMode = 'default';
    mockState.sessionFileExists = false;
    mockState.snippetPrompts = null;
    mockState.snippetError = null;
    mockState.engines = [];
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(preferencesService.readPreferences).mockResolvedValue(BASE_PREFS as never);
    vi.mocked(readdirSync).mockReturnValue([] as never);
    vi.mocked(readFileSync).mockReturnValue('' as never);
    files = new Map();
    writeFails = false;
    vi.mocked(projectService.readChainFailures).mockImplementation((async (id: string) => [...(files.get(id) ?? [])]) as never);
    vi.mocked(projectService.writeChainFailures).mockImplementation((async (id: string, list: Failure[]) => {
      if (writeFails) throw new Error('disk full');
      if (list.length === 0) files.delete(id);
      else files.set(id, [...list]);
    }) as never);
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.mocked(projectService.readChainFailures).mockReset().mockResolvedValue([]);
    vi.mocked(projectService.writeChainFailures).mockReset().mockResolvedValue(undefined);
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  it('a failure kept on disk keeps the language off the list, and sending it again tells the engine', async () => {
    const sid = uuid();
    const { client, updates } = await joined(sid);
    pushChainItems(sid, [BODY], { workingDirectory: WD, personOrigin: true, humanLanguage: 'ko' });
    expect(await waitFor(() => (files.get(sid)?.length ?? 0) > 0, 8000)).toBe(true);
    expect(files.get(sid)![0]).toMatchObject({ content: BODY, status: 'failed', humanLanguage: 'ko' });
    expect(sendsOfBody()[0]).toContain('Korean (ko)');
    // The list (public shape) shows the person's copy only.
    expect(await waitFor(() => updates.some((u) => u.items.some((i) => i.status === 'failed')))).toBe(true);
    const listed = updates.flatMap((u) => u.items).filter((i) => i.status === 'failed').at(-1)!;
    expect(listed.content).toBe(BODY);
    expect(listed).not.toHaveProperty('humanLanguage');

    const before = updates.length;
    client.emit('chain:retry', { sessionId: sid, id: listed.id, workingDirectory: WD });
    expect(await waitFor(() => sendsOfBody().length === 2, 6000)).toBe(true);
    expect(sendsOfBody()[1].startsWith(`${BODY}\n\n[Hammoc screen language`)).toBe(true);
    expect(sendsOfBody()[1]).toContain('Korean (ko)');
    expect(updates.slice(before).flatMap((u) => u.items).every((i) => i.content === BODY)).toBe(true);
    expect(files.has(sid)).toBe(false);
  }, 15000);

  it('a failure kept in memory (its disk write failed) sent again tells the engine too', async () => {
    const sid = uuid();
    writeFails = true;
    const { client, updates } = await joined(sid);
    pushChainItems(sid, [BODY], { workingDirectory: WD, personOrigin: true, humanLanguage: 'ko' });
    expect(await waitFor(() => updates.some((u) => u.items.some((i) => i.status === 'failed')), 8000)).toBe(true);
    const listed = updates.flatMap((u) => u.items).filter((i) => i.status === 'failed').at(-1)!;
    writeFails = false;
    client.emit('chain:retry', { sessionId: sid, id: listed.id, workingDirectory: WD });
    expect(await waitFor(() => sendsOfBody().length === 2, 6000)).toBe(true);
    expect(sendsOfBody()[1]).toContain('Korean (ko)');
  }, 15000);

  it('a failure recorded before the language was kept sends as it was', async () => {
    const sid = uuid();
    mockState.sendImpl = vi.fn(completes());
    files.set(sid, [{ id: 'chain-old', content: BODY, status: 'failed', createdAt: 1, retryCount: 3 }]);
    const { client } = await joined(sid);
    client.emit('chain:retry', { sessionId: sid, id: 'chain-old', workingDirectory: WD });
    expect(await waitFor(() => sendsOfBody().length === 1, 6000)).toBe(true);
    expect(sendsOfBody()[0]).toBe(BODY);
  }, 15000);
});
