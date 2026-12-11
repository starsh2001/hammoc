/**
 * History Message Types
 * Story 3.5: Session History Loading
 */

import type { ImageRef } from './message.js';
import type { EngineNotice } from './streaming.js';

/**
 * Content block types used in Claude Code messages
 */
export interface TextContentBlock {
  type: 'text';
  text: string;
}

export interface ThinkingContentBlock {
  type: 'thinking';
  thinking: string;
  signature: string;
}

export interface ToolUseContentBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultContentBlock {
  tool_use_id: string;
  type: 'tool_result';
  content: string | unknown[];
}

export interface ImageContentBlock {
  type: 'image';
  source: {
    type: 'base64';
    media_type: string;
    data: string;
  };
}

/**
 * PDF document block (Story BS-11). Local interface mirroring the SDK's
 * DocumentBlockParam shape — shared must not depend on @anthropic-ai/sdk.
 */
export interface DocumentContentBlock {
  type: 'document';
  source: {
    // 'base64' = PDF (BS-11); 'text' = text/code attachment (BS-16)
    type: 'base64' | 'text';
    media_type: string;
    data: string;
  };
  title?: string | null;
}

export type ContentBlock =
  | TextContentBlock
  | ThinkingContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock
  | ImageContentBlock
  | DocumentContentBlock;

/**
 * Raw JSONL message structure from Claude Code session file
 * Note: content can be a string or an array of content blocks
 */
export interface RawJSONLMessage {
  uuid: string;
  type: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'init' | 'system' | 'progress' | 'queue-operation' | 'attachment';
  parentUuid?: string | null;
  timestamp: string;
  // For user/assistant messages
  message?: {
    role: 'user' | 'assistant';
    content: string | ContentBlock[];
  };
  // For queue-operation messages (task notifications)
  operation?: string;
  content?: string;
  // For tool_use (inline format)
  toolName?: string;
  toolInput?: Record<string, unknown>;
  // For tool_result (inline format)
  result?: string;
  error?: string;
  // Structured tool result the engine stores beside a tool_result block
  // (AskUserQuestion: { questions, answers })
  toolUseResult?: unknown;
  // Subtype for system messages (e.g., 'compact_boundary')
  subtype?: string;
  // Meta messages are system-injected (e.g., expanded slash commands) - should be hidden
  isMeta?: boolean;
  // For attachment rows. A mid-turn steered message is recorded by the engine
  // as { type: 'queued_command', prompt } — NOT as a `user` row — bracketed by
  // queue-operation enqueue/remove (reason 'absorbed_mid_turn') bookkeeping.
  // `prompt` is a string or an ARRAY of content blocks (the same shape
  // `message.content` uses) — both occur in real transcripts.
  attachment?: { type?: string; prompt?: string | ContentBlock[]; [key: string]: unknown };
}

/**
 * Processed message for client display
 */
export interface HistoryMessage {
  id: string;
  type: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'task_notification' | 'system';
  content: string;
  timestamp: string; // ISO 8601 format
  // Parent message ID for conversation tree building
  parentId?: string;
  // Subtype for system messages (e.g., 'compact_boundary')
  subtype?: string;
  /**
   * Story BS-32 — client-only `steer-dropped` card: the original text of each
   * steer the turn dropped unexecuted (never in a transcript, never on the wire).
   */
  droppedSteers?: string[];
  /**
   * system subtype 'abort' only (RU-03.1 v2 #31): the card was rebuilt from the
   * transcript's stop marker, not placed by the tab that stopped the turn. A
   * timeout leaves the same marker, so this card speaks neutrally ("interrupted"),
   * while the live card keeps "canceled by user". The card of a turn the server's
   * stopped-turn store knows a person stopped comes without it and says "canceled
   * by user" on every reload too (RU-08 v2 #46, owner answer Q69 ⓑ).
   */
  abortFromTranscript?: boolean;
  /** system subtype 'engine-notice': the engine status line it shows */
  notice?: EngineNotice;
  // Thinking content (assistant messages only)
  thinking?: string;
  // Image attachments (user messages only) — URL-based references (Story 27.2)
  images?: ImageRef[];
  // Tool-specific fields
  toolName?: string;
  toolInput?: Record<string, unknown>;
  /**
   * tool_use only: the tool block id (`toolu_…`) — what a task notification's
   * `<tool-use-id>` and the `tool-<id>` card anchor name. The message id does not
   * always carry it: a tool call that is the first piece of its transcript record
   * (one block per record, as Claude Code writes them) takes the bare record uuid.
   */
  toolUseId?: string;
  toolResult?: {
    success: boolean;
    output?: string;
    error?: string;
    /** Images the tool produced — URL refs, same contract as ToolResult.images
     *  in streaming.ts. Restored from the session store so a reloaded transcript
     *  shows the picture instead of a wall of base64. */
    images?: ImageRef[];
    /** AskUserQuestion only: question text → chosen answer, as recorded by the engine.
     *  `output` is the sentence handed to the model, not something to show as the answer. */
    answers?: Record<string, string | string[]>;
  };
  /** Tool execution duration in ms (computed from tool_use → tool_result timestamp diff) */
  toolDuration?: number;
  // Task notification fields (task_notification type only)
  /**
   * Story 47.4 (AC1/AC2): open-ended on purpose — see `TaskNotificationData.status`.
   * ABSENT means the notification carried no `<status>` (a Monitor progress
   * event), and the renderer treats that as "do not display": there is no
   * status-free card wording, and a progress report is not a completion.
   */
  taskStatus?: string;
  taskSummary?: string;
  taskToolUseId?: string;
  /** Branch info attached directly by server — client renders as-is */
  branchInfo?: { total: number; current: number; selectionKey: string };
  /**
   * True when this message belongs to a side thread triggered by an SDK
   * background task-notification (e.g. `Bash run_in_background: true` results),
   * i.e. it runs in parallel to the main user conversation. Rendered with a
   * subtle card-color difference so the reader can tell the two threads apart.
   */
  isBackgroundFlow?: boolean;
}

/**
 * Pagination information
 */
export interface PaginationInfo {
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/**
 * API response for GET /api/projects/:projectSlug/sessions/:sessionId/messages
 */
export interface HistoryMessagesResponse {
  messages: HistoryMessage[];
  pagination: PaginationInfo;
  /** Last slash command found in user messages (for agent detection across pagination) */
  lastAgentCommand?: string | null;
  /** Branch points with total sibling count and current selection index */
  branchPoints?: Record<string, { total: number; current: number; selectionKey?: string }>;
}

/**
 * Pagination options for getSessionMessages
 */
export interface PaginationOptions {
  limit?: number;
  offset?: number;
  /** Exclude messages at or after this timestamp (ms). Used to filter out
   *  messages from an active stream period (covered by buffer replay). */
  streamStartedAt?: number | null;
  /** Start timestamp of the currently running stream only (excludes completed
   *  buffer start). Used to preserve user messages from the active turn. */
  runningStreamStartedAt?: number | null;
  /** Branch selections for branch-aware pagination. Maps branch point UUID to selected branch index. */
  branchSelections?: Record<string, number>;
}
