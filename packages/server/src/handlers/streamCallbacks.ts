/**
 * Shared stream callback builder for sendMessageWithCallbacks.
 * Used by browser handleChatSend (websocket.ts) and the script runner's
 * product engine (scriptRunner/productEngine.ts); the queue runner was the
 * original second consumer until it retired (Story 55.5).
 *
 * onError, onActivity, and canUseTool are intentionally excluded —
 * they differ fundamentally between browser and queue paths.
 */

import type {
  StreamCallbacks,
  StreamChunk,
  TrackedToolCall,
  ToolResult,
  CompactMetadata,
  TaskNotificationData,
  TaskStartedData,
  EngineNotice,
  SessionMetadata,
  ChatResponse,
  EngineProvider,
  CodexSessionSettings,
} from '@hammoc/shared';
// Type-only import — erased at runtime, so no circular dep with the service
// (consistent with the "injected, not imported" dependency convention below).
import type { McpCallRecorder } from '../services/observabilityService.js';
import type { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';
import { createLogger } from '../utils/logger.js';
import { shouldSuppressResultError } from '../utils/stopStrategy.js';

const log = createLogger('streamCallbacks');

/**
 * Task completions already shown on each stream (key: toolUseId, else taskId).
 * Every notification source — the stream handler, the transcript-tail poller
 * (turn-end net, the stopped turn's follow-up watch) and the CLI drain — reaches
 * the screen through onTaskNotification below, and the poller sees one
 * completion in several record forms (queue-operation enqueue/remove,
 * attachment, injected user message) inside one tail read. The card is drawn
 * once per task per stream (RU-01.1.1 v2 #30). Keyed by the stream OBJECT, not
 * the builder closure: a follow-up watch that lands on a live card stream builds
 * a second callback set for the same stream, and both must share the memory.
 * A stream is one screen span that ends with the canonical reload; a new turn or
 * the next follow-up opens a new stream, so the memory never crosses into it.
 */
const shownTaskNotifications = new WeakMap<StreamRef, Set<string>>();

// ---- Dependency interfaces (injected, not imported — avoids circular deps) ----

export interface StreamRef {
  sessionId: string;
  sockets: { size: number };
  codexSettings?: CodexSessionSettings;
}

export interface NotificationRef {
  shouldNotify(socketCount: number): boolean;
  notifyComplete(sessionId: string, lastContent?: string): void;
  notifyError(sessionId: string, error: string): void;
}

// ---- Public API ----

export interface CallbackBuilderDeps {
  emit: (event: string, data: unknown) => void;
  stream: StreamRef;
  isResuming: boolean;
  /** Returns the key the stream moved off (undefined when nothing moved). */
  rekeyStream: (newSessionId: string) => string | undefined;
  broadcastStreamChange: (sessionId: string, active: boolean) => void;
  notificationService: NotificationRef;
  /** Initial sessionId before SDK resolves the actual one (used as fallback in emit payloads) */
  initialSessionId?: string;
  /** Story 25.7: branch point UUID for edit — included in session:resumed so clients can truncate */
  resumeSessionAt?: string;
  /** Story 25.11: when true, emit 'session:forked' instead of 'session:created'/'session:resumed' */
  isFork?: boolean;
  /** Which conversation engine this turn is running on (resolved at chat:send time). */
  engineMode?: 'sdk' | 'cli';
  /**
   * Epic 41 (Story 41.4): the session's engine provider identity, included in
   * session:created/resumed/forked so a LIVE viewer learns it without a list
   * fetch. Absent ⇒ 'claude' (legacy/queue paths). Orthogonal to engineMode —
   * on a codex turn engineMode still holds the Claude transmission preference.
   */
  provider?: EngineProvider;
  /**
   * Story 31.3: optional MCP-call recorder (read-only observability collection).
   * When present, tool-use/result callbacks feed it; the body of args/results is
   * never passed through — only sizes are persisted. Absent on paths that opt
   * out (no behavior change when undefined).
   */
  mcpRecorder?: McpCallRecorder;
  backgroundTracker?: BackgroundTaskTracker;
  /**
   * The caller marks the tracker's main-response end itself, once it knows the turn
   * succeeded (the browser path: after an error / abort the engine is not trusted to
   * deliver the completion notice a background wait would hang on). The turn-ending
   * result then does not mark it. Absent = marked here at the result.
   */
  callerMarksMainEnded?: boolean;
  /**
   * The caller's turn-end notice, replacing the default rule (notify complete when no
   * socket is on the stream) — the browser path judges by viewer presence, skips a
   * Stop and reports an error result as an error. Absent = the default rule.
   */
  completeNotice?: (response: ChatResponse) => void;
  /**
   * Whether this turn was stopped (Stop button, chain cancel, inactivity timeout).
   * A tool result that arrives after the stop is the engine's interrupt filler,
   * not the tool's answer, so the MCP recorder leaves the call open and the turn
   * end records it as an orphan (Story 31.3: null ⟺ interrupted / hung — RU-01.1.1
   * v2 #12). Its error result is swallowed rather than broadcast as an error
   * card (Story 38.3, RU-14.3 v2 #11). Absent = never stopped.
   */
  turnStopped?: () => boolean;
}

export interface CallbackBuilderHooks {
  /** Called after SDK resolves session ID. Browser: disk write. Queue: state update. */
  onSessionIdResolved?: (sid: string) => void;
  /** Called before emitting text chunk. Queue: chunks.push() for marker detection. */
  onTextChunkReceived?: (chunk: StreamChunk) => void;
  /** Activity signal per callback. Browser: resetTimeout(). Queue: omitted. */
  onCallbackActivity?: (source: string) => void;
}

export interface SessionIdRef {
  current: string | undefined;
}

export interface BuildResult {
  callbacks: StreamCallbacks;
  sessionIdRef: SessionIdRef;
  /**
   * The end of the turn's lifetime, however it ended — a result, an error result,
   * a throw (engine death), an abort. Flushes the MCP recorder's orphans (started,
   * never answered); the result callbacks flush at their own ends too, and a flush
   * with nothing open is a no-op, so calling it more than once is safe
   * (RU-01.1.1 v2 #12 — the turn also ends by throwing, which no callback sees).
   */
  finishTurn: () => void;
}

export function buildStreamCallbacks(
  deps: CallbackBuilderDeps,
  hooks?: CallbackBuilderHooks,
): BuildResult {
  const { emit, stream, isResuming, resumeSessionAt, rekeyStream, broadcastStreamChange, notificationService, isFork, engineMode } = deps;
  // Absent-field-means-claude convention (Epic 41): only a NON-default identity
  // is decorated on the wire — claude payloads stay byte-identical to pre-41.
  const provider = deps.provider && deps.provider !== 'claude' ? deps.provider : undefined;
  const activity = hooks?.onCallbackActivity;
  const sessionIdRef: SessionIdRef = { current: deps.initialSessionId };
  // Story 31.3 — flush any orphan (started-never-returned) calls at a turn end.
  const finishTurn = () => deps.mcpRecorder?.onTurnEnd(sessionIdRef.current);

  const callbacks: StreamCallbacks = {
    onSessionInit: (sid: string, metadata: SessionMetadata) => {
      log.debug(`Session initialized: ${sid} (model: ${metadata?.model ?? 'unknown'})`);
      sessionIdRef.current = sid;

      // The provisional key this birth moved the stream off rides the notice, so a
      // page that joined the stream on that key — after another surface sent the
      // first message — knows the birth is its own (RU-03.1 v2 #21).
      const movedFrom = rekeyStream(sid);
      const provisionalMetadata = movedFrom ? { provisionalSessionId: movedFrom } : {};

      if (metadata?.codexSettings) stream.codexSettings = metadata.codexSettings;
      const codexMetadata = metadata?.codexSettings ? { codexSettings: metadata.codexSettings } : {};

      if (isFork) {
        if (!deps.initialSessionId) {
          log.warn('session:forked emitted without originalSessionId — fork request may be missing sessionId');
        }
        emit('session:forked', { sessionId: sid, originalSessionId: deps.initialSessionId || sid, model: metadata?.model, engineMode, ...(provider ? { provider } : {}), ...codexMetadata });
      } else if (isResuming) {
        emit('session:resumed', { sessionId: sid, ...provisionalMetadata, model: metadata?.model, ...(resumeSessionAt ? { resumeSessionAt } : {}), engineMode, ...(provider ? { provider } : {}), ...codexMetadata });
      } else {
        emit('session:created', { sessionId: sid, ...provisionalMetadata, model: metadata?.model, engineMode, ...(provider ? { provider } : {}), ...codexMetadata });
      }

      broadcastStreamChange(sid, true);
      hooks?.onSessionIdResolved?.(sid);
    },

    onTextChunk: (chunk: StreamChunk) => {
      activity?.('onTextChunk');
      hooks?.onTextChunkReceived?.(chunk);
      emit('message:chunk', {
        sessionId: sessionIdRef.current || chunk.sessionId,
        messageId: chunk.messageId,
        content: chunk.content,
        done: chunk.done,
        // Story 37.11: forward the provisional flag TRI-STATE so the client can render the live screen
        // estimate dimmed + `live`-badged (`true`), or FINALIZE it in place when the file-parsed canonical
        // arrives (`false` — progressive replace), or append a fresh authoritative block (`undefined`).
        // Must forward `false` explicitly (a truthy-only spread would drop it → no finalize).
        ...(chunk.provisional !== undefined ? { provisional: chunk.provisional } : {}),
      });
    },

    onThinking: (content: string, provisional?: boolean, messageId?: string) => {
      activity?.('onThinking');
      // messageId = block-stable chunk id (same contract as message:chunk) — the client uses it
      // to re-attach a thinking delta to its block's card when another card interleaves mid-block.
      emit('thinking:chunk', {
        ...(sessionIdRef.current ? { sessionId: sessionIdRef.current } : {}),
        content,
        ...(provisional !== undefined ? { provisional } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
      });
    },

    onToolUse: (toolCall: TrackedToolCall) => {
      activity?.('onToolUse');
      log.debug(`onToolUse: tool=${toolCall.name}, id=${toolCall.id}`);
      // Story 38.2: ack-marker / run_in_background feeding is the CLI engine's ONLY
      // background signal (no Stop hooks in PTY mode). The SDK path judges the turn
      // on the engine's Stop hook, so it no longer parses markers here — the tracker
      // on the SDK path is seeded by first-class task events (onTaskStarted below).
      if (engineMode === 'cli') deps.backgroundTracker?.trackToolUse(toolCall.id, toolCall.input, toolCall.name);
      emit('tool:call', {
        id: toolCall.id,
        name: toolCall.name,
        input: toolCall.input,
        startedAt: Date.now(),
        // Story 37.11: a provisional grid tool card carries an empty input (`true`); the file-parsed
        // canonical re-sends the SAME id with the real name+input and `false` to FINALIZE it. Forward the
        // tri-state explicitly (`false` must survive — a truthy-only spread would drop the finalize).
        ...(toolCall.provisional !== undefined ? { provisional: toolCall.provisional } : {}),
      });
      // Story 31.3 — buffer start info (size only, body discarded).
      deps.mcpRecorder?.onToolUse(toolCall.id, toolCall.name, toolCall.input);
    },

    onToolInputUpdate: (toolCallId: string, input: Record<string, unknown>) => {
      activity?.('onToolInputUpdate');
      emit('tool:input-update', { toolCallId, input });
      // The SDK stream registers the tool with an empty input; the real one arrives here.
      deps.mcpRecorder?.onToolInputUpdate(toolCallId, input);
    },

    onToolResult: (toolCallId: string, result: ToolResult, provisional?: boolean) => {
      activity?.('onToolResult');
      log.debug(`onToolResult: id=${toolCallId}, success=${result.success}`);
      // Background bookkeeping (CLI engine only — Story 38.2): response-side ack
      // markers are the PTY engine's turn-boundary signal. A launch ack registers
      // the call as pending; any other result for a tracked id resolves it.
      // Provisional (screen-scraped) results are skipped: truncated text / synthetic
      // ids; the canonical file-drain result decides. The SDK path no longer parses
      // markers — it judges the turn on the Stop hook (background_tasks[]).
      if (!provisional && deps.backgroundTracker && engineMode === 'cli') {
        deps.backgroundTracker.trackToolResult(toolCallId, result.output ?? result.error ?? '');
      }
      // Story 37.11 (AC4): a provisional result keeps the tool card live-badged (it must not
      // finalize the card early); the authoritative reload clears the distinction.
      emit('tool:result', { toolCallId, result, ...(provisional ? { provisional: true } : {}) });
      // Story 31.3 — append the completed record (size only, body discarded).
      // After a stop the result is the engine's filler: the call stays open
      // and the turn end records it as an orphan (RU-01.1.1 v2 #12).
      if (!deps.turnStopped?.()) deps.mcpRecorder?.onToolResult(toolCallId, result, sessionIdRef.current);
    },

    onCompact: (metadata: CompactMetadata) => {
      activity?.('onCompact');
      emit('system:compact', metadata);
    },

    // A Codex question card's answer, handed to the engine mid-turn — shown like
    // a steered message, at the position it entered the turn (buffered for replay).
    onUserInput: (content: string) => {
      activity?.('onUserInput');
      emit('user:steered', { sessionId: sessionIdRef.current ?? '', content, timestamp: new Date().toISOString() });
    },

    // Codex question answers the turn ended without delivering — handed back to
    // the user (buffered for replay, ahead of the turn-end messages).
    onAnswersUndelivered: (answers: Array<{ id: string; content: string }>) => {
      emit('answer:undelivered', { sessionId: sessionIdRef.current ?? '', answers });
    },

    onToolProgress: (toolUseId: string, elapsedTimeSeconds: number, toolName: string) => {
      activity?.('onToolProgress');
      emit('tool:progress', { toolUseId, elapsedTimeSeconds, toolName });
    },

    onTaskNotification: (data: TaskNotificationData) => {
      activity?.('onTaskNotification');
      // CLI engine only: its notification source is the JSONL drain — injection
      // evidence — so resolving gate 2 here is correct (cliChatEngine's drain
      // relies on it). The SDK path resolves inside streamHandler from the
      // INJECTED form alone: this callback also fires for the stream-EVENT form,
      // which arrives at task completion (possibly mid-generation), and resolving
      // on that emptied gate 2 before the queued injection — the 2026-08-27
      // early-turn-end that left a ghost generation and killed a plan approval.
      // The poller net resolves directly on the tracker before it calls this, so
      // it is unaffected either way. Resolution comes before the once-per-task
      // filter: a repeated form still resolves (idempotent), only the card is not
      // drawn again.
      if (engineMode === 'cli') deps.backgroundTracker?.trackTaskDone(data.toolUseId);
      const key = data.toolUseId || data.taskId;
      if (key) {
        let shown = shownTaskNotifications.get(stream);
        if (!shown) shownTaskNotifications.set(stream, (shown = new Set()));
        if (shown.has(key)) {
          log.debug(`onTaskNotification: ${key} already shown on this stream — not drawn again`);
          return;
        }
        shown.add(key);
      }
      emit('system:task-notification', data);
    },

    onTaskStarted: (data: TaskStartedData) => {
      activity?.('onTaskStarted');
      log.debug(`onTaskStarted: taskId=${data.taskId}, toolUseId=${data.toolUseId}, type=${data.taskType}`);
      deps.backgroundTracker?.trackTaskStarted(data.toolUseId, data.taskId);
    },

    onToolUseSummary: (summary: string, precedingToolUseIds: string[]) => {
      activity?.('onToolUseSummary');
      emit('tool:summary', { summary, precedingToolUseIds });
    },

    onEngineNotice: (notice: EngineNotice) => {
      activity?.('onEngineNotice');
      emit('system:notice', notice);
    },

    onAssistantUsage: (usage) => {
      emit('assistant:usage', usage);
    },

    onContextEstimate: (estimatedTokens, contextWindow) => {
      emit('context:estimate', { estimatedTokens, contextWindow });
    },

    onResultError: (data) => {
      // Story 38.3 / 38.7: a stopped turn (Stop, a denial's interrupt, the
      // inactivity timeout, a runner host abort) ends with an
      // `error_during_execution` result — the intended stop, not a failure, so
      // no error card. Judged here so every leg on this builder follows it: the
      // runner's resume legs used to broadcast it (RU-14.3 v2 #11). Innermost by
      // construction — callers' gating wrappers capture this function.
      if (shouldSuppressResultError(!!deps.turnStopped?.())) {
        log.info(`[interrupt] suppressing result:error for a stopped turn (subtype=${(data as { subtype?: string }).subtype})`);
        return;
      }
      // Named like message:chunk, so a screen that moved to another
      // conversation drops this card instead of drawing it there.
      emit('result:error', sessionIdRef.current ? { ...data, sessionId: sessionIdRef.current } : data);
      finishTurn();
    },

    onComplete: (response: ChatResponse) => {
      if (!deps.callerMarksMainEnded) deps.backgroundTracker?.markMainEnded();
      emit('message:complete', {
        id: response.id,
        sessionId: sessionIdRef.current || response.sessionId,
        role: 'assistant',
        content: response.content,
        timestamp: new Date(),
        usage: response.usage,
      });

      if (response.usage) {
        emit('context:usage', response.usage);
      }

      if (deps.completeNotice) {
        deps.completeNotice(response);
      } else if (notificationService.shouldNotify(stream.sockets.size)) {
        notificationService.notifyComplete(stream.sessionId, response.lastMessage);
      }

      finishTurn();
    },

    // onError: intentionally omitted — callers provide their own
    // onActivity: intentionally omitted — browser-only
  };

  return { callbacks, sessionIdRef, finishTurn };
}
