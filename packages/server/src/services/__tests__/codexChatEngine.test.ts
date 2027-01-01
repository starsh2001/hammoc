/**
 * Story 41.3 (Task 5) — CodexChatEngine event translation, approval bridge,
 * abort, and error mapping, driven through a scripted fake transport.
 * Wire shapes mirror the live captures (fixtures/codex/appserver-wire-lines.jsonl).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StreamCallbacks, ChatResponse, TrackedToolCall, ToolResult, StreamChunk } from '@hammoc/shared';
import { CodexChatEngine, autoReviewNotice, codexApprovalWire, type CodexClientLike } from '../codexChatEngine.js';
import type { CodexRpcNotification, CodexRpcServerRequest } from '../codexAppServerClient.js';
import { codexCliService } from '../codexCliService.js';
import { SDKError, SDKErrorCode } from '../../utils/errors.js';

/** Stand-in for the base64 payload Codex delivers inline (~1MB in the wild). */
const FAKE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// The image sink writes to the session image directory; unit tests only care
// that the bytes were handed over and a ref came back, not that a file landed.
vi.mock('../../utils/codexImageRef.js', () => ({
  codexImageRefFromBase64: (_data: string, mimeType: string, name: string) => ({
    url: `/img/${name}`,
    mimeType,
    name,
  }),
  codexImageRefFromDataUrl: (_dataUrl: string, name: string) => ({
    url: `/img/${name}`,
    mimeType: 'image/png',
    name,
  }),
  codexImageRefFromFile: (filePath: string, name: string) =>
    filePath.endsWith('.png')
      ? { url: `/img/${name}`, mimeType: 'image/png', name }
      : null,
}));

// The default sub-agent limit resolver reads project/global settings from disk;
// unit tests pin it to "unset" and override it per case through the deps seam.
vi.mock('../projectService.js', () => ({
  projectService: { getEffectiveCodexMaxAgentThreads: vi.fn(async () => undefined) },
}));
// The default question-mode resolver reads the global preferences the same way —
// pinned to "questions wait for their answer" (codexAsyncQuestions unset).
vi.mock('../preferencesService.js', () => ({
  preferencesService: { readPreferences: vi.fn(async () => ({})) },
}));

/** The spawn overrides that let Codex ask a question that waits for its answer. */
const WAIT_FOR_ANSWERS = ['features.default_mode_request_user_input=true', 'suppress_unstable_features_warning=true'];

// BS-38: provision warnings are asserted through the logger (it binds console at load).
// BS-40: the hook-run line is asserted the same way (info).
const { logWarn, logInfo } = vi.hoisted(() => ({ logWarn: vi.fn(), logInfo: vi.fn() }));
vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  return { ...actual, createLogger: (module: string) => ({ ...actual.createLogger(module), warn: logWarn, info: logInfo }) };
});

const THREAD = '019f5a56-47ac-7743-8d4d-bd5bf4874e0a';
const TURN = '019f5a56-8290-70b3-9528-ba099803d258';

/** Scripted fake transport: request() answers from a table; tests push notifications. */
class FakeCodexClient implements CodexClientLike {
  started = false;
  shutdownCalled = false;
  requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  responses: Array<{ id: number | string; result: unknown }> = [];
  private notificationHandler: ((n: CodexRpcNotification) => void) | null = null;
  private serverRequestHandler: ((req: CodexRpcServerRequest) => boolean) | null = null;
  /** Per-method scripted results (or Error to reject). */
  script = new Map<string, unknown>();
  /** Hook fired after a request is recorded — lets tests emit notifications in order. */
  afterRequest: ((method: string) => void) | null = null;

  constructor() {
    this.script.set('thread/start', {
      thread: { id: THREAD, turns: [] },
      model: 'gpt-5.4',
      cwd: 'D:\\work',
    });
    this.script.set('thread/resume', {
      thread: { id: THREAD, turns: [{ id: 'old-turn' }] },
      model: 'gpt-5.3-codex', // config-default resolution [observed]
      cwd: 'D:\\work',
    });
    this.script.set('turn/start', { turn: { id: TURN, status: 'inProgress' } });
    this.script.set('turn/interrupt', {});
  }

  async start(): Promise<void> {
    this.started = true;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.requests.push({ method, params });
    const scripted = this.script.get(method);
    queueMicrotask(() => this.afterRequest?.(method));
    if (scripted instanceof Error) throw scripted;
    return scripted ?? {};
  }

  respond(id: number | string, result: unknown): void {
    this.responses.push({ id, result });
  }

  onNotification(handler: (n: CodexRpcNotification) => void): void {
    this.notificationHandler = handler;
  }

  setServerRequestHandler(handler: (req: CodexRpcServerRequest) => boolean): void {
    this.serverRequestHandler = handler;
  }

  async shutdown(): Promise<void> {
    this.shutdownCalled = true;
  }

  exited = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private exitWaiters: Array<() => void> = [];

  waitForExit(): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => this.exitWaiters.push(() => resolve(true)));
  }

  getExitInfo(): { code: number | null; signal: NodeJS.Signals | null } | null {
    return this.exitInfo;
  }

  /** Simulate the app-server process dying (mid-turn crash / kill). */
  emitExit(code: number | null = 1, signal: NodeJS.Signals | null = null): void {
    this.exited = true;
    this.exitInfo = { code, signal };
    for (const w of this.exitWaiters.splice(0)) w();
  }

  emit(method: string, params: Record<string, unknown>): void {
    this.notificationHandler?.({ method, params });
  }

  emitServerRequest(req: CodexRpcServerRequest): boolean {
    return this.serverRequestHandler?.(req) ?? false;
  }
}

function makeEngine(client: FakeCodexClient, deps: ConstructorParameters<typeof CodexChatEngine>[1] = {}) {
  return new CodexChatEngine(
    { workingDirectory: 'D:\\work' },
    // BS-38 provisions pinned OFF by default — the real resolvers read the
    // project's context-builder script and the Hammoc home on disk.
    {
      clientFactory: () => client,
      resolveBinary: () => 'C:\\npm\\codex.cmd',
      resolveSessionStartContext: async () => null,
      resolveBundledSkillDirs: async () => [],
      // RU-08 v2 #51: the real lookup searches the Codex home on disk.
      resolveRolloutPath: async () => null,
      // The real resolver spawns the engine to read its config on Windows.
      resolveWindowsSandboxOverride: async () => undefined,
      ...deps,
    }
  );
}

/** Standard happy-path notification sequence for one streamed turn. */
function playHappyTurn(client: FakeCodexClient, opts?: { withTool?: boolean; threadId?: string }) {
  const t = opts?.threadId ?? THREAD;
  client.emit('turn/started', { threadId: t, turn: { id: TURN, status: 'inProgress' } });
  client.emit('item/agentMessage/delta', { threadId: t, turnId: TURN, itemId: 'msg_1', delta: 'Hello' });
  client.emit('item/agentMessage/delta', { threadId: t, turnId: TURN, itemId: 'msg_1', delta: ' world' });
  if (opts?.withTool) {
    client.emit('item/started', {
      threadId: t,
      turnId: TURN,
      item: {
        type: 'commandExecution',
        id: 'call_kJGpC3FhQFqJ0z0N7Ax1Byql',
        command: "cmd.exe /c 'node -p process.cwd()'",
        cwd: 'D:\\work',
        status: 'inProgress',
        aggregatedOutput: null,
        exitCode: null,
      },
    });
    client.emit('item/commandExecution/outputDelta', {
      threadId: t,
      turnId: TURN,
      itemId: 'call_kJGpC3FhQFqJ0z0N7Ax1Byql',
      delta: 'D:\\work\n',
    });
    client.emit('item/completed', {
      threadId: t,
      turnId: TURN,
      item: {
        type: 'commandExecution',
        id: 'call_kJGpC3FhQFqJ0z0N7Ax1Byql',
        command: "cmd.exe /c 'node -p process.cwd()'",
        cwd: 'D:\\work',
        status: 'completed',
        aggregatedOutput: null, // v2 may leave this null — the delta stream is the source
        exitCode: 0,
      },
    });
  }
  client.emit('item/completed', {
    threadId: t,
    turnId: TURN,
    item: { type: 'agentMessage', id: 'msg_1', text: 'Hello world', phase: 'final_answer' },
  });
  client.emit('thread/tokenUsage/updated', {
    threadId: t,
    turnId: TURN,
    tokenUsage: {
      total: { totalTokens: 24129, inputTokens: 23884, cachedInputTokens: 11392, outputTokens: 245 },
      last: { totalTokens: 8199, inputTokens: 8147, cachedInputTokens: 7552, outputTokens: 52 },
      modelContextWindow: 258400,
    },
  });
  client.emit('turn/completed', { threadId: t, turn: { id: TURN, status: 'completed', error: null } });
}

