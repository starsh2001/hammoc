/**
 * Story 57.3: session-entry history window.
 *
 * On entry the server sends only the END of the canonical array (the window)
 * plus a summary of everything before it; scrolling up pulls earlier pages.
 * Cuts are aligned to turn-group starts so one response's text / tool / thinking
 * fragments never straddle a window edge. The server cuts with these functions
 * and the client groups with the same rule — one shared implementation, so the
 * two cannot drift apart.
 *
 * The prefix summary carries, per consumer that used to read the WHOLE
 * conversation, the state of the part before the window; the client combines it
 * with the window to get the whole-conversation answer.
 */

import type { HistoryMessage } from '../types/history.js';
import { findOpenCodexQuestions } from './codexAsyncQuestion.js';
import {
  collectHistoryTaskToolCalls,
  replayTaskChecklist,
  type TaskChecklistRow,
} from './taskChecklist.js';

/**
 * Messages per window / per earlier page. The entry payload is ~50 × the
 * average message size (≈2.25KB on the largest measured session). Setting it to
 * Infinity reproduces the pre-window behaviour (window start 0) — the rollback.
 */
export const HISTORY_WINDOW_SIZE = 50;

export interface TurnGroup {
  groupId: string;
  messages: HistoryMessage[];
}

const SPLIT_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-(text-\d+|tool-.+|thinking))?$/;

/**
 * Extract base UUID from a split message ID.
 * Split IDs follow patterns: {uuid}-text-{n}, {uuid}-tool-{id}, {uuid}-thinking
 * The first fragment of a split keeps the original {uuid} with no suffix.
 */
export function getBaseUuid(id: string): string {
  const match = id.match(SPLIT_ID_RE);
  return match ? match[1] : id;
}

/**
 * Group consecutive messages that share the same base UUID into turn groups.
 * Messages from a single assistant turn (e.g. text → tool_use → text) are split
 * by the history parser into separate HistoryMessages with IDs like
 * {uuid}, {uuid}-text-1, {uuid}-tool-xxx. This function groups them back so
 * the renderer can wrap them in a single visual container.
 */
