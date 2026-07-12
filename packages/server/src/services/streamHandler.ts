/**
 * StreamHandler Service
 * Processes SDK streaming responses and dispatches events via callbacks
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChatResponse, TaskNotificationData } from '@hammoc/shared';
import { correctContextWindow, sanitizeToolResultContent } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';
import { parseTaskNotification } from './historyParser.js';
import {
  SDKMessageType,
  ContentBlockType,
  type ParsedSDKMessage,
  type ParsedContentBlock,
  type ParsedInitMessage,
  type ParsedAssistantMessage,
  type ParsedUserMessage,
  type ParsedResultMessage,
  type ParsedSystemMessage,
  type ParsedStreamEventMessage,
  type ParsedToolProgressMessage,
  type ParsedToolUseSummaryMessage,
  type ParsedTextBlock,
  type ParsedToolUseBlock,
  type ParsedToolResultBlock,
  type ParsedThinkingBlock,
  type StreamingState,
  type StreamCallbacks,
  type TrackedToolCall,
  type ToolResult,
  createInitialStreamingState,
} from '@hammoc/shared';

const log = createLogger('streamHandler');

/**
 * Turn-completion source (Story 38.2): the engine's in-flight ledger, surfaced as
 * the Stop hook's `background_tasks[]` snapshot. Kept a server-internal SHAPE so
 * streamHandler stays free of SDK hook types (HookEventBridge implements it).
 */
export interface StopSnapshotSource {
  /**
   * Consume this turn's latest MAIN-thread Stop snapshot (marks it consumed so a
   * later turn cannot reuse it), or `undefined` if none has arrived yet.
   */
  consumeMainStopSnapshot(): { hadInFlight: boolean; backgroundTasks: readonly unknown[] } | undefined;
}

/**
 * Bounded micro-grace (Story 38.2 AC7) for the rare case where the main Stop
 * snapshot has not landed at the instant the result is consumed. The order probe
 * (2026-07-08) showed the main Stop reliably LEADS the result by ~2-5ms, so this
 * is a safety margin against the control-channel/main-stream race flipping — NOT
 * the retired 45s follow-up grace. If Stop still never arrives (engine crash /
 * lost control channel) the turn ends and the poller safety net covers survivors.
 */
export const STOP_SNAPSHOT_GRACE_MS = 250;

/**
 * Second turn-boundary gate: the ack/task_started-fed pending set the websocket
 * and queue paths own (BackgroundTaskTracker satisfies this shape). The Stop
 * ledger alone has a DETERMINISTIC blind spot (verified in production
 * 2026-07-12, TicaDice 4a315e6a): when the LAST in-flight task completes while a
 * generation is still running, its `<task-notification>` sits QUEUED in the
 * engine's input queue — the task is no longer "running/pending" so
 * `background_tasks[]` is already empty at that generation's Stop, yet the
 * injection (observed +5ms after the Stop) is guaranteed to trigger an
 * auto-resume follow-up. The tracker still holds that task (its resolution
 * signal is the notification itself), so gating on BOTH sources holds the turn
 * through the window.
 */
export interface PendingTaskSource {
  readonly pending: number;
}

/**
 * Grace bound for a hold justified ONLY by the tracker (Stop ledger empty).
 * Unlike a ledger hold — where the engine itself promises more work — a
 * tracker-only hold waits for a queued notification to inject and its follow-up
 * generation to start streaming. Injection lands within milliseconds of the
 * Stop; the follow-up's first stream event needs an API roundtrip (TTFT, which
 * can stretch on heavy contexts/retries). Each notification sighting re-arms the
 * window; the first main-chain generation activity cancels it (normal hold until
 * the next result takes over). Expiry ends the turn — covers stopped/failed
 * notifications that never produce a follow-up, and tracker entries whose
 * notification never arrives (engine stall → poller net territory).
 */
export const TRACKER_HOLD_GRACE_MS = 30_000;

// Intentionally duplicated in chatService.ts for file independence
function extractContextWindow(modelUsage?: { [model: string]: { contextWindow: number } }): number {
  if (!modelUsage) return 0;
  const windows = Object.values(modelUsage).map(m => m.contextWindow);
  return windows.length > 0 ? Math.max(...windows) : 0;
}

/**
 * StreamHandler class for processing SDK streaming messages
 */
export class StreamHandler {
  private state: StreamingState;
  private messageIdCounter: number = 0;
  /** Accumulated partial JSON for each content block index */
  private partialJsonByIndex: Map<number, string> = new Map();
  /** Tool ID for each content block index */
  private toolIdByIndex: Map<number, string> = new Map();
  /** Whether stream_event text deltas have been received (to avoid duplicate text from assistant messages) */
  private receivedStreamTextDelta: boolean = false;
  /** Whether stream_event thinking deltas have been received (to avoid duplicate thinking from assistant messages) */
  private receivedStreamThinkingDelta: boolean = false;

  /**
   * Stable per-text-block chunk id. Every delta of ONE text block must carry the
   * SAME messageId: the client re-attaches a delta to its block's segment by id
   * when another card (e.g. a background subagent's tool activity) lands between
   * two deltas — with a fresh id per delta the split is unrecoverable. The block
   * key is (main-chain API message generation, content block index): indexes
   * restart per API message, so message_start advances the generation.
   */
  private apiMessageGeneration: number = 0;
  private currentTextBlockKey: string | null = null;
  private currentTextBlockMessageId: string | null = null;
  /** Same contract for thinking blocks (kept separate — thinking and text never share a block index). */
  private currentThinkingBlockKey: string | null = null;
  private currentThinkingBlockMessageId: string | null = null;

  /** Throttle tracker: last emit time per tool ID for partial input updates */
  private lastPartialEmitByTool: Map<string, number> = new Map();

  /** Running estimate of context window token consumption (updated from assistant usage + tool results) */
  private estimatedContextTokens = 0;
  /** Known context window size from modelUsage (0 until first result arrives) */
  private contextWindowSize = 0;

  /**
   * Turn-boundary source of truth for background work (Story 38.2). When set, a
   * `result` message only ENDS THE TURN if the engine's Stop hook reports nothing
   * in flight (`hadInFlight === false`) — otherwise the stream is held open so the
   * completion notification, the engine's auto-resume follow-up generation, and the
   * further result(s) arrive LIVE (probe-verified on bundled SDK 0.3.191: the
   * generator keeps delivering and ends naturally after the follow-up's final
   * result). Replaces the retired ack-marker `BackgroundTaskTracker.pending` guess.
   */
  private stopSource?: StopSnapshotSource;
  /** AC7 micro-grace bound (overridable for deterministic tests). */
  private stopSnapshotGraceMs: number = STOP_SNAPSHOT_GRACE_MS;