describe('CodexChatEngine', () => {
  describe('turn lifecycle + event translation', () => {
    it('translates a streamed turn into onSessionInit/onTextChunk/onComplete + ChatResponse', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const chunks: StreamChunk[] = [];
      const inits: Array<{ sessionId: string; metadata: Record<string, unknown> }> = [];
      let completed: ChatResponse | null = null;

      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      const callbacks: StreamCallbacks = {
        onSessionInit: (sessionId, metadata) => inits.push({ sessionId, metadata: metadata as Record<string, unknown> }),
        onTextChunk: (c) => chunks.push(c),
        onComplete: (r) => (completed = r),
      };

      const response = await engine.sendMessageWithCallbacks('hi', callbacks, { model: 'gpt-5.4' });

      // Hammoc sessionId IS the Codex threadId (SM decision 3)
      expect(inits).toEqual([{ sessionId: THREAD, metadata: {
        model: 'gpt-5.4', cwd: 'D:\\work', codexSettings: {
          model: 'gpt-5.4', serviceTier: '', approvalPolicy: 'auto', sandboxPolicy: 'workspace-write',
          selected: { model: 'gpt-5.4' },
        },
      } }]);
      expect(chunks.map((c) => c.content)).toEqual(['Hello', ' world']);
      expect(chunks.every((c) => c.sessionId === THREAD && c.messageId === 'msg_1')).toBe(true);
      expect(response.sessionId).toBe(THREAD);
      expect(response.id).toBe(TURN);
      expect(response.content).toBe('Hello world'); // authoritative completed text, not delta join
      expect(response.isError).toBe(false);
      expect(completed).toEqual(response);
      // usage mapped from thread/tokenUsage/updated (last block; input excludes cache)
      expect(response.usage).toMatchObject({
        inputTokens: 8147 - 7552,
        outputTokens: 52,
        cacheReadInputTokens: 7552,
        cacheCreationInputTokens: 0,
        totalCostUSD: 0,
        contextWindow: 258400,
        model: 'gpt-5.4',
      });
      // thread/start carried cwd + pinned policies + model — the default Hammoc `auto`
      // goes out as Codex's pair (BS-44)
      const ts = client.requests.find((r) => r.method === 'thread/start');
      expect(ts?.params).toMatchObject({
        cwd: 'D:\\work',
        model: 'gpt-5.4',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
      });
      // per-turn model override rides turn/start too
      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({ threadId: THREAD, model: 'gpt-5.4' });
      // per-turn lifecycle: transport torn down after the turn
      expect(client.shutdownCalled).toBe(true);
    });

    it('maps command items to onToolUse/onToolResult with delta-accumulated output (aggregatedOutput:null)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const toolUses: TrackedToolCall[] = [];
      const toolResults: Array<{ id: string; result: ToolResult }> = [];

      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client, { withTool: true });
      };

      await engine.sendMessageWithCallbacks(
        'run it',
        {
          onToolUse: (t) => toolUses.push(t),
          onToolResult: (id, result) => toolResults.push({ id, result }),
        },
        {}
      );

      expect(toolUses).toHaveLength(1);
      expect(toolUses[0]).toMatchObject({
        id: 'call_kJGpC3FhQFqJ0z0N7Ax1Byql',
        name: 'command_execution',
        input: { command: "cmd.exe /c 'node -p process.cwd()'", cwd: 'D:\\work' },
        status: 'pending',
      });
      expect(toolResults).toEqual([
        {
          id: 'call_kJGpC3FhQFqJ0z0N7Ax1Byql',
          result: { success: true, output: 'D:\\work\n' }, // the delta stream IS the output source
        },
      ]);
    });

    it('resumes via thread/resume with cwd rebind and reports the recorded threadId', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('again', {}, { resume: THREAD });

      const resume = client.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).toMatchObject({
        threadId: THREAD,
        cwd: 'D:\\work',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
        // the whole-thread echo (462MB on a 1GB rollout) is never read — don't ask for it
        excludeTurns: true,
      });
      expect(client.requests.some((r) => r.method === 'thread/start')).toBe(false);
      expect(response.sessionId).toBe(THREAD);
    });

    it('passes ChatOptions codex policies to thread/start (Story 41.4 controls)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, {
        codexApprovalPolicy: 'never',
        codexSandboxPolicy: 'danger-full-access',
      });

      const ts = client.requests.find((r) => r.method === 'thread/start');
      expect(ts?.params).toMatchObject({
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: 'danger-full-access',
      });
    });

    it('passes ChatOptions codex policies to thread/resume (per-turn re-assertion)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('again', {}, {
        resume: THREAD,
        codexApprovalPolicy: 'on-request',
        codexSandboxPolicy: 'read-only',
      });

      const resume = client.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).toMatchObject({
        threadId: THREAD,
        approvalPolicy: 'on-request',
        // BS-44: a non-Auto turn names the person, so a thread that ran Auto stops auto-reviewing
        approvalsReviewer: 'user',
        sandbox: 'read-only',
      });
    });

    it('translates Hammoc auto to on-request + auto_review on every binding, keeping auto in the session settings (BS-44)', async () => {
      for (const extra of [{}, { resume: THREAD }, { resume: THREAD, forkSession: true }]) {
        const client = new FakeCodexClient();
        client.script.set('thread/fork', { thread: { id: 'thread-forked' } });
        const t = 'forkSession' in extra ? 'thread-forked' : THREAD; // a fork's events name the NEW thread
        client.afterRequest = (method) => { if (method === 'turn/start') playHappyTurn(client, { threadId: t }); };
        const onSessionInit = vi.fn();
        await makeEngine(client).sendMessageWithCallbacks('hi', { onSessionInit }, { ...extra, codexApprovalPolicy: 'auto', codexSandboxPolicy: 'workspace-write' });
        const binding = client.requests.find((r) => ['thread/start', 'thread/resume', 'thread/fork'].includes(r.method));
        expect(binding?.params).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
        expect(onSessionInit.mock.calls[0][1].codexSettings.approvalPolicy).toBe('auto');
      }
      expect(codexApprovalWire('untrusted')).toEqual({ approvalPolicy: 'untrusted', approvalsReviewer: 'user' });
      expect(codexApprovalWire('never')).toEqual({ approvalPolicy: 'never', approvalsReviewer: 'user' });
    });

    it('re-asserts codexEffort on turn/start for new threads, never on thread/start (BS-13)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, { model: 'gpt-5.4', codexEffort: 'low' });

      // turn/start is the ONLY effort carrier ([observed] 2026-07-17:
      // thread-level params have no effort field)
      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({ threadId: THREAD, model: 'gpt-5.4', effort: 'low' });
      const ts = client.requests.find((r) => r.method === 'thread/start');
      expect(ts?.params).not.toHaveProperty('effort');
    });

    it('re-asserts codexEffort on the resumed thread turn/start (BS-13)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('again', {}, { resume: THREAD, codexEffort: 'xhigh' });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({ threadId: THREAD, effort: 'xhigh' });
      const resume = client.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).not.toHaveProperty('effort');
    });

    it('omits the effort param entirely when codexEffort is unset (byte-identical request, BS-13)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, { model: 'gpt-5.4' });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).not.toHaveProperty('effort');
    });

    it('sends codexServiceTier as the per-turn serviceTierForTurn on new and resumed threads, never thread-level (BS-31)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, { codexServiceTier: 'priority' });
      await engine.sendMessageWithCallbacks('again', {}, { resume: THREAD, codexServiceTier: 'priority' });

      // [observed] 2026-10-03: serviceTierForTurn is non-sticky; the sticky
      // turn-level `serviceTier` and the thread-level carriers are never written
      const turnStarts = client.requests.filter((r) => r.method === 'turn/start');
      expect(turnStarts).toHaveLength(2);
      for (const ts of turnStarts) {
        expect(ts.params).toMatchObject({ threadId: THREAD, serviceTierForTurn: 'priority' });
        expect(ts.params).not.toHaveProperty('serviceTier');
      }
      for (const method of ['thread/start', 'thread/resume']) {
        expect(client.requests.find((r) => r.method === method)?.params).not.toHaveProperty('serviceTier');
      }
    });

    describe('a tier the turn\'s model does not advertise (RU-08 v2 verify19 신규-C · #31)', () => {
      const catalogEntry = (id: string, tiers: string[]) => ({
        id, model: id, displayName: id, hidden: false, serviceTiers: tiers.map((t) => ({ id: t, name: t })),
      });
      const run = async (client: FakeCodexClient, options: Record<string, unknown>) => {
        client.afterRequest = (method) => { if (method === 'turn/start') playHappyTurn(client); };
        const onSessionInit = vi.fn();
        await makeEngine(client).sendMessageWithCallbacks('hi', { onSessionInit }, { codexServiceTier: 'priority', ...options });
        return {
          turnStart: client.requests.find((r) => r.method === 'turn/start')?.params,
          echoTier: onSessionInit.mock.calls[0]?.[1]?.codexSettings?.serviceTier,
        };
      };

      it('a config-default model outside the catalog runs with no tier, and the echo says so', async () => {
        const client = new FakeCodexClient();
        client.script.set('thread/start', { thread: { id: THREAD }, model: 'gpt-5-mock' });
        client.script.set('model/list', { data: [catalogEntry('gpt-6.1-sol', ['priority'])], nextCursor: null });
        const { turnStart, echoTier } = await run(client, {});
        expect(turnStart).not.toHaveProperty('serviceTierForTurn');
        expect(echoTier).toBe('');
      });

      it('a catalog model that does not advertise the tier runs with no tier', async () => {
        const client = new FakeCodexClient();
        client.script.set('model/list', { data: [catalogEntry('gpt-5.4', [])] });
        const { turnStart, echoTier } = await run(client, { model: 'gpt-5.4' });
        expect(turnStart).not.toHaveProperty('serviceTierForTurn');
        expect(echoTier).toBe('');
      });

      it('an advertised tier is sent and echoed — found on a later page, hidden models included', async () => {
        const client = new FakeCodexClient();
        const pages = [
          { data: [catalogEntry('gpt-6.1-sol', [])], nextCursor: 'p2' },
          { data: [catalogEntry('gpt-5.4', ['priority'])], nextCursor: null },
        ];
        const origRequest = client.request.bind(client);
        client.request = async (method, params) => {
          if (method === 'model/list') {
            client.requests.push({ method, params });
            return params?.cursor === 'p2' ? pages[1] : pages[0];
          }
          return origRequest(method, params);
        };
        const { turnStart, echoTier } = await run(client, {});
        expect(turnStart).toMatchObject({ serviceTierForTurn: 'priority' });
        expect(echoTier).toBe('priority');
        expect(client.requests.filter((r) => r.method === 'model/list').map((r) => r.params))
          .toEqual([{ includeHidden: true }, { includeHidden: true, cursor: 'p2' }]);
      });

      it('an unreadable catalog changes nothing — the selection is sent as before', async () => {
        const client = new FakeCodexClient();
        client.script.set('model/list', new Error('model/list unavailable'));
        const { turnStart, echoTier } = await run(client, {});
        expect(turnStart).toMatchObject({ serviceTierForTurn: 'priority' });
        expect(echoTier).toBe('priority');
      });

      it('reads no catalog when no tier is selected', async () => {
        const client = new FakeCodexClient();
        await run(client, { codexServiceTier: undefined });
        expect(client.requests.some((r) => r.method === 'model/list')).toBe(false);
      });
    });

    it('omits the tier param entirely when codexServiceTier is unset (byte-identical request, BS-31)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, { model: 'gpt-5.4', codexEffort: 'low' });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).not.toHaveProperty('serviceTierForTurn');
      expect(turnStart?.params).not.toHaveProperty('serviceTier');
    });

    it('reports executed settings on init including resolved defaults and an explicitly cleared tier', async () => {
      const client = new FakeCodexClient();
      client.script.set('thread/start', { thread: { id: THREAD }, model: 'gpt-5.4', reasoningEffort: 'high' });
      client.afterRequest = (method) => { if (method === 'turn/start') playHappyTurn(client); };
      const onSessionInit = vi.fn();
      await makeEngine(client).sendMessageWithCallbacks('hi', { onSessionInit }, {
        codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access',
      });
      expect(onSessionInit).toHaveBeenCalledWith(THREAD, expect.objectContaining({ codexSettings: {
        model: 'gpt-5.4', effort: 'high', serviceTier: '',
        approvalPolicy: 'never', sandboxPolicy: 'danger-full-access',
        selected: {},
      } }));
      expect(client.requests.find((r) => r.method === 'turn/start')?.params).not.toHaveProperty('serviceTierForTurn');
    });

    it('folds attachedImagePaths into turn/start.input as localImage items after the text item (BS-14)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('describe these', {}, {
        model: 'gpt-5.4',
        attachedImagePaths: ['D:\\store\\images\\aaaa.png', 'D:\\store\\images\\bbbb.jpg'],
      });

      // The measured wire carrier ([observed] 2026-07-17): one localImage item
      // per stored path, beside the text item — order preserved.
      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params?.input).toEqual([
        { type: 'text', text: 'describe these', text_elements: [] },
        { type: 'localImage', path: 'D:\\store\\images\\aaaa.png' },
        { type: 'localImage', path: 'D:\\store\\images\\bbbb.jpg' },
      ]);
    });

    it('sends the localImage items alone for an attachment-only send — no empty text item (RU-03.3 v2 #27)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('', {}, {
        model: 'gpt-5.4',
        attachedImagePaths: ['D:\\store\\images\\aaaa.png'],
      });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params?.input).toEqual([{ type: 'localImage', path: 'D:\\store\\images\\aaaa.png' }]);
    });

    it('keeps text-only turns byte-identical — single text input item, no attachment fields (BS-14)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, { model: 'gpt-5.4' });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params?.input).toEqual([{ type: 'text', text: 'hi', text_elements: [] }]);
    });

    it('reports the effective level on usage: explicit selection wins over the binding echo (BS-13)', async () => {
      const client = new FakeCodexClient();
      client.script.set('thread/resume', {
        thread: { id: THREAD, turns: [{ id: 'old-turn' }] },
        model: 'gpt-5.4',
        reasoningEffort: 'low', // the thread's sticky binding
      });
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('again', {}, { resume: THREAD, codexEffort: 'medium' });

      // the explicit override is what this turn runs (and the thread's new binding)
      expect(response.usage?.codexEffort).toBe('medium');
    });

    it('reports the thread-binding echo as effective level when no explicit selection rides the send (BS-13)', async () => {
      const client = new FakeCodexClient();
      // Sticky truth: resume echo reflects the LAST override, not config
      client.script.set('thread/resume', {
        thread: { id: THREAD, turns: [{ id: 'old-turn' }] },
        model: 'gpt-5.4',
        reasoningEffort: 'low',
      });
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('again', {}, { resume: THREAD });

      expect(response.usage?.codexEffort).toBe('low');
    });

    // RU-08 v2 #48: a turn/start override is sticky per thread and survives resume, and
    // no carrier resets it ([observed] 0.164.0: model:null/effort:null keep the pin) — a
    // Default axis on a resumed thread pinned elsewhere carries the config default.
    describe('Default on a resumed thread releases an earlier pick (RU-08 v2 #48)', () => {
      const astra = { id: 'gpt-6-astra', model: 'gpt-6-astra', supportedReasoningEfforts: ['medium', 'high', 'xhigh'].map((reasoningEffort) => ({ reasoningEffort })), defaultReasoningEffort: 'medium' };
      const terra = { id: 'gpt-6.1-terra', model: 'gpt-6.1-terra', isDefault: true, supportedReasoningEfforts: ['low', 'medium'].map((reasoningEffort) => ({ reasoningEffort })), defaultReasoningEffort: 'low' };
      const sol = { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', supportedReasoningEfforts: ['low', 'high'].map((reasoningEffort) => ({ reasoningEffort })), defaultReasoningEffort: 'low' };
      const pinned = (client: FakeCodexClient, model = 'gpt-6.1-sol', reasoningEffort = 'low') =>
        client.script.set('thread/resume', { thread: { id: THREAD, turns: [{ id: 'old-turn' }] }, model, reasoningEffort });
      const run = async (client: FakeCodexClient, options: Record<string, unknown> = {}, content = 'again') => {
        client.afterRequest = (method) => { if (method === 'turn/start') playHappyTurn(client); };
        const onSessionInit = vi.fn();
        await makeEngine(client).sendMessageWithCallbacks(content, { onSessionInit }, { resume: THREAD, ...options });
        return {
          turnStart: client.requests.find((r) => r.method === 'turn/start')?.params,
          settings: onSessionInit.mock.calls[0]?.[1]?.codexSettings,
        };
      };

      it('re-asserts the config model and level when the thread is pinned to an earlier pick', async () => {
        const client = new FakeCodexClient();
        pinned(client);
        client.script.set('config/read', { config: { model: 'gpt-6-astra', model_reasoning_effort: 'xhigh' } });
        client.script.set('model/list', { data: [terra, sol, astra] });
        const { turnStart, settings } = await run(client);
        expect(client.requests.find((r) => r.method === 'config/read')?.params).toEqual({ cwd: 'D:\\work' });
        expect(turnStart).toMatchObject({ model: 'gpt-6-astra', effort: 'xhigh' });
        // the echo reports what ran, and that nothing was picked
        expect(settings).toMatchObject({ model: 'gpt-6-astra', effort: 'xhigh', selected: {} });
      });

      it('sends nothing for a thread whose pin already is the config default (no catalog read)', async () => {
        const client = new FakeCodexClient();
        pinned(client, 'gpt-6-astra', 'xhigh');
        client.script.set('config/read', { config: { model: 'gpt-6-astra', model_reasoning_effort: 'xhigh' } });
        const { turnStart } = await run(client);
        expect(turnStart).not.toHaveProperty('model');
        expect(turnStart).not.toHaveProperty('effort');
        expect(client.requests.some((r) => r.method === 'model/list')).toBe(false);
      });

      it('takes the catalog default model and that model\'s default level when the config names neither', async () => {
        const client = new FakeCodexClient();
        pinned(client, 'gpt-6-astra', 'xhigh');
        client.script.set('config/read', { config: {} });
        client.script.set('model/list', { data: [terra, sol, astra] });
        const { turnStart } = await run(client);
        expect(turnStart).toMatchObject({ model: 'gpt-6.1-terra', effort: 'low' });
      });

      it('falls back to the turn model\'s default level when that model does not list the config level', async () => {
        const client = new FakeCodexClient();
        pinned(client, 'gpt-6.1-sol', 'high');
        client.script.set('config/read', { config: { model: 'gpt-6.1-terra', model_reasoning_effort: 'xhigh' } });
        client.script.set('model/list', { data: [terra, sol, astra] });
        const { turnStart } = await run(client);
        expect(turnStart).toMatchObject({ model: 'gpt-6.1-terra', effort: 'low' });
      });

      it('releases only the Default axis — an explicit model rides as picked, its level from the config', async () => {
        const client = new FakeCodexClient();
        pinned(client, 'gpt-6-astra', 'medium');
        client.script.set('config/read', { config: { model: 'gpt-6.1-terra', model_reasoning_effort: 'xhigh' } });
        client.script.set('model/list', { data: [terra, sol, astra] });
        const { turnStart, settings } = await run(client, { model: 'gpt-6-astra' });
        expect(turnStart).toMatchObject({ model: 'gpt-6-astra', effort: 'xhigh' });
        expect(settings).toMatchObject({ model: 'gpt-6-astra', effort: 'xhigh', selected: { model: 'gpt-6-astra' } });
      });

      // RU-08 v2 verify48 신규-B: the pinned level equals the config level, but the model the
      // person picked does not list it — that model's default level goes instead.
      it('checks a picked model\'s own level list even when the pinned level is the config level', async () => {
        const client = new FakeCodexClient();
        pinned(client, 'gpt-6-astra', 'xhigh');
        client.script.set('config/read', { config: { model: 'gpt-6-astra', model_reasoning_effort: 'xhigh' } });
        client.script.set('model/list', { data: [terra, sol, astra] });
        const { turnStart, settings } = await run(client, { model: 'gpt-6.1-sol' });
        expect(turnStart).toMatchObject({ model: 'gpt-6.1-sol', effort: 'low' });
        expect(settings).toMatchObject({ model: 'gpt-6.1-sol', effort: 'low', selected: { model: 'gpt-6.1-sol' } });
      });

      it('sends nothing it cannot know — an unreadable config leaves the turn as before', async () => {
        const client = new FakeCodexClient();
        pinned(client);
        client.script.set('config/read', new Error('config unreadable'));
        logWarn.mockClear();
        const { turnStart, settings } = await run(client);
        expect(turnStart).not.toHaveProperty('model');
        expect(turnStart).not.toHaveProperty('effort');
        expect(settings).toMatchObject({ model: 'gpt-6.1-sol', effort: 'low' });
        expect(logWarn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('config/read failed');
      });

      it('leaves new threads, forks and compaction to the engine\'s own resolution', async () => {
        for (const options of [{ resume: undefined }, { forkSession: true }]) {
          const client = new FakeCodexClient();
          client.script.set('thread/fork', { thread: { id: 'fork-thread' }, model: 'gpt-6-astra' });
          client.script.set('config/read', { config: { model: 'gpt-6.1-terra' } });
          client.afterRequest = (method) => {
            if (method === 'turn/start') playHappyTurn(client, { threadId: options.forkSession ? 'fork-thread' : THREAD });
          };
          await makeEngine(client).sendMessageWithCallbacks('again', {}, { resume: THREAD, ...options });
          expect(client.requests.some((r) => r.method === 'config/read')).toBe(false);
        }
        const client = new FakeCodexClient();
        pinned(client);
        client.script.set('config/read', { config: { model: 'gpt-6.1-terra' } });
        client.afterRequest = (method) => {
          if (method === 'thread/compact/start') client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
        };
        await makeEngine(client).sendMessageWithCallbacks('/compact', {}, { resume: THREAD });
        expect(client.requests.some((r) => r.method === 'config/read')).toBe(false);
      });
    });

    it('omits usage.codexEffort when neither selection nor echo carries a level (older CLI tolerance, BS-13)', async () => {
      const client = new FakeCodexClient(); // default scripts carry no reasoningEffort
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('hi', {}, { model: 'gpt-5.4' });

      expect(response.usage).toBeDefined();
      expect(response.usage).not.toHaveProperty('codexEffort');
    });

    it('routes reasoning deltas to onThinking', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const thoughts: string[] = [];
      client.afterRequest = (method) => {
        if (method === 'turn/start') {
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          client.emit('item/reasoning/textDelta', { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'thinking…' });
          playHappyTurn(client);
        }
      };

      await engine.sendMessageWithCallbacks('hi', { onThinking: (c) => thoughts.push(c) }, {});
      expect(thoughts).toEqual(['thinking…']);
    });

    it.each(['subagent-thread', undefined])('ignores token usage without the current thread identity (%s)', async (otherThreadId) => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onContextEstimate = vi.fn();
      const onAssistantUsage = vi.fn();
      const mainUsage = {
        last: { totalTokens: 95685, inputTokens: 95000, cachedInputTokens: 90000, outputTokens: 685 },
        modelContextWindow: 258400,
      };

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('thread/tokenUsage/updated', {
          threadId: THREAD,
          tokenUsage: {
            last: { totalTokens: 95107, inputTokens: 94800, cachedInputTokens: 90000, outputTokens: 307 },
            modelContextWindow: 258400,
          },
        });
        const otherUsage = {
          ...(otherThreadId && { threadId: otherThreadId }),
          tokenUsage: {
            last: { totalTokens: 19255, inputTokens: 19000, cachedInputTokens: 0, outputTokens: 255 },
            modelContextWindow: 258400,
          },
        };
        client.emit('thread/tokenUsage/updated', otherUsage);
        client.emit('thread/tokenUsage/updated', { threadId: THREAD, tokenUsage: mainUsage });
        // A child update after the last main update must not corrupt completion usage either.
        client.emit('thread/tokenUsage/updated', otherUsage);
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };

      const response = await engine.sendMessageWithCallbacks('hi', { onContextEstimate, onAssistantUsage }, {});

      expect(onContextEstimate.mock.calls).toEqual([[95107, 258400], [95685, 258400]]);
      expect(onAssistantUsage).toHaveBeenCalledTimes(2);
      expect(onAssistantUsage).toHaveBeenLastCalledWith({
        inputTokens: 5000, outputTokens: 685, cacheReadInputTokens: 90000, cacheCreationInputTokens: 0,
      });
      expect(response.usage).toMatchObject({
        inputTokens: 5000, outputTokens: 685, cacheReadInputTokens: 90000, contextWindow: 258400,
      });
    });

    it("keeps a sub-agent's text and turn boundary out of the parent turn (RU-08 v2 #2)", async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const chunks: StreamChunk[] = [];
      const activity: string[] = [];
      const CHILD = 'subagent-thread';
      let completedEarly = false;

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        // The child's whole turn arrives on the same connection.
        client.emit('turn/started', { threadId: CHILD, turn: { id: 'child-turn', status: 'inProgress' } });
        client.emit('item/agentMessage/delta', { threadId: CHILD, turnId: 'child-turn', itemId: 'child_msg', delta: 'child says' });
        client.emit('item/completed', {
          threadId: CHILD, turnId: 'child-turn', item: { type: 'agentMessage', id: 'child_msg', text: 'child says' },
        });
        client.emit('turn/completed', { threadId: CHILD, turn: { id: 'child-turn', status: 'completed', error: null } });
        completedEarly = engineSettled;
        playHappyTurn(client);
      };
      let engineSettled = false;

      const response = await engine.sendMessageWithCallbacks(
        'hi',
        { onTextChunk: (c) => chunks.push(c), onActivity: (m) => activity.push(m), onComplete: () => { engineSettled = true; } },
        {}
      );

      expect(completedEarly).toBe(false); // the child's turn/completed did not end ours
      expect(chunks.map((c) => c.content)).toEqual(['Hello', ' world']);
      expect(response.content).toBe('Hello world');
      expect(response.lastMessage).toBe('Hello world');
      expect(activity).toContain('item/agentMessage/delta'); // the child's work still counts as activity
    });

    it('does not bind a follow-up turn boundary to a sub-agent turn that starts first (RU-08 v2 #2)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.script.set('turn/start', { turn: {} }); // the handle carries no id — turn/started names it

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: 'subagent-thread', turn: { id: 'child-turn', status: 'inProgress' } });
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        client.emit('item/completed', {
          threadId: THREAD, turnId: TURN, item: { type: 'agentMessage', id: 'msg_1', text: 'parent answer' },
        });
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };

      const response = await engine.sendMessageWithCallbacks('hi', {}, {});
      expect(response.id).toBe(TURN);
      expect(response.content).toBe('parent answer');
    });

    it('accepts lower context usage from the current thread after compaction', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onContextEstimate = vi.fn();
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        for (const inputTokens of [95000, 19000]) {
          client.emit('thread/tokenUsage/updated', {
            threadId: THREAD,
            tokenUsage: { last: { inputTokens, outputTokens: 255 }, modelContextWindow: 258400 },
          });
        }
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };

      const response = await engine.sendMessageWithCallbacks('hi', { onContextEstimate }, {});

      expect(onContextEstimate.mock.calls).toEqual([[95255, 258400], [19255, 258400]]);
      expect(response.usage).toMatchObject({ inputTokens: 19000, outputTokens: 255, contextWindow: 258400 });
    });

    it('maps account/rateLimits/updated and hands the snapshot to noteRateLimitsUpdate (Story 44.5)', async () => {
      const note = vi.spyOn(codexCliService, 'noteRateLimitsUpdate').mockImplementation(() => {});
      // SR-A v2 #20: the push carries the account the turn started on.
      const account = vi.spyOn(codexCliService, 'currentAccountId').mockReturnValue('acct-turn');
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') {
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          // Verbatim wire params — run13-usage-probe.jsonl [observed] (camelCase,
          // windowDurationMins, null secondary, ignorable extra fields)
          client.emit('account/rateLimits/updated', {
            rateLimits: {
              limitId: 'codex',
              limitName: null,
              primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1785284353 },
              secondary: null,
              credits: { hasCredits: false, unlimited: false, balance: '0' },
              individualLimit: null,
              planType: 'plus',
              rateLimitReachedType: null,
            },
          });
          playHappyTurn(client);
        }
      };

      const response = await engine.sendMessageWithCallbacks('hi', {}, {});

      expect(note).toHaveBeenCalledWith({
        primary: { usedPercent: 0, windowMinutes: 10080, resetsAt: 1785284353 },
        planType: 'plus',
      }, 'acct-turn');
      expect(response.isError).toBe(false);
      note.mockRestore();
      account.mockRestore();
    });

    it('keeps Codex quota updates separate from reserve quota and accepts a real Codex reset', async () => {
      const note = vi.spyOn(codexCliService, 'noteRateLimitsUpdate').mockImplementation(() => {});
      const account = vi.spyOn(codexCliService, 'currentAccountId').mockReturnValue(null);
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        for (const [limitId, usedPercent] of [['codex', 20], ['base_model_inference', 0], ['codex', 0]] as const) {
          client.emit('account/rateLimits/updated', {
            rateLimits: { limitId, primary: { usedPercent, windowDurationMins: 10080 } },
          });
        }
        playHappyTurn(client);
      };

      try {
        await engine.sendMessageWithCallbacks('hi', {}, {});
        expect(note.mock.calls).toEqual([
          [{ primary: { usedPercent: 20, windowMinutes: 10080 } }, null],
          [{ primary: { usedPercent: 0, windowMinutes: 10080 } }, null],
        ]);
      } finally {
        note.mockRestore();
        account.mockRestore();
      }
    });

    it('passes malformed rateLimits params through harmlessly (no note, turn unaffected)', async () => {
      const note = vi.spyOn(codexCliService, 'noteRateLimitsUpdate').mockImplementation(() => {});
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') {
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          client.emit('account/rateLimits/updated', {}); // no rateLimits field
          client.emit('account/rateLimits/updated', { rateLimits: 'garbage' });
          client.emit('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 'NaN' } } });
          playHappyTurn(client);
        }
      };

      const response = await engine.sendMessageWithCallbacks('hi', {}, {});

      expect(note).not.toHaveBeenCalled();
      expect(response.content).toBe('Hello world');
      note.mockRestore();
    });
  });

  describe('context injection (Story 44.6)', () => {
    it('thread/start ALWAYS carries developerInstructions — identity resolved, even with no user area', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, {});

      const ts = client.requests.find((r) => r.method === 'thread/start');
      const instr = ts?.params?.developerInstructions as string;
      expect(typeof instr).toBe('string');
      // identity section present (injection never skipped)
      expect(instr).toContain('# Hammoc Context');
      expect(instr).toContain('You are running inside Hammoc');
      // template variables resolved — no raw {homeDir} placeholder survives
      expect(instr).not.toContain('{homeDir}');
      expect(instr).toContain('/.hammoc/docs/manual/INDEX.md');
      // no user area, no BMad by default
      expect(instr).not.toContain('# Custom Instructions');
      expect(instr).not.toContain('## BMad Project');
      // Claude-only vocabulary never leaks into the codex payload
      expect(instr).not.toContain('Claude Code');
      expect(instr).not.toContain('run_in_background');
    });

    it('folds codexCustomInstructions + isBmadProject + displayName into the assembly', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('hi', {}, {
        codexCustomInstructions: 'MARKER-USER-RULES-446',
        isBmadProject: true,
        displayName: 'Cap',
      });

      const ts = client.requests.find((r) => r.method === 'thread/start');
      const instr = ts?.params?.developerInstructions as string;
      expect(instr).toContain('# Custom Instructions');
      expect(instr).toContain('MARKER-USER-RULES-446');
      expect(instr).toContain('## BMad Project');
      expect(instr).toContain('Address the user as "Cap"');
    });

    it('a new thread is told to ask with the question that waits — unless questions are async', async () => {
      const waitClient = new FakeCodexClient();
      waitClient.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(waitClient);
      };
      await makeEngine(waitClient).sendMessageWithCallbacks('hi', {}, {});
      const waitInstr = waitClient.requests.find((r) => r.method === 'thread/start')?.params?.developerInstructions as string;
      expect(waitInstr).toContain('## Asking the User');
      expect(waitInstr).toContain('ask with the `request_user_input` tool and wait for the answer');

      const asyncClient = new FakeCodexClient();
      asyncClient.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(asyncClient);
      };
      await makeEngine(asyncClient, { resolveAsyncQuestions: async () => true }).sendMessageWithCallbacks('hi', {}, {});
      const asyncInstr = asyncClient.requests.find((r) => r.method === 'thread/start')?.params?.developerInstructions as string;
      expect(asyncInstr).toContain('# Hammoc Context');
      expect(asyncInstr).not.toContain('## Asking the User');
    });

    it('thread/resume NEVER carries developerInstructions (creation-time immutable upstream — run14)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('again', {}, {
        resume: THREAD,
        codexCustomInstructions: 'MARKER-USER-RULES-446',
        isBmadProject: true,
      });

      const resume = client.requests.find((r) => r.method === 'thread/resume');
      expect(resume?.params).not.toHaveProperty('developerInstructions');
      expect(client.requests.some((r) => r.method === 'thread/start')).toBe(false);
    });

    it('thread/fork NEVER carries developerInstructions (fork copies the source history)', async () => {
      const FORKED2 = '019f6852-e47e-73a2-a595-547e98cd10be';
      const client = new FakeCodexClient();
      client.script.set('thread/fork', { thread: { id: FORKED2, turns: [] }, model: 'gpt-5.4' });
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') {
          client.emit('turn/started', { threadId: FORKED2, turn: { id: TURN, status: 'inProgress' } });
          client.emit('turn/completed', { threadId: FORKED2, turn: { id: TURN, status: 'completed', error: null } });
        }
      };

      await engine.sendMessageWithCallbacks('fork it', {}, {
        resume: THREAD,
        forkSession: true,
        codexCustomInstructions: 'MARKER-USER-RULES-446',
      });

      const fork = client.requests.find((r) => r.method === 'thread/fork');
      expect(fork?.params).not.toHaveProperty('developerInstructions');
    });
  });

  describe('HEAD fork flow (Story 41.5 Task 4.1)', () => {
    const FORKED = '019f6852-e47e-73a2-a595-547e98cd10bd';

    /** Play a happy turn addressed to the FORKED thread. */
    function playForkedTurn(client: FakeCodexClient) {
      client.emit('turn/started', { threadId: FORKED, turn: { id: TURN, status: 'inProgress' } });
      client.emit('item/agentMessage/delta', { threadId: FORKED, turnId: TURN, itemId: 'msg_1', delta: 'forked' });
      client.emit('item/completed', {
        threadId: FORKED,
        turnId: TURN,
        item: { type: 'agentMessage', id: 'msg_1', text: 'forked', phase: 'final_answer' },
      });
      client.emit('turn/completed', { threadId: FORKED, turn: { id: TURN, status: 'completed', error: null } });
    }

    it('forkSession+resume rides thread/fork → onSessionInit(new id) → turn/start on the new thread with model re-assert', async () => {
      const client = new FakeCodexClient();
      // Fork response: NEW thread id, source turns copied, model = config-default
      // re-read (the measured caveat — NOT the source's runtime override).
      client.script.set('thread/fork', {
        thread: { id: FORKED, turns: [{ id: 'copied-turn' }], path: 'C:\\u\\.codex\\sessions\\2026\\07\\16\\rollout-x.jsonl' },
        model: 'gpt-5.3-codex',
      });
      const engine = makeEngine(client);
      const inits: string[] = [];
      client.afterRequest = (method) => {
        if (method === 'turn/start') playForkedTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks(
        'continue from here',
        { onSessionInit: (sid) => inits.push(sid) },
        { resume: THREAD, forkSession: true, model: 'gpt-5.4' }
      );

      // thread/fork bound with the source threadId + cwd/policies + persistExtendedHistory,
      // without the whole-thread echo
      const fork = client.requests.find((r) => r.method === 'thread/fork');
      expect(fork?.params).toMatchObject({
        threadId: THREAD,
        cwd: 'D:\\work',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
        persistExtendedHistory: true,
        excludeTurns: true,
      });
      // fork path — never resume/start
      expect(client.requests.some((r) => r.method === 'thread/resume')).toBe(false);
      expect(client.requests.some((r) => r.method === 'thread/start')).toBe(false);
      // rekey machinery fired with the NEW thread id
      expect(inits).toEqual([FORKED]);
      // per-turn model re-assert wins over the fork's config-default re-read
      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({ threadId: FORKED, model: 'gpt-5.4' });
      expect(response.sessionId).toBe(FORKED);
      expect(response.content).toBe('forked');
    });

    it('fails clearly when thread/fork returns no NEW thread id', async () => {
      const client = new FakeCodexClient();
      client.script.set('thread/fork', { thread: { id: THREAD }, model: 'gpt-5.3-codex' }); // same id — not a fork
      const engine = makeEngine(client);

      await expect(
        engine.sendMessageWithCallbacks('x', {}, { resume: THREAD, forkSession: true })
      ).rejects.toThrow(/no new thread id/i);
      expect(client.shutdownCalled).toBe(true);
    });

    it('fork without an explicit model omits model from turn/start (config-default path)', async () => {
      const client = new FakeCodexClient();
      client.script.set('thread/fork', { thread: { id: FORKED, turns: [] }, model: 'gpt-5.3-codex' });
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playForkedTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('x', {}, { resume: THREAD, forkSession: true });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).not.toHaveProperty('model');
      // effectiveModel falls back to the fork response's config-default echo
      expect(response.usage?.model ?? 'gpt-5.3-codex').toBe('gpt-5.3-codex');
    });

    it('re-asserts codexEffort on the forked thread turn/start (BS-13)', async () => {
      const client = new FakeCodexClient();
      client.script.set('thread/fork', { thread: { id: FORKED, turns: [] }, model: 'gpt-5.3-codex' });
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playForkedTurn(client);
      };

      await engine.sendMessageWithCallbacks('x', {}, { resume: THREAD, forkSession: true, codexEffort: 'medium' });

      // fork re-reads config defaults ([observed]) — the per-turn re-assert is
      // what makes the forked turn run the explicit level
      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({ threadId: FORKED, effort: 'medium' });
      const fork = client.requests.find((r) => r.method === 'thread/fork');
      expect(fork?.params).not.toHaveProperty('effort');
    });

    it('sends serviceTierForTurn on the forked thread turn/start (BS-31)', async () => {
      const client = new FakeCodexClient();
      client.script.set('thread/fork', { thread: { id: FORKED, turns: [] }, model: 'gpt-5.3-codex' });
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playForkedTurn(client);
      };

      await engine.sendMessageWithCallbacks('x', {}, { resume: THREAD, forkSession: true, codexServiceTier: 'priority' });

      const turnStart = client.requests.find((r) => r.method === 'turn/start');
      expect(turnStart?.params).toMatchObject({ threadId: FORKED, serviceTierForTurn: 'priority' });
      expect(client.requests.find((r) => r.method === 'thread/fork')?.params).not.toHaveProperty('serviceTier');
    });

    it('forkSession WITHOUT resume falls through to a plain new thread (defensive)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('x', {}, { forkSession: true });

      expect(client.requests.some((r) => r.method === 'thread/fork')).toBe(false);
      expect(client.requests.some((r) => r.method === 'thread/start')).toBe(true);
    });
  });

  describe('approval bridge (Task 5.3)', () => {
    it('answers accept when canUseTool allows, cancel when it denies (itemId == call_id correlation)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const decisions: Array<'allow' | 'deny'> = ['allow', 'deny'];
      const seenToolCalls: Array<{ name: string; input: Record<string, unknown>; toolUseID?: string }> = [];
      const canUseTool = vi.fn(async (name: string, input: Record<string, unknown>, opts?: { toolUseID?: string }) => {
        seenToolCalls.push({ name, input, toolUseID: opts?.toolUseID });
        const d = decisions.shift();
        return d === 'allow'
          ? ({ behavior: 'allow', updatedInput: input } as const)
          : ({ behavior: 'deny', message: 'no' } as const);
      });

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
        const handled1 = client.emitServerRequest({
          id: 0,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: THREAD, turnId: TURN, itemId: 'call_A', command: 'echo hi', cwd: 'D:\\work' },
        });
        const handled2 = client.emitServerRequest({
          id: 1,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: THREAD, turnId: TURN, itemId: 'call_B', command: 'rm -rf x', cwd: 'D:\\work' },
        });
        expect(handled1).toBe(true);
        expect(handled2).toBe(true);
        // Let the async bridge answer before the turn ends
        setTimeout(() => playHappyTurn(client), 5);
      };

      await engine.sendMessageWithCallbacks('do work', {}, {}, canUseTool as never);

      expect(seenToolCalls).toEqual([
        { name: 'command_execution', input: { command: 'echo hi', cwd: 'D:\\work' }, toolUseID: 'call_A' },
        { name: 'command_execution', input: { command: 'rm -rf x', cwd: 'D:\\work' }, toolUseID: 'call_B' },
      ]);
      expect(client.responses).toEqual(
        expect.arrayContaining([
          { id: 0, result: { decision: 'accept' } },
          { id: 1, result: { decision: 'cancel' } },
        ])
      );
    });

    it('feeds the fileChange approval from the cached item/started changes (request carries no patch — 41.4 [observed])', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const seenToolCalls: Array<{ name: string; input: Record<string, unknown>; toolUseID?: string }> = [];
      const canUseTool = vi.fn(async (name: string, input: Record<string, unknown>, opts?: { toolUseID?: string }) => {
        seenToolCalls.push({ name, input, toolUseID: opts?.toolUseID });
        return { behavior: 'allow', updatedInput: input } as const;
      });
      const changes = [
        { path: 'D:\\work\\probe-fc.txt', kind: { type: 'add' }, diff: 'PROBE_FILE_CHANGE_41_4\n' },
      ];

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
        // Live-measured ordering: item/started (carrying changes) PRECEDES the approval
        client.emit('item/started', {
          threadId: THREAD,
          turnId: TURN,
          item: { type: 'fileChange', id: 'call_FC', status: 'inProgress', changes },
        });
        // Live-measured request params: NO patch content, itemId is the join key
        client.emitServerRequest({
          id: 7,
          method: 'item/fileChange/requestApproval',
          params: { threadId: THREAD, turnId: TURN, itemId: 'call_FC', reason: null, grantRoot: null },
        });
        setTimeout(() => playHappyTurn(client), 5);
      };

      await engine.sendMessageWithCallbacks('edit the file', {}, {}, canUseTool as never);

      expect(seenToolCalls).toEqual([
        { name: 'file_change', input: { changes }, toolUseID: 'call_FC' },
      ]);
      expect(client.responses).toEqual(expect.arrayContaining([{ id: 7, result: { decision: 'accept' } }]));
    });

    it('denies when no canUseTool channel is provided (never silently executes)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emitServerRequest({
          id: 3,
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'call_C', command: 'echo', cwd: 'D:\\w' },
        });
        setTimeout(() => playHappyTurn(client), 5);
      };

      await engine.sendMessageWithCallbacks('x', {}, {});
      expect(client.responses).toEqual(expect.arrayContaining([{ id: 3, result: { decision: 'cancel' } }]));
    });

    it('bridges requestUserInput through AskUserQuestion and maps answers back to question ids', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const seen: Array<{ name: string; input: Record<string, unknown>; toolUseID?: string }> = [];
      const canUseTool = vi.fn(async (name: string, input: Record<string, unknown>, opts?: { toolUseID?: string }) => {
        seen.push({ name, input, toolUseID: opts?.toolUseID });
        return {
          behavior: 'allow',
          updatedInput: { ...input, answers: { 'Which one?': 'B', 'What name?': ['x', 'y'] } },
        } as const;
      });

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emitServerRequest({
          id: 4,
          method: 'item/tool/requestUserInput',
          params: {
            threadId: THREAD,
            turnId: TURN,
            itemId: 'q_item',
            isBlocking: true,
            questions: [
              { id: 'q1', header: 'Choice', question: 'Which one?', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
              { id: 'q2', header: 'Name', question: 'What name?', options: null },
            ],
          },
        });
        setTimeout(() => playHappyTurn(client), 5);
      };

      await engine.sendMessageWithCallbacks('x', {}, {}, canUseTool as never);

      expect(seen).toEqual([
        {
          name: 'AskUserQuestion',
          toolUseID: 'q_item',
          input: {
            questions: [
              { question: 'Which one?', header: 'Choice', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false },
              { question: 'What name?', header: 'Name', options: [], multiSelect: false },
            ],
          },
        },
      ]);
      expect(client.responses).toEqual(
        expect.arrayContaining([{ id: 4, result: { answers: { q1: { answers: ['B'] }, q2: { answers: ['x', 'y'] } } } }])
      );
    });

    it('answers requestUserInput with empty answers when no canUseTool channel exists (never hangs)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emitServerRequest({
          id: 5,
          method: 'item/tool/requestUserInput',
          params: { itemId: 'q_item', questions: [{ id: 'q1', header: 'h', question: 'Q?' }] },
        });
        setTimeout(() => playHappyTurn(client), 5);
      };

      await engine.sendMessageWithCallbacks('x', {}, {});
      expect(client.responses).toEqual(expect.arrayContaining([{ id: 5, result: { answers: { q1: { answers: [] } } } }]));
    });

    describe('async questions (request_user_input_async)', () => {
      const questions = [{ title: 'Which color?', options: ['Red', 'Blue'] }];
      // [observed] 0.159.3: the question rides ONLY this item — no deltas, no tool item
      const emitQuestion = (client: FakeCodexClient) =>
        client.emit('item/completed', {
          threadId: THREAD,
          turnId: TURN,
          item: { type: 'agentMessage', id: 'call_Q', text: 'Which color?\n- Red\n- Blue', phase: 'final_answer', delivery: 'async', questions },
        });
      const emitAnswerText = (client: FakeCodexClient, id: string, text: string) =>
        client.emit('item/completed', { threadId: THREAD, turnId: TURN, item: { type: 'agentMessage', id, text, phase: 'final_answer' } });
      const completeTurn = (client: FakeCodexClient) =>
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      const allow = (answers: Record<string, string>) => ({ behavior: 'allow', updatedInput: { answers } }) as const;

      it('parks the question on the AskUserQuestion seam and holds the turn until the pick, sent as the next Codex turn', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const seen: Array<{ name: string; input: Record<string, unknown>; toolUseID?: string }> = [];
        let answer!: (r: unknown) => void;
        const canUseTool = vi.fn((name: string, input: Record<string, unknown>, opts?: { toolUseID?: string }) => {
          seen.push({ name, input, toolUseID: opts?.toolUseID });
          return new Promise((r) => { answer = r; });
        });
        let turnStarts = 0;
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          turnStarts++;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          if (turnStarts === 1) {
            emitQuestion(client);
            emitAnswerText(client, 'm1', 'Waiting for your pick.');
            completeTurn(client); // Codex ends its turn; Hammoc must not
            setTimeout(() => answer(allow({ 'Which color?': 'Blue' })), 5);
          } else {
            emitAnswerText(client, 'm2', 'Blue it is.');
            completeTurn(client);
          }
        };

        const onUserInput = vi.fn();
        const res = await engine.sendMessageWithCallbacks('go', { onUserInput }, {}, canUseTool as never);

        // the pick is the user's next message — surfaced once, where it enters the conversation
        expect(onUserInput.mock.calls).toEqual([['Which color? → Blue']]);
        expect(seen).toEqual([{
          name: 'AskUserQuestion',
          toolUseID: 'call_Q',
          input: {
            questions: [{ question: 'Which color?', header: '', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }],
            codexAsync: true,
          },
        }]);
        const starts = client.requests.filter((r) => r.method === 'turn/start');
        expect(starts).toHaveLength(2);
        expect(starts[1].params?.input).toEqual([{ type: 'text', text: 'Which color? → Blue', text_elements: [] }]);
        expect(res.content).toContain('Blue it is.');
        expect(res.content).not.toContain('- Red'); // the question is a card, not answer text
        expect(res.lastMessage).toBe('Blue it is.');
      });

      it('folds a multi-line, padded title into one answer line (the client parses this exact shape)', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const title = '  Approach?\n(A) fast  ';
        const canUseTool = vi.fn(async () => allow({ [title]: 'A' }));
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          client.emit('item/completed', {
            threadId: THREAD,
            turnId: TURN,
            item: { type: 'agentMessage', id: 'call_T', text: title, delivery: 'async', questions: [{ title, options: ['A'] }] },
          });
          setTimeout(() => completeTurn(client), 10);
        };

        await engine.sendMessageWithCallbacks('go', {}, {}, canUseTool as never);
        expect((client.requests.find((r) => r.method === 'turn/steer')?.params?.input as Array<{ text: string }>)[0].text)
          .toBe('Approach? (A) fast → A');
      });

      it('steers the pick into the turn when Codex is still working', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
          setTimeout(() => completeTurn(client), 10);
        };

        const onUserInput = vi.fn();
        await engine.sendMessageWithCallbacks('go', { onUserInput }, {}, canUseTool as never);

        expect(onUserInput.mock.calls).toEqual([['Which color? → Red']]);
        expect(client.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
        expect(client.requests.find((r) => r.method === 'turn/steer')?.params).toEqual({
          threadId: THREAD,
          expectedTurnId: TURN,
          input: [{ type: 'text', text: 'Which color? → Red', text_elements: [] }],
        });
      });

      it('never drops a pick whose steer is rejected because Codex just ended the turn — it becomes the next turn', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        client.script.set('turn/steer', new Error('no active turn')); // Codex already ended it
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        let turnStarts = 0;
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          turnStarts++;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          if (turnStarts === 1) {
            emitQuestion(client);
            setTimeout(() => completeTurn(client), 10); // turn/completed lands AFTER the rejected steer
          } else {
            completeTurn(client);
          }
        };

        const onUserInput = vi.fn();
        const onAnswersUndelivered = vi.fn();
        await engine.sendMessageWithCallbacks('go', { onUserInput, onAnswersUndelivered }, {}, canUseTool as never);

        const starts = client.requests.filter((r) => r.method === 'turn/start');
        expect(starts).toHaveLength(2);
        expect(starts[1].params?.input).toEqual([{ type: 'text', text: 'Which color? → Red', text_elements: [] }]);
        // surfaced once — when it actually became the next turn, not at the rejected steer
        expect(onUserInput.mock.calls).toEqual([['Which color? → Red']]);
        expect(onAnswersUndelivered).not.toHaveBeenCalled();
      });

      // RU-08 v2 #9 (owner decision ②): a turn that ends interrupted (an approval
      // cancel) or failed does not carry a queued answer on — it goes back to the
      // user undelivered, never silently dropped and never sent as a new turn.
      it.each([
        ['interrupted', { id: TURN, status: 'interrupted', error: null }],
        ['failed', { id: TURN, status: 'failed', error: { message: 'boom' } }],
      ])('RU-08 v2 #9: returns a queued answer undelivered when the turn ends %s', async (status, turn) => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        client.script.set('turn/steer', new Error('no active turn')); // Codex already ended it
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
          setTimeout(() => client.emit('turn/completed', { threadId: THREAD, turn }), 10);
        };

        const order: string[] = [];
        const onUserInput = vi.fn();
        const onAnswersUndelivered = vi.fn(() => { order.push('undelivered'); });
        const settled = engine.sendMessageWithCallbacks(
          'go',
          {
            onUserInput,
            onAnswersUndelivered,
            onComplete: () => { order.push('complete'); },
            onError: () => { order.push('error'); },
          },
          {},
          canUseTool as never,
        );
        if (status === 'failed') await expect(settled).rejects.toThrow();
        else await settled;

        expect(onAnswersUndelivered.mock.calls).toEqual([[[{ id: 'call_Q', content: 'Which color? → Red' }]]]);
        // before the turn-end callback, so the client hears it ahead of the turn end
        expect(order).toEqual(['undelivered', status === 'failed' ? 'error' : 'complete']);
        expect(client.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
        expect(onUserInput).not.toHaveBeenCalled();
      });

      it('RU-08 v2 #9: returns a queued answer undelivered when the user stops the turn', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        client.script.set('turn/steer', new Error('no active turn'));
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        const ac = new AbortController();
        client.afterRequest = (method) => {
          if (method === 'turn/interrupt') {
            client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'interrupted', error: null } });
            return;
          }
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
          setTimeout(() => ac.abort(), 10);
        };

        const onAnswersUndelivered = vi.fn();
        await expect(engine.sendMessageWithCallbacks('go', { onAnswersUndelivered }, { abortController: ac }, canUseTool as never))
          .rejects.toMatchObject({ code: SDKErrorCode.ABORTED });
        expect(onAnswersUndelivered.mock.calls).toEqual([[[{ id: 'call_Q', content: 'Which color? → Red' }]]]);
        expect(client.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
      });

      // RU-08 v2 verify2 #9: the other arrival order — turn/completed lands while
      // the answer's turn/steer is still awaiting its response, and the steer is
      // rejected only after the turn ended. The settle waits for the steer, so
      // the late rejection is still handed back to the user.
      const deferSteer = (client: FakeCodexClient) => {
        const steer: { resolve: (v: unknown) => void; reject: (e: Error) => void } = { resolve: () => {}, reject: () => {} };
        client.script.set('turn/steer', new Promise((resolve, reject) => { steer.resolve = resolve; steer.reject = reject; }));
        return steer;
      };

      it.each([
        ['interrupted', { id: TURN, status: 'interrupted', error: null }],
        ['failed', { id: TURN, status: 'failed', error: { message: 'boom' } }],
      ])('RU-08 v2 #9: returns an answer whose steer is rejected after the turn ended %s', async (status, turn) => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const steer = deferSteer(client);
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        client.afterRequest = (method) => {
          if (method === 'turn/steer') {
            client.emit('turn/completed', { threadId: THREAD, turn });
            setTimeout(() => steer.reject(new Error('no active turn')), 5);
            return;
          }
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
        };

        const order: string[] = [];
        const onUserInput = vi.fn();
        const onAnswersUndelivered = vi.fn(() => { order.push('undelivered'); });
        const settled = engine.sendMessageWithCallbacks(
          'go',
          {
            onUserInput,
            onAnswersUndelivered,
            onComplete: () => { order.push('complete'); },
            onError: () => { order.push('error'); },
          },
          {},
          canUseTool as never,
        );
        if (status === 'failed') await expect(settled).rejects.toThrow();
        else await settled;

        expect(onAnswersUndelivered.mock.calls).toEqual([[[{ id: 'call_Q', content: 'Which color? → Red' }]]]);
        expect(order).toEqual(['undelivered', status === 'failed' ? 'error' : 'complete']);
        expect(client.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
        expect(onUserInput).not.toHaveBeenCalled();
      });

      it('RU-08 v2 #9: returns an answer whose steer is rejected after the user stopped the turn', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const steer = deferSteer(client);
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        const ac = new AbortController();
        client.afterRequest = (method) => {
          if (method === 'turn/steer') {
            ac.abort();
            return;
          }
          if (method === 'turn/interrupt') {
            client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'interrupted', error: null } });
            setTimeout(() => steer.reject(new Error('no active turn')), 5);
            return;
          }
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
        };

        const onAnswersUndelivered = vi.fn();
        await expect(engine.sendMessageWithCallbacks('go', { onAnswersUndelivered }, { abortController: ac }, canUseTool as never))
          .rejects.toMatchObject({ code: SDKErrorCode.ABORTED });
        expect(onAnswersUndelivered.mock.calls).toEqual([[[{ id: 'call_Q', content: 'Which color? → Red' }]]]);
      });

      it('RU-08 v2 #9: an answer whose steer Codex accepted as the turn ended counts as delivered, not returned', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const steer = deferSteer(client);
        const canUseTool = vi.fn(async () => allow({ 'Which color?': 'Red' }));
        client.afterRequest = (method) => {
          if (method === 'turn/steer') {
            client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'interrupted', error: null } });
            setTimeout(() => steer.resolve({}), 5);
            return;
          }
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
        };

        const order: string[] = [];
        const onAnswersUndelivered = vi.fn();
        await engine.sendMessageWithCallbacks(
          'go',
          { onAnswersUndelivered, onUserInput: () => { order.push('input'); }, onComplete: () => { order.push('complete'); } },
          {},
          canUseTool as never,
        );
        expect(onAnswersUndelivered).not.toHaveBeenCalled();
        expect(order).toEqual(['input', 'complete']);
      });

      it('releases a held turn without a new Codex turn when the wait is settled with no answer (Stop / stream end)', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        let answer!: (r: unknown) => void;
        const canUseTool = vi.fn(() => new Promise((r) => { answer = r; }));
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
          completeTurn(client);
          // the WS seam settles an abandoned question as "allow" with empty answers
          setTimeout(() => answer(allow({ 'Which color?': '' })), 5);
        };

        const onUserInput = vi.fn();
        await engine.sendMessageWithCallbacks('go', { onUserInput }, {}, canUseTool as never);
        expect(client.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
        expect(onUserInput).not.toHaveBeenCalled();
      });

      it('falls back to plain text when there is no question channel', async () => {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          emitQuestion(client);
          completeTurn(client);
        };

        const res = await engine.sendMessageWithCallbacks('go', {}, {});
        expect(res.content).toContain('Which color?');
      });
    });

    it('leaves unrelated ServerRequests to the transport auto-error (returns false)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      let refreshHandled: boolean | null = null;
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        refreshHandled = client.emitServerRequest({ id: 5, method: 'account/chatgptAuthTokens/refresh', params: {} });
        playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('x', {}, {});
      expect(refreshHandled).toBe(false); // transport answers with a JSON-RPC error
    });
  });

  describe('abort (Task 5.4)', () => {
    it.each([
      ['thread/start', {}],
      ['thread/resume', { resume: THREAD }],
      ['thread/fork', { resume: THREAD, forkSession: true }],
    ] as const)('does not start a turn when stopped during %s', async (bindingMethod, bindingOptions) => {
      const client = new FakeCodexClient();
      client.script.set('thread/fork', { thread: { id: 'forked-thread' }, model: 'gpt-5.4' });
      const abortController = new AbortController();
      const onError = vi.fn();
      const onComplete = vi.fn();
      client.afterRequest = (method) => {
        if (method === bindingMethod) abortController.abort();
      };

      await expect(makeEngine(client).sendMessageWithCallbacks('must not run', { onError, onComplete }, {
        ...bindingOptions,
        abortController,
      })).rejects.toMatchObject({ code: SDKErrorCode.ABORTED });

      expect(client.requests.some((r) => r.method === 'turn/start')).toBe(false);
      expect(onError).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      expect(client.shutdownCalled).toBe(true);
    });

    it('a Stop during a long thread load settles at once and tears the process down (RU-08 v2 #8)', async () => {
      const client = new FakeCodexClient();
      // A huge resume that would answer only after minutes — the real transport
      // rejects it when the process is torn down.
      let rejectLoad!: (e: Error) => void;
      client.script.set('thread/resume', new Promise((_, reject) => { rejectLoad = reject; }));
      const shutdown = client.shutdown.bind(client);
      client.shutdown = async () => {
        rejectLoad(new Error('codex app-server exited before answering thread/resume'));
        return shutdown();
      };
      const abortController = new AbortController();
      const onError = vi.fn();
      client.afterRequest = (method) => {
        if (method === 'thread/resume') abortController.abort();
      };

      await expect(makeEngine(client).sendMessageWithCallbacks('must not run', { onError }, {
        resume: THREAD,
        abortController,
      })).rejects.toMatchObject({ code: SDKErrorCode.ABORTED });

      expect(client.shutdownCalled).toBe(true);
      expect(client.requests.some((r) => r.method === 'turn/start')).toBe(false);
      expect(onError).not.toHaveBeenCalled();
    });

    it('does not start a turn when session initialization triggers Stop', async () => {
      const client = new FakeCodexClient();
      const abortController = new AbortController();
      const onError = vi.fn();

      await expect(makeEngine(client).sendMessageWithCallbacks('must not run', {
        onSessionInit: () => abortController.abort(),
        onError,
      }, { abortController })).rejects.toMatchObject({ code: SDKErrorCode.ABORTED });

      expect(client.requests.some((r) => r.method === 'turn/start')).toBe(false);
      expect(onError).not.toHaveBeenCalled();
      expect(client.shutdownCalled).toBe(true);
    });

    it('signal → turn/interrupt → interrupted status → rejects ABORTED without onError', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const abortController = new AbortController();
      const onError = vi.fn();

      client.afterRequest = (method) => {
        if (method === 'turn/start') {
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
          client.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'm', delta: 'a' });
          abortController.abort();
        }
        if (method === 'turn/interrupt') {
          // The status transition is the signal, not the ack (empty {})
          client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'interrupted' } });
        }
      };

      await expect(
        engine.sendMessageWithCallbacks('long task', { onError }, { abortController })
      ).rejects.toMatchObject({ code: SDKErrorCode.ABORTED });

      expect(client.requests.some((r) => r.method === 'turn/interrupt')).toBe(true);
      const interrupt = client.requests.find((r) => r.method === 'turn/interrupt');
      expect(interrupt?.params).toEqual({ threadId: THREAD, turnId: TURN });
      // Abort is caller-initiated — no onError (CLI-engine contract parity)
      expect(onError).not.toHaveBeenCalled();
      expect(client.shutdownCalled).toBe(true);
    });

    it('treats an upstream interrupted turn WITHOUT a local abort as a clean partial completion (approval deny-cancel)', async () => {
      // The v2 approval channel's only negative decision is "cancel", which
      // cancels the whole turn — live-observed. Deny must not paint an error.
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onError = vi.fn();
      let completed: ChatResponse | null = null;

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
        client.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'm', delta: 'partial answer' });
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'interrupted' } });
      };

      const response = await engine.sendMessageWithCallbacks(
        'run something the user will deny',
        { onError, onComplete: (r) => (completed = r) },
        {}
      );

      expect(response.isError).toBe(false);
      expect(response.content).toBe('partial answer'); // accumulated deltas
      expect(onError).not.toHaveBeenCalled();
      expect(completed).toEqual(response);
    });

    it('rejects immediately when already aborted before spawn', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const abortController = new AbortController();
      abortController.abort();

      await expect(
        engine.sendMessageWithCallbacks('x', {}, { abortController })
      ).rejects.toMatchObject({ code: SDKErrorCode.ABORTED });
      expect(client.started).toBe(false);
    });
  });

  describe('errors (Task 5.5)', () => {
    it('terminal error notification (willRetry:false) fails the turn with the double-decoded message', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onError = vi.fn();

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
        client.emit('error', {
          error: {
            message: '{"detail":"The \'gpt-5.3-codex\' model is not supported when using Codex with a ChatGPT account."}',
            codexErrorInfo: 'other',
            additionalDetails: null,
          },
          willRetry: false,
          threadId: THREAD,
          turnId: TURN,
        });
      };

      await expect(engine.sendMessageWithCallbacks('x', { onError }, {})).rejects.toMatchObject({
        code: SDKErrorCode.INVALID_REQUEST,
        message: "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.",
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(client.shutdownCalled).toBe(true);
    });

    it('a spawned agent\'s terminal error does not end the parent turn', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onError = vi.fn();
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
        client.emit('error', {
          error: { message: 'Selected model is at capacity. Please try a different model.', codexErrorInfo: 'serverOverloaded' },
          willRetry: false,
          threadId: 'subagent-thread',
          turnId: 'subagent-turn',
        });
        playHappyTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('x', { onError }, {});
      expect(response.isError).toBe(false);
      expect(onError).not.toHaveBeenCalled();
    });

    it('transient error (willRetry:true) does not fail the turn', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('error', {
          error: { message: 'stream disconnected', codexErrorInfo: 'other' },
          willRetry: true,
          threadId: THREAD,
          turnId: TURN,
        });
        playHappyTurn(client);
      };

      const response = await engine.sendMessageWithCallbacks('x', {}, {});
      expect(response.isError).toBe(false);
    });

    describe('sub-agent limit and question mode (app-server -c overrides)', () => {
      async function runWithLimit(
        resolveMaxAgentThreads: (cwd: string) => Promise<number | undefined>,
        resolveAsyncQuestions: () => Promise<boolean> = async () => false,
        resolveWindowsSandboxOverride: (cwd: string | undefined) => Promise<string | undefined> = async () => undefined,
      ) {
        const client = new FakeCodexClient();
        const clientFactory = vi.fn(() => client);
        const engine = new CodexChatEngine(
          { workingDirectory: 'D:\\work' },
          {
            clientFactory,
            resolveBinary: () => 'C:\\npm\\codex.cmd',
            resolveMaxAgentThreads,
            resolveAsyncQuestions,
            resolveWindowsSandboxOverride,
            resolveSessionStartContext: async () => null,
            resolveBundledSkillDirs: async () => [],
          },
        );
        client.afterRequest = (method) => {
          if (method === 'turn/start') playHappyTurn(client);
        };
        const response = await engine.sendMessageWithCallbacks('x', {}, {});
        return { response, opts: clientFactory.mock.calls[0][0] };
      }

      it('passes the resolved limit as a config override on the spawn', async () => {
        const resolve = vi.fn(async () => 5);
        const { response, opts } = await runWithLimit(resolve);
        expect(resolve).toHaveBeenCalledWith('D:\\work');
        expect(opts.configOverrides).toEqual(['agents.max_concurrent_threads_per_session=5', ...WAIT_FOR_ANSWERS]);
        expect(response.isError).toBe(false);
      });

      it('passes no limit override when the limit is unset', async () => {
        const { opts } = await runWithLimit(async () => undefined);
        expect(opts.configOverrides).toEqual(WAIT_FOR_ANSWERS);
      });

      it('a settings read failure falls back to codex config instead of failing the turn', async () => {
        const { response, opts } = await runWithLimit(async () => { throw new Error('EACCES'); });
        expect(opts.configOverrides).toEqual(WAIT_FOR_ANSWERS);
        expect(response.isError).toBe(false);
      });

      it('async questions leave the blocking-question feature off', async () => {
        const { opts } = await runWithLimit(async () => 5, async () => true);
        expect(opts.configOverrides).toEqual(['agents.max_concurrent_threads_per_session=5']);
      });

      it('names the Windows sandbox on the spawn when the resolver gives one, for the working folder', async () => {
        const resolve = vi.fn(async () => 'windows.sandbox="unelevated"');
        const { opts } = await runWithLimit(async () => undefined, async () => false, resolve);
        expect(resolve).toHaveBeenCalledWith('D:\\work');
        expect(opts.configOverrides).toEqual([...WAIT_FOR_ANSWERS, 'windows.sandbox="unelevated"']);
      });

      it('a Windows sandbox read failure names none instead of failing the turn', async () => {
        const { response, opts } = await runWithLimit(async () => undefined, async () => false, async () => { throw new Error('spawn'); });
        expect(opts.configOverrides).toEqual(WAIT_FOR_ANSWERS);
        expect(response.isError).toBe(false);
      });

      it('an unreadable question mode keeps questions waiting for their answer', async () => {
        const { response, opts } = await runWithLimit(async () => undefined, async () => { throw new Error('EACCES'); });
        expect(opts.configOverrides).toEqual(WAIT_FOR_ANSWERS);
        expect(response.isError).toBe(false);
      });
    });

    it('throws SERVICE_UNAVAILABLE when the codex binary is not resolvable', async () => {
      const client = new FakeCodexClient();
      const engine = new CodexChatEngine(
        { workingDirectory: 'D:\\work' },
        { clientFactory: () => client, resolveBinary: () => null }
      );
      await expect(engine.sendMessageWithCallbacks('x', {}, {})).rejects.toMatchObject({
        code: SDKErrorCode.SERVICE_UNAVAILABLE,
      });
    });

    it('throws INVALID_REQUEST without a workingDirectory', async () => {
      const engine = new CodexChatEngine({}, { clientFactory: () => new FakeCodexClient(), resolveBinary: () => 'x' });
      await expect(engine.sendMessageWithCallbacks('x', {}, {})).rejects.toBeInstanceOf(SDKError);
    });
  });

  /**
   * Tool-item coverage. The adapter used to translate exactly three item types
   * and drop the rest, so every tool Codex shipped afterwards was invisible —
   * no card, no result, no trace. These cases pin the inverted rule: anything
   * that is not a message/reasoning/lifecycle item opens a card, and each type's
   * outcome is read from the field that actually carries it.
   */
  describe('tool item translation', () => {
    /** Drive one turn and collect the tool traffic it produced. */
    async function runWithItems(items: Array<Record<string, unknown>>) {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const uses: TrackedToolCall[] = [];
      const results: Array<{ id: string; result: ToolResult }> = [];

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        for (const item of items) {
          client.emit('item/started', { threadId: THREAD, turnId: TURN, item: { ...item, status: 'inProgress' } });
          client.emit('item/completed', { threadId: THREAD, turnId: TURN, item });
        }
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };

      await engine.sendMessageWithCallbacks('x', {
        onToolUse: (t) => uses.push(t),
        onToolResult: (id, result) => results.push({ id, result }),
      }, {});
      return { uses, results };
    }

    it('turns an imageGeneration item into a card whose result carries the picture, not its bytes', async () => {
      const { uses, results } = await runWithItems([
        {
          type: 'imageGeneration',
          id: 'call_img1',
          status: 'completed',
          revisedPrompt: 'a flat red circle on white',
          result: FAKE_PNG_BASE64,
          savedPath: 'C:\\Users\\me\\.codex\\generated_images\\t\\call_img1.png',
        },
      ]);

      expect(uses).toHaveLength(1);
      expect(uses[0]).toMatchObject({ id: 'call_img1', name: 'image_generation' });
      // The megabyte of base64 is result-side — it must never ride the card input.
      expect(JSON.stringify(uses[0].input)).not.toContain(FAKE_PNG_BASE64);

      expect(results).toHaveLength(1);
      const result = results[0].result;
      expect(result.success).toBe(true);
      expect(result.images).toEqual([
        { url: '/img/generated-image.png', mimeType: 'image/png', name: 'generated-image.png' },
      ]);
      // Readable text, and still no base64 anywhere near the transcript.
      expect(result.output).toContain('a flat red circle on white');
      expect(result.output).toContain('call_img1.png');
      expect(result.output).not.toContain(FAKE_PNG_BASE64);
    });

    it('gives an MCP call its server/tool/arguments and reads its content blocks', async () => {
      const { uses, results } = await runWithItems([
        {
          type: 'mcpToolCall',
          id: 'call_mcp1',
          status: 'completed',
          server: 'playwright',
          tool: 'browser_snapshot',
          arguments: { ref: 'body' },
          result: {
            content: [
              { type: 'text', text: 'snapshot captured' },
              { type: 'image', data: FAKE_PNG_BASE64, mimeType: 'image/png' },
            ],
          },
        },
      ]);

      expect(uses[0]).toMatchObject({
        name: 'mcp_tool_call',
        input: { server: 'playwright', tool: 'browser_snapshot', arguments: { ref: 'body' } },
      });
      expect(results[0].result.success).toBe(true);
      expect(results[0].result.output).toBe('snapshot captured');
      expect(results[0].result.images).toHaveLength(1);
    });

    it('fails an MCP card when the item carries an error envelope', async () => {
      const { results } = await runWithItems([
        {
          type: 'mcpToolCall',
          id: 'call_mcp2',
          status: 'failed',
          server: 'playwright',
          tool: 'browser_click',
          arguments: {},
          error: { code: -32000, message: 'element not found' },
        },
      ]);
      expect(results[0].result.success).toBe(false);
      expect(results[0].result.error).toContain('element not found');
    });

    // RU-08 v2 #33 — a failure carries `error` only (the other engines'
    // contract). Readers pick `output ?? error`, so an empty `output` on a
    // failure hid the error and the card showed "unknown error".
    describe('failed results carry the cause in error, never an empty output', () => {
      /** Drive one turn whose items complete WITHOUT an item/started first. */
      async function runCompletedOnly(items: Array<Record<string, unknown>>) {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const results: Array<{ id: string; result: ToolResult }> = [];
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          for (const item of items) client.emit('item/completed', { threadId: THREAD, turnId: TURN, item });
          client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
        };
        await engine.sendMessageWithCallbacks('x', { onToolResult: (id, result) => results.push({ id, result }) }, {});
        return results;
      }

      const command = (extra: Record<string, unknown>) => ({
        type: 'commandExecution',
        id: 'call_cmd',
        command: 'sleep 20',
        cwd: 'D:\\work',
        aggregatedOutput: null,
        ...extra,
      });

      it('an interrupted command (no output, no exit code) names the interruption', async () => {
        const [r] = await runCompletedOnly([command({ status: 'failed', exitCode: null })]);
        expect(r.result.success).toBe(false);
        expect(r.result).not.toHaveProperty('output');
        expect(r.result.error).toMatch(/interrupted/);
      });

      it('a silent non-zero exit names its exit code', async () => {
        const [r] = await runCompletedOnly([command({ status: 'failed', exitCode: 1 })]);
        expect(r.result).not.toHaveProperty('output');
        expect(r.result.error).toBe('Exit code: 1');
      });

      // RU-08 v2 #38 — [observed] 0.164.0 records a command Stop cut off as
      // `failed` with `exit_code: -1` and no output: no real exit code.
      it('a command killed with exit code -1 and no output names the interruption, not "Exit code: -1"', async () => {
        const [r] = await runCompletedOnly([command({ status: 'failed', exitCode: -1, aggregatedOutput: '' })]);
        expect(r.result).not.toHaveProperty('output');
        expect(r.result.error).toBe('Ended without output or an exit code — the command was interrupted.');
      });

      it('a declined command says it did not run', async () => {
        const [r] = await runCompletedOnly([command({ status: 'declined', exitCode: null })]);
        expect(r.result).not.toHaveProperty('output');
        expect(r.result.error).toMatch(/Declined/);
      });

      it('a failure with output keeps that output as the error', async () => {
        const [r] = await runCompletedOnly([command({ status: 'failed', exitCode: 2, aggregatedOutput: 'boom\n' })]);
        expect(r.result).not.toHaveProperty('output');
        expect(r.result.error).toBe('boom\n');
      });

      it('a success carries output only', async () => {
        const [r] = await runCompletedOnly([command({ status: 'completed', exitCode: 0, aggregatedOutput: 'ok\n' })]);
        expect(r.result).toEqual({ success: true, output: 'ok\n' });
      });

      it('a fileChange that failed without output gets a readable reason, not an internal name', async () => {
        const [r] = await runCompletedOnly([{ type: 'fileChange', id: 'call_fc', status: 'failed', changes: [] }]);
        expect(r.result.success).toBe(false);
        expect(r.result).not.toHaveProperty('output');
        expect(r.result.error).toBeTruthy();
        expect(r.result.error).not.toContain('fileChange');
      });
    });

    it('reads a dynamic (plugin) tool call from its contentItems', async () => {
      const { uses, results } = await runWithItems([
        {
          type: 'dynamicToolCall',
          id: 'call_dyn1',
          status: 'completed',
          namespace: 'image_gen',
          tool: 'imagegen',
          arguments: { prompt: 'x' },
          success: true,
          contentItems: [
            { type: 'inputImage', imageUrl: `data:image/png;base64,${FAKE_PNG_BASE64}` },
            { type: 'inputText', text: 'saved to disk' },
          ],
        },
      ]);
      expect(uses[0].name).toBe('dynamic_tool_call');
      expect(results[0].result.output).toBe('saved to disk');
      expect(results[0].result.images).toHaveLength(1);
    });

    it('materializes an imageView item from its local path so the preview shows mid-turn', async () => {
      const { uses, results } = await runWithItems([
        { type: 'imageView', id: 'call_iv1', status: 'completed', path: 'D:\\work\\shot.png' },
      ]);
      expect(uses[0]).toMatchObject({ id: 'call_iv1', name: 'image_view' });
      expect(results[0].result.success).toBe(true);
      expect(results[0].result.images).toEqual([
        { url: '/img/shot.png', mimeType: 'image/png', name: 'shot.png' },
      ]);
    });

    it('keeps an imageView card intact when the path cannot be materialized', async () => {
      const { results } = await runWithItems([
        // The mocked sink returns null for non-png paths — the unreadable-file stand-in.
        { type: 'imageView', id: 'call_iv2', status: 'completed', path: 'D:\\work\\gone.bmp' },
      ]);
      expect(results[0].result.success).toBe(true);
      expect(results[0].result.images).toBeUndefined();
    });

    it('opens cards for item types the old allowlist dropped', async () => {
      const { uses } = await runWithItems([
        { type: 'webSearch', id: 'ws1', status: 'completed', query: 'codex app-server schema' },
        { type: 'imageView', id: 'iv1', status: 'completed', path: 'D:\\work\\shot.png' },
        // An item type that does not exist yet: the denylist must let it through
        // generically rather than swallow it.
        { type: 'somethingNewUpstream', id: 'nu1', status: 'completed', detail: 'hi' },
      ]);
      expect(uses.map((u) => u.name)).toEqual(['web_search', 'image_view', 'something_new_upstream']);
      expect(uses[0].input).toMatchObject({ query: 'codex app-server schema' });
    });

    // RU-08 v2 #37 — a web search starts with no query; completion settles it.
    describe('a card input settled only by completion is refreshed before the result', () => {
      async function runStartedThenCompleted(pairs: Array<[Record<string, unknown>, Record<string, unknown>]>) {
        const client = new FakeCodexClient();
        const engine = makeEngine(client);
        const events: Array<[string, string, unknown]> = [];
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          for (const [started, done] of pairs) {
            client.emit('item/started', { threadId: THREAD, turnId: TURN, item: started });
            client.emit('item/completed', { threadId: THREAD, turnId: TURN, item: done });
          }
          client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
        };
        await engine.sendMessageWithCallbacks('x', {
          onToolUse: (t) => events.push(['use', t.id, t.input]),
          onToolInputUpdate: (id, input) => events.push(['input', id, input]),
          onToolResult: (id, result) => events.push(['result', id, result.success]),
        }, {});
        return events;
      }

      it('a web search whose query arrives with completion updates its input once, before its result', async () => {
        const action = { type: 'search', query: 'q', queries: ['q'] };
        const events = await runStartedThenCompleted([[
          { type: 'webSearch', id: 'ws1', status: 'inProgress', query: '', action: null },
          { type: 'webSearch', id: 'ws1', status: 'completed', query: 'q', action },
        ]]);
        expect(events).toEqual([
          ['use', 'ws1', { query: '' }],
          ['input', 'ws1', { query: 'q', action }],
          ['result', 'ws1', true],
        ]);
      });

      it('items whose request side does not change send no update — the image prompt stays in the result body', async () => {
        const events = await runStartedThenCompleted([
          [
            { type: 'commandExecution', id: 'c1', status: 'inProgress', command: 'ls', cwd: 'D:\\work', aggregatedOutput: null, exitCode: null },
            { type: 'commandExecution', id: 'c1', status: 'completed', command: 'ls', cwd: 'D:\\work', aggregatedOutput: 'a', exitCode: 0, durationMs: 12 },
          ],
          [
            { type: 'imageGeneration', id: 'ig1', status: 'inProgress', revisedPrompt: null, result: '' },
            { type: 'imageGeneration', id: 'ig1', status: 'completed', revisedPrompt: 'a red circle', result: '', savedPath: 'D:\\out.png' },
          ],
        ]);
        expect(events.filter(([kind]) => kind === 'input')).toEqual([]);
      });
    });

    it('never opens a card for message, reasoning or lifecycle items', async () => {
      const { uses, results } = await runWithItems([
        { type: 'reasoning', id: 'r1', status: 'completed', summary: [] },
        { type: 'plan', id: 'p1', status: 'completed', text: 'step 1' },
        { type: 'contextCompaction', id: 'c1', status: 'completed' },
        { type: 'userMessage', id: 'u1', status: 'completed', content: [] },
      ]);
      expect(uses).toEqual([]);
      expect(results).toEqual([]);
    });

    it('surfaces an automatic contextCompaction as a begin signal and an auto boundary at its end (no card)', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const uses: TrackedToolCall[] = [];
      const compacts: unknown[] = [];

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        client.emit('item/started', { threadId: THREAD, turnId: TURN, item: { type: 'contextCompaction', id: 'c1', status: 'inProgress' } });
        client.emit('item/completed', { threadId: THREAD, turnId: TURN, item: { type: 'contextCompaction', id: 'c1', status: 'completed' } });
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };

      await engine.sendMessageWithCallbacks('x', {
        onToolUse: (t) => uses.push(t),
        onCompact: (m) => compacts.push(m),
      }, {});

      // Begin signal (phase 'start', no token counts), then the end as an auto boundary —
      // the screen must learn the compaction finished (RU-03.2.1 v2 verify45 신규-A).
      // Never a tool card.
      expect(compacts).toEqual([
        { trigger: 'auto', preTokens: 0, phase: 'start' },
        { trigger: 'auto', preTokens: 0 },
      ]);
      expect(uses).toEqual([]);
    });

    it('still opens a card when an item only ever reports item/completed', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const uses: TrackedToolCall[] = [];
      const results: Array<{ id: string; result: ToolResult }> = [];

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        client.emit('item/completed', {
          threadId: THREAD,
          turnId: TURN,
          item: { type: 'webSearch', id: 'ws_only', status: 'completed', query: 'q' },
        });
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };

      await engine.sendMessageWithCallbacks('x', {
        onToolUse: (t) => uses.push(t),
        onToolResult: (id, result) => results.push({ id, result }),
      }, {});

      // A result bound to an id that never opened a card lands on nothing.
      expect(uses.map((u) => u.id)).toEqual(['ws_only']);
      expect(results.map((r) => r.id)).toEqual(['ws_only']);
    });
  });

  describe('manual compaction (the context gauge sends /compact)', () => {
    const COMPACT_TURN = '01a12a62-daca-7623-92d7-d026898f4520';
    /** The live 0.159.3 sequence after thread/compact/start (probe 2026-10-11). */
    function playCompaction(client: FakeCodexClient) {
      client.emit('turn/started', { threadId: THREAD, turn: { id: COMPACT_TURN, status: 'inProgress' } });
      client.emit('item/started', { threadId: THREAD, turnId: COMPACT_TURN, item: { type: 'contextCompaction', id: 'cc1' } });
      client.emit('thread/tokenUsage/updated', {
        threadId: THREAD,
        turnId: COMPACT_TURN,
        tokenUsage: { total: { totalTokens: 15985, inputTokens: 15980, cachedInputTokens: 13312, outputTokens: 5 }, modelContextWindow: 258400 },
      });
      client.emit('item/completed', { threadId: THREAD, turnId: COMPACT_TURN, item: { type: 'contextCompaction', id: 'cc1' } });
      client.emit('turn/completed', { threadId: THREAD, turn: { id: COMPACT_TURN, status: 'completed', error: null } });
    }

    it('runs thread/compact/start on the resumed thread instead of a model turn', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const compacts: unknown[] = [];
      const onAssistantUsage = vi.fn();
      const onContextEstimate = vi.fn();
      client.afterRequest = (method) => {
        if (method === 'thread/compact/start') playCompaction(client);
      };

      const response = await engine.sendMessageWithCallbacks(
        '/compact',
        { onCompact: (m) => compacts.push(m), onAssistantUsage, onContextEstimate },
        { resume: THREAD, attachedImagePaths: ['D:\\work\\shot.png'] },
      );

      expect(client.requests.map((r) => r.method)).toContain('thread/compact/start');
      expect(client.requests.find((r) => r.method === 'thread/compact/start')?.params).toEqual({ threadId: THREAD });
      expect(client.requests.some((r) => r.method === 'turn/start')).toBe(false);
      // Begin, then the manual boundary the client zeroes the ring on.
      expect(compacts).toEqual([
        { trigger: 'manual', preTokens: 0, phase: 'start' },
        { trigger: 'manual', preTokens: 0 },
      ]);
      // The report during a compaction is the context it compacted away.
      expect(onAssistantUsage).not.toHaveBeenCalled();
      expect(onContextEstimate).not.toHaveBeenCalled();
      expect(response).toMatchObject({ sessionId: THREAD, content: '', isError: false });
      expect(response.usage).toBeUndefined();
      expect(client.shutdownCalled).toBe(true);
    });

    it('Stop reaches the compaction turn through turn/interrupt', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const abortController = new AbortController();
      client.afterRequest = (method) => {
        if (method === 'thread/compact/start') {
          client.emit('turn/started', { threadId: THREAD, turn: { id: COMPACT_TURN, status: 'inProgress' } });
          abortController.abort();
        }
        if (method === 'turn/interrupt') {
          client.emit('turn/completed', { threadId: THREAD, turn: { id: COMPACT_TURN, status: 'interrupted' } });
        }
      };

      await expect(
        engine.sendMessageWithCallbacks('/compact', {}, { resume: THREAD, abortController }),
      ).rejects.toMatchObject({ code: SDKErrorCode.ABORTED });
      expect(client.requests.find((r) => r.method === 'turn/interrupt')?.params).toEqual({ threadId: THREAD, turnId: COMPACT_TURN });
    });

    it('a new session has nothing to compact — /compact goes to the model as text', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      client.afterRequest = (method) => {
        if (method === 'turn/start') playHappyTurn(client);
      };

      await engine.sendMessageWithCallbacks('/compact', {}, {});

      expect(client.requests.some((r) => r.method === 'thread/compact/start')).toBe(false);
      expect(client.requests.find((r) => r.method === 'turn/start')?.params?.input).toEqual([
        { type: 'text', text: '/compact', text_elements: [] },
      ]);
    });
  });

  describe('mid-turn app-server death (dual turn boundary, second gate)', () => {
    it('fails the turn the moment the process exits before turn/completed', async () => {
      // Production 2026-09-07: the app-server died mid-turn, the notification
      // stream just went silent, and nothing settled the turn — the browser's
      // 5-minute inactivity timeout was the only reaper ([STOP] liveness=absent).
      // The waitForExit gate must surface the death immediately instead.
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onError = vi.fn();

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        client.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'msg_1', delta: 'Hell' });
        client.emitExit(1, null); // process dies with the turn still open
      };

      await expect(
        engine.sendMessageWithCallbacks('hi', { onError }, { model: 'gpt-5.4' })
      ).rejects.toThrow(/exited mid-turn \(code=1\)/);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('a post-completion exit stays silent — exit is the normal end of every turn', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onError = vi.fn();
      let completed: ChatResponse | null = null;

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        playHappyTurn(client);
        client.emitExit(0, null); // the finally's shutdown teardown
      };

      const response = await engine.sendMessageWithCallbacks(
        'hi',
        { onError, onComplete: (r) => (completed = r) },
        {}
      );
      expect(response.isError).toBe(false);
      expect(onError).not.toHaveBeenCalled();
      expect(completed).not.toBeNull();
    });

    it('an exit during an interrupt settles as an abort, not an engine error', async () => {
      const client = new FakeCodexClient();
      const engine = makeEngine(client);
      const onError = vi.fn();
      const ac = new AbortController();

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        ac.abort(); // Stop pressed → engine sends turn/interrupt
        client.emitExit(0, null); // process dies before the "interrupted" turn/completed arrives
      };

      await expect(
        engine.sendMessageWithCallbacks('hi', { onError }, { abortController: ac })
      ).rejects.toThrow('Operation cancelled.');
      // Aborts settle WITHOUT onError — the caller's catch owns the UX.
      expect(onError).not.toHaveBeenCalled();
    });

    // RU-08 v2 #51 — [observed] 0.164.0 writes a shell call into the rollout before
    // the command starts, but sends its item/started ~0.15s after (a short command:
    // after it ends). A death in that gap must still count the call as a tool start,
    // before the failure, or the engine fallback / queue resend runs the message twice.
    describe('a death after the rollout recorded a tool call the live stream had not reported (RU-08 v2 #51)', () => {
      const PREV_TURN = '019f5a56-0000-7000-8000-000000000001';
      const dirs: string[] = [];
      afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
      });

      const rolloutLine = (type: string, payload: Record<string, unknown>) =>
        `${JSON.stringify({ timestamp: '2026-12-10T00:00:00.000Z', type, payload })}\n`;
      const callLine = (callId: string, turn: string | null, cmd = 'git push') =>
        rolloutLine('response_item', {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd }),
          call_id: callId,
          ...(turn ? { internal_chat_message_metadata_passthrough: { turn_id: turn } } : {}),
        });
      const taskStarted = (turn: string) => rolloutLine('event_msg', { type: 'task_started', turn_id: turn });

      /** A rollout holding an earlier turn's call (a resumed thread), bound through `thread.path`. */
      function setup(opts: { binding?: 'thread/start' | 'thread/resume' } = {}) {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'ru08-51-'));
        dirs.push(dir);
        const file = path.join(dir, 'rollout.jsonl');
        writeFileSync(
          file,
          rolloutLine('session_meta', { id: THREAD }) + taskStarted(PREV_TURN) + callLine('call_prev', PREV_TURN, 'ls'),
        );
        const client = new FakeCodexClient();
        const binding = opts.binding ?? 'thread/resume';
        client.script.set(binding, { thread: { id: THREAD, path: file, turns: [] }, model: 'gpt-5.4', cwd: 'D:\\work' });
        const order: string[] = [];
        const toolUses: TrackedToolCall[] = [];
        const onToolUse = vi.fn((tool: TrackedToolCall) => {
          order.push(`tool:${tool.id}`);
          toolUses.push(tool);
        });
        const onError = vi.fn(() => order.push('error'));
        const resolveRolloutPath = vi.fn(async () => null);
        const engine = makeEngine(client, { resolveRolloutPath });
        const options = binding === 'thread/resume' ? { resume: THREAD } : {};
        return { file, client, engine, order, toolUses, onToolUse, onError, resolveRolloutPath, options };
      }

      it('announces the recorded call (id = call id, the restore\'s card) before the failure', async () => {
        const t = setup();
        t.client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          t.client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          appendFileSync(t.file, taskStarted(TURN) + callLine('call_now', TURN));
          t.client.emitExit(null, 'SIGKILL'); // dies before item/started
        };

        await expect(
          t.engine.sendMessageWithCallbacks('commit and push', { onToolUse: t.onToolUse, onError: t.onError }, t.options),
        ).rejects.toThrow(/exited mid-turn/);
        expect(t.order).toEqual(['tool:call_now', 'error']);
        expect(t.toolUses[0]).toMatchObject({ id: 'call_now', name: 'shell_command', input: { command: 'git push' }, status: 'pending' });
      });

      it('an earlier turn\'s call alone is not this turn\'s — the failure only', async () => {
        const t = setup();
        t.client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          t.client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          appendFileSync(t.file, taskStarted(TURN));
          t.client.emitExit(null, 'SIGKILL'); // dies before the model answered
        };

        await expect(
          t.engine.sendMessageWithCallbacks('hi', { onToolUse: t.onToolUse, onError: t.onError }, t.options),
        ).rejects.toThrow(/exited mid-turn/);
        expect(t.onToolUse).not.toHaveBeenCalled();
        expect(t.onError).toHaveBeenCalledTimes(1);
      });

      it('a call whose card item/started already opened is not announced again', async () => {
        const t = setup();
        t.client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          t.client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          appendFileSync(t.file, taskStarted(TURN) + callLine('call_now', TURN));
          t.client.emit('item/started', {
            threadId: THREAD,
            turnId: TURN,
            item: { type: 'commandExecution', id: 'call_now', command: 'git push', status: 'inProgress' },
          });
          t.client.emitExit(null, 'SIGKILL');
        };

        await expect(
          t.engine.sendMessageWithCallbacks('hi', { onToolUse: t.onToolUse, onError: t.onError }, t.options),
        ).rejects.toThrow(/exited mid-turn/);
        expect(t.order).toEqual(['tool:call_now', 'error']);
      });

      it('a turn whose id never arrived counts every call recorded after its start', async () => {
        const t = setup({ binding: 'thread/start' });
        t.client.script.set('turn/start', {}); // no turn id in the answer, no turn/started
        t.client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          appendFileSync(t.file, taskStarted(TURN) + callLine('call_now', TURN));
          t.client.emitExit(null, 'SIGKILL');
        };

        await expect(
          t.engine.sendMessageWithCallbacks('hi', { onToolUse: t.onToolUse, onError: t.onError }, {}),
        ).rejects.toThrow(/exited mid-turn/);
        // The earlier call sits before the turn's start offset — only the new one counts.
        expect(t.order).toEqual(['tool:call_now', 'error']);
      });

      it.each([
        ['the rollout is gone after the turn started', (file: string) => unlinkSync(file)],
        ['a line in range is cut off mid-write', (file: string) => appendFileSync(file, '{"timestamp":"2026-12-10T00:00:00.000Z","type":"response_item","payload":{"type":"function_ca')],
      ])('cannot be told when %s — one tool start says the turn may have acted', async (_label, damage) => {
        const t = setup();
        t.client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          t.client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          damage(t.file);
          t.client.emitExit(null, 'SIGKILL');
        };

        await expect(
          t.engine.sendMessageWithCallbacks('hi', { onToolUse: t.onToolUse, onError: t.onError }, t.options),
        ).rejects.toThrow(/exited mid-turn/);
        expect(t.onToolUse).toHaveBeenCalledTimes(1);
        expect(t.toolUses[0]).toMatchObject({ name: 'tool', status: 'pending' });
        expect(t.order[1]).toBe('error');
      });

      it('cannot be told when the rollout is unknown — one tool start', async () => {
        const client = new FakeCodexClient(); // the binding names no path, the lookup finds none
        const engine = makeEngine(client);
        const onToolUse = vi.fn();
        const onError = vi.fn();
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          client.emitExit(null, 'SIGKILL');
        };

        await expect(engine.sendMessageWithCallbacks('hi', { onToolUse, onError }, {})).rejects.toThrow(/exited mid-turn/);
        expect(onToolUse).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
      });

      it('a death before any turn started reads nothing', async () => {
        const t = setup();
        t.client.script.set('thread/resume', new Error('codex app-server exited before answering thread/resume'));
        t.client.afterRequest = (method) => {
          if (method === 'thread/resume') t.client.emitExit(null, 'SIGKILL');
        };

        await expect(
          t.engine.sendMessageWithCallbacks('hi', { onToolUse: t.onToolUse, onError: t.onError }, t.options),
        ).rejects.toThrow();
        expect(t.onToolUse).not.toHaveBeenCalled();
        expect(t.resolveRolloutPath).not.toHaveBeenCalled();
      });

      it('a death after Stop stays an abort', async () => {
        const t = setup();
        const ac = new AbortController();
        t.client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          t.client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          appendFileSync(t.file, taskStarted(TURN) + callLine('call_now', TURN));
          ac.abort();
          t.client.emitExit(0, null);
        };

        await expect(
          t.engine.sendMessageWithCallbacks('hi', { onToolUse: t.onToolUse, onError: t.onError }, { ...t.options, abortController: ac }),
        ).rejects.toThrow('Operation cancelled.');
        expect(t.onToolUse).not.toHaveBeenCalled();
        expect(t.onError).not.toHaveBeenCalled();
      });
    });
  });

  describe('mid-turn steering (ChatEngine.steer)', () => {
    it('rejects between turns — no active turn to steer', async () => {
      const engine = makeEngine(new FakeCodexClient());
      await expect(engine.steer('hey')).rejects.toThrow('no active codex turn');
    });

    it('sends turn/steer against the LIVE turn (expectedTurnId precondition) and tears the delegate down with the turn', async () => {
      const client = new FakeCodexClient();
      client.script.set('turn/steer', {});
      const engine = makeEngine(client);

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        // Steer while the turn is live; only finish the turn after the steer round-trips.
        void engine.steer('use pnpm instead').then(() => {
          client.emit('item/completed', {
            threadId: THREAD,
            turnId: TURN,
            item: { type: 'agentMessage', id: 'msg_1', text: 'ok', phase: 'final_answer' },
          });
          client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
        });
      };

      const response = await engine.sendMessageWithCallbacks('hi', {});
      expect(response.isError).toBe(false);

      const steer = client.requests.find((r) => r.method === 'turn/steer');
      expect(steer?.params).toMatchObject({
        threadId: THREAD,
        expectedTurnId: TURN,
        input: [{ type: 'text', text: 'use pnpm instead' }],
      });

      // Turn over ⇒ the delegate is gone; a late steer rejects instead of
      // reaching a dead process.
      await expect(engine.steer('too late')).rejects.toThrow('no active codex turn');
    });

    it('propagates a turn/steer RPC rejection (protocol precondition failure) to the caller', async () => {
      const client = new FakeCodexClient();
      client.script.set('turn/steer', new Error('active turn not steerable'));
      const engine = makeEngine(client);

      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
        void engine.steer('nudge').then(
          () => { throw new Error('steer should have rejected'); },
          () => {
            client.emit('item/completed', {
              threadId: THREAD,
              turnId: TURN,
              item: { type: 'agentMessage', id: 'msg_1', text: 'ok', phase: 'final_answer' },
            });
            client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
          }
        );
      };

      const response = await engine.sendMessageWithCallbacks('hi', {});
      expect(response.isError).toBe(false);
      expect(client.requests.some((r) => r.method === 'turn/steer')).toBe(true);
    });
  });
  describe('Hammoc provisions (BS-38)', () => {
    const MCP = { url: 'http://127.0.0.1:3000/mcp', token: 'tok-SECRET-bs38' };
    const FORKED = '019f6852-e47e-73a2-a595-547e98cd10ff';

    function autoTurn(client: FakeCodexClient, threadId = THREAD) {
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('turn/started', { threadId, turn: { id: TURN, status: 'inProgress' } });
        client.emit('turn/completed', { threadId, turn: { id: TURN, status: 'completed', error: null } });
      };
    }

    const expectedConfig = {
      'mcp_servers.hammoc': {
        url: MCP.url,
        http_headers: { Authorization: `Bearer ${MCP.token}` },
        required: false,
      },
    };

    it('attaches the Hammoc MCP server to thread/start, thread/resume and thread/fork via the thread config', async () => {
      const cases: Array<{ resume?: string; forkSession?: boolean }> = [{}, { resume: THREAD }, { resume: THREAD, forkSession: true }];
      for (const options of cases) {
        const client = new FakeCodexClient();
        client.script.set('thread/fork', { thread: { id: FORKED, turns: [] } });
        autoTurn(client, options.forkSession ? FORKED : THREAD);
        await makeEngine(client).sendMessageWithCallbacks('x', {}, { ...options, hammocMcp: MCP });
        const method = options.forkSession ? 'thread/fork' : options.resume ? 'thread/resume' : 'thread/start';
        const binding = client.requests.find((r) => r.method === method);
        expect(binding?.params?.config).toEqual(expectedConfig);
        // the clash check precedes the binding
        const order = client.requests.map((r) => r.method);
        expect(order.indexOf('config/read')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('config/read')).toBeLessThan(order.indexOf(method));
      }
    });

    it('sends no config and skips config/read when no hammocMcp binding was issued', async () => {
      const client = new FakeCodexClient();
      autoTurn(client);
      await makeEngine(client).sendMessageWithCallbacks('x', {}, {});
      expect(client.requests.some((r) => r.method === 'config/read')).toBe(false);
      expect(client.requests.find((r) => r.method === 'thread/start')?.params).not.toHaveProperty('config');
    });

    it('steps aside (no config, warning without the token) when the user config already defines mcp_servers.hammoc', async () => {
      const warn = logWarn;
      warn.mockClear();
      try {
        const client = new FakeCodexClient();
        client.script.set('config/read', { config: { mcp_servers: { hammoc: { command: 'node', args: ['x.js'] } } } });
        autoTurn(client);
        const response = await makeEngine(client).sendMessageWithCallbacks('x', {}, { sessionId: 'tmp-1', hammocMcp: MCP });
        expect(response.isError).toBe(false);
        expect(client.requests.find((r) => r.method === 'thread/start')?.params).not.toHaveProperty('config');
        const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(logged).toContain('already defines mcp_servers.hammoc');
        expect(logged).toContain('tmp-1');
        expect(logged).not.toContain(MCP.token);
      } finally {
        warn.mockClear();
      }
    });

    it('still attaches when the user config only has other MCP servers', async () => {
      const client = new FakeCodexClient();
      client.script.set('config/read', { config: { mcp_servers: { other: { command: 'node' } } } });
      autoTurn(client);
      await makeEngine(client).sendMessageWithCallbacks('x', {}, { hammocMcp: MCP });
      expect(client.requests.find((r) => r.method === 'thread/start')?.params?.config).toEqual(expectedConfig);
    });

    it('treats a failed config/read as a clash (safe side) and the turn still runs', async () => {
      const warn = logWarn;
      warn.mockClear();
      try {
        const client = new FakeCodexClient();
        client.script.set('config/read', new Error('boom'));
        autoTurn(client);
        const response = await makeEngine(client).sendMessageWithCallbacks('x', {}, { hammocMcp: MCP });
        expect(response.isError).toBe(false);
        expect(client.requests.find((r) => r.method === 'thread/start')?.params).not.toHaveProperty('config');
        expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('config/read failed');
      } finally {
        warn.mockClear();
      }
    });

    it('logs a failed Hammoc MCP startup without failing the turn', async () => {
      const warn = logWarn;
      warn.mockClear();
      try {
        const client = new FakeCodexClient();
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          client.emit('mcpServer/startupStatus/updated', { threadId: THREAD, name: 'hammoc', status: 'failed', error: 'connection refused' });
          client.emit('mcpServer/startupStatus/updated', { threadId: THREAD, name: 'other', status: 'failed', error: 'nope' });
          client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
        };
        const response = await makeEngine(client).sendMessageWithCallbacks('x', {}, { hammocMcp: MCP });
        expect(response.isError).toBe(false);
        const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(logged).toContain('connection refused');
        expect(logged).not.toContain('nope');
      } finally {
        warn.mockClear();
      }
    });

    it('logs one line per Codex hook run — never the hook output, and the turn is unaffected (BS-40)', async () => {
      logInfo.mockClear();
      const client = new FakeCodexClient();
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('hook/started', { threadId: THREAD, turnId: TURN, run: { eventName: 'postToolUse', source: 'project', status: 'running' } });
        client.emit('hook/completed', {
          threadId: THREAD,
          turnId: TURN,
          run: {
            eventName: 'postToolUse',
            handlerType: 'command',
            source: 'project',
            sourcePath: 'C:\\work\\.codex\\hooks.json',
            status: 'completed',
            durationMs: 196,
            entries: [{ kind: 'context', text: 'HOOK-OUTPUT-SECRET' }],
          },
        });
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };
      const onComplete = vi.fn();
      const response = await makeEngine(client).sendMessageWithCallbacks('x', { onComplete }, {});
      expect(response.isError).toBe(false);
      const lines = logInfo.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('codex hook ran'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('event=postToolUse source=project file=hooks.json status=completed durationMs=196');
      expect(lines[0]).not.toContain('HOOK-OUTPUT-SECRET');
    });

    it('shows each auto-review verdict as an engine notice and logs it without the rationale (BS-44)', async () => {
      logInfo.mockClear();
      const client = new FakeCodexClient();
      // run19 F1a / F2 #3 shapes (codex-cli 0.159.3)
      const review = (status: string, action: Record<string, unknown>, risk: string | null) => ({
        threadId: THREAD, turnId: TURN, startedAtMs: 1791803409826, completedAtMs: 1791803413865,
        reviewId: 'r-1', targetItemId: 'exec-1', decisionSource: 'agent',
        review: { status, riskLevel: risk, userAuthorization: risk ? 'high' : null, rationale: 'RATIONALE-TEXT' },
        action,
      });
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('item/autoApprovalReview/started', { threadId: THREAD, turnId: TURN, reviewId: 'r-1', startedAtMs: 1, review: { status: 'inProgress' }, action: {} });
        client.emit('item/autoApprovalReview/completed', review('approved', { type: 'mcpToolCall', server: 'hammoc', toolName: 'hammoc_chain_push', connectorId: null, connectorName: null, toolTitle: null }, 'low'));
        client.emit('guardianWarning', { threadId: THREAD, message: 'Automatic approval review approved' });
        client.emit('item/autoApprovalReview/completed', review('denied', { type: 'command', source: 'unifiedExec', command: 'curl.exe  -s\n https://example.com', cwd: 'D:\\work' }, 'high'));
        client.emit('item/autoApprovalReview/completed', review('timedOut', { type: 'mcpToolCall', server: 'other', toolName: 'do_it' }, null));
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };
      const onEngineNotice = vi.fn();
      const response = await makeEngine(client).sendMessageWithCallbacks('x', { onEngineNotice }, {});
      expect(response.isError).toBe(false);
      expect(onEngineNotice.mock.calls.map((c) => c[0])).toEqual([
        { kind: 'auto_review', status: 'approved', riskLevel: 'low', userAuthorization: 'high', target: 'hammoc_chain_push', rationale: 'RATIONALE-TEXT' },
        { kind: 'auto_review', status: 'denied', riskLevel: 'high', userAuthorization: 'high', target: 'curl.exe -s https://example.com', rationale: 'RATIONALE-TEXT' },
        { kind: 'auto_review', status: 'timedOut', target: 'other/do_it', rationale: 'RATIONALE-TEXT' },
      ]);
      const lines = logInfo.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('codex auto-review'));
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain(`session ${THREAD}: target=hammoc_chain_push status=approved risk=low userAuthorization=high durationMs=4039`);
      expect(lines.join('\n')).not.toContain('RATIONALE-TEXT');
    });

    it('puts a notice in place of an answer the engine withheld, and leaves it out of the turn\'s answer (0.177.4 moderation)', async () => {
      const client = new FakeCodexClient();
      const agent = (id: string, text: string, moderation?: unknown) => ({
        threadId: THREAD, turnId: TURN,
        item: { type: 'agentMessage', id, text, phase: 'final_answer', ...(moderation !== undefined && { moderation }) },
      });
      client.afterRequest = (method) => {
        if (method !== 'turn/start') return;
        client.emit('item/agentMessage/delta', { threadId: THREAD, turnId: TURN, itemId: 'msg_a', delta: 'WITHHELD' });
        client.emit('item/completed', agent('msg_a', 'WITHHELD-TEXT', { moderated: true, display: { mode: 'block', reason: { kind: 'cyber' }, version: 1 } }));
        client.emit('item/completed', agent('msg_b', 'shown', { moderated: true, display: { mode: 'show', trustedContacts: {}, version: 1 } }));
        client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null } });
      };
      const onEngineNotice = vi.fn();
      const response = await makeEngine(client).sendMessageWithCallbacks('x', { onEngineNotice }, {});
      expect(onEngineNotice.mock.calls.map((c) => c[0])).toEqual([{ kind: 'answer_withheld', mode: 'block', reason: 'cyber' }]);
      expect(response.content).toBe('shown');
      expect(response.content).not.toContain('WITHHELD');
    });

    it('summarizes every reviewed action kind in one bounded line (BS-44)', () => {
      const target = (action: Record<string, unknown>) => autoReviewNotice({ review: { status: 'approved' }, action }).target;
      expect(target({ type: 'execve', program: 'git', argv: ['git', 'push'] })).toBe('git push');
      expect(target({ type: 'applyPatch', files: ['D:\\work\\a.ts', '/tmp/b.ts'] })).toBe('a.ts, b.ts');
      expect(target({ type: 'networkAccess', target: 'https://example.com:443', host: 'example.com' })).toBe('https://example.com:443');
      expect(target({ type: 'requestPermissions', reason: 'needs network' })).toBe('needs network');
      expect(target({ type: 'writeStdin' })).toBe('writeStdin');
      expect(target({ type: 'command', command: 'x'.repeat(400) })).toHaveLength(160);
    });

    it('registers one extraRoot per bundled skill before the thread binding, leaving out names the user/project already has', async () => {
      const client = new FakeCodexClient();
      client.script.set('skills/list', {
        data: [{ cwd: 'D:\\work', errors: [], skills: [{ name: 'board-standup', scope: 'repo' }, { name: 'skill-creator', scope: 'system' }] }],
      });
      autoTurn(client);
      const dirs = ['C:\\h\\.hammoc\\codex-skills\\skills\\board-standup', 'C:\\h\\.hammoc\\codex-skills\\skills\\create-board-issue'];
      await makeEngine(client, { resolveBundledSkillDirs: async () => dirs }).sendMessageWithCallbacks('x', {}, {});
      const set = client.requests.find((r) => r.method === 'skills/extraRoots/set');
      expect(set?.params).toEqual({ extraRoots: [dirs[1]] });
      expect(client.requests.find((r) => r.method === 'skills/list')?.params).toEqual({ cwds: ['D:\\work'] });
      const order = client.requests.map((r) => r.method);
      expect(order.indexOf('skills/extraRoots/set')).toBeLessThan(order.indexOf('thread/start'));
    });

    it('skips registration when every bundled skill name is taken, and a skills/list failure never fails the turn', async () => {
      const taken = new FakeCodexClient();
      taken.script.set('skills/list', { data: [{ skills: [{ name: 'create-board-issue' }] }] });
      autoTurn(taken);
      await makeEngine(taken, { resolveBundledSkillDirs: async () => ['/x/skills/create-board-issue'] }).sendMessageWithCallbacks('x', {}, {});
      expect(taken.requests.some((r) => r.method === 'skills/extraRoots/set')).toBe(false);

      const warn = logWarn;
      warn.mockClear();
      try {
        const failing = new FakeCodexClient();
        failing.script.set('skills/list', new Error('nope'));
        autoTurn(failing);
        const response = await makeEngine(failing, { resolveBundledSkillDirs: async () => ['/x/skills/a'] }).sendMessageWithCallbacks('x', {}, {});
        expect(response.isError).toBe(false);
        expect(failing.requests.some((r) => r.method === 'skills/extraRoots/set')).toBe(false);
      } finally {
        warn.mockClear();
      }
    });

    it('appends the context builder output to a NEW thread\'s developer instructions only', async () => {
      const resolveSessionStartContext = vi.fn(async () => '## Project Context\nMARKER-CTX-BS38');
      const fresh = new FakeCodexClient();
      autoTurn(fresh);
      await makeEngine(fresh, { resolveSessionStartContext }).sendMessageWithCallbacks('x', {}, {});
      const instr = fresh.requests.find((r) => r.method === 'thread/start')?.params?.developerInstructions as string;
      expect(instr).toContain('# Hammoc Context');
      expect(instr.endsWith('\n\n## Project Context\nMARKER-CTX-BS38')).toBe(true);
      expect(resolveSessionStartContext).toHaveBeenCalledWith('D:\\work');

      resolveSessionStartContext.mockClear();
      const cases: Array<{ resume: string; forkSession?: boolean }> = [{ resume: THREAD }, { resume: THREAD, forkSession: true }];
      for (const options of cases) {
        const client = new FakeCodexClient();
        client.script.set('thread/fork', { thread: { id: FORKED, turns: [] } });
        autoTurn(client, options.forkSession ? FORKED : THREAD);
        await makeEngine(client, { resolveSessionStartContext }).sendMessageWithCallbacks('x', {}, options);
      }
      expect(resolveSessionStartContext).not.toHaveBeenCalled();
    });

    it('starts the thread with the plain instructions when the builder throws', async () => {
      const client = new FakeCodexClient();
      autoTurn(client);
      const warn = logWarn;
      warn.mockClear();
      try {
        const response = await makeEngine(client, { resolveSessionStartContext: async () => { throw new Error('x'); } })
          .sendMessageWithCallbacks('x', {}, {});
        expect(response.isError).toBe(false);
        const instr = client.requests.find((r) => r.method === 'thread/start')?.params?.developerInstructions as string;
        expect(instr).toContain('# Hammoc Context');
      } finally {
        warn.mockClear();
      }
    });

    describe('MCP tool approval bridge', () => {
      function elicitation(id: number, meta: Record<string, unknown> = { codex_approval_kind: 'mcp_tool_call', tool_params: { name: 'probe', body: 'x' } }) {
        return {
          id,
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: THREAD,
            turnId: TURN,
            serverName: 'hammoc',
            mode: 'form',
            _meta: meta,
            message: 'Allow the hammoc MCP server to run tool "hammoc_snippet_create"?',
            requestedSchema: { type: 'object', properties: {} },
          },
        };
      }

      it('routes the approval through canUseTool as mcp__hammoc__<tool>, bound to the tool card, and answers accept/decline', async () => {
        for (const behavior of ['allow', 'deny'] as const) {
          const client = new FakeCodexClient();
          const seen: Array<{ name: string; input: Record<string, unknown>; toolUseID?: string }> = [];
          const canUseTool = vi.fn(async (name: string, input: Record<string, unknown>, opts?: { toolUseID?: string }) => {
            seen.push({ name, input, toolUseID: opts?.toolUseID });
            return behavior === 'allow'
              ? ({ behavior: 'allow', updatedInput: input } as const)
              : ({ behavior: 'deny', message: 'no' } as const);
          });
          let handled: boolean | undefined;
          client.afterRequest = (method) => {
            if (method !== 'turn/start') return;
            client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
            // [observed] order: the started item precedes the elicitation
            client.emit('item/started', {
              threadId: THREAD,
              turnId: TURN,
              item: { type: 'mcpToolCall', id: 'exec-1', server: 'hammoc', tool: 'hammoc_snippet_create', status: 'inProgress', arguments: { name: 'probe', body: 'x' } },
            });
            handled = client.emitServerRequest(elicitation(0));
            setTimeout(() => playHappyTurn(client), 5);
          };
          await makeEngine(client).sendMessageWithCallbacks('x', {}, {}, canUseTool as never);
          expect(handled).toBe(true);
          expect(seen).toEqual([{ name: 'mcp__hammoc__hammoc_snippet_create', input: { name: 'probe', body: 'x' }, toolUseID: 'exec-1' }]);
          expect(client.responses).toEqual(expect.arrayContaining([
            { id: 0, result: behavior === 'allow' ? { action: 'accept', content: null } : { action: 'decline', content: null } },
          ]));
        }
      });

      it('RU-03.2.3 v2 #15 — a person\'s reject stops the turn like a command reject; a policy deny carries on', async () => {
        for (const interrupt of [true, false]) {
          const client = new FakeCodexClient();
          const canUseTool = vi.fn(async () => ({ behavior: 'deny', message: 'no', interrupt }) as const);
          const onComplete = vi.fn();
          const onError = vi.fn();
          client.afterRequest = (method) => {
            if (method === 'turn/start') {
              client.emit('turn/started', { threadId: THREAD, turn: { id: TURN } });
              client.emit('item/started', {
                threadId: THREAD,
                turnId: TURN,
                item: { type: 'mcpToolCall', id: 'exec-1', server: 'hammoc', tool: 'hammoc_snippet_create', status: 'inProgress', arguments: {} },
              });
              client.emitServerRequest(elicitation(0));
              // A policy deny never interrupts — the model carries on to the end.
              if (!interrupt) setTimeout(() => playHappyTurn(client), 5);
            } else if (method === 'turn/interrupt') {
              client.emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'interrupted', error: null } });
            }
          };
          const result = await makeEngine(client).sendMessageWithCallbacks('x', { onComplete, onError }, {}, canUseTool as never);
          expect(client.responses).toEqual(expect.arrayContaining([{ id: 0, result: { action: 'decline', content: null } }]));
          const interrupts = client.requests.filter((r) => r.method === 'turn/interrupt');
          expect(interrupts).toEqual(interrupt ? [{ method: 'turn/interrupt', params: { threadId: THREAD, turnId: TURN } }] : []);
          // Either way a clean finish, never an engine error.
          expect(result.isError).toBe(false);
          expect(onComplete).toHaveBeenCalledTimes(1);
          expect(onError).not.toHaveBeenCalled();
        }
      });

      it('leaves non-approval elicitations unhandled (the transport auto-errors them)', async () => {
        const client = new FakeCodexClient();
        let handled: boolean | undefined;
        client.afterRequest = (method) => {
          if (method !== 'turn/start') return;
          handled = client.emitServerRequest(elicitation(3, {}));
          playHappyTurn(client);
        };
        await makeEngine(client).sendMessageWithCallbacks('x', {}, {}, vi.fn() as never);
        expect(handled).toBe(false);
      });
    });
  });
});
