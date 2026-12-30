/**
 * Streaming Types for StreamHandler
 * Types for processing SDK streaming responses
 */

import type { StreamChunk, ToolCall, ChatResponse, ChatUsage, CodexSessionSettings, EngineProvider } from './sdk.js';
import type { ImageRef } from './message.js';

// ===== Message Type Enums =====

/**
 * SDK message types (top-level SDKMessage.type)
 */
export enum SDKMessageType {
  INIT = 'init',
  ASSISTANT = 'assistant',
  USER = 'user',
  RESULT = 'result',
  SYSTEM = 'system',
  STREAM_EVENT = 'stream_event',
  TOOL_PROGRESS = 'tool_progress',
  TOOL_USE_SUMMARY = 'tool_use_summary',
}

/**
 * Content block types (within assistant/user messages)
 */
export enum ContentBlockType {
  TEXT = 'text',
  TOOL_USE = 'tool_use',
  TOOL_RESULT = 'tool_result',
  THINKING = 'thinking',
}

// ===== Content Block Interfaces =====

/**
 * Base interface for parsed content blocks
 */
interface ParsedContentBlockBase {
  type: ContentBlockType;
}

/**
 * Parsed text content block
 */
export interface ParsedTextBlock extends ParsedContentBlockBase {
  type: ContentBlockType.TEXT;
  text: string;
}

/**
 * Parsed tool_use content block
 */
export interface ParsedToolUseBlock extends ParsedContentBlockBase {
  type: ContentBlockType.TOOL_USE;
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/**
 * Parsed tool_result content block
 */
export interface ParsedToolResultBlock extends ParsedContentBlockBase {
  type: ContentBlockType.TOOL_RESULT;
  toolUseId: string;
  content: string;
  isError: boolean;
}

/**
 * Parsed thinking content block
 */
export interface ParsedThinkingBlock extends ParsedContentBlockBase {
  type: ContentBlockType.THINKING;
  thinking: string;
  signature: string;
}

/**
 * Union type for all parsed content blocks
 */
export type ParsedContentBlock =
  | ParsedTextBlock
  | ParsedToolUseBlock
  | ParsedToolResultBlock
  | ParsedThinkingBlock;

// ===== Parsed Message Interfaces =====

/**
 * Base interface for parsed SDK messages
 */
export interface ParsedSDKMessageBase {
  type: SDKMessageType;
  rawMessage: unknown;
}

/**
 * Parsed init message
 */
export interface ParsedInitMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.INIT;
  sessionId: string;
  model?: string;
  cwd?: string;
}

/**
 * Parsed assistant message
 */
export interface ParsedAssistantMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.ASSISTANT;
  contentBlocks: ParsedContentBlock[];
  /** Usage from assistant message (main chain only, for context tracking) */
  messageUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
  /**
   * SDK API-error marker (SDKAssistantMessage.error): set when this assistant
   * message wraps a FAILED API call (synthetic engine notice, not a model
   * response) — e.g. 'rate_limit', 'billing_error', 'overloaded'. The engine
   * may never follow it with a result message, so the stream consumer must
   * treat a main-chain occurrence as turn-ending.
   */
  apiError?: string;
  /** True when produced by a subagent sidechain (parent_tool_use_id set). */
  isSidechain?: boolean;
  /** Wire uuid of the assistant message (id attribution for an error-final response). */
  uuid?: string;
}

/**
 * Parsed user message
 */
export interface ParsedUserMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.USER;
  contentBlocks: ParsedContentBlock[];
}

/**
 * Parsed result message
 */
