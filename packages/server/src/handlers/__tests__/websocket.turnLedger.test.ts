/**
 * Story 46.1: turn-outcome recording at the three turn-end chokepoints
 * (chat:send finally · spawn runPromise finally · chain drain finally),
 * the isSessionSettled predicate (incl. the detached-mtime blind spot), and
 * getSessionFinalState composition.
 *
 * Harness mirrors websocket.spawn.test.ts (mocked engine, real
 * initializeWebSocket on an ephemeral port, full fs mock so the turn-end
 * JSONL-stability poll settles fast). The statSync mock doubles as the
 * settled probe's mtime source, so tests steer it per case.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { statSync } from 'fs';
import {
  initializeWebSocket,
  spawnSessionTurn,
  pushChainItems,
  isSessionStreaming,
  isSessionSettled,
  probeSessionSettled,
  getSessionFinalState,
  isHammocTranscriptWrite,
  closingTranscriptWrites,
  transcriptActivityMs,
  evictResidentEngine,
  claimRunnerTurn,
  finalizeStream,
} from '../websocket.js';
import { getTurnOutcome, recordTurnOutcome, resetTurnLedger } from '../../utils/sessionTurnLedger.js';
import { projectService } from '../../services/projectService.js';

// Shared mock state
const { mockState } = vi.hoisted(() => {
  const mockState = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sendImpl: vi.fn().mockResolvedValue({ done: true }) as any,
    interruptSpy: vi.fn().mockResolvedValue(undefined),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getPrefsImpl: vi.fn() as any,
    /** Bytes the settled probe's transcript read serves (see setMockTranscript). */
    transcriptTail: '',
    /** Per-call byte cap for readSync — lets a test force legally-short reads. */
    readChunkCap: Number.MAX_SAFE_INTEGER,
    /** Queued fstatSync results (shift per call); empty ⇒ mirror statSync. */
    fstatQueue: [] as Array<Record<string, unknown>>,
    /** Engines created while set can be held resident (setResident · close · isLive). */
    residentCapable: false,
  };
  return { mockState };
});

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
  statSync: vi.fn().mockReturnValue({ size: 10, mtimeMs: 0, mtime: new Date(0), birthtime: new Date(0) }),
  readFileSync: vi.fn().mockReturnValue(''),
  readdirSync: vi.fn().mockReturnValue([]),
  unlinkSync: vi.fn(),
  // Transcript-tail probe: the settled predicate reads the file's last bytes to
  // tell real conversation from timestamp-less housekeeping lines. The probe
  // scans BACKWARD in position-addressed chunks, so the mock must honor
  // (offset, length, position) — a copy-from-zero mock would hand every chunk
  // the same bytes. readChunkCap lets a test serve legally-SHORT reads (the
  // probe must keep reading until its range fills); position past the served
  // content returns 0 like a real EOF.
  openSync: vi.fn().mockReturnValue(7),
  readSync: vi.fn((_fd: number, buf: Buffer, offset: number, length: number, position: number) => {
    const src = Buffer.from(mockState.transcriptTail, 'utf-8');
    const take = Math.min(length, mockState.readChunkCap);
    return src.copy(buf, offset, position, Math.min(src.length, position + take));
  }),
  // The probe baselines and re-verifies its snapshot via the DESCRIPTOR. A test
  // queues divergent results to simulate the file changing mid-scan.
  fstatSync: vi.fn(() => {
    const queued = mockState.fstatQueue.shift();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return queued ?? (statSync as any)();
  }),
  closeSync: vi.fn(),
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

vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    }
  ),
}));

// Mock ChatService — interrupt IS defined so the stop strategy resolves to
// 'interrupt' (SDK shape): chat:abort marks userInterrupted, the inactivity
// timeout marks timedOut. Both flags are what the ledger classifies from.
vi.mock('../../services/chatService.js', () => ({
  ChatService: class MockChatService {
    setResident?: (v: boolean) => void;
    close?: () => Promise<void>;
    isLive?: () => boolean;
    constructor() {
      if (mockState.residentCapable) {
        this.setResident = () => {};
        this.close = async () => {};
        this.isLive = () => true;
      }
    }
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
    interrupt(...args: unknown[]) { return mockState.interruptSpy(...args); }
  },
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
    getCodexRolloutPath = vi.fn().mockResolvedValue(null);
  }
  return { SessionService: MockSessionService, sessionService: new MockSessionService() };
});

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: (...args: unknown[]) => mockState.getPrefsImpl(...args),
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

