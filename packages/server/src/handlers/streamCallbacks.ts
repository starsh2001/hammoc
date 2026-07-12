/**
 * Shared stream callback builder for sendMessageWithCallbacks.
 * Used by both browser handleChatSend (websocket.ts) and queue executePrompt (queueService.ts).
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
  SessionMetadata,
  ChatResponse,
} from '@hammoc/shared';
// Type-only import — erased at runtime, so no circular dep with the service
// (consistent with the "injected, not imported" dependency convention below).
import type { McpCallRecorder } from '../services/observabilityService.js';
import type { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('streamCallbacks');

// ---- Dependency interfaces (injected, not imported — avoids circular deps) ----

export interface StreamRef {
  sessionId: string;
  sockets: { size: number };
}

export interface QueueProgress {
  current: number;
  total: number;
}

export interface NotificationRef {
  shouldNotify(socketCount: number): boolean;
  notifyComplete(sessionId: string, lastContent?: string, queueProgress?: QueueProgress): void;
  notifyError(sessionId: string, error: string): void;
}

// ---- Public API ----

export interface CallbackBuilderDeps {
  emit: (event: string, data: unknown) => void;
  stream: StreamRef;
  isResuming: boolean;
  rekeyStream: (newSessionId: string) => void;
  broadcastStreamChange: (sessionId: string, active: boolean) => void;
  notificationService: NotificationRef;
  /** Initial sessionId before SDK resolves the actual one (used as fallback in emit payloads) */
  initialSessionId?: string;
  /** Story 25.7: branch point UUID for edit — included in session:resumed so clients can truncate */
  resumeSessionAt?: string;
  /** Returns current queue progress when running inside queue executor */
  getQueueProgress?: () => QueueProgress | undefined;
  /** Story 25.11: when true, emit 'session:forked' instead of 'session:created'/'session:resumed' */
  isFork?: boolean;
  /** Which conversation engine this turn is running on (resolved at chat:send time). */
  engineMode?: 'sdk' | 'cli';
  /**
   * Story 31.3: optional MCP-call recorder (read-only observability collection).
   * When present, tool-use/result callbacks feed it; the body of args/results is
   * never passed through — only sizes are persisted. Absent on paths that opt
   * out (no behavior change when undefined).
   */
  mcpRecorder?: McpCallRecorder;
  backgroundTracker?: BackgroundTaskTracker;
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
}

export function buildStreamCallbacks(
  deps: CallbackBuilderDeps,
  hooks?: CallbackBuilderHooks,
): BuildResult {
  const { emit, stream, isResuming, resumeSessionAt, rekeyStream, broadcastStreamChange, notificationService, isFork, engineMode } = deps;
  const activity = hooks?.onCallbackActivity;
  const sessionIdRef: SessionIdRef = { current: deps.initialSessionId };

  const callbacks: StreamCallbacks = {
    onSessionInit: (sid: string, metadata: SessionMetadata) => {
      log.debug(`Session initialized: ${sid} (model: ${metadata?.model ?? 'unknown'})`);
      sessionIdRef.current = sid;

      rekeyStream(sid);

      if (isFork) {
        if (!deps.initialSessionId) {
          log.warn('session:forked emitted without originalSessionId — fork request may be missing sessionId');
        }
        emit('session:forked', { sessionId: sid, originalSessionId: deps.initialSessionId || sid, model: metadata?.model, engineMode });
      } else if (isResuming) {
        emit('session:resumed', { sessionId: sid, model: metadata?.model, ...(resumeSessionAt ? { resumeSessionAt } : {}), engineMode });
      } else {
        emit('session:created', { sessionId: sid, model: metadata?.model, engineMode });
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
      deps.mcpRecorder?.onToolResult(toolCallId, result, sessionIdRef.current);
    },

    onCompact: (metadata: CompactMetadata) => {
      activity?.('onCompact');
      emit('system:compact', metadata);
    },

    onToolProgress: (toolUseId: string, elapsedTimeSeconds: number, toolName: string) => {
      activity?.('onToolProgress');
      emit('tool:progress', { toolUseId, elapsedTimeSeconds, toolName });
    },

    onTaskNotification: (data: TaskNotificationData) => {
      activity?.('onTaskNotification');
      deps.backgroundTracker?.trackTaskDone(data.toolUseId);
      emit('system:task-notification', data);
    },

    onTaskStarted: (data: TaskStartedData) => {
      activity?.('onTaskStarted');
      log.debug(`onTaskStarted: taskId=${data.taskId}, toolUseId=${data.toolUseId}, type=${data.taskType}`);
      deps.backgroundTracker?.trackTaskStarted(data.toolUseId);
    },

    onToolUseSummary: (summary: string, precedingToolUseIds: string[]) => {
      activity?.('onToolUseSummary');
      emit('tool:summary', { summary, precedingToolUseIds });
    },

    onAssistantUsage: (usage) => {
      emit('assistant:usage', usage);
    },

    onContextEstimate: (estimatedTokens, contextWindow) => {
      emit('context:estimate', { estimatedTokens, contextWindow });
    },

    onResultError: (data) => {
      emit('result:error', data);
      // Story 31.3 — flush any orphan (started-never-returned) calls on error end.
      deps.mcpRecorder?.onTurnEnd(sessionIdRef.current);
    },

    onComplete: (response: ChatResponse) => {
      deps.backgroundTracker?.markMainEnded();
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

      if (notificationService.shouldNotify(stream.sockets.size)) {
        notificationService.notifyComplete(stream.sessionId, response.content, deps.getQueueProgress?.());
      }

      // Story 31.3 — flush any orphan (started-never-returned) calls at turn end.
      deps.mcpRecorder?.onTurnEnd(sessionIdRef.current);
    },

    // onError: intentionally omitted — callers provide their own
    // onActivity: intentionally omitted — browser-only
  };

  return { callbacks, sessionIdRef };
}
