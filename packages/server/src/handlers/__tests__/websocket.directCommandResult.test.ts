/**
 * Story BS-19 (AC7 / AC8) — the turn-end broadcast's rescue pass.
 *
 * At turn end the server re-reads the session record and the client REPLACES its
 * whole message list with the result. The engine does not write direct-dispatch
 * command output (`/recap`, `/goal`, …) to the record, so for that family "replace"
 * means "delete an answer the user is looking at". This suite pins the rescue that
 * fixes it — and, more importantly, pins the NINE shapes it must leave alone, since
 * every one of them is an ordinary conversation the rescue would otherwise damage.
 *
 * Harness: `createHeadlessStream` registers a stream (and its project mapping) and
 * `finalizeStream` hands that same stream to the completion broadcast, so filling the
 * stream buffer by hand and calling `finalizeStream` drives every fixture through the
 * real reload-success path. The reload list itself is controlled by mocking
 * sessionBufferManager.
 *
 * NOTE the headless stream leaves BOTH engine axis fields unset. That is deliberate:
 * it is the production shape of a queue-run turn, so an implementation that wrote the
 * guards as "is it claude" / "is it sdk" instead of "is it codex" / "is it cli" fails
 * the very first test here rather than silently killing the queue path.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import type { HistoryMessage } from '@hammoc/shared';
import { initializeWebSocket, createHeadlessStream, finalizeStream } from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';
import { stoppedTurnStore } from '../../services/stoppedTurnStore.js';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    existsSync: vi.fn().mockReturnValue(true),
    mkdirSync: vi.fn(),
    statSync: vi.fn().mockReturnValue({ size: 10, mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) }),
    // Translation bundles are the one thing that must really come off disk here:
    // the AC8 notice is composed from the SERVER resources, and a stubbed read
    // would leave i18next echoing the raw key back — which passes a "contains the
    // cause string" assertion while proving nothing about the wording.
    readFileSync: vi.fn((p: unknown, ...rest: unknown[]) =>
      String(p).endsWith('server.json')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ? (actual.readFileSync as any)(p, ...rest)
        : ''),
    readdirSync: vi.fn().mockReturnValue([]),
    unlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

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

// RU-08 v2 #43 · #44 · #45: the turn end keeps a stopped turn for the reload to merge back.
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
    sendMessageWithCallbacks() { return Promise.resolve({ done: true }); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
  },
  lookupEngineCommands: vi.fn().mockResolvedValue(null),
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
    getStatus: vi.fn().mockResolvedValue({ cliInstalled: true, authenticated: true, pinnedVersion: '0.159.3', platformSupported: true, install: { phase: 'idle' } }),
    setRateLimitsBroadcast: vi.fn(),
  },
}));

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
    getProjectDir = vi.fn().mockReturnValue('/mock/projects/slug');
    getSessionProvider = vi.fn().mockResolvedValue('claude');
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    upsertCodexSessionEntry = vi.fn().mockResolvedValue(undefined);
    updateCodexSessionTurnEnd = vi.fn().mockResolvedValue(undefined);
    // Completed Codex turns write their canonical transcript to the native store.
    getCodexRolloutPath = vi.fn().mockResolvedValue('/mock/.codex/sessions/rollout.jsonl');
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn().mockResolvedValue({}),
    readPreferences: vi.fn().mockResolvedValue({}),
    getTerminalEnabled: vi.fn().mockReturnValue(true),
  },
}));

vi.mock('../../config/index.js', () => ({
  config: {
    chat: { timeoutMs: 300000 },
    websocket: { cors: { origin: 'http://localhost:5173', methods: ['GET', 'POST'], credentials: true } },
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
  AbortedError: class AbortedError extends Error {},
  SDKErrorCode: { UNKNOWN: 'UNKNOWN', CONTEXT_OVERFLOW: 'CONTEXT_OVERFLOW' },
}));

vi.mock('../../services/rateLimitProbeService.js', () => ({
  rateLimitProbeService: {
    startPolling: vi.fn(), stopPolling: vi.fn(),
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

// Unique across this directory — test files run in parallel and every websocket
// suite binds a real port (3094-3099 are taken by the neighbouring suites).
const TEST_PORT = 3093;

describe('Story BS-19: direct-dispatch result survives the turn-end reload', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket | undefined;
  let sessionCounter = 0;

  /**
   * Prior conversation. Every fixture carries it because a comparison written
   * against "does the list have ANY assistant entry" passes on a first-turn fixture
   * and then never fires again — the reload list is the WHOLE conversation, not this
   * turn's slice.
   */
  function priorConversation(): HistoryMessage[] {
    return [
      { id: 'u1', type: 'user', content: 'first question', timestamp: '2026-08-01T00:00:00.000Z' },
      { id: 'a1', type: 'assistant', content: 'first answer', timestamp: '2026-08-01T00:00:01.000Z' },
      { id: 'u2', type: 'user', content: 'second question', timestamp: '2026-08-01T00:00:02.000Z' },
      { id: 'a2', type: 'assistant', content: 'second answer', timestamp: '2026-08-01T00:00:03.000Z' },
    ];
  }

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  /**
   * Drive one turn: register a headless stream, let the caller fill its buffer, then
   * finalize and return the message list that was broadcast.
   */
  async function runTurn(
    reload: HistoryMessage[],
    fill: (stream: ReturnType<typeof createHeadlessStream>['stream'], emit: (e: string, d: unknown) => void) => void,
  ): Promise<HistoryMessage[]> {
    const sessionId = `bs19-session-${++sessionCounter}`;
    vi.mocked(sessionBufferManager.reloadFromJSONL).mockResolvedValue(reload);

    clientSocket = await connectClient();
    clientSocket.emit('session:join', sessionId);
    const broadcast = new Promise<HistoryMessage[]>((resolve) => {
      clientSocket!.on('stream:complete-messages', (payload: { messages: HistoryMessage[] }) => {
        resolve(payload.messages);
      });
    });
    await new Promise((r) => setTimeout(r, 50));

    const { stream, emit } = createHeadlessStream(sessionId, new AbortController(), 'test-slug');
    fill(stream, emit);
    await finalizeStream(sessionId);
    return broadcast;
  }

  /**
   * Record entries the engine wrote DURING this turn — stamped after the stream
   * started, the way the record really is. The prior conversation stays in the past,
   * which is the axis the rescue compares on: only this turn's entries can pair with
   * this turn's blocks (RU-01.2.1 v2 verify34 #50).
   */
  function thisTurn(
    stream: { startedAt: number },
    entries: Array<Omit<HistoryMessage, 'timestamp'>>,
  ): HistoryMessage[] {
    return entries.map((e, i) => ({ ...e, timestamp: new Date(stream.startedAt + i + 1).toISOString() }) as HistoryMessage);
  }

  const assistantsWith = (messages: HistoryMessage[], text: string) =>
    messages.filter((m) => m.type === 'assistant' && m.content.trim() === text);

  beforeEach(async () => {
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => { httpServer.listen(TEST_PORT, () => resolve()); });
  });

  afterEach(async () => {
    if (clientSocket?.connected) clientSocket.disconnect();
    clientSocket = undefined;
    await new Promise<void>((resolve) => { ioServer.close(() => resolve()); });
    await new Promise<void>((resolve) => { httpServer.close(() => resolve()); });
    vi.clearAllMocks();
  });

  // ---------------------------------------------------------------- AC7 core

  it('① keeps a direct-dispatch result the record does not have — exactly once', async () => {
    const reload = priorConversation();
    reload.push({ id: 'u3', type: 'user', content: '/recap', timestamp: '2026-08-01T00:00:04.000Z' });
    // Captured BEFORE the turn like the nine sibling fixtures: the broadcast list and
    // `reload` are the same array, so comparing against `reload.length` afterwards
    // would measure the push against itself and could never fail.
    const before = reload.length;

    const messages = await runTurn(reload, (_stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'Session recap: three files touched.' });
      emit('message:complete', { id: 'r1', content: 'Session recap: three files touched.' });
    });

    // "exactly one" and not merely "present": the broadcast list and the session
    // buffer are the SAME array, so an implementation that pushes to the list AND
    // calls addMessage lands the result twice — and "is it there" would pass.
    expect(assistantsWith(messages, 'Session recap: three files touched.')).toHaveLength(1);
    // Both engine axis fields are unset on this stream (the queue-run shape), so this
    // also fixes the guard polarity: written as "is it claude"/"is it sdk", nothing
    // would have been kept here.
    expect(messages).toHaveLength(before + 1);
  });

  it('② leaves an ordinary multi-block turn alone (tool between two text blocks)', async () => {
    const reload = priorConversation();
    let before = 0;

    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(...thisTurn(stream, [
        { id: 'u3', type: 'user', content: 'do the thing' },
        { id: 'a3', type: 'assistant', content: 'Let me look at the file.' },
        { id: 'a3-tool', type: 'tool_use', content: 'Calling Read' },
        { id: 'a4', type: 'assistant', content: 'It is already handled.' },
      ]));
      before = reload.length;
      // Two BLOCKS with a tool call between them — the shape that separates a
      // block-wise comparison from one that concatenates the whole turn. A
      // single-block fixture would let the concatenating version pass, and that
      // version grows a duplicate bubble on every tool-using turn.
      emit('message:chunk', { messageId: 'blk-1', content: 'Let me look ' });
      emit('message:chunk', { messageId: 'blk-1', content: 'at the file.' });
      emit('tool:call', { id: 't1', name: 'Read' });
      emit('tool:result', { toolCallId: 't1', result: { success: true } });
      emit('message:chunk', { messageId: 'blk-2', content: 'It is already handled.' });
      emit('message:complete', { id: 'r1', content: 'Let me look at the file.It is already handled.' });
    });

    expect(messages).toHaveLength(before);
  });

  // ---------------------------------------------------------------- AC8 core

  it('③ replaces a completed-but-empty result with a notice carrying the cause string', async () => {
    const reload = priorConversation();
    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(
        { id: 'u3', type: 'user', content: '/security-review', timestamp: new Date(stream.startedAt).toISOString() },
        {
          id: 'u4',
          type: 'user',
          content:
            '<local-command-stderr>fatal: ambiguous argument \'origin/HEAD...\'</local-command-stderr>',
          timestamp: new Date(stream.startedAt + 1).toISOString(),
        },
      );
      emit('message:complete', { id: 'r1', content: '' });
    });

    const added = messages[messages.length - 1];
    expect(added.type).toBe('assistant');
    expect(added.content).toContain('produced no output');
    // The cause string rides along. Read off the RELOAD LIST — the stream parser
    // drops this user text without emitting anything, so it is not in the buffer.
    expect(added.content).toContain("fatal: ambiguous argument 'origin/HEAD...'");
  });

  // ------------------------------------------------- exclusions (the real risk)

  it('④ does nothing on a codex turn', async () => {
    const reload = priorConversation();
    const before = reload.length;
    const messages = await runTurn(reload, (stream, emit) => {
      stream.provider = 'codex';
      emit('message:chunk', { messageId: 'blk-1', content: 'codex said something' });
      emit('message:complete', { id: 'r1', content: 'codex said something' });
    });
    expect(messages).toHaveLength(before);
  });

  it('⑤ does nothing on a turn the user stopped', async () => {
    const reload = priorConversation();
    const before = reload.length;
    const messages = await runTurn(reload, (stream, emit) => {
      // Story 38.3's Stop leaves the abort signal UNSET and ends the turn via
      // interrupt(), which still emits a completion event carrying the partial text.
      stream.userInterrupted = true;
      emit('message:chunk', { messageId: 'blk-1', content: 'half-written answer' });
      emit('message:complete', { id: 'r1', content: 'half-written answer' });
    });
    expect(messages).toHaveLength(before);
  });

  it('⑤b does nothing on a hard-aborted turn', async () => {
    const reload = priorConversation();
    const before = reload.length;
    const messages = await runTurn(reload, (stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'half-written answer' });
      emit('message:complete', { id: 'r1', content: 'half-written answer' });
      stream.abortController.abort();
    });
    expect(messages).toHaveLength(before);
  });

  it('⑥ adds neither a notice nor a message when the turn died without completing', async () => {
    const reload = priorConversation();
    const before = reload.length;
    const messages = await runTurn(reload, (_stream, emit) => {
      // Partial text IS in the buffer and is NOT in the record — the same shape a
      // direct-dispatch result has. Leaving the text out of the fixture would stop
      // this from testing the AC7 half at all.
      emit('message:chunk', { messageId: 'blk-1', content: 'partial before the engine died' });
      emit('result:error', { subtype: 'error_during_execution', result: 'engine died' });
    });
    expect(messages).toHaveLength(before);
    expect(messages.some((m) => m.content.includes('produced no output'))).toBe(false);
  });

  it('⑦ judges on the LAST completion event when one broadcast covers two engine turns', async () => {
    const reload = priorConversation();
    let before = 0;

    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(...thisTurn(stream, [
        { id: 'u3', type: 'user', content: 'the real question' },
        { id: 'a3', type: 'assistant', content: 'the real answer' },
      ]));
      before = reload.length;
      // Auto-compaction: /compact and the retried message ride the SAME callbacks,
      // so the buffer holds two completion events and two turns of text.
      emit('system:compact', { trigger: 'auto', preTokens: 30000 });
      emit('message:complete', { id: 'r-compact', content: '' });
      emit('message:chunk', { messageId: 'blk-2', content: 'the real answer' });
      emit('message:complete', { id: 'r-real', content: 'the real answer' });
    });

    // Neither output fires: the first (empty) completion is out of the window, and
    // the second turn's text is already in the record.
    expect(messages).toHaveLength(before);
  });

  it('⑧ does nothing on a CLI(PTY) turn, whose buffer holds provisional AND canonical text', async () => {
    const reload = priorConversation();
    reload.push({ id: 'a3', type: 'assistant', content: 'canonical answer', timestamp: '2026-08-01T00:00:09.000Z' });
    const before = reload.length;

    const messages = await runTurn(reload, (stream, emit) => {
      stream.engineMode = 'cli';
      emit('message:chunk', { messageId: 'prov-1', content: 'canonic answ', provisional: true });
      emit('message:chunk', { messageId: 'canon-1', content: 'canonical answer', provisional: false });
      emit('message:complete', { id: 'r1', content: 'canonical answer' });
    });

    expect(messages).toHaveLength(before);
  });

  it('⑨ does not resurrect blocks the reload parser discards (blank / filler)', async () => {
    const reload = priorConversation();
    let before = 0;

    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(...thisTurn(stream, [{ id: 'a3', type: 'assistant', content: 'the prose block' }]));
      before = reload.length;
      // A blank block ("e.g. before thinking blocks" — an everyday case) and the
      // harness's empty-turn filler. The parser drops both, so they can NEVER match
      // any record entry: without a floor they would both become bubbles.
      emit('message:chunk', { messageId: 'blk-1', content: '   ' });
      emit('message:chunk', { messageId: 'blk-2', content: 'the prose block' });
      emit('message:chunk', { messageId: 'blk-3', content: 'No response requested.' });
      emit('message:complete', { id: 'r1', content: 'the prose block' });
    });

    expect(messages).toHaveLength(before);
  });

  it('⑩ does not call a real compaction a silent failure', async () => {
    const reload = priorConversation();
    const before = reload.length;

    const messages = await runTurn(reload, (_stream, emit) => {
      // Measured 2026-08-12: a successful /compact returns subtype=success with a
      // ZERO-length body and zero assistant text — word for word AC8's predicate.
      // It is hidden from the palette but alive as a favorites chip, so users press it.
      emit('system:compact', { trigger: 'manual', preTokens: 29682 });
      emit('message:complete', { id: 'r1', content: '' });
    });

    expect(messages).toHaveLength(before);
    expect(messages.some((m) => m.content.includes('produced no output'))).toBe(false);
  });

  // ------------------- RU-01.2.1 v2 verify34 #50 — compare against THIS turn only

  it('⑪ keeps a direct-dispatch result even when an earlier answer has the same text', async () => {
    // The reload is the whole conversation. An earlier "OK" must not stand in for
    // this turn's "OK", which the record never got.
    const reload = priorConversation();
    reload.push(
      { id: 'u3', type: 'user', content: 'third question', timestamp: '2026-08-01T00:00:04.000Z' },
      { id: 'a3', type: 'assistant', content: 'OK', timestamp: '2026-08-01T00:00:05.000Z' },
    );
    let before = 0;

    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(...thisTurn(stream, [{ id: 'u4', type: 'user', content: '/recap' }]));
      before = reload.length;
      emit('message:chunk', { messageId: 'blk-1', content: 'OK' });
      emit('message:complete', { id: 'r1', content: 'OK' });
    });

    expect(messages).toHaveLength(before + 1);
    expect(assistantsWith(messages, 'OK')).toHaveLength(2);
    expect(messages[messages.length - 1]).toMatchObject({ type: 'assistant', content: 'OK' });
  });

  it('⑫ adds nothing to an ordinary turn whose text repeats an earlier answer', async () => {
    // Count matching: the earlier "OK" and this turn's recorded "OK" are two entries,
    // and this turn's one block consumes exactly the one that belongs to it.
    const reload = priorConversation();
    reload.push(
      { id: 'u3', type: 'user', content: 'third question', timestamp: '2026-08-01T00:00:04.000Z' },
      { id: 'a3', type: 'assistant', content: 'OK', timestamp: '2026-08-01T00:00:05.000Z' },
    );
    let before = 0;

    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(...thisTurn(stream, [
        { id: 'u4', type: 'user', content: 'say ok again' },
        { id: 'a4', type: 'assistant', content: 'OK' },
      ]));
      before = reload.length;
      emit('message:chunk', { messageId: 'blk-1', content: 'OK' });
      emit('message:complete', { id: 'r1', content: 'OK' });
    });

    expect(messages).toHaveLength(before);
  });

  it('⑬ restores one of two equal blocks when the record has only one of them', async () => {
    const reload = priorConversation();
    let before = 0;

    const messages = await runTurn(reload, (stream, emit) => {
      reload.push(...thisTurn(stream, [
        { id: 'u3', type: 'user', content: 'run it twice' },
        { id: 'a3', type: 'assistant', content: 'Done.' },
      ]));
      before = reload.length;
      emit('message:chunk', { messageId: 'blk-1', content: 'Done.' });
      emit('tool:call', { id: 't1', name: 'Bash' });
      emit('tool:result', { toolCallId: 't1', result: { success: true } });
      emit('message:chunk', { messageId: 'blk-2', content: 'Done.' });
      emit('message:complete', { id: 'r1', content: 'Done.Done.' });
    });

    expect(messages).toHaveLength(before + 1);
    expect(assistantsWith(messages, 'Done.')).toHaveLength(2);
  });

  it('⑭ counts a record entry whose time cannot be read as this turn (no duplicate)', async () => {
    const reload = priorConversation();
    let before = 0;

    const messages = await runTurn(reload, (_stream, emit) => {
      reload.push(
        { id: 'u3', type: 'user', content: 'hello', timestamp: '' },
        { id: 'a3', type: 'assistant', content: 'hello back', timestamp: 'not-a-time' },
      );
      before = reload.length;
      emit('message:chunk', { messageId: 'blk-1', content: 'hello back' });
      emit('message:complete', { id: 'r1', content: 'hello back' });
    });

    expect(messages).toHaveLength(before);
  });

  // ------------------------------------------- RU-08 v2 #43 · #44 · #45 (Q65 ⓑ)

  it('⑮ a stopped Codex turn keeps its live text for the reload, before the reload reads the record', async () => {
    const order: string[] = [];
    vi.mocked(stoppedTurnStore.remember).mockImplementation(async () => { order.push('remember'); });
    vi.mocked(sessionBufferManager.reloadFromJSONL).mockImplementation(async () => { order.push('reload'); return priorConversation(); });
    let startedAt = 0;
    clientSocket = await connectClient();
    const sessionId = `bs19-session-${++sessionCounter}`;
    clientSocket.emit('session:join', sessionId);
    const broadcast = new Promise<void>((resolve) => clientSocket!.on('stream:complete-messages', () => resolve()));
    await new Promise((r) => setTimeout(r, 50));
    const { stream, emit } = createHeadlessStream(sessionId, new AbortController(), 'test-slug');
    stream.provider = 'codex';
    startedAt = stream.startedAt;
    emit('message:chunk', { messageId: 'item-1', content: 'Paragraph 1: al' });
    emit('message:chunk', { messageId: 'item-1', content: 'pha' });
    emit('message:chunk', { messageId: 'item-2', content: '   ' });
    stream.abortController.abort('user-abort');
    await finalizeStream(sessionId);
    await broadcast;

    expect(order).toEqual(['remember', 'reload']);
    expect(stoppedTurnStore.remember).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      startedAt: new Date(startedAt).toISOString(),
      texts: ['Paragraph 1: alpha'],
    }));
  });

  it('⑯ a timed-out turn is no person\'s stop — nothing is kept (its error card speaks for it)', async () => {
    await runTurn(priorConversation(), (stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'half' });
      stream.timedOut = true;
      stream.abortController.abort('user-abort');
    });
    expect(stoppedTurnStore.remember).not.toHaveBeenCalled();
  });

  it('⑰ a stopped CLI(PTY) turn keeps the stop without its provisional text', async () => {
    await runTurn(priorConversation(), (stream, emit) => {
      stream.engineMode = 'cli';
      stream.userInterrupted = true;
      emit('message:chunk', { messageId: 'prov-1', content: 'canonic answ', provisional: true });
    });
    expect(stoppedTurnStore.remember).toHaveBeenCalledTimes(1);
    expect(vi.mocked(stoppedTurnStore.remember).mock.calls[0][1]).not.toHaveProperty('texts');
  });

  it('⑱ an ordinary turn keeps nothing', async () => {
    await runTurn(priorConversation(), (_stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'answer' });
      emit('message:complete', { id: 'r1', content: 'answer' });
    });
    expect(stoppedTurnStore.remember).not.toHaveBeenCalled();
  });

  // ------------- an auto-compaction inside the turn (the reload shows only the epoch after it)

  /** The record after a mid-turn auto-compaction: the boundary, the summary, then the rest of the turn. */
  function postCompactEpoch(stream: { startedAt: number }, rest: Array<Omit<HistoryMessage, 'timestamp'>>): HistoryMessage[] {
    return thisTurn(stream, [
      { id: 'boundary', type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' },
      { id: 'summary', type: 'user', content: 'This session is being continued from a previous conversation' },
      ...rest,
    ]);
  }

  it('⑲ text streamed before a mid-turn auto-compaction is not put back after the turn\'s answer', async () => {
    let before = 0;
    const messages = await runTurn([], (stream, emit) => {
      // Before: the pre-compact blocks are in the epoch before the boundary, which the
      // reload does not show — each read as missing and went after the final answer.
      emit('message:chunk', { messageId: 'blk-1', content: 'progress before compaction' });
      emit('system:compact', { trigger: 'auto', preTokens: 0, phase: 'start' });
      emit('system:compact', { trigger: 'auto', preTokens: 180000 });
      emit('message:chunk', { messageId: 'blk-2', content: 'final answer' });
      emit('message:complete', { id: 'r1', content: 'final answer' });
      const reload = postCompactEpoch(stream, [{ id: 'a-final', type: 'assistant', content: 'final answer' }]);
      vi.mocked(sessionBufferManager.reloadFromJSONL).mockResolvedValue(reload);
      before = reload.length;
    });
    expect(messages).toHaveLength(before);
    expect(messages.at(-1)?.content).toBe('final answer');
  });

  it('⑳ a direct-dispatch result after a mid-turn auto-compaction is still kept', async () => {
    let before = 0;
    const messages = await runTurn([], (stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'progress before compaction' });
      emit('system:compact', { trigger: 'auto', preTokens: 180000 });
      emit('message:chunk', { messageId: 'blk-2', content: 'Session recap: three files touched.' });
      emit('message:complete', { id: 'r1', content: 'Session recap: three files touched.' });
      const reload = postCompactEpoch(stream, []);
      vi.mocked(sessionBufferManager.reloadFromJSONL).mockResolvedValue(reload);
      before = reload.length;
    });
    expect(messages).toHaveLength(before + 1);
    expect(assistantsWith(messages, 'Session recap: three files touched.')).toHaveLength(1);
    expect(assistantsWith(messages, 'progress before compaction')).toHaveLength(0);
  });

  it('㉑ a stopped turn keeps only the text after its mid-turn auto-compaction', async () => {
    await runTurn(priorConversation(), (stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'progress before compaction' });
      emit('system:compact', { trigger: 'auto', preTokens: 180000 });
      emit('message:chunk', { messageId: 'blk-2', content: 'half-written answer' });
      stream.userInterrupted = true;
    });
    expect(stoppedTurnStore.remember).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      texts: ['half-written answer'],
    }));
  });
});
