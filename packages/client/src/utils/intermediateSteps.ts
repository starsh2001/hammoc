/**
 * Intermediate steps — the working process between a request and its answer:
 * tool calls and their results, thinking, background task notices. The chat
 * header's "hide intermediate steps" toggle drops them from the message list and
 * leaves the conversation itself: user messages, assistant text, questions put to
 * the user, the plan they approve, anything waiting on them, and status lines
 * (errors, stops, compaction).
 *
 * A device-local display preference (localStorage, like the board's view mode):
 * a phone and a desktop each keep their own.
 */

import type { HistoryMessage } from '@hammoc/shared';
import type { StreamingSegment } from '../stores/chatStore';

const HIDE_INTERMEDIATE_STEPS_KEY = 'hammoc:hideIntermediateSteps';

export function readHideIntermediateSteps(): boolean {
  try { return localStorage.getItem(HIDE_INTERMEDIATE_STEPS_KEY) === 'true'; } catch { return false; }
}

export function writeHideIntermediateSteps(hidden: boolean): void {
  try { localStorage.setItem(HIDE_INTERMEDIATE_STEPS_KEY, String(hidden)); } catch { /* quota — the in-memory state still applies */ }
}

/** Tool calls that are part of the conversation itself: a question to the user, the plan they approve. */
function isConversationTool(name: string | undefined): boolean {
  return name === 'AskUserQuestion' || name === 'ExitPlanMode';
}

/**
 * A settled message that is an intermediate step. An assistant message carrying
 * both thinking and text is not — the row drops its thinking and keeps the text.
 */
export function isIntermediateMessage(m: HistoryMessage): boolean {
  switch (m.type) {
    case 'tool_use':
      return !isConversationTool(m.toolName);
    case 'tool_result':
    case 'task_notification':
      return true;
    case 'assistant':
      return !!m.thinking && !m.content;
    default:
      return false;
  }
}

/**
 * The nearest message before `messageId` (else after it) that stays in the list when
 * intermediate steps are hidden — where a run of hidden steps collapses to.
 * `isAlwaysDropped` covers the rows the list leaves out whatever the toggle says.
 */
export function findNearestKept(
  messages: readonly HistoryMessage[],
  messageId: string,
  isAlwaysDropped: (m: HistoryMessage) => boolean,
): { id: string; before: boolean } | null {
  const at = messages.findIndex((m) => m.id === messageId);
  if (at < 0) return null;
  const kept = (m: HistoryMessage) => !isAlwaysDropped(m) && !isIntermediateMessage(m);
  for (let i = at - 1; i >= 0; i--) if (kept(messages[i])) return { id: messages[i].id, before: true };
  for (let i = at + 1; i < messages.length; i++) if (kept(messages[i])) return { id: messages[i].id, before: false };
  return null;
}

/** A live segment that is an intermediate step. Anything still waiting on the user is not. */
export function isIntermediateSegment(seg: StreamingSegment): boolean {
  switch (seg.type) {
    case 'thinking':
    case 'task_notification':
    case 'tool_summary':
      return true;
    case 'tool':
      return seg.permissionStatus !== 'waiting' && !isConversationTool(seg.toolCall.name);
    case 'interactive':
      // A permission card (CLI engine) once answered; a question card is conversation.
      return seg.interactionType === 'permission' && seg.status === 'responded' && !isConversationTool(seg.toolCall?.name);
    default:
      return false;
  }
}
