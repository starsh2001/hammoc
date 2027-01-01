/**
 * Story 57.3 — session-entry history window: declaration, window send, earlier
 * pages (stream:load-prefix), stale answers, branch-switch editions.
 *
 * The equivalence judge, as in 57.2: in the same room, a socket that did NOT
 * declare the window receives the whole canonical. A declaring socket's window,
 * extended to 0 by successive stream:load-prefix pages, must deep-equal it.
 *
 * Harness: the 57.2 turn-end diff harness (real socket server + real client
 * sockets, REAL session buffer manager — editions and per-socket records live in
 * it — with only the reload intercepted).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import type { HistoryMessage, StreamHistoryPayload, StreamCompleteMessagesPayload, StreamHistoryPrefixPayload, HistoryPrefixSummary } from '@hammoc/shared';
import { applyMessagesDiff, HISTORY_WINDOW_SIZE, getBaseUuid, summarizeHistoryPrefix } from '@hammoc/shared';
import { initializeWebSocket, createHeadlessStream, finalizeStream, hydrateSessionBuffer } from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';
import { sessionService } from '../../services/sessionService.js';
import { codexRolloutCache } from '../../services/codexRolloutCache.js';
import { sessionHandoffStore } from '../../services/sessionHandoffStore.js';
import { createLogger } from '../../utils/logger.js';
import { setSlowRequestThresholdForTests } from '../../utils/requestTiming.js';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    existsSync: vi.fn().mockReturnValue(true),
    mkdirSync: vi.fn(),
    statSync: vi.fn().mockReturnValue({ size: 10, mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) }),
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

// SR-D v2 #5: where the engine fallback sent a conversation's messages — none unless a test says so.
vi.mock('../../services/sessionHandoffStore.js', () => ({
  sessionHandoffStore: { read: vi.fn().mockResolvedValue([]), remember: vi.fn().mockResolvedValue(undefined) },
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
    getLastContextUsage = vi.fn().mockResolvedValue(null);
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
  // LogLevel.INFO — the turn-cost line asks it (without it that line, and the join's history
  // stages it records, would fail silently inside its best-effort guard).
  getEffectiveLogLevel: vi.fn().mockReturnValue(2),
}));

// Unique across this directory — suites run in parallel and each binds a real port.
const TEST_PORT = 3094;
const SLUG = 'test-slug';

/**
 * A client tab reduced to the Story 57.2 + 57.3 contract: the canonical baseline
 * is (edition, window start, window messages); a diff applies only when it starts
 * inside the window, otherwise the tab must resync. Earlier pages prepend.
 */
class Tab {
  base: { edition: number; windowStart: number; messages: HistoryMessage[]; prefix?: HistoryPrefixSummary } | null = null;
  histories: StreamHistoryPayload[] = [];
  turnEnds: Array<StreamCompleteMessagesPayload & { outcome: 'applied' | 'resync' | 'mismatch' }> = [];

  constructor(readonly socket: ClientSocket, readonly window: boolean) {
    socket.on('stream:history', (d: StreamHistoryPayload) => {
      this.histories.push(d);
      this.base = d.edition !== undefined
        ? { edition: d.edition, windowStart: d.windowStart ?? 0, messages: d.messages, prefix: d.prefix }
        : null;
    });
    socket.on('stream:complete-messages', (d: StreamCompleteMessagesPayload) => {
      if (d.diff === undefined) {
        this.base = d.edition !== undefined ? { edition: d.edition, windowStart: 0, messages: d.messages } : null;
        this.turnEnds.push({ ...d, outcome: 'applied' });
        return;
      }
      if (!this.base || this.base.edition !== d.diff.fromEdition) {
        this.turnEnds.push({ ...d, outcome: 'mismatch' });
        return;
      }
      if (d.diff.start < this.base.windowStart) {
        this.turnEnds.push({ ...d, outcome: 'resync' });
        return;
      }
      const ws = this.base.windowStart;
      this.base = {
        ...this.base,
        edition: d.diff.toEdition,
        messages: applyMessagesDiff(this.base.messages, { ...d.diff, start: d.diff.start - ws }),
      };
      this.turnEnds.push({ ...d, outcome: 'applied' });
    });
  }

  nextHistory(): Promise<StreamHistoryPayload> {
    return new Promise((resolve) => this.socket.once('stream:history', resolve));
  }