  /**
   * Second turn-boundary gate (see {@link PendingTaskSource}): tracked background
   * tasks not yet resolved by a completion notification. A result only ends the
   * turn when the Stop ledger is empty AND this count is 0 — the tracker covers
   * the queued-notification window the ledger cannot see.
   */
  private pendingSource?: PendingTaskSource;
  /** Tracker-only hold grace bound (overridable for deterministic tests). */
  private trackerHoldGraceMs: number = TRACKER_HOLD_GRACE_MS;
  /**
   * Deadline (epoch ms) of an active tracker-only hold, or null. Set at an
   * intermediate result held on the tracker gate alone; extended by each task
   * notification (injection progressing); cancelled by main-chain generation
   * activity (a follow-up started — the next result re-evaluates); expiry ends
   * the turn with the held result.
   */
  private trackerHoldDeadline: number | null = null;
  /**
   * Task-notification dedupe (toolUseId, or taskId fallback): the same
   * completion can surface BOTH as a stream `system/task_notification` event and
   * as the injected `<task-notification>` user message — onTaskNotification must
   * fire once per task (the tracker resolution is idempotent, but UI emits are not).
   */
  private notifiedTaskKeys: Set<string> = new Set();
  /**
   * Set when this turn ended via tracker-hold grace EXPIRY (not a clean result).
   * The expiry path abandons an in-flight `iterator.next()` — on a RESIDENT
   * engine that parked read sits on the SHARED session iterator and would steal
   * the NEXT turn's first message (async-generator next() calls are FIFO), and a
   * late follow-up could still generate invisibly. The caller (websocket
   * residency reconciliation) MUST therefore evict the resident engine when this
   * is set: close() settles the parked read, kills any not-yet-started follow-up
   * (its notification is already in the JSONL — the next resumed turn sees it),
   * and the next send resumes fresh. Non-resident engines are closed by the
   * chatService finally anyway.
   */
  private _trackerHoldExpired = false;

  /** Whether this turn ended via tracker-hold grace expiry (see field docs). */
  get trackerHoldExpired(): boolean {
    return this._trackerHoldExpired;
  }

  /**
   * @param is1M Whether the request runs at a 1M context window (Opus auto or an
   *   explicit Sonnet `[1m]` opt-in). Drives the contextWindow meter correction —
   *   the SDK's modelUsage key is always the bare id, so it cannot tell 200K from
   *   1M on its own. Defaults to false so non-1M paths report the real window.
   */
  constructor(private readonly is1M: boolean = false) {
    this.state = createInitialStreamingState();
  }