export function computeTurnGroups(messages: HistoryMessage[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let current: TurnGroup | null = null;

  for (const msg of messages) {
    const baseId = getBaseUuid(msg.id);
    if (current && current.groupId === baseId) {
      current.messages.push(msg);
    } else {
      current = { groupId: baseId, messages: [msg] };
      groups.push(current);
    }
  }

  return groups;
}

/**
 * Move a cut position back (toward 0) to the first message of the turn group it
 * falls inside. Positions are clamped to [0, length]; a cut at 0 or at the end
 * never moves.
 */
export function alignWindowStart(messages: readonly HistoryMessage[], position: number): number {
  let start = Math.max(0, Math.min(messages.length, Math.floor(position)));
  if (start >= messages.length) return start;
  const group = getBaseUuid(messages[start].id);
  while (start > 0 && getBaseUuid(messages[start - 1].id) === group) start--;
  return start;
}

/** What the conversation before the window contributes to whole-conversation views. */
export interface HistoryPrefixSummary {
  /** Trimmed user messages that look like a slash command (start with `/`, no
   *  whitespace), most recent first, de-duplicated — the active-agent candidates. */
  agentCommands: string[];
  /** Some message carries branchInfo.total > 1. */
  hasBranches: boolean;
  /** Some message sits on a non-latest branch (current < total - 1). */
  onOldBranch: boolean;
  /** Some message is a compact boundary. */
  hasCompactBoundary: boolean;
  /** End state of the task-checklist replay over the prefix. */
  taskChecklist: TaskChecklistRow[];
  /** taskToolUseId of every task-notification message in the prefix. */
  taskNotificationToolUseIds: string[];
  /** Codex async questions in the prefix not answered within it — the client checks the
   *  window for their answer and pins the rest at the bottom (an open question never hides). */
  openCodexQuestions: HistoryMessage[];
}

/** Summarize `messages[0, end)`. One linear pass plus the checklist replay. */
export function summarizeHistoryPrefix(messages: readonly HistoryMessage[], end: number): HistoryPrefixSummary {
  const prefix = messages.slice(0, end);
  const agentCommands: string[] = [];
  const seenCommands = new Set<string>();
  let hasBranches = false;
  let onOldBranch = false;
  let hasCompactBoundary = false;
  const taskNotificationToolUseIds: string[] = [];

  for (let i = prefix.length - 1; i >= 0; i--) {
    const m = prefix[i];
    if (m.type === 'user' && typeof m.content === 'string') {
      const trimmed = m.content.trim();
      if (trimmed.startsWith('/') && !/\s/.test(trimmed) && !seenCommands.has(trimmed)) {
        seenCommands.add(trimmed);
        agentCommands.push(trimmed);
      }
    }
    if (m.branchInfo) {
      if (m.branchInfo.total > 1) hasBranches = true;
      if (m.branchInfo.current < m.branchInfo.total - 1) onOldBranch = true;
    }
    if (m.type === 'system' && m.subtype === 'compact_boundary') hasCompactBoundary = true;
    if (m.type === 'task_notification' && m.taskToolUseId) taskNotificationToolUseIds.push(m.taskToolUseId);
  }
  taskNotificationToolUseIds.reverse();

  return {
    agentCommands,
    hasBranches,
    onOldBranch,
    hasCompactBoundary,
    taskChecklist: replayTaskChecklist(collectHistoryTaskToolCalls(prefix)).state,
    taskNotificationToolUseIds,
    openCodexQuestions: findOpenCodexQuestions(prefix),
  };
}

export interface HistoryWindowCut {
  /** Index of the window's first message in the canonical array. */
  windowStart: number;
  messages: HistoryMessage[];
  /** Present only when windowStart > 0. */
  prefix?: HistoryPrefixSummary;
}

/**
 * The window to send for `messages`: the last `size` messages, aligned to a turn
 * group start. `atMost` (a branch switch carrying the client's current window
 * start) widens the window back to that position so what the user was looking
 * at stays inside it. A window covering everything is the array itself, with no
 * summary.
 */
export function cutHistoryWindow(
  messages: HistoryMessage[],
  options: { size?: number; atMost?: number } = {},
): HistoryWindowCut {
  const size = options.size ?? HISTORY_WINDOW_SIZE;
  let desired = messages.length - size;
  if (options.atMost !== undefined) desired = Math.min(desired, options.atMost);
  const windowStart = desired > 0 ? alignWindowStart(messages, desired) : 0;
  if (windowStart === 0) return { windowStart: 0, messages };
  return {
    windowStart,
    messages: messages.slice(windowStart),
    prefix: summarizeHistoryPrefix(messages, windowStart),
  };
}

export interface HistoryPrefixPage {
  start: number;
  messages: HistoryMessage[];
  /** Summary of messages[0, start) — present only when start > 0. */
  prefix?: HistoryPrefixSummary;
  /** Set when a target tool id was asked for: whether the page reaches it. */
  targetFound?: boolean;
}

/**
 * The id a tool card answers to — its `tool-<id>` DOM anchor and the target of a
 * task notification. The parser's `toolUseId` when present; otherwise the
 * `${uuid}-tool-${toolBlockId}` suffix, or the id itself (live / codex cards).
 */
export function toolBlockIdOf(message: HistoryMessage): string {
  if (message.toolUseId) return message.toolUseId;
  return message.id.includes('-tool-') ? message.id.split('-tool-').pop()! : message.id;
}

/** True when `message` is the tool card a task notification / DOM anchor `tool-<id>` points at. */
function isToolCardFor(message: HistoryMessage, toolUseId: string): boolean {
  return toolBlockIdOf(message) === toolUseId;
}

/**
 * The earlier page ending at `before` (exclusive): `[align(before - size), before)`.
 * With `toolUseId`, the page is stretched back far enough to include that tool's
 * card when it exists before `before`.
 */
export function sliceHistoryPrefix(
  messages: HistoryMessage[],
  before: number,
  options: { size?: number; toolUseId?: string } = {},
): HistoryPrefixPage {
  const size = options.size ?? HISTORY_WINDOW_SIZE;
  let desired = before - size;
  let targetFound: boolean | undefined;
  if (options.toolUseId) {
    targetFound = false;
    for (let i = before - 1; i >= 0; i--) {
      if (isToolCardFor(messages[i], options.toolUseId)) {
        desired = Math.min(desired, i);
        targetFound = true;
        break;
      }
    }
  }
  const start = desired > 0 ? alignWindowStart(messages, desired) : 0;
  return {
    start,
    messages: messages.slice(start, before),
    ...(start > 0 && { prefix: summarizeHistoryPrefix(messages, start) }),
    ...(targetFound !== undefined && { targetFound }),
  };
}