  nextTurnEnd(): Promise<void> {
    return new Promise((resolve) => this.socket.once('stream:complete-messages', () => setTimeout(resolve, 0)));
  }

  async requestPrefix(req: { sessionId: string; edition?: number; before?: number; toolUseId?: string }): Promise<StreamHistoryPrefixPayload> {
    const reply = new Promise<StreamHistoryPrefixPayload>((resolve) => this.socket.once('stream:history-prefix', resolve));
    this.socket.emit('stream:load-prefix', {
      sessionId: req.sessionId,
      edition: req.edition ?? this.base!.edition,
      before: req.before ?? this.base!.windowStart,
      ...(req.toolUseId && { toolUseId: req.toolUseId }),
    });
    return reply;
  }

  /** Pull earlier pages until the window reaches 0 (the client's prepend rule). */
  async loadAll(sessionId: string): Promise<void> {
    while (this.base!.windowStart > 0) {
      const page = await this.requestPrefix({ sessionId });
      if (page.stale) throw new Error('unexpected stale page');
      expect(page.edition).toBe(this.base!.edition);
      expect(page.start + page.messages.length).toBe(this.base!.windowStart);
      this.base = {
        edition: this.base!.edition,
        windowStart: page.start,
        messages: [...page.messages, ...this.base!.messages],
        prefix: page.prefix,
      };
    }
  }
}

const UUID = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

const msg = (id: string, type: HistoryMessage['type'], content: string, ts: number, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, type, content, timestamp: new Date(Date.UTC(2026, 9, 3, 0, 0, 0, ts)).toISOString(), ...extra });

/** `turns` user/assistant turns; every assistant turn is split into 3 fragments (one turn group). */
function conversation(turns: number): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  let ts = 0;
  for (let i = 1; i <= turns; i++) {
    const a = UUID(i);
    out.push(
      msg(`u${i}`, 'user', i % 7 === 1 ? '/BMad:agents:dev' : `question ${i}`, ++ts),
      msg(a, 'assistant', `answer ${i}`, ++ts),
      msg(`${a}-tool-toolu_${i}`, 'tool_use', '', ++ts, { toolName: 'Bash', toolResult: { success: true, output: 'ok' } }),
      msg(`${a}-text-2`, 'assistant', `done ${i}`, ++ts),
    );
  }
  return out;
}

