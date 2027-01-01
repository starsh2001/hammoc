import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import {
  initializeWebSocket,
  getIO,
  getConnectedClientsCount,
  kickSessionViewers,
  closeDeletedSessionViews,
  sessionHasPendingQuestion,
  getSessionPermissionMode,
  getSessionCeiling,
} from '../websocket.js';
import i18next from '../../i18n.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import { viewerPresence } from '../../services/viewerPresenceService.js';
import { ERROR_CODES, parseTextAttachmentNote, CLI_ENGINE_MODE_BLOCKED } from '@hammoc/shared';
import { projectService } from '../../services/projectService.js';
import { codexCliService } from '../../services/codexCliService.js';
import { preferencesService } from '../../services/preferencesService.js';
import { accountStorageService } from '../../services/accountStorageService.js';
import { resolveSnippet } from '../../utils/snippetResolver.js';
// Story 37.7: real (un-mocked) session-lifetime screen cache — the late-join snapshot
// push reads it on session:join. Tests seed/clear it directly.
import { setCliScreen, setCliScreenStall, deleteCliScreen } from '../../services/cliScreenCache.js';

// Shared mock state — accessible via vi.hoisted() for vi.mock factories
const { mockState } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({}),
    // Story 32.3: the rewind handler now delegates to the engine's rewindFiles
    rewindImpl: vi.fn(),
    lastCtorArgs: undefined as unknown,
    // Story 35.1: lets a test drive the engine's permission mode so the
    // auto-approve branches in canUseTool (ExitPlanMode / safety-check in
    // bypassPermissions) can be exercised. Defaults to 'default'.
    permissionMode: 'default' as string,
    // RU-01.1.1 v2 #16: the engine's count of taken-but-unanswered steers for the turn.
    unansweredSteers: 0,
    // Story BS-32: the steers the engine's turn dropped unexecuted (taken once, like the engine).
    droppedSteers: [] as Array<{ id: string; content: string }>,
    // Story 41.5: record-provider + history driven through the shared state so
    // per-instance MockSessionService mocks stay controllable from tests.
    sessionProvider: 'claude' as string,
    sessionMessages: null as null | { messages: Array<Record<string, unknown>> },
    // Resume ground-truth guard: on-disk record signals for chat:send's
    // resume=false correction (JSONL presence / sessions-index entry).
    sessionFileExists: false as boolean,
    sessionIndexEntry: null as null | Record<string, unknown>,
    codexRolloutLocator: vi.fn().mockResolvedValue(null),
    snippetPrompts: null as string[] | Promise<string[]> | null,
    // Story 41.6: codex device-auth login mock seam — each MockCodexLoginSession
    // registers here so tests can drive its callbacks and assert lifecycle.
    codexLoginSessions: [] as Array<{
      cb: { onUrl: (s: { url: string; userCode: string }) => void; onComplete: () => void | Promise<void>; onError: (m: string) => void };
      started: boolean;
      disposed: boolean;
    }>,
    codexLogoutResult: true as boolean,
    // Story 44.4: claude login/logout + availability mock seams (codex mirror).
    claudeLoginSessions: [] as Array<{
      cb: {
        onMethodPrompt: () => void;
        onUrl: (url: string) => void;
        onCodePrompt: () => void;
        onLoginFinished: (account: unknown) => void | Promise<void>;
        onComplete: (account: unknown) => void | Promise<void>;
        onError: (message: string) => void;
      };
      started: boolean;
      // The binary path the handler passed to start() (RU-06.1 v2 verify21 new-A).
      startBinaryPath?: string;
      disposed: boolean;
    }>,
    claudeLogoutResult: true as boolean,
    claudeAvailable: true as boolean,
    // Login-secret version listeners websocket.ts subscribed (authConfigService
    // mock below) — a test fires them to stand in for a password change.
    secretVersionListeners: new Set<() => void>(),
  };
  return { mockState };
});

// Stub the Agent SDK module. Story 32.3 moved the rewind handler's SDK call
// behind the ChatEngine seam, so the handler no longer drives `query` directly.
// This stub only prevents the real SDK from loading via transitive importers
// (e.g. summarizeService, which websocket.ts imports) during these socket tests.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
}));

// Mock fs module used by logger and other imports.
// readFileSync backs sessionFileHasConversation (the resume-retry data-loss guard): the
// default '' reads as "no conversation recorded", so retry-path tests exercise the retry
// instead of being silently blocked by the guard's throw→true conservative fallback.
// writeFileSync backs the BS-16 text-attachment disk save; the BS-16 suite swaps in a
// stateful implementation so the collision loop sees its own writes.
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn().mockReturnValue(''),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
  statSync: vi.fn(),
}));

// The real login-secret version watch polls config.json every 2s through the
// `fs` mock above — whose statSync/existsSync answers (rollout fixtures stat
// every path) read as "the config vanished" and bump the version, dropping
// every socket mid-test. Keep the watch out of this file; the subscription is
// captured so the disconnect wiring is still asserted directly.
vi.mock('../../services/authConfigService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/authConfigService.js')>()),
  onSecretVersionChange: vi.fn((listener: () => void) => {
    mockState.secretVersionListeners.add(listener);
    return () => {
      mockState.secretVersionListeners.delete(listener);
    };
  }),
}));

// Mock session middleware (Story 2.5 - WebSocket auth)
vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      // Simulate authenticated session for tests
      req.session = { authenticated: true };
      next();
    }
  ),
}));

// Mock ChatService - real class that captures constructor args and delegates to mockState
vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    constructor(...args: unknown[]) { mockState.lastCtorArgs = args[0]; }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return mockState.permissionMode; }
    rewindFiles(...args: unknown[]) { return mockState.rewindImpl(...args); }
    get lastTurnUnansweredSteers() { return mockState.unansweredSteers; }
    takeDroppedSteers() { return mockState.droppedSteers.splice(0); }
  },
}));

// Mock CliChatEngine — the factory returns this when the effective engine mode is 'cli'.
// Delegates to the SAME mockState as the SDK mock so a CLI-mode test drives the same seam;
// existing tests stay on 'sdk' (the default getEffectiveEngineMode mock) and never touch this.
vi.mock('../../services/cliChatEngine.js', () => ({
  CliChatEngine: class MockCliChatEngine {
    constructor(...args: unknown[]) { mockState.lastCtorArgs = args[0]; }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return mockState.permissionMode; }
    rewindFiles(...args: unknown[]) { return mockState.rewindImpl(...args); }
  },
}));

// Mock CodexChatEngine (Story 41.4) — the factory returns this on the codex branch.
// Same mockState seam so codex-path tests capture the ChatOptions actually forwarded.
vi.mock('../../services/codexChatEngine.js', () => ({
  CodexChatEngine: class MockCodexChatEngine {
    constructor(...args: unknown[]) { mockState.lastCtorArgs = args[0]; }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return mockState.permissionMode; }
    rewindFiles(...args: unknown[]) { return mockState.rewindImpl(...args); }
  },
}));

// Mock codexCliService — the availability pre-block passes by default so codex
// chat:send tests reach the engine seam (individual tests can flip the status).
vi.mock('../../services/codexCliService.js', () => ({
  codexCliService: {
    getStatus: vi.fn().mockResolvedValue({
      cliInstalled: true,
      authenticated: true,
      pinnedVersion: '0.159.3',
      platformSupported: true,
      install: { phase: 'idle' },
    }),
    resolveCodexPath: vi.fn().mockReturnValue('C:\\mock\\codex.cmd'),
    listModels: vi.fn().mockResolvedValue({ models: [] }),
    // Story 44.5: websocket init registers the pass-through usage broadcast
    setRateLimitsBroadcast: vi.fn(),
  },
}));

// Mock codexLoginService (Story 41.6) — the codex-auth:* handlers drive this seam.
// Sessions register on mockState so tests fire their callbacks and assert disposal.
vi.mock('../../services/codexLoginService.js', () => ({
  CodexLoginSession: class MockCodexLoginSession {
    private record: (typeof mockState.codexLoginSessions)[number];
    constructor(cb: (typeof mockState.codexLoginSessions)[number]['cb']) {
      this.record = { cb, started: false, disposed: false };
      mockState.codexLoginSessions.push(this.record);
    }
    start() {
      this.record.started = true;
    }
    dispose() {
      this.record.disposed = true;
    }
  },
  codexLogout: vi.fn(async () => mockState.codexLogoutResult),
}));

// Mock claudeLoginService (Story 44.4) — the auth:start/auth:logout handlers drive
// this seam. The mock prevents a real login PTY spawn AND a real credential-file
// deletion (deleteCredentials would remove ~/.claude/.credentials.json).
vi.mock('../../services/claudeLoginService.js', () => ({
  ClaudeLoginSession: class MockClaudeLoginSession {
    private record: (typeof mockState.claudeLoginSessions)[number];
    constructor(cb: (typeof mockState.claudeLoginSessions)[number]['cb']) {
      this.record = { cb, started: false, disposed: false };
      mockState.claudeLoginSessions.push(this.record);
    }
    start(cliBinaryPath?: string) {
      this.record.started = true;
      this.record.startBinaryPath = cliBinaryPath;
    }
    dispose() {
      this.record.disposed = true;
    }
  },
  deleteCredentials: vi.fn(() => mockState.claudeLogoutResult),
}));

// Mock accountStorageService (Story 44.4) — the auth handlers' credential capture /
// identity-cache calls would otherwise touch the real ~/.claude files. Only the
// auth:start/auth:logout paths consume it; every method is a resolved no-op. The last three are
// the credential record a login / logout's resident-engine recycle reads (SR-A v2 #5·#11).
vi.mock('../../services/accountStorageService.js', () => ({
  accountStorageService: {
    resnapshotAndSave: vi.fn().mockResolvedValue(undefined),
    captureActiveCredential: vi.fn().mockResolvedValue(undefined),
    onDeferredCaptureSettled: vi.fn(() => () => {}),
    clearCliIdentity: vi.fn().mockResolvedValue(undefined),
    setActiveKey: vi.fn().mockResolvedValue(undefined),
    getLastDriftConclusion: vi.fn(() => null),
    getActiveKey: vi.fn().mockResolvedValue(null),
    getLiveCredentialSignature: vi.fn().mockResolvedValue({ identity: null, fingerprint: null }),
  },
}));

// Mock cliService (Story 44.4) — the claude chat:send pre-block reads ONLY
// checkAvailability. Deliberately the sole method on the mock: if the pre-block
// ever reached for getStatus()/checkCliInstalled (version exec, up to 5s) the
// test would crash — a structural latency pin (SM Decision 2).
vi.mock('../../services/cliService.js', () => ({
  cliService: {
    checkAvailability: vi.fn(async () => mockState.claudeAvailable),
  },
}));

// Mock SessionService - must be a real class (used with `new`). Also exposes the
// `sessionService` singleton consumed by websocket.ts (chat:send uses it to derive
// the project slug for the active-stream session list).
vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    getSessionId = vi.fn().mockResolvedValue(null);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/.claude/projects/mock-project-slug/session.jsonl');
    getProjectDir = vi.fn().mockReturnValue('/mock/.claude/projects/mock-project-slug');
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    // Story 41.3: provider discriminator + codex record methods (default = claude world).
    // Story 41.5: driven via mockState so tests can flip the record provider /
    // history even though every `new SessionService()` creates fresh instances.
    getSessionProvider = vi.fn().mockImplementation(async () => mockState.sessionProvider);
    getSessionMessages = vi.fn().mockImplementation(async () => mockState.sessionMessages);
    getSessionIndexEntry = vi.fn().mockImplementation(async () => mockState.sessionIndexEntry);
    getCodexSessionSettings = vi.fn().mockImplementation(async () => mockState.sessionIndexEntry?.codexSettings);
    sessionFileExists = vi.fn().mockImplementation(() => mockState.sessionFileExists);
    listFilelessSessionIds = vi.fn().mockResolvedValue(new Set<string>());
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    getCodexRolloutPath = (...args: unknown[]) => mockState.codexRolloutLocator(...args);
    listSessions = vi.fn().mockResolvedValue([
      {
        sessionId: 'session-123',
        projectSlug: 'test-project',
        firstPrompt: 'Create a component',
        messageCount: 5,
        created: new Date('2026-01-30T10:00:00Z'),
        modified: new Date('2026-01-30T11:00:00Z'),
      },
    ]);
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

// Mock preferencesService (Story 10.2)
vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn().mockResolvedValue({
      theme: 'dark',
      defaultModel: '',
      permissionMode: 'default',
      chatTimeoutMs: 300000,
    }),
    getTerminalEnabled: vi.fn().mockResolvedValue(true),
    readPreferences: vi.fn().mockResolvedValue({
      theme: 'dark',
      defaultModel: '',
      permissionMode: 'default',
      chatTimeoutMs: 300000,
      permissionSyncPolicy: 'manual',
    }),
  },
}));

// Mock config (Story 4.6)
vi.mock('../../config/index.js', () => ({
  config: {
    chat: {
      timeoutMs: 300000, // 5 minutes default
    },
    // Story 40.1: hammocMcpEndpointUrl() (reached via the MCP session-token injection
    // in handleChatSend) reads config.server.port, so the mock must carry a server block
    // that matches the production shape (config/index.ts).
    server: {
      port: 3000,
      host: '0.0.0.0',
      trustProxy: false,
    },
    cors: {
      origin: 'http://localhost:5173',
      methods: ['GET', 'POST'],
      credentials: true,
    },
    telegram: {
      botToken: '',
      chatId: '',
      enabled: false,
    },
    terminal: {
      enabled: true,
      shellTimeout: 30000,
      maxSessions: 10,
    },
  },
}));

// Mock notificationService (Story 10.4)
vi.mock('../../services/notificationService.js', () => ({
  notificationService: {
    // Story 35.1: canUseTool consults shouldNotify before notifying; default to
    // false so the permission-wait tests don't branch into Telegram formatting.
    shouldNotify: vi.fn().mockReturnValue(false),
    notifyInputRequired: vi.fn().mockResolvedValue(undefined),
    notifyComplete: vi.fn().mockResolvedValue(undefined),
    notifyError: vi.fn().mockResolvedValue(undefined),
    reload: vi.fn().mockResolvedValue(undefined),
  },
}));

// Mock utils/networkUtils
vi.mock('../../utils/networkUtils.js', () => ({
  isLocalIP: vi.fn().mockReturnValue(true),
  extractClientIP: vi.fn().mockReturnValue('127.0.0.1'),
}));

// Mock utils/errors — parseSDKError classifies errors by message substring
// so that retry-guard logic (isNonSessionError) works correctly in tests.
const { MockSDKErrorCode } = vi.hoisted(() => {
  const MockSDKErrorCode = {
    UNKNOWN: 'UNKNOWN',
    RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
    AUTHENTICATION_ERROR: 'AUTHENTICATION_ERROR',
    NETWORK_ERROR: 'NETWORK_ERROR',
    ABORTED: 'ABORTED',
    SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
    INVALID_REQUEST: 'INVALID_REQUEST',
    INVALID_PATH: 'INVALID_PATH',
    PERMISSION_DENIED: 'PERMISSION_DENIED',
  } as const;
  return { MockSDKErrorCode };
});

// The project .hammoc/ helper writes through fs/promises, which this file does not
// stand in for: keep it off the real disk, or the fake working dirs get created.
vi.mock('../../utils/projectHammocDir.js', async () => {
  const { join } = await import('path');
  return { ensureProjectHammocDir: vi.fn(async (projectRoot: string) => join(projectRoot, '.hammoc')) };
});

vi.mock('../../utils/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/errors.js')>()),
  SDKErrorCode: MockSDKErrorCode,
  parseSDKError: vi.fn().mockImplementation((err: unknown) => {
    if (err instanceof Error) {
      const msg = err.message.toLowerCase();
      if (msg.includes('rate limit') || msg.includes('too many requests'))
        return Object.assign(err, { code: MockSDKErrorCode.RATE_LIMIT_EXCEEDED });
      if (msg.includes('authentication') || msg.includes('unauthorized') || msg.includes('login'))
        return Object.assign(err, { code: MockSDKErrorCode.AUTHENTICATION_ERROR });
      if (msg.includes('network') || msg.includes('econnrefused') || msg.includes('etimedout') || msg.includes('enotfound'))
        return Object.assign(err, { code: MockSDKErrorCode.NETWORK_ERROR });
      if (msg.includes('abort') || err.name === 'AbortError')
        return Object.assign(err, { code: MockSDKErrorCode.ABORTED });
      if (msg.includes('service unavailable') || msg.includes('503'))
        return Object.assign(err, { code: MockSDKErrorCode.SERVICE_UNAVAILABLE });
    }
    // Default: return SDKError-like object with UNKNOWN code (matches production behavior)
    if (err instanceof Error) return Object.assign(err, { code: MockSDKErrorCode.UNKNOWN });
    return { message: String(err), code: MockSDKErrorCode.UNKNOWN };
  }),
  AbortedError: class AbortedError extends Error {
    constructor(message?: string) { super(message ?? 'Aborted'); this.name = 'AbortedError'; }
  },
}));

// streamCallbacks: use real implementation (callbacks drive the socket events tests verify)

// Mock rateLimitProbeService
vi.mock('../../services/rateLimitProbeService.js', () => ({
  rateLimitProbeService: {
    startPolling: vi.fn(),
    stopPolling: vi.fn(),
    getCachedResult: vi.fn().mockReturnValue(null),
    getApiHealth: vi.fn().mockReturnValue(null),
    getThrottledUntil: vi.fn().mockReturnValue(null),
    hasOAuthCredentials: vi.fn().mockReturnValue(false),
    // Story 44.4: auth:logout invalidates the usage-probe token cache
    invalidateTokenCache: vi.fn(),
  },
}));

// Mock ptyService
vi.mock('../../services/ptyService.js', () => ({
  ptyService: {
    createSession: vi.fn().mockReturnValue({ terminalId: 'term-1', shell: 'bash' }),
    getSession: vi.fn(),
    closeSession: vi.fn(),
    scheduleCleanup: vi.fn(),
    cancelCleanup: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    detachSubscriber: vi.fn(),
    replayScreen: vi.fn(),
    writeInput: vi.fn(),
    resize: vi.fn(),
    acknowledge: vi.fn(),
  },
}));

// Mock projectService
vi.mock('../../services/projectService.js', () => ({
  projectService: {
    setSessionUnread: vi.fn().mockResolvedValue(false),
    resolveProjectPath: vi.fn().mockResolvedValue('/mock/project/path'),
    resolveOriginalPath: vi.fn().mockResolvedValue('/mock/project/path'),
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-project' }),
    // Story 33.3: the chat-send + rewind paths resolve the effective engine mode before
    // creating the engine. Default 'sdk' keeps these tests on the mocked ChatService path.
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    // Provider-less NEW sessions resolve the default-provider chain server-side
    // (board/overview launchers). Default 'claude' keeps existing tests inert.
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    // The chat-send create path resolves the effective permission mode when the client
    // omits it (overview/board "run" launchers). Default 'default' mirrors the engine
    // constructor's prior implicit fallback so existing assertions are unaffected.
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    // Codex sends that omit a policy axis (launchers without a chat input)
    // resolve it from the settings chain.
    getEffectiveCodexDefaults: vi.fn().mockResolvedValue({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    // chat:send resolves BMad-ness for the system prompt; default non-BMad.
    checkBmadProject: vi.fn().mockResolvedValue(false),
  },
}));

// Mock imageStorageService (Story BS-11) — mirrors the real contract: images get a
// URL-based ref, PDFs a URL-less ref (no disk write in unit tests). Lets validation
// pass-through tests assert the user:message broadcast payload without real fs access.
vi.mock('../../services/imageStorageService.js', () => ({
  imageStorageService: {
    storeImages: vi.fn().mockImplementation(
      async (_slug: string, _sessionId: string, images: Array<{ mimeType: string; name: string }>) =>
        images.map((img) =>
          img.mimeType === 'application/pdf'
            ? { url: '', mimeType: img.mimeType, name: img.name }
            : { url: `/api/mock/images/${img.name}`, mimeType: img.mimeType, name: img.name }
        )
    ),
    resolveImagePaths: vi.fn().mockReturnValue([]),
    deleteSessionImages: vi.fn().mockResolvedValue(undefined),
  },
}));

// Mock dashboardService (Story 20.1)
const mockGetProjectStatus = vi.fn().mockResolvedValue({
  projectSlug: 'test-project',
  activeSessionCount: 0,
  totalSessionCount: 0,
  queueStatus: 'idle',
  terminalCount: 0,
});
vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: {
    invalidate: vi.fn(),
    getProjectStatus: (...args: unknown[]) => mockGetProjectStatus(...args),
  },
}));

// Mock summarizeService (Story 25.9)
const mockSummarize = vi.fn();
vi.mock('../../services/summarizeService.js', () => ({
  summarize: (...args: unknown[]) => mockSummarize(...args),
}));

// Mock historyParser (Story 25.9)
const mockParseJSONLFile = vi.fn();
vi.mock('../../services/historyParser.js', () => ({
  parseJSONLFile: (...args: unknown[]) => mockParseJSONLFile(...args),
}));

// Mock logger
vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
  }),
}));

vi.mock('../../utils/snippetResolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/snippetResolver.js')>();
  return {
    ...actual,
    resolveSnippet: vi.fn((...args: Parameters<typeof actual.resolveSnippet>) =>
      mockState.snippetPrompts ? Promise.resolve(mockState.snippetPrompts) : actual.resolveSnippet(...args)),
  };
});

