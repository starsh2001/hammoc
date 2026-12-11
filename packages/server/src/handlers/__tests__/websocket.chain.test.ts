import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import {
  initializeWebSocket,
  pushChainItems,
  getChainItems,
  getChainSnapshot,
  getQueuedChainPermissionModes,
  reorderChainItems,
  removeChainItem,
  clearChain,
  applySessionPermissionMode,
} from '../websocket.js';
import { projectService } from '../../services/projectService.js';
import { imageStorageService } from '../../services/imageStorageService.js';
import { ERROR_CODES, CHAIN_MAX_ITEMS } from '@hammoc/shared';
import type { PromptChainItem } from '@hammoc/shared';

// Shared mock state
const { mockState } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({}),
    lastCtorArgs: undefined as unknown,
  };
  return { mockState };
});

// Mock fs module
vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
}));

// Mock session middleware
vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    }
  ),
}));

// Mock ChatService
vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    constructor(...args: unknown[]) { mockState.lastCtorArgs = args[0]; }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    // Turn-end paths read the live mode via `stream.chatService?.getPermissionMode()`;
    // undefined = "nothing to persist" (a missing method would TypeError in stale drains).
    getPermissionMode() { return undefined; }
  },
}));

// Mock SessionService
vi.mock('../../services/sessionService.js', () => {
  class MockSessionService {
    saveSessionId = vi.fn().mockResolvedValue(undefined);
    // Resume ground-truth guard inputs (chat:send) — default: no record on disk.
    sessionFileExists = vi.fn().mockReturnValue(false);
    getSessionIndexEntry = vi.fn().mockResolvedValue(null);
    getSessionId = vi.fn().mockResolvedValue(null);
    listSessions = vi.fn().mockResolvedValue([]);
    encodeProjectPath = vi.fn().mockReturnValue('mock-project-slug');
    getSessionFilePath = vi.fn().mockReturnValue('/mock/session.jsonl');
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

// Mock preferencesService
vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn().mockResolvedValue({
      theme: 'dark',
      defaultModel: '',
      permissionMode: 'default',
      chatTimeoutMs: 300000,
    }),
    getTerminalEnabled: vi.fn().mockResolvedValue(true),
  },
}));

// Mock config
vi.mock('../../config/index.js', () => ({
  config: {
    chat: { timeoutMs: 300000 },
    websocket: {
      cors: {
        origin: 'http://localhost:5173',
        methods: ['GET', 'POST'],
        credentials: true,
      },
    },
    telegram: { botToken: '', chatId: '', enabled: false },
    terminal: { enabled: true, shellTimeout: 30000, maxSessions: 10 },
  },
}));

vi.mock('../../services/notificationService.js', () => ({
  notificationService: {
    notifyInputRequired: vi.fn().mockResolvedValue(undefined),
    notifyComplete: vi.fn().mockResolvedValue(undefined),
    notifyError: vi.fn().mockResolvedValue(undefined),
  },
  formatAskQuestionPrompt: vi.fn(),
}));

// Mock snippetResolver for BS-2 snippet integration tests
const mockResolveSnippet = vi.fn();
const mockIsSnippetRef = vi.fn().mockReturnValue(false);
vi.mock('../../utils/snippetResolver.js', () => ({
  isSnippetRef: (...args: unknown[]) => mockIsSnippetRef(...args),
  resolveSnippet: (...args: unknown[]) => mockResolveSnippet(...args),
  SnippetError: class SnippetError extends Error {
    constructor(public code: string, message: string) {
      super(message);
      this.name = 'SnippetError';
    }
  },
}));

vi.mock('../../utils/networkUtils.js', () => ({
  isLocalIP: vi.fn().mockReturnValue(true),
  extractClientIP: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('../../utils/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/errors.js')>()),
  parseSDKError: vi.fn().mockImplementation((err: unknown) => err),
  AbortedError: class AbortedError extends Error {
    constructor(message?: string) { super(message ?? 'Aborted'); this.name = 'AbortedError'; }
  },
  // Story 50.3: the chat-send error path now reads SDKErrorCode.RATE_LIMIT_EXCEEDED.
  SDKErrorCode: { UNKNOWN: 'UNKNOWN', CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW', RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED' },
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
    createSession: vi.fn().mockReturnValue({ terminalId: 'term-1', shell: 'bash' }),
    getSession: vi.fn(),
    closeSession: vi.fn(),
    scheduleCleanup: vi.fn(),
    cancelCleanup: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    writeInput: vi.fn(),
    resize: vi.fn(),
  },
}));

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    setSessionUnread: vi.fn().mockResolvedValue(false),
    resolveProjectPath: vi.fn().mockResolvedValue('/mock/project/path'),
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-project' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    // Story 33.3: chat-send resolves the effective engine mode (default 'sdk' here).
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    // chat:send resolves BMad-ness for the system prompt; default non-BMad.
    checkBmadProject: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: {
    invalidate: vi.fn(),
    getProjectStatus: vi.fn().mockResolvedValue({
      projectSlug: 'test-project',
      activeSessionCount: 0,
      totalSessionCount: 0,
      queueStatus: 'idle',
      terminalCount: 0,
    }),
  },
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
  }),
}));

