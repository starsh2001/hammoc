/**
 * Story 60.4 — decision gathering (WS layer).
 *
 *  · the parked card keeps the exact `permission:request` payload, and the
 *    single pending list carries it with the engine, label and runner mark
 *  · `decisions:subscribe` answers the joining socket with the current list;
 *    every list change reaches the `decisions` room after a short debounce
 *  · `decisions:respond` answers a NAMED conversation's card through the same
 *    resolution as `permission:respond` (first answer wins, the rest are told
 *    it was already resolved; malformed payloads do nothing)
 *  · buildDecisionList — oldest first, capped, label folded and cut
 *
 * Harness: the real socket server of websocket.sessionOwnership.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import type { DecisionListEvent, PermissionRequest } from '@hammoc/shared';
import {
  buildDecisionList,
  callerHasPerson,
  createHeadlessStream,
  createRunnerCanUseTool,
  DECISION_LIST_LIMIT,
  finalizeStream,
  getPendingInteractionCountsByProject,
  initializeWebSocket,
  listPendingInteractions,
  notifyRepresentativeSummaryChanged,
  rekeyStream,
  sessionHasPendingQuestion,
  stopSessionTurn,
  triggerDashboardStatusChange,
  type PendingInteractionSummary,
} from '../websocket.js';
import type { DashboardStatusChangeEvent, RepresentativeSummary } from '@hammoc/shared';
import { dashboardService } from '../../services/dashboardService.js';
import { projectSlugKey } from '../../utils/claudeProjectSlug.js';
import { getRepresentativeResidenceSlug } from '../../utils/representativeResidence.js';
import { sharedSessionOwnershipLedger } from '../../services/scriptRunner/sessionOwnership.js';
import { RUNNER_SPAWN_TOOL_NAME } from '../../utils/mcpToolPolicy.js';
import { resetRunLevelGrants, takeRunLevelGrant } from '../../utils/runLevelGrants.js';
import { humanConfirmationLedger } from '../../services/humanConfirmationService.js';

// Shared mock state
const { mockState, mockRegistryGet, mockRegistryListAll, mockSetCheckpointNotifier } = vi.hoisted(() => {
  const mockState = {
    sendImpl: vi.fn().mockResolvedValue({}),
    steerImpl: vi.fn().mockResolvedValue(undefined),
    // Story BS-32: the engine's queued-steer count and dropped-steer box.
    interruptImpl: vi.fn().mockResolvedValue(undefined),
    queuedSteers: 0,
    dropped: [] as Array<{ id: string; content: string }>,
  };
  return { mockState, mockRegistryGet: vi.fn(), mockRegistryListAll: vi.fn(() => []), mockSetCheckpointNotifier: vi.fn() };
});

// Story 64.2: the confirmation ledger with a fake runner-resume action — no hub behind it.
const { confirmApprove } = vi.hoisted(() => ({ confirmApprove: vi.fn() }));
vi.mock('../../services/humanConfirmationService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/humanConfirmationService.js')>();
  return {
    ...actual,
    humanConfirmationLedger: new actual.HumanConfirmationLedger({
      handlers: {
        'runner-resume': {
          describe: async (target) => ({
            content: { projectSlug: target!.projectSlug, instanceId: target!.instanceId, runName: 'nightly', reasons: [{ kind: 'interjection' }], callerTitle: 'Ask Hami', edited: false },
            snapshot: 's',
          }),
          approve: (...args) => confirmApprove(...args),
        },
        'tool-call': actual.createDeferredCallHandler(),
        'run-level': actual.createDeferredCallHandler(),
      },
      notifyOpened: () => {},
      now: () => Date.now(),
    }),
  };
});

// Story 53.2: the display-name ladder's registry rung + the checkpoint state
// notifier are mocked at their module seams — the registry must not touch
// disk here, and the notifier capture lets the suite drive the registered
// dashboard trigger directly.
vi.mock('../../services/scriptRunner/scriptRunnerRegistry.js', () => ({
  sharedScriptRunnerRegistry: {
    get: (...args: unknown[]) => mockRegistryGet(...args),
    list: vi.fn(() => []),
    // Story 60.5: the representative summary's run source (counted = built).
    listAll: (...args: unknown[]) => mockRegistryListAll(...args),
  },
}));
// Story 63.2: the summary goes through the Hami news computation — keep its
// file side off this machine's real home (no project scan, no residence).
vi.mock('../../services/representativeNewsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/representativeNewsService.js')>();
  return {
    ...actual,
    representativeNewsService: new actual.RepresentativeNewsService({
      ...actual.defaultNewsDeps(),
      scanProjects: async () => [],
      listRecordFolders: async () => [],
      residenceExists: () => false,
    }),
  };
});
vi.mock('../../services/scriptRunner/checkpointStore.js', () => ({
  setCheckpointStateNotifier: mockSetCheckpointNotifier,
}));

// Keep the REAL fs underneath (i18n.ts loads locale JSONs with readFileSync at
// module init — this suite asserts the interpolated denial messages), only
// stubbing the two calls the chain-test harness stubs.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn().mockReturnValue(true), mkdirSync: vi.fn() };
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
    sendMessageWithCallbacks(...args: unknown[]) { return mockState.sendImpl(...args); }
    steer(...args: unknown[]) { return mockState.steerImpl(...args); }
    interrupt() { return mockState.interruptImpl(); }
    queuedSteerCount() { return mockState.queuedSteers; }
    takeDroppedSteers() { return mockState.dropped.splice(0); }
    setPermissionMode() {}
    getPermissionMode() { return undefined; }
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
    updateSessionIndex = vi.fn().mockResolvedValue(undefined);
    getSessionProvider = vi.fn().mockResolvedValue('claude');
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
    getTerminalEnabled: vi.fn().mockResolvedValue(true),
  },
}));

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
    shouldNotify: vi.fn().mockReturnValue(false),
    notifyInputRequired: vi.fn().mockResolvedValue(undefined),
    notifyComplete: vi.fn().mockResolvedValue(undefined),
    notifyError: vi.fn().mockResolvedValue(undefined),
  },
  formatAskQuestionPrompt: vi.fn(),
}));

vi.mock('../../utils/snippetResolver.js', () => ({
  isSnippetRef: vi.fn().mockReturnValue(false),
  resolveSnippet: vi.fn(),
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
    // Unknown-project shape for any path resolution these flows touch; callers
    // skip silently on rejection.
    resolveOriginalPath: vi.fn().mockRejectedValue(new Error('Project not found')),
    findProjectByPath: vi.fn().mockResolvedValue({ projectSlug: 'test-project' }),
    readChainFailures: vi.fn().mockResolvedValue([]),
    writeChainFailures: vi.fn().mockResolvedValue(undefined),
    getEffectiveEngineMode: vi.fn().mockResolvedValue('sdk'),
    getEffectiveProvider: vi.fn().mockResolvedValue('claude'),
    getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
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


const OWNER_INSTANCE_ID = 'inst-60-4-decisions';

type CanUse = (toolName: string, input: Record<string, unknown>, options: { toolUseID?: string }) => Promise<unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

function summary(over: Partial<PendingInteractionSummary>): PendingInteractionSummary {
  return {
    projectSlug: 'p',
    sessionId: 's',
    requestId: 'r',
    interactionType: 'permission',
    toolName: 'Bash',
    requestedAt: 0,
    provider: 'claude',
    request: { id: 'r', sessionId: 's', toolCall: { id: 'r', name: 'Bash', input: {} }, requiresApproval: true },
    ...over,
  };
}

describe('buildDecisionList (Story 60.4)', () => {
  it('oldest wait first, capped with the overflow counted', () => {
    const items = Array.from({ length: DECISION_LIST_LIMIT + 3 }, (_, i) =>
      summary({ requestId: `r${i}`, requestedAt: DECISION_LIST_LIMIT + 3 - i }));
    const list = buildDecisionList(items);
    expect(list.items).toHaveLength(DECISION_LIST_LIMIT);
    expect(list.omitted).toBe(3);
    expect(list.items[0].requestedAt).toBe(1);
    const times = list.items.map((i) => i.requestedAt);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('folds and cuts the conversation label to 120 chars, never the card body', () => {
    const body = 'x'.repeat(5000);
    const list = buildDecisionList([
      summary({
        firstPrompt: `  line one\n\n  ${'y'.repeat(200)}`,
        request: { id: 'r', sessionId: 's', toolCall: { id: 'r', name: 'Bash', input: { command: body } }, requiresApproval: true },
      }),
      summary({ requestId: 'r2', requestedAt: 1, firstPrompt: 'short\ttext' }),
      summary({ requestId: 'r3', requestedAt: 2 }),
    ]);
    expect(list.items[0].firstPrompt!.startsWith('line one yyy')).toBe(true);
    expect(list.items[0].firstPrompt).toHaveLength(121);
    expect(list.items[0].firstPrompt!.endsWith('…')).toBe(true);
    expect((list.items[0].request.toolCall.input as { command: string }).command).toBe(body);
    expect(list.items[1].firstPrompt).toBe('short text');
    expect(list.items[2]).not.toHaveProperty('firstPrompt');
    expect(list.omitted).toBe(0);
  });
});

describe('WebSocket decision gathering (Story 60.4)', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const sockets: ClientSocket[] = [];
  const TEST_PORT = 3095;
  let SESSION_ID: string;

  function connectClient(): Promise<ClientSocket> {
    return new Promise((resolve) => {
      const socket = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'] });
      sockets.push(socket);
      socket.on('connect', () => resolve(socket));
    });
  }

  /** A headless turn in project B whose cards park through the runner canUseTool. */
  function startTurn(sessionId = SESSION_ID) {
    const created = createHeadlessStream(sessionId, new AbortController(), 'project-b');
    const canUseTool = createRunnerCanUseTool(created.stream as never, created.emit as never) as unknown as CanUse;
    return { ...created, canUseTool };
  }

  function collect<T>(socket: ClientSocket, event: string): T[] {
    const got: T[] = [];
    socket.on(event, (data: T) => got.push(data));
    return got;
  }

  beforeEach(async () => {
    SESSION_ID = crypto.randomUUID();
    resetRunLevelGrants();
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterEach(async () => {
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
    for (const s of sockets.splice(0)) if (s.connected) s.disconnect();
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  it('the parked card keeps the emitted request; the list carries engine, label and runner mark', { timeout: 15000 }, async () => {
    const turn = startTurn();
    turn.stream.provider = 'codex';
    turn.stream.firstPrompt = 'fix the build';
    sharedSessionOwnershipLedger.own(SESSION_ID, {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'project-b',
      displayName: 'nightly',
      hooks: { pendingRequestId: () => undefined },
    });
    void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-1' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);

    const emitted = turn.stream.buffer.find((e) => e.event === 'permission:request')!.data as PermissionRequest;
    const mine = listPendingInteractions().filter((p) => p.sessionId === SESSION_ID);
    expect(mine).toEqual([{
      projectSlug: 'project-b',
      sessionId: SESSION_ID,
      requestId: 'req-1',
      interactionType: 'permission',
      toolName: 'Bash',
      requestedAt: expect.any(Number),
      provider: 'codex',
      request: emitted,
      firstPrompt: 'fix the build',
      runnerOwned: true,
    }]);
    stopSessionTurn(SESSION_ID);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it('subscribe answers that socket with the current list; changes reach the room debounced; nothing reaches non-subscribers', { timeout: 15000 }, async () => {
    const turn = startTurn();
    void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-a' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);

    const panel = await connectClient();
    const bystander = await connectClient();
    const panelLists = collect<DecisionListEvent>(panel, 'decisions:list');
    const bystanderLists = collect<DecisionListEvent>(bystander, 'decisions:list');
    panel.emit('decisions:subscribe');
    expect(await waitFor(() => panelLists.length === 1)).toBe(true);
    expect(panelLists[0].items.map((i) => i.requestId)).toEqual(['req-a']);

    // Two parks in one burst → one debounced broadcast carrying both.
    void turn.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'req-b' });
    void turn.canUseTool('Edit', { file_path: '/x' }, { toolUseID: 'req-c' });
    expect(await waitFor(() => panelLists.length === 2)).toBe(true);
    await sleep(300);
    expect(panelLists).toHaveLength(2);
    expect(panelLists[1].items.map((i) => i.requestId)).toEqual(['req-a', 'req-b', 'req-c']);

    // A stop settles every parked card → the list empties.
    stopSessionTurn(SESSION_ID);
    expect(await waitFor(() => panelLists.length === 3)).toBe(true);
    expect(panelLists[2].items.filter((i) => i.sessionId === SESSION_ID)).toEqual([]);

    // Unsubscribed → no more lists.
    panel.emit('decisions:unsubscribe');
    await sleep(50);
    const next = startTurn(crypto.randomUUID());
    void next.canUseTool('Bash', { command: 'pwd' }, { toolUseID: 'req-d' });
    await sleep(400);
    expect(panelLists).toHaveLength(3);
    expect(bystanderLists).toHaveLength(0);
    stopSessionTurn(next.stream.sessionId);
    await finalizeStream(next.stream.sessionId, 'en', next.stream);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it('a removed stream drops its cards from the room list', { timeout: 15000 }, async () => {
    const turn = startTurn();
    void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-x' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);
    const panel = await connectClient();
    const lists = collect<DecisionListEvent>(panel, 'decisions:list');
    panel.emit('decisions:subscribe');
    await waitFor(() => lists.length === 1);
    expect(lists[0].items.some((i) => i.requestId === 'req-x')).toBe(true);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
    expect(await waitFor(() => lists.length === 2)).toBe(true);
    expect(lists[1].items.some((i) => i.requestId === 'req-x')).toBe(false);
  });

  it('decisions:respond from a socket outside the session answers that card; its viewers see permission:resolved; the room list drops it', { timeout: 15000 }, async () => {
    const viewer = await connectClient();
    viewer.emit('session:join', SESSION_ID);
    await sleep(50);
    const turn = startTurn();
    const resolvedOnViewer = collect<{ requestId: string; approved: boolean }>(viewer, 'permission:resolved');
    const result = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-1' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);

    const panel = await connectClient();
    const lists = collect<DecisionListEvent>(panel, 'decisions:list');
    const already = collect<{ requestId: string }>(panel, 'permission:already-resolved');
    panel.emit('decisions:subscribe');
    await waitFor(() => lists.length === 1);
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'req-1', approved: true, interactionType: 'permission' });

    expect(await result).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(await waitFor(() => resolvedOnViewer.length === 1)).toBe(true);
    expect(resolvedOnViewer[0]).toMatchObject({ requestId: 'req-1', approved: true });
    expect(await waitFor(() => lists.length === 2)).toBe(true);
    expect(lists[1].items.some((i) => i.requestId === 'req-1')).toBe(false);
    expect(already).toHaveLength(0);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it('two screens answering the same card: the first answer wins, the second is told it was already resolved', { timeout: 15000 }, async () => {
    const turn = startTurn();
    const resolveSpy = vi.fn();
    const result = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-1' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);
    const pending = turn.stream.pendingPermissions.get('req-1')!;
    const original = pending.resolve;
    pending.resolve = (v) => { resolveSpy(v); original(v); };

    const a = await connectClient();
    const b = await connectClient();
    const alreadyA = collect<{ requestId: string }>(a, 'permission:already-resolved');
    const alreadyB = collect<{ requestId: string }>(b, 'permission:already-resolved');
    a.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'req-1', approved: false, interactionType: 'permission' });
    b.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'req-1', approved: true, interactionType: 'permission' });

    await result;
    expect(await waitFor(() => alreadyA.length + alreadyB.length === 1)).toBe(true);
    await sleep(100);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(alreadyA.length + alreadyB.length).toBe(1);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it('an unknown session or request is already resolved; a malformed payload does nothing', { timeout: 15000 }, async () => {
    const turn = startTurn();
    void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-1' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);
    const panel = await connectClient();
    const already = collect<{ requestId: string }>(panel, 'permission:already-resolved');

    panel.emit('decisions:respond', { sessionId: crypto.randomUUID(), requestId: 'gone-session', approved: true, interactionType: 'permission' });
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'gone-request', approved: true, interactionType: 'permission' });
    expect(await waitFor(() => already.length === 2)).toBe(true);
    expect(already.map((a) => a.requestId).sort()).toEqual(['gone-request', 'gone-session']);

    const bad: unknown[] = [
      null,
      { sessionId: 42, requestId: 'req-1', approved: true, interactionType: 'permission' },
      { sessionId: SESSION_ID, requestId: 'req-1', approved: 'yes', interactionType: 'permission' },
      { sessionId: SESSION_ID, requestId: 'req-1', approved: true, interactionType: 'other' },
    ];
    for (const payload of bad) panel.emit('decisions:respond', payload as never);
    await sleep(200);
    expect(already).toHaveLength(2);
    expect(turn.stream.pendingPermissions.has('req-1')).toBe(true);
    stopSessionTurn(SESSION_ID);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it('answering a question card through the panel clears the question badge and maps the answer', { timeout: 15000 }, async () => {
    const turn = startTurn();
    const result = turn.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'q-1' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);
    expect(sessionHasPendingQuestion(SESSION_ID)).toBe(true);
    const panel = await connectClient();
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'q-1', approved: true, interactionType: 'question', response: 'Left' });
    expect(await result).toEqual({ behavior: 'allow', updatedInput: { questions: [{ question: 'Which?' }], answers: { 'Which?': 'Left' } } });
    expect(sessionHasPendingQuestion(SESSION_ID)).toBe(false);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it("a run-level choice answered through the panel lands in that conversation's grant queue", { timeout: 15000 }, async () => {
    const turn = startTurn();
    const result = turn.canUseTool(RUNNER_SPAWN_TOOL_NAME, { script: 'x' }, { toolUseID: 'rl-1' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);
    expect(listPendingInteractions().find((p) => p.requestId === 'rl-1')!.request.runLevelChoice).toBe(true);
    const panel = await connectClient();
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'rl-1', approved: true, interactionType: 'permission', response: 'auto' });
    expect(await result).toEqual({ behavior: 'allow', updatedInput: { script: 'x' } });
    expect(takeRunLevelGrant(SESSION_ID)).toBe('auto');
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  // ── Story 60.5: the representative-row summary on the `dashboard` room ──

  async function dashboardViewer() {
    const viewer = await connectClient();
    const summaries = collect<RepresentativeSummary>(viewer, 'representative:summary');
    const statuses = collect<unknown>(viewer, 'dashboard:status-change');
    viewer.emit('dashboard:subscribe');
    await sleep(50);
    return { viewer, summaries, statuses };
  }

  it('Story 60.5 — a card parking and settling reaches the dashboard room as one debounced summary each', { timeout: 15000 }, async () => {
    const { summaries } = await dashboardViewer();
    const turn = startTurn();
    turn.stream.firstPrompt = 'fix the build';
    void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'sum-a' });
    void turn.canUseTool('Edit', { file_path: '/x' }, { toolUseID: 'sum-b' });
    expect(await waitFor(() => summaries.some((s) => s.decisions === 2))).toBe(true);
    await sleep(400);
    expect(summaries.filter((s) => s.decisions === 2)).toHaveLength(1);
    expect(summaries.at(-1)!.latest).toMatchObject({ kind: 'decision', projectSlug: 'project-b', title: 'fix the build' });

    stopSessionTurn(SESSION_ID);
    expect(await waitFor(() => summaries.at(-1)!.decisions === 0)).toBe(true);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  it('Story 60.5 — a runner state change and a direct change signal each broadcast the summary', { timeout: 15000 }, async () => {
    const { summaries } = await dashboardViewer();
    const notifier = mockSetCheckpointNotifier.mock.calls.at(-1)![0] as (projectSlug: string) => void;
    mockRegistryListAll.mockReturnValueOnce([
      { instanceId: 'R', projectSlug: 'project-b', scriptName: null, displayName: 'nightly #1', createdAt: new Date().toISOString(), state: 'running' },
    ] as never);
    notifier('project-b');
    expect(await waitFor(() => summaries.length === 1)).toBe(true);
    expect(summaries[0]).toMatchObject({ inProgress: 1, latest: { kind: 'inProgress', title: 'nightly #1' } });

    notifyRepresentativeSummaryChanged(); // what a news change (unread write, run read) calls
    expect(await waitFor(() => summaries.length === 2)).toBe(true);
  });

  it("Story 60.5 — the residence's dashboard trigger still refreshes the summary, while its dashboard broadcast stays out", { timeout: 15000 }, async () => {
    const { summaries, statuses } = await dashboardViewer();
    triggerDashboardStatusChange(getRepresentativeResidenceSlug());
    expect(await waitFor(() => summaries.length === 1)).toBe(true);
    await sleep(400);
    expect(statuses).toEqual([]);
  });

  // ── Story 64.2: human confirmation cards ──

  const raiseCard = (instanceId = 'run-1', callerSessionId = SESSION_ID) =>
    humanConfirmationLedger.request({
      action: 'runner-resume',
      target: { projectSlug: 'project-b', instanceId },
      callerSessionId,
      callerProjectSlug: 'project-a',
    });

  it('Story 64.2 — an open card is a pending decision with no stream behind it; subscribers get it', { timeout: 15000 }, async () => {
    const panel = await connectClient();
    const lists = collect<DecisionListEvent>(panel, 'decisions:list');
    panel.emit('decisions:subscribe');
    expect(await waitFor(() => lists.length === 1)).toBe(true);
    const { card } = await raiseCard();
    expect(listPendingInteractions().filter((p) => p.sessionId === SESSION_ID)).toEqual([{
      projectSlug: 'project-a',
      sessionId: SESSION_ID,
      requestId: card.id,
      interactionType: 'confirmation',
      toolName: 'hammoc_runner_resume',
      requestedAt: card.createdAt,
      card,
      firstPrompt: 'Ask Hami',
    }]);
    expect(await waitFor(() => lists.length >= 2 && lists.at(-1)!.items.some((i) => i.requestId === card.id))).toBe(true);
    humanConfirmationLedger.closeForTarget('runner-resume', { projectSlug: 'project-b', instanceId: 'run-1' }, 'already-handled');
    expect(await waitFor(() => !lists.at(-1)!.items.some((i) => i.requestId === card.id))).toBe(true);
  });

  it('Story 64.2 — decisions:respond settles a card once; its conversation room sees the result', { timeout: 15000 }, async () => {
    confirmApprove.mockReset().mockResolvedValue({ status: 'approved' });
    const viewer = await connectClient();
    viewer.emit('session:join', SESSION_ID);
    const pushes = collect<{ sessionId: string; cards: Array<{ id: string; status: string }> }>(viewer, 'confirmation:cards');
    await sleep(100);
    const { card } = await raiseCard('run-2');
    const panel = await connectClient();
    const already = collect<{ requestId: string }>(panel, 'permission:already-resolved');
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation' });
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation' });
    expect(await waitFor(() => humanConfirmationLedger.get(card.id)?.status === 'approved')).toBe(true);
    expect(await waitFor(() => already.length === 1)).toBe(true);
    expect(confirmApprove).toHaveBeenCalledTimes(1);
    expect(await waitFor(() => pushes.some((p) => p.cards.some((c) => c.id === card.id && c.status === 'approved')))).toBe(true);
    expect(listPendingInteractions().some((p) => p.requestId === card.id)).toBe(false);
  });

  it('Story 64.2 — another conversation or an unknown card is already resolved, and nothing runs', { timeout: 15000 }, async () => {
    confirmApprove.mockReset().mockResolvedValue({ status: 'approved' });
    const { card } = await raiseCard('run-3');
    const panel = await connectClient();
    const already = collect<{ requestId: string }>(panel, 'permission:already-resolved');
    panel.emit('decisions:respond', { sessionId: crypto.randomUUID(), requestId: card.id, approved: true, interactionType: 'confirmation' });
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'no-such-card', approved: true, interactionType: 'confirmation' });
    expect(await waitFor(() => already.length === 2)).toBe(true);
    expect(confirmApprove).not.toHaveBeenCalled();
    expect(humanConfirmationLedger.get(card.id)?.status).toBe('open');
    humanConfirmationLedger.closeForTarget('runner-resume', { projectSlug: 'project-b', instanceId: 'run-3' }, 'already-handled');
  });

  // RU-03.2.2 v2 #1·#2: the screen's "answered" lives until the server's word — a card
  // re-asked within the list's debounce never leaves the list, a lost packet never answers.
  it('decisions:respond is acknowledged once handled, saying whether the card still waits', { timeout: 15000 }, async () => {
    const reasked = {
      content: { projectSlug: 'project-b', instanceId: 'run-4', runName: 'nightly', reasons: [{ kind: 'interjection' }], callerTitle: 'Ask Hami', edited: false },
      snapshot: 's2',
    };
    confirmApprove.mockReset().mockResolvedValueOnce({ status: 'reask', view: reasked }).mockResolvedValueOnce({ status: 'approved' });
    const { card } = await raiseCard('run-4');
    const panel = await connectClient();
    const respond = (data: unknown) => new Promise<{ open: boolean; taken?: boolean }>((resolve) => panel.emit('decisions:respond', data as never, resolve));
    const approve = { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation' };

    expect(await respond(approve)).toEqual({ open: true, taken: true });
    expect(humanConfirmationLedger.get(card.id)).toMatchObject({ status: 'open', reasked: true });
    expect(await respond(approve)).toEqual({ open: false, taken: true });
    expect(humanConfirmationLedger.get(card.id)?.status).toBe('approved');
    // Already settled (the settle refuses — verify7 신규-A: the answer was not taken), an
    // unknown conversation's card (no turn behind it), a malformed answer.
    expect(await respond(approve)).toEqual({ open: false, taken: false });
    expect(await respond({ sessionId: crypto.randomUUID(), requestId: 'gone', approved: true, interactionType: 'permission' })).toEqual({ open: false, taken: false });
    expect(await respond({ sessionId: SESSION_ID, requestId: 'x', approved: 'yes', interactionType: 'permission' })).toEqual({ open: true, taken: false });
  });

  it('decisions:respond on a parked permission card is acknowledged as no longer waiting', { timeout: 15000 }, async () => {
    const turn = startTurn();
    const result = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'req-ack' });
    await waitFor(() => turn.stream.pendingPermissions.size === 1);
    const panel = await connectClient();
    const respond = (approved: boolean) => new Promise<{ open: boolean; taken?: boolean }>((resolve) =>
      panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'req-ack', approved, interactionType: 'permission' }, resolve));
    expect(await respond(true)).toEqual({ open: false, taken: true });
    // RU-03.2.2 v2 verify7 신규-A: a late answer to the card another screen closed first is
    // dropped — its acknowledgement says so, and the first answer stands.
    expect(await respond(false)).toEqual({ open: false, taken: false });
    expect(await result).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  // ── Story 64.3: the new kinds ──

  const runLevelCall = (execute = vi.fn(async () => ({ ok: true as const, outcome: { summary: 'Spawned.' } }))) => ({
    call: {
      key: `hammoc_runner_spawn\0${SESSION_ID}\0${crypto.randomUUID()}`,
      content: {
        toolName: 'hammoc_runner_spawn',
        launch: { kind: 'script' as const, scriptName: 'nightly' },
        projectSlug: 'project-a',
        callerMode: 'acceptEdits' as const,
        items: [{ name: 'source', foldedChars: 900 }],
        callerTitle: 'Codex chat',
      },
      snapshot: '',
      folded: { source: 'x'.repeat(900) },
      reread: async () => ({ ok: true as const, content: { toolName: 'hammoc_runner_spawn', launch: { kind: 'script' as const, scriptName: 'nightly' }, projectSlug: 'project-a', callerMode: 'acceptEdits' as const, items: [] }, snapshot: '' }),
      execute,
    },
    execute,
  });

  it('Story 64.3 — a run-level card is a pending decision named by its tool; the list payload has no folded body', { timeout: 15000 }, async () => {
    const { call } = runLevelCall();
    const { card } = await humanConfirmationLedger.request({ action: 'run-level', call, callerSessionId: SESSION_ID, callerProjectSlug: 'project-a' });
    const item = listPendingInteractions().find((p) => p.requestId === card.id);
    expect(item).toMatchObject({ interactionType: 'confirmation', toolName: 'hammoc_runner_spawn', firstPrompt: 'Codex chat' });
    expect(JSON.stringify(item)).not.toContain('x'.repeat(900));
    await humanConfirmationLedger.settle(card.id, SESSION_ID, false);
  });

  it('Story 64.3 — decisions:respond carries the picked level to the ledger; without one nothing runs', { timeout: 15000 }, async () => {
    const { call, execute } = runLevelCall();
    const { card } = await humanConfirmationLedger.request({ action: 'run-level', call, callerSessionId: SESSION_ID, callerProjectSlug: 'project-a' });
    const panel = await connectClient();
    const already = collect<{ requestId: string }>(panel, 'permission:already-resolved');
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation' });
    expect(await waitFor(() => already.length === 1)).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(humanConfirmationLedger.get(card.id)?.status).toBe('open');
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation', response: 'auto' });
    expect(await waitFor(() => humanConfirmationLedger.get(card.id)?.status === 'approved')).toBe(true);
    expect(execute).toHaveBeenCalledWith('auto');
  });

  it('Story 64.4 — an in-progress tool-call card is a pending decision, approved over decisions:respond', { timeout: 15000 }, async () => {
    const content = {
      toolName: 'hammoc_session_cleanup_phantom',
      toolTitle: 'Clean up phantom Hammoc sessions',
      grade: 'R5' as const,
      global: false,
      projectSlugs: ['project-b'],
      sessions: [],
      effect: { kind: 'worktree' as const },
      callerCeiling: 'auto',
      items: [{ name: 'confirm', value: 'project-b' }],
      callerTitle: 'Ask Hami',
      reasons: ['in-progress' as const],
      busy: { sessions: [{ projectSlug: 'project-b', sessionId: 'sess-busy', title: 'Busy chat' }], runs: [], moreSessions: 0, moreRuns: 0 },
    };
    const execute = vi.fn(async () => ({ ok: true as const, outcome: { summary: 'Cleaned up.' } }));
    const call = {
      key: `hammoc_session_cleanup_phantom\0project-a\0${crypto.randomUUID()}`,
      content,
      snapshot: 'snap',
      folded: {},
      reread: async () => ({ ok: true as const, content, snapshot: 'snap' }),
      execute,
    };
    const { card } = await humanConfirmationLedger.request({ action: 'tool-call', call, callerSessionId: SESSION_ID, callerProjectSlug: 'project-a' });
    expect(listPendingInteractions().find((p) => p.requestId === card.id)).toMatchObject({ interactionType: 'confirmation', toolName: 'hammoc_session_cleanup_phantom' });
    const panel = await connectClient();
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation' });
    expect(await waitFor(() => humanConfirmationLedger.get(card.id)?.status === 'approved')).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("Story 64.5 — a reservation card on another project's conversation (no grade) is a pending decision, approved over decisions:respond", { timeout: 15000 }, async () => {
    const content = {
      toolName: 'hammoc_schedule_create',
      toolTitle: 'Create a prompt reservation',
      global: false,
      projectSlugs: ['project-b'],
      sessions: [{ sessionId: 'sess-target', title: 'Target chat' }],
      effect: { kind: 'schedule' as const, nextFireAt: 1_800_000_000_000, timezone: 'Asia/Seoul', recurrence: { kind: 'once' as const, at: 1_800_000_000_000 }, mode: 'acceptEdits' as const, targetMode: 'default' as const },
      callerCeiling: 'acceptEdits',
      items: [{ name: 'prompt', value: 'check the build' }],
      screenHint: 'Settings › Schedules',
      reasons: ['other-project-session' as const],
    };
    const execute = vi.fn(async () => ({ ok: true as const, outcome: { summary: 'Reservation r-1 created — fires at 2027-01-15T08:00:00.000Z (rule hours are server-local, timezone: Asia/Seoul).' } }));
    const call = {
      key: `hammoc_schedule_create ${SESSION_ID} ${crypto.randomUUID()}`,
      content,
      snapshot: 'snap',
      folded: {},
      reread: async () => ({ ok: true as const, content, snapshot: 'snap' }),
      execute,
    };
    const { card } = await humanConfirmationLedger.request({ action: 'tool-call', call, callerSessionId: SESSION_ID, callerProjectSlug: 'project-a' });
    expect(listPendingInteractions().find((p) => p.requestId === card.id)).toMatchObject({ interactionType: 'confirmation', toolName: 'hammoc_schedule_create' });
    const panel = await connectClient();
    panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: card.id, approved: true, interactionType: 'confirmation' });
    expect(await waitFor(() => humanConfirmationLedger.get(card.id)?.status === 'approved')).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(humanConfirmationLedger.get(card.id)?.outcome?.summary).toMatch(/^Reservation r-1 created/);
  });

  it('Story 64.2 — callerHasPerson: whose turn is behind a tool call', { timeout: 15000 }, async () => {
    // No stream: a person's conversation — unless a run holds it.
    expect(callerHasPerson(SESSION_ID)).toBe(true);
    sharedSessionOwnershipLedger.own(SESSION_ID, {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'project-b',
      displayName: 'nightly',
      hooks: { pendingRequestId: () => undefined },
    });
    expect(callerHasPerson(SESSION_ID)).toBe(false);
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);

    const turn = startTurn();
    expect(callerHasPerson(SESSION_ID)).toBe(true);
    for (const flag of ['unattended', 'denyApprovals', 'scheduledTurn', 'runnerTurn'] as const) {
      turn.stream[flag] = true;
      expect(callerHasPerson(SESSION_ID), flag).toBe(false);
      turn.stream[flag] = undefined;
    }
    // A runner turn a person steered into is the person's (59.2).
    turn.stream.runnerTurn = true;
    turn.stream.interjectedTurn = true;
    expect(callerHasPerson(SESSION_ID)).toBe(true);
    stopSessionTurn(SESSION_ID);
    await finalizeStream(SESSION_ID, 'en', turn.stream);
  });

  // ── Story 66.6: the project card's "awaiting selection" = every waiting card ──

  describe('Story 66.6 — waiting cards on the project card', () => {
    const DEFAULT_ROW = { projectSlug: 'test-project', activeSessionCount: 0, totalSessionCount: 0, queueStatus: 'idle', terminalCount: 0 };
    const key = (slug: string) => projectSlugKey(slug);

    beforeEach(async () => {
      // The broadcast row as the real service builds the field: counted off the live list
      // when the debounced broadcast reads it (dashboardService.test covers the row itself).
      vi.mocked(dashboardService.getProjectStatus).mockImplementation(async (slug: string) => {
        const count = getPendingInteractionCountsByProject().get(projectSlugKey(slug)) ?? 0;
        return { ...DEFAULT_ROW, projectSlug: slug, ...(count > 0 ? { pendingInteractionCount: count } : {}) };
      });
      // The previous test's turn end leaves a debounced card broadcast behind — let it go out
      // before this test's viewer subscribes.
      await sleep(350);
    });

    afterEach(() => {
      vi.mocked(dashboardService.getProjectStatus).mockResolvedValue(DEFAULT_ROW as never);
    });

    const rowsOf = (statuses: unknown[], slug: string) =>
      (statuses as DashboardStatusChangeEvent[]).filter((s) => s.projectSlug === slug);
    const lastCount = (statuses: unknown[], slug: string) => rowsOf(statuses, slug).at(-1)?.status.pendingInteractionCount;

    it('every waiting card counts one for its project — question, approval, confirmation; two in one conversation count 2; the same as Hami\'s decisions per project', { timeout: 15000 }, async () => {
      const { summaries } = await dashboardViewer();
      const turn = startTurn();
      void turn.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { toolUseID: 'pc-q' });
      await waitFor(() => turn.stream.pendingPermissions.size === 1);
      expect(getPendingInteractionCountsByProject().get(key('project-b'))).toBe(1);
      void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'pc-p' });
      await waitFor(() => turn.stream.pendingPermissions.size === 2);
      expect(getPendingInteractionCountsByProject().get(key('project-b'))).toBe(2);
      const { card } = await raiseCard('run-66-6-a');
      const counts = getPendingInteractionCountsByProject();
      expect(counts.get(key('project-a'))).toBe(1);
      expect(counts.get(key('project-b'))).toBe(2);
      expect(listPendingInteractions().find((p) => p.requestId === card.id)?.projectSlug).toBe('project-a');

      // Hami's decisions per project count the very same list (keys folded).
      expect(await waitFor(() => (summaries.at(-1)?.decisionsByProject?.['project-a'] ?? 0) === 1
        && (summaries.at(-1)?.decisionsByProject?.['project-b'] ?? 0) === 2)).toBe(true);
      const hami = new Map<string, number>();
      for (const [slug, n] of Object.entries(summaries.at(-1)!.decisionsByProject ?? {})) hami.set(key(slug), (hami.get(key(slug)) ?? 0) + n);
      expect(hami).toEqual(getPendingInteractionCountsByProject());

      humanConfirmationLedger.closeForTarget('runner-resume', { projectSlug: 'project-b', instanceId: 'run-66-6-a' }, 'already-handled');
      stopSessionTurn(SESSION_ID);
      await finalizeStream(SESSION_ID, 'en', turn.stream);
    });

    it('an approval card parking and its answer each re-draw only that project card, with the count after the change', { timeout: 15000 }, async () => {
      const { statuses } = await dashboardViewer();
      const turn = startTurn();
      const result = turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'pd-1' });
      expect(await waitFor(() => lastCount(statuses, 'project-b') === 1)).toBe(true);
      const panel = await connectClient();
      panel.emit('decisions:respond', { sessionId: SESSION_ID, requestId: 'pd-1', approved: true, interactionType: 'permission' });
      await result;
      expect(await waitFor(() => rowsOf(statuses, 'project-b').length === 2)).toBe(true);
      expect(rowsOf(statuses, 'project-b')[1].status).not.toHaveProperty('pendingInteractionCount');
      await sleep(400);
      // One broadcast per change, none for a project whose count did not move.
      expect(statuses).toHaveLength(2);
      await finalizeStream(SESSION_ID, 'en', turn.stream);
    });

    it('a confirmation card opening and closing re-draws the calling project card', { timeout: 15000 }, async () => {
      const { statuses } = await dashboardViewer();
      await raiseCard('run-66-6-b');
      expect(await waitFor(() => lastCount(statuses, 'project-a') === 1)).toBe(true);
      humanConfirmationLedger.closeForTarget('runner-resume', { projectSlug: 'project-b', instanceId: 'run-66-6-b' }, 'already-handled');
      expect(await waitFor(() => rowsOf(statuses, 'project-a').length === 2)).toBe(true);
      expect(rowsOf(statuses, 'project-a')[1].status).not.toHaveProperty('pendingInteractionCount');
      expect(rowsOf(statuses, 'project-b')).toEqual([]);
    });

    it('a stop clears every card from the project card', { timeout: 15000 }, async () => {
      const { statuses } = await dashboardViewer();
      const turn = startTurn();
      void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'ps-1' });
      void turn.canUseTool('Edit', { file_path: '/x' }, { toolUseID: 'ps-2' });
      expect(await waitFor(() => lastCount(statuses, 'project-b') === 2)).toBe(true);
      stopSessionTurn(SESSION_ID);
      expect(await waitFor(() => rowsOf(statuses, 'project-b').length >= 2 && lastCount(statuses, 'project-b') === undefined)).toBe(true);
      await finalizeStream(SESSION_ID, 'en', turn.stream);
    });

    it('a stream replaced in the same conversation drops its cards from the project card (counted after the swap)', { timeout: 15000 }, async () => {
      const { statuses } = await dashboardViewer();
      const turn = startTurn();
      void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'pr-1' });
      expect(await waitFor(() => lastCount(statuses, 'project-b') === 1)).toBe(true);
      // The replacement announces the old stream's cards before it takes the key.
      const replacement = startTurn();
      expect(await waitFor(() => rowsOf(statuses, 'project-b').length === 2)).toBe(true);
      expect(rowsOf(statuses, 'project-b')[1].status).not.toHaveProperty('pendingInteractionCount');
      await finalizeStream(SESSION_ID, 'en', turn.stream);
      await finalizeStream(SESSION_ID, 'en', replacement.stream);
    });

    it('a stream moving to its confirmed id over another one keeps the count right for the next change', { timeout: 15000 }, async () => {
      const { statuses } = await dashboardViewer();
      const holder = startTurn(); // two cards on the confirmed id
      void holder.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'pk-1' });
      void holder.canUseTool('Edit', { file_path: '/x' }, { toolUseID: 'pk-2' });
      const provisional = `pending-${crypto.randomUUID()}`;
      const mover = startTurn(provisional); // one card on a provisional id
      void mover.canUseTool('Write', { file_path: '/y' }, { toolUseID: 'pk-3' });
      expect(await waitFor(() => lastCount(statuses, 'project-b') === 3)).toBe(true);
      const before = rowsOf(statuses, 'project-b').length;

      // The mover takes the confirmed id: the holder's two cards leave, its own one stays.
      expect(rekeyStream(mover.stream, SESSION_ID)).toBe(provisional);
      expect(await waitFor(() => rowsOf(statuses, 'project-b').length === before + 1)).toBe(true);
      expect(lastCount(statuses, 'project-b')).toBe(1);
      // A count kept from before the swap (2) would read the next card's 2 as "no change".
      void mover.canUseTool('Edit', { file_path: '/z' }, { toolUseID: 'pk-4' });
      expect(await waitFor(() => lastCount(statuses, 'project-b') === 2)).toBe(true);

      stopSessionTurn(SESSION_ID);
      await finalizeStream(SESSION_ID, 'en', holder.stream);
      await finalizeStream(SESSION_ID, 'en', mover.stream);
    });

    it('a browser send replacing a stopping turn drops its cards from the project card', { timeout: 15000 }, async () => {
      const { statuses } = await dashboardViewer();
      const turn = startTurn();
      void turn.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'pb-1' });
      expect(await waitFor(() => lastCount(statuses, 'project-b') === 1)).toBe(true);
      // Stopping, its card not yet settled: a send right after a stop replaces it.
      turn.stream.userInterrupted = true;
      const sender = await connectClient();
      sender.emit('chat:send', { content: 'again', workingDirectory: '/mock/project/path', sessionId: SESSION_ID });
      expect(await waitFor(() => rowsOf(statuses, 'project-b').length >= 2 && lastCount(statuses, 'project-b') === undefined)).toBe(true);
      await finalizeStream(SESSION_ID, 'en', turn.stream);
    });
  });

  it('Story 60.5 — an empty dashboard room builds no summary', { timeout: 15000 }, async () => {
    mockRegistryListAll.mockClear();
    notifyRepresentativeSummaryChanged();
    await sleep(450);
    expect(mockRegistryListAll).not.toHaveBeenCalled();
  });
});