describe('Story 57.3: session-entry history window', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const opened: ClientSocket[] = [];
  let sessionCounter = 0;
  let reloadResult: HistoryMessage[] = [];
  let branchReloadResult: HistoryMessage[] = [];
  let reloadSpy: ReturnType<typeof vi.spyOn> | undefined;

  async function openTab(window: boolean, diff = true): Promise<Tab> {
    const auth: Record<string, number> = {};
    if (diff) auth.messagesDiff = 1;
    if (window) auth.historyWindow = 1;
    const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'], auth });
    opened.push(socket);
    await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
    return new Tab(socket, window);
  }

  async function join(tab: Tab, sessionId: string, projectSlug?: string): Promise<void> {
    const status = new Promise<void>((resolve) => tab.socket.once('stream:status', () => resolve()));
    tab.socket.emit('session:join', sessionId, projectSlug);
    await status;
  }

  async function turn(sessionId: string, reload: HistoryMessage[], tabs: Tab[]): Promise<void> {
    reloadResult = reload;
    const waits = tabs.map((t) => t.nextTurnEnd());
    createHeadlessStream(sessionId, new AbortController(), SLUG);
    await finalizeStream(sessionId);
    await Promise.all(waits);
  }

  /** A session whose buffer holds `messages` (one headless turn), joined by a window tab and a legacy tab. */
  async function seeded(messages: HistoryMessage[]): Promise<{ sid: string; w: Tab; l: Tab }> {
    const sid = `s573-${++sessionCounter}`;
    reloadResult = messages;
    createHeadlessStream(sid, new AbortController(), SLUG);
    await finalizeStream(sid);
    const w = await openTab(true);
    const l = await openTab(false);
    await join(w, sid, SLUG);
    await join(l, sid, SLUG);
    return { sid, w, l };
  }

  beforeEach(async () => {
    reloadSpy = vi.spyOn(sessionBufferManager, 'reloadFromJSONL').mockImplementation(async (sessionId, _slug, selections) => {
      const fresh = structuredClone(selections ? branchReloadResult : reloadResult);
      if (!selections) sessionBufferManager.setMessages(sessionId, fresh);
      return fresh;
    });
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => { httpServer.listen(TEST_PORT, () => resolve()); });
  });

  afterEach(async () => {
    for (const s of opened.splice(0)) if (s.connected) s.disconnect();
    await new Promise<void>((resolve) => { ioServer.close(() => resolve()); });
    await new Promise<void>((resolve) => { httpServer.close(() => resolve()); });
    // Restore only the spy — restoreAllMocks would also strip the module mocks' implementations.
    reloadSpy?.mockRestore();
  });

  // ------------------------------------------------------------ entry

  it('large entry: the declared socket gets the last N at a group start; pages to 0 rebuild the whole canonical', async () => {
    const { sid, w, l } = await seeded(conversation(40)); // 160 messages
    const whole = l.histories[0];
    expect(whole.windowStart).toBeUndefined();
    expect(whole.messages).toHaveLength(160);

    const win = w.histories[0];
    // The edition names the WHOLE array — the same one the undeclared socket got.
    expect(win.edition).toBe(whole.edition);
    expect(win.windowStart).toBeGreaterThan(0);
    expect(win.messages.length).toBeLessThanOrEqual(HISTORY_WINDOW_SIZE + 3);
    expect(win.windowStart! + win.messages.length).toBe(160);
    // Aligned: the window's first message starts its turn group.
    expect(getBaseUuid(whole.messages[win.windowStart!].id)).not.toBe(getBaseUuid(whole.messages[win.windowStart! - 1].id));
    expect(win.prefix).toEqual(summarizeHistoryPrefix(whole.messages, win.windowStart!));
    expect(JSON.stringify(win).length).toBeLessThan(JSON.stringify(whole).length / 2);

    await w.loadAll(sid);
    expect(w.base!.messages).toEqual(whole.messages);
    expect(w.base!.prefix).toBeUndefined();
  });

  it('small entry: window ≥ conversation → the current payload plus the edition, nothing more', async () => {
    const { w, l } = await seeded(conversation(5)); // 20 messages
    expect(Object.keys(w.histories[0]).sort()).toEqual(['edition', 'messages', 'sessionId']);
    expect(w.histories[0]).toEqual(l.histories[0]);
  });

  it('Story 66.3: a join is timed to the end of the history it sends — its slow-request line carries the send stage', async () => {
    // Every module's logger is the one mock object here, the slow-request lines' included.
    const warn = vi.mocked(createLogger)('slowRequest').warn as ReturnType<typeof vi.fn>;
    const joinLines = () => warn.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('slow-request: socket session:join'));
    setSlowRequestThresholdForTests(0);
    try {
      // A recorded conversation's id (the permission-memory branch) and another id (the other branch).
      for (const sid of [UUID(66003), `s663-${++sessionCounter}`]) {
        reloadResult = conversation(3);
        createHeadlessStream(sid, new AbortController(), SLUG);
        await finalizeStream(sid);
        warn.mockClear();
        await join(await openTab(false), sid, SLUG);
        await vi.waitFor(() => expect(joinLines()).toHaveLength(1));
        // Ended after the history went out (its send is a stage), not when the handler handed the work off.
        expect(joinLines()[0]).toMatch(/^slow-request: socket session:join end=done total=\d+ms stages=(?:\S*,)?history\.send=\d+(?:,\S*)? stall=/);
      }
    } finally {
      setSlowRequestThresholdForTests();
    }
  });

  it('a page asked for a target tool reaches back to that tool card', async () => {
    const { sid, w, l } = await seeded(conversation(40));
    const whole = l.histories[0].messages;
    const page = await w.requestPrefix({ sessionId: sid, toolUseId: 'toolu_2' });
    if (page.stale) throw new Error('stale');
    expect(page.targetFound).toBe(true);
    expect(page.messages.some((m) => m.id.endsWith('-tool-toolu_2'))).toBe(true);
    expect(page.messages).toEqual(whole.slice(page.start, w.base!.windowStart));

    const missing = await w.requestPrefix({ sessionId: sid, toolUseId: 'toolu_nope' });
    if (missing.stale) throw new Error('stale');
    expect(missing.targetFound).toBe(false);
  });

  it('a headless turn on a cold buffer (server restart) still hands a mid-stream joiner the prior turns', async () => {
    const sid = `s573-${++sessionCounter}`;
    reloadResult = conversation(3);
    createHeadlessStream(sid, new AbortController(), SLUG);
    await hydrateSessionBuffer(sid, SLUG);
    const t = await openTab(false);
    const history = t.nextHistory();
    await join(t, sid, SLUG);
    expect((await history).messages).toEqual(conversation(3));
    await finalizeStream(sid);
  });

  // ------------------------------------------------------------ stale answers

  it('stale: outside the room, another edition, or a position outside the array', async () => {
    const { sid, w } = await seeded(conversation(40));
    const ok = w.base!;
    expect((await w.requestPrefix({ sessionId: sid, edition: ok.edition + 999 })).stale).toBe(true);
    expect((await w.requestPrefix({ sessionId: sid, before: 0 })).stale).toBe(true);
    expect((await w.requestPrefix({ sessionId: sid, before: 161 })).stale).toBe(true);
    expect((await w.requestPrefix({ sessionId: sid, before: 1.5 })).stale).toBe(true);
    const outsider = await openTab(true);
    const reply = new Promise<StreamHistoryPrefixPayload>((resolve) => outsider.socket.once('stream:history-prefix', resolve));
    outsider.socket.emit('stream:load-prefix', { sessionId: sid, edition: ok.edition, before: ok.windowStart });
    expect(await reply).toEqual({ sessionId: sid, stale: true });
  });

  it('an old-edition page after a turn end is stale; the retry on the new edition succeeds', async () => {
    const { sid, w, l } = await seeded(conversation(40));
    const oldEdition = w.base!.edition;
    await turn(sid, conversation(41), [w, l]);
    // The turn end was a tail diff — applied inside the window.
    expect(w.turnEnds[0].diff).toBeDefined();
    expect(w.turnEnds[0].outcome).toBe('applied');
    expect((await w.requestPrefix({ sessionId: sid, edition: oldEdition })).stale).toBe(true);
    await w.loadAll(sid);
    expect(w.base!.messages).toEqual(l.base!.messages);
  });

  // ------------------------------------------------------------ resync / turn-end forms

  it('a resync reply is windowed too, and pages from it rebuild the canonical', async () => {
    const { sid, w, l } = await seeded(conversation(40));
    const reply = w.nextHistory();
    w.socket.emit('stream:resync', sid);
    const got = await reply;
    expect(got.windowStart).toBeGreaterThan(0);
    await w.loadAll(sid);
    expect(w.base!.messages).toEqual(l.histories[0].messages);
  });

  it('the turn-end full form carries no window, even to a window-declared socket', async () => {
    const { sid, l } = await seeded(conversation(40));
    const wNoDiff = await openTab(true, false);
    await join(wNoDiff, sid, SLUG);
    await turn(sid, conversation(41), [wNoDiff, l]);
    const full = wNoDiff.turnEnds[0];
    expect(full.diff).toBeUndefined();
    expect(full.messages).toHaveLength(164);
    expect(Object.keys(full).sort()).toEqual(['edition', 'messages', 'outcome', 'sessionId']);
  });

  // ------------------------------------------------------------ AC 5: out-of-window change

  it('a turn end that changes a message before the window → the client resyncs → window + pages = the new canonical', async () => {
    const { sid, w, l } = await seeded(conversation(40));
    const next = conversation(41);
    next[2] = { ...next[2], toolResult: { success: true, output: 'rewritten far before the window' } };
    await turn(sid, next, [w, l]);
    // The server is unchanged: it sends a diff; the client's rule turns it into a resync.
    expect(w.turnEnds[0].diff!.start).toBeLessThan(w.base!.windowStart);
    expect(w.turnEnds[0].outcome).toBe('resync');
    const reply = w.nextHistory();
    w.socket.emit('stream:resync', sid);
    await reply;
    await w.loadAll(sid);
    expect(w.base!.messages).toEqual(next);
    expect(w.base!.messages).toEqual(l.base!.messages);
  });

  // ------------------------------------------------------------ branch switch

  it('branch switch: a fresh edition, recorded for that socket, window reaching the client start, next turn end full', async () => {
    const { sid, w, l } = await seeded(conversation(40));
    const lastSent = sessionBufferManager.lastSent(sid)!.edition;
    branchReloadResult = conversation(39);
    const clientStart = 20;
    const reply = w.nextHistory();
    w.socket.emit('messages:switch-branch', { sessionId: sid, branchSelections: { k: 0 }, windowStart: clientStart });
    const got = await reply;
    expect(got.edition).toEqual(expect.any(Number));
    expect(got.edition).not.toBe(lastSent);
    expect(sessionBufferManager.lastSent(sid)!.edition).toBe(lastSent);
    expect(sessionBufferManager.socketRecord(sid, w.socket.id!)).toEqual({ edition: got.edition, messages: conversation(39) });
    expect(got.windowStart).toBeLessThanOrEqual(clientStart);
    expect(got.windowStart).toBeGreaterThan(0);
    // Pages come from the branch result, not the buffer.
    await w.loadAll(sid);
    expect(w.base!.messages).toEqual(conversation(39));

    await turn(sid, conversation(41), [w, l]);
    expect(w.turnEnds[0].diff).toBeUndefined();
  });

  it('branch switch from an undeclared socket: the whole result plus its edition', async () => {
    const { sid, l } = await seeded(conversation(40));
    branchReloadResult = conversation(39);
    const reply = l.nextHistory();
    l.socket.emit('messages:switch-branch', { sessionId: sid, branchSelections: { k: 0 } });
    const got = await reply;
    expect(got.windowStart).toBeUndefined();
    expect(got.messages).toEqual(conversation(39));
    expect(got.edition).toEqual(expect.any(Number));
  });
  // ------------------------------------------------------------ RU-01.1.2 v2 #2

  it('a Codex tail-window entry: when the full read lands, viewers get the whole canonical as a new edition', async () => {
    reloadSpy?.mockRestore(); // the real reload — the codex branch and its swap are under test
    reloadSpy = undefined;
    const full = conversation(40); // 160 messages
    const tail = full.slice(100); // the rollout cache's tail window (a turn-group start)
    const svc = sessionService as unknown as Record<string, unknown>;
    const providerMock = vi.mocked(sessionService.getSessionProvider);
    providerMock.mockResolvedValue('codex');
    const answer = (messages: HistoryMessage[], hasMore: boolean) => ({
      messages: structuredClone(messages),
      pagination: { total: messages.length, limit: 100000, offset: 0, hasMore },
      lastAgentCommand: null, branchPoints: {},
    });
    svc.getSessionMessages = vi.fn()
      .mockResolvedValueOnce(answer(tail, true))
      .mockResolvedValue(answer(full, false));
    let landFullRead!: (complete: boolean) => void;
    const whenComplete = vi.spyOn(codexRolloutCache, 'whenComplete')
      .mockReturnValue(new Promise<boolean>((r) => { landFullRead = r; }));
    try {
      const sid = `s573-codex-${++sessionCounter}`;
      const w = await openTab(true);
      const l = await openTab(false);
      await join(w, sid, SLUG);
      await join(l, sid, SLUG);
      expect(l.histories[0].messages).toEqual(tail); // the tail window is all the first entry has
      const firstEdition = w.histories[0].edition;

      const wNext = w.nextHistory();
      const lNext = l.nextHistory();
      landFullRead(true);
      const [wGot, lGot] = await Promise.all([wNext, lNext]);

      expect(wGot.edition).toEqual(expect.any(Number));
      expect(wGot.edition).not.toBe(firstEdition);
      // The window still covers everything the tail edition held…
      expect(wGot.windowStart).toBeLessThanOrEqual(full.length - tail.length);
      expect(wGot.messages.slice(-tail.length)).toEqual(tail);
      // …and paging up now reaches the start of the conversation.
      await w.loadAll(sid);
      expect(w.base!.messages).toEqual(full);
      expect(lGot.windowStart).toBeUndefined();
      expect(lGot.messages).toEqual(full);
      expect(sessionBufferManager.get(sid)!.messages).toEqual(full);
    } finally {
      whenComplete.mockRestore();
      providerMock.mockResolvedValue('claude');
      delete svc.getSessionMessages;
    }
  });

  // ------------------------------------------------------------ SR-D v2 #5

  it('a screen coming back to a buffer built before the move was recorded sees where the message went (SR-D v2 #5)', async () => {
    // The failed turn's end built the buffer; the engine fallback recorded the move a moment
    // later (a Codex start waits for its thread id). A phone that slept through it rejoins:
    // the buffer it gets must say the message went to the other engine's new conversation,
    // or it shows only the failed turn and the same message is sent again.
    const { sid } = await seeded(conversation(2));
    const record = {
      at: new Date(Date.UTC(2026, 9, 3, 1, 0, 0)).toISOString(),
      fromProvider: 'claude' as const, toProvider: 'codex' as const, toSessionId: 'codex-new', reason: 'limit' as const,
    };
    vi.mocked(sessionHandoffStore.read).mockImplementation(async (id) => (id === sid ? [record] : []));
    try {
      const back = await openTab(true);
      await join(back, sid, SLUG);
      const last = back.histories[0].messages.at(-1)!;
      expect(last.notice).toEqual({ kind: 'engine_handoff', fromProvider: 'claude', toProvider: 'codex', toSessionId: 'codex-new', reason: 'limit' });
      expect(last.timestamp).toBe(record.at);
      // The buffer itself now holds it — the next screen gets the same canonical.
      expect(sessionBufferManager.get(sid)!.messages.at(-1)).toEqual(last);
    } finally {
      vi.mocked(sessionHandoffStore.read).mockResolvedValue([]);
    }
  });

  // ------------------------------------------------------------ RU-01.2.1 v2 #59

  describe('RU-01.2.1 v2 #59: screens joining while a buffer-less conversation is first read', () => {
    /** Every buffer reload (no selections) waits until released — with an error, it fails. */
    function holdReloads(messages: HistoryMessage[]) {
      let release!: (fail?: Error) => void;
      const gate = new Promise<Error | undefined>((resolve) => { release = resolve; });
      let calls = 0;
      reloadSpy!.mockImplementation(async (sessionId, _slug, selections) => {
        if (selections) return structuredClone(branchReloadResult);
        calls++;
        const fail = await gate;
        if (fail) throw fail;
        const fresh = structuredClone(messages);
        sessionBufferManager.setMessages(sessionId, fresh);
        return fresh;
      });
      return { release, calls: () => calls };
    }

    async function watchedTab(): Promise<{ tab: Tab; statuses: Array<Record<string, unknown>> }> {
      const tab = await openTab(false);
      const statuses: Array<Record<string, unknown>> = [];
      tab.socket.on('stream:status', (d: Record<string, unknown>) => statuses.push(d));
      return { tab, statuses };
    }

    const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
      for (const end = Date.now() + ms; !cond() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
      expect(cond()).toBe(true);
    };
    const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('the second join waits for the first read — both screens get the history, one read', async () => {
      const sid = `s59-${++sessionCounter}`;
      const held = holdReloads(conversation(3));
      const a = await watchedTab();
      const b = await watchedTab();
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 1);
      b.tab.socket.emit('session:join', sid, SLUG);
      await settle(300);
      // Before the read lands, no screen is told "idle" — that was the empty new-session view.
      expect(b.statuses).toEqual([]);
      held.release();
      await until(() => a.statuses.length > 0 && b.statuses.length > 0);
      expect(a.tab.histories.map((h) => h.messages.length)).toEqual([12]);
      expect(b.tab.histories.map((h) => h.messages.length)).toEqual([12]);
      expect(held.calls()).toBe(1);
      // Control: once read, a join is answered from the buffer.
      const c = await watchedTab();
      await join(c.tab, sid, SLUG);
      expect(c.tab.histories.map((h) => h.messages.length)).toEqual([12]);
      expect(held.calls()).toBe(1);
    });

    it('a failed read flags every join that waited for it, not only the one that started it', async () => {
      const sid = `s59-${++sessionCounter}`;
      const held = holdReloads(conversation(3));
      const a = await watchedTab();
      const b = await watchedTab();
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 1);
      b.tab.socket.emit('session:join', sid, SLUG);
      await settle(300);
      held.release(new Error('EIO'));
      await until(() => a.statuses.length > 0 && b.statuses.length > 0);
      expect(a.statuses[0].historyLoadFailed).toBe(true);
      expect(b.statuses[0].historyLoadFailed).toBe(true);
      expect(b.tab.histories).toEqual([]);
      expect(sessionBufferManager.get(sid)).toBeUndefined();
    });

    it('a running turn whose buffer went: two joins during the recovery read both get the history', async () => {
      const sid = `s59-${++sessionCounter}`;
      reloadResult = conversation(3);
      createHeadlessStream(sid, new AbortController(), SLUG);
      await hydrateSessionBuffer(sid, SLUG); // the turn's own load — its waiting list is closed
      sessionBufferManager.destroy(sid); // every viewer left a moment: the buffer went
      const held = holdReloads(conversation(3));
      const a = await watchedTab();
      const b = await watchedTab();
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 1);
      b.tab.socket.emit('session:join', sid, SLUG);
      await until(() => b.statuses.length > 0);
      held.release();
      await until(() => a.tab.histories.length > 0 && b.tab.histories.length > 0);
      expect(a.tab.histories[0].messages).toHaveLength(12);
      expect(b.tab.histories[0].messages).toHaveLength(12);
      expect(held.calls()).toBe(1);
      await finalizeStream(sid);
    });

    it('the first screen leaving mid-read drops the read: the next join reads again and gets the history', async () => {
      const sid = `s59-${++sessionCounter}`;
      const held = holdReloads(conversation(3));
      const a = await watchedTab();
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 1);
      a.tab.socket.emit('session:leave', sid);
      await until(() => sessionBufferManager.get(sid) === undefined);
      const b = await watchedTab();
      b.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 2);
      held.release();
      await until(() => b.statuses.length > 0);
      expect(b.tab.histories.map((h) => h.messages.length)).toEqual([12]);
      expect(b.statuses[0].historyLoadFailed).toBeUndefined();
    });

    // RU-01.2.1 v2 verify60 신규-A: the reads below keep the first load's own rule — the
    // result goes only into the buffer that load made, while it is still the session's
    // (the holds above write into whatever buffer is current and hid this).
    /** Every buffer reload waits for its own release; each writes only into its target buffer. */
    function holdTargetedReloads(messages: HistoryMessage[]) {
      const gates: Array<() => void> = [];
      reloadSpy!.mockImplementation(async (sessionId, _slug, selections, _timing, target) => {
        if (selections) return structuredClone(branchReloadResult);
        await new Promise<void>((resolve) => { gates.push(resolve); });
        const fresh = structuredClone(messages);
        if (!target) sessionBufferManager.setMessages(sessionId, fresh);
        else if (sessionBufferManager.get(sessionId) === target) {
          target.messages = fresh;
          delete target.unread; // Story 66.4: a placing read leaves the buffer read
        }
        return fresh;
      });
      return { release: (n: number) => gates[n](), calls: () => gates.length };
    }

    it('idle buffers dropped mid-read and another join starting a new read: the first screen waits for it and gets the history', async () => {
      const sid = `s59-${++sessionCounter}`;
      const held = holdTargetedReloads(conversation(3));
      const a = await watchedTab();
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 1);
      sessionBufferManager.dropIdle(); // a restore / relocation landed inside the read
      const c = await watchedTab();
      c.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 2);
      held.release(0);
      await settle(300);
      // The first read wrote nowhere — the screen is not told "idle" over the new, still-empty buffer.
      expect(a.statuses).toEqual([]);
      held.release(1);
      await until(() => a.statuses.length > 0 && c.statuses.length > 0);
      expect(a.tab.histories.map((h) => h.messages.length)).toEqual([12]);
      expect(c.tab.histories.map((h) => h.messages.length)).toEqual([12]);
      expect(a.statuses[0].historyLoadFailed).toBeUndefined();
      expect(held.calls()).toBe(2);
    });

    it('a screen leaving mid-read and coming straight back: no history-less "idle" goes out before the history', async () => {
      const sid = `s59-${++sessionCounter}`;
      const held = holdTargetedReloads(conversation(3));
      const a = await watchedTab();
      const order: string[] = [];
      a.tab.socket.on('stream:history', (d: { messages: unknown[] }) => order.push(`history(${d.messages.length})`));
      a.tab.socket.on('stream:status', (d: { active: boolean }) => order.push(`status(${d.active})`));
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 1);
      a.tab.socket.emit('session:leave', sid);
      await until(() => sessionBufferManager.get(sid) === undefined);
      a.tab.socket.emit('session:join', sid, SLUG);
      await until(() => held.calls() === 2);
      held.release(0);
      await settle(300);
      held.release(1);
      await until(() => order.filter((e) => e.startsWith('status')).length >= 2);
      await settle(100);
      expect(order[0]).toBe('history(12)');
      expect(order).not.toContain('history(0)');
      for (let i = 0; i < order.length; i++) {
        if (order[i].startsWith('status')) expect(order.slice(0, i)).toContain('history(12)');
      }
    });
  });
});
