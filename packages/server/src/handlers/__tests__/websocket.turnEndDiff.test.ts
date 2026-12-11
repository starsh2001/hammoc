/**
 * Story 57.2 — turn-end diff send: editions, per-socket decision, full fallback.
 *
 * The equivalence judge for every path: in the same room, a socket that did NOT
 * declare diff support receives the full canonical — "the full-replace result at
 * that moment". A declaring socket's diff, applied (shared applyMessagesDiff) to the
 * canonical it last received, must deep-equal that full array.
 *
 * Harness: the BS-19 turn-end harness (real socket server + real client sockets,
 * headless stream + finalizeStream drives the real reload-success path) — except the
 * session buffer manager stays REAL. Editions and per-socket records live inside it,
 * so mocking it would leave the per-socket send decision untested; only the reload
 * itself is intercepted (spy), and it plants a fresh array the way the real one does.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import type { HistoryMessage, StreamHistoryPayload, StreamCompleteMessagesPayload } from '@hammoc/shared';
import { applyMessagesDiff } from '@hammoc/shared';
import { initializeWebSocket, createHeadlessStream, finalizeStream } from '../websocket.js';
import { sessionBufferManager } from '../../services/sessionBufferManager.js';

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
}));

// Unique across this directory — suites run in parallel and each binds a real port.
const TEST_PORT = 3088;
const SLUG = 'test-slug';

type TurnEnd = {
  payload: StreamCompleteMessagesPayload;
  /** The canonical this tab holds after applying the payload; 'mismatch' = a diff with no matching base. */
  canonical: HistoryMessage[] | 'mismatch';
};

/**
 * A client tab reduced to the Story 57.2 contract: it keeps the canonical baseline
 * from edition-carrying full sends and applies diffs to it (the hook's rule, minus
 * rendering). `declared` = the handshake declaration.
 */
class Tab {
  base: { edition: number; messages: HistoryMessage[] } | null = null;
  histories: StreamHistoryPayload[] = [];
  private waiters: Array<(t: TurnEnd) => void> = [];

  constructor(readonly socket: ClientSocket, readonly declared: boolean) {
    socket.on('stream:history', (d: StreamHistoryPayload) => {
      this.histories.push(d);
      this.base = d.edition !== undefined ? { edition: d.edition, messages: d.messages } : null;
    });
    socket.on('stream:complete-messages', (d: StreamCompleteMessagesPayload) => {
      let canonical: TurnEnd['canonical'];
      if (d.diff !== undefined) {
        if (!this.base || this.base.edition !== d.diff.fromEdition) {
          canonical = 'mismatch';
        } else {
          canonical = applyMessagesDiff(this.base.messages, d.diff);
          this.base = { edition: d.diff.toEdition, messages: canonical };
        }
      } else {
        canonical = d.messages;
        this.base = d.edition !== undefined ? { edition: d.edition, messages: d.messages } : null;
      }
      this.waiters.shift()?.({ payload: d, canonical });
    });
  }

  nextTurnEnd(): Promise<TurnEnd> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

const msg = (id: string, type: HistoryMessage['type'], content: string, ts: number, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, type, content, timestamp: new Date(Date.UTC(2026, 9, 3, 0, 0, ts)).toISOString(), ...extra });

function conversation(turns: number): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (let i = 1; i <= turns; i++) {
    out.push(msg(`u${i}`, 'user', `question ${i}`, i * 2), msg(`a${i}`, 'assistant', `answer ${i}`, i * 2 + 1));
  }
  return out;
}

