import { query, type Query, type Options, type SDKMessage, type SDKUserMessage, type CanUseTool, type RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import type {
  ChatServiceConfig,
  ChatOptions,
  ChatResponse,
  PermissionMode,
  StreamCallbacks,
  ImageAttachment,
} from '@hammoc/shared';
import { correctContextWindow, resolveEffectiveModel, effectiveModelIs1M } from '@hammoc/shared';
import path from 'path';
import fs from 'fs/promises';
import { InvalidPathError, parseSDKError } from '../utils/errors.js';
import { StreamHandler, type StopSnapshotSource } from './streamHandler.js';
import { SessionService } from './sessionService.js';
import { rewindSessionFiles } from './fileRewind.js';
import { buildSystemPrompt, resolveTemplateVariables } from './workspaceContext.js';
import type { ChatEngine } from './chatEngine.js';
import { PromptQueue } from './promptQueue.js';
import { HookEventBridge } from '../handlers/hookBridge.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('chatService');

// Intentionally duplicated in streamHandler.ts for file independence
function extractContextWindow(modelUsage?: { [model: string]: { contextWindow: number } }): number {
  if (!modelUsage) return 0;
  const windows = Object.values(modelUsage).map(m => m.contextWindow);
  return windows.length > 0 ? Math.max(...windows) : 0;
}

/**
 * ChatService - Wrapper for Claude Agent SDK
 * Handles communication with Claude Code through the official SDK
 */
export class ChatService implements ChatEngine {
  private workingDirectory: string | undefined;
  private permissionMode: PermissionMode;
  private allowedTools: string[];
  private disallowedTools: string[];
  /** Auto-compaction master switch (both engines). Mirrors the autoCompactEnabled preference; default true. */
  private autoCompactEnabled: boolean;
  /**
   * The persistent SDK query. Epic 38: created ONCE (lazily on the first send)
   * and kept alive for the session — NOT recreated per turn — so the control
   * channel stays open for post-result hooks. `null` before the first send and
   * after `close()`; `interrupt()`/`setPermissionMode()` reach it between turns.
   */
  private currentQuery: Query | null = null;
  /** Single iterator over the persistent query — each turn consumes one slice of it. */
  private sessionIterator: AsyncIterator<SDKMessage> | null = null;
  /** Manually-driven prompt input; each turn pushes its user message here. */
  private promptQueue: PromptQueue | null = null;
  /** SDK hook → internal-event bridge (observe-only in 38.1; 38.2 consumes the ledger). */
  private hookBridge: HookEventBridge | null = null;
  /**
   * Story 38.5 (Task 2) — process-residency flag. When `true`, the callback path
   * does NOT close the persistent stream at turn end: the engine is retained across
   * turns and its lifecycle (idle timeout / LRU eviction / crash cleanup) is owned
   * by the higher-level residency registry, not by the turn. Default `false` keeps
   * the Story 38.1 behavior (one turn per instance, close at turn end) for any
   * caller that has not opted into residency. SDK-engine-only concept.
   */
  private resident = false;
  /**
   * The CURRENT turn's permission callback. The SDK's `canUseTool` is a query-
   * CREATION option (fixed for the persistent query's lifetime), but each turn's
   * handler is bound to that turn's live stream (its event buffer, pending-
   * permission map, sockets). A resident engine is reused across turns, so the
   * query registers a stable delegator that reads this field — refreshed on every
   * send — instead of capturing the first turn's handler. Without this, an
   * AskUserQuestion/permission prompt on a reuse turn lands on the dead
   * creation-turn stream: invisible after refresh and unanswerable.
   */
  private activeCanUseTool: CanUseTool | undefined;
  /** Warning message from rewindFiles failure (non-fatal, streaming continues) */
  rewindWarning: string | null = null;
  /** Last turn ended via tracker-hold grace expiry → residency must evict (see ChatEngine docs). */
  lastTurnTrackerHoldExpired = false;

  constructor(config: ChatServiceConfig = {}) {
    this.workingDirectory = config.workingDirectory;
    this.permissionMode = config.permissionMode ?? 'default';
    this.allowedTools = [];
    this.disallowedTools = [];
    this.autoCompactEnabled = config.autoCompactEnabled ?? true;
  }

  /**
   * Initialize a new session with a project directory
   */
  async initSession(projectPath: string): Promise<void> {
    const resolvedPath = path.resolve(projectPath);
    const isValid = await this.validateProjectPath(resolvedPath);

    if (!isValid) {
      throw new InvalidPathError(projectPath);
    }

    this.workingDirectory = resolvedPath;
  }

  /**
   * Validate that a project path exists and is a directory
   */
  private async validateProjectPath(projectPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(projectPath);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Set the list of allowed tools
   */
  setAllowedTools(tools: string[]): void {
    this.allowedTools = [...tools];
  }

  /**
   * Set the list of disallowed tools
   */
  setDisallowedTools(tools: string[]): void {
    this.disallowedTools = [...tools];
  }

  /**
   * Get the current working directory
   */
  getWorkingDirectory(): string | undefined {
    return this.workingDirectory;
  }

  /**
   * Send a message and receive responses through an async generator.
   *
   * Epic 38 (Story 38.1): the underlying `query()` is a PERSISTENT stream —
   * created lazily on the first send and reused for every subsequent turn (no
   * per-turn process re-spawn, control channel stays open for post-result hooks).
   * Each call pushes its user message onto the shared prompt queue and consumes
   * the stream up to THIS turn's `result`, WITHOUT draining the generator: the
   * stream never ends on its own (the prompt queue keeps it open), so the turn
   * boundary is the `result` message and the consumer (processStream) decides
   * when to stop. Teardown is `close()`, not turn end.
   *
   * In production the callback path (`sendMessageWithCallbacks`) still closes the
   * stream at turn end (one turn per engine instance today — websocket recreates
   * the engine per send), so behavior is unchanged. The multi-turn capability is
   * exercised by calling this generator repeatedly on one instance; cross-turn
   * process residency wiring is Story 38.5.
   */
  async *sendMessage(
    content: string,
    options: ChatOptions = {},
    canUseTool?: CanUseTool
  ): AsyncGenerator<SDKMessage, ChatResponse, void> {
    // Re-point the persistent query's permission delegator at THIS turn's handler
    // (see activeCanUseTool — a resident engine reuses one query across turns).
    this.activeCanUseTool = canUseTool;

    // Whether this request runs at 1M — drives the contextWindow meter correction
    // at the result. (Query options are fixed at stream creation; per-turn model
    // changes are Story 38.5.)
    const is1M = effectiveModelIs1M(options.model);

    // Lazily create the persistent query on the first send of the session.
    if (!this.currentQuery) {
      await this.createPersistentQuery(options, canUseTool);

      // Story 25.7: rewind files to the checkpoint before streaming. Only
      // meaningful at stream creation (it configures the resumed session).
      this.rewindWarning = null;
      if (options.rewindToMessageUuid) {
        await this.applyInlineRewind(options.rewindToMessageUuid);
      }
    }

    // Align the Stop-hook completion cursor before this turn generates anything:
    // an unconsumed main Stop left by a previous turn's ERROR result (which ends
    // its turn without consuming) must not be readable as THIS turn's snapshot.
    this.hookBridge?.discardStaleMainStops();

    // Push this turn's user message onto the persistent input queue — plain text,
    // or text + inline base64 image blocks (Story 5.5), same SDKUserMessage shape.
    this.promptQueue!.push(buildUserMessage(content, options.images));

    let finalResponse: ChatResponse = {
      id: '',
      sessionId: '',
      content: '',
      done: false,
      isError: false,
    };

    try {
      // Consume the shared session iterator. It does NOT end at a `result` (the
      // prompt queue holds the stream open), so we must not drain it — the
      // consumer stops pumping at the turn-ending result. A `done` step only
      // happens when close() ends the session.
      for (;;) {
        const step = await this.sessionIterator!.next();
        if (step.done) break;
        const message = step.value;
        yield message;

        // Process result message
        if (message.type === 'result') {
          finalResponse = buildFinalResponse(message, is1M);
        }
      }
    } catch (error) {
      throw parseSDKError(error);
    }
    // NOTE: no `finally { this.currentQuery = null }` here — the query is
    // persistent (Epic 38). It is torn down in close(); the callback path closes
    // it at turn end, and Story 38.5 owns cross-turn residency.

    return finalResponse;
  }

  /**
   * Build the queryOptions and create the persistent `query()` with the manually
   * driven prompt queue + SDK hooks. Called once per session (first send).
   */
  private async createPersistentQuery(options: ChatOptions, canUseTool?: CanUseTool): Promise<void> {
    const resolvedAllowed = options.allowedTools ?? this.allowedTools;
    const resolvedDisallowed = options.disallowedTools ?? this.disallowedTools;

    const systemPrompt = (() => {
      const assembled = buildSystemPrompt('sdk', options.isBmadProject ?? false, options.customSystemPrompt);
      const append = this.workingDirectory
        ? resolveTemplateVariables(assembled, this.workingDirectory, options.displayName)
        : assembled;
      return {
        type: 'preset' as const,
        preset: 'claude_code' as const,
        append,
      };
    })();

    this.promptQueue = new PromptQueue();
    this.hookBridge = new HookEventBridge();

    // Permission prompts must reach the CURRENT turn's handler, not the one
    // captured at query creation: a resident engine reuses this query across
    // turns while each turn's handler is bound to its own live stream.
    // sendMessage refreshes activeCanUseTool every turn; this stable delegator
    // routes through it. Registered only when the creation turn provided a
    // handler (no handler → key removed below → SDK default behavior, unchanged).
    const delegatingCanUseTool: CanUseTool | undefined = canUseTool
      ? (toolName, input, opts) => (this.activeCanUseTool ?? canUseTool)(toolName, input, opts)
      : undefined;

    const queryOptions: Options = {
      cwd: this.workingDirectory,
      permissionMode: this.permissionMode,
      allowDangerouslySkipPermissions: this.permissionMode === 'bypassPermissions',
      allowedTools: resolvedAllowed.length > 0 ? resolvedAllowed : undefined,
      disallowedTools: resolvedDisallowed.length > 0 ? resolvedDisallowed : undefined,
      maxTurns: options.maxTurns,
      abortController: options.abortController,
      // Resolve the `[1m]` suffix that opts into the native 1M window. Centralized
      // in resolveEffectiveModel: Opus auto-upgrades (free on Max), Sonnet stays
      // bare unless the user explicitly opted in (Sonnet 1M bills to usage credits).
      model: resolveEffectiveModel(options.model) || undefined,
      resume: options.resume,
      sessionId: options.sessionId,
      includePartialMessages: true, // Enable real-time streaming
      settingSources: ['user', 'project', 'local'], // Load settings & .claude/commands/ for skill discovery
      // Auto-compaction master switch — inline flag-settings layer (highest priority among
      // user-controlled settings, equivalent to the CLI's --settings). The bundled engine honors
      // `autoCompactEnabled` (default true); false stops the SDK auto-compacting as context fills.
      // Mirrors the user preference; sits on top of settingSources without replacing them.
      settings: { autoCompactEnabled: this.autoCompactEnabled },
      systemPrompt,
      maxThinkingTokens: options.maxThinkingTokens,
      maxBudgetUsd: options.maxBudgetUsd,
      effort: options.effort,
      // Explicit thinking config for adaptive-thinking models. On Opus 4.7+ this
      // opts back in to `display: 'summarized'` so ThinkingBlock UI stays visible
      // (the API flipped the default to 'omitted' starting 2026-04-16).
      ...(options.thinking ? { thinking: options.thinking as unknown as Options['thinking'] } : {}),
      resumeSessionAt: options.resumeSessionAt,
      forkSession: options.forkSession,
      enableFileCheckpointing: options.enableFileCheckpointing,
      // Epic 38: register first-class SDK hooks over the persistent control
      // channel. Observe-only in 38.1 — the bridge records to an in-memory ledger
      // + logs; the completion verdict (Stop background_tasks[]) is Story 38.2.
      hooks: this.hookBridge.buildHooks(),
      canUseTool: delegatingCanUseTool,
      // Capture CLI stderr for debugging process exit errors
      stderr: (data: string) => {
        log.error(`CLI stderr: ${data.trimEnd()}`);
      },
    };

    // Remove undefined values
    Object.keys(queryOptions).forEach((key) => {
      if (queryOptions[key as keyof Options] === undefined) {
        delete queryOptions[key as keyof Options];
      }
    });

    log.debug(`SDK query cwd="${queryOptions.cwd}"${queryOptions.resume ? `, resume="${queryOptions.resume}"` : ''}${queryOptions.model ? `, model="${queryOptions.model}"` : ''}${queryOptions.sessionId ? `, sessionId="${queryOptions.sessionId}"` : ''}${queryOptions.resumeSessionAt ? `, resumeSessionAt="${queryOptions.resumeSessionAt}"` : ''}${queryOptions.forkSession ? `, forkSession=true` : ''}${options.enableFileCheckpointing ? `, checkpointing=true` : ''}`);

    // Story 25.7: explicit log for resumeSessionAt branching
    if (queryOptions.resumeSessionAt) {
      log.info(`resumeSessionAt branch: assistantUuid="${queryOptions.resumeSessionAt}", resume="${queryOptions.resume}"`);
    }

    // Strip empty user messages left by rewind before SDK reads the JSONL.
    // SDK query({ prompt: '' }) used for file rewind writes an empty text
    // block that triggers cache_control 400 errors on subsequent API calls.
    const resumeSessionId = queryOptions.resume;
    if (resumeSessionId && this.workingDirectory) {
      try {
        const sessionService = new SessionService();
        const cleaned = sessionService.cleanRewindDirty(this.workingDirectory, resumeSessionId);
        if (cleaned) {
          log.info(`Cleaned rewind-dirty JSONL for session ${resumeSessionId}`);
        }
      } catch (err) {
        log.warn(`cleanRewindDirty failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.currentQuery = query({
      prompt: this.promptQueue,
      options: queryOptions,
    });
    this.sessionIterator = this.currentQuery[Symbol.asyncIterator]();
  }

  /** Inline rewind-before-send (Story 25.7): rewind project files to `messageUuid`. */
  private async applyInlineRewind(messageUuid: string): Promise<void> {
    if (!this.currentQuery) {
      log.error('rewindFiles requested but currentQuery is null');
      this.rewindWarning = 'File rewind failed: query not initialized';
      return;
    }
    try {
      const rewindResult = await this.currentQuery.rewindFiles(messageUuid);
      log.info(`rewindFiles result: canRewind=${rewindResult.canRewind}, filesChanged=${rewindResult.filesChanged?.length ?? 0}, insertions=${rewindResult.insertions ?? 0}, deletions=${rewindResult.deletions ?? 0}`);
      if (!rewindResult.canRewind) {
        const reason = rewindResult.error ?? 'unknown reason';
        log.warn(`rewindFiles failed: ${reason}`);
        this.rewindWarning = `File rewind failed: ${reason}`;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`rewindFiles threw: ${msg}`);
      this.rewindWarning = `File rewind error: ${msg}`;
    }
  }

  /**
   * Tear down the persistent stream (session end / abort). Ends the prompt queue
   * so a parked `next()` unblocks, closes the query, and clears references.
   * Idempotent. Story 38.3/38.5 own the higher-level abort/lifecycle wiring.
   */
  async close(): Promise<void> {
    const q = this.currentQuery;
    this.promptQueue?.close();
    this.currentQuery = null;
    this.sessionIterator = null;
    this.promptQueue = null;
    this.hookBridge = null;
    if (q && typeof q.close === 'function') {
      try {
        q.close();
      } catch (err) {
        log.warn(`query close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The hook→event bridge for the active persistent query (Story 38.2 consumes its ledger). */
  getHookBridge(): HookEventBridge | null {
    return this.hookBridge;
  }

  /**
   * Story 38.5 (Task 2) — opt this engine into cross-turn residency. Set by the
   * residency registry when it takes ownership of the engine's lifecycle: while
   * resident, the callback path skips the turn-end `close()` so the persistent
   * query survives into the next turn (no ~3s re-spawn — probe-confirmed). The
   * registry then closes it on idle timeout / LRU eviction / crash. Idempotent.
   */
  setResident(resident: boolean): void {
    this.resident = resident;
  }

  /** Whether a persistent query is currently live (used by the registry to detect a torn-down engine). */
  isLive(): boolean {
    return this.currentQuery !== null;
  }

  /**
   * Send a message and collect the final response (non-streaming).
   *
   * Story 38.5 (Task 6d) — latent-hang guard. The persistent `sendMessage`
   * generator does NOT return after a turn's `result`: it loops back to a parked
   * `sessionIterator.next()` awaiting the NEXT prompt (or `close()`), so a naive
   * "pull until done" would block forever the moment the first result is yielded —
   * a latent infinite wait that only the streaming/callback path (which stops
   * pulling at the result) avoided. This helper therefore STOPS consuming at this
   * turn's result and builds the response from it. It handles one turn (the first
   * result); background-task follow-ups are the streaming path's concern, not this
   * sync helper's. Not on the production path — kept for tests/manual verification.
   */
  async sendMessageSync(
    content: string,
    options: ChatOptions = {}
  ): Promise<ChatResponse> {
    const is1M = effectiveModelIs1M(options.model);
    const generator = this.sendMessage(content, options);

    for (;;) {
      const step = await generator.next();
      // A `done` step means the generator was drained (e.g. close() ended the
      // session) — its return value is the authoritative final response.
      if (step.done) return step.value;
      const message = step.value;
      if (message.type === 'result') {
        // Turn boundary: build from this result and stop pulling so the parked
        // iterator can't block us (the generator won't return on its own).
        return buildFinalResponse(message, is1M);
      }
    }
  }

  /**
   * Interrupt the current query
   */
  async interrupt(): Promise<void> {
    if (this.currentQuery) {
      await this.currentQuery.interrupt();
    }
  }

  /**
   * Get the current permission mode
   */
  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  /**
   * Set the permission mode for the current session
   */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    if (this.currentQuery) {
      await this.currentQuery.setPermissionMode(mode);
    }
  }

  /**
   * Story 38.4 — runtime model switch. Change the model used for subsequent
   * responses on the LIVE persistent query, without recreating it (no ~3s
   * restart). `resolveEffectiveModel` resolves the `[1m]` suffix identically to
   * the creation path (`createPersistentQuery` model option), so a runtime
   * switch and a fresh-query model land on the exact same effective id. No-op
   * when no query exists yet — the next `createPersistentQuery` reads the model
   * from the send options instead. Probe-confirmed GO (setModel reflects on the
   * next turn's response model meta); SDK-mode only (CLI omits this, callers
   * feature-detect).
   */
  async setModel(model: string | undefined): Promise<void> {
    if (this.currentQuery) {
      await this.currentQuery.setModel(resolveEffectiveModel(model) || undefined);
    }
  }

  /**
   * Send a message with callback-based event handling
   * Uses StreamHandler internally to process the async generator
   */
  async sendMessageWithCallbacks(
    content: string,
    callbacks: StreamCallbacks,
    options: ChatOptions = {},
    canUseTool?: CanUseTool,
    /** Called for every raw SDK message yielded — use for timeout reset */
    onRawMessage?: (messageType: string) => void,
    /**
     * Story 32.7: CLI-engine generation-progress callback. Accepted to satisfy the
     * `ChatEngine` interface but intentionally UNUSED here — SDK mode streams real
     * tokens, so a derived "↓ N tokens" counter adds nothing (regression-0). `_`-prefixed
     * so eslint no-unused-vars stays clean.
     */
    _onGenerationProgress?: (progress: { tokens: number; elapsedSeconds: number; thinking?: boolean }) => void,
    /** Story 36.2: CLI phase callback — accepted for the ChatEngine interface, UNUSED in SDK mode. */
    _onPhase?: (phase: 'launching' | 'submitting' | 'waiting' | null) => void,
    _onScreenFrame?: (frame: string) => void,
    _screenFrameThrottleMs?: number,
    /**
     * Turn-boundary gate 2 (2026-07-12 fix). Story 38.2 made the engine's Stop
     * hook (via {@link StopSnapshotSource} below) the boundary source and retired
     * this tracker from the judgment — but the Stop ledger has a deterministic
     * blind spot: a task that COMPLETES while a generation is still running has
     * already left `background_tasks[]` at that generation's Stop, while its
     * queued `<task-notification>` guarantees an auto-resume follow-up. The
     * tracker (task_started/acks minus notifications) still holds such a task,
     * so streamHandler now gates the turn on BOTH sources. Also remains the
     * crash-safety-net poller's pending set (websocket owns `stream.backgroundTracker`).
     */
    backgroundTracker?: import('../utils/backgroundTaskTracker.js').BackgroundTaskTracker,
    _onPermissionModeSync?: (mode: import('@hammoc/shared').PermissionMode) => void
  ): Promise<ChatResponse> {
    const streamHandler = new StreamHandler(effectiveModelIs1M(options.model));
    const generator = this.sendMessage(content, options, canUseTool);

    // Turn-completion source (Story 38.2): resolve the active persistent query's
    // hook bridge lazily at each result. The bridge is created when the stream
    // first starts (createPersistentQuery), so it is present by the time
    // processStream consumes a result and asks for this turn's Stop snapshot.
    const stopSource: StopSnapshotSource = {
      consumeMainStopSnapshot: () => this.getHookBridge()?.consumeMainStopSnapshot(),
    };

    // Wrapper generator: calls onRawMessage for every SDK message,
    // and emits heartbeat while waiting for generator.next() to confirm SDK is alive.
    async function* wrapGenerator(): AsyncGenerator<SDKMessage, void, unknown> {
      let result = await generator.next();
      while (!result.done) {
        onRawMessage?.((result.value as { type?: string }).type ?? 'unknown');
        yield result.value;

        // Wait for next message with 30s heartbeat to confirm SDK is alive.
        // The clear must run even when next() REJECTS (hard abort, SDK crash,
        // resume failure) — an active interval is a GC root, so skipping it
        // leaked one permanent 30s timer + this turn's closure graph per error.
        const nextPromise = generator.next();
        const heartbeatId = setInterval(() => {
          log.verbose('heartbeat: generator.next() still pending — SDK is alive');
          onRawMessage?.('heartbeat');
        }, 30000);
        try {
          result = await nextPromise;
        } finally {
          clearInterval(heartbeatId);
        }
      }
    }

    this.lastTurnTrackerHoldExpired = false;
    try {
      const response = await streamHandler.processStream(wrapGenerator(), callbacks, {
        stopSource,
        // Gate 2: tracked background tasks not yet resolved by a notification —
        // covers the queued-notification window the Stop ledger cannot see.
        pendingSource: backgroundTracker,
      });
      // Grace-expiry turns abandon a parked read on the shared session iterator —
      // surface it so the residency reconciliation evicts this engine (see
      // ChatEngine.lastTurnTrackerHoldExpired). Error/throw paths stay false:
      // they already evict via the !turnSucceeded branch.
      this.lastTurnTrackerHoldExpired = streamHandler.trackerHoldExpired;
      return response;
    } finally {
      // Epic 38: the persistent stream stays open past the result. In the
      // non-resident (Story 38.1) mode the callback path closes it at turn end to
      // avoid leaking an idle engine process (one turn per instance — websocket
      // recreated the engine per send). Story 38.5 (Task 2): when this engine is
      // resident, the turn-end close is SKIPPED — the residency registry owns the
      // engine's lifecycle (idle timeout / LRU eviction / crash cleanup) so the
      // query survives into the next turn without a ~3s re-spawn.
      if (!this.resident) {
        await this.close();
      }
    }
  }

  /**
   * Standalone file rewind (no message send) — backs the `session:rewind-files`
   * handler. Delegates to the shared billing-neutral `rewindSessionFiles` helper
   * (Story 32.5) so the SDK and CLI engines share ONE rewind mechanism and one
   * `--session-id`+`--resume` footgun guard (no comment drift between engines).
   *
   * This is the *separate* operation from the inline rewind-before-send path
   * (`sendMessage`'s `options.rewindToMessageUuid`, whose outcome surfaces via
   * `rewindWarning`) — do not conflate the two.
   */
  async rewindFiles(params: { sessionId: string; messageUuid: string; dryRun?: boolean }): Promise<RewindFilesResult> {
    // Story 38.7: when this engine is RESIDENT with a live persistent query for the
    // session, rewind INLINE on that query (`currentQuery.rewindFiles`) — the same
    // control-channel operation the inline rewind-before-send uses. This avoids
    // spinning up a SECOND live `query({ resume })` on the same session's JSONL, and
    // needs no `markRewindDirty` (the inline path leaves no empty user message, unlike
    // the throwaway `query({ prompt: '' })`). A non-resident / fresh engine
    // (currentQuery === null — e.g. the standalone handler's throwaway) falls through to
    // the shared standalone path. If the inline call throws, fall back too (never worse
    // than the standalone behavior).
    if (this.currentQuery) {
      try {
        return await this.currentQuery.rewindFiles(params.messageUuid, { dryRun: !!params.dryRun });
      } catch (err) {
        log.warn(`inline rewindFiles failed, falling back to standalone: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return rewindSessionFiles(params, this.workingDirectory);
  }
}

/**
 * Map an SDK `result` message to the engine-facing {@link ChatResponse}. Shared by
 * the streaming (`sendMessage`) and non-streaming (`sendMessageSync`) paths so both
 * derive an identical response from the same result (Story 38.5 Task 6d — the sync
 * path breaks at the result to avoid the parked-iterator hang, so it needs this too).
 */
function buildFinalResponse(message: SDKMessage, is1M: boolean): ChatResponse {
  const msg = message as unknown as {
    type: 'result';
    subtype: string;
    result: string;
    session_id: string;
    uuid: string;
    is_error: boolean;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    };
    total_cost_usd: number;
    modelUsage?: {
      [modelName: string]: {
        contextWindow: number;
      };
    };
  };
  return {
    id: msg.uuid,
    sessionId: msg.session_id,
    content: msg.subtype === 'success' ? msg.result : '',
    done: true,
    isError: msg.is_error,
    usage: {
      inputTokens: msg.usage.input_tokens,
      outputTokens: msg.usage.output_tokens,
      cacheReadInputTokens: msg.usage.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens: msg.usage.cache_creation_input_tokens ?? 0,
      totalCostUSD: msg.total_cost_usd,
      contextWindow: correctContextWindow(extractContextWindow(msg.modelUsage), is1M),
    },
  };
}

/**
 * Build one SDKUserMessage for the persistent prompt queue (Epic 38). Plain text,
 * or text + inline base64 image/document blocks when attachments are present
 * (Story 5.5, PDF documents: Story BS-11 — `images` param name kept for Stage 1
 * compatibility; PDFs ride the same array distinguished by mimeType).
 */
function buildUserMessage(text: string, images?: ImageAttachment[]): SDKUserMessage {
  const content = images && images.length > 0
    ? [
        { type: 'text' as const, text },
        ...images.map((img) =>
          img.mimeType === 'application/pdf'
            ? {
                type: 'document' as const,
                source: {
                  type: 'base64' as const,
                  media_type: 'application/pdf' as const,
                  data: img.data,
                },
                // Original filename lets Claude tell multiple documents apart
                title: img.name,
              }
            : {
                type: 'image' as const,
                source: {
                  type: 'base64' as const,
                  media_type: img.mimeType,
                  data: img.data,
                },
              }
        ),
      ]
    : text;
  return {
    type: 'user' as const,
    session_id: '',
    message: {
      role: 'user' as const,
      content,
    },
    parent_tool_use_id: null,
  } as SDKUserMessage;
}