describe('Story 46.1: turn ledger chokepoints + isSessionSettled + getSessionFinalState', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let clientSocket: ClientSocket;
  const TEST_PORT = 3097;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      socket.on('connect', () => resolve(socket));
    });
  }

  /** Default engine: honor the supplied id (init under options.sessionId) and finish clean. */
  function honorSuppliedId() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return vi.fn(async (_content: unknown, callbacks: any, options: any) => {
      callbacks.onSessionInit(options.sessionId, {});
      return { done: true };
    });
  }

  async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await cond())) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * Steer the settled probe's two file inputs at once: the transcript's mtime
   * and (when a newer mtime sends the probe looking) the bytes it finds in the
   * file. `size` must equal the content exactly — the backward scan addresses
   * chunks by position from the end. An empty transcript (size 0) makes the
   * probe answer "unknowable", which keeps the settled guard on.
   */
  function setMockTranscript(mtimeMs: number, content = ''): void {
    mockState.transcriptTail = content;
    mockState.readChunkCap = Number.MAX_SAFE_INTEGER;
    mockState.fstatQueue = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (statSync as any).mockReturnValue({
      size: Buffer.byteLength(content),
      mtimeMs,
      mtime: new Date(mtimeMs),
      birthtime: new Date(0),
    });
  }
  const setMockMtime = (mtimeMs: number) => setMockTranscript(mtimeMs);

  /** Start a browser chat:send turn parked on a hanging engine call; returns its release. */
  async function startHeldTurn(sessionId: string): Promise<(v: { done: boolean }) => void> {
    let release!: (v: { done: boolean }) => void;
    mockState.sendImpl = vi.fn(async () => new Promise<{ done: boolean }>((resolve) => { release = resolve; }));
    clientSocket = await connectClient();
    clientSocket.emit('session:join', sessionId);
    await new Promise((r) => setTimeout(r, 50));
    clientSocket.emit('chat:send', {
      content: 'held turn',
      workingDirectory: '/test/path',
      sessionId,
    });
    await waitFor(() => isSessionStreaming(sessionId));
    return (v) => release(v);
  }

  beforeEach(async () => {
    resetTurnLedger();
    mockState.residentCapable = false;
    mockState.sendImpl = honorSuppliedId();
    mockState.interruptSpy.mockClear().mockResolvedValue(undefined);
    mockState.getPrefsImpl = vi.fn().mockResolvedValue({
      theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 300000,
    });
    setMockMtime(0);
    vi.mocked(projectService.readChainFailures).mockReset().mockResolvedValue([]);
    vi.mocked(projectService.writeChainFailures).mockReset().mockResolvedValue(undefined);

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

  // ── Task 2: chokepoint recording ───────────────────────────────────────────

  describe('chat:send finally records the turn outcome', () => {
    it('success: outcome/endedAt/projectSlug recorded after a clean turn', async () => {
      const SESSION_ID = crypto.randomUUID();
      const before = Date.now();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => !isSessionStreaming(SESSION_ID));
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);

      const record = getTurnOutcome(SESSION_ID)!;
      expect(record.outcome).toBe('success');
      expect(record.endedAt).toBeGreaterThanOrEqual(before);
      expect(record.projectSlug).toBe('test-slug');
      expect(record.errorSummary).toBeUndefined();
    });

    it('error: a send that fails captures errorSummary from the buffered error', async () => {
      const SESSION_ID = crypto.randomUUID();
      // done:false = silent engine termination — handleChatSend emits an error and fails.
      mockState.sendImpl = vi.fn(async () => ({ done: false }));
      clientSocket = await connectClient();
      clientSocket.emit('session:join', SESSION_ID);
      await new Promise((r) => setTimeout(r, 50));
      clientSocket.emit('chat:send', {
        content: 'doomed turn',
        workingDirectory: '/test/path',
        sessionId: SESSION_ID,
      });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);

      const record = getTurnOutcome(SESSION_ID)!;
      expect(record.outcome).toBe('error');
      expect(record.errorSummary).toBeTruthy();
    });

    it('aborted: chat:abort (user Stop) classifies as aborted, not error', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      clientSocket.emit('chat:abort');
      // Give the abort handler a beat to set userInterrupted + interrupt().
      await waitFor(() => mockState.interruptSpy.mock.calls.length > 0);
      release({ done: false });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);

      expect(getTurnOutcome(SESSION_ID)!.outcome).toBe('aborted');
    });

    it('timeout: the inactivity timer (interrupt route) classifies as timeout — distinct from aborted', async () => {
      const SESSION_ID = crypto.randomUUID();
      // 5000 is the clamp minimum — anything lower falls back to 300000.
      mockState.getPrefsImpl = vi.fn().mockResolvedValue({
        theme: 'dark', defaultModel: '', permissionMode: 'default', chatTimeoutMs: 5000,
      });
      const release = await startHeldTurn(SESSION_ID);
      // The hanging engine produces no activity → the timer fires at ~5s,
      // sets stream.timedOut (interrupt strategy) and calls interrupt().
      await waitFor(() => mockState.interruptSpy.mock.calls.length > 0, 8000);
      release({ done: false });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);

      expect(getTurnOutcome(SESSION_ID)!.outcome).toBe('timeout');
    }, 15000);
  });

  describe('spawn runPromise finally records the turn outcome', () => {
    it('success: a spawned detached turn records like the chat:send mirror', async () => {
      const res = await spawnSessionTurn({
        prompt: 'spawned turn',
        workingDirectory: '/test/path',
        projectSlug: 'test-slug',
        permissionMode: 'default',
      });
      expect(res.ok).toBe(true);
      const sessionId = (res as { ok: true; sessionId: string }).sessionId;
      await waitFor(() => getTurnOutcome(sessionId) !== undefined);

      const record = getTurnOutcome(sessionId)!;
      expect(record.outcome).toBe('success');
      expect(record.projectSlug).toBe('test-slug');
    });
  });

  describe('chain drain finally records the turn outcome', () => {
    it('success: a drained chain item records success for the session', async () => {
      const SESSION_ID = crypto.randomUUID();
      const res = pushChainItems(SESSION_ID, ['drained prompt'], { workingDirectory: '/test/path' });
      expect(res).toEqual({ ok: true, chainLength: 1 });
      // Drain fires after its 1s schedule delay.
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined, 6000);

      const record = getTurnOutcome(SESSION_ID)!;
      expect(record.outcome).toBe('success');
      expect(record.projectSlug).toBe('test-slug');
    }, 10000);
  });

  // ── Task 3: isSessionSettled ───────────────────────────────────────────────

  describe('isSessionSettled', () => {
    it('(a) an active running stream → not settled', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      expect(isSessionSettled(SESSION_ID)).toBe(false);
      release({ done: true });
      await waitFor(() => !isSessionStreaming(SESSION_ID));
    });

    it('(b) chain pending backlog → not settled; settles once drained', async () => {
      const SESSION_ID = crypto.randomUUID();
      pushChainItems(SESSION_ID, ['queued work'], { workingDirectory: '/test/path' });
      // Immediately after push (before the 1s drain): pending backlog blocks settled.
      expect(isSessionSettled(SESSION_ID)).toBe(false);
      await waitFor(() => getTurnOutcome(SESSION_ID)?.outcome === 'success', 6000);
      expect(isSessionSettled(SESSION_ID)).toBe(true);
    }, 10000);

    it('(d)(g) detached blind spot: transcript writes NEWER than the ledger endedAt block settled; quiet or within-ε mtime settles', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;
      // Slug resolution goes through the LEDGER record here — sessionProjectMap
      // was already cleaned by the finally (the reason the record carries it).

      // (g) normal turn end: mtime (0) ≤ endedAt → settled.
      expect(isSessionSettled(SESSION_ID)).toBe(true);
      // Within ε of endedAt (FS timestamp slack) → still settled.
      setMockMtime(record.endedAt + 500);
      expect(isSessionSettled(SESSION_ID)).toBe(true);
      // (d) a detached follow-up keeps writing AFTER the recorded end → not settled.
      setMockMtime(record.endedAt + 5000);
      expect(isSessionSettled(SESSION_ID)).toBe(false);
      // Activity stops (mtime back at/before the recorded end) → settled again.
      setMockMtime(record.endedAt);
      expect(isSessionSettled(SESSION_ID)).toBe(true);
    });

    it('a newer mtime from a timestamp-less metadata line still settles (reaped-engine farewell)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      // What the residency sweep leaves behind ~10 min after the turn: the
      // engine appends a farewell line carrying NO timestamp. mtime jumps past
      // endedAt, but the last real conversation predates the recorded end.
      // Before this was handled the session stayed unsettled forever, and
      // completion watches on it could never fire (2026-08-21).
      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      setMockTranscript(record.endedAt + 600_000, `${conversation}\n${farewell}\n`);
      expect(isSessionSettled(SESSION_ID)).toBe(true);

      // A real follow-up — conversation written AFTER the recorded end — is
      // still caught, farewell line or not.
      const followUp = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt + 5000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'still going' }] },
      });
      setMockTranscript(record.endedAt + 600_000, `${followUp}\n${farewell}\n`);
      expect(isSessionSettled(SESSION_ID)).toBe(false);

      // No timestamped record within the tail: the probe cannot tell, so the
      // guard stays on rather than guessing settled.
      setMockTranscript(record.endedAt + 600_000, `${farewell}\n`);
      expect(isSessionSettled(SESSION_ID)).toBe(false);
    });

    it('RU-09.1.1 v2 verify47 #39: a relocation counts the turn Hammoc ran as its own write — not a later outside one', async () => {
      const SESSION_ID = crypto.randomUUID();
      // A session Hammoc never ran a turn of: an outside agent's.
      expect(isHammocTranscriptWrite(SESSION_ID, Date.now(), 'test-slug')).toBe(false);

      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;
      // The turn's own last write (within the file clock's slack) — Hammoc's, either engine.
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 500)).toBe(true);
      // Written after the turn ended — a terminal resume of the session: outside.
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 5000)).toBe(false);

      // A Claude transcript whose only later line is the reaped engine's farewell: Hammoc's.
      const conversation = JSON.stringify({ type: 'assistant', timestamp: new Date(record.endedAt - 2000).toISOString(), message: { role: 'assistant', content: [] } });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      setMockTranscript(record.endedAt + 600_000, `${conversation}\n${farewell}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 600_000, 'test-slug')).toBe(true);
      // A later conversation line under the farewell: outside.
      const resumed = JSON.stringify({ type: 'user', timestamp: new Date(record.endedAt + 5000).toISOString(), message: { role: 'user', content: 'hi' } });
      setMockTranscript(record.endedAt + 600_000, `${resumed}\n${farewell}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 600_000, 'test-slug')).toBe(false);
    });

    it('RU-09.1.1 v2 #52: a resident engine Hammoc holds is no exception — a terminal resume of its session is outside', async () => {
      const SESSION_ID = crypto.randomUUID();
      mockState.residentCapable = true;
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;
      expect(closingTranscriptWrites(record.endedAt - 1).resident).toContain(SESSION_ID); // the engine is held
      // The turn's own last write, the engine still held: Hammoc's.
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 500, 'test-slug')).toBe(true);
      // A conversation line after the turn ended — `claude --resume` in a terminal: outside, held or not.
      const resumed = JSON.stringify({ type: 'user', timestamp: new Date(record.endedAt + 5000).toISOString(), message: { role: 'user', content: 'hi' } });
      setMockTranscript(record.endedAt + 6000, `${resumed}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 6000, 'test-slug')).toBe(false);
      await evictResidentEngine(SESSION_ID);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 6000, 'test-slug')).toBe(false);
    });

    it('RU-09.1.1 v2 #81: the engine\'s own follow-up after a stopped turn is Hammoc\'s — a typed prompt after it is outside', async () => {
      const SESSION_ID = crypto.randomUUID();
      mockState.residentCapable = true;
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;
      const at = (ms: number) => new Date(record.endedAt + ms).toISOString();
      const turn = JSON.stringify({ type: 'assistant', uuid: 'a0', timestamp: new Date(record.endedAt - 2000).toISOString(), message: { role: 'assistant', content: [] } });
      // The background task finishes after the turn was stopped: the engine inserts its
      // notification and answers it — no prompt a person typed.
      const notification = JSON.stringify({
        type: 'user', uuid: 'n1', parentUuid: 'a0', timestamp: at(5000),
        message: { role: 'user', content: '<task-notification>\n<task-id>bg1</task-id>\n<status>killed</status>\n<summary>stopped</summary>\n</task-notification>' },
      });
      const reply = JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'n1', timestamp: at(6000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } });
      const toolResult = JSON.stringify({ type: 'user', uuid: 'r1', parentUuid: 'a1', timestamp: at(7000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
      const answer = JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'r1', timestamp: at(8000), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
      setMockTranscript(record.endedAt + 8000, `${turn}\n${notification}\n${reply}\n${toolResult}\n${answer}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 8000, 'test-slug')).toBe(true);

      // The same follow-up, then `claude --resume` in a terminal: a typed prompt — outside.
      const typed = JSON.stringify({ type: 'user', uuid: 'p1', parentUuid: 'a2', timestamp: at(9000), message: { role: 'user', content: 'and now?' } });
      setMockTranscript(record.endedAt + 9000, `${turn}\n${notification}\n${reply}\n${toolResult}\n${answer}\n${typed}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 9000, 'test-slug')).toBe(false);
      // A typed prompt whose text block merely follows another block is still a prompt.
      const typedBlocks = JSON.stringify({ type: 'user', uuid: 'p2', timestamp: at(9000), message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } });
      setMockTranscript(record.endedAt + 9000, `${turn}\n${notification}\n${typedBlocks}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 9000, 'test-slug')).toBe(false);
      // Assistant lines after the turn with no notification starting them: not the engine's follow-up.
      setMockTranscript(record.endedAt + 8000, `${turn}\n${answer}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 8000, 'test-slug')).toBe(false);
      // A Codex rollout (no Claude folder) is judged by time alone, as before.
      setMockTranscript(record.endedAt + 8000, `${turn}\n${notification}\n${answer}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, record.endedAt + 8000)).toBe(false);
      await evictResidentEngine(SESSION_ID);
    });

    it('RU-09.1.1 v2 verify97 #86: a turn Hammoc is still running writes its session as Hammoc\'s — a later outside write after it ends is not', async () => {
      const SESSION_ID = crypto.randomUUID();
      // A new session's first turn, still running: no ledger record yet — Hammoc's, both engines.
      const releaseFirst = await startHeldTurn(SESSION_ID);
      expect(getTurnOutcome(SESSION_ID)).toBeUndefined();
      expect(isHammocTranscriptWrite(SESSION_ID, Date.now(), 'test-slug')).toBe(true);
      expect(isHammocTranscriptWrite(SESSION_ID, Date.now())).toBe(true); // a Codex rollout
      releaseFirst({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined && !isSessionStreaming(SESSION_ID));
      const first = getTurnOutcome(SESSION_ID)!;

      // The next turn of the same session, running: its lines start with the prompt it sent —
      // still Hammoc's, though they are later than the previous turn's end.
      clientSocket.disconnect();
      const releaseSecond = await startHeldTurn(SESSION_ID);
      const prompt = JSON.stringify({ type: 'user', timestamp: new Date(first.endedAt + 5000).toISOString(), message: { role: 'user', content: 'held turn' } });
      setMockTranscript(first.endedAt + 6000, `${prompt}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, first.endedAt + 6000, 'test-slug')).toBe(true);
      expect(isHammocTranscriptWrite(SESSION_ID, first.endedAt + 6000)).toBe(true);
      releaseSecond({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID)!.endedAt > first.endedAt && !isSessionStreaming(SESSION_ID));
      const second = getTurnOutcome(SESSION_ID)!;

      // Ended: the ledger takes over — a terminal resume afterwards is outside, as before.
      const resumed = JSON.stringify({ type: 'user', timestamp: new Date(second.endedAt + 5000).toISOString(), message: { role: 'user', content: 'hi' } });
      setMockTranscript(second.endedAt + 6000, `${resumed}\n`);
      expect(isHammocTranscriptWrite(SESSION_ID, second.endedAt + 6000, 'test-slug')).toBe(false);
      expect(isHammocTranscriptWrite(SESSION_ID, second.endedAt + 6000)).toBe(false);
    });

    it('RU-09.1.1 v2 #52: the conversation under what a closing engine wrote — the last record before a time', () => {
      const at = (ms: number) => JSON.stringify({ type: 'user', timestamp: new Date(ms).toISOString() });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next' });
      setMockTranscript(9_000, `${at(1_000)}\n${at(5_000)}\n${at(8_000)}\n${farewell}\n`);
      expect(transcriptActivityMs('/any/s.jsonl')).toBe(8_000);
      expect(transcriptActivityMs('/any/s.jsonl', 8_000)).toBe(5_000);
      expect(transcriptActivityMs('/any/s.jsonl', 1_000)).toBeNull();
    });

    it('RU-09.1.1 v2 #42: a shutdown hands on the sessions it closes and the turns that just ended', async () => {
      const SESSION_ID = crypto.randomUUID();
      mockState.residentCapable = true;
      const release = await startHeldTurn(SESSION_ID);
      // A running turn's session is closing, whether or not an engine stays resident for it.
      expect(closingTranscriptWrites(Date.now() - 120_000).closing).toContain(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;
      const after = closingTranscriptWrites(record.endedAt - 1);
      // The idle engine it left closes as the server goes — only those lines are its (#52).
      expect(after.closing).not.toContain(SESSION_ID);
      expect(after.resident).toContain(SESSION_ID);
      expect(after.ended).toContainEqual({ sessionId: SESSION_ID, until: record.endedAt + 1000 });
      // A turn older than the window is the recent-write check's past already.
      expect(closingTranscriptWrites(record.endedAt + 1).ended.map((t) => t.sessionId)).not.toContain(SESSION_ID);
      await evictResidentEngine(SESSION_ID);
      expect(closingTranscriptWrites(record.endedAt - 1).resident).not.toContain(SESSION_ID);
    });

    describe('RU-09.1.1 v2 verify100 #88: a shutdown hands on Hammoc\'s last write of a ledger session, as the live judgment reads it', () => {
      /** A screen turn that ended, its engine held resident; returns its record and transcript line maker. */
      async function endedTurn() {
        const SESSION_ID = crypto.randomUUID();
        mockState.residentCapable = true;
        const release = await startHeldTurn(SESSION_ID);
        release({ done: true });
        await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined && !isSessionStreaming(SESSION_ID));
        const record = getTurnOutcome(SESSION_ID)!;
        expect(record.projectSlug).toBeTruthy();
        const turn = JSON.stringify({ type: 'assistant', uuid: 'a0', timestamp: new Date(record.endedAt - 2000).toISOString(), message: { role: 'assistant', content: [] } });
        const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
        return { SESSION_ID, record, turn, farewell };
      }
      const entry = (w: ReturnType<typeof closingTranscriptWrites>, id: string) => w.ended.find((t) => t.sessionId === id);

      it('an engine pushed out long after its turn, then a shutdown within two minutes: its farewell line is Hammoc\'s', async () => {
        const { SESSION_ID, record, turn, farewell } = await endedTurn();
        await evictResidentEngine(SESSION_ID); // the g1 shape: closed 10 min 25 s after the turn
        const closedAt = record.endedAt + 625_000;
        setMockTranscript(closedAt, `${turn}\n${farewell}\n`);
        const w = closingTranscriptWrites(closedAt + 88_000 - 120_000);
        expect(w.resident).not.toContain(SESSION_ID);
        expect(entry(w, SESSION_ID)).toEqual({ sessionId: SESSION_ID, until: closedAt + 1000 });
      });

      it('an engine closed a minute after its turn: the window reaches the close, not just the turn end', async () => {
        const { SESSION_ID, record, turn, farewell } = await endedTurn();
        await evictResidentEngine(SESSION_ID);
        const closedAt = record.endedAt + 60_000;
        setMockTranscript(closedAt, `${turn}\n${farewell}\n`);
        expect(entry(closingTranscriptWrites(closedAt + 30_000 - 120_000), SESSION_ID)!.until).toBeGreaterThanOrEqual(closedAt);
      });

      it('the engine\'s own follow-up after its turn, the engine still held (#81): reaches its answer', async () => {
        const { SESSION_ID, record, turn } = await endedTurn();
        const at = (ms: number) => new Date(record.endedAt + ms).toISOString();
        const notification = JSON.stringify({
          type: 'user', uuid: 'n1', parentUuid: 'a0', timestamp: at(5000),
          message: { role: 'user', content: '<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>' },
        });
        const answer = JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'n1', timestamp: at(8000), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
        setMockTranscript(record.endedAt + 8000, `${turn}\n${notification}\n${answer}\n`);
        expect(entry(closingTranscriptWrites(record.endedAt + 60_000 - 120_000), SESSION_ID)).toEqual({ sessionId: SESSION_ID, until: record.endedAt + 9000 });
        await evictResidentEngine(SESSION_ID);
      });

      it('a prompt typed after the turn (a terminal resume) stays outside: the window ends at the turn end (#52)', async () => {
        const { SESSION_ID, record, turn } = await endedTurn();
        const resumed = JSON.stringify({ type: 'user', timestamp: new Date(record.endedAt + 5000).toISOString(), message: { role: 'user', content: 'hi' } });
        setMockTranscript(record.endedAt + 6000, `${turn}\n${resumed}\n`);
        expect(entry(closingTranscriptWrites(record.endedAt - 1), SESSION_ID)).toEqual({ sessionId: SESSION_ID, until: record.endedAt + 1000 });
        // A turn older than the window, written outside since: nothing handed on.
        expect(entry(closingTranscriptWrites(record.endedAt + 1), SESSION_ID)).toBeUndefined();
        await evictResidentEngine(SESSION_ID);
      });

      it('a session with no Claude transcript (a Codex rollout) keeps its turn end', async () => {
        const { SESSION_ID, record, turn, farewell } = await endedTurn();
        await evictResidentEngine(SESSION_ID);
        // What a Claude transcript of the same shape would have handed on — but there is none.
        setMockTranscript(record.endedAt + 60_000, `${turn}\n${farewell}\n`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (statSync as any).mockImplementationOnce(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
        expect(entry(closingTranscriptWrites(record.endedAt - 1), SESSION_ID)).toEqual({ sessionId: SESSION_ID, until: record.endedAt + 1000 });
      });
    });

    describe('RU-09.1.1 v2 #45: a runner\'s resume turn ends through the ledger too', () => {
      /** A runner whose first turn ended a while ago, then the product engine's resume leg: no resident engine. */
      async function resumeTurn(end: { success: boolean; errorSummary?: string }, abortReason?: string) {
        const sessionId = crypto.randomUUID();
        recordTurnOutcome({ sessionId, outcome: 'success', endedAt: Date.now() - 300_000, projectSlug: 'test-slug' });
        const abortController = new AbortController();
        const claimed = claimRunnerTurn(sessionId, abortController, 'test-slug')!;
        expect(claimed).toBeTruthy();
        if (abortReason) abortController.abort(abortReason);
        const wrote = Date.now();
        await finalizeStream(sessionId, 'en', claimed.stream, { ...end, signal: abortController.signal });
        return { sessionId, wrote };
      }

      it('its writes are Hammoc\'s and a shutdown hands them on — a later one is not', async () => {
        const { sessionId, wrote } = await resumeTurn({ success: true });
        const record = getTurnOutcome(sessionId)!;
        expect(record.outcome).toBe('success');
        expect(isHammocTranscriptWrite(sessionId, wrote)).toBe(true);
        expect(closingTranscriptWrites(wrote - 1).ended).toContainEqual({ sessionId, until: record.endedAt + 1000 });
        // A terminal resume after it: outside.
        expect(isHammocTranscriptWrite(sessionId, record.endedAt + 5000)).toBe(false);
      });

      it('the settled probe measures from its end, and the final state reports it', async () => {
        const { sessionId, wrote } = await resumeTurn({ success: false, errorSummary: 'overloaded' });
        setMockMtime(wrote);
        expect(probeSessionSettled(sessionId)).toEqual({ verdict: 'settled' });
        expect(await getSessionFinalState(sessionId)).toMatchObject({ settled: true, outcome: 'error', errorSummary: 'overloaded' });
      });

      it('a host stop reads as stopped', async () => {
        const { sessionId } = await resumeTurn({ success: false }, 'user-abort');
        expect(getTurnOutcome(sessionId)?.outcome).toBe('aborted');
      });
    });

    it('a torn final line (append in progress) is indeterminate — never skipped to an older timestamp', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      // A detached follow-up is writing its record RIGHT NOW: the file ends in
      // torn JSON. Skipping it would fall through to the pre-end timestamp and
      // declare the session settled mid-write — the probe must answer
      // "unknowable" instead, which keeps the guard on.
      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const tornAppend = '{"type":"assistant","timestamp":"2026-08-22T';
      setMockTranscript(record.endedAt + 600_000, `${conversation}\n${tornAppend}`);
      expect(isSessionSettled(SESSION_ID)).toBe(false);
    });

    it('a final record larger than one scan chunk is still found (backward chunked scan)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      // The last conversation record dwarfs the 64KB chunk (huge tool result),
      // then the reaped-engine farewell bumps mtime. A single fixed-size tail
      // read starts MID-record, finds no complete timestamped line, and would
      // leave the session permanently unsettled — the scan must keep stepping
      // back until the record's own line completes.
      const hugeRecord = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200 * 1024) }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      setMockTranscript(record.endedAt + 600_000, `${hugeRecord}\n${farewell}\n`);
      expect(isSessionSettled(SESSION_ID)).toBe(true);
    });

    it('legally-short reads are assembled to the full range, never spliced (snapshot completeness)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      // readSync may return fewer bytes than asked. Consuming a short chunk
      // as if it covered the whole range would stitch non-adjacent regions —
      // the probe must keep reading until the range fills, and still land on
      // the same verdict as a one-shot read.
      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      setMockTranscript(record.endedAt + 600_000, `${conversation}\n${farewell}\n`);
      mockState.readChunkCap = 7; // every readSync call serves at most 7 bytes
      expect(isSessionSettled(SESSION_ID)).toBe(true);
    });

    it('a file that changed while being scanned is indeterminate (growth = live activity)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      setMockTranscript(record.endedAt + 600_000, `${conversation}\n${farewell}\n`);
      const content = `${conversation}\n${farewell}\n`;
      const base = {
        size: Buffer.byteLength(content),
        mtimeMs: record.endedAt + 600_000,
        mtime: new Date(record.endedAt + 600_000),
        birthtime: new Date(0),
      };
      // Baseline fstat sees the steered snapshot; the post-scan re-verify sees
      // a GROWN file — a detached writer appended while we read. The old
      // timestamp found in the stale bytes must not be trusted as the answer.
      mockState.fstatQueue = [base, { ...base, size: base.size + 64, mtimeMs: base.mtimeMs + 1 }];
      expect(isSessionSettled(SESSION_ID)).toBe(false);
    });

    it('a snapshot the file cannot fill (truncated under us) is indeterminate', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      setMockTranscript(record.endedAt + 600_000, `${conversation}\n`);
      // The baseline claims more bytes than the file serves (shrunk after the
      // fstat) — reads hit EOF inside the snapshot range. No verdict.
      const content = `${conversation}\n`;
      const base = {
        size: Buffer.byteLength(content) + 40,
        mtimeMs: record.endedAt + 600_000,
        mtime: new Date(record.endedAt + 600_000),
        birthtime: new Date(0),
      };
      mockState.fstatQueue = [base];
      expect(isSessionSettled(SESSION_ID)).toBe(false);
    });

    it('an atomic replacement with IDENTICAL size and mtime is caught by identity (dev+ino)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      const content = `${conversation}\n${farewell}\n`;
      setMockTranscript(record.endedAt + 600_000, content);

      const base = {
        size: Buffer.byteLength(content),
        mtimeMs: record.endedAt + 600_000,
        mtime: new Date(record.endedAt + 600_000),
        birthtime: new Date(0),
        dev: 10n,
        ino: 111n,
      };
      // The descriptor's file never changes (a rename leaves an open fd alone),
      // and the replacement matches size AND mtime exactly — every extent
      // comparison passes. Only the PATH's inode reveals that the name now
      // points at a different file, whose bytes we never read.
      const replaced = { ...base, ino: 222n };
      mockState.fstatQueue = [base, base]; // baseline, then the fd re-verify
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (statSync as any)
        .mockReturnValueOnce(base)      // mtime ground-truth probe
        .mockReturnValueOnce(replaced); // path re-verify after the candidate
      expect(isSessionSettled(SESSION_ID)).toBe(false);
    });

    it('identical inodes with matching extent are accepted (identity check does not over-reject)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      const content = `${conversation}\n${farewell}\n`;
      setMockTranscript(record.endedAt + 600_000, content);

      const stable = {
        size: Buffer.byteLength(content),
        mtimeMs: record.endedAt + 600_000,
        mtime: new Date(record.endedAt + 600_000),
        birthtime: new Date(0),
        dev: 10n,
        ino: 111n,
      };
      mockState.fstatQueue = [stable, stable];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (statSync as any).mockReturnValue(stable);
      expect(isSessionSettled(SESSION_ID)).toBe(true);
    });

    it('(e) no ledger record + recent mtime → conservative fallback blocks settled; stale mtime passes', () => {
      const SESSION_ID = crypto.randomUUID();
      setMockMtime(Date.now());
      expect(isSessionSettled(SESSION_ID, { projectSlug: 'test-slug' })).toBe(false);
      setMockMtime(Date.now() - 60_000);
      expect(isSessionSettled(SESSION_ID, { projectSlug: 'test-slug' })).toBe(true);
    });

    it('(e) inside the no-record window the verdict is INDETERMINATE, and asks to be re-probed when the window ends', () => {
      const SESSION_ID = crypto.randomUUID();
      // Nothing is known to be working here — the window has simply not
      // elapsed. Reporting 'busy' would be a claim about work; it also loses
      // the only chance to be re-asked, because the window does not re-ask
      // itself and no sweep re-probes a LIVE watch.
      setMockMtime(Date.now() - 5_000);
      const probe = probeSessionSettled(SESSION_ID, { projectSlug: 'test-slug' });
      expect(probe.verdict).toBe('indeterminate');
      // ~25s of window left — a general 1s retry would land far too early.
      const retryAfterMs = (probe as { retryAfterMs: number }).retryAfterMs;
      expect(retryAfterMs).toBeGreaterThan(20_000);
      expect(retryAfterMs).toBeLessThanOrEqual(30_000);

      // Past the window: a plain settled verdict, nothing to re-ask.
      setMockMtime(Date.now() - 60_000);
      expect(probeSessionSettled(SESSION_ID, { projectSlug: 'test-slug' }).verdict).toBe('settled');
    });

    it('(e) an UNVERIFIABLE (future) mtime asks for a FULL window and names the stamp it rests on', () => {
      const SESSION_ID = crypto.randomUUID();
      // A stamp ahead of the wall clock — skew, or a filesystem handing one
      // back. It cannot be used as a time reference at all: measured from it,
      // the recency window would restart at every probe and the session would
      // never settle, stranding the watch's single retry.
      const stamp = Date.now() + 600_000;
      setMockMtime(stamp);

      const probe = probeSessionSettled(SESSION_ID, { projectSlug: 'test-slug' });
      expect(probe.verdict).toBe('indeterminate');
      const asked = probe as { retryAfterMs: number; stampWaitedOn?: number };
      // A full window, not the 10-minute offset the stamp itself would imply.
      expect(asked.retryAfterMs).toBeGreaterThan(30_000);
      expect(asked.retryAfterMs).toBeLessThanOrEqual(31_000);
      // …and the stamp rides along so a retry can credit THIS value only.
      expect(asked.stampWaitedOn).toBe(stamp);
    });

    it('(e) waiting credit is scoped to the exact session AND stamp', () => {
      const SESSION_ID = crypto.randomUUID();
      const stamp = Date.now() + 600_000;
      setMockMtime(stamp);

      // Having waited a window on THIS stamp, an unchanged value is quietness.
      expect(isSessionSettled(SESSION_ID, {
        projectSlug: 'test-slug',
        stampsWaitedOn: new Map([[SESSION_ID, stamp]]),
      })).toBe(true);

      // A stamp that CHANGED during the wait is new activity — no credit.
      expect(isSessionSettled(SESSION_ID, {
        projectSlug: 'test-slug',
        stampsWaitedOn: new Map([[SESSION_ID, stamp - 1_000]]),
      })).toBe(false);

      // Credit for a DIFFERENT session does not transfer.
      expect(isSessionSettled(SESSION_ID, {
        projectSlug: 'test-slug',
        stampsWaitedOn: new Map([[crypto.randomUUID(), stamp]]),
      })).toBe(false);
    });

    it('(e) a SHORT future stamp that turns past-recent is still credited by the wait', () => {
      const SESSION_ID = crypto.randomUUID();
      // Only 10s ahead: by the ~31s retry the wall clock has OVERTAKEN it, so
      // the probe no longer takes the future branch and would report a plain
      // "21s quiet" — indeterminate again, with no re-arm left. The stamp is
      // unchanged, though, and the retry did wait a window on it.
      const stamp = Date.now() + 10_000;
      setMockMtime(stamp);
      const armed = probeSessionSettled(SESSION_ID, { projectSlug: 'test-slug' });
      expect(armed.verdict).toBe('indeterminate');
      const stampWaitedOn = (armed as { stampWaitedOn?: number }).stampWaitedOn;
      expect(stampWaitedOn).toBe(stamp);

      // Advance the WALL CLOCK past the stamp — the transition the credit has
      // to survive. (mtime is unchanged; only "now" moved.)
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(stamp + 21_000));
        // Without the credit this is an ordinary 21s-quiet reading:
        expect(isSessionSettled(SESSION_ID, { projectSlug: 'test-slug' })).toBe(false);
        // With it, the wait counts.
        expect(isSessionSettled(SESSION_ID, {
          projectSlug: 'test-slug',
          stampsWaitedOn: new Map([[SESSION_ID, stampWaitedOn!]]),
        })).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an unreadable snapshot asks for the short retry (an append needs a moment, not a window)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      setMockTranscript(record.endedAt + 600_000, `${farewell}\n`); // no timestamped record
      const probe = probeSessionSettled(SESSION_ID);
      expect(probe.verdict).toBe('indeterminate');
      expect((probe as { retryAfterMs: number }).retryAfterMs).toBe(1000);
    });

    it('asymmetric identity (one side reports an inode, the other does not) is indeterminate', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);
      const record = getTurnOutcome(SESSION_ID)!;

      const conversation = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(record.endedAt - 2000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      });
      const farewell = JSON.stringify({ type: 'last-prompt', lastPrompt: 'next', sessionId: SESSION_ID });
      const content = `${conversation}\n${farewell}\n`;
      setMockTranscript(record.endedAt + 600_000, content);

      const extent = {
        size: Buffer.byteLength(content),
        mtimeMs: record.endedAt + 600_000,
        mtime: new Date(record.endedAt + 600_000),
        birthtime: new Date(0),
      };
      // The BASELINE could not name the file (no inode at open time) but the
      // path re-verify can. Nothing in an extent comparison can then tell
      // "same file" from "same-size same-mtime replacement" — and because the
      // baseline has no identity to compare against, the inode check itself is
      // vacuous. Only refusing mismatched availability closes it.
      mockState.fstatQueue = [extent, extent]; // baseline + fd re-verify: no inode
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (statSync as any)
        .mockReturnValueOnce(extent)                            // mtime ground-truth probe
        .mockReturnValueOnce({ ...extent, dev: 10n, ino: 222n }); // path re-verify — now identified
      expect(isSessionSettled(SESSION_ID)).toBe(false);
    });

    it('(f) no resolvable slug or unreadable file → unprotected pass (settled)', async () => {
      // No record, no map entry, no opts → probe cannot run → settled.
      expect(isSessionSettled(crypto.randomUUID())).toBe(true);

      // Slug present but stat throws (file absent) → null mtime → settled.
      const SESSION_ID = crypto.randomUUID();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (statSync as any).mockImplementation(() => { throw new Error('ENOENT'); });
      expect(isSessionSettled(SESSION_ID, { projectSlug: 'test-slug' })).toBe(true);
    });
  });

  // ── Task 4: getSessionFinalState ───────────────────────────────────────────

  describe('getSessionFinalState', () => {
    it('composes a success record: outcome/endedAt from the ledger, empty failures', async () => {
      const SESSION_ID = crypto.randomUUID();
      const release = await startHeldTurn(SESSION_ID);
      release({ done: true });
      await waitFor(() => getTurnOutcome(SESSION_ID) !== undefined);

      const state = await getSessionFinalState(SESSION_ID);
      expect(state).toMatchObject({
        sessionId: SESSION_ID,
        settled: true,
        outcome: 'success',
        chainFailures: [],
      });
      expect(state.endedAt).toBe(getTurnOutcome(SESSION_ID)!.endedAt);
      expect(state.errorSummary).toBeUndefined();
    });

    it('no ledger record → outcome "unknown" (honest), settled judged independently', async () => {
      const SESSION_ID = crypto.randomUUID();
      const state = await getSessionFinalState(SESSION_ID, { projectSlug: 'test-slug' });
      expect(state.outcome).toBe('unknown');
      expect(state.endedAt).toBeUndefined();
      // mtime 0 is far outside the fallback window → settled despite no record.
      expect(state.settled).toBe(true);
    });

    it('includes disk-persisted failures (read under the per-session failure lock)', async () => {
      const SESSION_ID = crypto.randomUUID();
      const persisted = [{ id: 'disk-1', content: 'failed prompt', status: 'failed' as const, createdAt: 1, retryCount: 3 }];
      vi.mocked(projectService.readChainFailures).mockResolvedValue(persisted);

      const state = await getSessionFinalState(SESSION_ID);
      expect(state.chainFailures).toEqual(persisted);
      expect(vi.mocked(projectService.readChainFailures)).toHaveBeenCalledWith(SESSION_ID);
    });

    it('drain failure lifecycle: error recorded, memory-resident failed item included, failed is NOT settled backlog, dedupe by id, disk-read failure degrades to memory half', async () => {
      const SESSION_ID = crypto.randomUUID();
      // Engine fails every attempt; disk persistence ALSO fails → the failed
      // item stays memory-resident (the :678-681 keep-in-memory path).
      mockState.sendImpl = vi.fn(async () => ({ done: false }));
      vi.mocked(projectService.writeChainFailures).mockRejectedValue(new Error('disk full'));

      pushChainItems(SESSION_ID, ['doomed chain item'], { workingDirectory: '/test/path' });

      // First drain attempt fails → 'error' recorded (a later successful retry
      // would overwrite it — here retries exhaust instead).
      await waitFor(() => getTurnOutcome(SESSION_ID)?.outcome === 'error', 6000);

      // Retries exhaust (3 attempts, 1s apart) → item flips 'failed', persist
      // rejects, item stays in chainState.
      await waitFor(async () => (await getSessionFinalState(SESSION_ID)).chainFailures.length > 0, 8000);

      const state = await getSessionFinalState(SESSION_ID);
      expect(state.outcome).toBe('error');
      expect(state.errorSummary).toBeTruthy();
      // AC2/AC4 boundary: a failed item is a RECORD, not backlog — the session
      // is settled even though the failure is still held in memory.
      expect(state.settled).toBe(true);
      expect(state.chainFailures).toHaveLength(1);
      const failedId = state.chainFailures[0].id;
      expect(state.chainFailures[0]).toMatchObject({ status: 'failed', content: 'doomed chain item' });

      // Dedupe: the same id arriving from disk must not double up.
      vi.mocked(projectService.readChainFailures).mockResolvedValue([
        { id: failedId, content: 'doomed chain item', status: 'failed', createdAt: 1 },
      ]);
      const deduped = await getSessionFinalState(SESSION_ID);
      expect(deduped.chainFailures).toHaveLength(1);

      // Disk read failure → memory half still answers (no throw).
      vi.mocked(projectService.readChainFailures).mockRejectedValue(new Error('io error'));
      const degraded = await getSessionFinalState(SESSION_ID);
      expect(degraded.chainFailures).toHaveLength(1);
      expect(degraded.chainFailures[0].id).toBe(failedId);
    }, 20000);
  });
});