describe('Story 57.2: turn-end diff send', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const opened: ClientSocket[] = [];
  let sessionCounter = 0;
  /** What the next reload returns (cloned per call — the real reload builds fresh objects). */
  let reloadResult: HistoryMessage[] = [];
  /** What a branch-selection reload returns (it never touches the buffer). */
  let branchReloadResult: HistoryMessage[] = [];
  let reloadSpy: ReturnType<typeof vi.spyOn> | undefined;

  async function openTab(declared: boolean): Promise<Tab> {
    const socket = ioc(`http://localhost:${TEST_PORT}`, {
      transports: ['websocket'],
      ...(declared && { auth: { messagesDiff: 1 } }),
    });
    opened.push(socket);
    await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
    return new Tab(socket, declared);
  }

  /** Join and wait until the join's history/status delivery is done. */
  async function join(tab: Tab, sessionId: string, projectSlug?: string): Promise<void> {
    const status = new Promise<void>((resolve) => tab.socket.once('stream:status', () => resolve()));
    tab.socket.emit('session:join', sessionId, projectSlug);
    await status;
  }

  /** One headless turn: reload returns `reload`, every listed tab's turn end is collected. */
  async function turn(
    sessionId: string,
    reload: HistoryMessage[],
    tabs: Tab[],
    fill?: (stream: ReturnType<typeof createHeadlessStream>['stream'], emit: (e: string, d: unknown) => void) => void,
  ): Promise<TurnEnd[]> {
    reloadResult = reload;
    const waits = tabs.map((t) => t.nextTurnEnd());
    const { stream, emit } = createHeadlessStream(sessionId, new AbortController(), SLUG);
    fill?.(stream, emit);
    await finalizeStream(sessionId);
    return Promise.all(waits);
  }

  /** The equivalence judge: every tab's resulting canonical equals the legacy tab's full array. */
  function expectEquivalent(results: TurnEnd[], tabs: Tab[]): HistoryMessage[] {
    const legacyIdx = tabs.findIndex((t) => !t.declared);
    const reference = results[legacyIdx].canonical as HistoryMessage[];
    expect(results[legacyIdx].payload.diff).toBeUndefined();
    for (const r of results) {
      expect(r.canonical).not.toBe('mismatch');
      expect(r.canonical).toEqual(reference);
    }
    return reference;
  }

  const isDiff = (t: TurnEnd) => t.payload.diff !== undefined;
  const nextSession = () => `s572-${++sessionCounter}`;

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

  // ------------------------------------------------------------ basic contract

  it('first turn is full to everyone (no record yet); the next is a diff of only the changed messages', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);

    const first = await turn(sid, conversation(30), [d, l]);
    expect(first.map(isDiff)).toEqual([false, false]);
    expectEquivalent(first, [d, l]);
    // Full sends carry the edition.
    expect(first[0].payload.edition).toEqual(expect.any(Number));
    expect(first[0].payload.edition).toBe(first[1].payload.edition);

    const second = await turn(sid, conversation(31), [d, l]);
    expect(second.map(isDiff)).toEqual([true, false]);
    expectEquivalent(second, [d, l]);
    const diff = second[0].payload.diff!;
    expect(diff).toMatchObject({ fromEdition: first[0].payload.edition, start: 60, deleteCount: 0 });
    expect(diff.insert.map((m) => m.id)).toEqual(['u31', 'a31']);
    // AC 5 shape: the diff frame is the turn's messages, not the conversation.
    expect(JSON.stringify(second[0].payload).length).toBeLessThan(JSON.stringify(second[1].payload).length / 10);
  });

  it('an unchanged canonical still sends an (empty) diff — the turn-end signal itself', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    await turn(sid, conversation(3), [d, l]);
    const again = await turn(sid, conversation(3), [d, l]);
    expect(again[0].payload.diff).toMatchObject({ start: 6, deleteCount: 0, insert: [] });
    expectEquivalent(again, [d, l]);
  });

  // ------------------------------------------------------------ AC 2: six paths

  it('path 1 — abort: the abort flag rides the diff as well', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    await turn(sid, conversation(2), [d, l]);

    const res = await turn(sid, [...conversation(2), msg('u3', 'user', 'stop me', 6)], [d, l], (stream) => {
      stream.abortController.abort('user-abort');
    });
    expect(isDiff(res[0])).toBe(true);
    expect(res[0].payload.aborted).toBe(true);
    expect(res[1].payload.aborted).toBe(true);
    expectEquivalent(res, [d, l]);
  });

  it('path 2 — edit-resend: everything past the branch point and its branch info change', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    const before = conversation(4);
    await turn(sid, before, [d, l]);

    const after = conversation(4).slice(0, 4);
    // The branch-point message keeps its id; only its branch info changes.
    after[3] = { ...after[3], branchInfo: { total: 2, current: 2, selectionKey: 'a2' } };
    after.push(msg('u3b', 'user', 'edited question', 6), msg('a3b', 'assistant', 'new answer', 7));
    const res = await turn(sid, after, [d, l]);
    expect(isDiff(res[0])).toBe(true);
    expect(res[0].payload.diff).toMatchObject({ start: 3, deleteCount: 5 });
    expectEquivalent(res, [d, l]);
  });

  it('path 3 — branch switch then a turn: the switching socket gets full, the others a diff', async () => {
    const sid = nextSession();
    const a = await openTab(true);
    const b = await openTab(true);
    const l = await openTab(false);
    for (const t of [a, b, l]) await join(t, sid, SLUG);
    await turn(sid, conversation(3), [a, b, l]);

    branchReloadResult = conversation(2);
    const switched = new Promise<void>((resolve) => a.socket.once('stream:history', () => resolve()));
    a.socket.emit('messages:switch-branch', { sessionId: sid, branchSelections: { k: 0 } });
    await switched;
    // Story 57.3 (contract change): the branch-switch reply is not the buffer canonical,
    // so it carries its OWN fresh edition - never the buffer's last send. The socket's
    // record therefore still differs from the last send and its next turn end is full,
    // exactly as when 57.2 dropped the record.
    expect(a.histories.at(-1)!.edition).toEqual(expect.any(Number));
    expect(a.histories.at(-1)!.edition).not.toBe(sessionBufferManager.lastSent(sid)!.edition);

    const res = await turn(sid, conversation(4), [a, b, l]);
    expect(res.map(isDiff)).toEqual([false, true, false]);
    expectEquivalent(res, [a, b, l]);
  });

  it('path 4 — stream replaced by another client: the skipped send leaves records alone', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    const first = await turn(sid, conversation(2), [d, l]);

    // Turn A is replaced while its finalize is polling → its send is skipped.
    reloadResult = conversation(3);
    createHeadlessStream(sid, new AbortController(), SLUG);
    const skipped = finalizeStream(sid);
    const replacement = createHeadlessStream(sid, new AbortController(), SLUG);
    await skipped;
    expect(sessionBufferManager.lastSent(sid)!.edition).toBe(first[0].payload.edition);

    // The replacing stream's turn end diffs from the edition everyone still holds.
    reloadResult = conversation(4);
    const waits = [d.nextTurnEnd(), l.nextTurnEnd()];
    expect(replacement.stream.status).toBe('running');
    await finalizeStream(sid);
    const res = await Promise.all(waits);
    expect(res[0].payload.diff!.fromEdition).toBe(first[0].payload.edition);
    expectEquivalent(res, [d, l]);
  });

  it('path 5 — missing-output rescue: the synthesized message appears in the diff, then is deleted by the next one', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    await turn(sid, conversation(2), [d, l]);

    const withRecap = [...conversation(2), msg('u3', 'user', '/recap', 6)];
    const appeared = await turn(sid, withRecap, [d, l], (_stream, emit) => {
      emit('message:chunk', { messageId: 'blk-1', content: 'Session recap: three files touched.' });
      emit('message:complete', { id: 'r1', content: 'Session recap: three files touched.' });
    });
    expect(isDiff(appeared[0])).toBe(true);
    const shown = expectEquivalent(appeared, [d, l]);
    expect(shown.filter((m) => m.content === 'Session recap: three files touched.')).toHaveLength(1);

    // Next turn's reload has no synthesized entry → the diff deletes it.
    const vanished = await turn(sid, [...withRecap, msg('u4', 'user', 'next', 8), msg('a4', 'assistant', 'ok', 9)], [d, l]);
    expect(isDiff(vanished[0])).toBe(true);
    const after = expectEquivalent(vanished, [d, l]);
    expect(after.some((m) => m.content === 'Session recap: three files touched.')).toBe(false);
  });

  it('path 6 — reconnect: the dead socket loses its record, the new one gets full on join then diffs', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    await turn(sid, conversation(2), [d, l]);

    const deadId = d.socket.id!;
    d.socket.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionBufferManager.socketEdition(sid, deadId)).toBeUndefined();

    const d2 = await openTab(true);
    await join(d2, sid);
    expect(d2.histories.at(-1)!.edition).toBe(sessionBufferManager.lastSent(sid)!.edition);

    const res = await turn(sid, conversation(3), [d2, l]);
    expect(isDiff(res[0])).toBe(true);
    expectEquivalent(res, [d2, l]);
  });

  // ------------------------------------------------------------ AC 3: fallbacks

  it('late join mid-turn: the joiner diffs from the edition its join delivered', async () => {
    const sid = nextSession();
    const l = await openTab(false);
    await join(l, sid);
    await turn(sid, conversation(2), [l]);

    reloadResult = conversation(3);
    createHeadlessStream(sid, new AbortController(), SLUG);
    const late = await openTab(true);
    await join(late, sid);
    expect(late.base).not.toBeNull();
    const waits = [late.nextTurnEnd(), l.nextTurnEnd()];
    await finalizeStream(sid);
    const res = await Promise.all(waits);
    expect(isDiff(res[0])).toBe(true);
    expectEquivalent(res, [late, l]);
  });

  it('a socket whose record is behind the last send (another join minted a newer edition) gets full', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    await turn(sid, conversation(2), [d, l]);

    // A skipped (replaced) turn moves the buffer past the last send without sending…
    reloadResult = conversation(3);
    createHeadlessStream(sid, new AbortController(), SLUG);
    const skipped = finalizeStream(sid);
    createHeadlessStream(sid, new AbortController(), SLUG);
    await skipped;
    // …and a joiner then receives that newer buffer under a NEW edition.
    const c = await openTab(true);
    await join(c, sid);

    reloadResult = conversation(4);
    const waits = [d.nextTurnEnd(), c.nextTurnEnd(), l.nextTurnEnd()];
    await finalizeStream(sid);
    const res = await Promise.all(waits);
    expect(res.map(isDiff)).toEqual([false, true, false]);
    expectEquivalent(res, [d, c, l]);
  });

  it('resync request: the canonical goes to that socket only, with the current edition', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    const first = await turn(sid, conversation(2), [d, l]);
    const legacyHistories = l.histories.length;

    const reply = new Promise<StreamHistoryPayload>((resolve) => d.socket.once('stream:history', resolve));
    d.socket.emit('stream:resync', sid);
    const got = await reply;
    expect(got.edition).toBe(first[0].payload.edition);
    expect(got.messages).toEqual(first[1].canonical);
    await new Promise((r) => setTimeout(r, 50));
    expect(l.histories.length).toBe(legacyHistories);
  });

  it('resync request from a socket outside the session room is ignored', async () => {
    const sid = nextSession();
    const l = await openTab(false);
    await join(l, sid);
    await turn(sid, conversation(1), [l]);
    const outsider = await openTab(true);
    outsider.socket.emit('stream:resync', sid);
    await new Promise((r) => setTimeout(r, 100));
    expect(outsider.histories).toHaveLength(0);
  });

  it('leaving the session drops the socket record', async () => {
    const sid = nextSession();
    const d = await openTab(true);
    const l = await openTab(false);
    await join(d, sid);
    await join(l, sid);
    await turn(sid, conversation(1), [d, l]);
    expect(sessionBufferManager.socketEdition(sid, d.socket.id!)).toEqual(expect.any(Number));
    d.socket.emit('session:leave', sid);
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionBufferManager.socketEdition(sid, d.socket.id!)).toBeUndefined();
  });

  // ------------------------------------------------------------ AC 6: compatibility

  it('an undeclared socket receives the current payload fields plus the edition only', async () => {
    const sid = nextSession();
    const l = await openTab(false);
    await join(l, sid);
    await turn(sid, conversation(1), [l]);
    const res = await turn(sid, conversation(2), [l], (stream) => stream.abortController.abort('user-abort'));
    expect(Object.keys(res[0].payload).sort()).toEqual(['aborted', 'edition', 'messages', 'sessionId']);
    // A join of an existing buffer: history fields + edition.
    const l2 = await openTab(false);
    await join(l2, sid);
    expect(Object.keys(l2.histories[0]).sort()).toEqual(['edition', 'messages', 'sessionId']);
  });

  // ------------------------------------------------------------ AC 7: headless / multi-tab

  it('headless turns with no viewer, then one and two viewers', async () => {
    const sid = nextSession();
    // 0 sockets: the turn ends without error, and with nobody viewing its buffer is released
    // (SR-A v2 #7 — it used to stay for the server's lifetime).
    reloadResult = conversation(1);
    createHeadlessStream(sid, new AbortController(), SLUG);
    await finalizeStream(sid);
    expect(sessionBufferManager.get(sid)).toBeUndefined();

    // 1 socket: the join (naming its project, as the client does) rebuilds the buffer from the
    // transcript, then diffs.
    const d = await openTab(true);
    await join(d, sid, SLUG);
    const one = await turn(sid, conversation(2), [d]);
    expect(isDiff(one[0])).toBe(true);
    expect(one[0].canonical).toEqual(conversation(2));

    // 2 sockets: each gets exactly one turn end, in its own form.
    const l = await openTab(false);
    await join(l, sid);
    let extra = 0;
    d.socket.on('stream:complete-messages', () => { extra++; });
    const two = await turn(sid, conversation(3), [d, l]);
    expect(two.map(isDiff)).toEqual([true, false]);
    expectEquivalent(two, [d, l]);
    await new Promise((r) => setTimeout(r, 50));
    expect(extra).toBe(1);
  });

  // ------------------------------------------------------------ RU-08 v2 #47 (owner answer Q70 ⓑ)
  // docs/code-review/RU-08.verify45.v2.md 신규-B. Before: the turn end sent every socket the
  // canonical WITH the stopped turn's card AND the "stopped" flag; a 1.9.0 screen adds its own
  // card on the flag whatever the list holds — two cards. Now the flag and the card never ride
  // one list: the stopping socket gets the list without the card (+ flag, stamped for it
  // alone), every other socket the canonical without the flag. The 1.9.0 rule is asserted
  // through the received shape (its bundle is not in the repo in a runnable form).
  describe("RU-08 v2 #47 — the stop flag and the turn's stop card never ride one list", () => {
    const cardIds = (m: HistoryMessage[] | 'mismatch') => (m === 'mismatch' ? ['mismatch'] : m.filter((x) => x.subtype === 'abort').map((x) => x.id));
    /** The stopped turn's reload: the conversation plus the turn's stop card, dated within the turn. */
    const withCard = (turns: number): HistoryMessage[] => [...conversation(turns), {
      id: 'turn-card', type: 'system', subtype: 'abort', content: 'Response was interrupted.',
      timestamp: new Date(Date.now() + 60_000).toISOString(),
    }];
    /** One headless turn that `stopper` stops with the Stop button (chat:abort). */
    async function stoppedBy(stopper: Tab, sessionId: string, reload: HistoryMessage[], tabs: Tab[]): Promise<TurnEnd[]> {
      reloadResult = reload;
      const waits = tabs.map((t) => t.nextTurnEnd());
      const { stream } = createHeadlessStream(sessionId, new AbortController(), SLUG);
      const aborted = new Promise<void>((resolve) => stream.abortController.signal.addEventListener('abort', () => resolve()));
      stopper.socket.emit('chat:abort');
      await aborted;
      await finalizeStream(sessionId);
      return Promise.all(waits);
    }

    it('① the stopping tab gets the list without the card (+ flag); the others the card (no flag), diff or full', async () => {
      const sid = nextSession();
      const stopper = await openTab(true);
      const other = await openTab(true);
      const legacy = await openTab(false);
      for (const t of [stopper, other, legacy]) await join(t, sid);
      await turn(sid, conversation(2), [stopper, other, legacy]);

      const [mine, diffTab, fullTab] = await stoppedBy(stopper, sid, withCard(3), [stopper, other, legacy]);
      expect(isDiff(mine)).toBe(false);
      expect(mine.payload.aborted).toBe(true);
      expect(cardIds(mine.canonical)).toEqual([]);
      expect(mine.canonical).toEqual(conversation(3));
      expect(mine.payload.edition).toEqual(expect.any(Number));
      expect(mine.payload.edition).not.toBe(sessionBufferManager.lastSent(sid)!.edition);
      for (const t of [diffTab, fullTab]) {
        expect(t.payload.aborted).toBeUndefined();
        expect(cardIds(t.canonical)).toEqual(['turn-card']);
      }
      expect(isDiff(diffTab)).toBe(true);
      expect(diffTab.canonical).toEqual(fullTab.canonical);
    });

    it("② the stopping tab's next turn end is a full list, never a diff against the canonical it did not get", async () => {
      const sid = nextSession();
      const stopper = await openTab(true);
      const other = await openTab(true);
      for (const t of [stopper, other]) await join(t, sid);
      await turn(sid, conversation(2), [stopper, other]);
      await stoppedBy(stopper, sid, withCard(3), [stopper, other]);

      const next = [...withCard(3), msg('u9', 'user', 'go on', 90), msg('a9', 'assistant', 'went on', 91)];
      const [mine, theirs] = await turn(sid, next, [stopper, other]);
      expect(isDiff(mine)).toBe(false);
      expect(mine.canonical).toEqual(next);
      expect(isDiff(theirs)).toBe(true);
      expect(theirs.canonical).toEqual(next);
    });

    it('③ a stop no socket asked for (MCP, runner): every socket gets the card, none the flag', async () => {
      const sid = nextSession();
      const d = await openTab(true);
      const l = await openTab(false);
      for (const t of [d, l]) await join(t, sid);
      await turn(sid, conversation(2), [d, l]);
      const res = await turn(sid, withCard(3), [d, l], (stream) => stream.abortController.abort('user-abort'));
      for (const t of res) {
        expect(t.payload.aborted).toBeUndefined();
        expect(cardIds(t.canonical)).toEqual(['turn-card']);
      }
    });

    it('④ a reload that failed sends the buffer as-is: no card of this turn there, so the flag goes to every socket', async () => {
      const sid = nextSession();
      const stopper = await openTab(true);
      const other = await openTab(false);
      for (const t of [stopper, other]) await join(t, sid);
      // The buffer ends with an EARLIER stopped turn's card (dated before this turn).
      const earlierStop: HistoryMessage[] = [...conversation(2), msg('old-card', 'system', 'Response was interrupted.', 9, { subtype: 'abort' })];
      await turn(sid, earlierStop, [stopper, other]);
      reloadSpy!.mockImplementationOnce(async () => { throw new Error('reload failed'); });
      const res = await stoppedBy(stopper, sid, earlierStop, [stopper, other]);
      for (const t of res) {
        expect(t.payload.aborted).toBe(true);
        expect(cardIds(t.canonical)).toEqual(['old-card']);
      }
    });
  });
});