describe('WebSocket Handler', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const TEST_PORT = 3001;

  beforeEach(async () => {
    // Reset shared ChatService mock state
    mockState.sendImpl = vi.fn().mockResolvedValue({});
    mockState.lastCtorArgs = undefined;
    mockState.permissionMode = 'default';
    // Story 44.4: claude availability defaults to true so every non-gate test
    // passes the pre-block untouched (the codexCliService mock precedent).
    mockState.claudeAvailable = true;
    mockState.claudeLoginSessions = [];
    mockState.claudeLogoutResult = true;

    // Create HTTP server
    httpServer = createServer();

    // Initialize WebSocket (now async for session middleware - Story 2.5)
    ioServer = await initializeWebSocket(httpServer);

    // Start server
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterEach(async () => {
    // Cleanup client socket
    if (clientSocket?.connected) {
      clientSocket.disconnect();
    }

    // Close server
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  describe('initializeWebSocket', () => {
    it('should return a Socket.io server instance', () => {
      expect(ioServer).toBeInstanceOf(SocketIOServer);
    });

    it('should configure CORS for localhost:5173', () => {
      // Socket.IO stores cors options on the server opts, not engine opts
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const opts = (ioServer as any).opts || ioServer.engine.opts;
      const corsOpts = (opts.cors ?? ioServer.engine.opts.cors) as {
        origin?: string | boolean;
        methods?: string[];
        credentials?: boolean;
      };
      expect(corsOpts).toBeDefined();
      expect(corsOpts.origin).toBe('http://localhost:5173');
      expect(corsOpts.methods).toContain('GET');
      expect(corsOpts.methods).toContain('POST');
      expect(corsOpts.credentials).toBe(true);
    });
  });

  describe('getIO', () => {
    it('should return the initialized Socket.io instance', () => {
      const io = getIO();
      expect(io).toBe(ioServer);
    });
  });

  describe('Story 41.6: codex-auth handlers', () => {
    let clientSocket2: ClientSocket | null = null;

    beforeEach(() => {
      mockState.codexLoginSessions = [];
      mockState.codexLogoutResult = true;
    });

    afterEach(() => {
      if (clientSocket2?.connected) clientSocket2.disconnect();
      clientSocket2 = null;
    });

    async function connectClient(): Promise<ClientSocket> {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => {
        socket.on('connect', () => resolve());
      });
      return socket;
    }

    /** Poll until the condition holds (socket emits reach the server asynchronously). */
    async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    it('codex-auth:start spawns a login session and relays url + user code', async () => {
      clientSocket = await connectClient();

      const urlPromise = new Promise<{ url: string; userCode: string }>((resolve) => {
        clientSocket.on('codex-auth:url', (payload) => resolve(payload));
      });

      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 1);
      expect(mockState.codexLoginSessions[0].started).toBe(true);

      mockState.codexLoginSessions[0].cb.onUrl({ url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
      const payload = await urlPromise;
      expect(payload).toEqual({ url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    });

    it('a re-start disposes the prior session for the same socket', async () => {
      clientSocket = await connectClient();

      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 1);
      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 2);

      expect(mockState.codexLoginSessions[0].disposed).toBe(true);
      expect(mockState.codexLoginSessions[1].disposed).toBe(false);
      expect(mockState.codexLoginSessions[1].started).toBe(true);
    });

    it('completion emits codex-auth:complete with a fresh status and broadcasts codex:status-changed', async () => {
      clientSocket = await connectClient();
      clientSocket2 = await connectClient();

      const completePromise = new Promise<{ status: { cliInstalled: boolean; authenticated: boolean } }>((resolve) => {
        clientSocket.on('codex-auth:complete', (payload) => resolve(payload));
      });
      const broadcastPromise = new Promise<void>((resolve) => {
        clientSocket2!.on('codex:status-changed', () => resolve());
      });

      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 1);
      await mockState.codexLoginSessions[0].cb.onComplete();

      const complete = await completePromise;
      // The payload is the same CodexStatusResponse shape every consumer knows
      expect(complete.status.cliInstalled).toBe(true);
      expect(complete.status.authenticated).toBe(true);
      await broadcastPromise;
    });

    it('login error emits codex-auth:error', async () => {
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ message: string; reason?: string }>((resolve) => {
        clientSocket.on('codex-auth:error', (payload) => resolve(payload));
      });

      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 1);
      mockState.codexLoginSessions[0].cb.onError('Login timed out', 'timeout');

      // The kind travels with the diagnostic so the client words it (RU-06.2 v2 new-Codex).
      expect(await errorPromise).toEqual({ message: 'Login timed out', reason: 'timeout' });
    });

    it('codex-auth:logout success broadcasts codex:status-changed to every client', async () => {
      clientSocket = await connectClient();
      clientSocket2 = await connectClient();

      const selfPromise = new Promise<void>((resolve) => {
        clientSocket.on('codex:status-changed', () => resolve());
      });
      const otherPromise = new Promise<void>((resolve) => {
        clientSocket2!.on('codex:status-changed', () => resolve());
      });

      clientSocket.emit('codex-auth:logout');
      await Promise.all([selfPromise, otherPromise]);
    });

    it('codex-auth:logout failure emits codex-auth:error and does NOT broadcast', async () => {
      mockState.codexLogoutResult = false;
      clientSocket = await connectClient();

      let broadcastFired = false;
      clientSocket.on('codex:status-changed', () => {
        broadcastFired = true;
      });
      const errorPromise = new Promise<{ message: string }>((resolve) => {
        clientSocket.on('codex-auth:error', (payload) => resolve(payload));
      });

      clientSocket.emit('codex-auth:logout');
      expect((await errorPromise).message).toBe('Codex logout failed');
      await new Promise((r) => setTimeout(r, 100));
      expect(broadcastFired).toBe(false);
    });

    it('disconnect disposes the in-flight codex login session', async () => {
      clientSocket = await connectClient();

      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 1);
      expect(mockState.codexLoginSessions[0].disposed).toBe(false);

      clientSocket.disconnect();
      await waitFor(() => mockState.codexLoginSessions[0].disposed);
    });

    // RU-08 v2 verify50 new-A (#49): leaving every Codex login screen mid-login ends the login
    // child now (the auth:cancel twin), silently — its 5-minute timeout error would otherwise land
    // on the next login screen this connection shows.
    it("codex-auth:cancel disposes the connection's login session without an error notice", async () => {
      clientSocket = await connectClient();
      let errorHeard = false;
      clientSocket.on('codex-auth:error', () => {
        errorHeard = true;
      });

      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 1);
      clientSocket.emit('codex-auth:cancel');
      await waitFor(() => mockState.codexLoginSessions[0].disposed);

      // A later re-start is a fresh session — the cancelled one is no longer this connection's.
      clientSocket.emit('codex-auth:start');
      await waitFor(() => mockState.codexLoginSessions.length === 2);
      expect(mockState.codexLoginSessions[1].disposed).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      expect(errorHeard).toBe(false);
    });

    it('codex-auth:cancel with no login running does nothing', async () => {
      clientSocket = await connectClient();
      let errorHeard = false;
      clientSocket.on('codex-auth:error', () => {
        errorHeard = true;
      });
      clientSocket.emit('codex-auth:cancel');
      await new Promise((r) => setTimeout(r, 50));
      expect(mockState.codexLoginSessions).toHaveLength(0);
      expect(errorHeard).toBe(false);
      expect(clientSocket.connected).toBe(true);
    });
  });

  describe('Story 44.5: codex rate-limit pass-through broadcast', () => {
    let clientSocket2: ClientSocket | null = null;

    afterEach(() => {
      if (clientSocket2?.connected) clientSocket2.disconnect();
      clientSocket2 = null;
    });

    async function connectClient(): Promise<ClientSocket> {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => {
        socket.on('connect', () => resolve());
      });
      return socket;
    }

    it('registers the broadcast on first connection and emits codexRateLimit:update to ALL tabs', async () => {
      clientSocket = await connectClient();
      clientSocket2 = await connectClient();

      const setFn = vi.mocked(codexCliService.setRateLimitsBroadcast);
      expect(setFn).toHaveBeenCalled();
      const broadcast = setFn.mock.calls[setFn.mock.calls.length - 1][0];

      const snapshot = { primary: { usedPercent: 7, windowMinutes: 300, resetsAt: 1785284353 }, planType: 'plus' };
      const p1 = new Promise((resolve) => clientSocket.on('codexRateLimit:update', resolve));
      const p2 = new Promise((resolve) => clientSocket2!.on('codexRateLimit:update', resolve));

      broadcast(snapshot);

      expect(await p1).toEqual(snapshot);
      expect(await p2).toEqual(snapshot);
    });
  });

  describe('Story 44.4: claude availability pre-block + status broadcasts', () => {
    let clientSocket2: ClientSocket | null = null;
    const CLAUDE_RESUME_SESSION = 'dddd1111-2222-4333-8444-000044440001';

    beforeEach(() => {
      vi.mocked(existsSync).mockReturnValue(true);
    });

    afterEach(() => {
      if (clientSocket2?.connected) clientSocket2.disconnect();
      clientSocket2 = null;
    });

    async function connectClient(): Promise<ClientSocket> {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => {
        socket.on('connect', () => resolve());
      });
      return socket;
    }

    /** Poll until the condition holds (socket emits reach the server asynchronously). */
    async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    it('blocks an unauthenticated claude send with CHAT_ERROR — no user:message broadcast, no engine spawn', async () => {
      mockState.claudeAvailable = false;
      clientSocket = await connectClient();

      let userMessageReceived = false;
      clientSocket.on('user:message', () => {
        userMessageReceived = true;
      });
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path' });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      expect(error.message).toBe('ws.error.claudeNotAuthenticated');
      await new Promise((r) => setTimeout(r, 100));
      expect(userMessageReceived).toBe(false);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('blocks a RESUME send the same way (codex-symmetric — no engine can serve it)', async () => {
      mockState.claudeAvailable = false;
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', {
        content: 'resume attempt',
        workingDirectory: '/valid/path',
        sessionId: CLAUDE_RESUME_SESSION,
        resume: true,
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      expect(error.message).toBe('ws.error.claudeNotAuthenticated');
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('passes an available claude send through untouched (credentials OR api key — the mock is the predicate)', async () => {
      mockState.claudeAvailable = true;
      clientSocket = await connectClient();

      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path' });
      await waitFor(() => mockState.sendImpl.mock.calls.length === 1);
    });

    it('a provider-less NEW send follows the default-provider chain — chain=codex routes into the codex gate', async () => {
      // The board/overview launchers omit the provider on purpose. Before the
      // chain resolution they silently landed on the 'claude' constant; this
      // pins that the chain answer routes the send AND that the availability
      // gate still runs AFTER resolution (selection-point block, not mid-flight).
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValueOnce('codex');
      vi.mocked(codexCliService.getStatus).mockResolvedValueOnce({
        cliInstalled: false,
        authenticated: false,
        pinnedVersion: '0.159.3',
        platformSupported: true,
        install: { phase: 'idle' },
      } as Awaited<ReturnType<typeof codexCliService.getStatus>>);
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path' });

      const error = await errorPromise;
      expect(error.message).toBe('ws.error.codexNotInstalled');
      expect(projectService.getEffectiveProvider).toHaveBeenCalledWith('/valid/path');
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('a codex send while the managed copy is still downloading is blocked as "preparing", not "not installed" (Story BS-41)', async () => {
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValueOnce('codex');
      vi.mocked(codexCliService.getStatus).mockResolvedValueOnce({
        cliInstalled: false,
        authenticated: false,
        pinnedVersion: '0.159.3',
        platformSupported: true,
        install: { phase: 'downloading', receivedBytes: 10, totalBytes: 100 },
      } as Awaited<ReturnType<typeof codexCliService.getStatus>>);
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path' });

      const error = await errorPromise;
      expect(error.message).toBe('ws.error.codexPreparing');
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('auth:start completion broadcasts claude:status-changed to every client (codex-auth mirror)', async () => {
      clientSocket = await connectClient();
      clientSocket2 = await connectClient();

      const completePromise = new Promise<{ account: unknown }>((resolve) => {
        clientSocket.on('auth:complete', (payload) => resolve(payload));
      });
      const broadcastPromise = new Promise<void>((resolve) => {
        clientSocket2!.on('claude:status-changed', () => resolve());
      });

      clientSocket.emit('auth:start');
      await waitFor(() => mockState.claudeLoginSessions.length === 1);
      expect(mockState.claudeLoginSessions[0].started).toBe(true);
      await mockState.claudeLoginSessions[0].cb.onLoginFinished({ email: 'dev@example.com' });
      await mockState.claudeLoginSessions[0].cb.onComplete({ email: 'dev@example.com' });

      await completePromise; // per-socket wizard channel unchanged
      await broadcastPromise; // availability channel reaches the OTHER tab
    });

    // RU-06.1 v2 verify21 new-A: the binary-path override is a setting of the CLI transmission
    // route, hidden while that route is closed. A 1.x user's still-valid saved path made the
    // login PTY spawn that system binary instead of the bundled engine.
    it('auth:start ignores the saved CLI binary path while the CLI route is closed', async () => {
      expect(CLI_ENGINE_MODE_BLOCKED).toBe(true);
      const prefs = await preferencesService.readPreferences();
      vi.mocked(preferencesService.readPreferences).mockResolvedValue({
        ...prefs,
        cliBinaryPath: process.execPath,
      });
      try {
        clientSocket = await connectClient();
        clientSocket.emit('auth:start');
        await waitFor(() => mockState.claudeLoginSessions.length === 1);
        const login = mockState.claudeLoginSessions[0];
        expect(login.started).toBe(true);
        expect(login.startBinaryPath).toBeUndefined();
      } finally {
        vi.mocked(preferencesService.readPreferences).mockResolvedValue(prefs);
      }
    });

    // RU-06.1 verify v2 new-1: a login whose socket went away while account info was loading
    // still wrote the new credential to disk. Capturing it into the ledger is that login's
    // outcome, not the wizard's UI — skipping it let the next switch overwrite the credential.
    it('auth:start outcome still captures the credential and broadcasts after the socket disconnected', async () => {
      clientSocket = await connectClient();
      clientSocket2 = await connectClient();
      const capture = vi.mocked(accountStorageService.captureActiveCredential);
      capture.mockClear();
      const broadcastPromise = new Promise<void>((resolve) => {
        clientSocket2!.on('claude:status-changed', () => resolve());
      });

      clientSocket.emit('auth:start');
      await waitFor(() => mockState.claudeLoginSessions.length === 1);
      const login = mockState.claudeLoginSessions[0];
      clientSocket.disconnect();
      await waitFor(() => login.disposed);

      await login.cb.onLoginFinished({ email: 'b@example.com' });

      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledWith('b@example.com');
      await broadcastPromise;
    });

    it('auth:logout broadcasts claude:status-changed alongside account:logged-out (channel coexistence)', async () => {
      clientSocket = await connectClient();
      clientSocket2 = await connectClient();

      const availabilitySelf = new Promise<void>((resolve) => {
        clientSocket.on('claude:status-changed', () => resolve());
      });
      const availabilityOther = new Promise<void>((resolve) => {
        clientSocket2!.on('claude:status-changed', () => resolve());
      });
      const identityOther = new Promise<void>((resolve) => {
        clientSocket2!.on('account:logged-out', () => resolve());
      });

      clientSocket.emit('auth:logout');
      await Promise.all([availabilitySelf, availabilityOther, identityOther]);
    });

    it('auth:logout failure emits auth:error and does NOT broadcast claude:status-changed', async () => {
      mockState.claudeLogoutResult = false;
      clientSocket = await connectClient();

      let broadcastFired = false;
      clientSocket.on('claude:status-changed', () => {
        broadcastFired = true;
      });
      const errorPromise = new Promise<{ message: string }>((resolve) => {
        clientSocket.on('auth:error', (payload) => resolve(payload));
      });

      clientSocket.emit('auth:logout');
      expect((await errorPromise).message).toBe('Failed to delete credentials');
      await new Promise((r) => setTimeout(r, 100));
      expect(broadcastFired).toBe(false);
    });
  });

  describe('Client connection', () => {
    it('should accept client connection', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => {
          expect(clientSocket.connected).toBe(true);
          resolve();
        });
      });
    });

    it('should increment connected clients count on connection', async () => {
      const initialCount = getConnectedClientsCount();

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => {
          expect(getConnectedClientsCount()).toBe(initialCount + 1);
          resolve();
        });
      });
    });

    it('should decrement connected clients count on disconnect', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const countBeforeDisconnect = getConnectedClientsCount();

      clientSocket.disconnect();

      // Wait for disconnect to be processed
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(getConnectedClientsCount()).toBe(countBeforeDisconnect - 1);
    });

    it('should log connection and disconnection', async () => {
      const { createLogger } = await import('../../utils/logger.js');
      const mockLogger = vi.mocked(createLogger).mock.results[0]?.value;

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Client connected')
      );

      clientSocket.disconnect();

      // Wait for disconnect to be processed
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Client disconnected')
      );
    });

    it('drops every connected client when the login secret version changes', async () => {
      // Re-initialization re-subscribes in place: exactly one live listener.
      expect(mockState.secretVersionListeners.size).toBe(1);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
        reconnection: false,
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const reason = new Promise<string>((resolve) => {
        clientSocket.on('disconnect', (r) => resolve(r));
      });
      for (const listener of mockState.secretVersionListeners) listener();

      expect(await reason).toBe('io server disconnect');
    });
  });

  describe('Multiple clients', () => {
    let clientSocket2: ClientSocket;

    afterEach(() => {
      if (clientSocket2?.connected) {
        clientSocket2.disconnect();
      }
    });

    it('should track multiple client connections', async () => {
      const initialCount = getConnectedClientsCount();

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      clientSocket2 = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await Promise.all([
        new Promise<void>((resolve) => {
          clientSocket.on('connect', () => resolve());
        }),
        new Promise<void>((resolve) => {
          clientSocket2.on('connect', () => resolve());
        }),
      ]);

      expect(getConnectedClientsCount()).toBe(initialCount + 2);
    });
  });

  describe('permission:mode-change — verified-mode readback + originator convergence (Story 37.5)', () => {
    let clientSocket2: ClientSocket;

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
    });

    afterEach(() => {
      if (clientSocket2?.connected) clientSocket2.disconnect();
    });

    // Open two clients, start a RUNNING stream owned by clientSocket (sendImpl never resolves so
    // status stays 'running' and setPermissionMode is actually invoked), and join clientSocket2 as a
    // room viewer. `verifiedMode` is what the engine's getPermissionMode() reports back (the read-back
    // the handler broadcasts) — set ≠ request to model a CLI fail-safe / off-cycle landing.
    async function runningStreamWithViewer(sessionId: string, verifiedMode: string): Promise<void> {
      mockState.sendImpl = vi.fn(() => new Promise<never>(() => {})); // never resolves → stays running
      mockState.permissionMode = verifiedMode; // mock getPermissionMode() returns this (the verified mode)

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      clientSocket2 = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await Promise.all([
        new Promise<void>((r) => clientSocket.on('connect', () => r())),
        new Promise<void>((r) => clientSocket2.on('connect', () => r())),
      ]);

      clientSocket.emit('chat:send', { sessionId, content: 'hi', workingDirectory: '/valid/path' });
      await new Promise((r) => setTimeout(r, 150)); // let the stream reach running + chatService set
      expect(mockState.sendImpl).toHaveBeenCalled();

      clientSocket2.emit('session:join', sessionId); // join the broadcast room as a viewer
      await new Promise((r) => setTimeout(r, 80));
    }

    it('broadcasts the VERIFIED applied mode (getPermissionMode read-back), not the requested mode', async () => {
      // Engine "lands" on plan though bypassPermissions was requested (fail-safe / off-cycle).
      await runningStreamWithViewer('3750a000-0000-4000-8000-000000000001', 'plan');

      const viewerMsg = new Promise<{ mode: string }>((r) =>
        clientSocket2.on('permission:mode-change', (m) => r(m)),
      );
      const originatorMsg = new Promise<{ mode: string }>((r) =>
        clientSocket.on('permission:mode-change', (m) => r(m)),
      );

      clientSocket.emit('permission:mode-change', { mode: 'bypassPermissions', projectSlug: 'mock-project-slug' });

      // Viewer (room broadcast, sender excluded) gets the VERIFIED mode — NOT the inbound request.
      // RU-01.2.2 v2 #1: the payload names the conversation, so a screen that moved away drops it.
      await expect(viewerMsg).resolves.toEqual({ mode: 'plan', sessionId: '3750a000-0000-4000-8000-000000000001' });
      // Originator convergence: on divergence the sender ALSO receives the verified mode (its
      // optimistic selector was on the wrong request value).
      await expect(originatorMsg).resolves.toEqual({ mode: 'plan', sessionId: '3750a000-0000-4000-8000-000000000001' });
    });

    it('does NOT self-echo to the originator when the verified mode equals the request (normal path)', async () => {
      // Engine verifies exactly the requested mode → no divergence → no redundant self-echo.
      await runningStreamWithViewer('3750a000-0000-4000-8000-000000000002', 'acceptEdits');

      let selfEcho = false;
      clientSocket.on('permission:mode-change', () => {
        selfEcho = true;
      });
      const viewerMsg = new Promise<{ mode: string }>((r) =>
        clientSocket2.on('permission:mode-change', (m) => r(m)),
      );

      clientSocket.emit('permission:mode-change', { mode: 'acceptEdits', projectSlug: 'mock-project-slug' });

      await expect(viewerMsg).resolves.toEqual({ mode: 'acceptEdits', sessionId: '3750a000-0000-4000-8000-000000000002' }); // viewer still gets the broadcast
      await new Promise((r) => setTimeout(r, 100));
      expect(selfEcho).toBe(false); // sender (socket.to excludes it) gets no echo on the normal path
    });

    it('never applies a viewer\'s mode change to a running RUNNER turn — the instance ceiling holds', async () => {
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const sessionId = 'perm-runner-turn';
      const { stream } = createHeadlessStream(sessionId, new AbortController());
      const setPermissionMode = vi.fn(async () => undefined);
      stream.chatService = { setPermissionMode, getPermissionMode: () => 'dontAsk' } as unknown as typeof stream.chatService;
      stream.runnerTurn = true;
      try {
        clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        clientSocket2 = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        await Promise.all([
          new Promise<void>((r) => clientSocket.on('connect', () => r())),
          new Promise<void>((r) => clientSocket2.on('connect', () => r())),
        ]);
        clientSocket.emit('session:join', sessionId);
        clientSocket2.emit('session:join', sessionId);
        await new Promise((r) => setTimeout(r, 80));
        const viewerMsg = new Promise<{ mode: string }>((r) =>
          clientSocket2.on('permission:mode-change', (m) => r(m)),
        );

        clientSocket.emit('permission:mode-change', { mode: 'bypassPermissions', projectSlug: 'mock-project-slug' });

        // Kept for the user's next message (and synced to other viewers) …
        await expect(viewerMsg).resolves.toEqual({ mode: 'bypassPermissions', sessionId });
        // … but the runner's live engine keeps its clamped mode.
        expect(setPermissionMode).not.toHaveBeenCalled();
      } finally {
        await finalizeStream(sessionId);
      }
    });

    // RU-01.2.1 v2 verify36 #51: an SDK engine not launched for Bypass refuses to switch to it.
    // The refusal used to end the change silently — no broadcast, no record — so the tabs
    // disagreed and the next turn's mode depended on which tab sent it.
    const BYPASS_REFUSAL = 'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions';
    function refusingEngine(mode: string) {
      let current = mode;
      const setPermissionMode = vi.fn(async (next: string) => {
        if (next === 'bypassPermissions') throw new Error(BYPASS_REFUSAL);
        current = next;
      });
      return { setPermissionMode, getPermissionMode: () => current, isLive: () => true };
    }
    async function twoViewers(sessionId: string): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      clientSocket2 = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await Promise.all([
        new Promise<void>((r) => clientSocket.on('connect', () => r())),
        new Promise<void>((r) => clientSocket2.on('connect', () => r())),
      ]);
      clientSocket.emit('session:join', sessionId);
      clientSocket2.emit('session:join', sessionId);
      await new Promise((r) => setTimeout(r, 80));
    }

    it('between turns, a Bypass the resident engine refuses still reaches every tab and the record (#51)', async () => {
      const { EngineResidencyRegistry } = await import('../../services/engineResidencyRegistry.js');
      const { getSessionCeiling } = await import('../websocket.js');
      const sessionId = '51000000-0000-4000-8000-000000000001';
      const engine = refusingEngine('auto');
      const peek = vi.spyOn(EngineResidencyRegistry.prototype, 'peek').mockImplementation((id: string) => (id === sessionId ? engine as never : undefined));
      const save = vi.fn().mockResolvedValue(undefined);
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = save;
      try {
        await twoViewers(sessionId);
        let senderGot = false;
        clientSocket.on('permission:mode-change', () => { senderGot = true; });
        clientSocket.on('error', () => { senderGot = true; });
        const viewerMsg = new Promise<{ mode: string }>((r) => clientSocket2.on('permission:mode-change', (m) => r(m)));

        clientSocket.emit('permission:mode-change', { mode: 'bypassPermissions', projectSlug: 'mock-project-slug' });

        await expect(viewerMsg).resolves.toEqual({ mode: 'bypassPermissions', sessionId });
        await new Promise((r) => setTimeout(r, 100));
        expect(senderGot).toBe(false); // the sender's chip already shows the pick; nothing to say between turns
        expect(save).toHaveBeenCalledWith('/mock/project/path', sessionId, 'bypassPermissions');
        // The engine stays where it is until the next send replaces it — Hammoc tools judge it narrow.
        expect(engine.getPermissionMode()).toBe('auto');
        expect(getSessionCeiling(sessionId)).toMatchObject({ provider: 'claude', mode: 'auto' });
      } finally {
        peek.mockRestore();
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    });

    it('during a turn, a refused Bypass is broadcast, tells the sender, keeps the turn narrow and is recorded at turn end (#51)', async () => {
      const { createHeadlessStream, finalizeStream, getSessionPermissionMode } = await import('../websocket.js');
      const sessionId = '51000000-0000-4000-8000-000000000002';
      const save = vi.fn().mockResolvedValue(undefined);
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = save;
      const { stream } = createHeadlessStream(sessionId, new AbortController(), 'mock-project-slug');
      stream.chatService = refusingEngine('default') as unknown as typeof stream.chatService;
      try {
        await twoViewers(sessionId);
        let echoed = false;
        clientSocket.on('permission:mode-change', () => { echoed = true; });
        const notice = new Promise<{ code: string; message: string; turnUnaffected?: boolean }>((r) => clientSocket.on('error', (e) => r(e)));
        const viewerMsg = new Promise<{ mode: string }>((r) => clientSocket2.on('permission:mode-change', (m) => r(m)));

        clientSocket.emit('permission:mode-change', { mode: 'bypassPermissions', projectSlug: 'mock-project-slug' });

        await expect(viewerMsg).resolves.toEqual({ mode: 'bypassPermissions', sessionId });
        await expect(notice).resolves.toMatchObject({ code: 'CHAT_ERROR', turnUnaffected: true, message: 'ws.error.permissionModeNextMessage' });
        expect(echoed).toBe(false); // the sender's chip keeps the pick so its next send carries it
        // The rest of this turn still asks: its engine — and the tool ceiling — stay on Ask.
        expect(getSessionPermissionMode(sessionId)).toBe('default');
        expect(save).toHaveBeenLastCalledWith('/mock/project/path', sessionId, 'bypassPermissions');

        save.mockClear();
        await finalizeStream(sessionId);
        // The turn end records the pick, not the engine's previous mode.
        expect(save).toHaveBeenCalledWith('/mock/project/path', sessionId, 'bypassPermissions');
        expect(save).not.toHaveBeenCalledWith('/mock/project/path', sessionId, 'default');
      } finally {
        await finalizeStream(sessionId);
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000); // the Claude turn end waits for the transcript to settle

    it('a later change the running engine takes clears the deferred pick (#51)', async () => {
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const sessionId = '51000000-0000-4000-8000-000000000003';
      const save = vi.fn().mockResolvedValue(undefined);
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = save;
      const { stream } = createHeadlessStream(sessionId, new AbortController(), 'mock-project-slug');
      stream.chatService = refusingEngine('default') as unknown as typeof stream.chatService;
      try {
        await twoViewers(sessionId);
        const modes: string[] = [];
        clientSocket2.on('permission:mode-change', (m: { mode: string }) => modes.push(m.mode));
        clientSocket.emit('permission:mode-change', { mode: 'bypassPermissions', projectSlug: 'mock-project-slug' });
        await new Promise((r) => setTimeout(r, 100));
        clientSocket.emit('permission:mode-change', { mode: 'acceptEdits', projectSlug: 'mock-project-slug' });
        await new Promise((r) => setTimeout(r, 100));
        expect(modes).toEqual(['bypassPermissions', 'acceptEdits']);

        save.mockClear();
        await finalizeStream(sessionId);
        expect(save).toHaveBeenCalledWith('/mock/project/path', sessionId, 'acceptEdits');
      } finally {
        await finalizeStream(sessionId);
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000);

    // RU-01.2.1 v2 #56 (G-3 r10-5): the chip is a cycle button — reaching Bypass from Ask passes
    // Edits, Plan and Auto. Each passing step used to land on the running engine, so a refused
    // Bypass left the turn on the Auto it had just passed — running tools without a card while
    // the toast promised "the previous mode".
    const stepGap = () => new Promise((r) => setTimeout(r, 150)); // a person clicking — well inside the settle
    const settle = async () => {
      const { PERMISSION_CYCLE_SETTLE_MS } = await import('../websocket.js');
      await new Promise((r) => setTimeout(r, PERMISSION_CYCLE_SETTLE_MS + 200));
    };
    const cycle = (mode: string) => clientSocket.emit('permission:mode-change', { mode, projectSlug: 'mock-project-slug', origin: 'button-click', cycleStep: true });

    it('cycling Ask → Bypass mid-turn: the passing modes never reach the engine, and the toast names Ask (#56)', async () => {
      const { createHeadlessStream, finalizeStream, getSessionPermissionMode } = await import('../websocket.js');
      const sessionId = '56000000-0000-4000-8000-000000000001';
      const save = vi.fn().mockResolvedValue(undefined);
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = save;
      const { stream } = createHeadlessStream(sessionId, new AbortController(), 'mock-project-slug');
      const engine = refusingEngine('default');
      stream.chatService = engine as unknown as typeof stream.chatService;
      const fixedT = vi.spyOn(i18next, 'getFixedT').mockReturnValue(((key: string, opts?: { mode?: string }) => `${key}|${opts?.mode}`) as never);
      try {
        await twoViewers(sessionId);
        const viewerModes: string[] = [];
        clientSocket2.on('permission:mode-change', (m: { mode: string }) => viewerModes.push(m.mode));
        const notice = new Promise<{ message: string }>((r) => clientSocket.on('error', (e) => r(e)));

        for (const mode of ['acceptEdits', 'plan', 'auto', 'bypassPermissions']) { cycle(mode); await stepGap(); }
        await settle();

        expect(engine.setPermissionMode.mock.calls.map((c) => c[0])).toEqual(['bypassPermissions']);
        expect(getSessionPermissionMode(sessionId)).toBe('default'); // the rest of the turn still asks
        await expect(notice).resolves.toMatchObject({ message: 'ws.error.permissionModeNextMessage|Ask' });
        expect(viewerModes).toEqual(['bypassPermissions']);
        expect(save.mock.calls.map((c) => c[2])).toEqual(['bypassPermissions']);
      } finally {
        fixedT.mockRestore();
        await finalizeStream(sessionId);
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000);

    it('cycling Edits → Ask mid-turn: Auto and Bypass never reach the engine, and the final Ask lands at once (#56)', async () => {
      const { createHeadlessStream, finalizeStream, getSessionPermissionMode } = await import('../websocket.js');
      const sessionId = '56000000-0000-4000-8000-000000000002';
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = vi.fn().mockResolvedValue(undefined);
      const { stream } = createHeadlessStream(sessionId, new AbortController(), 'mock-project-slug');
      const engine = refusingEngine('acceptEdits');
      stream.chatService = engine as unknown as typeof stream.chatService;
      try {
        await twoViewers(sessionId);
        for (const mode of ['plan', 'auto', 'bypassPermissions']) { cycle(mode); await stepGap(); }
        cycle('default');
        await new Promise((r) => setTimeout(r, 100)); // well before any settle
        expect(engine.setPermissionMode.mock.calls.map((c) => c[0])).toEqual(['default']);
        expect(getSessionPermissionMode(sessionId)).toBe('default');
        await settle();
        expect(engine.setPermissionMode.mock.calls.map((c) => c[0])).toEqual(['default']);
      } finally {
        await finalizeStream(sessionId);
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000);

    it('a single widening step settles before it lands; a step back from Bypass lands at once (#56)', async () => {
      const { createHeadlessStream, finalizeStream, getSessionPermissionMode } = await import('../websocket.js');
      const sessionId = '56000000-0000-4000-8000-000000000003';
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = vi.fn().mockResolvedValue(undefined);
      const { stream } = createHeadlessStream(sessionId, new AbortController(), 'mock-project-slug');
      let current = 'bypassPermissions';
      const engine = { setPermissionMode: vi.fn(async (m: string) => { current = m; }), getPermissionMode: () => current, isLive: () => true };
      stream.chatService = engine as unknown as typeof stream.chatService;
      try {
        await twoViewers(sessionId);
        cycle('default'); // Bypass → Ask: one step, narrowing
        await new Promise((r) => setTimeout(r, 100));
        expect(getSessionPermissionMode(sessionId)).toBe('default');
        cycle('acceptEdits'); // Ask → Edits: widening — waits
        await new Promise((r) => setTimeout(r, 100));
        expect(getSessionPermissionMode(sessionId)).toBe('default');
        await settle();
        expect(getSessionPermissionMode(sessionId)).toBe('acceptEdits');
      } finally {
        await finalizeStream(sessionId);
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000);

    it('a change that is not a cycle step (plan approval) lands at once and supersedes a settling step (#56)', async () => {
      const { createHeadlessStream, finalizeStream, getSessionPermissionMode } = await import('../websocket.js');
      const sessionId = '56000000-0000-4000-8000-000000000004';
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = vi.fn().mockResolvedValue(undefined);
      const { stream } = createHeadlessStream(sessionId, new AbortController(), 'mock-project-slug');
      let current = 'plan';
      const engine = { setPermissionMode: vi.fn(async (m: string) => { current = m; }), getPermissionMode: () => current, isLive: () => true };
      stream.chatService = engine as unknown as typeof stream.chatService;
      try {
        await twoViewers(sessionId);
        cycle('auto'); // settling
        await stepGap();
        clientSocket.emit('permission:mode-change', { mode: 'acceptEdits', projectSlug: 'mock-project-slug', origin: 'plan-exit' });
        await new Promise((r) => setTimeout(r, 100));
        expect(getSessionPermissionMode(sessionId)).toBe('acceptEdits');
        await settle();
        expect(engine.setPermissionMode.mock.calls.map((c) => c[0])).toEqual(['acceptEdits']);
      } finally {
        await finalizeStream(sessionId);
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000);

    it('between turns, a full cycle round never puts the resident engine on a passing mode (#56)', async () => {
      const { EngineResidencyRegistry } = await import('../../services/engineResidencyRegistry.js');
      const sessionId = '56000000-0000-4000-8000-000000000005';
      let current = 'default';
      const engine = { setPermissionMode: vi.fn(async (m: string) => { current = m; }), getPermissionMode: () => current, isLive: () => true };
      const peek = vi.spyOn(EngineResidencyRegistry.prototype, 'peek').mockImplementation((id: string) => (id === sessionId ? engine as never : undefined));
      (projectService as unknown as { updateSessionPermission: unknown }).updateSessionPermission = vi.fn().mockResolvedValue(undefined);
      try {
        await twoViewers(sessionId);
        for (const mode of ['acceptEdits', 'plan', 'auto', 'bypassPermissions']) { cycle(mode); await stepGap(); }
        cycle('default'); // all the way round — back to Ask
        await settle();
        expect(engine.setPermissionMode.mock.calls.map((c) => c[0])).toEqual(['default']);
      } finally {
        peek.mockRestore();
        delete (projectService as unknown as { updateSessionPermission?: unknown }).updateSessionPermission;
      }
    }, 30_000);
  });

  describe('chat:send event handler', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    // RU-15.2 v2 verify24 신규-A: the turn-start event says whose turn it opens.
    it("a person's send opens a turn its user:message marks as not the runner's", async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
      const userMessage = new Promise<{ content: string; runnerTurn?: boolean }>((resolve) => {
        clientSocket.on('user:message', (msg) => resolve(msg));
      });
      clientSocket.emit('chat:send', { content: 'mine', workingDirectory: '/valid/path' });
      expect(await userMessage).toMatchObject({ content: 'mine', runnerTurn: false });
    });

    it('should emit error for invalid workingDirectory (non-existent)', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        sessionId: '7e570000-0000-4000-8000-000000000001',
        content: 'Hello',
        workingDirectory: '/non/existent/path',
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.INVALID_WORKING_DIR);
      expect(error.message).toBe('ws.error.projectPathNotFound');
    });

    it('should emit error for empty workingDirectory', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        sessionId: '7e570000-0000-4000-8000-000000000001',
        content: 'Hello',
        workingDirectory: '',
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.INVALID_WORKING_DIR);
    });

    it('re-delivers the error card a turn ended on to a later join, until the next turn starts', { timeout: 40000 }, async () => {
      const sid = '1a57e000-0000-4000-8000-000000000001';
      // A viewer who comes back to the session (fresh socket = not the dedup path).
      const joinStatus = async (): Promise<Record<string, unknown>> => {
        const viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        try {
          await new Promise<void>((resolve) => viewer.on('connect', () => resolve()));
          const status = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:status', resolve));
          viewer.emit('session:join', sid, 'test-project');
          return await status;
        } finally {
          viewer.disconnect();
        }
      };
      // A finished turn stays "completed, still flushing" (an active join) until its
      // transcript reload settles — poll until the session reads inactive.
      const settledStatus = async (): Promise<Record<string, unknown>> => {
        let status: Record<string, unknown> = {};
        await vi.waitFor(async () => {
          status = await joinStatus();
          expect(status.active).toBe(false);
        }, { timeout: 15000, interval: 200 });
        return status;
      };

      vi.mocked(existsSync).mockReturnValue(false);
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
      const errored = new Promise((resolve) => clientSocket.once('error', resolve));
      clientSocket.emit('chat:send', { sessionId: sid, content: 'Hello', workingDirectory: '/non/existent/path' });
      await errored;

      expect(await settledStatus()).toMatchObject({
        sessionId: sid,
        lastResultError: { subtype: 'error', result: 'ws.error.projectPathNotFound' },
      });

      // The next turn starts → the session no longer stands on that error.
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({ done: true });
      clientSocket.emit('chat:send', { sessionId: sid, content: 'Again', workingDirectory: '/valid/path', resume: true });
      await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalled());
      expect(await settledStatus()).not.toHaveProperty('lastResultError');
    });

    // RU-01.1.1 v2 #16: a turn that ended on its earlier reply while the engine held a
    // taken interjection unanswered tells the person with a turn error card — the
    // interjection is in the record, so nothing is handed back to the input.
    // RU-01.1.1 verify18 신규-B: the card is the turn's own error RESULT, never a
    // turn-killing `error` — the turn-end messages follow it, and an `error` would end
    // the turn on every client first, wiping the dropped-steer list the turn end's
    // "not executed" card reads.
    it('a turn that ends with a taken steer unanswered draws the steerUnanswered card; an error result does not', { timeout: 40000 }, async () => {
      const sid = '1a57e000-0000-4000-8000-000000000016';
      const joinStatus = async (): Promise<Record<string, unknown>> => {
        const viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        try {
          await new Promise<void>((resolve) => viewer.on('connect', () => resolve()));
          const status = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:status', resolve));
          viewer.emit('session:join', sid, 'test-project');
          return await status;
        } finally {
          viewer.disconnect();
        }
      };
      const settledStatus = async (): Promise<Record<string, unknown>> => {
        let status: Record<string, unknown> = {};
        await vi.waitFor(async () => {
          status = await joinStatus();
          expect(status.active).toBe(false);
        }, { timeout: 15000, interval: 200 });
        return status;
      };
      try {
        vi.mocked(existsSync).mockReturnValue(true);
        mockState.unansweredSteers = 1;
        mockState.sendImpl = vi.fn().mockResolvedValue({ done: true, content: 'earlier reply' });
        clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
        const errors: Array<{ code: string; message: string; restoreContent?: string }> = [];
        const results: Array<{ subtype: string; result: string; sessionId?: string }> = [];
        clientSocket.on('error', (e) => errors.push(e));
        clientSocket.on('result:error', (e) => results.push(e));

        clientSocket.emit('chat:send', { sessionId: sid, content: 'Hello', workingDirectory: '/valid/path' });
        expect(await settledStatus()).toMatchObject({
          lastResultError: { subtype: 'error', result: 'ws.error.steerUnanswered' },
        });
        expect(results).toEqual([{ subtype: 'error', result: 'ws.error.steerUnanswered', sessionId: sid }]);
        expect(errors).toEqual([]);

        // The turn's own error result is the turn's card — no second card on top of it.
        errors.length = 0;
        results.length = 0;
        mockState.sendImpl = vi.fn().mockResolvedValue({ done: true, isError: true, content: 'API Error' });
        clientSocket.emit('chat:send', { sessionId: sid, content: 'Again', workingDirectory: '/valid/path', resume: true });
        await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalled());
        const after = await settledStatus();
        expect(errors.filter((e) => e.message === 'ws.error.steerUnanswered')).toEqual([]);
        expect(results.filter((e) => e.result === 'ws.error.steerUnanswered')).toEqual([]);
        expect(after.lastResultError).not.toMatchObject({ result: 'ws.error.steerUnanswered' });
      } finally {
        mockState.unansweredSteers = 0;
      }
    });

    // RU-01.1.1 verify17 신규-A: the turn's dropped steers go out first, the card after
    // them — the order every viewer and a reconnect replay reads the turn's output in.
    it('a turn with a dropped steer and a taken steer unanswered sends steer:dropped before the steerUnanswered card', { timeout: 20000 }, async () => {
      const sid = '1a57e000-0000-4000-8000-000000000017';
      try {
        vi.mocked(existsSync).mockReturnValue(true);
        mockState.unansweredSteers = 1;
        mockState.droppedSteers = [{ id: 'steer-2', content: 'queued one' }];
        mockState.sendImpl = vi.fn().mockResolvedValue({ done: true, content: 'earlier reply' });
        clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
        const order: string[] = [];
        clientSocket.onAny((ev: string, payload: { result?: string }) => {
          if (ev === 'steer:dropped') order.push(ev);
          if (ev === 'result:error' && payload?.result === 'ws.error.steerUnanswered') order.push('card');
        });

        clientSocket.emit('chat:send', { sessionId: sid, content: 'Hello', workingDirectory: '/valid/path' });
        await vi.waitFor(() => expect(order).toHaveLength(2), { timeout: 15000 });
        expect(order).toEqual(['steer:dropped', 'card']);
      } finally {
        mockState.unansweredSteers = 0;
        mockState.droppedSteers = [];
      }
    });

    it('should call ChatService when workingDirectory is valid', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/valid/path',
      });

      // Wait for the handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.lastCtorArgs).toEqual(expect.objectContaining({ workingDirectory: '/valid/path' }));
      expect(mockState.sendImpl).toHaveBeenCalledWith(
        'Hello Claude',
        expect.any(Object),
        expect.any(Object),
        expect.any(Function),
        expect.any(Function),
        undefined, // onGenerationProgress gated off in SDK mode (Story 33.3)
        undefined, // onPhase gated off in SDK mode (Story 36.2)
        undefined, // onScreenFrame gated off in SDK mode (mirror — CLI only)
        undefined, // mirrorThrottleMs unset in SDK-mode tests (effectivePrefs.cliMirrorThrottleMs; Story 37.8 mirror — 9th arg)
        expect.any(Object), // backgroundTracker — per-stream background-task ledger (turn holds until pending tasks settle)
        expect.any(Function), // onPermissionModeChange — agent-initiated mode switches pushed to clients
        undefined, // stopGuard slot — the 46.3 guard retired in Story 55.5 (spawn tool gone)
        expect.any(Function) // humanWaitSource — ISSUE-145 parked human-input wait probe (hold expiry deferral)
      );
    });

    it('should pass resume option when sessionId and resume are provided', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '7e5a0000-0000-4000-8000-000000000001',
        resume: true,
      });

      // Wait for the handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      // chatOptions includes resume and abortController
      expect(mockState.sendImpl).toHaveBeenCalledWith(
        'Continue our work',
        expect.any(Object),
        expect.objectContaining({ resume: '7e5a0000-0000-4000-8000-000000000001', abortController: expect.any(AbortController) }),
        expect.any(Function),
        expect.any(Function),
        undefined, // onGenerationProgress gated off in SDK mode (Story 33.3)
        undefined, // onPhase gated off in SDK mode (Story 36.2)
        undefined, // onScreenFrame gated off in SDK mode (mirror — CLI only)
        undefined, // mirrorThrottleMs unset in SDK-mode tests (effectivePrefs.cliMirrorThrottleMs; Story 37.8 mirror — 9th arg)
        expect.any(Object), // backgroundTracker — per-stream background-task ledger (turn holds until pending tasks settle)
        expect.any(Function), // onPermissionModeChange — agent-initiated mode switches pushed to clients
        undefined, // stopGuard slot — the 46.3 guard retired in Story 55.5 (spawn tool gone)
        expect.any(Function) // humanWaitSource — ISSUE-145 parked human-input wait probe (hold expiry deferral)
      );
    });

    it('corrects resume=false to a resume send when the session JSONL already exists on disk', async () => {
      // History-load-failure guard: a client whose transcript delivery failed
      // renders the empty new-session view and derives resume=false from it.
      // The recorded conversation must still be resumed, not overwritten.
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({});
      mockState.sessionFileExists = true;
      const recordedId = '11111111-2222-3333-4444-555555555555';
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const confirmNoHistory = vi.spyOn(sessionBufferManager, 'confirmNoHistory');

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      try {
        clientSocket.emit('chat:send', {
          content: 'sent from a failed-load empty view',
          workingDirectory: '/valid/path',
          sessionId: recordedId,
          resume: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 100));

        const chatOptions = mockState.sendImpl.mock.calls[0][2];
        expect(chatOptions).toHaveProperty('resume', recordedId);
        expect(chatOptions).not.toHaveProperty('sessionId');
        // Story 66.4 (AC 8 ⑤): a recorded conversation is never answered "no history" — the
        // disk decides, not the client's resume flag.
        expect(confirmNoHistory).not.toHaveBeenCalled();
      } finally {
        mockState.sessionFileExists = false;
        confirmNoHistory.mockRestore();
      }
    });

    it('keeps a recordless sessionId as a creation option (true first send is not corrected)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({});
      const newId = '99999999-8888-7777-6666-555555555555';
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const confirmNoHistory = vi.spyOn(sessionBufferManager, 'confirmNoHistory');

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      try {
        clientSocket.emit('chat:send', {
          content: 'first message of a brand-new session',
          workingDirectory: '/valid/path',
          sessionId: newId,
        });
        await new Promise((resolve) => setTimeout(resolve, 100));

        const chatOptions = mockState.sendImpl.mock.calls[0][2];
        expect(chatOptions).toHaveProperty('sessionId', newId);
        expect(chatOptions).not.toHaveProperty('resume');
        // Story 66.4 (AC 8 ⑤): the disk check found no record — a screen joining the first
        // turn is told "no history" at once instead of waiting.
        expect(confirmNoHistory).toHaveBeenCalledWith(newId);
      } finally {
        confirmNoHistory.mockRestore();
      }
    });

    it('does not correct on a claude index entry without a JSONL (no real record to resume)', async () => {
      // e.g. a stale index row after the JSONL was deleted — resuming would fail
      // in the SDK; only a codex entry (fileless by design) counts as a record.
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({});
      mockState.sessionIndexEntry = { sessionId: 'x', provider: 'claude' };
      const staleId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      try {
        clientSocket.emit('chat:send', {
          content: 'hello',
          workingDirectory: '/valid/path',
          sessionId: staleId,
          resume: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 100));

        const chatOptions = mockState.sendImpl.mock.calls[0][2];
        expect(chatOptions).toHaveProperty('sessionId', staleId);
        expect(chatOptions).not.toHaveProperty('resume');
      } finally {
        mockState.sessionIndexEntry = null;
      }
    });

    it('should pass resumeSessionAt to chatOptions when provided', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Edited message',
        workingDirectory: '/valid/path',
        sessionId: 'b4a40000-0000-4000-8000-000000000001',
        resume: true,
        resumeSessionAt: 'assistant-uuid-123',
        rewindToMessageUuid: 'user-uuid-456',
      });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.sendImpl).toHaveBeenCalledWith(
        'Edited message',
        expect.any(Object),
        expect.objectContaining({
          resume: 'b4a40000-0000-4000-8000-000000000001',
          resumeSessionAt: 'assistant-uuid-123',
          enableFileCheckpointing: true,
          rewindToMessageUuid: 'user-uuid-456',
        }),
        expect.any(Function),
        expect.any(Function),
        undefined, // onGenerationProgress gated off in SDK mode (Story 33.3)
        undefined, // onPhase gated off in SDK mode (Story 36.2)
        undefined, // onScreenFrame gated off in SDK mode (mirror — CLI only)
        undefined, // mirrorThrottleMs unset in SDK-mode tests (effectivePrefs.cliMirrorThrottleMs; Story 37.8 mirror — 9th arg)
        expect.any(Object), // backgroundTracker — per-stream background-task ledger (turn holds until pending tasks settle)
        expect.any(Function), // onPermissionModeChange — agent-initiated mode switches pushed to clients
        undefined, // stopGuard slot — the 46.3 guard retired in Story 55.5 (spawn tool gone)
        expect.any(Function) // humanWaitSource — ISSUE-145 parked human-input wait probe (hold expiry deferral)
      );
    });

    it('should pass forkSession to chatOptions when provided (Story 25.11)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Continue from here',
        workingDirectory: '/valid/path',
        sessionId: '0419e000-0000-4000-8000-000000000001',
        resume: true,
        resumeSessionAt: 'assistant-uuid-123',
        forkSession: true,
      });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.sendImpl).toHaveBeenCalledWith(
        'Continue from here',
        expect.any(Object),
        expect.objectContaining({
          resume: '0419e000-0000-4000-8000-000000000001',
          resumeSessionAt: 'assistant-uuid-123',
          forkSession: true,
          enableFileCheckpointing: true,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined, // onGenerationProgress gated off in SDK mode (Story 33.3)
        undefined, // onPhase gated off in SDK mode (Story 36.2)
        undefined, // onScreenFrame gated off in SDK mode (mirror — CLI only)
        undefined, // mirrorThrottleMs unset in SDK-mode tests (effectivePrefs.cliMirrorThrottleMs; Story 37.8 mirror — 9th arg)
        expect.any(Object), // backgroundTracker — per-stream background-task ledger (turn holds until pending tasks settle)
        expect.any(Function), // onPermissionModeChange — agent-initiated mode switches pushed to clients
        undefined, // stopGuard slot — the 46.3 guard retired in Story 55.5 (spawn tool gone)
        expect.any(Function) // humanWaitSource — ISSUE-145 parked human-input wait probe (hold expiry deferral)
      );
    });

    it('should always include enableFileCheckpointing: true in chatOptions', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Normal message',
        workingDirectory: '/valid/path',
      });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.sendImpl).toHaveBeenCalledWith(
        'Normal message',
        expect.any(Object),
        expect.objectContaining({
          enableFileCheckpointing: true,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined, // onGenerationProgress gated off in SDK mode (Story 33.3)
        undefined, // onPhase gated off in SDK mode (Story 36.2)
        undefined, // onScreenFrame gated off in SDK mode (mirror — CLI only)
        undefined, // mirrorThrottleMs unset in SDK-mode tests (effectivePrefs.cliMirrorThrottleMs; Story 37.8 mirror — 9th arg)
        expect.any(Object), // backgroundTracker — per-stream background-task ledger (turn holds until pending tasks settle)
        expect.any(Function), // onPermissionModeChange — agent-initiated mode switches pushed to clients
        undefined, // stopGuard slot — the 46.3 guard retired in Story 55.5 (spawn tool gone)
        expect.any(Function) // humanWaitSource — ISSUE-145 parked human-input wait probe (hold expiry deferral)
      );
    });
  });

  describe('WebSocket Authentication (Story 2.5)', () => {
    it('should accept connection with authenticated session', async () => {
      // Default mock has authenticated: true
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => {
          expect(clientSocket.connected).toBe(true);
          resolve();
        });
      });
    });
  });

  describe('Story 5.2: permissionMode handling', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should pass permissionMode to ChatService constructor when provided', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/valid/path',
        permissionMode: 'plan',
      });

      // Wait for the handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.lastCtorArgs).toEqual(expect.objectContaining({ workingDirectory: '/valid/path', permissionMode: 'plan' }));
    });

    it('should pass undefined permissionMode when not provided (defaults to default)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/valid/path',
      });

      // Wait for the handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.lastCtorArgs).toEqual(expect.objectContaining({ workingDirectory: '/valid/path' }));
    });

    it('should pass acceptEdits permissionMode to ChatService', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Auto edit',
        workingDirectory: '/valid/path',
        permissionMode: 'acceptEdits',
      });

      // Wait for the handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.lastCtorArgs).toEqual(expect.objectContaining({ workingDirectory: '/valid/path', permissionMode: 'acceptEdits' }));
    });
  });

  describe('Story 5.5: Image validation', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should reject images exceeding 10MB', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      // 10MB = 10 * 1024 * 1024 bytes; base64 length * 0.75 = original bytes
      // So base64 length > 10MB / 0.75 ≈ 14,000,000 chars
      const oversizedBase64 = 'A'.repeat(15_000_000);

      clientSocket.emit('chat:send', {
        content: 'Check this',
        workingDirectory: '/valid/path',
        images: [
          { mimeType: 'image/png', data: oversizedBase64, name: 'large.png' },
        ],
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.imageSizeExceeded');
    });

    it('should reject unsupported MIME types', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Check this',
        workingDirectory: '/valid/path',
        images: [
          { mimeType: 'image/svg+xml', data: 'PHN2Zz4=', name: 'icon.svg' },
        ],
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.unsupportedImageFormat');
    });

    it('should reject more than 5 images', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      const sixImages = Array.from({ length: 6 }, (_, i) => ({
        mimeType: 'image/png',
        data: 'iVBORw0KGgo=',
        name: `img${i}.png`,
      }));

      clientSocket.emit('chat:send', {
        content: 'Check these',
        workingDirectory: '/valid/path',
        images: sixImages,
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.maxImages');
    });
  });

  describe('Story BS-11: PDF attachment validation', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    async function connectClient(): Promise<ClientSocket> {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => {
        socket.on('connect', () => resolve());
      });
      return socket;
    }

    it('rejects PDF exceeding 20MB with pdfSizeExceeded', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      // 21MB raw → base64 length = 21MB / 0.75 ≈ 29.4M chars
      const oversized = 'A'.repeat(29_400_000);
      clientSocket.emit('chat:send', {
        content: 'Read this',
        workingDirectory: '/valid/path',
        images: [{ mimeType: 'application/pdf', data: oversized, name: 'big.pdf' }],
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.pdfSizeExceeded');
    });

    it('accepts a PDF between 10MB and 20MB (PDF cap applies, not the image cap)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      clientSocket = await connectClient();

      // Only track VALIDATION errors — the mocked engine ends the turn without a
      // result which surfaces an unrelated CHAT_ERROR (engineTerminated) later.
      let validationError: { code: string; message: string } | null = null;
      clientSocket.on('error', (error) => {
        if (error.code === ERROR_CODES.VALIDATION_ERROR) validationError = error;
      });
      const userMessagePromise = new Promise<{ images?: Array<{ url: string; mimeType: string; name: string }> }>((resolve) => {
        clientSocket.on('user:message', (msg) => resolve(msg));
      });

      // 12.6MB raw (over the 10MB image cap, under the 20MB PDF cap)
      const midSized = 'A'.repeat(16_800_000);
      clientSocket.emit('chat:send', {
        content: 'Read this',
        workingDirectory: '/valid/path',
        images: [{ mimeType: 'application/pdf', data: midSized, name: 'mid.pdf' }],
      });

      const userMessage = await userMessagePromise;
      expect(validationError).toBeNull();
      // AC 18: the live broadcast carries a URL-less PDF ref (icon + filename render)
      expect(userMessage.images).toEqual([
        { url: '', mimeType: 'application/pdf', name: 'mid.pdf' },
      ]);
    });

    it('rejects when combined attachment size exceeds 20MB (each file within its own cap)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      // PDF 12.6MB + image 9.45MB = 22.05MB total > 20MB cap
      clientSocket.emit('chat:send', {
        content: 'Both attached',
        workingDirectory: '/valid/path',
        images: [
          { mimeType: 'application/pdf', data: 'A'.repeat(16_800_000), name: 'doc.pdf' },
          { mimeType: 'image/png', data: 'B'.repeat(12_600_000), name: 'img.png' },
        ],
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.attachmentsSizeExceeded');
    });

    it('rejects combined size for images alone (no PDF — intended behavior change)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      clientSocket = await connectClient();

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      // 8.55MB x 3 images = 25.65MB total > 20MB cap, each under the 10MB per-image cap
      const image = 'C'.repeat(11_400_000);
      clientSocket.emit('chat:send', {
        content: 'Images only',
        workingDirectory: '/valid/path',
        images: [
          { mimeType: 'image/png', data: image, name: 'a.png' },
          { mimeType: 'image/png', data: image, name: 'b.png' },
          { mimeType: 'image/png', data: image, name: 'c.png' },
        ],
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.attachmentsSizeExceeded');
    });

    it('rejects PDF on a CLI-engine session BEFORE the user:message broadcast (AC 15)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.getEffectiveEngineMode).mockResolvedValueOnce('cli');

      clientSocket = await connectClient();

      let userMessageReceived = false;
      clientSocket.on('user:message', () => { userMessageReceived = true; });
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'PDF on CLI',
        workingDirectory: '/valid/path',
        images: [{ mimeType: 'application/pdf', data: 'JVBERi0=', name: 'doc.pdf' }],
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.message).toBe('ws.error.pdfRequiresSdkEngine');
      // The rejected message must NOT be echoed to the UI
      expect(userMessageReceived).toBe(false);
    });

    it('still accepts image-only attachments on a CLI-engine session', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.getEffectiveEngineMode).mockResolvedValueOnce('cli');

      clientSocket = await connectClient();

      // Only track VALIDATION errors — see the note in the SDK PDF pass-through test.
      let validationError: { code: string; message: string } | null = null;
      clientSocket.on('error', (error) => {
        if (error.code === ERROR_CODES.VALIDATION_ERROR) validationError = error;
      });
      const userMessagePromise = new Promise<{ images?: Array<{ url: string }> }>((resolve) => {
        clientSocket.on('user:message', (msg) => resolve(msg));
      });

      clientSocket.emit('chat:send', {
        content: 'Image on CLI',
        workingDirectory: '/valid/path',
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'ok.png' }],
      });

      const userMessage = await userMessagePromise;
      expect(validationError).toBeNull();
      expect(userMessage.images).toHaveLength(1);
      expect(userMessage.images![0].url).not.toBe('');
    });
  });

  // Story BS-16 v2 (disk save, owner pivot 2026-07-28): text/code attachments are
  // written as real files under the project's .hammoc/uploads/ and the engine gets a
  // path instruction instead of inline content. This is the project's first path that
  // turns a CLIENT-SUPPLIED FILENAME into a filesystem write, so the containment
  // invariant ("the write target is inside uploads/, always") is what these tests
  // exist to hold down across future refactors.
  describe('Story BS-16: text/code attachment disk persistence', () => {
    const WORKING_DIR = '/valid/path';
    const UPLOADS_DIR = path.join(WORKING_DIR, '.hammoc', 'uploads');
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    const textAttachment = (name: string, body = 'hello') => ({
      mimeType: 'text/plain',
      data: b64(body),
      name,
    });

    // Stateful fs stand-in: existsSync AND readFileSync answer from the set of
    // files "already on disk", so both the -N collision loop and the ISSUE-120
    // content-dedupe probe behave exactly as they do against a real filesystem
    // (the second same-named attachment sees — and can read — the first one's
    // write). Unknown paths keep the file-wide readFileSync default ('', i.e.
    // "no conversation recorded") so the resume-guard semantics are untouched.
    let written: Map<string, string>;

    beforeEach(() => {
      vi.clearAllMocks();
      written = new Map();
      vi.mocked(existsSync).mockImplementation(
        (p) => String(p) === WORKING_DIR || written.has(String(p))
      );
      vi.mocked(writeFileSync).mockImplementation((p, data) => {
        written.set(String(p), Buffer.from(data as Uint8Array).toString('utf8'));
      });
      vi.mocked(readFileSync).mockImplementation(((p: unknown) => {
        const body = written.get(String(p));
        return body === undefined ? '' : Buffer.from(body, 'utf8');
      }) as unknown as typeof readFileSync);
    });

    afterEach(() => {
      // Restore the file-wide defaults — clearAllMocks keeps implementations, so a
      // leaked stateful existsSync would silently reshape later suites.
      vi.mocked(existsSync).mockReset();
      vi.mocked(writeFileSync).mockReset();
      // readFileSync's file-wide default is '' (see the fs mock factory), not a
      // bare reset — re-apply it so the resume-guard tests keep their footing.
      vi.mocked(readFileSync).mockReset();
      vi.mocked(readFileSync).mockReturnValue('');
    });

    async function connectClient(): Promise<ClientSocket> {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => {
        socket.on('connect', () => resolve());
      });
      return socket;
    }

    function waitForUserMessage(socket: ClientSocket) {
      return new Promise<{ content: string; images?: Array<{ url: string; mimeType: string; name: string }> }>(
        (resolve) => socket.on('user:message', (msg) => resolve(msg))
      );
    }

    function expectInsideUploads(target: string) {
      // Two independent statements of the same invariant: the file sits directly in
      // uploads/ (no nesting), and the resolved absolute path cannot walk out of it.
      expect(path.dirname(target)).toBe(UPLOADS_DIR);
      expect(path.resolve(target).startsWith(path.resolve(UPLOADS_DIR) + path.sep)).toBe(true);
    }

    it('confines traversal and absolute-path filenames to .hammoc/uploads', async () => {
      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      const hostile = [
        '../../evil.txt',
        '..\\..\\evil.txt',
        '/etc/passwd',
        'C:\\Windows\\System32\\drivers\\etc\\hosts',
        'line\nbreak.txt',
      ];
      clientSocket.emit('chat:send', {
        content: 'hostile filenames',
        workingDirectory: WORKING_DIR,
        // Distinct bodies on purpose: the two traversal payloads sanitize to the
        // same 'evil.txt' and identical bodies would dedupe into one file
        // (ISSUE-120). This test pins containment, so keep all five writes alive.
        images: hostile.map((name, i) => textAttachment(name, `hostile body ${i}`)),
      });

      await userMessagePromise;

      const targets = [...written.keys()];
      expect(targets).toHaveLength(hostile.length);
      targets.forEach(expectInsideUploads);
      // The traversal payloads keep only their leaf name
      expect(targets.map((p) => path.basename(p))).toEqual(
        expect.arrayContaining(['evil.txt', 'passwd', 'hosts'])
      );
      // Control characters are replaced, never carried into the filename
      expect(targets.some((p) => p.includes('\n'))).toBe(false);
    });

    it('rewrites dot-only and empty filenames instead of landing on uploads/ itself (SEC-001)', async () => {
      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'dot names',
        workingDirectory: WORKING_DIR,
        // Distinct bodies on purpose: all three degenerate names sanitize into the
        // same 'attachment.txt' family, and identical bodies would now dedupe into
        // ONE file (ISSUE-120). What this test pins is the collision loop keeping
        // renamed dot-files off the uploads dir itself, so keep the loop in play.
        images: [
          textAttachment('.', 'dot'),
          textAttachment('..', 'dotdot'),
          textAttachment('', 'empty'),
          textAttachment('~/.bashrc'),
        ],
      });

      await userMessagePromise;

      const targets = [...written.keys()];
      targets.forEach(expectInsideUploads);
      // '.' and '..' must not resolve onto the uploads dir or its parent
      expect(targets).not.toContain(path.join(UPLOADS_DIR, '.'));
      expect(targets).not.toContain(path.join(UPLOADS_DIR, '..'));
      expect(targets.map((p) => path.basename(p))).toEqual([
        'attachment.txt',
        'attachment-1.txt',
        'attachment-2.txt',
        '.bashrc',
      ]);
    });

    it('appends a -N suffix rather than overwriting a same-named attachment', async () => {
      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'same name twice',
        workingDirectory: WORKING_DIR,
        images: [
          textAttachment('notes.md', 'first body'),
          textAttachment('notes.md', 'second body'),
        ],
      });

      await userMessagePromise;

      expect([...written.keys()]).toEqual([
        path.join(UPLOADS_DIR, 'notes.md'),
        path.join(UPLOADS_DIR, 'notes-1.md'),
      ]);
      // Neither write clobbered the other
      expect(written.get(path.join(UPLOADS_DIR, 'notes.md'))).toBe('first body');
      expect(written.get(path.join(UPLOADS_DIR, 'notes-1.md'))).toBe('second body');
    });

    // ISSUE-120 (owner-approved dedupe, 2026-08-02): same name + same bytes reuses
    // the file already holding that content instead of minting another -N copy.
    // The -N suffix keeps its anti-clobber role for same-name-DIFFERENT-content
    // (the test above), so these two behaviors are pinned side by side.
    it('[ISSUE-120] reuses the existing file when the same content is re-sent under the same name', async () => {
      clientSocket = await connectClient();

      const sendAndWait = () => {
        const p = waitForUserMessage(clientSocket);
        clientSocket.emit('chat:send', {
          content: 'same file again',
          workingDirectory: WORKING_DIR,
          images: [textAttachment('notes.md', 'identical body')],
        });
        return p;
      };

      await sendAndWait();
      await sendAndWait();
      await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalledTimes(2));

      // One file on disk, one physical write — the second send pointed at the
      // first send's file instead of writing notes-1.md next to it.
      expect([...written.keys()]).toEqual([path.join(UPLOADS_DIR, 'notes.md')]);
      expect(vi.mocked(writeFileSync)).toHaveBeenCalledTimes(1);

      // Both engine prompts reference the SAME path; no -1 variant ever appears.
      const prompts = mockState.sendImpl.mock.calls.map((c) => c[0] as string);
      expect(prompts[0]).toContain(path.join(UPLOADS_DIR, 'notes.md'));
      expect(prompts[1]).toContain(path.join(UPLOADS_DIR, 'notes.md'));
      expect(prompts[1]).not.toContain('notes-1');
    });

    it('[ISSUE-120] dedupes inside a single send too — the same file attached twice lands once', async () => {
      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'attached twice',
        workingDirectory: WORKING_DIR,
        images: [
          textAttachment('dup.txt', 'same bytes'),
          textAttachment('dup.txt', 'same bytes'),
        ],
      });

      const userMessage = await userMessagePromise;
      await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalled());

      expect([...written.keys()]).toEqual([path.join(UPLOADS_DIR, 'dup.txt')]);
      expect(vi.mocked(writeFileSync)).toHaveBeenCalledTimes(1);
      // Both chips survive (two attachments were shown to the user), and the note
      // lists the shared path once per attachment so replay re-derives BOTH chips.
      expect(userMessage.images).toHaveLength(2);
      const enginePrompt = mockState.sendImpl.mock.calls[0][0] as string;
      expect(parseTextAttachmentNote(enginePrompt)?.paths).toEqual([
        path.join(UPLOADS_DIR, 'dup.txt'),
        path.join(UPLOADS_DIR, 'dup.txt'),
      ]);
    });

    it('[ISSUE-120] scans the whole -N family for a content match, not just the head name', async () => {
      // Pre-seed the fake disk with an existing family: notes.md holds OLD
      // content, notes-1.md holds the content about to be re-sent. The probe must
      // walk past the non-matching head and reuse notes-1.md instead of minting
      // notes-2.md.
      written.set(path.join(UPLOADS_DIR, 'notes.md'), 'old content');
      written.set(path.join(UPLOADS_DIR, 'notes-1.md'), 'resent content');

      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'resend the -1 variant',
        workingDirectory: WORKING_DIR,
        images: [textAttachment('notes.md', 'resent content')],
      });

      await userMessagePromise;
      await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalled());

      // Nothing new written; the engine is pointed at the -1 file that already
      // holds these bytes.
      expect(vi.mocked(writeFileSync)).not.toHaveBeenCalled();
      expect([...written.keys()]).toEqual([
        path.join(UPLOADS_DIR, 'notes.md'),
        path.join(UPLOADS_DIR, 'notes-1.md'),
      ]);
      const enginePrompt = mockState.sendImpl.mock.calls[0][0] as string;
      expect(parseTextAttachmentNote(enginePrompt)?.paths).toEqual([
        path.join(UPLOADS_DIR, 'notes-1.md'),
      ]);
    });

    it('hands the engine the saved path and peels text out of the attachment array (images survive)', async () => {
      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'Review this',
        workingDirectory: WORKING_DIR,
        images: [
          { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' },
          textAttachment('main.c', 'int main(void) { return 0; }'),
        ],
      });

      const userMessage = await userMessagePromise;
      await new Promise((resolve) => setTimeout(resolve, 100));

      const savedPath = path.join(UPLOADS_DIR, 'main.c');
      expect([...written.keys()]).toEqual([savedPath]);

      // The prompt the engine receives carries the absolute path, not the content
      const [engineContent, , chatOptions] = vi.mocked(mockState.sendImpl).mock.calls[0] as [
        string,
        unknown,
        { images?: Array<{ mimeType: string; name: string }> },
      ];
      expect(engineContent).toContain('Review this');
      expect(engineContent).toContain(savedPath);
      expect(engineContent).not.toContain('int main(void)');

      // Only the image is still an inline attachment for the engine
      expect(chatOptions.images).toEqual([
        expect.objectContaining({ mimeType: 'image/png', name: 'shot.png' }),
      ]);

      // Both chips render live: image by URL, text as a URL-less name-only ref
      expect(userMessage.images).toEqual([
        expect.objectContaining({ mimeType: 'image/png', name: 'shot.png', url: expect.stringContaining('/api/mock/images/') }),
        { url: '', mimeType: 'text/plain', name: 'main.c' },
      ]);
    });

    it('drops the whole send with a localized error when the write fails — before any broadcast', async () => {
      clientSocket = await connectClient();
      vi.mocked(writeFileSync).mockImplementation(() => {
        throw new Error('EACCES: permission denied');
      });

      let userMessageReceived = false;
      clientSocket.on('user:message', () => { userMessageReceived = true; });
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'this must not be echoed',
        workingDirectory: WORKING_DIR,
        images: [textAttachment('notes.txt')],
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      // Translated through the locale files — no inline English defaultValue (I18N-001)
      expect(error.message).toBe('ws.error.textAttachmentSaveFailed');
      expect(userMessageReceived).toBe(false);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('accepts text attachments on a CLI-engine session (v2 is engine-agnostic)', async () => {
      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.getEffectiveEngineMode).mockResolvedValueOnce('cli');
      clientSocket = await connectClient();

      let validationError: { code: string; message: string } | null = null;
      clientSocket.on('error', (error) => {
        if (error.code === ERROR_CODES.VALIDATION_ERROR) validationError = error;
      });
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'text on CLI',
        workingDirectory: WORKING_DIR,
        images: [textAttachment('script.sh', 'echo hi')],
      });

      const userMessage = await userMessagePromise;
      expect(validationError).toBeNull();
      expect([...written.keys()]).toEqual([path.join(UPLOADS_DIR, 'script.sh')]);
      expect(userMessage.images).toEqual([{ url: '', mimeType: 'text/plain', name: 'script.sh' }]);
    });

    // UX-001 resolved (owner call, 2026-07-28): the path instruction is ENGINE-ONLY.
    // The broadcast/bookkeeping copy stays the user's literal prompt — the attachment
    // is already surfaced as a chip, and `content` also feeds the fork history and the
    // session-list preview, so leaking the absolute path there was pure noise. The two
    // halves are asserted together on purpose: dropping the note entirely would satisfy
    // a bubble-only assertion while silently breaking the model's access to the file.
    it('[UX-001] keeps the path instruction out of the user bubble but gives it to the engine', async () => {
      clientSocket = await connectClient();
      const userMessagePromise = waitForUserMessage(clientSocket);

      clientSocket.emit('chat:send', {
        content: 'look at this',
        workingDirectory: WORKING_DIR,
        images: [textAttachment('readme.md')],
      });

      const userMessage = await userMessagePromise;
      // Display copy: byte-identical to what the user typed
      expect(userMessage.content).toBe('look at this');
      expect(userMessage.content).not.toContain(UPLOADS_DIR);
      // Chip still carries the attachment identity
      expect(userMessage.images).toEqual([{ url: '', mimeType: 'text/plain', name: 'readme.md' }]);

      // Engine copy: user text + the saved-file path instruction
      await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalled());
      const enginePrompt = mockState.sendImpl.mock.calls[0][0] as string;
      expect(enginePrompt).toContain('look at this');
      expect(enginePrompt).toContain(path.join(UPLOADS_DIR, 'readme.md'));
      expect(enginePrompt).toContain('Read tool');

      // The engine copy is what the SDK writes into the transcript, so history
      // replay has to be able to take it apart again (UX-001). Asserting the
      // shared parser reverses THIS string — not a hand-written sample — is what
      // stops the send side from drifting away from the replay side: reword the
      // note here only, and the round trip stops yielding the user's own text.
      expect(parseTextAttachmentNote(enginePrompt)).toEqual({
        text: 'look at this',
        paths: [path.join(UPLOADS_DIR, 'readme.md')],
      });
    });
  });

  describe('Story 4.6: Error Handling', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should pass abortController in chatOptions', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockResolvedValue({});

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/valid/path',
      });

      // Wait for the handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockState.sendImpl).toHaveBeenCalledWith(
        'Hello Claude',
        expect.any(Object),
        expect.objectContaining({
          abortController: expect.any(AbortController),
        }),
        expect.any(Function),
        expect.any(Function),
        undefined, // onGenerationProgress gated off in SDK mode (Story 33.3)
        undefined, // onPhase gated off in SDK mode (Story 36.2)
        undefined, // onScreenFrame gated off in SDK mode (mirror — CLI only)
        undefined, // mirrorThrottleMs unset in SDK-mode tests (effectivePrefs.cliMirrorThrottleMs; Story 37.8 mirror — 9th arg)
        expect.any(Object), // backgroundTracker — per-stream background-task ledger (turn holds until pending tasks settle)
        expect.any(Function), // onPermissionModeChange — agent-initiated mode switches pushed to clients
        undefined, // stopGuard slot — the 46.3 guard retired in Story 55.5 (spawn tool gone)
        expect.any(Function) // humanWaitSource — ISSUE-145 parked human-input wait probe (hold expiry deferral)
      );
    });

    it('should retry without resume when resume fails, then emit CHAT_ERROR if retry also fails', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockRejectedValue(
        new Error('Session not found: 0bad0000-0000-4000-8000-000000000001')
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '0bad0000-0000-4000-8000-000000000001',
        resume: true,
      });

      const error = await errorPromise;

      // Resume fails → retries without resume → also fails → CHAT_ERROR
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      // sendImpl should be called twice: once with resume, once without
      expect(mockState.sendImpl).toHaveBeenCalledTimes(2);
      // First call should have resume option, second should have sessionId without resume
      const firstCallOptions = mockState.sendImpl.mock.calls[0][2];
      const secondCallOptions = mockState.sendImpl.mock.calls[1][2];
      expect(firstCallOptions).toHaveProperty('resume', '0bad0000-0000-4000-8000-000000000001');
      expect(secondCallOptions).not.toHaveProperty('resume');
      expect(secondCallOptions).toHaveProperty('sessionId', '0bad0000-0000-4000-8000-000000000001');
    });

    it('should NOT retry for rate-limit/auth/network errors during resume', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockRejectedValue(
        new Error('Network connection failed')
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '600d0000-0000-4000-8000-000000000001',
        resume: true,
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      // Network errors should NOT trigger retry — only called once
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
    });

    it('should NOT retry for rate-limit errors during resume', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockRejectedValue(
        new Error('Rate limit exceeded, too many requests')
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '600d0000-0000-4000-8000-000000000001',
        resume: true,
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      // Rate limit errors should NOT trigger retry
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
    });

    it('should NOT retry for authentication errors during resume', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      mockState.sendImpl = vi.fn().mockRejectedValue(
        new Error('Authentication failed: unauthorized')
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '600d0000-0000-4000-8000-000000000001',
        resume: true,
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
    });

    it('should NOT retry when onSessionInit has already fired (hasEmittedOutput guard)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      // First call: invoke onSessionInit callback (simulating output started), then reject
      mockState.sendImpl = vi.fn().mockImplementation(
        (_content: string, callbacks: { onSessionInit?: (sid: string, meta: unknown) => void }) => {
          // Simulate SDK firing onSessionInit before the error
          callbacks.onSessionInit?.('test-session-id', { model: 'test' });
          return Promise.reject(new Error('Some session error after output started'));
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '600d0000-0000-4000-8000-000000000001',
        resume: true,
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      // Should NOT retry because output was already emitted
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
    });

    it('should emit CHAT_ERROR when SDK throws error', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockRejectedValue(
        new Error('SDK internal error')
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
    });

    it('should emit TIMEOUT_ERROR when chat response times out', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      // Import AbortedError for simulation
      const { AbortedError } = await import('../../utils/errors.js');


      // Simulate a GENUINE inactivity timeout: the handler's timer aborts the controller with reason
      // 'timeout', then the SDK throws AbortedError. (Only reason==='timeout' maps to the timeout
      // message now — a bare AbortedError with no reason surfaces its real message, not "timeout".)
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_content: string, _callbacks: unknown, options: { abortController?: AbortController }) => {
          options.abortController?.abort('timeout');
          throw new AbortedError();
        },
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      const error = await errorPromise;

      expect(error.code).toBe(ERROR_CODES.TIMEOUT_ERROR);
      expect(error.message).toBe('ws.error.timeout');
    });

    it('should call abortController.abort() when timeout occurs', async () => {
      vi.mocked(existsSync).mockReturnValue(true);



      // Track if abortController was passed and its state
      let capturedAbortController: AbortController | null = null;

      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, _callbacks: unknown, options: { abortController?: AbortController }) => {
          capturedAbortController = options.abortController || null;
          // Simulate long-running operation that checks abort signal
          return new Promise((resolve, reject) => {
            if (capturedAbortController) {
              capturedAbortController.signal.addEventListener('abort', () => {
                reject(new Error('Aborted'));
              });
            }
            // Don't resolve - let timeout trigger
          });
        }
      );


      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      // Wait for handler to start processing
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify abortController was passed
      expect(capturedAbortController).toBeInstanceOf(AbortController);
    });

    it('should use CHAT_TIMEOUT_MS from config for timeout value', async () => {
      // This test verifies that config.chat.timeoutMs is used
      // The mock config sets it to 300000 (5 minutes)
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockResolvedValue({});


      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      // Wait for handler to process
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify ChatService was called (timeout didn't trigger immediately)
      // This implicitly tests that config.chat.timeoutMs (300000ms) is being used
      // If timeout was 0 or very small, the call would abort immediately
      expect(mockState.sendImpl).toHaveBeenCalled();
    });
  });

  describe('Story 35.1: inactivity timer pause/resume during input wait', () => {
    // The chat inactivity timer is a setTimeout/clearTimeout pair. We fake ONLY those
    // so it becomes deterministically advanceable, while socket.io I/O (setImmediate,
    // ping setInterval, Date, microtasks) stays real — letting chat:send / permission
    // events still flow over the live socket. We connect first (real timers), then
    // switch to fake timers right before chat:send so the handler's own timer is faked.
    const TIMEOUT_MS = 300000; // mirrors mocked config.chat.timeoutMs

    // canUseTool as the handler passes it to the engine (4th arg of sendMessageWithCallbacks).
    type TestCanUseTool = (
      tool: string,
      input: Record<string, unknown>,
      opts: { toolUseID?: string; signal?: AbortSignal; title?: string },
    ) => Promise<{ behavior: string; updatedInput?: unknown }>;

    afterEach(() => {
      vi.useRealTimers();
    });

    // Drive real macrotasks (setImmediate is NOT faked) until `predicate` holds, so
    // socket delivery + the handler's mocked-async chain progress even though the
    // chat timer's setTimeout is frozen.
    const flushUntil = async (predicate: () => boolean, maxTicks = 300): Promise<void> => {
      for (let i = 0; i < maxTicks && !predicate(); i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };

    const connect = async (): Promise<void> => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
    };

    it('pauses the timer while awaiting permission — no abort past the timeout (AC1)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      let captured: AbortController | null = null;
      let enteredWait = false;
      let releaseSend!: () => void;
      const sendHeld = new Promise<void>((r) => { releaseSend = r; });

      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: { abortController?: AbortController }, canUseTool: TestCanUseTool) => {
          captured = options.abortController ?? null;
          // Entering the wait synchronously pauses the timer before the await yields.
          void canUseTool('Bash', { command: 'ls' }, { toolUseID: 'perm-1', signal: options.abortController?.signal });
          enteredWait = true;
          await sendHeld; // keep the SDK call open so the paused state persists
          return {};
        },
      );

      await connect();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clientSocket.emit('chat:send', { content: 'Hi', workingDirectory: '/valid/path' });
      await flushUntil(() => enteredWait);

      // Timer was cleared on wait-entry. Advancing well past the timeout must NOT abort.
      vi.advanceTimersByTime(TIMEOUT_MS * 3);
      expect(captured).toBeInstanceOf(AbortController);
      expect(captured!.signal.aborted).toBe(false);

      releaseSend();
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it('resumes the timer after the user responds — aborts on later inactivity (AC2)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      let captured: AbortController | null = null;
      let enteredWait = false;
      let resolved = false;
      let releaseSend!: () => void;
      const sendHeld = new Promise<void>((r) => { releaseSend = r; });

      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: { abortController?: AbortController }, canUseTool: TestCanUseTool) => {
          captured = options.abortController ?? null;
          // .then fires AFTER canUseTool's finally re-armed the timer.
          void canUseTool('Bash', { command: 'ls' }, { toolUseID: 'perm-2', signal: options.abortController?.signal })
            .then(() => { resolved = true; });
          enteredWait = true;
          await sendHeld; // keep the SDK call open so the re-armed timer can fire
          return {};
        },
      );

      await connect();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clientSocket.emit('chat:send', { content: 'Hi', workingDirectory: '/valid/path' });
      await flushUntil(() => enteredWait);

      // Respond — the finally clears the pause and re-arms the timer.
      clientSocket.emit('permission:respond', { requestId: 'perm-2', approved: true, interactionType: 'permission' });
      await flushUntil(() => resolved);

      // Re-armed but not yet elapsed → not aborted.
      expect(captured!.signal.aborted).toBe(false);
      // Elapse the resumed timer with no further activity → hang detection fires.
      vi.advanceTimersByTime(TIMEOUT_MS + 1000);
      expect(captured!.signal.aborted).toBe(true);
      expect(captured!.signal.reason).toBe('timeout');

      releaseSend();
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it('still fires during generation when no wait is entered — hang detection intact (AC4)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      let captured: AbortController | null = null;
      let started = false;
      let releaseSend!: () => void;
      const sendHeld = new Promise<void>((r) => { releaseSend = r; });

      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: { abortController?: AbortController }) => {
          captured = options.abortController ?? null;
          started = true;
          await sendHeld; // a generation that produces no activity (hang)
          return {};
        },
      );

      await connect();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clientSocket.emit('chat:send', { content: 'Hi', workingDirectory: '/valid/path' });
      await flushUntil(() => started);

      // No wait entered → the initial timer is live. Elapsing it aborts (hang).
      vi.advanceTimersByTime(TIMEOUT_MS + 1000);
      expect(captured!.signal.aborted).toBe(true);
      expect(captured!.signal.reason).toBe('timeout');

      releaseSend();
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it('does not pause for auto-approved tools (ExitPlanMode in bypass) — timer still fires', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.permissionMode = 'bypassPermissions';
      let captured: AbortController | null = null;
      let autoApproved = false;
      let releaseSend!: () => void;
      const sendHeld = new Promise<void>((r) => { releaseSend = r; });

      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: { abortController?: AbortController }, canUseTool: TestCanUseTool) => {
          captured = options.abortController ?? null;
          const result = await canUseTool('ExitPlanMode', {}, { toolUseID: 'perm-4', signal: options.abortController?.signal });
          autoApproved = result?.behavior === 'allow';
          await sendHeld;
          return {};
        },
      );

      await connect();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      clientSocket.emit('chat:send', { content: 'Hi', workingDirectory: '/valid/path' });
      await flushUntil(() => autoApproved);

      // Auto-approve returned immediately without entering the wait → timer never paused.
      expect(autoApproved).toBe(true);
      vi.advanceTimersByTime(TIMEOUT_MS + 1000);
      expect(captured!.signal.aborted).toBe(true);
      expect(captured!.signal.reason).toBe('timeout');

      releaseSend();
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it('refuses to spawn a CLI-engine turn and says why (ISSUE-132)', async () => {
      // CLI transmission mode is blocked at the spawn path. A request that still
      // resolves to 'cli' (hand-edited settings that bypassed the read-time
      // coercion, a direct API call) must NOT be silently served by the SDK
      // engine — the turn fails with the block reason so the caller learns it
      // did not get the engine it asked for.
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(projectService.getEffectiveEngineMode).mockResolvedValueOnce('cli');
      mockState.sendImpl = vi.fn();

      await connect();
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });
      clientSocket.emit('chat:send', { content: 'Hi', workingDirectory: '/valid/path' });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      expect(error.message).toContain('ISSUE-132');
      // No engine was constructed, so no turn ever started.
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });
  });

  describe('Story BS-25: parked human-input wait — reconnect restore contract', () => {
    // ISSUE-145 follow-up. A turn held open for background work (tracker-hold) parks an
    // AskUserQuestion / tool approval, then every socket drops (tab closed, phone locked).
    // The only ways back to that question are the list badge and the join-time replay —
    // these tests pin both, plus the respond round trip from the NEW socket.
    type TestCanUseTool = (
      tool: string,
      input: Record<string, unknown>,
      opts: { toolUseID?: string; signal?: AbortSignal },
    ) => Promise<{ behavior: string; updatedInput?: unknown; message?: string }>;
    type HeldTurnCallbacks = {
      onBackgroundState?: (state: { waiting: boolean; pendingCount: number; waitingElapsedMs?: number }) => void;
      onTaskNotification?: (data: { taskId: string; toolUseId?: string; status: string; summary?: string }) => void;
    };
    type BufferedEvent = { event: string; data: Record<string, unknown> };
    type ReceivedEvent = { ev: string; payload: Record<string, unknown> };

    const SESSION = '5b2e0c1a-25aa-4b25-8c25-000000000025';
    const QUESTION_INPUT = {
      questions: [{ question: 'Which suite next?', header: 'Suite', multiSelect: false, options: [{ label: 'Server' }, { label: 'Client' }] }],
    };

    let observer: ClientSocket | undefined;
    let rejoined: ClientSocket | undefined;
    let releaseTurn: (() => void) | undefined;

    beforeEach(() => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(projectService.findProjectByPath).mockResolvedValue({ projectSlug: 'test-project' } as never);
    });

    afterEach(async () => {
      if (observer?.connected) observer.disconnect();
      if (rejoined?.connected) rejoined.disconnect();
      releaseTurn?.();
      observer = rejoined = releaseTurn = undefined;
      await new Promise((r) => setTimeout(r, 20));
    });

    const connectNew = async (): Promise<ClientSocket> => {
      const sock = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => sock.on('connect', () => resolve()));
      return sock;
    };

    const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    /**
     * Start a turn that sits in a background hold and parks `tool` on canUseTool,
     * with a project-room observer (a list tab) watching the question badge.
     * Background work keeps reporting after the park. Then the only chat socket
     * drops — the stream has zero sockets while the request stays parked.
     */
    async function parkThenDropAllSockets(tool: string, input: Record<string, unknown>, toolUseID: string) {
      observer = await connectNew();
      const questionChanges: Array<{ sessionId: string; hasPendingQuestion: boolean }> = [];
      observer.on('session:question-change', (d) => questionChanges.push(d));
      observer.emit('project:join', 'test-project');

      let settledWith: Awaited<ReturnType<TestCanUseTool>> | undefined;
      let humanWaitSource: (() => boolean) | undefined;
      let parked = false;
      mockState.sendImpl = vi.fn().mockImplementation(async (...args: unknown[]) => {
        const callbacks = args[1] as HeldTurnCallbacks;
        const options = args[2] as { abortController?: AbortController };
        const canUseTool = args[3] as TestCanUseTool;
        humanWaitSource = args[12] as () => boolean;
        // Main answer done, a background task still in flight → the turn is held.
        // RU-03.1 v2 #32: the wait has run 12s (e.g. re-raised after a follow-up).
        callbacks.onBackgroundState?.({ waiting: true, pendingCount: 1, waitingElapsedMs: 12_000 });
        // Let the session→project mapping land so the badge event has a room to reach.
        await new Promise((r) => setTimeout(r, 30));
        void canUseTool(tool, input, { toolUseID, signal: options.abortController?.signal })
          .then((r) => { settledWith = r; });
        parked = true;
        // The background work keeps reporting while the request is parked.
        callbacks.onTaskNotification?.({ taskId: 'bg-1', toolUseId: 'bg-tool-1', status: 'completed', summary: 'sleep done' });
        await new Promise<void>((r) => { releaseTurn = r; });
        return {};
      });

      clientSocket = await connectNew();
      clientSocket.emit('chat:send', { sessionId: SESSION, content: 'run the suite in background, then ask', workingDirectory: '/valid/path' });
      await waitUntil(() => parked);

      clientSocket.disconnect();
      await new Promise((r) => setTimeout(r, 50)); // server-side disconnect handling

      return {
        questionChanges,
        humanWaitSource: () => humanWaitSource!(),
        settledWith: () => settledWith,
      };
    }

    /** A fresh socket joins the session; returns every event it received, in order. */
    async function rejoin(): Promise<ReceivedEvent[]> {
      rejoined = await connectNew();
      const received: ReceivedEvent[] = [];
      rejoined.onAny((ev: string, payload: Record<string, unknown>) => received.push({ ev, payload }));
      rejoined.emit('session:join', SESSION, 'test-project');
      await waitUntil(() => received.some((e) => e.ev === 'stream:buffer-replay'));
      return received;
    }

    function expectJoinReplaysParkedRequest(received: ReceivedEvent[], requestId: string): void {
      const names = received.map((e) => e.ev);
      const statusIdx = names.indexOf('stream:status');
      const replayIdx = names.indexOf('stream:buffer-replay');
      const historyIdx = names.indexOf('stream:history');
      expect(statusIdx).toBeGreaterThanOrEqual(0);
      expect(statusIdx).toBeLessThan(replayIdx);
      // Story 66.4 (AC 8): the history goes ahead of the status, or the status says it is
      // pending and the history follows.
      if (historyIdx > statusIdx) expect(received[statusIdx].payload.historyPending).toBe(true);
      expect(received[statusIdx].payload).toMatchObject({ active: true, sessionId: SESSION });

      const events = received[replayIdx].payload.events as BufferedEvent[];
      const order = events.map((e) => e.event);
      const requestIdx = events.findIndex((e) => e.event === 'permission:request' && e.data.id === requestId);
      expect(requestIdx).toBeGreaterThanOrEqual(0);
      // Not settled yet → no resolution in the replay that would retire the card.
      expect(events.some((e) => e.event === 'permission:resolved' && e.data.requestId === requestId)).toBe(false);
      // The hold's background traffic rides the same replay, around the parked request.
      expect(order.indexOf('background:waiting')).toBeLessThan(requestIdx);
      // RU-03.1 v2 #32: the frame keeps the wait's server-measured elapsed time, so a
      // replaying screen dates the wait's start instead of restarting it at this frame.
      expect(events.find((e) => e.event === 'background:waiting')?.data).toMatchObject({ waiting: true, pendingCount: 1, waitingElapsedMs: 12_000 });
      expect(order.lastIndexOf('system:task-notification')).toBeGreaterThan(requestIdx);
    }

    it("replays a question parked with no socket to the next joiner and settles it with the user's answer (AC1, AC2, AC3)", async () => {
      const park = await parkThenDropAllSockets('AskUserQuestion', QUESTION_INPUT, 'ask-bs25');
      await waitUntil(() => park.questionChanges.length > 0);
      expect(park.questionChanges).toEqual([expect.objectContaining({ sessionId: SESSION, hasPendingQuestion: true })]);

      // Zero sockets on the session: still parked, the list probe sees it (AC3's
      // server half), and the hold-expiry probe from 1903abe1 reports a human wait.
      expect(sessionHasPendingQuestion(SESSION)).toBe(true);
      expect(park.humanWaitSource()).toBe(true);

      const received = await rejoin();
      expectJoinReplaysParkedRequest(received, 'ask-bs25');

      rejoined!.emit('permission:respond', { requestId: 'ask-bs25', approved: true, interactionType: 'question', response: 'Client' });
      await waitUntil(() => park.settledWith() !== undefined);

      expect(park.settledWith()).toEqual({
        behavior: 'allow',
        updatedInput: { questions: QUESTION_INPUT.questions, answers: { 'Which suite next?': 'Client' } },
      });
      await waitUntil(() => park.questionChanges.length > 1);
      await new Promise((r) => setTimeout(r, 30));
      // Badge cleared exactly once; nothing left for the hold expiry to defer on.
      expect(park.questionChanges.map((c) => c.hasPendingQuestion)).toEqual([true, false]);
      expect(sessionHasPendingQuestion(SESSION)).toBe(false);
      expect(park.humanWaitSource()).toBe(false);
    });

    it('ignores a second answer for an already-settled request (a revived card cannot re-settle it)', async () => {
      const park = await parkThenDropAllSockets('AskUserQuestion', QUESTION_INPUT, 'ask-bs25-dup');
      await rejoin();

      rejoined!.emit('permission:respond', { requestId: 'ask-bs25-dup', approved: true, interactionType: 'question', response: 'Server' });
      await waitUntil(() => park.settledWith() !== undefined);

      const alreadyResolved = new Promise<{ requestId: string }>((r) => rejoined!.on('permission:already-resolved', r));
      rejoined!.emit('permission:respond', { requestId: 'ask-bs25-dup', approved: false, interactionType: 'question', response: 'Client' });
      await expect(alreadyResolved).resolves.toEqual({ requestId: 'ask-bs25-dup' });
      // The first answer stands.
      expect(park.settledWith()).toMatchObject({ updatedInput: { answers: { 'Which suite next?': 'Server' } } });
    });

    it('replays and settles a parked tool approval the same way, with no question-badge traffic (AC4)', async () => {
      const editInput = { file_path: '/valid/path/a.ts', old_string: 'a', new_string: 'b' };
      const park = await parkThenDropAllSockets('Edit', editInput, 'perm-bs25');

      expect(sessionHasPendingQuestion(SESSION)).toBe(false); // the badge is AskUserQuestion-only
      expect(park.humanWaitSource()).toBe(true);

      const received = await rejoin();
      expectJoinReplaysParkedRequest(received, 'perm-bs25');

      rejoined!.emit('permission:respond', { requestId: 'perm-bs25', approved: true, interactionType: 'permission' });
      await waitUntil(() => park.settledWith() !== undefined);

      expect(park.settledWith()).toEqual({ behavior: 'allow', updatedInput: editInput });
      await new Promise((r) => setTimeout(r, 30));
      expect(park.questionChanges).toEqual([]);
      expect(park.humanWaitSource()).toBe(false);
    });
  });

  describe('Story 4.6: Session Events', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should emit session:created for new session', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: { onSessionInit?: (sessionId: string) => void }) => {
          // Simulate session init callback
          callbacks.onSessionInit?.('new-session-123');
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const sessionPromise = new Promise<{ sessionId: string }>((resolve) => {
        clientSocket.on('session:created', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/valid/path',
      });

      const session = await sessionPromise;

      expect(session.sessionId).toBe('new-session-123');
    });

    it('should emit session:resumed for resumed session', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: { onSessionInit?: (sessionId: string) => void }) => {
          // Simulate session init callback for resumed session
          callbacks.onSessionInit?.('7e5d0000-0000-4000-8000-000000000456');
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const sessionPromise = new Promise<{ sessionId: string }>((resolve) => {
        clientSocket.on('session:resumed', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Continue our work',
        workingDirectory: '/valid/path',
        sessionId: '7e5d0000-0000-4000-8000-000000000456',
        resume: true,
      });

      const session = await sessionPromise;

      expect(session.sessionId).toBe('7e5d0000-0000-4000-8000-000000000456');
    });
  });

  describe('Story 41.4: Codex policy pass-through + provider delivery', () => {
    // Unique per test — a shared id would collide with the lingering
    // completed/running ActiveStream a previous test left behind.
    const CODEX_SESSION = 'aaaabbbb-cccc-4ddd-8eee-ffff00001111';
    const CODEX_SESSION_2 = 'aaaabbbb-cccc-4ddd-8eee-ffff00002222';
    const CODEX_SESSION_3 = 'aaaabbbb-cccc-4ddd-8eee-ffff00003333';
    const CODEX_SESSION_4 = 'aaaabbbb-cccc-4ddd-8eee-ffff00004444';
    const CODEX_SESSION_5 = 'aaaabbbb-cccc-4ddd-8eee-ffff00005555';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
    });

    async function connect(): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
    }

    it('rejects codex policy values outside the shared unions with VALIDATION_ERROR (no engine call)', async () => {
      await connect();
      const errorPromise = new Promise<{ code: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', {
        content: 'hi',
        workingDirectory: '/valid/path',
        sessionId: CODEX_SESSION,
        provider: 'codex',
        codexSandboxPolicy: 'bogus-value',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('forwards valid codex policies into ChatOptions and keeps Claude-only fields out', async () => {
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      await connect();

      clientSocket.emit('chat:send', {
        content: 'hi',
        workingDirectory: '/valid/path',
        sessionId: CODEX_SESSION_2,
        provider: 'codex',
        model: 'gpt-5.4',
        effort: 'high', // Claude-only — must NOT reach codex ChatOptions
        codexSandboxPolicy: 'danger-full-access',
        codexApprovalPolicy: 'never',
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(captured).not.toBeNull();
      expect(captured).toMatchObject({
        sessionId: CODEX_SESSION_2,
        model: 'gpt-5.4',
        codexSandboxPolicy: 'danger-full-access',
        codexApprovalPolicy: 'never',
      });
      expect('effort' in captured!).toBe(false);
      expect('images' in captured!).toBe(false);
      expect('customSystemPrompt' in captured!).toBe(false);
    });

    it('emits session:created with provider:"codex" on a codex birth send', async () => {
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, callbacks: { onSessionInit?: (sid: string) => void }) => {
          callbacks.onSessionInit?.(CODEX_SESSION_3);
          return {};
        },
      );
      await connect();

      const created = new Promise<{ sessionId: string; provider?: string }>((resolve) => {
        clientSocket.on('session:created', (d) => resolve(d));
      });

      clientSocket.emit('chat:send', {
        content: 'hi',
        workingDirectory: '/valid/path',
        sessionId: CODEX_SESSION_3,
        provider: 'codex',
      });

      const payload = await created;
      expect(payload.sessionId).toBe(CODEX_SESSION_3);
      expect(payload.provider).toBe('codex');
    });

    it('emits session:created WITHOUT a provider key on a Claude send (regression pin)', async () => {
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, callbacks: { onSessionInit?: (sid: string) => void }) => {
          callbacks.onSessionInit?.('claude-session-414');
          return {};
        },
      );
      await connect();

      const created = new Promise<Record<string, unknown>>((resolve) => {
        clientSocket.on('session:created', (d) => resolve(d as Record<string, unknown>));
      });

      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path' });

      const payload = await created;
      // Claude world stays byte-identical: provider only rides codex payloads
      // (getSessionProvider mock returns 'claude' and data.provider is absent).
      expect('provider' in payload).toBe(false);
    });

    it.each(['running', 'completed'] as const)('restores Codex settings in status and replay of a %s stream even without history messages', async (status) => {
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const sessionId = status === 'running' ? 'cccceeee-aaaa-4fff-8000-000011119901' : 'cccceeee-aaaa-4fff-8000-000011119902';
      const { stream, emit } = createHeadlessStream(sessionId, new AbortController());
      const codexSettings = { model: 'gpt-5.4', effort: 'high', serviceTier: 'priority', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
      stream.provider = 'codex';
      stream.codexSettings = codexSettings;
      emit('thinking:chunk', { content: 'working' });
      stream.status = status;
      try {
        await connect();
        const state = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (data) => resolve(data)));
        const replay = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:buffer-replay', (data) => resolve(data)));
        clientSocket.emit('session:join', sessionId);
        expect(await state).toMatchObject({ active: true, sessionId, provider: 'codex', codexSettings });
        expect(await replay).toMatchObject({ sessionId, provider: 'codex', codexSettings });
      } finally {
        await finalizeStream(sessionId);
      }
    });

    it('delivers provider:"codex" on stream:buffer-replay to a viewer joining a running codex stream', async () => {
      mockState.sendImpl = vi.fn(() => new Promise<never>(() => {})); // never resolves → stays running
      const clientSocket2 = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      try {
        await connect();
        // socket2 may have finished connecting during connect() — check first
        // or the late-registered 'connect' listener never fires.
        await new Promise<void>((r) => (clientSocket2.connected ? r() : clientSocket2.on('connect', () => r())));

        clientSocket.emit('chat:send', {
          content: 'hi',
          workingDirectory: '/valid/path',
          sessionId: CODEX_SESSION_4,
          provider: 'codex',
        });
        await new Promise((r) => setTimeout(r, 150)); // let the stream reach running

        const replay = new Promise<{ sessionId: string; provider?: string; engineMode?: string }>((resolve) => {
          clientSocket2.on('stream:buffer-replay', (d) => resolve(d));
        });
        clientSocket2.emit('session:join', CODEX_SESSION_4);

        const payload = await replay;
        expect(payload.sessionId).toBe(CODEX_SESSION_4);
        expect(payload.provider).toBe('codex');
      } finally {
        if (clientSocket2.connected) clientSocket2.disconnect();
      }
    });

    it('omits permissionMode from stream:status for a viewer joining a running codex stream (inert Claude axis must not reach the client)', async () => {
      // The codex engine stores Claude's permissionMode inert ('default'); the mock reports the
      // same. Surfacing it would stomp the viewer's Claude mode selector to Ask.
      mockState.permissionMode = 'default';
      mockState.sendImpl = vi.fn(() => new Promise<never>(() => {}));
      const clientSocket2 = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      try {
        await connect();
        await new Promise<void>((r) => (clientSocket2.connected ? r() : clientSocket2.on('connect', () => r())));

        clientSocket.emit('chat:send', {
          content: 'hi',
          workingDirectory: '/valid/path',
          sessionId: CODEX_SESSION_5,
          provider: 'codex',
        });
        await new Promise((r) => setTimeout(r, 150));

        const status = new Promise<Record<string, unknown>>((resolve) => {
          clientSocket2.on('stream:status', (d) => resolve(d as Record<string, unknown>));
        });
        clientSocket2.emit('session:join', CODEX_SESSION_5);

        const payload = await status;
        expect(payload.active).toBe(true);
        expect(payload.sessionId).toBe(CODEX_SESSION_5);
        expect(payload.permissionMode).toBeUndefined();
      } finally {
        if (clientSocket2.connected) clientSocket2.disconnect();
      }
    });
  });

  describe('BS-14: codex attachment gating + pass-through', () => {
    const ATTACH_SESSION = 'ccccdddd-eeee-4fff-8000-000011110001';
    const ATTACH_SESSION_2 = 'ccccdddd-eeee-4fff-8000-000011110002';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
    });

    async function connect(): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
    }

    it('passes a codex image send through validation and hands the engine attachedImagePaths (never base64 images)', async () => {
      const { imageStorageService } = await import('../../services/imageStorageService.js');
      vi.mocked(imageStorageService.resolveImagePaths).mockReturnValueOnce(['D:\\proj\\images\\s1\\aaaa.png']);
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      await connect();

      let validationError: { code: string } | null = null;
      clientSocket.on('error', (e) => {
        if (e.code === ERROR_CODES.VALIDATION_ERROR) validationError = e;
      });
      const userMessagePromise = new Promise<{ images?: Array<{ url: string }> }>((resolve) => {
        clientSocket.on('user:message', (m) => resolve(m));
      });

      clientSocket.emit('chat:send', {
        content: 'see this screenshot',
        workingDirectory: '/valid/path',
        sessionId: ATTACH_SESSION,
        provider: 'codex',
        images: [{ mimeType: 'image/png', data: 'aGVsbG8=', name: 'shot.png' }],
      });

      const userMessage = await userMessagePromise;
      await new Promise((r) => setTimeout(r, 150));
      expect(validationError).toBeNull();
      // The ImageRef broadcast (Story 27.2) runs for codex exactly as for Claude
      expect(userMessage.images?.[0]?.url).toContain('shot.png');
      expect(captured).not.toBeNull();
      // By-reference carrier: stored paths in, inline base64 out (BS-14 [observed] wire format)
      expect(captured).toMatchObject({ attachedImagePaths: ['D:\\proj\\images\\s1\\aaaa.png'] });
      expect('images' in captured!).toBe(false);
    });

    it('pre-blocks PDF on a codex session with the specific reason, before any broadcast or engine call', async () => {
      await connect();

      let userMessageReceived = false;
      clientSocket.on('user:message', () => {
        userMessageReceived = true;
      });
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', {
        content: 'read this doc',
        workingDirectory: '/valid/path',
        sessionId: ATTACH_SESSION_2,
        provider: 'codex',
        images: [{ mimeType: 'application/pdf', data: 'JVBERi0=', name: 'doc.pdf' }],
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      // Codex reason, NOT the CLI-engine one — provider axis ordered first
      expect(error.message).toBe('ws.error.codexPdfNotSupported');
      expect(userMessageReceived).toBe(false);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });
  });

  describe('BS-13: codex reasoning-effort pass-through + join replay', () => {
    const EFFORT_SESSION = 'bbbbcccc-dddd-4eee-8fff-000011110001';
    const EFFORT_SESSION_2 = 'bbbbcccc-dddd-4eee-8fff-000011110002';
    const EFFORT_JOIN = 'bbbbcccc-dddd-4eee-8fff-000011110003';
    const EFFORT_JOIN_2 = 'bbbbcccc-dddd-4eee-8fff-000011110004';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
    });

    async function connect(): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
    }

    it('forwards codexEffort into codex ChatOptions; absent ⇒ field omitted (config-default path)', async () => {
      const capturedList: Array<Record<string, unknown>> = [];
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          capturedList.push(options);
          return {};
        },
      );
      await connect();

      clientSocket.emit('chat:send', {
        content: 'hi',
        workingDirectory: '/valid/path',
        sessionId: EFFORT_SESSION,
        provider: 'codex',
        codexEffort: 'xhigh',
        codexServiceTier: 'priority',
      });
      await new Promise((r) => setTimeout(r, 150));

      clientSocket.emit('chat:send', {
        content: 'hi again',
        workingDirectory: '/valid/path',
        sessionId: EFFORT_SESSION_2,
        provider: 'codex',
      });
      await new Promise((r) => setTimeout(r, 150));

      expect(capturedList).toHaveLength(2);
      expect(capturedList[0]).toMatchObject({ sessionId: EFFORT_SESSION, codexEffort: 'xhigh', codexServiceTier: 'priority' });
      // No selection ⇒ the field is ABSENT (byte-identical options to pre-BS-13 / BS-31)
      expect('codexEffort' in capturedList[1]).toBe(false);
      expect('codexServiceTier' in capturedList[1]).toBe(false);
      // Story 44.3 structural pin (SM Decision 2): model/effort are NEVER
      // injected server-side — absence is the user's explicit "Default (Codex
      // config)" pick (payload-indistinguishable from "unset").
      expect(capturedList[1].model).toBeUndefined();
      // The policy axes have no such pick (the chat input always sends both),
      // so an omitted axis is a chat-input-less launcher and resolves from the
      // settings chain instead of the engine's pinned floor.
      expect(capturedList[1]).toMatchObject({ codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access' });
    });

    it('never threads codexEffort into Claude ChatOptions (zero-regression pin)', async () => {
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      await connect();

      // Malformed-client scenario: a claude send carrying the codex-only field
      clientSocket.emit('chat:send', {
        content: 'hi',
        workingDirectory: '/valid/path',
        codexEffort: 'low',
        codexServiceTier: 'priority',
      });
      await new Promise((r) => setTimeout(r, 150));

      expect(captured).not.toBeNull();
      expect('codexEffort' in captured!).toBe(false);
      expect('codexServiceTier' in captured!).toBe(false);
    });

    it('forwards the 44.6 context trio (codexCustomInstructions/displayName/isBmadProject) into codex ChatOptions', async () => {
      const { preferencesService } = await import('../../services/preferencesService.js');
      vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
        theme: 'dark',
        defaultModel: '',
        permissionMode: 'default',
        chatTimeoutMs: 300000,
        codexCustomInstructions: 'my codex rules 446',
        displayName: 'Cap',
      } as never);
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      await connect();

      try {
        clientSocket.emit('chat:send', {
          content: 'hi',
          workingDirectory: '/valid/path',
          sessionId: 'aaaabbbb-cccc-4ddd-8eee-ffff44660001',
          provider: 'codex',
        });
        await new Promise((r) => setTimeout(r, 150));

        expect(captured).not.toBeNull();
        expect(captured).toMatchObject({
          codexCustomInstructions: 'my codex rules 446',
          displayName: 'Cap',
        });
        // isBmadProject is the handler-computed engine-neutral flag — always delivered
        expect('isBmadProject' in captured!).toBe(true);
        // Claude's carrier stays out of the codex branch (vocabulary separation)
        expect('customSystemPrompt' in captured!).toBe(false);
      } finally {
        vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({
          theme: 'dark',
          defaultModel: '',
          permissionMode: 'default',
          chatTimeoutMs: 300000,
        } as never);
      }
    });

    it('never threads codexCustomInstructions into Claude ChatOptions (zero-regression pin)', async () => {
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      await connect();

      clientSocket.emit('chat:send', {
        content: 'hi',
        workingDirectory: '/valid/path',
      });
      await new Promise((r) => setTimeout(r, 150));

      expect(captured).not.toBeNull();
      expect('codexCustomInstructions' in captured!).toBe(false);
      // Claude branch keeps ITS carrier (byte-untouched assembly)
      expect('customSystemPrompt' in captured!).toBe(true);
    });

    it('restores Codex identity and cleared Fast from the index when the transcript is empty', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const sessionId = 'cccceeee-aaaa-4fff-8000-000011119903';
      const codexSettings = { model: 'gpt-5.4', effort: 'high', serviceTier: '', approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({ sessionId, provider: 'codex', firstPrompt: '', messageCount: 0, created: '', modified: '', codexSettings });
      vi.mocked(sessionService.getCodexSessionSettings).mockResolvedValue(codexSettings);
      mockState.sessionProvider = 'codex';
      mockState.sessionMessages = { messages: [] };
      try {
        await connect();
        const state = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (data) => resolve(data)));
        clientSocket.emit('session:join', sessionId, 'test-project');
        expect(await state).toMatchObject({ active: false, sessionId, provider: 'codex', codexSettings });
      } finally {
        mockState.sessionProvider = 'claude';
        mockState.sessionMessages = null;
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        vi.mocked(sessionService.getCodexSessionSettings).mockResolvedValue(undefined);
      }
    });

    it('session:join replay carries codexModel + codexEffort from the session record (re-seed pair)', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId: EFFORT_JOIN,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-07-17T00:00:00Z',
        modified: '2026-07-17T00:00:00Z',
        provider: 'codex',
        codexModel: 'gpt-5.6-sol',
        codexEffort: 'low',
        codexServiceTier: 'priority',
      });
      try {
        // Route the buffer reload through the codex branch (rollout-backed
        // getSessionMessages) — fully mock-driven via mockState.
        mockState.sessionProvider = 'codex';
        mockState.sessionMessages = {
          messages: [{ uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-07-17T00:00:00Z' }],
        };
        await connect();

        const history = new Promise<{ sessionId: string; provider?: string; codexModel?: string; codexEffort?: string }>((resolve) => {
          clientSocket.on('stream:history', (d) => resolve(d));
        });
        clientSocket.emit('session:join', EFFORT_JOIN, 'test-project');

        const payload = await history;
        expect(payload.sessionId).toBe(EFFORT_JOIN);
        expect(payload.provider).toBe('codex');
        expect(payload.codexModel).toBe('gpt-5.6-sol');
        expect(payload.codexEffort).toBe('low');
        expect((payload as { codexServiceTier?: string }).codexServiceTier).toBe('priority');
      } finally {
        mockState.sessionProvider = 'claude';
        mockState.sessionMessages = null;
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    });

    it('session:join flags historyLoadFailed and destroys the half-created buffer when the transcript parse fails', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const FAIL_JOIN = 'bbbbcccc-dddd-4eee-8fff-000011110099';
      // reloadFromJSONL resolves the record provider first — reject it once to
      // simulate an unreadable transcript (I/O / parse failure, not a missing file).
      vi.mocked(sessionService.getSessionProvider).mockRejectedValueOnce(new Error('EIO: disk read failed'));
      await connect();

      const status = new Promise<Record<string, unknown>>((resolve) => {
        clientSocket.on('stream:status', (d) => resolve(d as Record<string, unknown>));
      });
      clientSocket.emit('session:join', FAIL_JOIN, 'test-project');

      const payload = await status;
      expect(payload.active).toBe(false);
      expect(payload.historyLoadFailed).toBe(true);
      // The empty buffer must not survive the failure — a later join has to
      // retry the parse instead of reporting a legitimately empty session.
      expect(sessionBufferManager.get(FAIL_JOIN)).toBeUndefined();
    });

    it('session:join replay omits codexEffort when the record has none', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId: EFFORT_JOIN_2,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-07-17T00:00:00Z',
        modified: '2026-07-17T00:00:00Z',
        provider: 'codex',
        codexModel: 'gpt-5.4',
      });
      try {
        mockState.sessionProvider = 'codex';
        mockState.sessionMessages = {
          messages: [{ uuid: 'm2', type: 'user', content: 'hello', timestamp: '2026-07-17T00:00:00Z' }],
        };
        await connect();

        const history = new Promise<Record<string, unknown>>((resolve) => {
          clientSocket.on('stream:history', (d) => resolve(d as Record<string, unknown>));
        });
        clientSocket.emit('session:join', EFFORT_JOIN_2, 'test-project');

        const payload = await history;
        expect(payload.codexModel).toBe('gpt-5.4');
        expect('codexEffort' in payload).toBe(false);
        expect('codexServiceTier' in payload).toBe(false);
      } finally {
        mockState.sessionProvider = 'claude';
        mockState.sessionMessages = null;
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    });

    it('session:join replay carries claudeModel + claudeEffort from the session record (claude re-seed mirror)', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const CLAUDE_JOIN = 'bbbbcccc-dddd-4eee-8fff-000011110005';
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId: CLAUDE_JOIN,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-09-23T00:00:00Z',
        modified: '2026-09-23T00:00:00Z',
        // provider absent ⇒ claude (back-compat rule)
        claudeModel: 'claude-opus-4-8',
        claudeEffort: 'max',
      });
      try {
        // Claude reloads parse a real JSONL from disk — pre-seed the buffer
        // instead so the inactive-join replay path emits without a fixture file.
        sessionBufferManager.create(CLAUDE_JOIN);
        sessionBufferManager.setMessages(CLAUDE_JOIN, [
          { uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-09-23T00:00:00Z' } as never,
        ]);
        await connect();

        const history = new Promise<Record<string, unknown>>((resolve) => {
          clientSocket.on('stream:history', (d) => resolve(d as Record<string, unknown>));
        });
        clientSocket.emit('session:join', CLAUDE_JOIN, 'test-project');

        const payload = await history;
        expect(payload.sessionId).toBe(CLAUDE_JOIN);
        expect(payload.provider).toBe('claude'); // RU-01.2.1 v2 verify49 신규-A: claude rides too
        expect(payload.claudeModel).toBe('claude-opus-4-8');
        expect(payload.claudeEffort).toBe('max');
        // codex fields must not leak onto a claude payload
        expect('codexModel' in payload).toBe(false);
        expect('codexEffort' in payload).toBe(false);
      } finally {
        sessionBufferManager.destroy(CLAUDE_JOIN);
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    });

    it('session:join replay omits claude fields for a codex record (no cross-provider leak)', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId: EFFORT_JOIN,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-09-23T00:00:00Z',
        modified: '2026-09-23T00:00:00Z',
        provider: 'codex',
        codexModel: 'gpt-5.4',
        // Hypothetical dirty record: claude fields on a codex entry must be ignored.
        claudeModel: 'claude-opus-4-8',
        claudeEffort: 'max',
      });
      try {
        mockState.sessionProvider = 'codex';
        mockState.sessionMessages = {
          messages: [{ uuid: 'm3', type: 'user', content: 'hello', timestamp: '2026-09-23T00:00:00Z' }],
        };
        await connect();

        const history = new Promise<Record<string, unknown>>((resolve) => {
          clientSocket.on('stream:history', (d) => resolve(d as Record<string, unknown>));
        });
        clientSocket.emit('session:join', EFFORT_JOIN, 'test-project');

        const payload = await history;
        expect(payload.codexModel).toBe('gpt-5.4');
        expect('claudeModel' in payload).toBe(false);
        expect('claudeEffort' in payload).toBe(false);
      } finally {
        mockState.sessionProvider = 'claude';
        mockState.sessionMessages = null;
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    });

    // RU-03.2.1 v2 verify5 신규-진행중모델: the screen resets the Claude selector on every
    // conversation switch and relies on the join reply to restore the pick — a running or
    // just-ended join (a fork, a conversation re-entered mid-turn) must carry it too, with
    // the running turn's parked pick (not yet in the index) over the record.
    it.each(['running', 'completed'] as const)('stream:status of a %s Claude stream carries the conversation\'s model / effort pick, parked over the record', async (status) => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const { noteSessionSelection, resetSessionSelectionLedger } = await import('../../utils/sessionSelectionLedger.js');
      const sessionId = status === 'running' ? 'cccceeee-aaaa-4fff-8000-000011119911' : 'cccceeee-aaaa-4fff-8000-000011119912';
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        claudeModel: 'claude-opus-4-8',
        claudeEffort: 'high',
      });
      noteSessionSelection('test-project', sessionId, { model: 'claude-haiku-4-5' });
      const { stream, emit } = createHeadlessStream(sessionId, new AbortController());
      emit('thinking:chunk', { content: 'working' });
      stream.status = status;
      try {
        await connect();
        const state = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (data) => resolve(data)));
        clientSocket.emit('session:join', sessionId, 'test-project');
        expect(await state).toMatchObject({ active: true, sessionId, claudeModel: 'claude-haiku-4-5', claudeEffort: 'high' });
      } finally {
        await finalizeStream(sessionId);
        resetSessionSelectionLedger();
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    }, 15000);

    it('stream:status of a running codex stream carries no claude fields (no cross-provider leak)', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const sessionId = 'cccceeee-aaaa-4fff-8000-000011119913';
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        provider: 'codex',
        claudeModel: 'claude-opus-4-8',
      });
      const { stream, emit } = createHeadlessStream(sessionId, new AbortController());
      stream.provider = 'codex';
      emit('thinking:chunk', { content: 'working' });
      try {
        await connect();
        const state = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (data) => resolve(data)));
        clientSocket.emit('session:join', sessionId, 'test-project');
        const payload = await state;
        expect(payload.provider).toBe('codex');
        expect('claudeModel' in payload).toBe(false);
        expect('claudeEffort' in payload).toBe(false);
      } finally {
        await finalizeStream(sessionId);
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    }, 15000);

    it('session:join replay of an idle conversation carries a pick still parked for the index over the record', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const { noteSessionSelection, resetSessionSelectionLedger } = await import('../../utils/sessionSelectionLedger.js');
      const CLAUDE_JOIN = 'bbbbcccc-dddd-4eee-8fff-000011110006';
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId: CLAUDE_JOIN,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        claudeModel: 'claude-opus-4-8',
        claudeEffort: 'max',
      });
      // A turn end whose index write failed leaves the pick parked for the next one.
      noteSessionSelection('test-project', CLAUDE_JOIN, { effort: 'low' });
      try {
        sessionBufferManager.create(CLAUDE_JOIN);
        sessionBufferManager.setMessages(CLAUDE_JOIN, [
          { uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-11-04T00:00:00Z' } as never,
        ]);
        await connect();

        const history = new Promise<Record<string, unknown>>((resolve) => {
          clientSocket.on('stream:history', (d) => resolve(d as Record<string, unknown>));
        });
        clientSocket.emit('session:join', CLAUDE_JOIN, 'test-project');

        const payload = await history;
        expect(payload.claudeModel).toBe('claude-opus-4-8');
        expect(payload.claudeEffort).toBe('low');
      } finally {
        sessionBufferManager.destroy(CLAUDE_JOIN);
        resetSessionSelectionLedger();
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    });

    // RU-03.2.1 v2 verify6 신규-진행중모델: the turn's pick reaches the ledger only at session
    // init, so a join landing between send acceptance and init read the record's OLDER
    // explicit pick back as the conversation's choice — the next turn then ran on it.
    it('stream:status of a running turn joined before session init carries that turn\'s pick, not the record\'s older one', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { peekSessionSelection, resetSessionSelectionLedger } = await import('../../utils/sessionSelectionLedger.js');
      const sessionId = 'cccceeee-aaaa-4fff-8000-000011119921';
      vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({
        sessionId,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        claudeModel: 'claude-sonnet-old',
        claudeEffort: 'max',
      });
      let releaseTurn!: () => void;
      let initTurn!: () => void;
      const turnStarted = new Promise<void>((started) => {
        mockState.sendImpl = vi.fn().mockImplementation(
          (_c: string, callbacks: { onSessionInit?: (sid: string) => void }) => new Promise((resolve) => {
            initTurn = () => callbacks.onSessionInit?.(sessionId);
            releaseTurn = () => resolve({});
            started();
          }),
        );
      });
      let viewer: ClientSocket | null = null;
      try {
        await connect();
        clientSocket.emit('chat:send', { content: 'long job', workingDirectory: '/valid/path', sessionId, resume: true, model: 'claude-haiku-pick', modelExplicit: true });
        await turnStarted;

        viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        await new Promise<void>((resolve) => viewer!.on('connect', () => resolve()));
        const state = new Promise<Record<string, unknown>>((resolve) => viewer!.once('stream:status', (data) => resolve(data)));
        viewer.emit('session:join', sessionId, 'mock-project-slug');
        const payload = await state;
        expect(peekSessionSelection('mock-project-slug', sessionId)).toBeUndefined(); // still before init
        // The model axis is this turn's pick; the effort axis it left alone stays the record's.
        expect(payload).toMatchObject({ active: true, sessionId, claudeModel: 'claude-haiku-pick', claudeEffort: 'max' });

        // After init the park holds the same pick (the ledger path is unchanged).
        initTurn();
        expect(peekSessionSelection('mock-project-slug', sessionId)).toEqual({ model: 'claude-haiku-pick' });
      } finally {
        releaseTurn?.();
        await new Promise((r) => setTimeout(r, 100));
        if (viewer?.connected) viewer.disconnect();
        resetSessionSelectionLedger();
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    }, 15000);

    // Same item, idle branch: the entry read at join start can predate a turn-end index write
    // that lands while the join awaits and then releases the park — neither the held entry nor
    // the ledger had the turn's pick any more.
    it('session:join replay of an idle conversation re-reads the record when a turn-end write released the park mid-join', async () => {
      const { sessionService } = await import('../../services/sessionService.js');
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const { noteSessionSelection, peekSessionSelection, clearSessionSelection, resetSessionSelectionLedger } = await import('../../utils/sessionSelectionLedger.js');
      const CLAUDE_JOIN = 'bbbbcccc-dddd-4eee-8fff-000011110007';
      const entry = (claudeModel: string) => ({
        sessionId: CLAUDE_JOIN,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        claudeModel,
      });
      noteSessionSelection('test-project', CLAUDE_JOIN, { model: 'claude-haiku-pick' });
      const park = peekSessionSelection('test-project', CLAUDE_JOIN)!;
      let written = false;
      // The first read is the join-start one: the turn-end write lands (and releases the park)
      // while it is in flight, so it returns the record from before that write.
      vi.mocked(sessionService.getSessionIndexEntry).mockImplementation(async () => {
        if (written) return entry('claude-haiku-pick');
        written = true;
        clearSessionSelection('test-project', CLAUDE_JOIN, park);
        return entry('claude-sonnet-old');
      });
      try {
        sessionBufferManager.create(CLAUDE_JOIN);
        sessionBufferManager.setMessages(CLAUDE_JOIN, [
          { uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-11-04T00:00:00Z' } as never,
        ]);
        await connect();

        const history = new Promise<Record<string, unknown>>((resolve) => {
          clientSocket.on('stream:history', (d) => resolve(d as Record<string, unknown>));
        });
        clientSocket.emit('session:join', CLAUDE_JOIN, 'test-project');

        const payload = await history;
        expect(written).toBe(true);
        expect(payload.claudeModel).toBe('claude-haiku-pick');
      } finally {
        sessionBufferManager.destroy(CLAUDE_JOIN);
        resetSessionSelectionLedger();
        vi.mocked(sessionService.getSessionIndexEntry).mockReset();
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
      }
    });

    // RU-03.2.1 v2 verify7 신규-진행중모델: the headless entries (MCP send into an existing
    // conversation, chain drain) register the stream, then await the history hydration before
    // handleChatSend put the turn's pick on it — a join during that read got the record's
    // older explicit pick back as the conversation's choice.
    describe('headless turn joined while its history hydrates', () => {
      const recordEntry = (sessionId: string) => ({
        sessionId,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        claudeModel: 'claude-sonnet-old',
        claudeEffort: 'max' as const,
      });

      async function holdHydration(): Promise<{ called: () => boolean; release: () => void; restore: () => void }> {
        const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const spy = vi.spyOn(sessionBufferManager, 'reloadFromJSONL').mockImplementation(() => gate as never);
        return { called: () => spy.mock.calls.length > 0, release, restore: () => spy.mockRestore() };
      }

      async function joinStatus(sessionId: string): Promise<{ payload: Record<string, unknown>; viewer: ClientSocket }> {
        const viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        await new Promise<void>((resolve) => viewer.on('connect', () => resolve()));
        const state = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:status', (data) => resolve(data)));
        viewer.emit('session:join', sessionId, 'test-project');
        return { payload: await state, viewer };
      }

      it.each([
        { label: 'an explicit pick carries that pick', sessionId: 'cccceeee-aaaa-4fff-8000-000011119931', data: { model: 'claude-haiku-pick', modelExplicit: true }, model: 'claude-haiku-pick' },
        { label: 'no explicit flag keeps the record\'s pick', sessionId: 'cccceeee-aaaa-4fff-8000-000011119932', data: { model: 'claude-haiku-default' }, model: 'claude-sonnet-old' },
      ])('MCP send into an existing conversation — $label', async ({ sessionId, data, model }) => {
        const { sessionService } = await import('../../services/sessionService.js');
        const { startSessionTurn } = await import('../websocket.js');
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(recordEntry(sessionId));
        const hydration = await holdHydration();
        let viewer: ClientSocket | null = null;
        try {
          expect(startSessionTurn({ sessionId, projectSlug: 'test-project', workingDirectory: '/valid/path', data: { content: 'job', ...data } })).toEqual({ ok: true });
          await vi.waitFor(() => expect(hydration.called()).toBe(true));
          const joined = await joinStatus(sessionId);
          viewer = joined.viewer;
          expect(joined.payload).toMatchObject({ active: true, sessionId, claudeModel: model, claudeEffort: 'max' });
        } finally {
          hydration.release();
          await new Promise((r) => setTimeout(r, 150));
          hydration.restore();
          if (viewer?.connected) viewer.disconnect();
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      }, 15000);

      it('chain drain — a queued item\'s explicit pick', async () => {
        const { sessionService } = await import('../../services/sessionService.js');
        const sessionId = 'cccceeee-aaaa-4fff-8000-000011119933';
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(recordEntry(sessionId));
        let hydration: Awaited<ReturnType<typeof holdHydration>> | null = null;
        let viewer: ClientSocket | null = null;
        try {
          await connect();
          const joinedIdle = new Promise<void>((resolve) => clientSocket.once('stream:status', () => resolve()));
          clientSocket.emit('session:join', sessionId, 'test-project');
          await joinedIdle;
          hydration = await holdHydration();
          clientSocket.emit('chain:add', { sessionId, content: 'queued job', workingDirectory: '/valid/path', model: 'claude-haiku-pick', modelExplicit: true });
          // The drain fires after its ~1s delay and parks in the hydration read.
          await vi.waitFor(() => expect(hydration!.called()).toBe(true), { timeout: 5000 });
          const joined = await joinStatus(sessionId);
          viewer = joined.viewer;
          expect(joined.payload).toMatchObject({ active: true, sessionId, claudeModel: 'claude-haiku-pick', claudeEffort: 'max' });
        } finally {
          hydration?.release();
          // The drained turn runs to its end, then its item leaves the queue (this harness's
          // drain retries it) so no later test's server drains it (module state).
          const { isSessionStreaming, clearChain, isSessionFreeForRunner } = await import('../websocket.js');
          await vi.waitFor(() => expect(isSessionStreaming(sessionId)).toBe(false), { timeout: 8000 });
          await clearChain(sessionId).failureClear;
          await vi.waitFor(() => expect(isSessionFreeForRunner(sessionId)).toBe(true), { timeout: 8000 });
          hydration?.restore();
          if (viewer?.connected) viewer.disconnect();
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      }, 15000);

      // RU-01.2.1 v2 verify49 신규-A: the screen reads a missing provider as "not known yet" and
      // draws no usage bar until it learns the engine — the join answers name it for Claude too.
      // A headless turn's stream has no engine until its send reads the record; the join takes
      // it from the record it just read, so the status, the replay and the late history agree.
      it.each([
        { label: 'an index entry with no provider field', sessionId: 'cccceeee-aaaa-4fff-8000-000011119941', entry: true, provider: 'claude' },
        { label: 'no index entry (the engine stays unknown — never guessed)', sessionId: 'cccceeee-aaaa-4fff-8000-000011119942', entry: false, provider: undefined },
      ])('a headless Claude turn joined mid-hydration — $label', async ({ sessionId, entry, provider }) => {
        const { sessionService } = await import('../../services/sessionService.js');
        const { startSessionTurn } = await import('../websocket.js');
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(entry ? recordEntry(sessionId) : null);
        const hydration = await holdHydration();
        const viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
        try {
          expect(startSessionTurn({ sessionId, projectSlug: 'test-project', workingDirectory: '/valid/path', data: { content: 'job' } })).toEqual({ ok: true });
          await vi.waitFor(() => expect(hydration.called()).toBe(true));
          await new Promise<void>((resolve) => viewer.on('connect', () => resolve()));
          const status = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:status', (d) => resolve(d)));
          const replay = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:buffer-replay', (d) => resolve(d)));
          const history = new Promise<Record<string, unknown>>((resolve) => viewer.once('stream:history', (d) => resolve(d)));
          viewer.emit('session:join', sessionId, 'test-project');
          const [statusPayload, replayPayload] = await Promise.all([status, replay]);
          // The loader hands the history to the screen that joined while it was empty.
          const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
          sessionBufferManager.setMessages(sessionId, [{ uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-11-04T00:00:00Z' } as never]);
          hydration.release();
          const historyPayload = await history;
          for (const payload of [statusPayload, replayPayload, historyPayload]) {
            if (provider) expect(payload.provider).toBe(provider);
            else expect('provider' in payload).toBe(false);
          }
        } finally {
          hydration.release();
          await new Promise((r) => setTimeout(r, 150));
          hydration.restore();
          if (viewer.connected) viewer.disconnect();
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      }, 15000);
    });

    // RU-01.2.1 v2 verify49 신규-A: a resting conversation's join names its engine for Claude
    // too — from the record the join read (no entry for a conversation with history ⇒ Claude:
    // a Codex conversation's entry is its only record).
    describe('resting conversation join names the engine for both engines (verify49 신규-A)', () => {
      it.each([
        { label: 'an entry with no provider field', sessionId: 'bbbbcccc-dddd-4eee-8fff-000011110491', entry: true },
        { label: 'no index entry', sessionId: 'bbbbcccc-dddd-4eee-8fff-000011110492', entry: false },
      ])('Claude conversation, $label: history and status carry provider claude', async ({ sessionId, entry }) => {
        const { sessionService } = await import('../../services/sessionService.js');
        const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(entry
          ? { sessionId, firstPrompt: 'p', messageCount: 2, created: '2026-12-01T00:00:00Z', modified: '2026-12-01T00:00:00Z' }
          : null);
        try {
          sessionBufferManager.create(sessionId);
          sessionBufferManager.setMessages(sessionId, [{ uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-12-01T00:00:00Z' } as never]);
          await connect();
          const history = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:history', (d) => resolve(d as Record<string, unknown>)));
          const status = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (d) => resolve(d as Record<string, unknown>)));
          clientSocket.emit('session:join', sessionId, 'test-project');
          expect((await history).provider).toBe('claude');
          expect(await status).toMatchObject({ active: false, sessionId, provider: 'claude' });
        } finally {
          sessionBufferManager.destroy(sessionId);
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      });

      it('a Codex conversation still names codex in the history and the status', async () => {
        const { sessionService } = await import('../../services/sessionService.js');
        const sessionId = 'bbbbcccc-dddd-4eee-8fff-000011110493';
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue({ sessionId, firstPrompt: 'p', messageCount: 2, created: '2026-12-01T00:00:00Z', modified: '2026-12-01T00:00:00Z', provider: 'codex' });
        try {
          mockState.sessionProvider = 'codex';
          mockState.sessionMessages = { messages: [{ uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-12-01T00:00:00Z' }] };
          await connect();
          const history = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:history', (d) => resolve(d as Record<string, unknown>)));
          const status = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (d) => resolve(d as Record<string, unknown>)));
          clientSocket.emit('session:join', sessionId, 'test-project');
          expect((await history).provider).toBe('codex');
          expect(await status).toMatchObject({ active: false, sessionId, provider: 'codex' });
        } finally {
          mockState.sessionProvider = 'claude';
          mockState.sessionMessages = null;
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      });

      it('a conversation never read from the record (no project) leaves the engine unknown', async () => {
        const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
        const sessionId = 'bbbbcccc-dddd-4eee-8fff-000011110494';
        try {
          sessionBufferManager.create(sessionId);
          sessionBufferManager.setMessages(sessionId, [{ uuid: 'm1', type: 'user', content: 'hello', timestamp: '2026-12-01T00:00:00Z' } as never]);
          await connect();
          const history = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:history', (d) => resolve(d as Record<string, unknown>)));
          const status = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (d) => resolve(d as Record<string, unknown>)));
          clientSocket.emit('session:join', sessionId);
          expect('provider' in (await history)).toBe(false);
          expect('provider' in (await status)).toBe(false);
        } finally {
          sessionBufferManager.destroy(sessionId);
        }
      });
    });

    // RU-03.2.1 v2 verify8 신규-진행중모델: a running turn with no explicit pick of its own (a
    // follow-up card stream, a runner turn, an MCP send without a model) no longer masks the
    // join-start entry — when the previous turn's end write lands mid-join and releases its
    // park, the running / just-ended hand-overs replied with the record from before that write.
    describe('pick-less running turn joined while a turn-end write releases the park', () => {
      const SLUG = 'test-project';
      const entry = (sessionId: string, claudeModel: string) => ({
        sessionId,
        firstPrompt: 'p',
        messageCount: 2,
        created: '2026-11-04T00:00:00Z',
        modified: '2026-11-04T00:00:00Z',
        claudeModel,
      });

      async function joinStatus(sessionId: string): Promise<Record<string, unknown>> {
        await connect();
        const state = new Promise<Record<string, unknown>>((resolve) => clientSocket.once('stream:status', (data) => resolve(data)));
        clientSocket.emit('session:join', sessionId, SLUG);
        return state;
      }

      it('direct join — the hand-over re-reads the record the released park was written into', async () => {
        const { sessionService } = await import('../../services/sessionService.js');
        const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
        const { noteSessionSelection, peekSessionSelection, clearSessionSelection, resetSessionSelectionLedger } = await import('../../utils/sessionSelectionLedger.js');
        const sessionId = 'cccceeee-aaaa-4fff-8000-000011119941';
        noteSessionSelection(SLUG, sessionId, { model: 'claude-haiku-pick' });
        const park = peekSessionSelection(SLUG, sessionId)!;
        let written = false;
        // The join-start read: the previous turn's end write lands and releases its park while
        // it is in flight, and the pick-less turn opens its stream meanwhile.
        vi.mocked(sessionService.getSessionIndexEntry).mockImplementation(async () => {
          if (written) return entry(sessionId, 'claude-haiku-pick');
          written = true;
          clearSessionSelection(SLUG, sessionId, park);
          createHeadlessStream(sessionId, new AbortController());
          return entry(sessionId, 'claude-sonnet-old');
        });
        try {
          const payload = await joinStatus(sessionId);
          expect(written).toBe(true);
          expect(payload).toMatchObject({ active: true, sessionId, claudeModel: 'claude-haiku-pick' });
        } finally {
          await finalizeStream(sessionId);
          resetSessionSelectionLedger();
          vi.mocked(sessionService.getSessionIndexEntry).mockReset();
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      }, 15000);

      it('idle join handed to a turn that started during the permission-memory read', async () => {
        const { sessionService } = await import('../../services/sessionService.js');
        const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
        const { noteSessionSelection, peekSessionSelection, clearSessionSelection, resetSessionSelectionLedger } = await import('../../utils/sessionSelectionLedger.js');
        const sessionId = 'cccceeee-aaaa-4fff-8000-000011119942';
        noteSessionSelection(SLUG, sessionId, { model: 'claude-haiku-pick' });
        const park = peekSessionSelection(SLUG, sessionId)!;
        let written = false;
        let entryReads = 0;
        vi.mocked(sessionService.getSessionIndexEntry).mockImplementation(async () => {
          entryReads++;
          return entry(sessionId, written ? 'claude-haiku-pick' : 'claude-sonnet-old');
        });
        const prefs = await preferencesService.readPreferences();
        // The join-start read finished before the write; the write lands (and the pick-less
        // turn starts) while the idle path reads the permission memory.
        vi.mocked(preferencesService.readPreferences).mockImplementation(async () => {
          if (entryReads > 0 && !written) {
            written = true;
            clearSessionSelection(SLUG, sessionId, park);
            createHeadlessStream(sessionId, new AbortController());
          }
          return prefs;
        });
        try {
          const payload = await joinStatus(sessionId);
          expect(written).toBe(true);
          expect(payload).toMatchObject({ active: true, sessionId, claudeModel: 'claude-haiku-pick' });
        } finally {
          vi.mocked(preferencesService.readPreferences).mockReset();
          vi.mocked(preferencesService.readPreferences).mockResolvedValue(prefs);
          await finalizeStream(sessionId);
          resetSessionSelectionLedger();
          vi.mocked(sessionService.getSessionIndexEntry).mockReset();
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      }, 15000);

      it('no release during the join — the join-start entry stands, read once', async () => {
        const { sessionService } = await import('../../services/sessionService.js');
        const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
        const sessionId = 'cccceeee-aaaa-4fff-8000-000011119943';
        vi.mocked(sessionService.getSessionIndexEntry).mockReset();
        vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(entry(sessionId, 'claude-sonnet-record'));
        createHeadlessStream(sessionId, new AbortController());
        try {
          const payload = await joinStatus(sessionId);
          expect(payload).toMatchObject({ active: true, sessionId, claudeModel: 'claude-sonnet-record' });
          expect(vi.mocked(sessionService.getSessionIndexEntry).mock.calls.filter(([, sid]) => sid === sessionId)).toHaveLength(1);
        } finally {
          await finalizeStream(sessionId);
          vi.mocked(sessionService.getSessionIndexEntry).mockResolvedValue(null);
        }
      }, 15000);
    });
  });

  describe('BS-38: Hammoc MCP + permission cap on the codex path', () => {
    const MCP_NEW = 'ccccdddd-eeee-4fff-8aaa-bbbb00001111';
    const MCP_FORK_SRC = 'ccccdddd-eeee-4fff-8aaa-bbbb00002222';
    const CAP_SESSION = 'ccccdddd-eeee-4fff-8aaa-bbbb00003333';
    const CAP_SESSION_2 = 'ccccdddd-eeee-4fff-8aaa-bbbb00004444';
    const FORK_ASSIGNED = 'ccccdddd-eeee-4fff-8aaa-bbbb00005555';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
    });

    afterEach(() => {
      mockState.sessionProvider = 'claude';
    });

    async function connect(): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
    }

    it('issues a session token on a codex send and forwards hammocMcp into the codex ChatOptions', async () => {
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
        captured = options;
        return {};
      });
      await connect();
      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path', sessionId: MCP_NEW, provider: 'codex' });
      await new Promise((r) => setTimeout(r, 150));

      const hammocMcp = captured!.hammocMcp as { url: string; token: string };
      expect(hammocMcp.url).toMatch(/\/mcp$/);
      expect(mcpSessionRegistry.resolve(hammocMcp.token)?.sessionId).toBe(MCP_NEW);
      // idempotent per session — the same token Claude would get for this id
      expect(mcpSessionRegistry.issueForSession(MCP_NEW, { projectPath: '/valid/path' })).toBe(hammocMcp.token);
    });

    it('a codex fork gets its own detached token, rebound to the fork id at init (parent untouched)', async () => {
      mockState.sessionProvider = 'codex';
      const parentToken = mcpSessionRegistry.issueForSession(MCP_FORK_SRC, { projectPath: '/valid/path' });
      let forkToken = '';
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, callbacks: { onSessionInit?: (sid: string) => void }, options: Record<string, unknown>) => {
          forkToken = (options.hammocMcp as { token: string }).token;
          callbacks.onSessionInit?.(FORK_ASSIGNED);
          return {};
        },
      );
      await connect();
      clientSocket.emit('chat:send', { content: 'fork', workingDirectory: '/valid/path', sessionId: MCP_FORK_SRC, resume: true, forkSession: true });
      await new Promise((r) => setTimeout(r, 150));

      expect(forkToken).not.toBe('');
      expect(forkToken).not.toBe(parentToken);
      expect(mcpSessionRegistry.resolve(forkToken)?.sessionId).toBe(FORK_ASSIGNED);
      expect(mcpSessionRegistry.resolve(parentToken)?.sessionId).toBe(MCP_FORK_SRC);
    });

    it('derives the child-permission cap from the codex policies, not the inert Claude-axis mode', async () => {
      mockState.permissionMode = 'default';
      const seen: Array<string | undefined> = [];
      mockState.sendImpl = vi.fn().mockImplementation(async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
        seen.push(getSessionPermissionMode(options.sessionId as string));
        return {};
      });
      await connect();
      clientSocket.emit('chat:send', {
        content: 'hi', workingDirectory: '/valid/path', sessionId: CAP_SESSION, provider: 'codex',
        codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access',
      });
      await new Promise((r) => setTimeout(r, 150));
      clientSocket.emit('chat:send', {
        content: 'hi', workingDirectory: '/valid/path', sessionId: CAP_SESSION_2, provider: 'codex',
        codexApprovalPolicy: 'on-request', codexSandboxPolicy: 'danger-full-access',
      });
      await new Promise((r) => setTimeout(r, 150));

      expect(seen).toEqual(['bypassPermissions', 'default']);
    });

    it('a claude stream still reads its engine mode', async () => {
      mockState.permissionMode = 'acceptEdits';
      let seen: string | undefined;
      mockState.sendImpl = vi.fn().mockImplementation(async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
        seen = getSessionPermissionMode(options.sessionId as string);
        return {};
      });
      await connect();
      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path', sessionId: 'ccccdddd-eeee-4fff-8aaa-bbbb00006666' });
      await new Promise((r) => setTimeout(r, 150));
      expect(seen).toBe('acceptEdits');
      mockState.permissionMode = 'default';
    });

    // Story 61.1: the grade gate's ceiling — the engine plus the two readings above.
    it('getSessionCeiling: no stream is the unknown, narrowest ceiling', () => {
      expect(getSessionCeiling('no-such-session-61-1')).toEqual({
        provider: 'unknown',
        mode: 'default',
        codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' },
      });
    });

    it('getSessionCeiling: a codex stream reads its own approval × sandbox', async () => {
      let seen: unknown;
      mockState.sendImpl = vi.fn().mockImplementation(async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
        seen = getSessionCeiling(options.sessionId as string);
        return {};
      });
      await connect();
      clientSocket.emit('chat:send', {
        content: 'hi', workingDirectory: '/valid/path', sessionId: 'ccccdddd-eeee-4fff-8aaa-bbbb00006101', provider: 'codex',
        codexApprovalPolicy: 'on-request', codexSandboxPolicy: 'workspace-write',
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(seen).toEqual({
        provider: 'codex',
        mode: 'default',
        codex: { approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' },
      });
    });

    it('getSessionCeiling: a claude stream reads its engine mode on the Claude axis', async () => {
      mockState.permissionMode = 'plan';
      let seen: unknown;
      mockState.sendImpl = vi.fn().mockImplementation(async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
        seen = getSessionCeiling(options.sessionId as string);
        return {};
      });
      await connect();
      clientSocket.emit('chat:send', { content: 'hi', workingDirectory: '/valid/path', sessionId: 'ccccdddd-eeee-4fff-8aaa-bbbb00006102' });
      await new Promise((r) => setTimeout(r, 150));
      expect(seen).toMatchObject({ provider: 'claude', mode: 'plan' });
      mockState.permissionMode = 'default';
    });
  });

  describe('Story 41.5: codex fork guard split + history seed', () => {
    // Guard matrix implements the declared capability envelope
    // (forkFidelity:'partial' ⇔ HEAD fork allowed + past-point rejected;
    // rewindTail:false ⇔ rewind rejected) — see engineCapabilities.test.ts.
    const FORK_SRC = 'bbbbcccc-dddd-4eee-8fff-000011112222';
    const FORK_SRC_2 = 'bbbbcccc-dddd-4eee-8fff-000011113333';
    const FORK_SRC_3 = 'bbbbcccc-dddd-4eee-8fff-000011114444';
    const FORK_SRC_4 = 'bbbbcccc-dddd-4eee-8fff-000011115555';
    const FORK_SRC_5 = 'bbbbcccc-dddd-4eee-8fff-000011116666';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sessionProvider = 'codex';
      mockState.sessionMessages = null;
    });

    afterEach(() => {
      mockState.sessionProvider = 'claude';
      mockState.sessionMessages = null;
    });

    async function connect(): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
    }

    it('allows codex HEAD fork (resume+forkSession) and forwards forkSession into codex ChatOptions', async () => {
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      await connect();

      clientSocket.emit('chat:send', {
        content: 'fork from here',
        workingDirectory: '/valid/path',
        sessionId: FORK_SRC,
        resume: true,
        forkSession: true,
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(captured).not.toBeNull();
      expect(captured).toMatchObject({ resume: FORK_SRC, forkSession: true });
      expect('resumeSessionAt' in captured!).toBe(false);
      expect('rewindToMessageUuid' in captured!).toBe(false);
    });

    it('rejects codex past-point fork (forkSession + resumeSessionAt) with codexBranchNotSupported', async () => {
      await connect();
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', {
        content: 'fork from a past message',
        workingDirectory: '/valid/path',
        sessionId: FORK_SRC_2,
        resume: true,
        forkSession: true,
        resumeSessionAt: 'some-assistant-uuid',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('rejects codex edit-as-branch (bare resumeSessionAt)', async () => {
      await connect();
      const errorPromise = new Promise<{ code: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', {
        content: 'edit as branch',
        workingDirectory: '/valid/path',
        sessionId: FORK_SRC_3,
        resume: true,
        resumeSessionAt: 'some-assistant-uuid',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('rejects codex rewind (rewindToMessageUuid)', async () => {
      await connect();
      const errorPromise = new Promise<{ code: string }>((resolve) => {
        clientSocket.on('error', (e) => resolve(e));
      });

      clientSocket.emit('chat:send', {
        content: 'rewind',
        workingDirectory: '/valid/path',
        sessionId: FORK_SRC_4,
        resume: true,
        rewindToMessageUuid: 'some-message-uuid',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
    });

    it('seeds the fork-history buffer from the provider-routed full history + fork prompt', async () => {
      mockState.sessionMessages = {
        messages: [
          { id: 'm1', type: 'user', content: 'original question', timestamp: '2026-07-16T00:00:00Z' },
          { id: 'm2', type: 'assistant', content: 'original answer', timestamp: '2026-07-16T00:00:01Z' },
        ],
      };
      mockState.sendImpl = vi.fn(() => new Promise<never>(() => {})); // hold the stream open
      await connect();

      clientSocket.emit('chat:send', {
        content: 'fork prompt',
        workingDirectory: '/valid/path',
        sessionId: FORK_SRC_5,
        resume: true,
        forkSession: true,
      });
      await new Promise((r) => setTimeout(r, 150));

      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const { listRunningStreams } = await import('../websocket.js');
      // RU-01.2.1 v2 #13: the fork streams under its OWN provisional key until the
      // engine names it — the seed lands in the fork's buffer, never the parent's.
      const forkKey = listRunningStreams().map((s) => s.sessionId).find((id) => id.startsWith('pending-fork-'));
      expect(forkKey).toBeDefined();
      const buffer = sessionBufferManager.get(forkKey!);
      expect(buffer).toBeDefined();
      const contents = buffer!.messages.map((m) => m.content);
      expect(contents).toEqual(['original question', 'original answer', 'fork prompt']);
      expect(buffer!.messages[2].type).toBe('user');
      expect(sessionBufferManager.get(FORK_SRC_5)?.messages.map((m) => m.content) ?? []).not.toContain('fork prompt');
    });
  });

  describe('Codex orchestration identity and transcript regressions', () => {
    let sequence = 0;
    let rolloutPath: string;
    let rolloutStat: import('fs').Stats;
    const sessionId = () => `ac001111-1111-4111-8111-${String(++sequence).padStart(12, '0')}`;
    const axes = { model: 'gpt-6-astra', codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'read-only', codexEffort: 'high', codexServiceTier: 'priority' };

    beforeEach(async () => {
      vi.clearAllMocks();
      const actualFs = await vi.importActual<typeof import('fs')>('fs');
      rolloutPath = path.resolve(__dirname, '../../services/__tests__/fixtures/codex/rollout-snippet.jsonl');
      rolloutStat = actualFs.statSync(rolloutPath);
      mockState.codexRolloutLocator.mockReset().mockResolvedValue(rolloutPath);
      mockState.sessionProvider = 'codex';
      mockState.sessionIndexEntry = null;
      mockState.sessionMessages = { messages: [] };
      mockState.snippetPrompts = ['FIRST_SNIPPET', 'SECOND_SNIPPET'];
      vi.mocked(existsSync).mockImplementation(p => String(p) === '/valid/path' || String(p) === rolloutPath);
      vi.mocked(statSync).mockReturnValue(rolloutStat);
    });

    afterEach(() => {
      vi.useRealTimers();
      mockState.codexRolloutLocator.mockReset().mockResolvedValue(null);
      mockState.snippetPrompts = null;
      mockState.sessionProvider = 'claude';
      mockState.sessionIndexEntry = null;
      mockState.sessionMessages = null;
      vi.mocked(statSync).mockReset();
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('claude');
    });

    async function connect(): Promise<void> {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>(resolve => clientSocket.on('connect', resolve));
    }

    function finishOn(id: string): void {
      mockState.sendImpl = vi.fn(async (_content, callbacks) => {
        callbacks.onSessionInit(id, { model: 'gpt-6-astra' });
        return { done: true };
      });
    }

    it('surfaces a Codex resume failure without starting a fresh conversation', async () => {
      const id = sessionId();
      mockState.sessionIndexEntry = { sessionId: id, provider: 'codex', messageCount: 10 };
      mockState.sendImpl = vi.fn().mockRejectedValue(new Error('Codex RPC thread/resume timed out after 120000ms'));
      await connect();
      const errors = new Promise<{ code: string }>(resolve => clientSocket.once('error', resolve));
      const resumed = vi.fn();
      clientSocket.on('session:resumed', resumed);
      clientSocket.emit('chat:send', { content: 'CONTINUE', workingDirectory: '/valid/path', sessionId: id, resume: true, provider: 'codex' });
      expect(await errors).toMatchObject({ code: ERROR_CODES.CHAT_ERROR });
      expect(mockState.sendImpl).toHaveBeenCalledTimes(1);
      expect(mockState.sendImpl.mock.calls[0][2]).toMatchObject({ resume: id });
      expect(resumed).not.toHaveBeenCalled();
    });

    it('runs a new Codex snippet follow-up on the confirmed id with its captured settings', async () => {
      const provisional = sessionId();
      const confirmed = sessionId();
      finishOn(confirmed);
      await connect();
      const updates: Array<{ sessionId: string; items: Array<{ content: string }> }> = [];
      const completed: string[] = [];
      clientSocket.on('chain:update', update => updates.push(update));
      clientSocket.on('stream:complete-messages', payload => completed.push(payload.sessionId));
      clientSocket.emit('chat:send', { content: '%audit', workingDirectory: '/valid/path', sessionId: provisional, provider: 'codex', ...axes });
      await vi.waitFor(() => expect(completed.filter(id => id === confirmed)).toHaveLength(2), { timeout: 4000 });
      expect(mockState.sendImpl.mock.calls.map(call => call[0])).toEqual(['FIRST_SNIPPET', 'SECOND_SNIPPET']);
      expect(mockState.sendImpl.mock.calls[1][2]).toMatchObject({ resume: confirmed, ...axes });
      expect(updates.some(update => update.sessionId === confirmed && update.items.some(item => item.content === 'SECOND_SNIPPET'))).toBe(true);
      const oldState = new Promise<{ sessionId: string; items: unknown[] }>(resolve => {
        const onUpdate = (payload: { sessionId: string; items: unknown[] }) => {
          if (payload.sessionId === provisional) { clientSocket.off('chain:update', onUpdate); resolve(payload); }
        };
        clientSocket.on('chain:update', onUpdate);
      });
      clientSocket.emit('session:join', provisional, undefined, { forceReplay: true });
      expect(await oldState).toMatchObject({ sessionId: provisional, items: [] });
    }, 6000);

    it.each([true, false])('preserves raw snippet explicit native axes and omitted config axes (explicit=%s)', async explicit => {
      const id = sessionId();
      mockState.sessionIndexEntry = { sessionId: id, provider: 'codex', messageCount: 10 };
      finishOn(id);
      await connect();
      const completed: string[] = [];
      clientSocket.on('stream:complete-messages', payload => completed.push(payload.sessionId));
      const selected = explicit ? axes : { codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'read-only' };
      clientSocket.emit('chat:send', { content: '%audit', workingDirectory: '/valid/path', sessionId: id, resume: true, provider: 'codex', ...selected });
      await vi.waitFor(() => expect(completed).toHaveLength(2), { timeout: 4000 });
      const next = mockState.sendImpl.mock.calls[1][2];
      expect(next).toMatchObject({ resume: id, ...selected });
      expect(next).not.toHaveProperty('effort');
      if (!explicit) {
        expect(next.model).toBeUndefined();
        expect(next).not.toHaveProperty('codexEffort');
        expect(next).not.toHaveProperty('codexServiceTier');
      }
    }, 6000);

    it.each(['preferences', 'snippet'] as const)('appends to the confirmed queue when rekey happens during %s I/O', async stage => {
      const provisional = sessionId();
      const confirmed = sessionId();
      const { createHeadlessStream, rekeyStream, pushChainItems, finalizeStream } = await import('../websocket.js');
      const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
      stream.provider = 'codex';
      pushChainItems(provisional, ['BEFORE_REKEY'], { workingDirectory: '/valid/path' });
      await connect();
      const joined = new Promise<void>(resolve => clientSocket.once('stream:status', () => resolve()));
      clientSocket.emit('session:join', provisional);
      await joined;
      let release: () => void;
      if (stage === 'preferences') {
        const prefs = await preferencesService.getEffectivePreferences();
        vi.mocked(preferencesService.getEffectivePreferences).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(prefs); }));
      } else {
        mockState.snippetPrompts = new Promise(resolve => { release = () => resolve(['AFTER_REKEY']); });
      }
      vi.mocked(preferencesService.getEffectivePreferences).mockClear();
      vi.mocked(resolveSnippet).mockClear();
      const updates: Array<{ sessionId: string; items: Array<{ content: string }> }> = [];
      clientSocket.on('chain:update', update => updates.push(update));
      clientSocket.emit('chain:add', { sessionId: provisional, content: stage === 'snippet' ? '%audit' : 'AFTER_REKEY', workingDirectory: '/valid/path', ...axes });
      await vi.waitFor(() => expect(stage === 'snippet' ? resolveSnippet : preferencesService.getEffectivePreferences).toHaveBeenCalled());
      rekeyStream(stream, confirmed);
      release!();
      await vi.waitFor(() => expect(updates.some(update => update.sessionId === confirmed && update.items.some(item => item.content === 'AFTER_REKEY'))).toBe(true));
      expect(updates.filter(update => update.sessionId === confirmed).at(-1)?.items.map(item => item.content)).toEqual(['BEFORE_REKEY', 'AFTER_REKEY']);
      clientSocket.emit('chain:clear', { sessionId: confirmed });
      await vi.waitFor(() => expect(updates.filter(update => update.sessionId === confirmed).at(-1)?.items).toEqual([]));
      await finalizeStream(confirmed);
    });

    it('keeps the parent queue when a fork receives a new id', async () => {
      const parent = sessionId();
      const fork = sessionId();
      const { createHeadlessStream, rekeyStream, pushChainItems, finalizeStream } = await import('../websocket.js');
      const { stream } = createHeadlessStream(parent, new AbortController(), 'test-project');
      stream.provider = 'codex';
      stream.isFork = true;
      pushChainItems(parent, ['PARENT_ONLY'], { workingDirectory: '/valid/path' });
      rekeyStream(stream, fork);
      await connect();
      const parentQueue = new Promise<{ items: Array<{ content: string }> }>(resolve => clientSocket.once('chain:update', resolve));
      clientSocket.emit('session:join', parent);
      expect((await parentQueue).items.map(item => item.content)).toEqual(['PARENT_ONLY']);
      const cleared = new Promise<{ items: unknown[] }>(resolve => clientSocket.once('chain:update', resolve));
      clientSocket.emit('chain:clear', { sessionId: parent });
      expect((await cleared).items).toEqual([]);
      await finalizeStream(fork);
    });

    it.each([['preferences', 'switch'], ['snippet', 'disconnect']] as const)('does not enqueue after %s I/O if the viewer performs %s', async (stage, exit) => {
      const provisional = sessionId();
      const confirmed = sessionId();
      const other = sessionId();
      const { createHeadlessStream, rekeyStream, finalizeStream } = await import('../websocket.js');
      const { stream } = createHeadlessStream(provisional, new AbortController(), 'test-project');
      stream.provider = 'codex';
      await connect();
      const joined = new Promise<void>(resolve => clientSocket.once('stream:status', () => resolve()));
      clientSocket.emit('session:join', provisional);
      await joined;
      let release: () => void;
      if (stage === 'preferences') {
        const prefs = await preferencesService.getEffectivePreferences();
        vi.mocked(preferencesService.getEffectivePreferences).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(prefs); }));
      } else {
        mockState.snippetPrompts = new Promise(resolve => { release = () => resolve(['LATE_ITEM']); });
      }
      vi.mocked(preferencesService.getEffectivePreferences).mockClear();
      vi.mocked(resolveSnippet).mockClear();
      clientSocket.emit('chain:add', { sessionId: provisional, content: stage === 'snippet' ? '%audit' : 'LATE_ITEM', workingDirectory: '/valid/path' });
      await vi.waitFor(() => expect(stage === 'snippet' ? resolveSnippet : preferencesService.getEffectivePreferences).toHaveBeenCalled());
      if (exit === 'switch') {
        const switched = new Promise<void>(resolve => clientSocket.once('stream:status', () => resolve()));
        clientSocket.emit('session:join', other);
        await switched;
      } else {
        clientSocket.disconnect();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      rekeyStream(stream, confirmed);
      release!();
      await new Promise(resolve => setTimeout(resolve, 20));
      if (exit === 'disconnect') await connect();
      const queue = new Promise<{ items: unknown[] }>(resolve => clientSocket.once('chain:update', resolve));
      clientSocket.emit('session:join', confirmed);
      expect((await queue).items).toEqual([]);
      expect(mockState.sendImpl).not.toHaveBeenCalled();
      await finalizeStream(confirmed);
    });

    it('finishes a headless chain birth and drains remaining items under the assigned id', async () => {
      const provisional = sessionId();
      const confirmed = sessionId();
      const { pushChainItems } = await import('../websocket.js');
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('codex');
      finishOn(confirmed);
      await connect();
      const joined = new Promise<void>(resolve => clientSocket.once('stream:status', () => resolve()));
      clientSocket.emit('session:join', provisional);
      await joined;
      const completed: string[] = [];
      clientSocket.on('stream:complete-messages', payload => completed.push(payload.sessionId));
      pushChainItems(provisional, ['CHAIN_BIRTH', 'CHAIN_FOLLOWUP'], { workingDirectory: '/valid/path' });
      await vi.waitFor(() => expect(completed.filter(id => id === confirmed)).toHaveLength(2), { timeout: 5000 });
      expect(mockState.sendImpl.mock.calls.map(call => call[0])).toEqual(['CHAIN_BIRTH', 'CHAIN_FOLLOWUP']);
      expect(mockState.sendImpl.mock.calls[1][2]).toMatchObject({ resume: confirmed });
    }, 6500);

    it("a tool-chained item runs on Codex no wider than its creator's cap (project defaults are never × full access)", async () => {
      const provisional = sessionId();
      const confirmed = sessionId();
      const { pushChainItems } = await import('../websocket.js');
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('codex');
      finishOn(confirmed);
      await connect();
      const joined = new Promise<void>(resolve => clientSocket.once('stream:status', () => resolve()));
      clientSocket.emit('session:join', provisional);
      await joined;
      const completed: string[] = [];
      clientSocket.on('stream:complete-messages', payload => completed.push(payload.sessionId));
      pushChainItems(provisional, ['CAPPED'], {
        workingDirectory: '/valid/path',
        codexPolicyCap: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' },
      });
      await vi.waitFor(() => expect(completed).toContain(confirmed), { timeout: 5000 });
      expect(mockState.sendImpl.mock.calls[0][2]).toMatchObject({ codexApprovalPolicy: 'untrusted', codexSandboxPolicy: 'read-only' });
    }, 6500);

    it('waits for native rollout size stability before completing, without polling the Claude path', async () => {
      const id = sessionId();
      finishOn(id);
      let samples = 0;
      vi.mocked(statSync).mockImplementation(p => {
        expect(String(p)).toBe(rolloutPath);
        samples++;
        return { ...rolloutStat, size: rolloutStat.size + Math.min(samples, 3) } as import('fs').Stats;
      });
      await connect();
      const completed = new Promise<void>(resolve => clientSocket.once('stream:complete-messages', () => resolve()));
      const started = Date.now();
      clientSocket.emit('chat:send', { content: 'DONE', workingDirectory: '/valid/path', sessionId: id, provider: 'codex' });
      await completed;
      expect(samples).toBeGreaterThanOrEqual(6);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(mockState.codexRolloutLocator.mock.calls.filter(call => call[0] === 'test-project' && call[1] === id).length).toBeGreaterThanOrEqual(1);
    });

    it('keeps the bounded flush wait when the Codex rollout is absent', async () => {
      const id = sessionId();
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const reload = vi.spyOn(sessionBufferManager, 'reloadFromJSONL');
      mockState.codexRolloutLocator.mockResolvedValue(null);
      const { stream } = createHeadlessStream(id, new AbortController(), 'test-project');
      stream.provider = 'codex';
      vi.useFakeTimers();
      try {
        const completed = finalizeStream(id);
        await vi.advanceTimersByTimeAsync(4999);
        expect(reload).not.toHaveBeenCalled();
        expect(mockState.codexRolloutLocator).toHaveBeenCalledTimes(1); // the wait looked once, not on every tick
        await vi.advanceTimersByTimeAsync(101);
        await completed;
        expect(reload).toHaveBeenCalledTimes(1);
        // Story 66.2: the reload looks once more — the source stamp it measures before reading.
        expect(mockState.codexRolloutLocator).toHaveBeenCalledTimes(2);
        expect(statSync).not.toHaveBeenCalled();
      } finally { reload.mockRestore(); vi.useRealTimers(); }
    });

    it('preserves buffered output on an unreadable Codex rollout store', async () => {
      const id = sessionId();
      const { createHeadlessStream, finalizeStream } = await import('../websocket.js');
      const { sessionBufferManager } = await import('../../services/sessionBufferManager.js');
      const reload = vi.spyOn(sessionBufferManager, 'reloadFromJSONL');
      mockState.codexRolloutLocator.mockRejectedValue(new Error('EBUSY: native rollout directory unreadable'));
      const { stream } = createHeadlessStream(id, new AbortController(), 'test-project');
      stream.provider = 'codex';
      sessionBufferManager.addMessage(id, { id: 'retained', type: 'assistant', content: 'RETAINED OUTPUT', timestamp: new Date().toISOString() });
      try {
        await finalizeStream(id);
        expect(reload).not.toHaveBeenCalled();
        expect(sessionBufferManager.get(id)?.messages.some(message => message.content === 'RETAINED OUTPUT')).toBe(true);
        expect(statSync).not.toHaveBeenCalled();
      } finally { reload.mockRestore(); }
    });
  });

  describe('Chain drain codex policy replay', () => {
    // Regression pin: chain items on a codex session capture the codex-native
    // axes at chain:add and the drain replays them verbatim. Before the fix the
    // drain payload carried only the Claude vocabulary, so every drained turn
    // fell back to the engine's pinned 'untrusted' default and re-prompted for
    // approval regardless of the UI's never/danger-full-access setting.
    const CHAIN_CODEX = 'bbbbcccc-dddd-4eee-8fff-000011117777';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
      mockState.sessionProvider = 'codex';
      // Existing codex record — the drain's resume correction + provider
      // routing both read it (codex sessions are fileless, index entry only).
      mockState.sessionIndexEntry = { sessionId: CHAIN_CODEX, provider: 'codex' };
    });

    afterEach(() => {
      mockState.sessionProvider = 'claude';
      mockState.sessionIndexEntry = null;
    });

    it('replays codex axes captured at chain:add through the drained turn', async () => {
      let captured: Record<string, unknown> | null = null;
      mockState.sendImpl = vi.fn().mockImplementation(
        async (_c: string, _cb: unknown, options: Record<string, unknown>) => {
          captured = options;
          return {};
        },
      );
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));

      clientSocket.emit('session:join', CHAIN_CODEX);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chain:add', {
        sessionId: CHAIN_CODEX,
        content: 'chained turn',
        workingDirectory: '/valid/path',
        codexSandboxPolicy: 'danger-full-access',
        codexApprovalPolicy: 'never',
        codexEffort: 'high',
        codexServiceTier: 'priority',
      });

      // Idle session → the drain timer fires after ~1s and runs handleChatSend headlessly.
      await vi.waitFor(() => expect(mockState.sendImpl).toHaveBeenCalled(), { timeout: 4000 });
      expect(captured).toMatchObject({
        resume: CHAIN_CODEX,
        codexSandboxPolicy: 'danger-full-access',
        codexApprovalPolicy: 'never',
        codexEffort: 'high',
        codexServiceTier: 'priority',
      });
      // Claude thinking effort must not leak into codex ChatOptions.
      expect('effort' in captured!).toBe(false);
    });
  });

  describe('Story 4.6: Message Type Events', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should emit message:chunk for text chunks', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: {
          onSessionInit?: (sessionId: string) => void;
          onTextChunk?: (chunk: { sessionId: string; messageId: string; content: string; done: boolean }) => void;
        }) => {
          callbacks.onSessionInit?.('session-123');
          callbacks.onTextChunk?.({
            sessionId: 'session-123',
            messageId: 'msg-1',
            content: 'Hello',
            done: false,
          });
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const chunkPromise = new Promise<{ content: string }>((resolve) => {
        clientSocket.on('message:chunk', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Hello Claude',
        workingDirectory: '/valid/path',
      });

      const chunk = await chunkPromise;

      expect(chunk.content).toBe('Hello');
    });

    it('should emit tool:call for tool use', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: {
          onSessionInit?: (sessionId: string) => void;
          onToolUse?: (toolCall: { id: string; name: string; input: Record<string, unknown> }) => void;
        }) => {
          callbacks.onSessionInit?.('session-123');
          callbacks.onToolUse?.({
            id: 'tool-call-1',
            name: 'Read',
            input: { file_path: '/path/to/file.ts' },
          });
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const toolCallPromise = new Promise<{ id: string; name: string }>((resolve) => {
        clientSocket.on('tool:call', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Read the file',
        workingDirectory: '/valid/path',
      });

      const toolCall = await toolCallPromise;

      expect(toolCall.id).toBe('tool-call-1');
      expect(toolCall.name).toBe('Read');
    });

    it('should emit tool:result for tool results', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: {
          onSessionInit?: (sessionId: string) => void;
          onToolResult?: (toolCallId: string, result: { success: boolean; output?: string }) => void;
        }) => {
          callbacks.onSessionInit?.('session-123');
          callbacks.onToolResult?.('tool-call-1', { success: true, output: 'file contents' });
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const toolResultPromise = new Promise<{ toolCallId: string; result: { success: boolean } }>((resolve) => {
        clientSocket.on('tool:result', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Read the file',
        workingDirectory: '/valid/path',
      });

      const toolResult = await toolResultPromise;

      expect(toolResult.toolCallId).toBe('tool-call-1');
      expect(toolResult.result.success).toBe(true);
    });

    it('should emit session:created and context:usage for completed messages', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const mockUsage = {
        inputTokens: 100,
        outputTokens: 50,
      };

      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: {
          onSessionInit?: (sessionId: string, metadata?: Record<string, unknown>) => void;
          onComplete?: (response: { id: string; sessionId: string; content: string; usage?: unknown }) => void;
        }) => {
          callbacks.onSessionInit?.('session-123', {});
          callbacks.onComplete?.({
            id: 'response-1',
            sessionId: 'session-123',
            content: 'Task completed',
            usage: mockUsage,
          });
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const createdPromise = new Promise<{ sessionId: string }>((resolve) => {
        clientSocket.on('session:created', (data) => resolve(data));
      });

      const usagePromise = new Promise<Record<string, unknown>>((resolve) => {
        clientSocket.on('context:usage', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Complete the task',
        workingDirectory: '/valid/path',
      });

      const created = await createdPromise;
      expect(created.sessionId).toBe('session-123');

      const usage = await usagePromise;
      expect(usage).toEqual(mockUsage);
    });
  });

  describe('Story 5.6: context:usage event', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should emit context:usage when response has usage data', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      const mockUsage = {
        inputTokens: 150000,
        outputTokens: 500,
        cacheReadInputTokens: 80000,
        cacheCreationInputTokens: 5000,
        totalCostUSD: 0.05,
        contextWindow: 200000,
      };
      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: {
          onSessionInit?: (sessionId: string) => void;
          onComplete?: (response: { id: string; sessionId: string; content: string; usage?: unknown }) => void;
        }) => {
          callbacks.onSessionInit?.('session-123');
          callbacks.onComplete?.({
            id: 'response-1',
            sessionId: 'session-123',
            content: 'Done',
            usage: mockUsage,
          });
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const usagePromise = new Promise<Record<string, unknown>>((resolve) => {
        clientSocket.on('context:usage', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      const usage = await usagePromise;

      expect(usage).toEqual(mockUsage);
    });

    it('should not emit context:usage when response has no usage data', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, callbacks: {
          onSessionInit?: (sessionId: string) => void;
          onComplete?: (response: { id: string; sessionId: string; content: string }) => void;
        }) => {
          callbacks.onSessionInit?.('session-123');
          callbacks.onComplete?.({
            id: 'response-1',
            sessionId: 'session-123',
            content: 'Done',
          });
          return {};
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      let usageReceived = false;
      clientSocket.on('context:usage', () => {
        usageReceived = true;
      });

      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      // Wait to ensure no context:usage event is emitted
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(usageReceived).toBe(false);
    });
  });

  describe('Story 5.4: chat:abort event handler', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should abort active request when chat:abort is received', async () => {
      vi.mocked(existsSync).mockReturnValue(true);



      let capturedAbortController: AbortController | null = null;

      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, _callbacks: unknown, options: { abortController?: AbortController }) => {
          capturedAbortController = options.abortController || null;
          // Simulate long-running operation
          return new Promise((_resolve, reject) => {
            if (capturedAbortController) {
              capturedAbortController.signal.addEventListener('abort', () => {
                reject(new Error('Aborted'));
              });
            }
          });
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      // Start a chat request
      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      // Wait for handler to start processing
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Emit abort
      clientSocket.emit('chat:abort');

      // Wait for abort to be processed
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify the abort controller was aborted with 'user-abort' reason
      expect(capturedAbortController).toBeInstanceOf(AbortController);
      expect(capturedAbortController!.signal.aborted).toBe(true);
      expect(capturedAbortController!.signal.reason).toBe('user-abort');
    });

    it('should be no-op when no active request exists', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      // Emit abort without any active chat:send — should not throw
      clientSocket.emit('chat:abort');

      // Wait to ensure no errors
      await new Promise((resolve) => setTimeout(resolve, 100));

      // If we reach here, no error was thrown — test passes
      expect(true).toBe(true);
    });

    it('should not emit error event on user-initiated abort', async () => {
      vi.mocked(existsSync).mockReturnValue(true);


      const { AbortedError } = await import('../../utils/errors.js');

      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, _callbacks: unknown, options: { abortController?: AbortController }) => {
          return new Promise((_resolve, reject) => {
            if (options.abortController) {
              options.abortController.signal.addEventListener('abort', () => {
                reject(new AbortedError());
              });
            }
          });
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errors: { code: string; message: string }[] = [];
      clientSocket.on('error', (error) => errors.push(error));

      // Start a chat request
      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      // Wait for handler to start
      await new Promise((resolve) => setTimeout(resolve, 50));

      // User-initiated abort
      clientSocket.emit('chat:abort');

      // Wait for processing
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Should NOT have received any error events
      expect(errors).toHaveLength(0);
    });

    it('should NOT abort active stream on disconnect (stream survives for reconnection)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      let capturedAbortController: AbortController | null = null;

      mockState.sendImpl =vi.fn().mockImplementation(
        async (_content: string, _callbacks: unknown, options: { abortController?: AbortController }) => {
          capturedAbortController = options.abortController || null;
          return new Promise((_resolve, reject) => {
            if (capturedAbortController) {
              capturedAbortController.signal.addEventListener('abort', () => {
                reject(new Error('Aborted'));
              });
            }
          });
        }
      );

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      // Start a chat request
      clientSocket.emit('chat:send', {
        content: 'Hello',
        workingDirectory: '/valid/path',
      });

      // Wait for handler to start
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Disconnect
      clientSocket.disconnect();

      // Wait for disconnect to be processed
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Stream should NOT be aborted — it survives disconnects for reconnection support.
      // The activity timeout will eventually abort it if no client reconnects.
      expect(capturedAbortController).toBeInstanceOf(AbortController);
      expect(capturedAbortController!.signal.aborted).toBe(false);
    });
  });

  // Story 20.1: Dashboard WebSocket events
  describe('Dashboard subscribe/unsubscribe', () => {
    it('never broadcasts the representative residence (Story 60.1)', async () => {
      const { triggerDashboardStatusChange } = await import('../websocket.js');
      const { getRepresentativeResidenceSlug } = await import('../../utils/representativeResidence.js');
      mockGetProjectStatus.mockClear();

      triggerDashboardStatusChange(getRepresentativeResidenceSlug());
      triggerDashboardStatusChange('ordinary-project-60-1');
      await new Promise((resolve) => setTimeout(resolve, 450));

      expect(mockGetProjectStatus).toHaveBeenCalledWith('ordinary-project-60-1');
      expect(mockGetProjectStatus).not.toHaveBeenCalledWith(getRepresentativeResidenceSlug());
    });

    // RU-01.2.1 v2 #41: a broadcast scheduled by a terminal/turn the project deletion
    // closed runs after the project is gone — "nothing to send", not an error.
    it('skips a removed project without logging an error, but still logs real failures (RU-01.2.1 #41)', async () => {
      const { triggerDashboardStatusChange } = await import('../websocket.js');
      const { createLogger } = await import('../../utils/logger.js');
      // The logger mock hands every module the same object; earlier clearAllMocks calls
      // wipe mock.results, so fetch it by calling the (kept) implementation.
      const mockLogger = createLogger('websocket');
      const broadcastErrors = () => vi.mocked(mockLogger.error).mock.calls
        .filter((c: unknown[]) => String(c[0]).startsWith('Failed to broadcast dashboard status'));
      vi.mocked(mockLogger.error).mockClear();

      mockGetProjectStatus.mockRejectedValueOnce(
        Object.assign(new Error('Project not found: removed-41'), { code: 'PROJECT_NOT_FOUND' }));
      triggerDashboardStatusChange('removed-41');
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(mockGetProjectStatus).toHaveBeenCalledWith('removed-41');
      expect(broadcastErrors()).toHaveLength(0);

      mockGetProjectStatus.mockRejectedValueOnce(new Error('index read failed'));
      triggerDashboardStatusChange('broken-41');
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(broadcastErrors()).toHaveLength(1);
      expect(String(broadcastErrors()[0][0])).toContain('broken-41');
    });

    it('should join dashboard room on dashboard:subscribe', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify by checking server-side room membership
      const rooms = ioServer.sockets.adapter.rooms.get('dashboard');
      expect(rooms).toBeDefined();
      expect(rooms!.size).toBe(1);
    });

    it('should leave dashboard room on dashboard:unsubscribe', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      clientSocket.emit('dashboard:unsubscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      const rooms = ioServer.sockets.adapter.rooms.get('dashboard');
      // Room should be empty or deleted
      expect(rooms?.size ?? 0).toBe(0);
    });

    it('should clean up dashboard room on disconnect', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      clientSocket.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 100));

      const rooms = ioServer.sockets.adapter.rooms.get('dashboard');
      expect(rooms?.size ?? 0).toBe(0);
    });

    it('should emit dashboard:status-change only to dashboard room', async () => {
      // Client 1: subscribed to dashboard
      const client1 = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      // Client 2: NOT subscribed to dashboard
      const client2 = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await Promise.all([
        new Promise<void>((resolve) => client1.on('connect', () => resolve())),
        new Promise<void>((resolve) => client2.on('connect', () => resolve())),
      ]);

      client1.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      let client1Received = false;
      let client2Received = false;

      client1.on('dashboard:status-change', () => { client1Received = true; });
      client2.on('dashboard:status-change', () => { client2Received = true; });

      // Emit directly to dashboard room to test room isolation
      ioServer.to('dashboard').emit('dashboard:status-change', {
        projectSlug: 'test',
        status: {
          projectSlug: 'test',
          activeSessionCount: 0,
          totalSessionCount: 0,
          queueStatus: 'idle',
          terminalCount: 0,
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(client1Received).toBe(true);
      expect(client2Received).toBe(false);

      client1.disconnect();
      client2.disconnect();
    });

    it('should debounce rapid status changes (300ms)', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      let receivedCount = 0;
      clientSocket.on('dashboard:status-change', () => { receivedCount++; });

      // Import the trigger function indirectly by triggering terminal events
      // which internally call triggerDashboardStatusChange
      const { ptyService } = await import('../../services/ptyService.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.mocked(ptyService.createSession).mockReturnValue({ terminalId: 'term-debounce-1', shell: 'bash' } as any);
      vi.mocked(ptyService.onData).mockImplementation(() => {});
      vi.mocked(ptyService.onExit).mockImplementation(() => {});

      // The coalescing contract needs all three triggers to land inside ONE 300ms window
      // server-side — real sockets under load can spread a same-tick burst past it, which
      // (correctly) yields two broadcasts. That's a failed ATTEMPT, not a failed contract:
      // retry the burst a few times and assert the coalesced outcome once observed.
      //
      // Deadlines follow the same reasoning as the terminal:close test below. The history,
      // correctly: the 2026-07-12 deflake pass (5498945b) set BOTH tests to 2000ms; a later
      // commit (39659aef, 2026-07-28) raised only terminal:close to 15000ms and DELIBERATELY
      // left this one alone, cautioning that making it pass under load must not come from
      // relaxing the coalescing contract itself. The widened deadlines answer that caution
      // rather than overrule it: the exact toBe(1), the 3-attempt bound and the 400ms settle
      // window are untouched — only DELIVERY deadlines moved. The failure they fix is
      // "expected 0 to be greater than or equal to 1" at 2000ms in loaded full-suite runs
      // (2 of 3 consecutive full runs on one host; load-dependent — a quiet host may not
      // reproduce): the round trip server timer → dashboardService → socket emit → client
      // had not completed, a latency failure, not a coalescing failure. A genuine coalescing
      // regression still fails — split broadcasts land inside the settle window and break
      // toBe(1). The retry loop additionally needs a per-test budget, because vitest's 5s
      // default cannot hold three attempts that each wait out a 300ms debounce plus a 400ms
      // settle under load; the loop could never run to completion, so the deflaking it was
      // written to provide never actually applied. waitFor resolves the moment its condition
      // holds, so generous ceilings cost nothing on the happy path.
      let attempts = 0;
      for (;;) {
        attempts++;
        receivedCount = 0;
        const callsBefore = vi.mocked(ptyService.createSession).mock.calls.length;
        clientSocket.emit('terminal:create', { projectSlug: 'test-project' });
        clientSocket.emit('terminal:create', { projectSlug: 'test-project' });
        clientSocket.emit('terminal:create', { projectSlug: 'test-project' });
        // All three arrived server-side…
        await vi.waitFor(() => {
          expect(vi.mocked(ptyService.createSession).mock.calls.length).toBe(callsBefore + 3);
        }, { timeout: 15000 });
        // …and at least one debounced broadcast fired.
        await vi.waitFor(() => { expect(receivedCount).toBeGreaterThanOrEqual(1); }, { timeout: 15000 });
        // Settle a full extra window so a straggler broadcast (split burst) is counted.
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (receivedCount === 1 || attempts >= 3) break;
      }
      expect(receivedCount).toBe(1);
    }, 30000);

    it('should debounce per-project independently', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      const receivedSlugs: string[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      clientSocket.on('dashboard:status-change', (data: any) => {
        receivedSlugs.push(data.projectSlug);
      });

      mockGetProjectStatus.mockImplementation(async (slug: string) => ({
        projectSlug: slug,
        activeSessionCount: 0,
        totalSessionCount: 0,
        queueStatus: 'idle' as const,
        terminalCount: 0,
      }));

      const { ptyService } = await import('../../services/ptyService.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.mocked(ptyService.createSession).mockReturnValue({ terminalId: 'term-iso-1', shell: 'bash' } as any);
      vi.mocked(ptyService.onData).mockImplementation(() => {});
      vi.mocked(ptyService.onExit).mockImplementation(() => {});

      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.resolveProjectPath).mockResolvedValue('/mock/path');

      // Trigger for project-A
      clientSocket.emit('terminal:create', { projectSlug: 'project-a' });
      // Trigger for project-B
      clientSocket.emit('terminal:create', { projectSlug: 'project-b' });

      // Wait for debounce to fire
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Both projects should get separate broadcasts
      expect(receivedSlugs).toContain('project-a');
      expect(receivedSlugs).toContain('project-b');
    });

    it('RU-09.1.2 v2 #39: a status broadcast carries the queueStatus a 1.9.0 screen needs', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      const received = new Promise<unknown>((resolve) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        clientSocket.on('dashboard:status-change', (data: any) => {
          if (data.projectSlug === 'legacy-screen-project') resolve(data);
        });
      });

      const row = { projectSlug: 'legacy-screen-project', activeSessionCount: 0, totalSessionCount: 0, terminalCount: 0 };
      mockGetProjectStatus.mockImplementation(async () => row);

      const { ptyService } = await import('../../services/ptyService.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.mocked(ptyService.createSession).mockReturnValue({ terminalId: 'term-legacy-1', shell: 'bash' } as any);
      vi.mocked(ptyService.onData).mockImplementation(() => {});
      vi.mocked(ptyService.onExit).mockImplementation(() => {});

      const { projectService } = await import('../../services/projectService.js');
      vi.mocked(projectService.resolveProjectPath).mockResolvedValue('/mock/path');

      clientSocket.emit('terminal:create', { projectSlug: 'legacy-screen-project' });

      await expect(received).resolves.toEqual({
        projectSlug: 'legacy-screen-project',
        status: { ...row, queueStatus: 'idle' },
      });
    }, 15000);

    // RU-12.2 v2 verify7 #24: output flow control — the drawn-output report reaches
    // the PTY service for this socket's own subscription; malformed reports do not.
    it('passes terminal:ack to the PTY service for this socket', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });
      const { ptyService } = await import('../../services/ptyService.js');

      clientSocket.emit('terminal:ack', { terminalId: 'term-ack-1', bytes: 'nope' });
      clientSocket.emit('terminal:ack', { terminalId: 'term-ack-1', bytes: 4096 });

      await vi.waitFor(() => {
        expect(ptyService.acknowledge).toHaveBeenCalledWith('term-ack-1', clientSocket.id, 4096);
      });
      expect(ptyService.acknowledge).toHaveBeenCalledTimes(1);
    });

    it('should trigger dashboard status change on terminal:close', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      let received = false;
      clientSocket.on('dashboard:status-change', () => { received = true; });

      // Mock ptyService.getSession to return session data with projectSlug
      const { ptyService } = await import('../../services/ptyService.js');
      vi.mocked(ptyService.getSession).mockReturnValue({
        terminalId: 'term-close-1',
        projectSlug: 'test-project',
        shell: 'bash',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      clientSocket.emit('terminal:close', { terminalId: 'term-close-1' });

      // Wait for the debounced broadcast (fixed 500ms raced the real 300ms timer
      // under load). The deadline has to cover far more than the 300ms debounce:
      // the round trip is server timer → dashboardService → socket emit → client,
      // and in a full-suite run this file competes with ~170 others for cores and
      // heap, so scheduling latency and GC pauses dominate. 2000ms was still tight
      // enough to lose that race intermittently. waitFor resolves the moment the
      // flag flips, so a generous ceiling costs nothing on the happy path.
      await vi.waitFor(() => { expect(received).toBe(true); }, { timeout: 15000 });
      expect(ptyService.getSession).toHaveBeenCalledWith('term-close-1');
    });

    it('should trigger dashboard status change on terminal:exit (natural PTY exit)', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('dashboard:subscribe');
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Capture the onExit callback
      let capturedOnExit: ((exitCode: number) => void) | null = null;
      const { ptyService } = await import('../../services/ptyService.js');
      const { projectService } = await import('../../services/projectService.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.mocked(ptyService.createSession).mockReturnValue({ terminalId: 'term-exit-1', shell: 'bash' } as any);
      vi.mocked(ptyService.onData).mockImplementation(() => {});
      vi.mocked(ptyService.onExit).mockImplementation((_id, _subscriberId, cb) => {
        capturedOnExit = cb;
      });
      vi.mocked(projectService.resolveProjectPath).mockResolvedValue('/mock/path');
      mockGetProjectStatus.mockResolvedValue({
        projectSlug: 'test-project',
        activeSessionCount: 0,
        totalSessionCount: 0,
        queueStatus: 'idle' as const,
        terminalCount: 0,
      });

      clientSocket.emit('terminal:create', { projectSlug: 'test-project' });
      // Wait for terminal:create handler + debounce to fully complete
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Verify onExit callback was captured
      expect(capturedOnExit).not.toBeNull();

      // Use a promise that resolves on dashboard:status-change to avoid timing issues
      const exitDashboardEvent = new Promise<void>((resolve) => {
        const timeout = setTimeout(() => resolve(), 2000);
        clientSocket.on('dashboard:status-change', () => {
          clearTimeout(timeout);
          resolve();
        });
      });

      // Simulate natural PTY exit
      capturedOnExit!(0);

      await exitDashboardEvent;
      // If we reach here, the event was received (or 2s timeout)
      expect(mockGetProjectStatus).toHaveBeenCalledWith('test-project');
    });

    it('acks a reattach with reattached:true, subscribes per-socket, creates nothing (ISSUE-121)', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const { ptyService } = await import('../../services/ptyService.js');
      vi.mocked(ptyService.createSession).mockClear();
      vi.mocked(ptyService.onData).mockClear();
      vi.mocked(ptyService.getSession).mockReturnValue({
        terminalId: 'term-reattach-1',
        projectSlug: 'test-project',
        shell: 'bash',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      const ack = await new Promise<{ terminalId: string; shell: string; reattached?: boolean }>(
        (resolve) => {
          clientSocket.on('terminal:created', resolve);
          clientSocket.emit('terminal:create', {
            projectSlug: 'test-project',
            terminalId: 'term-reattach-1',
          });
        },
      );

      expect(ack.reattached).toBe(true);
      expect(ack.terminalId).toBe('term-reattach-1');
      expect((ack as { projectSlug?: string }).projectSlug).toBe('test-project');
      expect(ptyService.createSession).not.toHaveBeenCalled();
      // Subscription is keyed by this socket's id — it shares the PTY's output
      // instead of stealing the (formerly single) slot from other sockets.
      expect(ptyService.onData).toHaveBeenCalledWith(
        'term-reattach-1',
        clientSocket.id,
        expect.any(Function),
      );
    });

    it('acks a fresh create without the reattached flag', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });
      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const { ptyService } = await import('../../services/ptyService.js');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.mocked(ptyService.createSession).mockReturnValue({ terminalId: 'term-fresh-1', shell: 'bash' } as any);

      const ack = await new Promise<{ terminalId: string; shell: string; reattached?: boolean }>(
        (resolve) => {
          clientSocket.on('terminal:created', resolve);
          clientSocket.emit('terminal:create', { projectSlug: 'test-project' });
        },
      );

      expect(ack.terminalId).toBe('term-fresh-1');
      expect(ack.reattached).toBeUndefined();
      // RU-12.2 v2 #3: the ack names its project so a late one can't land in another project
      expect((ack as { projectSlug?: string }).projectSlug).toBe('test-project');
    });
  });

  describe('session:rewind-files event handler', () => {
    const VALID_SESSION_UUID = '12345678-1234-1234-1234-123456789abc';
    const VALID_MSG_UUID = 'abcdef01-abcd-abcd-abcd-abcdef012345';

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(existsSync).mockReturnValue(true);
    });

    it('should emit error event when validation fails (missing sessionId)', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (error) => resolve(error));
      });

      clientSocket.emit('session:rewind-files', {
        sessionId: '',
        workingDirectory: '/valid/path',
        messageUuid: VALID_MSG_UUID,
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    });

    it('should emit session:rewind-result {success:true} when canRewind is true', async () => {
      mockState.rewindImpl.mockResolvedValue({
        canRewind: true,
        filesChanged: ['src/index.ts', 'src/utils.ts'],
        insertions: 10,
        deletions: 5,
      });

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const resultPromise = new Promise<{ success: boolean; dryRun: boolean; filesChanged?: string[] }>((resolve) => {
        clientSocket.on('session:rewind-result', (data) => resolve(data));
      });

      // Join session room before rewind (required by room membership check)
      clientSocket.emit('session:join', VALID_SESSION_UUID);
      // Allow server to process the join before emitting rewind
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('session:rewind-files', {
        sessionId: VALID_SESSION_UUID,
        workingDirectory: '/valid/path',
        messageUuid: VALID_MSG_UUID,
        dryRun: true,
      });

      const result = await resultPromise;
      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.filesChanged).toEqual(['src/index.ts', 'src/utils.ts']);
      // Handler delegated to the engine's rewind op with the right params
      expect(mockState.rewindImpl).toHaveBeenCalledWith({
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
        dryRun: true,
      });
    });

    it('should silently reject rewind when socket has not joined the session room', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      // Do NOT join session room — emit rewind directly
      clientSocket.emit('session:rewind-files', {
        sessionId: VALID_SESSION_UUID,
        workingDirectory: '/valid/path',
        messageUuid: VALID_MSG_UUID,
        dryRun: true,
      });

      // Wait enough time for handler to potentially fire
      await new Promise((r) => setTimeout(r, 200));

      // The engine's rewind op must never be reached — the room gate short-circuits first
      expect(mockState.rewindImpl).not.toHaveBeenCalled();
    });

    it('should emit session:rewind-result {success:false} when canRewind is false', async () => {
      mockState.rewindImpl.mockResolvedValue({
        canRewind: false,
        error: 'No checkpoint available for this message',
      });

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const resultPromise = new Promise<{ success: boolean; dryRun: boolean; error?: string }>((resolve) => {
        clientSocket.on('session:rewind-result', (data) => resolve(data));
      });

      // Join session room before rewind (required by room membership check)
      clientSocket.emit('session:join', VALID_SESSION_UUID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('session:rewind-files', {
        sessionId: VALID_SESSION_UUID,
        workingDirectory: '/valid/path',
        messageUuid: VALID_MSG_UUID,
        dryRun: false,
      });

      const result = await resultPromise;
      expect(result.success).toBe(false);
      expect(result.dryRun).toBe(false);
      expect(result.error).toBe('No checkpoint available for this message');
      // Handler delegated to the engine with dryRun:false
      expect(mockState.rewindImpl).toHaveBeenCalledWith({
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
        dryRun: false,
      });
    });

    // RU-01.2.1 v2 #37: the SDK's real rewind answers only `skippedLinks` (no file stats) — the
    // handler must pass it on, or the screen reports every file restored when some were not.
    const realRewindResult = async (): Promise<Record<string, unknown>> => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => { clientSocket.on('connect', () => resolve()); });
      const resultPromise = new Promise<Record<string, unknown>>((resolve) => {
        clientSocket.on('session:rewind-result', (data) => resolve(data));
      });
      clientSocket.emit('session:join', VALID_SESSION_UUID);
      await new Promise((r) => setTimeout(r, 50));
      clientSocket.emit('session:rewind-files', {
        sessionId: VALID_SESSION_UUID,
        workingDirectory: '/valid/path',
        messageUuid: VALID_MSG_UUID,
        dryRun: false,
      });
      return resultPromise;
    };

    it('passes on skippedLinks of a real rewind that left some files as they were (RU-01.2.1 v2 #37)', async () => {
      mockState.rewindImpl.mockImplementation(async (opts: { dryRun?: boolean }) =>
        opts.dryRun ? { canRewind: true, filesChanged: ['src/b.ts'] } : { canRewind: true, skippedLinks: 1 });
      const result = await realRewindResult();
      // RU-03.1 v2 verify9 신규-A: with the paths still differing right after the apply.
      expect(result).toEqual({ success: true, dryRun: false, skippedLinks: 1, stillChanged: ['src/b.ts'] });
    });

    // RU-03.1 v2 verify9 신규-A: the skip count also takes in unchanged tracked files with a link at
    // their path; a re-preview right after the apply tells which files were really left.
    it('re-previews after an apply that skipped files and sends the paths still differing; none = empty list', async () => {
      mockState.rewindImpl.mockImplementation(async (opts: { dryRun?: boolean }) =>
        opts.dryRun ? { canRewind: true, filesChanged: [] } : { canRewind: true, skippedLinks: 2 });
      const result = await realRewindResult();
      expect(result).toEqual({ success: true, dryRun: false, skippedLinks: 2, stillChanged: [] });
      expect(mockState.rewindImpl.mock.calls.map((c: unknown[]) => (c[0] as { dryRun: boolean }).dryRun)).toEqual([false, true]);
    });

    // RU-03.1 v2 verify10 신규-A: the check calls the engine directly, past the entry log line —
    // without a line of its own nothing outside shows it ran (scenario C-09-01 E1-c reads this).
    it('logs the post-apply check with the number of files still differing', async () => {
      const { createLogger } = await import('../../utils/logger.js');
      const mockLogger = createLogger('websocket');
      vi.mocked(mockLogger.info).mockClear();
      mockState.rewindImpl.mockImplementation(async (opts: { dryRun?: boolean }) =>
        opts.dryRun ? { canRewind: true, filesChanged: ['src/b.ts'] } : { canRewind: true, skippedLinks: 1 });
      await realRewindResult();
      expect(mockLogger.info).toHaveBeenCalledWith(
        `session:rewind-files post-apply check sessionId=${VALID_SESSION_UUID}, stillChanged=1`,
      );
    });

    it('a failing re-preview leaves the apply a success, without the still-differing list', async () => {
      mockState.rewindImpl.mockImplementation(async (opts: { dryRun?: boolean }) => {
        if (opts.dryRun) throw new Error('engine went away');
        return { canRewind: true, skippedLinks: 1 };
      });
      const result = await realRewindResult();
      expect(result).toEqual({ success: true, dryRun: false, skippedLinks: 1 });
    });

    it('keeps the plain success shape when a real rewind skipped nothing (RU-01.2.1 v2 #37)', async () => {
      mockState.rewindImpl.mockResolvedValue({ canRewind: true, skippedLinks: 0 });
      const result = await realRewindResult();
      expect(result).toEqual({ success: true, dryRun: false });
      // No skip, no re-preview.
      expect(mockState.rewindImpl).toHaveBeenCalledTimes(1);
    });
  });

  // Story 25.9: session:generate-summary tests
  describe('session:generate-summary event handler', () => {
    const VALID_SESSION_UUID = '12345678-1234-1234-1234-123456789abc';
    const VALID_MSG_UUID = 'abcdef01-abcd-abcd-abcd-abcdef012345';
    // RU-01.2.1 v2 #47 (ⓒ): the summary goes into the new branch behind a fixed header. The
    // `fs` mock leaves the server bundles empty in this file, so each language gets a marker
    // header of its own here — the wording itself is pinned in i18n.summaryHeader.test.ts.
    const HEADERS: Record<string, string> = { en: 'EN-SUMMARY-HEADER', ko: 'KO-SUMMARY-HEADER' };
    beforeAll(() => {
      for (const [lng, header] of Object.entries(HEADERS)) {
        i18next.addResourceBundle(lng, 'server', { ws: { summary: { continuationHeader: header } } }, true, true);
      }
    });
    const withHeader = (summary: string, lang = 'en'): string => `${HEADERS[lang]}\n\n${summary}`;

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('should emit summary-result with error for invalid messageUuid format', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      const resultPromise = new Promise<{ messageUuid: string; error?: string }>((resolve) => {
        clientSocket.on('session:summary-result', (data) => resolve(data));
      });

      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: 'not-a-uuid',
      });

      const result = await resultPromise;
      expect(result.error).toBe('Invalid messageUuid format');
    });

    it('should respond with error when socket is not in session room', async () => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      // Don't join session room — just emit
      const resultPromise = new Promise<{ messageUuid: string; error?: string }>((resolve) => {
        clientSocket.on('session:summary-result', (data) => resolve(data));
      });

      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });

      const result = await resultPromise;
      expect(result.error).toBe('Not joined to session');
    });

    it('should emit summary-result with error when messageUuid not found', async () => {
      mockParseJSONLFile.mockResolvedValue([
        { uuid: 'other-uuid-1234-1234-1234-123456789abc', parentUuid: null, type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-01-01T00:00:00Z' },
      ]);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      // Join session room and emit a chat:send first to populate sessionProjectMap
      clientSocket.emit('session:join', VALID_SESSION_UUID, 'test-project');
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const resultPromise = new Promise<{ messageUuid: string; error?: string }>((resolve) => {
        clientSocket.on('session:summary-result', (data) => resolve(data));
      });

      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });

      const result = await resultPromise;
      expect(result.messageUuid).toBe(VALID_MSG_UUID);
      expect(result.error).toContain('not found');
    });

    it('should emit summary-result with error when too few messages', async () => {
      mockParseJSONLFile.mockResolvedValue([
        { uuid: VALID_MSG_UUID, parentUuid: null, type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-01-01T00:00:00Z' },
        { uuid: '22222222-2222-2222-2222-222222222222', parentUuid: VALID_MSG_UUID, type: 'assistant', message: { role: 'assistant', content: 'hi' }, timestamp: '2026-01-01T00:00:01Z' },
        { uuid: '33333333-3333-3333-3333-333333333333', parentUuid: '22222222-2222-2222-2222-222222222222', type: 'user', message: { role: 'user', content: 'bye' }, timestamp: '2026-01-01T00:00:02Z' },
      ]);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('session:join', VALID_SESSION_UUID, 'test-project');
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const resultPromise = new Promise<{ messageUuid: string; error?: string }>((resolve) => {
        clientSocket.on('session:summary-result', (data) => resolve(data));
      });

      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });

      const result = await resultPromise;
      expect(result.error).toBe('Too few messages to summarize');
    });

    it('should emit summary-result with summary on success', async () => {
      mockParseJSONLFile.mockResolvedValue([
        { uuid: VALID_MSG_UUID, parentUuid: null, type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-01-01T00:00:00Z' },
        { uuid: '22222222-2222-2222-2222-222222222222', parentUuid: VALID_MSG_UUID, type: 'user', message: { role: 'user', content: 'q1' }, timestamp: '2026-01-01T00:00:01Z' },
        { uuid: '33333333-3333-3333-3333-333333333333', parentUuid: '22222222-2222-2222-2222-222222222222', type: 'assistant', message: { role: 'assistant', content: 'a1' }, timestamp: '2026-01-01T00:00:02Z' },
        { uuid: '44444444-4444-4444-4444-444444444444', parentUuid: '33333333-3333-3333-3333-333333333333', type: 'user', message: { role: 'user', content: 'q2' }, timestamp: '2026-01-01T00:00:03Z' },
        { uuid: '55555555-5555-5555-5555-555555555555', parentUuid: '44444444-4444-4444-4444-444444444444', type: 'assistant', message: { role: 'assistant', content: 'a2' }, timestamp: '2026-01-01T00:00:04Z' },
      ]);
      mockSummarize.mockResolvedValue('## Summary\n- Key decisions');

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('session:join', VALID_SESSION_UUID, 'test-project');
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const resultPromise = new Promise<{ messageUuid: string; summary?: string }>((resolve) => {
        clientSocket.on('session:summary-result', (data) => resolve(data));
      });

      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });

      const result = await resultPromise;
      expect(result.messageUuid).toBe(VALID_MSG_UUID);
      expect(result.summary).toBe(withHeader('## Summary\n- Key decisions'));
    });

    it('should abort previous summary and start new one when concurrent request arrives', async () => {
      // First call: slow summarize that won't resolve until we let it
      let resolveFirst!: (value: string) => void;
      const firstCallPromise = new Promise<string>((resolve, reject) => {
        resolveFirst = resolve;
        // The abort will cause this to be ignored (aborted signal)
        void reject; // suppress unused
      });
      mockSummarize.mockReturnValueOnce(firstCallPromise);
      // Second call resolves immediately
      mockSummarize.mockResolvedValueOnce('## Summary\n- Second result');

      mockParseJSONLFile.mockResolvedValue([
        { uuid: VALID_MSG_UUID, parentUuid: null, type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-01-01T00:00:00Z' },
        { uuid: '22222222-2222-2222-2222-222222222222', parentUuid: VALID_MSG_UUID, type: 'user', message: { role: 'user', content: 'q1' }, timestamp: '2026-01-01T00:00:01Z' },
        { uuid: '33333333-3333-3333-3333-333333333333', parentUuid: '22222222-2222-2222-2222-222222222222', type: 'assistant', message: { role: 'assistant', content: 'a1' }, timestamp: '2026-01-01T00:00:02Z' },
        { uuid: '44444444-4444-4444-4444-444444444444', parentUuid: '33333333-3333-3333-3333-333333333333', type: 'user', message: { role: 'user', content: 'q2' }, timestamp: '2026-01-01T00:00:03Z' },
        { uuid: '55555555-5555-5555-5555-555555555555', parentUuid: '44444444-4444-4444-4444-444444444444', type: 'assistant', message: { role: 'assistant', content: 'a2' }, timestamp: '2026-01-01T00:00:04Z' },
      ]);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('session:join', VALID_SESSION_UUID, 'test-project');
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const results: Array<{ messageUuid: string; summary?: string }>  = [];
      clientSocket.on('session:summary-result', (data) => results.push(data));

      // Fire first request
      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });
      // Wait for server to start processing
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      // Fire second request while first is still in progress — aborts previous, starts new
      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });

      // Resolve first call (will be silently ignored since it was aborted)
      resolveFirst('## Summary\n- First result');
      await new Promise<void>((resolve) => setTimeout(resolve, 300));

      // The second request's result should be emitted (previous was aborted)
      expect(results.length).toBeGreaterThanOrEqual(1);
      const lastResult = results[results.length - 1];
      expect(lastResult.summary).toBe(withHeader('## Summary\n- Second result'));
      // summarize was called twice (first aborted, second completed)
      expect(mockSummarize).toHaveBeenCalledTimes(2);
    });

    it('should abort in-progress summary when cancel-summary is received', async () => {
      // Slow summarize that rejects with abort error
      let rejectSummarize!: (err: Error) => void;
      const slowPromise = new Promise<string>((_, reject) => { rejectSummarize = reject; });
      mockSummarize.mockReturnValueOnce(slowPromise);

      mockParseJSONLFile.mockResolvedValue([
        { uuid: VALID_MSG_UUID, parentUuid: null, type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-01-01T00:00:00Z' },
        { uuid: '22222222-2222-2222-2222-222222222222', parentUuid: VALID_MSG_UUID, type: 'user', message: { role: 'user', content: 'q1' }, timestamp: '2026-01-01T00:00:01Z' },
        { uuid: '33333333-3333-3333-3333-333333333333', parentUuid: '22222222-2222-2222-2222-222222222222', type: 'assistant', message: { role: 'assistant', content: 'a1' }, timestamp: '2026-01-01T00:00:02Z' },
        { uuid: '44444444-4444-4444-4444-444444444444', parentUuid: '33333333-3333-3333-3333-333333333333', type: 'user', message: { role: 'user', content: 'q2' }, timestamp: '2026-01-01T00:00:03Z' },
        { uuid: '55555555-5555-5555-5555-555555555555', parentUuid: '44444444-4444-4444-4444-444444444444', type: 'assistant', message: { role: 'assistant', content: 'a2' }, timestamp: '2026-01-01T00:00:04Z' },
      ]);

      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => {
        clientSocket.on('connect', () => resolve());
      });

      clientSocket.emit('session:join', VALID_SESSION_UUID, 'test-project');
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const results: Array<{ messageUuid: string; summary?: string; error?: string }> = [];
      clientSocket.on('session:summary-result', (data) => results.push(data));

      // Start summary
      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      // Cancel it
      clientSocket.emit('session:cancel-summary', { sessionId: VALID_SESSION_UUID });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));

      // Simulate the abort rejection (in real code, Anthropic SDK throws on abort)
      const abortError = new Error('Request was aborted');
      abortError.name = 'AbortError';
      rejectSummarize(abortError);
      await new Promise<void>((resolve) => setTimeout(resolve, 200));

      // No error should be emitted to client (cancelled requests are silently dropped)
      expect(results).toHaveLength(0);

      // After cancel, a new request should be accepted (isSummarizing was reset)
      mockSummarize.mockResolvedValueOnce('## New Summary');
      const newResultPromise = new Promise<{ messageUuid: string; summary?: string }>((resolve) => {
        // Re-attach since results array captures all
        const handler = (data: { messageUuid: string; summary?: string }) => {
          resolve(data);
          clientSocket.off('session:summary-result', handler);
        };
        clientSocket.on('session:summary-result', handler);
      });

      clientSocket.emit('session:generate-summary', {
        sessionId: VALID_SESSION_UUID,
        messageUuid: VALID_MSG_UUID,
      });

      const newResult = await newResultPromise;
      expect(newResult.summary).toBe(withHeader('## New Summary'));
    });

    // RU-01.2.1 v2 verify28 A: the transcript is append-only — an edit after the target leaves
    // the abandoned branch's lines in the file, ahead of the new branch. The summary reads the
    // branch the chat view shows, never every line after the target.
    const rec = (uuid: string, parentUuid: string | null, role: 'user' | 'assistant', content: string, sec: number) => ({
      uuid, parentUuid, type: role, message: { role, content }, timestamp: `2026-01-01T00:00:${String(sec).padStart(2, '0')}Z`,
    });

    const requestSummary = async (lang?: string): Promise<{ messageUuid: string; summary?: string; error?: string }> => {
      clientSocket = ioc(`http://localhost:${TEST_PORT}`, {
        transports: ['websocket'],
        ...(lang ? { extraHeaders: { 'accept-language': lang } } : {}),
      });
      await new Promise<void>((resolve) => clientSocket.on('connect', () => resolve()));
      clientSocket.emit('session:join', VALID_SESSION_UUID, 'test-project');
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      const resultPromise = new Promise<{ messageUuid: string; summary?: string; error?: string }>((resolve) => {
        clientSocket.on('session:summary-result', (data) => resolve(data));
      });
      clientSocket.emit('session:generate-summary', { sessionId: VALID_SESSION_UUID, messageUuid: VALID_MSG_UUID });
      return resultPromise;
    };

    it('summarizes only the active branch after the target — an abandoned edit branch stays out (verify28 A)', async () => {
      // U1 A1 U2(target) A2 U3 A3 U4 A4, then U3 edited: U3' (parent A2) A3' U5 A5
      mockParseJSONLFile.mockResolvedValue([
        rec('u1', null, 'user', 'U1', 0),
        rec('a1', 'u1', 'assistant', 'A1', 1),
        rec(VALID_MSG_UUID, 'a1', 'user', 'U2', 2),
        rec('a2', VALID_MSG_UUID, 'assistant', 'A2', 3),
        rec('u3', 'a2', 'user', 'old U3: delete the cache folder', 4),
        rec('a3', 'u3', 'assistant', 'old A3: deleted it', 5),
        rec('u4', 'a3', 'user', 'old U4', 6),
        rec('a4', 'u4', 'assistant', 'old A4', 7),
        rec('u3e', 'a2', 'user', "U3': keep the cache, add tests", 8),
        rec('a3e', 'u3e', 'assistant', "A3'", 9),
        rec('u5', 'a3e', 'user', 'U5', 10),
        rec('a5', 'u5', 'assistant', 'A5', 11),
      ]);
      mockSummarize.mockResolvedValue('## Summary');

      const result = await requestSummary();
      expect(result.summary).toBe(withHeader('## Summary'));
      expect(mockSummarize).toHaveBeenCalledTimes(1);
      expect(mockSummarize.mock.calls[0][0]).toEqual([
        { role: 'assistant', content: 'A2' },
        { role: 'user', content: "U3': keep the cache, add tests" },
        { role: 'assistant', content: "A3'" },
        { role: 'user', content: 'U5' },
        { role: 'assistant', content: 'A5' },
      ]);
    });

    it('counts the 4-message minimum on the active branch, not on abandoned lines (verify28 A)', async () => {
      // U2(target) A2 U3 A3, then U3 edited: U3' (parent A2) — the shown branch after the target is A2 U3' only
      mockParseJSONLFile.mockResolvedValue([
        rec(VALID_MSG_UUID, null, 'user', 'U2', 0),
        rec('a2', VALID_MSG_UUID, 'assistant', 'A2', 1),
        rec('u3', 'a2', 'user', 'old U3', 2),
        rec('a3', 'u3', 'assistant', 'old A3', 3),
        rec('u3e', 'a2', 'user', "U3'", 4),
      ]);

      const result = await requestSummary();
      expect(result.error).toBe('Too few messages to summarize');
      expect(mockSummarize).not.toHaveBeenCalled();
    });

    // RU-01.2.1 v2 #47 (verify30 신규-A): what followed the target was tool work and a question
    // card — the summary input carries it, and the result names itself as the summary of what
    // followed this point (in the socket's language).
    const toolRec = (uuid: string, parentUuid: string, role: 'user' | 'assistant', content: unknown[], sec: number) => ({
      uuid, parentUuid, type: role, message: { role, content }, timestamp: `2026-01-01T00:00:${String(sec).padStart(2, '0')}Z`,
    });
    const toolWorkTranscript = () => [
      rec('u1', null, 'user', 'U1', 0),
      rec('a1', 'u1', 'assistant', 'A1', 1),
      rec(VALID_MSG_UUID, 'a1', 'user', 'U2 target', 2),
      toolRec('t1', VALID_MSG_UUID, 'assistant', [{ type: 'tool_use', id: 'tb', name: 'Bash', input: { command: 'sleep 15' } }], 3),
      toolRec('r1', 't1', 'user', [{ type: 'tool_result', tool_use_id: 'tb', content: 'done' }], 4),
      toolRec('t2', 'r1', 'assistant', [{ type: 'tool_use', id: 'tq', name: 'AskUserQuestion', input: { questions: [{ question: 'Pick one' }] } }], 5),
      toolRec('r2', 't2', 'user', [{ type: 'tool_result', tool_use_id: 'tq', content: 'User has answered your questions: "Pick one"="NEW-D".' }], 6),
      rec('a2', 'r2', 'assistant', 'A2 ok', 7),
      rec('u3', 'a2', 'user', 'U3', 8),
      rec('a3', 'u3', 'assistant', 'A3', 9),
      rec('u4', 'a3', 'user', 'U4', 10),
    ];

    it('RU-01.2.1 v2 #47: hands the summarizer the tool work after the target, the question card answer included', async () => {
      mockParseJSONLFile.mockResolvedValue(toolWorkTranscript());
      mockSummarize.mockResolvedValue('## Summary');

      const result = await requestSummary();
      expect(result.error).toBeUndefined();
      const input = mockSummarize.mock.calls[0][0] as Array<{ role: string; content: string }>;
      const joined = input.map((m) => m.content).join('\n');
      expect(joined).toContain('<tool_call name="Bash">{"command":"sleep 15"}</tool_call>');
      expect(joined).toContain('<tool_result name="AskUserQuestion">User has answered your questions: "Pick one"="NEW-D".</tool_result>');
      expect(input.filter((m) => m.role === 'tool')).toHaveLength(2);
      expect(input.some((m) => m.role === 'user' && m.content.includes('<tool_result'))).toBe(false);
    });

    it('RU-01.2.1 v2 #47: the summary starts with the header in the socket language', async () => {
      mockParseJSONLFile.mockResolvedValue(toolWorkTranscript());
      mockSummarize.mockResolvedValue('## 요약');

      const result = await requestSummary('ko');
      expect(result.summary).toBe(withHeader('## 요약', 'ko'));
    });
  });

  describe('Story 37.8: CLI mirror late-join screen frame', () => {
    const SNAP_SESSION = '00000000-0000-4000-8000-0000000037a7';

    beforeEach(() => {
      vi.clearAllMocks();
      deleteCliScreen(SNAP_SESSION);
    });

    afterEach(() => {
      deleteCliScreen(SNAP_SESSION);
    });

    const connect = async (): Promise<ClientSocket> => {
      const s = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((resolve) => s.on('connect', () => resolve()));
      return s;
    };

    it('pushes a one-time cli:screen-frame to a joining socket when the cache has a frame', async () => {
      const frame = '\x1b[31mclaude\x1b[0m > prompt\r\noutput line';
      setCliScreen(SNAP_SESSION, frame);

      clientSocket = await connect();
      const snapshot = new Promise<{ sessionId: string; frame: string }>((resolve) => {
        clientSocket.on('cli:screen-frame', (d) => resolve(d));
      });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');

      await expect(snapshot).resolves.toEqual({ sessionId: SNAP_SESSION, frame });
    });

    it('emits NO frame on a cache miss (e.g. SDK mode / before first turn ends)', async () => {
      // No setCliScreen — cache is empty for this session.
      clientSocket = await connect();
      let received = false;
      clientSocket.on('cli:screen-frame', () => { received = true; });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(received).toBe(false);
    });

    it('does NOT re-push the frame when the SAME socket re-joins the same session (dedup)', async () => {
      setCliScreen(SNAP_SESSION, 'screen');

      clientSocket = await connect();
      let count = 0;
      clientSocket.on('cli:screen-frame', () => { count += 1; });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await new Promise((resolve) => setTimeout(resolve, 120));
      // Same socket re-emits session:join for the same session → past the alreadyJoinedSame
      // dedup, no second frame. (A browser refresh would be a NEW socket id, not this case.)
      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(count).toBe(1);
    });

    it('DOES re-push delivery when the same socket re-joins with forceReplay (history watchdog retry)', async () => {
      // 2026-09-11: the watchdog retries with forceReplay because a prior join
      // may have set the room but had its delivery suppressed mid-flight — the
      // dedup must not swallow an explicit "I never received it" retry.
      setCliScreen(SNAP_SESSION, 'screen');

      clientSocket = await connect();
      let count = 0;
      clientSocket.on('cli:screen-frame', () => { count += 1; });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await new Promise((resolve) => setTimeout(resolve, 120));
      clientSocket.emit('session:join', SNAP_SESSION, 'test-project', { forceReplay: true });
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(count).toBe(2);
    });

    it('DOES deliver again when the same socket re-joins the session under a new project slug (SR-C v2 #15)', async () => {
      // A relocated project: the conversation route keeps its element, clears the messages
      // for the new address and re-joins — that screen waits for its history.
      setCliScreen(SNAP_SESSION, 'screen');

      clientSocket = await connect();
      let count = 0;
      clientSocket.on('cli:screen-frame', () => { count += 1; });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await new Promise((resolve) => setTimeout(resolve, 120));
      clientSocket.emit('session:join', SNAP_SESSION, 'test-project-moved');
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(count).toBe(2);
    });

    it('re-sends cli:screen-stall {stalled:true} on join when the session is currently stalled', async () => {
      // A socket that joins AFTER the stall transition fired must still be told it's stalled.
      setCliScreen(SNAP_SESSION, 'frozen screen');
      setCliScreenStall(SNAP_SESSION, true);

      clientSocket = await connect();
      const stall = new Promise<{ sessionId: string; stalled: boolean }>((resolve) => {
        clientSocket.on('cli:screen-stall', (d) => resolve(d));
      });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await expect(stall).resolves.toEqual({ sessionId: SNAP_SESSION, stalled: true });
    });

    it('does NOT re-send cli:screen-stall on join when the session is live (not stalled)', async () => {
      setCliScreen(SNAP_SESSION, 'live screen'); // frame cached, but the stall flag stays false
      clientSocket = await connect();
      let received = false;
      clientSocket.on('cli:screen-stall', () => { received = true; });

      clientSocket.emit('session:join', SNAP_SESSION, 'test-project');
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(received).toBe(false);
    });
  });
  describe('kickSessionViewers (disconnect other devices)', () => {
    const KICK_SESSION = 'abcdef12-1234-1234-1234-123456789abc';

    it('delivers session:kicked to the viewer, empties the room, and spares the requester', async () => {
      const viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      const requester = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await Promise.all([viewer, requester].map((c) => new Promise<void>((r) => c.on('connect', () => r()))));

      viewer.emit('session:join', KICK_SESSION, 'test-project');
      await new Promise((r) => setTimeout(r, 100));
      expect(getIO().sockets.adapter.rooms.get(`session:${KICK_SESSION}`)?.size).toBe(1);

      let requesterKicked = false;
      requester.on('session:kicked', () => { requesterKicked = true; });
      const kickedPromise = new Promise<{ sessionId: string }>((r) => viewer.on('session:kicked', r));

      const count = kickSessionViewers(KICK_SESSION, requester.id);

      expect(count).toBe(1);
      await expect(kickedPromise).resolves.toEqual({ sessionId: KICK_SESSION });
      expect(getIO().sockets.adapter.rooms.get(`session:${KICK_SESSION}`)?.size ?? 0).toBe(0);
      expect(requesterKicked).toBe(false);

      viewer.disconnect();
      requester.disconnect();
    });

    // SR-D v2 #18: the kick is for a client that no longer answers — its screen report
    // must not keep counting it as viewing the conversation it was put out of.
    it('a kicked socket stops counting as viewing the conversation', async () => {
      const viewer = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((r) => viewer.on('connect', () => r()));
      viewer.emit('session:join', KICK_SESSION, 'test-project');
      viewer.emit('presence:report', { sessionId: KICK_SESSION, projectSlug: 'test-project', foreground: true, active: true });
      await new Promise((r) => setTimeout(r, 100));
      expect(viewerPresence.isViewing(KICK_SESSION)).toBe(true);

      expect(kickSessionViewers(KICK_SESSION)).toBe(1);
      expect(viewerPresence.isViewing(KICK_SESSION)).toBe(false);

      viewer.disconnect();
    });
  });

  // RU-09.1.2 v2 verify21 신규-A (#47): a delete puts the screens on the deleted conversation
  // out of its room the way "disconnect other devices" does, with its own event — and a screen
  // that missed it (socket down) is answered the same when it rejoins, unless the record is back.
  describe("closeDeletedSessionViews (session delete)", () => {
    const connect = async () => {
      const c = ioc(`http://localhost:${TEST_PORT}`, { transports: ["websocket"] });
      await new Promise<void>((r) => c.on("connect", () => r()));
      return c;
    };
    const settle = () => new Promise((r) => setTimeout(r, 100));
    const roomSize = (id: string) => getIO().sockets.adapter.rooms.get(`session:${id}`)?.size ?? 0;

    it("tells each viewer session:deleted (not session:kicked), empties the room and the viewing report", async () => {
      const id = "dddddddd-1234-1234-1234-000000000001";
      const viewer = await connect();
      viewer.emit("session:join", id, "test-project");
      viewer.emit("presence:report", { sessionId: id, projectSlug: "test-project", foreground: true, active: true });
      await settle();
      expect(roomSize(id)).toBe(1);
      let kicked = false;
      viewer.on("session:kicked", () => { kicked = true; });
      const deleted = new Promise<{ sessionId: string }>((r) => viewer.on("session:deleted", r));

      closeDeletedSessionViews([id]);

      await expect(deleted).resolves.toEqual({ sessionId: id });
      expect(roomSize(id)).toBe(0);
      expect(viewerPresence.isViewing(id)).toBe(false);
      await settle();
      expect(kicked).toBe(false);
      viewer.disconnect();
    });

    it("a screen rejoining a deleted conversation is answered session:deleted and stays out of the room", async () => {
      const id = "dddddddd-1234-1234-1234-000000000002";
      closeDeletedSessionViews([id]); // deleted while this tab was offline
      const tab = await connect();
      const deleted = new Promise<{ sessionId: string }>((r) => tab.on("session:deleted", r));
      tab.emit("session:join", id, "test-project");
      await expect(deleted).resolves.toEqual({ sessionId: id });
      await settle();
      expect(roomSize(id)).toBe(0);
      tab.disconnect();
    });

    it("a conversation never deleted joins as before; one whose record came back joins again", async () => {
      const fresh = "dddddddd-1234-1234-1234-000000000003";
      const restored = "dddddddd-1234-1234-1234-000000000004";
      closeDeletedSessionViews([restored]);
      const tab = await connect();
      let deletedEvents = 0;
      tab.on("session:deleted", () => { deletedEvents++; });
      tab.emit("session:join", fresh, "test-project");
      await settle();
      expect(roomSize(fresh)).toBe(1);

      mockState.sessionFileExists = true; // restored from a backup
      try {
        tab.emit("session:join", restored, "test-project");
        await settle();
        expect(roomSize(restored)).toBe(1);
      } finally {
        mockState.sessionFileExists = false;
      }
      expect(deletedEvents).toBe(0);
      tab.disconnect();
    });

    it("disconnect other devices still sends session:kicked, not session:deleted", async () => {
      const id = "dddddddd-1234-1234-1234-000000000005";
      const viewer = await connect();
      viewer.emit("session:join", id, "test-project");
      await settle();
      let deletedEvents = 0;
      viewer.on("session:deleted", () => { deletedEvents++; });
      const kicked = new Promise<{ sessionId: string }>((r) => viewer.on("session:kicked", r));
      expect(kickSessionViewers(id)).toBe(1);
      await expect(kicked).resolves.toEqual({ sessionId: id });
      await settle();
      expect(deletedEvents).toBe(0);
      viewer.disconnect();
    });
  });

  // SR-D v2 #1: a socket sits in a project room for two reasons — the conversation it
  // views (session:join) and a screen that asked for the room (project:join). Dropping
  // one reason must not take the socket out while the other still holds it.
  describe('project room membership held by a viewed conversation and a screen', () => {
    const ROOM_SESSION = 'abcdef12-1234-1234-1234-123456789abd';
    const roomSize = () => getIO().sockets.adapter.rooms.get('project:test-project')?.size ?? 0;
    const settle = () => new Promise((r) => setTimeout(r, 100));
    const connect = async () => {
      const c = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      await new Promise<void>((r) => c.on('connect', () => r()));
      return c;
    };

    it('project:leave keeps a socket that still views a conversation of that project', async () => {
      const tab = await connect();
      tab.emit('session:join', ROOM_SESSION, 'test-project');
      tab.emit('project:join', 'test-project');
      await settle();
      expect(roomSize()).toBe(1);

      tab.emit('project:leave', 'test-project');
      await settle();
      expect(roomSize()).toBe(1);

      tab.disconnect();
    });

    it('session:leave keeps a socket a screen still holds in the project room', async () => {
      const tab = await connect();
      tab.emit('project:join', 'test-project');
      tab.emit('session:join', ROOM_SESSION, 'test-project');
      await settle();
      tab.emit('session:leave', ROOM_SESSION);
      await settle();
      expect(roomSize()).toBe(1);

      tab.emit('project:leave', 'test-project');
      await settle();
      expect(roomSize()).toBe(0);

      tab.disconnect();
    });

    it('project:leave takes out a socket that views no conversation there', async () => {
      const tab = await connect();
      tab.emit('project:join', 'test-project');
      await settle();
      expect(roomSize()).toBe(1);
      tab.emit('project:leave', 'test-project');
      await settle();
      expect(roomSize()).toBe(0);

      tab.disconnect();
    });
  });
});