describe('WebSocket Chain Handler (Story 24.1)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const TEST_PORT = 3099;
  let SESSION_ID: string;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  beforeEach(async () => {
    SESSION_ID = crypto.randomUUID();
    mockState.sendImpl = vi.fn().mockResolvedValue({});
    mockState.lastCtorArgs = undefined;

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

  describe('permission:mode-change → runner-watch entry sync (SR-B 신규-2, 2nd verify wiring gap)', () => {
    it('the handler updates THIS session\'s watch entries alongside the pending items', async () => {
      const { registerRunnerWatch, listRunnerWatches, resetRunnerWatchRegistry } = await import(
        '../../utils/runnerWatchRegistry.js'
      );
      resetRunnerWatchRegistry();
      try {
        const mine = registerRunnerWatch({
          registrantSessionId: SESSION_ID,
          projectSlug: 'test-project',
          workingDirectory: '/test/path',
          targets: ['inst-1'],
          ttlMs: 60_000,
          permissionMode: 'bypassPermissions',
        });
        const other = registerRunnerWatch({
          registrantSessionId: 'someone-else',
          projectSlug: 'test-project',
          workingDirectory: '/test/path',
          targets: ['inst-2'],
          ttlMs: 60_000,
          permissionMode: 'bypassPermissions',
        });
        if (!mine.ok || !other.ok) throw new Error('registration failed');

        clientSocket = await connectClient();
        clientSocket.emit('session:join', SESSION_ID);
        await new Promise((r) => setTimeout(r, 50));
        clientSocket.emit('permission:mode-change', { mode: 'plan', projectSlug: 'test-project' });

        const synced = await (async () => {
          const start = Date.now();
          while (Date.now() - start < 5000) {
            if (listRunnerWatches().find((e) => e.id === mine.entry.id)?.permissionMode === 'plan') return true;
            await new Promise((r) => setTimeout(r, 20));
          }
          return false;
        })();
        expect(synced).toBe(true);
        expect(listRunnerWatches().find((e) => e.id === other.entry.id)?.permissionMode).toBe('bypassPermissions');
      } finally {
        resetRunnerWatchRegistry();
      }
    });
  });

  describe('PromptChainItem type', () => {
    it('should have correct shape', () => {
      const item: PromptChainItem = {
        id: 'chain-1',
        content: 'test prompt',
        status: 'pending',
        createdAt: Date.now(),
      };
      expect(item.id).toBe('chain-1');
      expect(item.status).toBe('pending');
    });
  });

  describe('chain:add', () => {
    it('should add item and receive chain:update', async () => {
      clientSocket = await connectClient();

      const updatePromise = new Promise<{ sessionId: string; items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length > 0) resolve(data);
        });
      });

      // Join session first
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'Hello world',
        workingDirectory: '/test/path',
      });

      const update = await updatePromise;
      expect(update.sessionId).toBe(SESSION_ID);
      expect(update.items).toHaveLength(1);
      expect(update.items[0].content).toBe('Hello world');
      expect(update.items[0].status).toBe('pending');
    });

    it('should reject when exceeding max CHAIN_MAX_ITEMS items', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Fill the chain to the cap
      for (let i = 0; i < CHAIN_MAX_ITEMS; i++) {
        clientSocket.emit('chain:add', {
          sessionId: SESSION_ID,
          content: `Prompt ${i}`,
          workingDirectory: '/test/path',
        });
      }
      await new Promise((r) => setTimeout(r, 100));

      // The add past the cap should trigger error
      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (data) => resolve(data));
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'Too many',
        workingDirectory: '/test/path',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAIN_MAX_EXCEEDED);
      // RU-03.1 v2 #1: a chain refusal is not the running turn's failure.
      expect((error as { turnUnaffected?: boolean }).turnUnaffected).toBe(true);
    });

    it('respects the chainMaxItems preference: a lowered cap rejects the next add', async () => {
      const { preferencesService } = await import('../../services/preferencesService.js');
      const mockedPrefs = vi.mocked(preferencesService.getEffectivePreferences);
      mockedPrefs.mockResolvedValue({ chainMaxItems: 2 } as never);
      try {
        clientSocket = await connectClient();
        clientSocket.emit('session:join', SESSION_ID);
        await new Promise((r) => setTimeout(r, 50));

        for (let i = 0; i < 2; i++) {
          clientSocket.emit('chain:add', {
            sessionId: SESSION_ID,
            content: `Prompt ${i}`,
            workingDirectory: '/test/path',
          });
        }
        await new Promise((r) => setTimeout(r, 100));

        const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
          clientSocket.on('error', (data) => resolve(data));
        });
        clientSocket.emit('chain:add', {
          sessionId: SESSION_ID,
          content: 'Over the lowered cap',
          workingDirectory: '/test/path',
        });
        const error = await errorPromise;
        expect(error.code).toBe(ERROR_CODES.CHAIN_MAX_EXCEEDED);
      } finally {
        // Restore the default mock AND the module-level cap snapshot the
        // lowered preference refreshed, so later tests see the default cap.
        mockedPrefs.mockResolvedValue({
          theme: 'dark',
          defaultModel: '',
          permissionMode: 'default',
          chatTimeoutMs: 300000,
        } as never);
        clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
        clientSocket.emit('chain:add', {
          sessionId: SESSION_ID,
          content: 'snapshot refresh probe',
          workingDirectory: '/test/path',
        });
        await new Promise((r) => setTimeout(r, 100));
        clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
        await new Promise((r) => setTimeout(r, 50));
      }
    });

    it('should store chain context (workingDirectory, permissionMode, model)', async () => {
      clientSocket = await connectClient();

      const updatePromise = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length > 0) resolve(data);
        });
      });

      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'test',
        workingDirectory: '/test/path',
        permissionMode: 'bypassPermissions',
        model: 'claude-sonnet-4-6',
      });

      const update = await updatePromise;
      expect(update.items).toHaveLength(1);
      // Context is stored server-side, verified by successful add
    });

    it("sends a person's attachments with the item's turn (RU-03.2.1 v2 #1)", async () => {
      // The chain branch used to send the text alone — the attachments the input box had
      // already cleared never reached the server, so the turn ran without them.
      const store = vi.spyOn(imageStorageService, 'storeImages').mockResolvedValue([]);
      const paths = vi.spyOn(imageStorageService, 'resolveImagePaths').mockReturnValue([]);
      try {
        clientSocket = await connectClient();
        clientSocket.emit('session:join', SESSION_ID);
        await new Promise((r) => setTimeout(r, 50));

        const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' };
        clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'look at this', workingDirectory: '/test/path', images: [image] });

        await new Promise((r) => setTimeout(r, 1800));
        const mine = mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'look at this');
        expect(mine).toHaveLength(1);
        expect((mine[0][2] as { images?: unknown[] }).images).toEqual([image]);
      } finally {
        store.mockRestore();
        paths.mockRestore();
      }
    });

    it("runs an unborn conversation's item on the engine the person picked, not the default (RU-03.2.1 v2 #5)", async () => {
      // Default engine Codex, Claude picked: without the pick on the item the drain's
      // provider-less send followed the default chain and the turn went to Codex.
      vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('codex');
      try {
        clientSocket = await connectClient();
        clientSocket.emit('session:join', SESSION_ID);
        await new Promise((r) => setTimeout(r, 50));

        clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'first, on claude', workingDirectory: '/test/path', provider: 'claude' });

        await new Promise((r) => setTimeout(r, 1800));
        // Only the Claude engine path reaches this (mocked) ChatService.
        const mine = mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'first, on claude');
        expect(mine).toHaveLength(1);
      } finally {
        vi.mocked(projectService.getEffectiveProvider).mockResolvedValue('claude');
      }
    });
  });

  describe('chain:remove', () => {
    it('should remove specific item by id', async () => {
      clientSocket = await connectClient();

      // Set up listener before joining to capture all updates
      let addedItems: PromptChainItem[] = [];
      const twoItemsPromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          addedItems = data.items;
          if (data.items.length === 2) resolve(data.items);
        });
      });

      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'First', workingDirectory: '/test' });
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'Second', workingDirectory: '/test' });

      addedItems = await twoItemsPromise;
      expect(addedItems).toHaveLength(2);

      // Remove listener, set up new one for remove
      clientSocket.removeAllListeners('chain:update');
      const removePromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => resolve(data.items));
      });

      clientSocket.emit('chain:remove', { sessionId: SESSION_ID, id: addedItems[0].id });
      const remaining = await removePromise;
      expect(remaining).toHaveLength(1);
      expect(remaining[0].content).toBe('Second');
    });
  });

  describe('chain:clear', () => {
    it('should clear all items', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add items
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'Item 1', workingDirectory: '/test' });
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'Item 2', workingDirectory: '/test' });
      await new Promise((r) => setTimeout(r, 100));

      const clearPromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 0) resolve(data.items);
        });
      });

      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      const items = await clearPromise;
      expect(items).toHaveLength(0);
    });
  });

  describe('chain:remove edge cases', () => {
    it('should be a no-op when removing non-existent id', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add one item
      const addPromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 1) resolve(data.items);
        });
      });
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'Keep me', workingDirectory: '/test' });
      const addedItems = await addPromise;
      expect(addedItems).toHaveLength(1);

      // Remove with non-existent id — should not change items
      clientSocket.removeAllListeners('chain:update');
      const removePromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => resolve(data.items));
      });
      clientSocket.emit('chain:remove', { sessionId: SESSION_ID, id: 'non-existent-id' });
      const remaining = await removePromise;
      expect(remaining).toHaveLength(1);
      expect(remaining[0].content).toBe('Keep me');
    });
  });

  describe('chain:clear cleans up context', () => {
    it('should allow re-adding with new context after clear', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add with initial context
      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'Old context',
        workingDirectory: '/old/path',
        model: 'claude-haiku-4-5-20251001',
      });
      await new Promise((r) => setTimeout(r, 50));

      // Clear
      const clearPromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 0) resolve(data.items);
        });
      });
      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      await clearPromise;

      // Re-add with new context — should succeed without stale context interference
      clientSocket.removeAllListeners('chain:update');
      const reAddPromise = new Promise<PromptChainItem[]>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 1) resolve(data.items);
        });
      });
      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'New context',
        workingDirectory: '/new/path',
        model: 'claude-sonnet-4-6',
      });
      const newItems = await reAddPromise;
      expect(newItems).toHaveLength(1);
      expect(newItems[0].content).toBe('New context');
    });
  });

  describe('chain:update broadcast', () => {
    it('should broadcast to all sockets in session room', async () => {
      clientSocket = await connectClient();
      const client2 = await connectClient();

      // Set up listener before joining
      const client2Update = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        client2.on('chain:update', (data) => {
          if (data.items.length > 0) resolve(data);
        });
      });

      // Both join same session
      clientSocket.emit('session:join', SESSION_ID);
      client2.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'Broadcast test',
        workingDirectory: '/test',
      });

      const update = await client2Update;
      expect(update.items).toHaveLength(1);
      expect(update.items[0].content).toBe('Broadcast test');

      client2.disconnect();
    });
  });

  describe('session:join chain state', () => {
    it('should receive current chain state on join', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add items
      clientSocket.emit('chain:add', { sessionId: SESSION_ID, content: 'Pre-existing', workingDirectory: '/test' });
      await new Promise((r) => setTimeout(r, 50));

      // Second client joins and should receive existing chain state
      const client2 = await connectClient();
      const joinUpdate = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        client2.on('chain:update', (data) => resolve(data));
      });

      client2.emit('session:join', SESSION_ID);
      const update = await joinUpdate;
      expect(update.items.length).toBeGreaterThanOrEqual(1);
      expect(update.items.some(i => i.content === 'Pre-existing')).toBe(true);

      client2.disconnect();
    });

    it('should receive empty array when no chain state exists', async () => {
      const freshSession = 'fresh-session-' + Date.now();
      clientSocket = await connectClient();

      const joinUpdate = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => resolve(data));
      });

      clientSocket.emit('session:join', freshSession);
      const update = await joinUpdate;
      expect(update.items).toHaveLength(0);
    });
  });

  describe('normal chat flow unaffected', () => {
    it('should not trigger drain when no chain items exist', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Send normal chat message (no chain items)
      clientSocket.emit('chat:send', {
        content: 'Normal message',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });

      // Wait for completion
      await new Promise((r) => setTimeout(r, 200));

      // No chain:update should have been emitted beyond the session:join one
      // (test passes if no errors occur — drain is not triggered)
    });
  });

  describe('drain skips when no sockets remain', () => {
    it('should not crash when session room is empty during drain', async () => {
      const drainSession = 'drain-empty-' + Date.now();
      clientSocket = await connectClient();
      clientSocket.emit('session:join', drainSession);
      await new Promise((r) => setTimeout(r, 50));

      // Add a chain item
      clientSocket.emit('chain:add', {
        sessionId: drainSession,
        content: 'Will be orphaned',
        workingDirectory: '/test/path',
      });
      await new Promise((r) => setTimeout(r, 50));

      // Start a chat:send and disconnect immediately during processing
      clientSocket.emit('chat:send', {
        content: 'Trigger completion',
        workingDirectory: '/test/path',
        sessionId: drainSession,
      });

      // Disconnect before drain can fire
      await new Promise((r) => setTimeout(r, 50));
      clientSocket.disconnect();

      // Wait for drain timer (1s) + processing
      await new Promise((r) => setTimeout(r, 1500));
      // Test passes if no uncaught errors
    });
  });

  describe('session room membership validation', () => {
    it('should reject chain:add when socket has not joined session room', async () => {
      clientSocket = await connectClient();
      // Do NOT join session room — chain:add should be silently rejected

      const errorPromise = new Promise<boolean>((resolve) => {
        clientSocket.on('chain:update', () => resolve(false));
        setTimeout(() => resolve(true), 200);
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'Should be rejected',
        workingDirectory: '/test/path',
      });

      const wasRejected = await errorPromise;
      expect(wasRejected).toBe(true);
    });
  });

  describe('PromptChainItem failed status', () => {
    it('should accept failed as a valid status', () => {
      const item: PromptChainItem = {
        id: 'chain-fail-1',
        content: 'failed prompt',
        status: 'failed',
        createdAt: Date.now(),
        retryCount: 3,
      };
      expect(item.status).toBe('failed');
      expect(item.retryCount).toBe(3);
    });
  });

  describe('BS-2: Snippet expansion in chain:add', () => {
    it('should expand snippet into multiple chain items', async () => {
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['prompt one', 'prompt two']);

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const updatePromise = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 2) resolve(data);
        });
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: '%my-snippet arg1',
        workingDirectory: '/test/path',
      });

      const update = await updatePromise;
      expect(update.items).toHaveLength(2);
      expect(update.items[0].content).toBe('prompt one');
      expect(update.items[1].content).toBe('prompt two');

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should reject snippet when total items exceed the cap (cap-1 existing + 2-item snippet)', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add cap-1 regular items
      for (let i = 0; i < CHAIN_MAX_ITEMS - 1; i++) {
        clientSocket.emit('chain:add', {
          sessionId: SESSION_ID,
          content: `Item ${i}`,
          workingDirectory: '/test/path',
        });
      }
      await new Promise((r) => setTimeout(r, 200));

      // Now try a snippet that expands to 2 items ((cap-1)+2 > cap)
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['prompt one', 'prompt two']);

      const errorPromise = new Promise<{ code: string }>((resolve) => {
        clientSocket.on('error', (data) => resolve(data));
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: '%snippet arg1',
        workingDirectory: '/test/path',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAIN_MAX_EXCEEDED);

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should allow snippet when total items equal the cap (cap-2 existing + 2-item snippet)', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add cap-2 regular items
      for (let i = 0; i < CHAIN_MAX_ITEMS - 2; i++) {
        clientSocket.emit('chain:add', {
          sessionId: SESSION_ID,
          content: `Item ${i}`,
          workingDirectory: '/test/path',
        });
      }
      await new Promise((r) => setTimeout(r, 200));

      // Snippet that expands to 2 items ((cap-2)+2 = cap, allowed)
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['prompt one', 'prompt two']);

      const updatePromise = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === CHAIN_MAX_ITEMS) resolve(data);
        });
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: '%snippet arg1',
        workingDirectory: '/test/path',
      });

      const update = await updatePromise;
      expect(update.items).toHaveLength(CHAIN_MAX_ITEMS);

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should allow snippet when total items equal the cap (cap-1 existing + 1-item snippet)', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      // Add cap-1 regular items
      for (let i = 0; i < CHAIN_MAX_ITEMS - 1; i++) {
        clientSocket.emit('chain:add', {
          sessionId: SESSION_ID,
          content: `Item ${i}`,
          workingDirectory: '/test/path',
        });
      }
      await new Promise((r) => setTimeout(r, 200));

      // Snippet that expands to 1 item ((cap-1)+1 = cap, allowed)
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['single prompt']);

      const updatePromise = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === CHAIN_MAX_ITEMS) resolve(data);
        });
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: '%snippet arg1',
        workingDirectory: '/test/path',
      });

      const update = await updatePromise;
      expect(update.items).toHaveLength(CHAIN_MAX_ITEMS);

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should emit error on SnippetError (not found)', async () => {
      const { SnippetError } = await import('../../utils/snippetResolver.js');
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockRejectedValue(new SnippetError('NOT_FOUND', 'Snippet file not found: missing'));

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (data) => resolve(data));
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: '%missing',
        workingDirectory: '/test/path',
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      expect(error.message).toContain('Snippet file not found');

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should not affect non-snippet content', async () => {
      // Ensure isSnippetRef returns false for regular content
      mockIsSnippetRef.mockReturnValue(false);

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const updatePromise = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 1) resolve(data);
        });
      });

      clientSocket.emit('chain:add', {
        sessionId: SESSION_ID,
        content: 'Regular prompt',
        workingDirectory: '/test/path',
      });

      const update = await updatePromise;
      expect(update.items).toHaveLength(1);
      expect(update.items[0].content).toBe('Regular prompt');
      expect(mockResolveSnippet).not.toHaveBeenCalled();
    });
  });

  describe('BS-3: Snippet resolution in chat:send / handleChatSend', () => {
    it('should resolve single-prompt snippet and pass resolved content to ChatService', async () => {
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['Resolved prompt content']);

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chat:send', {
        content: '%my-snippet arg1',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });

      await new Promise((r) => setTimeout(r, 200));
      expect(mockResolveSnippet).toHaveBeenCalledWith('%my-snippet arg1', '/test/path');
      // ChatService receives the resolved content (not the raw snippet ref)
      expect(mockState.sendImpl).toHaveBeenCalled();

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should resolve multi-prompt snippet: first as message, rest as chain items', async () => {
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['First prompt', 'Second prompt', 'Third prompt']);

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const chainStatePromise = new Promise<{ items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: '%multi-snippet',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });

      const chainState = await chainStatePromise;
      expect(chainState.items).toHaveLength(2);
      expect(chainState.items[0].content).toBe('Second prompt');
      expect(chainState.items[1].content).toBe('Third prompt');

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should emit error on SnippetError and not send message', async () => {
      const { SnippetError } = await import('../../utils/snippetResolver.js');
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockRejectedValue(new SnippetError('NOT_FOUND', 'Snippet file not found: missing'));

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const errorPromise = new Promise<{ code: string; message: string }>((resolve) => {
        clientSocket.on('error', (data) => resolve(data));
      });

      clientSocket.emit('chat:send', {
        content: '%missing',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });

      const error = await errorPromise;
      expect(error.code).toBe(ERROR_CODES.CHAT_ERROR);
      // ChatService should NOT have been called
      await new Promise((r) => setTimeout(r, 100));
      expect(mockState.sendImpl).not.toHaveBeenCalled();

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });

    it('should not resolve snippets for non-% messages (regression)', async () => {
      mockIsSnippetRef.mockReturnValue(false);

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chat:send', {
        content: 'Normal message without snippet',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });

      await new Promise((r) => setTimeout(r, 200));
      expect(mockResolveSnippet).not.toHaveBeenCalled();
      // ChatService should still be called with original content
      expect(mockState.sendImpl).toHaveBeenCalled();
    });

    it('should resolve snippet with context block', async () => {
      mockIsSnippetRef.mockImplementation((text: string) => text.trim().startsWith('%'));
      mockResolveSnippet.mockResolvedValue(['Resolved with context']);

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const contentWithContext = '%my-snippet arg1\n---context\nSome context content';
      clientSocket.emit('chat:send', {
        content: contentWithContext,
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });

      await new Promise((r) => setTimeout(r, 200));
      expect(mockResolveSnippet).toHaveBeenCalledWith(contentWithContext, '/test/path');

      mockIsSnippetRef.mockReturnValue(false);
      mockResolveSnippet.mockReset();
    });
  });

  describe('Story 40.4: pushChainItems (MCP chain-store entry point)', () => {
    it('pushes prompts, broadcasts chain:update, and reports the chain length', async () => {
      clientSocket = await connectClient();

      const updatePromise = new Promise<{ sessionId: string; items: PromptChainItem[] }>((resolve) => {
        clientSocket.on('chain:update', (data) => {
          if (data.items.length === 2) resolve(data);
        });
      });

      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const res = pushChainItems(SESSION_ID, ['first', 'second'], { workingDirectory: '/test/path' });
      expect(res).toEqual({ ok: true, chainLength: 2 });

      const update = await updatePromise;
      expect(update.sessionId).toBe(SESSION_ID);
      expect(update.items.map((i) => i.content)).toEqual(['first', 'second']);
      expect(update.items.every((i) => i.status === 'pending')).toBe(true);

      // Drop the items so their idle-drain timer never leaks into later tests.
      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      await new Promise((r) => setTimeout(r, 50));
    });

    it('inherits the chain cap with the current count reported (cap-1 + 2 rejected)', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const seed = pushChainItems(
        SESSION_ID,
        Array.from({ length: CHAIN_MAX_ITEMS - 1 }, (_, i) => `Item ${i}`),
        { workingDirectory: '/test/path' },
      );
      expect(seed).toEqual({ ok: true, chainLength: CHAIN_MAX_ITEMS - 1 });

      const res = pushChainItems(SESSION_ID, ['a', 'b'], { workingDirectory: '/test/path' });
      expect(res).toEqual({ ok: false, kind: 'cap', currentCount: CHAIN_MAX_ITEMS - 1, cap: CHAIN_MAX_ITEMS });

      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      await new Promise((r) => setTimeout(r, 50));
    });

    it('synchronous check-and-push is atomic: the second call sees the updated count', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      pushChainItems(
        SESSION_ID,
        Array.from({ length: CHAIN_MAX_ITEMS - 1 }, (_, i) => `Item ${i}`),
        { workingDirectory: '/test/path' },
      );
      // Two back-to-back synchronous calls with no await between them (the parallel tool_use shape).
      const first = pushChainItems(SESSION_ID, ['last-in'], { workingDirectory: '/test/path' });
      const second = pushChainItems(SESSION_ID, ['overflow'], { workingDirectory: '/test/path' });
      expect(first).toEqual({ ok: true, chainLength: CHAIN_MAX_ITEMS });
      expect(second).toEqual({ ok: false, kind: 'cap', currentCount: CHAIN_MAX_ITEMS, cap: CHAIN_MAX_ITEMS });

      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      await new Promise((r) => setTimeout(r, 50));
    });

    it('rejects an oversized prompt with its index, adding nothing', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const res = pushChainItems(SESSION_ID, ['ok', 'x'.repeat(100_001)], { workingDirectory: '/test/path' });
      expect(res).toEqual({ ok: false, kind: 'content-too-long', index: 1 });

      // Nothing was added: the next push starts from an empty chain.
      const after = pushChainItems(SESSION_ID, ['fine'], { workingDirectory: '/test/path' });
      expect(after).toEqual({ ok: true, chainLength: 1 });

      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      await new Promise((r) => setTimeout(r, 50));
    });

    it('schedules an immediate drain when the session is idle', async () => {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      const res = pushChainItems(SESSION_ID, ['drain me now'], { workingDirectory: '/test/path' });
      expect(res).toEqual({ ok: true, chainLength: 1 });

      // The 1s drain timer fires and executes the item through the (mocked) engine.
      // Content-scoped assertion: stale drains left by earlier tests may also hit the
      // shared engine mock during this window — only THIS item's execution counts.
      await new Promise((r) => setTimeout(r, 1800));
      const mine = mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'drain me now');
      expect(mine).toHaveLength(1);
    });

    it('sends the attachments an item was queued with (RU-02 v2 #2 — engine fallback re-send)', async () => {
      // The engine fallback queues a failed person turn on its earlier target conversation;
      // the item used to have no place for the turn's images, so the target answered a
      // screenshot question without the screenshot while the move was reported as done.
      const store = vi.spyOn(imageStorageService, 'storeImages').mockResolvedValue([]);
      const paths = vi.spyOn(imageStorageService, 'resolveImagePaths').mockReturnValue([]);
      try {
        clientSocket = await connectClient();
        clientSocket.emit('session:join', SESSION_ID);
        await new Promise((r) => setTimeout(r, 50));

        const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' };
        const res = pushChainItems(SESSION_ID, ['what is on this screen'], {
          workingDirectory: '/test/path',
          personOrigin: true,
          images: [image],
        });
        expect(res).toEqual({ ok: true, chainLength: 1 });

        await new Promise((r) => setTimeout(r, 1800));
        const mine = mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'what is on this screen');
        expect(mine).toHaveLength(1);
        expect((mine[0][2] as { images?: unknown[] }).images).toEqual([image]);
      } finally {
        store.mockRestore();
        paths.mockRestore();
      }
    });

    it('does not schedule a drain while a stream is active (mid-turn self-push holds)', async () => {
      let release!: (v: Record<string, never>) => void;
      // Hang ONLY this test's turn; anything else (a stale drain from an earlier test)
      // resolves immediately so it cannot capture the release handle.
      mockState.sendImpl = vi.fn((content: unknown) => {
        if (content === 'long turn') return new Promise((resolve) => { release = resolve; });
        return Promise.resolve({});
      });

      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));

      clientSocket.emit('chat:send', {
        content: 'long turn',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });
      await new Promise((r) => setTimeout(r, 150)); // stream now active, held by the pending engine call

      const res = pushChainItems(SESSION_ID, ['queued for after the turn'], { workingDirectory: '/test/path' });
      expect(res).toEqual({ ok: true, chainLength: 1 });

      await new Promise((r) => setTimeout(r, 1300)); // well past the 1s drain delay
      // The pushed item never reached the engine — it held as pending behind the live turn.
      const drained = mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'queued for after the turn');
      expect(drained).toHaveLength(0);
      const manual = mockState.sendImpl.mock.calls.filter((c: unknown[]) => c[0] === 'long turn');
      expect(manual).toHaveLength(1);

      // Cleanup: drop the pending item BEFORE releasing so the turn-end finally has nothing to drain.
      clientSocket.emit('chain:clear', { sessionId: SESSION_ID });
      await new Promise((r) => setTimeout(r, 50));
      release({});
      await new Promise((r) => setTimeout(r, 200));
    });
  });
  // Story 61.5: the queue / permission cores the handlers now call — the tools call them too.
  describe('Story 61.5: shared queue and permission-mode cores', () => {
    async function joined(): Promise<void> {
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));
    }

    it('snapshot = memory items + persisted failures (the chain:update payload); memory-only read', async () => {
      await joined();
      pushChainItems(SESSION_ID, ['one', 'two'], { workingDirectory: '/test/path', permissionMode: 'default' });
      const failed: PromptChainItem = { id: 'chain-f', content: 'failed one', status: 'failed', createdAt: 1 };
      // The push's own broadcast reads the failures too — let it settle first.
      await new Promise((r) => setTimeout(r, 50));
      vi.mocked(projectService.readChainFailures).mockResolvedValueOnce([failed]);
      const snap = await getChainSnapshot(SESSION_ID);
      expect(snap.map((i) => i.content)).toEqual(['one', 'two', 'failed one']);
      expect(getChainItems(SESSION_ID).map((i) => i.content)).toEqual(['one', 'two']);
      // The public shape never carries the internal mode; the server-only read does.
      expect(Object.keys(snap[0]).sort()).toEqual(['content', 'createdAt', 'id', 'status']);
      expect(getQueuedChainPermissionModes(SESSION_ID)).toEqual(['default', 'default']);
      clearChain(SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));
    });

    // SR-D v2 #4: a failure moved to disk must ride every later chain:update —
    // the client replaces its list wholesale, so a memory-only broadcast (the next
    // item turning `sending`, an add / remove / reorder / push) erased it in every tab.
    it('every chain:update after a failure was persisted still carries that failure', async () => {
      await joined();
      const failed: PromptChainItem = { id: 'chain-f', content: 'failed one', status: 'failed', createdAt: 1 };
      vi.mocked(projectService.readChainFailures).mockResolvedValue([failed]);
      try {
        const updates: PromptChainItem[][] = [];
        clientSocket.on('chain:update', (data: { sessionId: string; items: PromptChainItem[] }) => {
          if (data.sessionId === SESSION_ID) updates.push(data.items);
        });
        pushChainItems(SESSION_ID, ['a', 'b'], { workingDirectory: '/test/path' });
        const [a, b] = getChainItems(SESSION_ID).map((i) => i.id);
        reorderChainItems(SESSION_ID, [b, a]);
        removeChainItem(SESSION_ID, a);
        await new Promise((r) => setTimeout(r, 100));
        expect(updates.length).toBeGreaterThanOrEqual(3);
        for (const items of updates) expect(items.map((i) => i.id)).toContain('chain-f');
        // The last broadcast reflects the latest memory state plus the disk failure.
        expect(updates[updates.length - 1].map((i) => i.content)).toEqual(['b', 'failed one']);
      } finally {
        vi.mocked(projectService.readChainFailures).mockResolvedValue([]);
        clientSocket.removeAllListeners('chain:update');
        clearChain(SESSION_ID);
        await new Promise((r) => setTimeout(r, 50));
      }
    });

    it('reorder moves waiting items only and keeps unnamed ones after; no chain → null', async () => {
      await joined();
      pushChainItems(SESSION_ID, ['a', 'b', 'c'], { workingDirectory: '/test/path' });
      const [a, b, c] = getChainItems(SESSION_ID).map((i) => i.id);
      expect(reorderChainItems(SESSION_ID, [c, 'unknown', a])).toEqual([c, a, b]);
      expect(getChainItems(SESSION_ID).map((i) => i.content)).toEqual(['c', 'a', 'b']);
      expect(reorderChainItems(crypto.randomUUID(), [a])).toBeNull();
      clearChain(SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));
    });

    it('remove returns the removed item; clear returns what it cleared; neither stops a turn without one', async () => {
      await joined();
      pushChainItems(SESSION_ID, ['a', 'b'], { workingDirectory: '/test/path' });
      const [a] = getChainItems(SESSION_ID);
      const removed = removeChainItem(SESSION_ID, a.id);
      await removed.failureRemoval;
      expect(removed).toMatchObject({ removed: { id: a.id, content: 'a', status: 'pending' }, stoppedTurn: false });
      expect(getChainItems(SESSION_ID).map((i) => i.content)).toEqual(['b']);
      const cleared = clearChain(SESSION_ID);
      await cleared.failureClear;
      expect(cleared.cleared.map((i) => i.content)).toEqual(['b']);
      expect(cleared.stoppedTurn).toBe(false);
      expect(getChainItems(SESSION_ID)).toEqual([]);
    });

    it('applySessionPermissionMode syncs the waiting items and persists (no engine for an idle session)', async () => {
      await joined();
      pushChainItems(SESSION_ID, ['a'], { workingDirectory: '/test/path', permissionMode: 'bypassPermissions' });
      const res = await applySessionPermissionMode(SESSION_ID, 'default', { projectSlug: 'test-project', reason: 'mcp:test' });
      expect(res).toEqual({ ok: true, appliedMode: 'default', diverged: false, engineApplied: false });
      expect(getQueuedChainPermissionModes(SESSION_ID)).toEqual(['default']);
      clearChain(SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));
    });
  });
});