export interface ParsedResultMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.RESULT;
  subtype: 'success' | 'error_max_turns' | 'error_during_execution' | 'error_max_budget_usd' | 'error_max_structured_output_retries';
  result: string;
  sessionId: string;
  uuid: string;
  isError: boolean;
  usage?: ChatUsage;
  /** Error details (for error subtypes) */
  errors?: string[];
  /** Total cost for this session */
  totalCostUSD?: number;
  /** Number of turns used */
  numTurns?: number;
  /**
   * Why the engine refused to start (SDK `startup_failure_reason`) — set only on the
   * zeroed error result an engine writes before exiting on a known startup failure;
   * `errors` then carries the engine's own explanation. Kept as a string: the SDK's
   * list of reasons grows, and every one of them is the same shape to Hammoc.
   */
  startupFailureReason?: string;
}

/**
 * Parsed system message
 */
/** Task notification data from system subtype */
export interface TaskNotificationData {
  taskId: string;
  /**
   * Story 47.4 (AC1): NOT a closed union. The SDK declares three values on its
   * task_notification type but the same engine writes `killed` in the injected
   * text form, and pinning the three here is what made an unknown status look
   * like "not a notification" all the way down the chain. Renderers interpolate
   * this value, so an unknown one displays as itself in the neutral bucket.
   * The wire event's field names and shape are unchanged — only the value range.
   */
  status: string;
  outputFile?: string;
  summary?: string;
  toolUseId?: string;
}

/** Task started data from system subtype — the engine announces every background
 *  task launch (Bash/Agent run_in_background, engine-initiated async agents, …) */
export interface TaskStartedData {
  taskId: string;
  toolUseId?: string;
  description?: string;
  taskType?: string;
}

/**
 * An engine status line the user should see that no model output carries: API
 * retries, a refused response answered by a fallback model, a refusal that ended
 * the turn. Live from the SDK's system messages, on reload from the transcript.
 */
export type EngineNotice =
  | {
      kind: 'api_retry';
      /** Latest attempt — a run of retries folds into one notice */
      attempt: number;
      maxRetries: number;
      /** One short line per attempt, oldest first */
      errors: string[];
    }
  | { kind: 'model_fallback'; fromModel?: string; toModel?: string; message?: string }
  | { kind: 'model_refusal'; model?: string; message?: string }
  /**
   * RU-01.1.2 v2 #15: the conversation's model was switched (the engine's `/model <id>`
   * command record, written on a live switch or a typed `/model`). History only — the
   * live screen gets it from the turn-end canonical. `model` is the id the engine was
   * given, `[1m]` included when it was sent with it. `oneM`: whether it runs at 1M, judged by
   * the server for the session's engine (1M can be off for it — the id alone cannot say;
   * RU-01.1.2 v2 verify13 신규-B). Absent = not judged, shown without "1M".
   */
  | { kind: 'model_switch'; model: string; oneM?: boolean }
  /**
   * Codex 0.177+: the engine marked an answer to be hidden (replaced by a wellbeing
   * helpline) or blocked (`reason`: `protection` / `cyber`) — `agentMessage.moderation.display`.
   * Stands where the answer would; the answer text itself is not shown.
   */
  | { kind: 'answer_withheld'; mode: 'hide' | 'block'; reason?: string }
  | {
      /** Codex approval auto-review verdict (BS-44) — one per reviewed action */
      kind: 'auto_review';
      /** Terminal review state (schema 0.159.3: approved / denied / timedOut / aborted) */
      status: string;
      /** low / medium / high / critical */
      riskLevel?: string;
      /** unknown / low / medium / high */
      userAuthorization?: string;
      /** What was reviewed: the MCP tool name, the command, the files, the host */
      target: string;
      rationale?: string;
    }
  | {
      /**
       * BS-46 · SR-D v2 #5: the engine fallback sent this conversation's failed message
       * to a new conversation on the other engine. Never from the engine — Hammoc's own
       * record (`.hammoc/session-handoffs.json`), placed in the failed conversation's
       * history at the moment it moved, so a screen that opens it later sees where the
       * message went.
       */
      kind: 'engine_handoff';
      fromProvider: EngineProvider;
      toProvider: EngineProvider;
      toSessionId: string;
      /** limit = a usage/rate limit; error = another engine failure */
      reason: 'limit' | 'error';
    };

