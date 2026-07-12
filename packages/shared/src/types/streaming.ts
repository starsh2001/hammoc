/**
 * Streaming Types for StreamHandler
 * Types for processing SDK streaming responses
 */

import type { StreamChunk, ToolCall, ChatResponse, ChatUsage } from './sdk.js';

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
}

/**
 * Parsed system message
 */
/** Task notification data from system subtype */
export interface TaskNotificationData {
  taskId: string;
  status: 'completed' | 'failed' | 'stopped';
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

export interface ParsedSystemMessage extends ParsedSDKMessageBase {
  type: SDKMessageType.SYSTEM;
  subtype?: 'init' | 'compact_boundary' | 'task_notification' | 'task_started';
  compactMetadata?: CompactMetadata;
  taskNotification?: TaskNotificationData;
  taskStarted?: TaskStartedData;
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
}

/**
 * Session metadata from init message
 */
export interface SessionMetadata {
  model?: string;
  cwd?: string;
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
   */
  onBackgroundState?: (state: { waiting: boolean; pendingCount: number }) => void;
  onToolUseSummary?: (summary: string, precedingToolUseIds: string[]) => void;
  onResultError?: (data: { subtype: string; errors?: string[]; totalCostUSD?: number; numTurns?: number; result: string }) => void;
  /** Assistant message usage (main chain only) for context window tracking */
  onAssistantUsage?: (usage: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number }) => void;
  /** Estimated running context token count (updates between assistant messages, e.g. after tool results) */
  onContextEstimate?: (estimatedTokens: number, contextWindow: number) => void;
  /** Fired for every SDK message received — used for activity-based timeout reset */
  onActivity?: (messageType: string) => void;
}

/**
 * Compaction metadata from SDK compact_boundary system message
 */
export interface CompactMetadata {
  trigger: 'manual' | 'auto';
  preTokens: number;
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
