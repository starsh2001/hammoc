/**
 * Task-list checklist replay.
 *
 * The task tools each report only their OWN slice of the shared task list: a
 * create returns one new task, an update returns which field changed and no
 * subject at all. Only TaskList carries the whole list, and the agent calls it
 * rarely — so a card that renders just its own result can never show the list
 * as it stands.
 *
 * Instead we replay every task call in conversation order and keep a running
 * list, recording the snapshot AS OF each call. Every task event then renders a
 * complete, current checklist, and scrolling the transcript shows the list
 * filling in and getting checked off.
 *
 * The replay input is the rendered conversation itself (history messages +
 * live streaming segments), so a reloaded session reproduces byte-identical
 * snapshots — there is no separate mutable store to drift out of sync.
 */

import type { HistoryMessage, TaskChecklistRow, TaskToolCall } from '@hammoc/shared';
import { isUserDeniedToolError } from './toolUtils';
import { CODEX_ASYNC_QUESTION_TOOL, collectHistoryTaskToolCalls, historyTaskKey, isTaskChecklistTool } from '@hammoc/shared';
import type { StreamingSegment } from '../stores/chatStore';

// Story 57.3: the pure replay moved to the shared package (the server replays the
// history before the client's window with the same function) — re-exported here
// for existing consumers.
export {
  TASK_CHECKLIST_TOOLS,
  TASK_RESULT_PATTERNS,
  isTaskChecklistTool,
  normalizeTaskStatus,
  parseTaskListRows,
  buildTaskChecklistSnapshots,
  replayTaskChecklist,
  historyTaskKey,
} from '@hammoc/shared';
export type { TaskChecklistStatus, TaskChecklistRow, TaskToolCall } from '@hammoc/shared';

/**
 * What a rendered position contributes when deciding which checklist cards to
 * collapse: a checklist card, something else the user sees, or nothing at all
 * (a merged tool result, an empty text block).
 */
export type TaskCardSlot =
  | { kind: 'checklist'; key: string }
  | { kind: 'hidden' }
  | { kind: 'card' };

/**
 * Collapse runs of back-to-back checklist cards down to the last one.
 *
 * Each task call renders the whole list, so a burst of them (three creates in a
 * row, two updates in a row) stacks near-identical cards down the transcript.
 * When nothing the user can see sits between them, only the newest carries
 * information — the earlier ones are superseded and get dropped, which reads as
 * the single card updating in place. A card of any other kind between two task
 * calls breaks the run, so the list still gets restated wherever the
 * conversation moved on in between.
 *
 * Returns the keys to drop.
 */
export function findSupersededTaskCards(slots: readonly TaskCardSlot[]): Set<string> {
  const superseded = new Set<string>();
  let openRun: string | null = null;

  for (const slot of slots) {
    if (slot.kind === 'hidden') continue;
    if (slot.kind === 'checklist') {
      if (openRun !== null) superseded.add(openRun);
      openRun = slot.key;
    } else {
      openRun = null;
    }
  }

  return superseded;
}

/** Classify live streaming segments for {@link findSupersededTaskCards}. */
export function taskCardSlotsFromSegments(
  segments: readonly StreamingSegment[],
  snapshots: ReadonlyMap<string, TaskChecklistRow[]>,
  isHiddenText: (content: string) => boolean
): TaskCardSlot[] {
  return segments.map((seg): TaskCardSlot => {
    if (seg.type === 'tool') {
      const key = streamingTaskKey(seg.toolCall.id);
      // Only a card actually showing the list can be superseded by the next one;
      // a task call that fell back to ordinary rendering stays put.
      if (isTaskChecklistTool(seg.toolCall.name) && snapshots.has(key)) {
        return { kind: 'checklist', key };
      }
      return { kind: 'card' };
    }
    if (seg.type === 'text' && isHiddenText(seg.content)) return { kind: 'hidden' };
    return { kind: 'card' };
  });
}

/** Classify restored history messages for {@link findSupersededTaskCards}. */
export function taskCardSlotsFromHistory(
  messages: readonly HistoryMessage[],
  snapshots: ReadonlyMap<string, TaskChecklistRow[]>
): TaskCardSlot[] {
  return messages.map((message): TaskCardSlot => {
    if (message.type === 'tool_use') {
      if (message.toolName === CODEX_ASYNC_QUESTION_TOOL) return { kind: 'hidden' };
      const key = historyTaskKey(message.id);
      if (isTaskChecklistTool(message.toolName ?? '') && snapshots.has(key)) {
        return { kind: 'checklist', key };
      }
      return { kind: 'card' };
    }
    // A successful or user-denied tool result is merged into its tool_use card
    // and renders nothing, so it must not break a run. A genuine failure does
    // render its own card.
    if (message.type === 'tool_result') {
      const failed = message.toolResult?.success === false;
      const denied = isUserDeniedToolError(message.toolResult?.error);
      return !failed || denied ? { kind: 'hidden' } : { kind: 'card' };
    }
    // Messages the history list never draws where they sit (HistoryMessageList's
    // always-dropped set): a task notification without a status, and a Codex async
    // question (pinned below / drawn at its answer instead).
    if (message.type === 'task_notification' && !message.taskStatus) return { kind: 'hidden' };
    return { kind: 'card' };
  });
}

/** Snapshot key for a tool card on the live stream. */
export function streamingTaskKey(toolCallId: string): string {
  return `s:${toolCallId}`;
}

/**
 * Collect task calls from the rendered conversation, in order: settled history
 * first, then the turn currently streaming.
 *
 * Turn completion briefly leaves a call visible in both lists. That is harmless
 * — every replay step is an idempotent upsert keyed by task id, so applying a
 * call twice yields the same list.
 */
export function collectTaskToolCalls(
  historyMessages: readonly HistoryMessage[],
  streamingSegments: readonly StreamingSegment[]
): TaskToolCall[] {
  const calls: TaskToolCall[] = collectHistoryTaskToolCalls(historyMessages);

  for (const seg of streamingSegments) {
    if (seg.type !== 'tool') continue;
    const toolName = seg.toolCall.name;
    if (!isTaskChecklistTool(toolName)) continue;
    calls.push({
      key: streamingTaskKey(seg.toolCall.id),
      toolName,
      toolInput: seg.toolCall.input,
      output: seg.toolCall.output,
      failed: seg.status === 'error',
    });
  }

  return calls;
}