export interface ParsedSystemMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.SYSTEM;
  subtype?: 'init' | 'compact_boundary' | 'task_notification' | 'task_started' | 'engine_notice';
  compactMetadata?: CompactMetadata;
  taskNotification?: TaskNotificationData;
  taskStarted?: TaskStartedData;
  engineNotice?: EngineNotice;
}

/**
 * Parsed stream event message (real-time streaming)
 */
export interface ParsedStreamEventMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.STREAM_EVENT;
  eventType: string;
  textDelta?: string;
  /** Thinking delta from thinking_delta event */
  thinkingDelta?: string;
  /** Tool use info from content_block_start event */
  toolUse?: {
    id: string;
    name: string;
  };
  /** Partial JSON for tool input from input_json_delta event */
  inputJsonDelta?: {
    index: number;
    partialJson: string;
  };
}

/**
 * Parsed tool_progress message
 */
export interface ParsedToolProgressMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.TOOL_PROGRESS;
  toolUseId: string;
  toolName: string;
  parentToolUseId?: string;
  elapsedTimeSeconds: number;
}

/**
 * Parsed tool_use_summary message
 */
export interface ParsedToolUseSummaryMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.TOOL_USE_SUMMARY;
  summary: string;
  precedingToolUseIds: string[];
}

/**
 * Union type for all parsed SDK messages
 */
export type ParsedSDKMessage =
  | ParsedInitMessage
  | ParsedAssistantMessage
  | ParsedUserMessage
  | ParsedResultMessage
  | ParsedSystemMessage
  | ParsedStreamEventMessage
  | ParsedToolProgressMessage
  | ParsedToolUseSummaryMessage;

// ===== Streaming State =====

/**
 * Tool call status for tracking
 */
type ToolCallStatus = 'pending' | 'completed';

/**
 * Extended tool call with status tracking
 */
export interface TrackedToolCall extends ToolCall {
  status: ToolCallStatus;
  result?: ToolResult;
}

/**
 * Tool execution result
 */
export interface ToolResult {
  success: boolean;
  output?: string;
  error?: string;
  /**
   * Images the tool produced, as URL references into the session's image
   * directory — never inline bytes. Some tools answer with a picture rather
   * than text (Codex `imageGeneration`, MCP tools returning image content
   * blocks), and `output` alone can only describe one, not show it. The
   * producer materializes the bytes through imageStorageService first, so what
   * travels here is a handful of short URLs; a megabyte of base64 on the stream
   * is exactly the failure this field replaces.
   */
  images?: ImageRef[];
}

/**
 * Session metadata from init message
 */
export interface SessionMetadata {
  model?: string;
  cwd?: string;
  codexSettings?: CodexSessionSettings;
}

/**
 * Streaming state for tracking session progress
 */
export interface StreamingState {
  sessionId: string | null;
  metadata: SessionMetadata;
  accumulatedText: string;
  pendingToolCalls: Map<string, TrackedToolCall>;
  completedToolCalls: Map<string, TrackedToolCall>;
  isComplete: boolean;
  error?: Error;
}

// ===== Callback Interfaces =====

/**
 * Callbacks for stream processing events
 */