  /**
   * Unescape a JSON string body in ONE left-to-right pass. Sequential chained
   * `.replace()` calls consume backslashes more than once — a literal `\\n` in
   * the source (backslash + n as DATA) collapsed into a real newline because the
   * `\n` pass ran before the `\\` pass. Each escape must be decoded exactly once.
   * A trailing lone backslash / truncated `\uXX` (partial stream) stays as-is.
   */
  private static unescapeJsonString(raw: string): string {
    return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (whole, esc: string) => {
      switch (esc[0]) {
        case 'n': return '\n';
        case 't': return '\t';
        case 'r': return '\r';
        case 'b': return '\b';
        case 'f': return '\f';
        case '"': return '"';
        case '\\': return '\\';
        case '/': return '/';
        case 'u': return esc.length === 5 ? String.fromCharCode(parseInt(esc.slice(1), 16)) : whole;
        default: return whole; // unknown escape — keep verbatim (preview only)
      }
    });
  }

  /**
   * Index of the first UNESCAPED double quote in `raw`, or -1. Walks backslash
   * pairs so an escaped-backslash-then-quote (source `\\"` = data `\` + CLOSING
   * quote) is detected — a single-character lookbehind cannot distinguish it.
   */
  private static findUnescapedQuote(raw: string): number {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\\') { i++; continue; }
      if (raw[i] === '"') return i;
    }
    return -1;
  }

  /**
   * Extract partial fields from incomplete JSON for streaming preview.
   * Called when JSON.parse fails during input_json_delta accumulation.
   * Extracts file_path and content fields using string matching.
   */
  static extractPartialInput(rawJson: string): Record<string, unknown> | null {
    const result: Record<string, unknown> = {};

    // Extract file_path (should be complete early in the stream)
    const pathMatch = rawJson.match(/"file_path"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (pathMatch) result.file_path = StreamHandler.unescapeJsonString(pathMatch[1]);

    // Extract partial content (may be incomplete — no closing quote)
    const contentStart = rawJson.match(/"content"\s*:\s*"/);
    if (contentStart) {
      const start = contentStart.index! + contentStart[0].length;
      let partial = rawJson.slice(start);
      // Remove trailing quote/brace if JSON happened to close
      if (partial.endsWith('"}')) partial = partial.slice(0, -2);
      else if (partial.endsWith('"')) partial = partial.slice(0, -1);
      result.content = StreamHandler.unescapeJsonString(partial);
    }

    // Extract old_string for Edit tool
    const oldStart = rawJson.match(/"old_string"\s*:\s*"/);
    if (oldStart) {
      const start = oldStart.index! + oldStart[0].length;
      const remaining = rawJson.slice(start);
      const closeIdx = StreamHandler.findUnescapedQuote(remaining);
      if (closeIdx !== -1) {
        result.old_string = StreamHandler.unescapeJsonString(remaining.slice(0, closeIdx));
      }
    }

    // Extract new_string for Edit tool
    const newStart = rawJson.match(/"new_string"\s*:\s*"/);
    if (newStart) {
      const start = newStart.index! + newStart[0].length;
      let partial = rawJson.slice(start);
      if (partial.endsWith('"}')) partial = partial.slice(0, -2);
      else if (partial.endsWith('"')) partial = partial.slice(0, -1);
      result.new_string = StreamHandler.unescapeJsonString(partial);
    }

    return Object.keys(result).length > 0 ? result : null;
  }

  /**
   * Get current streaming state
   */
  getState(): StreamingState {
    return this.state;
  }

  /**
   * Reset the handler state
   */
  reset(): void {
    this.state = createInitialStreamingState();
    this.messageIdCounter = 0;
    this.partialJsonByIndex.clear();
    this.toolIdByIndex.clear();
    this.lastPartialEmitByTool.clear();
    this.receivedStreamTextDelta = false;
    this.receivedStreamThinkingDelta = false;
    this.apiMessageGeneration = 0;
    this.currentTextBlockKey = null;
    this.currentTextBlockMessageId = null;
    this.currentThinkingBlockKey = null;
    this.currentThinkingBlockMessageId = null;
    this.estimatedContextTokens = 0;
    this.contextWindowSize = 0;
    this.trackerHoldDeadline = null;
    this.notifiedTaskKeys.clear();
    this._trackerHoldExpired = false;
  }

  /**
   * Generate a unique message ID for stream chunks
   */
  private generateMessageId(): string {
    return `msg-${++this.messageIdCounter}`;
  }

  /**
   * Parse an SDK message into a structured ParsedSDKMessage
   */
  parseMessage(message: SDKMessage): ParsedSDKMessage {
    const type = message.type as string;

    switch (type) {
      case 'init':
        return this.parseInitMessage(message);
      case 'assistant':
        return this.parseAssistantMessage(message);
      case 'user':
        return this.parseUserMessage(message);
      case 'result':
        return this.parseResultMessage(message);
      case 'system':
        return this.parseSystemMessage(message);
      case 'stream_event':
        return this.parseStreamEventMessage(message);
      case 'tool_progress':
        return this.parseToolProgressMessage(message);
      case 'tool_use_summary':
        return this.parseToolUseSummaryMessage(message);
      default:
        // Handle unknown message types gracefully
        return {
          type: SDKMessageType.SYSTEM,
          rawMessage: message,
        } as ParsedSystemMessage;
    }
  }

  /**
   * Parse init message
   */
  private parseInitMessage(message: SDKMessage): ParsedInitMessage {
    const msg = message as unknown as {
      type: 'init';
      session_id: string;
      model?: string;
      cwd?: string;
    };

    return {
      type: SDKMessageType.INIT,
      sessionId: msg.session_id,
      model: msg.model,
      cwd: msg.cwd,
      rawMessage: message,
    };
  }

  /**
   * Parse assistant message with content blocks
   */
  private parseAssistantMessage(message: SDKMessage): ParsedAssistantMessage {
    const msg = message as unknown as {
      type: 'assistant';
      parent_tool_use_id?: string | null;
      message: {
        content: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: unknown;
        }>;
        usage?: {
          input_tokens: number;
          output_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
    };

    const contentBlocks: ParsedContentBlock[] = [];

    if (msg.message?.content && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        const parsed = this.parseContentBlock(block);
        if (parsed) {
          contentBlocks.push(parsed);
        }
      }
    }

    // Extract usage from assistant message (for context window tracking, not billing)
    // Only main chain messages (parent_tool_use_id === null) represent actual context
    const isSidechain = msg.parent_tool_use_id !== null;
    const messageUsage = !isSidechain && msg.message?.usage
      ? {
          inputTokens: msg.message.usage.input_tokens,
          outputTokens: msg.message.usage.output_tokens,
          cacheCreationInputTokens: msg.message.usage.cache_creation_input_tokens ?? 0,
          cacheReadInputTokens: msg.message.usage.cache_read_input_tokens ?? 0,
        }
      : undefined;

    return {
      type: SDKMessageType.ASSISTANT,
      contentBlocks,
      messageUsage,
      rawMessage: message,
    };
  }

  /**
   * Parse user message with content blocks
   */
  private parseUserMessage(message: SDKMessage): ParsedUserMessage {
    const msg = message as unknown as {
      type: 'user';
      message: {
        content: Array<{
          type: string;
          tool_use_id?: string;
          content?: string;
          is_error?: boolean;
        }>;
      };
    };

    const contentBlocks: ParsedContentBlock[] = [];

    if (msg.message?.content && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        const parsed = this.parseContentBlock(block);
        if (parsed) {
          contentBlocks.push(parsed);
        }
      }
    }

    return {
      type: SDKMessageType.USER,
      contentBlocks,
      rawMessage: message,
    };
  }

  /**
   * Parse result message
   */
  private parseResultMessage(message: SDKMessage): ParsedResultMessage {
    const msg = message as unknown as {
      type: 'result';
      subtype: 'success' | 'error_max_turns' | 'error_during_execution' | 'error_max_budget_usd' | 'error_max_structured_output_retries';
      result: string;
      session_id: string;
      uuid: string;
      is_error: boolean;
      errors?: string[];
      num_turns?: number;
      usage?: {
        input_tokens: number;
        output_tokens: number;
        cache_read_input_tokens: number;
        cache_creation_input_tokens: number;
      };
      total_cost_usd?: number;
      modelUsage?: {
        [modelName: string]: {
          contextWindow: number;
          inputTokens: number;
          outputTokens: number;
          cacheReadInputTokens: number;
          cacheCreationInputTokens: number;
          costUSD: number;
          webSearchRequests: number;
        };
      };
    };

    return {
      type: SDKMessageType.RESULT,
      subtype: msg.subtype,
      result: msg.result ?? '',
      sessionId: msg.session_id,
      uuid: msg.uuid,
      isError: msg.is_error,
      errors: msg.errors,
      totalCostUSD: msg.total_cost_usd,
      numTurns: msg.num_turns,
      usage: msg.usage
        ? {
            inputTokens: msg.usage.input_tokens,
            outputTokens: msg.usage.output_tokens,
            cacheReadInputTokens: msg.usage.cache_read_input_tokens ?? 0,
            cacheCreationInputTokens: msg.usage.cache_creation_input_tokens ?? 0,
            totalCostUSD: msg.total_cost_usd ?? 0,
            contextWindow: correctContextWindow(extractContextWindow(msg.modelUsage), this.is1M),
            model: msg.modelUsage ? Object.keys(msg.modelUsage)[0] : undefined,
          }
        : undefined,
      rawMessage: message,
    };
  }

  /**
   * Parse system message (init or compact_boundary)
   */
  private parseSystemMessage(message: SDKMessage): ParsedSystemMessage {
    const msg = message as unknown as {
      type: 'system';
      subtype?: string;
      compact_metadata?: {
        trigger: 'manual' | 'auto';
        pre_tokens: number;
      };
    };

    const parsed: ParsedSystemMessage = {
      type: SDKMessageType.SYSTEM,
      rawMessage: message,
    };

    if (msg.subtype === 'compact_boundary' && msg.compact_metadata) {
      parsed.subtype = 'compact_boundary';
      parsed.compactMetadata = {
        trigger: msg.compact_metadata.trigger,
        preTokens: msg.compact_metadata.pre_tokens,
      };
    }

    if (msg.subtype === 'task_notification') {
      const taskMsg = message as unknown as {
        task_id: string;
        tool_use_id?: string;
        status: 'completed' | 'failed' | 'stopped';
        output_file?: string;
        summary?: string;
      };
      parsed.subtype = 'task_notification';
      parsed.taskNotification = {
        taskId: taskMsg.task_id ?? '',
        status: taskMsg.status ?? 'completed',
        outputFile: taskMsg.output_file,
        summary: taskMsg.summary,
        toolUseId: taskMsg.tool_use_id,
      };
    }

    if (msg.subtype === 'task_started') {
      const taskMsg = message as unknown as {
        task_id: string;
        tool_use_id?: string;
        description?: string;
        task_type?: string;
      };
      parsed.subtype = 'task_started';
      parsed.taskStarted = {
        taskId: taskMsg.task_id ?? '',
        toolUseId: taskMsg.tool_use_id,
        description: taskMsg.description,
        taskType: taskMsg.task_type,
      };
    }

    return parsed;
  }

  /**
   * Parse stream_event message (real-time streaming)
   */
  private parseStreamEventMessage(message: SDKMessage): ParsedStreamEventMessage {
    const msg = message as unknown as {
      type: 'stream_event';
      event: {
        type: string;
        delta?: {
          type: string;
          text?: string;
          partial_json?: string;
        };
        index?: number;
        content_block?: {
          type: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        };
      };
    };

    let textDelta: string | undefined;
    let thinkingDelta: string | undefined;
    let toolUse: { id: string; name: string } | undefined;
    let inputJsonDelta: { index: number; partialJson: string } | undefined;

    // Extract text delta from content_block_delta events
    if (msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'text_delta') {
      textDelta = msg.event.delta.text;
    }

    // Extract thinking delta from content_block_delta events
    if (msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'thinking_delta') {
      thinkingDelta = (msg.event.delta as unknown as { thinking?: string }).thinking;
    }

    // Extract tool_use from content_block_start events
    if (msg.event?.type === 'content_block_start' && msg.event.content_block?.type === 'tool_use') {
      toolUse = {
        id: msg.event.content_block.id ?? '',
        name: msg.event.content_block.name ?? '',
      };
    }

    // Extract input_json_delta for tool input streaming
    if (msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'input_json_delta') {
      inputJsonDelta = {
        index: msg.event.index ?? 0,
        partialJson: msg.event.delta.partial_json ?? '',
      };
    }

    return {
      type: SDKMessageType.STREAM_EVENT,
      eventType: msg.event?.type ?? 'unknown',
      textDelta,
      thinkingDelta,
      toolUse,
      inputJsonDelta,
      rawMessage: message,
    };
  }

  /**
   * Parse tool_progress message
   */
  private parseToolProgressMessage(message: SDKMessage): ParsedToolProgressMessage {
    const msg = message as unknown as {
      type: 'tool_progress';
      tool_use_id: string;
      tool_name: string;
      parent_tool_use_id?: string;
      elapsed_time_seconds: number;
    };

    return {
      type: SDKMessageType.TOOL_PROGRESS,
      toolUseId: msg.tool_use_id,
      toolName: msg.tool_name,
      parentToolUseId: msg.parent_tool_use_id ?? undefined,
      elapsedTimeSeconds: msg.elapsed_time_seconds,
      rawMessage: message,
    };
  }

  /**
   * Parse tool_use_summary message
   */
  private parseToolUseSummaryMessage(message: SDKMessage): ParsedToolUseSummaryMessage {
    const msg = message as unknown as {
      type: 'tool_use_summary';
      summary: string;
      preceding_tool_use_ids: string[];
    };

    return {
      type: SDKMessageType.TOOL_USE_SUMMARY,
      summary: msg.summary ?? '',
      precedingToolUseIds: msg.preceding_tool_use_ids ?? [],
      rawMessage: message,
    };
  }

  /**
   * Parse a content block from assistant or user message
   */
  private parseContentBlock(
    block: Record<string, unknown>
  ): ParsedContentBlock | null {
    const blockType = block.type as string;

    switch (blockType) {
      case 'text':
        return {
          type: ContentBlockType.TEXT,
          text: (block.text as string) ?? '',
        } as ParsedTextBlock;

      case 'tool_use':
        return {
          type: ContentBlockType.TOOL_USE,
          id: (block.id as string) ?? '',
          name: (block.name as string) ?? '',
          input: (block.input as Record<string, unknown>) ?? {},
        } as ParsedToolUseBlock;

      case 'tool_result':
        return {
          type: ContentBlockType.TOOL_RESULT,
          toolUseId: (block.tool_use_id as string) ?? '',
          content: typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c: Record<string, unknown>) => (c.text as string) || '').join('')
              : '',
          isError: (block.is_error as boolean) ?? false,
        } as ParsedToolResultBlock;

      case 'thinking':
        return {
          type: ContentBlockType.THINKING,
          thinking: (block.thinking as string) ?? '',
          signature: (block.signature as string) ?? '',
        } as ParsedThinkingBlock;

      default:
        // Unknown block type - ignore gracefully
        return null;
    }
  }

  /**
   * Process a stream of SDK messages and invoke callbacks
   */
  async processStream(
    generator: AsyncGenerator<SDKMessage, unknown, unknown>,
    callbacks: StreamCallbacks,
    opts?: {
      stopSource?: StopSnapshotSource;
      stopSnapshotGraceMs?: number;
      pendingSource?: PendingTaskSource;
      trackerHoldGraceMs?: number;
    },
  ): Promise<ChatResponse> {
    this.reset();
    this.stopSource = opts?.stopSource;
    if (opts?.stopSnapshotGraceMs !== undefined) this.stopSnapshotGraceMs = opts.stopSnapshotGraceMs;
    this.pendingSource = opts?.pendingSource;
    if (opts?.trackerHoldGraceMs !== undefined) this.trackerHoldGraceMs = opts.trackerHoldGraceMs;

    let finalResponse: ChatResponse = {
      id: '',
      sessionId: '',
      content: '',
      done: false,
      isError: false,
    };
    // Whether a TURN-ENDING result was processed (its onComplete already fired
    // inside handleResult). When the loop exits without one (generator ended
    // mid-hold — e.g. engine death), the post-loop fallback fires onComplete.
    let finalResultSeen = false;

    const iterator = generator[Symbol.asyncIterator]();
    try {
      for (;;) {
        let step: IteratorResult<SDKMessage, unknown>;
        if (this.trackerHoldDeadline === null) {
          step = await iterator.next();
        } else {
          // Tracker-only hold: bound the wait. The abandoned next() (on expiry)
          // is unwound by the finally's fire-and-forget iterator.return().
          const raced = await StreamHandler.raceDeadline(iterator.next(), this.trackerHoldDeadline);
          if (raced === 'expired') {
            // The queued notification never turned into a live follow-up within
            // the grace (stopped/failed notification with no auto-resume, or an
            // engine stall). End the turn with the held result — the post-loop
            // fallback fires onComplete; the poller net covers true survivors.
            // `trackerHoldExpired` tells the caller to EVICT a resident engine:
            // the abandoned iterator.next() above is parked on the shared session
            // iterator and would steal the next turn's first message otherwise.
            this._trackerHoldExpired = true;
            log.warn(`tracker-hold grace expired (${this.trackerHoldGraceMs}ms, ${this.pendingSource?.pending ?? 0} task(s) still tracked) — ending the turn with the held result (resident engine will be evicted)`);
            callbacks.onBackgroundState?.({ waiting: false, pendingCount: 0 });
            break;
          }
          step = raced;
        }
        if (step.done) break;

        const parsed = this.parseMessage(step.value);
        this.processMessage(parsed, callbacks);

        if (parsed.type === SDKMessageType.RESULT) {
          const resultMsg = parsed as ParsedResultMessage;
          finalResponse = {
            id: resultMsg.uuid,
            sessionId: resultMsg.sessionId,
            content: this.state.accumulatedText,
            done: true,
            isError: resultMsg.isError,
            usage: resultMsg.usage,
          };
          // Dual-gate turn boundary: the engine's Stop-hook ledger (gate 1) AND
          // the tracked-task pending set (gate 2). The ledger answers "is work
          // RUNNING"; the tracker additionally covers the queued-notification
          // window — a completed task whose notification has not been injected
          // yet is invisible to the ledger but guarantees a follow-up.
          const inFlight = await this.resolveInFlight(resultMsg);
          // Single source for the amber "background:waiting" card + inactivity
          // timer (AC6): derived from the SAME verdict that gates the turn.
          callbacks.onBackgroundState?.({ waiting: inFlight.hadInFlight, pendingCount: inFlight.pendingCount });
          // Exit at the final result rather than waiting for generator close —
          // the SDK generator may not close promptly after it, and waiting
          // for the next generator.next() could hang indefinitely. Fire onComplete
          // HERE (moved out of handleResult) now that the turn-ending decision is
          // async: only the turn-ending result completes; intermediate holds.
          if (!inFlight.hadInFlight) {
            finalResultSeen = true;
            this.state.isComplete = true;
            callbacks.onComplete?.(finalResponse);
            break;
          }
          if (inFlight.trackerOnly) {
            // Ledger empty but tracked tasks unresolved — the queued-notification
            // window. Hold, but grace-bounded (see TRACKER_HOLD_GRACE_MS).
            this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
            log.info(`intermediate result: Stop ledger empty but ${inFlight.trackerPending} tracked task(s) unresolved (queued-notification window) — holding with ${this.trackerHoldGraceMs}ms grace`);
          } else {
            // The engine's own ledger promises more work — unbounded hold, the
            // live stream delivers the follow-up (Story 38.2 behavior).
            this.trackerHoldDeadline = null;
            log.info(`intermediate result: ${inFlight.pendingCount} background task(s) in flight (Stop hook) — holding the turn open for the live follow-up`);
          }
          continue;
        }
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.state.error = err;
      callbacks.onError?.(err);
      throw err;
    } finally {
      // Fire-and-forget close. At a yield-suspended generator this unwinds it
      // immediately (same as for-await break did); mid-await (grace abandon)
      // the close queues behind the in-flight next() — awaiting it here could
      // block turn finalization on a hung engine.
      void iterator.return?.(undefined)?.catch(() => {});
      this.cleanup();
    }

    // Loop exited without a turn-ending result (the generator ended mid-hold —
    // e.g. engine death). Complete the turn with the last captured result so
    // callers finalize normally; the JSONL poller safety net (websocket/queue
    // layer) picks up surviving tasks.
    if (!finalResultSeen && finalResponse.done) {
      this.state.isComplete = true;
      callbacks.onComplete?.(finalResponse);
    }

    return finalResponse;
  }

  /**
   * Whether background work is still in flight at this result — the turn-boundary
   * verdict. Two gates, both must clear (Story 38.2 + the 2026-07-12 fix):
   *
   * - **Gate 1 — the engine's Stop-hook `background_tasks[]` ledger**: work the
   *   engine reports as running/pending. Consumed per turn; if the snapshot has
   *   not landed yet, wait a bounded micro-grace (AC7). Never arrives → gate open
   *   (crash → poller net).
   * - **Gate 2 — the tracked-task pending set** (task_started / launch acks minus
   *   completion notifications): covers the ledger's deterministic blind spot —
   *   a task that COMPLETED while a generation was running has already left the
   *   ledger, but its `<task-notification>` is still queued and will trigger an
   *   auto-resume follow-up the instant the engine is free (production-verified:
   *   injection +5ms after the Stop). A gate-2-only hold is grace-bounded by the
   *   caller (trackerHoldDeadline) since a stopped/failed notification may never
   *   produce a follow-up.
   *
   * Errors always end the turn (`hadInFlight=false`): a failed engine cannot be
   * trusted to deliver task notifications, so holding would only hang (the
   * poller safety net covers any survivors). No sources at all (unit tests
   * without a bridge/tracker) → end the turn, matching pre-38.2 behavior.
   */
  private async resolveInFlight(
    message: ParsedResultMessage,
  ): Promise<{ hadInFlight: boolean; pendingCount: number; trackerOnly: boolean; trackerPending: number }> {
    if (message.isError) {
      return { hadInFlight: false, pendingCount: 0, trackerOnly: false, trackerPending: 0 };
    }
    let snapshotInFlight = false;
    let snapshotCount = 0;
    let snapshotAnswered = false;
    if (this.stopSource) {
      let snap = this.stopSource.consumeMainStopSnapshot();
      if (!snap) {
        const deadline = Date.now() + this.stopSnapshotGraceMs;
        while (!snap && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          snap = this.stopSource.consumeMainStopSnapshot();
        }
        if (!snap) {
          log.warn(`no main Stop snapshot within ${this.stopSnapshotGraceMs}ms of result — ending turn (crash fallback; poller net covers survivors)`);
        }
      }
      snapshotAnswered = snap !== undefined;
      snapshotInFlight = snap?.hadInFlight ?? false;
      snapshotCount = snap?.backgroundTasks.length ?? 0;
    }
    const trackerPending = this.pendingSource?.pending ?? 0;
    // Gate 2 applies only when gate 1 AFFIRMATIVELY answered empty: a MISSING
    // snapshot means the control channel is suspect (engine crash), and holding
    // on the tracker would wait for notifications a dead engine cannot deliver.
    // End the turn instead (the pre-fix crash fallback) — the tracker still has
    // its pendings, so the poller net engages and watches the JSONL.
    const trackerHolds = snapshotAnswered && !snapshotInFlight && trackerPending > 0;
    const hadInFlight = snapshotInFlight || trackerHolds;
    return {
      hadInFlight,
      pendingCount: hadInFlight ? Math.max(snapshotCount, trackerPending) : snapshotCount,
      trackerOnly: trackerHolds,
      trackerPending,
    };
  }

  /**
   * Race a generator step against a tracker-hold deadline. Resolves 'expired'
   * when the deadline passes first; the pending step promise is abandoned to the
   * caller's teardown (iterator.return queues behind it — the documented
   * "grace abandon" shape in processStream's finally).
   */
  private static raceDeadline<T>(step: Promise<T>, deadline: number): Promise<T | 'expired'> {
    const ms = deadline - Date.now();
    if (ms <= 0) return Promise.resolve('expired');
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), ms);
    });
    return Promise.race([step, expiry]).finally(() => {
      if (timer) clearTimeout(timer);
    }) as Promise<T | 'expired'>;
  }

  /**
   * Process a single parsed message and invoke appropriate callbacks
   */
  private processMessage(
    message: ParsedSDKMessage,
    callbacks: StreamCallbacks
  ): void {
    // Fire activity callback for every SDK message (timeout reset)
    callbacks.onActivity?.(message.type);

    // An active tracker-only hold waits for the queued notification's follow-up
    // to START. Main-chain generation activity IS that start — cancel the grace;
    // the follow-up's own result re-evaluates the boundary (normal hold).
    // Sidechain records (a still-running subagent's activity) must not cancel.
    if (
      this.trackerHoldDeadline !== null &&
      (message.type === SDKMessageType.ASSISTANT || message.type === SDKMessageType.STREAM_EVENT) &&
      !(message.rawMessage as { parent_tool_use_id?: string | null }).parent_tool_use_id
    ) {
      this.trackerHoldDeadline = null;
      log.info('tracker-hold: main-chain generation activity detected — grace cancelled, holding until its result');
    }

    switch (message.type) {
      case SDKMessageType.INIT:
        this.handleInit(message, callbacks);
        break;

      case SDKMessageType.ASSISTANT:
        this.handleAssistant(message, callbacks);
        break;

      case SDKMessageType.USER:
        this.handleUser(message, callbacks);
        break;

      case SDKMessageType.RESULT:
        this.handleResult(message, callbacks);
        break;

      case SDKMessageType.SYSTEM:
        this.handleSystem(message as ParsedSystemMessage, callbacks);
        break;

      case SDKMessageType.STREAM_EVENT:
        this.handleStreamEvent(message as ParsedStreamEventMessage, callbacks);
        break;

      case SDKMessageType.TOOL_PROGRESS:
        this.handleToolProgress(message as ParsedToolProgressMessage, callbacks);
        break;

      case SDKMessageType.TOOL_USE_SUMMARY:
        this.handleToolUseSummary(message as ParsedToolUseSummaryMessage, callbacks);
        break;
    }
  }

  /**
   * Handle init message - extract session info
   */
  private handleInit(
    message: ParsedInitMessage,
    callbacks: StreamCallbacks
  ): void {
    this.state.sessionId = message.sessionId;
    this.state.metadata = {
      model: message.model,
      cwd: message.cwd,
    };

    // Reset context window so stale value from a prior session doesn't leak.
    // Stays 0 until the first result message provides the real value from modelUsage.
    this.contextWindowSize = 0;

    callbacks.onSessionInit?.(message.sessionId, this.state.metadata);

    // If there's buffered text from before init, send it now
    if (this.state.accumulatedText && this.receivedStreamTextDelta) {
      callbacks.onTextChunk?.({
        sessionId: message.sessionId,
        messageId: this.generateMessageId(),
        content: this.state.accumulatedText,
        done: false,
      });
    }
  }

  /**
   * Handle assistant message - process text and tool_use blocks
   */
  private handleAssistant(
    message: ParsedAssistantMessage,
    callbacks: StreamCallbacks
  ): void {
    // Fallback: extract session_id from assistant message if not yet set
    const rawSessionId = (message.rawMessage as unknown as { session_id?: string }).session_id;
    if (rawSessionId && !this.state.sessionId) {
      this.state.sessionId = rawSessionId;
      this.state.metadata = this.state.metadata || {};
      callbacks.onSessionInit?.(rawSessionId, this.state.metadata);
    }

    // Sidechain (subagent) assistant messages arrive on the parent stream as COMPLETED
    // records (probe-verified: `assistant [text] parent_tool_use_id=…` lands mid-turn;
    // sidechains never emit stream_event deltas). Their tool_use blocks stay visible as
    // live activity cards, but their TEXT/THINKING must not masquerade as main-chain
    // prose: outside the delta-dedup window (a background agent finishing before the new
    // turn's first main text delta) handleTextBlock would emit subagent text as a main
    // assistant card and pollute accumulatedText.
    const isSidechainMsg = Boolean(
      (message.rawMessage as unknown as { parent_tool_use_id?: string | null }).parent_tool_use_id,
    );

    for (const block of message.contentBlocks) {
      if (block.type === ContentBlockType.THINKING) {
        // Skip if stream_event thinking deltas already handled this (avoids double emission)
        if (!isSidechainMsg && !this.receivedStreamThinkingDelta) {
          callbacks.onThinking?.(block.thinking);
        }
      } else if (block.type === ContentBlockType.TEXT) {
        if (!isSidechainMsg) {
          this.handleTextBlock(block, callbacks);
        }
      } else if (block.type === ContentBlockType.TOOL_USE) {
        this.handleToolUseBlock(block, callbacks);
      }
    }

    // Emit assistant message usage for context window tracking (main chain only)
    if (message.messageUsage) {
      callbacks.onAssistantUsage?.(message.messageUsage);
      // Update running estimate: input context + output tokens (output will be part of next turn's input)
      const u = message.messageUsage;
      this.estimatedContextTokens = u.inputTokens + u.cacheCreationInputTokens + u.cacheReadInputTokens + u.outputTokens;
    }
  }

  /**
   * Handle text content block
   * Skip if stream_event text deltas already handled this text (avoids double emission)
   */
  private handleTextBlock(
    block: ParsedTextBlock,
    callbacks: StreamCallbacks
  ): void {
    // When stream_event text deltas are active, assistant message text blocks
    // contain the same accumulated text — skip to avoid duplicate output
    if (this.receivedStreamTextDelta) {
      return;
    }

    // Claude Code emits "(no content)" placeholder for thinking-only turns — skip
    if (block.text.trim() === '(no content)') {
      return;
    }
    this.state.accumulatedText += block.text;

    callbacks.onTextChunk?.({
      sessionId: this.state.sessionId ?? '',
      messageId: this.generateMessageId(),
      content: block.text,
      done: false,
    });
  }

  /**
   * Handle tool_use content block.
   * Skip if stream_event content_block_start already emitted this tool
   * (avoids double emission — same pattern as text/thinking dedup).
   */
  private handleToolUseBlock(
    block: ParsedToolUseBlock,
    callbacks: StreamCallbacks
  ): void {
    // If content_block_start already registered this tool, update input but skip re-emit
    if (this.state.pendingToolCalls.has(block.id)) {
      const existing = this.state.pendingToolCalls.get(block.id)!;
      // Assistant message block may carry the full input (content_block_start had empty {})
      if (block.input && Object.keys(block.input).length > 0) {
        existing.input = block.input;
        callbacks.onToolInputUpdate?.(block.id, block.input);
      }
      return;
    }

    const toolCall: TrackedToolCall = {
      id: block.id,
      name: block.name,
      input: block.input,
      status: 'pending',
    };

    this.state.pendingToolCalls.set(block.id, toolCall);
    // Pass a snapshot to prevent mutation issues
    callbacks.onToolUse?.({ ...toolCall });
  }

  /**
   * Handle user message - process tool_result blocks
   */
  private handleUser(
    message: ParsedUserMessage,
    callbacks: StreamCallbacks
  ): void {
    // Check if this is a main-chain message (sidechain tool results don't affect main context)
    const rawMsg = message.rawMessage as { parent_tool_use_id?: string | null };
    const isMainChain = !rawMsg.parent_tool_use_id;

    for (const block of message.contentBlocks) {
      if (block.type === ContentBlockType.TOOL_RESULT) {
        this.handleToolResultBlock(block, callbacks);

        // Estimate tokens added by tool result content (main chain only)
        if (isMainChain && this.estimatedContextTokens > 0) {
          const contentLength = block.content?.length || 0;
          // Rough estimate: ~4 chars per token for English/code, slightly less for JSON
          this.estimatedContextTokens += Math.ceil(contentLength / 4);
        }
      } else if (isMainChain && block.type === ContentBlockType.TEXT) {
        // The engine injects a background task's completion as a
        // `<task-notification>` user message (queued while a generation was
        // running, injected the moment the engine is free). Surface it through
        // the same callback as the stream's system/task_notification event —
        // it resolves the tracker's pending entry (turn-boundary gate 2) and
        // feeds the same UI emit, deduped against the system-event form.
        // ID-less notifications are NOT emitted (same guard as the poller): the
        // callback's no-id fallback removes an ARBITRARY tracker entry, which
        // would punch a hole in gate 2. Requiring the tool-use-id also shrinks
        // the pasted-notification-lookalike surface to exact live-id collisions.
        const notif = parseTaskNotification((block as ParsedTextBlock).text);
        if (notif?.toolUseId) {
          this.emitTaskNotification(
            { taskId: notif.taskId, status: notif.status, summary: notif.summary, toolUseId: notif.toolUseId },
            callbacks,
          );
        }
      }
    }

    // Emit updated context estimate after processing main-chain tool results
    if (isMainChain && this.estimatedContextTokens > 0) {
      callbacks.onContextEstimate?.(this.estimatedContextTokens, this.contextWindowSize);
    }
  }

  /**
   * Handle tool_result content block
   */
  private handleToolResultBlock(
    block: ParsedToolResultBlock,
    callbacks: StreamCallbacks
  ): void {
    const rawContent = typeof block.content === 'string' ? block.content : '';
    const cleanContent = sanitizeToolResultContent(rawContent);
    const result: ToolResult = {
      success: !block.isError,
      output: block.isError ? undefined : cleanContent,
      error: block.isError ? cleanContent : undefined,
    };

    // Move tool call from pending to completed
    const pendingCall = this.state.pendingToolCalls.get(block.toolUseId);
    if (pendingCall) {
      pendingCall.status = 'completed';
      pendingCall.result = result;
      this.state.pendingToolCalls.delete(block.toolUseId);
      this.state.completedToolCalls.set(block.toolUseId, pendingCall);
    }

    callbacks.onToolResult?.(block.toolUseId, result);
  }

  /**
   * Handle stream_event message - real-time text and tool streaming
   */
  private handleStreamEvent(
    message: ParsedStreamEventMessage,
    callbacks: StreamCallbacks
  ): void {
    // Extract session_id from SDKPartialAssistantMessage (available on all stream_event messages)
    // The SDK does NOT send a separate 'init' message — session_id is carried on stream_event/assistant/result
    const rawSessionId = (message.rawMessage as unknown as { session_id?: string }).session_id;
    if (rawSessionId && !this.state.sessionId) {
      this.state.sessionId = rawSessionId;
      this.state.metadata = this.state.metadata || {};
      callbacks.onSessionInit?.(rawSessionId, this.state.metadata);
    }

    // Sidechain (subagent) stream events must not disturb the main chain's
    // text-block key — their message_start/indexes belong to a different stream.
    const rawEvent = message.rawMessage as unknown as {
      parent_tool_use_id?: string | null;
      event?: { index?: number };
    };
    const isMainChain = !rawEvent.parent_tool_use_id;

    // A new API message begins: content block indexes restart at 0, so advance
    // the generation to keep text-block keys unique across messages.
    if (message.eventType === 'message_start' && isMainChain) {
      this.apiMessageGeneration++;
    }

    // Process thinking deltas — same block-stable id contract as text deltas, so an
    // interleaved card (background subagent activity) can't split a thinking card either.
    if (message.thinkingDelta) {
      this.receivedStreamThinkingDelta = true;
      let thinkingMessageId: string | undefined;
      if (isMainChain) {
        const blockKey = `${this.apiMessageGeneration}:${rawEvent.event?.index ?? 0}`;
        if (this.currentThinkingBlockKey !== blockKey || !this.currentThinkingBlockMessageId) {
          this.currentThinkingBlockKey = blockKey;
          this.currentThinkingBlockMessageId = this.generateMessageId();
        }
        thinkingMessageId = this.currentThinkingBlockMessageId;
      }
      callbacks.onThinking?.(message.thinkingDelta, undefined, thinkingMessageId);
    }

    // Process text deltas
    if (message.textDelta) {
      this.receivedStreamTextDelta = true;
      this.state.accumulatedText += message.textDelta;

      // One messageId per text BLOCK (not per delta): the client merges chunks
      // by id, so deltas re-attach to their segment even when a tool/thinking
      // card (e.g. background subagent activity) interleaves mid-block.
      let messageId: string;
      if (isMainChain) {
        const blockKey = `${this.apiMessageGeneration}:${rawEvent.event?.index ?? 0}`;
        if (this.currentTextBlockKey !== blockKey || !this.currentTextBlockMessageId) {
          this.currentTextBlockKey = blockKey;
          this.currentTextBlockMessageId = this.generateMessageId();
        }
        messageId = this.currentTextBlockMessageId;
      } else {
        messageId = this.generateMessageId();
      }

      // Always emit - websocket.ts uses actualSessionId fallback
      callbacks.onTextChunk?.({
        sessionId: this.state.sessionId ?? '',
        messageId,
        content: message.textDelta,
        done: false,
      });
    }

    // Process tool_use from content_block_start
    if (message.toolUse) {
      const toolCall: TrackedToolCall = {
        id: message.toolUse.id,
        name: message.toolUse.name,
        input: {}, // Input will be filled later from input_json_delta
        status: 'pending',
      };

      this.state.pendingToolCalls.set(message.toolUse.id, toolCall);
      callbacks.onToolUse?.({ ...toolCall });

      // Track tool ID by index from the raw message
      const rawMsg = message.rawMessage as { event?: { index?: number } };
      const index = rawMsg.event?.index ?? 0;
      this.toolIdByIndex.set(index, message.toolUse.id);
      this.partialJsonByIndex.set(index, '');
    }

    // Process input_json_delta for tool input streaming
    if (message.inputJsonDelta) {
      const { index, partialJson } = message.inputJsonDelta;

      // Accumulate partial JSON for this content block
      const currentJson = this.partialJsonByIndex.get(index) ?? '';
      const updatedJson = currentJson + partialJson;
      this.partialJsonByIndex.set(index, updatedJson);

      const toolId = this.toolIdByIndex.get(index);

      // Try to parse accumulated JSON (may fail if incomplete)
      try {
        const parsedInput = JSON.parse(updatedJson) as Record<string, unknown>;

        if (toolId) {
          // Update pending tool call with parsed input
          const pendingCall = this.state.pendingToolCalls.get(toolId);
          if (pendingCall) {
            pendingCall.input = parsedInput;
          }

          log.debug(`input_json_delta COMPLETE: toolId=${toolId}, keys=${Object.keys(parsedInput).join(',')}`);
          // Invoke callback with parsed input
          callbacks.onToolInputUpdate?.(toolId, parsedInput);
        }
      } catch {
        // JSON incomplete — extract partial fields for streaming preview (throttled to 200ms)
        if (toolId) {
          const now = Date.now();
          const lastEmit = this.lastPartialEmitByTool.get(toolId) ?? 0;
          if (now - lastEmit >= 200) {
            const partial = StreamHandler.extractPartialInput(updatedJson);
            if (partial) {
              this.lastPartialEmitByTool.set(toolId, now);
              log.verbose(`input_json_delta PARTIAL: toolId=${toolId}, keys=${Object.keys(partial).join(',')}, jsonLen=${updatedJson.length}`);
              callbacks.onToolInputUpdate?.(toolId, partial);
            }
          }
        }
      }
    }
  }

  /**
   * Handle system message - detect compact_boundary
   */
  private handleSystem(
    message: ParsedSystemMessage,
    callbacks: StreamCallbacks
  ): void {
    // Extract session_id and metadata from system/init message (the FIRST SDK message)
    const raw = message.rawMessage as unknown as { subtype?: string; tools?: string[]; session_id?: string; model?: string };
    if (raw.subtype === 'init') {
      if (raw.tools) {
        log.debug(`Available tools: ${raw.tools.join(', ')}`);
        const hasMcpAsk = raw.tools.some(t => t.includes('AskUserQuestion'));
        log.debug(`AskUserQuestion available: ${hasMcpAsk}`);
      }
      // system/init is the first SDK message — extract session_id for early URL navigation
      if (raw.session_id && !this.state.sessionId) {
        this.state.sessionId = raw.session_id;
        this.state.metadata = { model: raw.model };
        callbacks.onSessionInit?.(raw.session_id, this.state.metadata);
      }
    }

    if (message.subtype === 'compact_boundary' && message.compactMetadata) {
      // Sync running estimate with actual pre-compact token count from SDK
      if (message.compactMetadata.preTokens > 0) {
        this.estimatedContextTokens = message.compactMetadata.preTokens;
      }
      callbacks.onCompact?.(message.compactMetadata);
    }

    if (message.subtype === 'task_notification' && message.taskNotification) {
      this.emitTaskNotification(message.taskNotification, callbacks);
    }

    if (message.subtype === 'task_started' && message.taskStarted) {
      callbacks.onTaskStarted?.(message.taskStarted);
    }
  }

  /**
   * Handle tool_progress message - update elapsed time for a running tool
   */
  private handleToolProgress(
    message: ParsedToolProgressMessage,
    callbacks: StreamCallbacks
  ): void {
    callbacks.onToolProgress?.(message.toolUseId, message.elapsedTimeSeconds, message.toolName);
  }

  /**
   * Handle tool_use_summary message - summary of preceding tool calls
   */
  private handleToolUseSummary(
    message: ParsedToolUseSummaryMessage,
    callbacks: StreamCallbacks
  ): void {
    callbacks.onToolUseSummary?.(message.summary, message.precedingToolUseIds);
  }

  /**
   * Handle result message - stream completion
   */
  private handleResult(
    message: ParsedResultMessage,
    callbacks: StreamCallbacks
  ): void {
    // Update known context window size from result's modelUsage
    if (message.usage?.contextWindow && message.usage.contextWindow > 0) {
      this.contextWindowSize = message.usage.contextWindow;
    }

    // Dispatch error details for error subtypes (before onComplete)
    if (message.isError && message.subtype !== 'success') {
      callbacks.onResultError?.({
        subtype: message.subtype,
        errors: message.errors,
        totalCostUSD: message.totalCostUSD,
        numTurns: message.numTurns,
        result: message.result,
      });
    }

    // Completion (message:complete / deferred notifyComplete / queue advance)
    // is NOT fired here anymore (Story 38.2): whether this result ENDS the turn
    // is decided asynchronously in processStream from the engine's Stop hook,
    // AFTER this synchronous per-message dispatch. processStream fires onComplete
    // at the turn-ending result; an intermediate result (background_tasks[] still
    // in flight) fires nothing — the auto-resume follow-up is still coming.
    // The context-window update + onResultError dispatch above still run for
    // every result, unchanged.
  }

  /**
   * Fire onTaskNotification exactly once per task. The same completion can
   * surface twice — as a stream `system/task_notification` event AND as the
   * injected `<task-notification>` user message — and both must resolve the
   * tracker (idempotent there), but the UI emit must not double. While a
   * tracker-only hold is active, a sighting proves the injection chain is
   * progressing — re-arm the grace for the follow-up generation to start.
   */
  private emitTaskNotification(data: TaskNotificationData, callbacks: StreamCallbacks): void {
    const key = data.toolUseId || data.taskId;
    if (key) {
      if (this.notifiedTaskKeys.has(key)) return;
      this.notifiedTaskKeys.add(key);
    }
    if (this.trackerHoldDeadline !== null) {
      this.trackerHoldDeadline = Date.now() + this.trackerHoldGraceMs;
      log.info(`tracker-hold: task notification sighted (${key || 'no-id'}) — grace re-armed for the follow-up start`);
    }
    callbacks.onTaskNotification?.(data);
  }

  /**
   * Cleanup resources after stream processing
   */
  private cleanup(): void {
    // Clear pending tool calls that weren't completed
    this.state.pendingToolCalls.clear();
  }
}