export interface StreamCallbacks {
  onSessionInit?: (sessionId: string, metadata: SessionMetadata) => void;
  // Story 37.11 (AC4): `onTextChunk`/`onToolUse` carry the provisional flag on their struct
  // (StreamChunk.provisional / TrackedToolCall.provisional); thinking/result have no struct so
  // it rides an extra optional param. The CLI engine sets it true on the grid-scrape (provisional)
  // path and leaves it unset on the file-drain / reload (authoritative) path — the two paths share
  // these callbacks, so the SOURCE must be passed explicitly, not inferred from callback identity.
  onTextChunk?: (chunk: StreamChunk) => void;
  /**
   * `messageId` is the block-stable chunk id (same contract as StreamChunk.messageId):
   * every delta of ONE thinking block carries the SAME id so the client can re-attach
   * a delta to its block's card when another card interleaves mid-block. Emitters that
   * deliver whole blocks (CLI drain, poller re-broadcast) may omit it.
   */
  onThinking?: (content: string, provisional?: boolean, messageId?: string) => void;
  onToolUse?: (toolCall: TrackedToolCall) => void;
  onToolInputUpdate?: (toolCallId: string, input: Record<string, unknown>) => void;
  onToolResult?: (toolCallId: string, result: ToolResult, provisional?: boolean) => void;
  onComplete?: (response: ChatResponse) => void;
  onError?: (error: Error) => void;
  onCompact?: (metadata: CompactMetadata) => void;
  onToolProgress?: (toolUseId: string, elapsedTimeSeconds: number, toolName: string) => void;
  onTaskNotification?: (data: TaskNotificationData) => void;
  /** Fired when the engine launches a background task (task_started system message) */
  onTaskStarted?: (data: TaskStartedData) => void;
  /**
   * Turn-boundary background-work state, derived from the DUAL-GATE verdict
   * (Epic 38, Story 38.2 + the 2026-07-12 queued-notification fix): the engine's
   * Stop-hook `background_tasks[]` snapshot OR'd with the tracked-task pending
   * set. Fired at each result the stream consumer processes: `waiting` reflects
   * whether work is still in flight by either gate (amber card on),
   * `pendingCount` is the larger of the two counts. Single source for the
   * `background:waiting` emit + inactivity-timer pause/resume.
   * `waitingElapsedMs` (waiting:true only): how long THIS wait has run at the emit,
   * measured by the server from the verdict that first raised it — a follow-up that
   * only lowers the card while the same work keeps running does not restart it.
   */
  onBackgroundState?: (state: { waiting: boolean; pendingCount: number; waitingElapsedMs?: number }) => void;
  onToolUseSummary?: (summary: string, precedingToolUseIds: string[]) => void;
  onEngineNotice?: (notice: EngineNotice) => void;
  onResultError?: (data: { subtype: string; errors?: string[]; totalCostUSD?: number; numTurns?: number; result: string }) => void;
  /** Assistant message usage (main chain only) for context window tracking */
  onAssistantUsage?: (usage: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number }) => void;
  /** Estimated running context token count (updates between assistant messages, e.g. after tool results) */
  onContextEstimate?: (estimatedTokens: number, contextWindow: number) => void;
  /** Fired for every SDK message received — used for activity-based timeout reset */
  onActivity?: (messageType: string) => void;
  /** Codex: the engine-side id of the turn the prompt opened (once per send,
   * the first turn only). The script runner records it so crash recovery
   * finds its turn by id rather than by prompt text (ISSUE-161). */
  onTurnStarted?: (turnId: string) => void;
  /** Codex: a question card's answer handed to the engine — it is the user's
   * next message, so it lands in the conversation where it was handed over. */
  onUserInput?: (content: string) => void;
  /** Codex: question card answers still queued when the turn ended on a path
   * that does not carry them on (interrupted, failed, Stop) — they never reached
   * Codex and are handed back to the user. `id` is the card's request id.
   * Fired once, just before the turn settles. */
  onAnswersUndelivered?: (answers: Array<{ id: string; content: string }>) => void;
}

/**
 * Compaction metadata from SDK compact_boundary system message
 */
export interface CompactMetadata {
  trigger: 'manual' | 'auto';
  preTokens: number;
  /**
   * 'start' = compaction just BEGAN (SDK PreCompact hook / Codex contextCompaction
   * item/started) — an accurate in-progress signal carrying no token counts
   * (preTokens is 0). Absent = the post-compaction boundary marker (legacy shape).
   */
  phase?: 'start';
}

/**
 * Create initial streaming state
 */
export function createInitialStreamingState(): StreamingState {
  return {
    sessionId: null,
    metadata: {},
    accumulatedText: '',
    pendingToolCalls: new Map(),
    completedToolCalls: new Map(),
    isComplete: false,
  };
}
