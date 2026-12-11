/**
 * Salvage live streaming segments into history messages (Story 47.5).
 *
 * Converts in-flight streaming segments into history messages so a teardown does not discard an
 * un-persisted turn. THREE consumers share this one conversion — there is no second transform:
 *   1. reconnect give-up timeout (useStreaming) — socket dropped before the turn was confirmed
 *      (mobile sleep/wake): no stream:complete-messages / stream:history ever landed, so the answer
 *      lives ONLY as live segments.
 *   2. stop watchdog (useStreaming, Story 47.5 AC1) — after a user abort the confirmed copy never
 *      arrived within the 10s window, so the same "lives only as segments" state holds.
 *   3. turn replacement (chatStore.sendMessage, Story 47.5 AC3) — the server skips the confirmed
 *      broadcast when the stream was replaced (isStreamReplaced), and the send moment used to wipe
 *      the previous turn's segments outright.
 *
 * Mirrors the buffer-replay conversion's id/shape conventions; a later authoritative reload replaces
 * these via setMessages, so any minor divergence self-corrects. Transient UI cards (system /
 * tool_summary / task_notification / result_error) are not part of the persisted transcript and are
 * intentionally skipped.
 */

import type { HistoryMessage } from '@hammoc/shared';
// Type-only import: erased at compile time, so utils → stores creates NO runtime edge and the
// hook/store → utils direction stays acyclic.
import type { StreamingSegment } from '../stores/chatStore';
import { unansweredCodexQuestionAsHistory } from './codexAsyncQuestion';

export function salvageSegmentsToMessages(
  segments: StreamingSegment[],
  messageId: string | null,
  baseTs: number,
): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  // 'pending' is a PLACEHOLDER id, not a real message id — the send-moment delay timer and the
  // thinking-first path both seed it. Treating it as a real id makes every salvage share the base
  // `pending`, so two salvages emit the same ids (`pending-text-0`, …) and addMessages' id dedupe
  // silently drops the second turn's content (no error, no log). Treat it as absent so each salvage
  // gets its own timestamp-derived base.
  const mid = messageId && messageId !== 'pending' ? messageId : `salvage-${baseTs}`;
  let pendingThinking: string | undefined;
  // A thinking block with no answer piece after it yet stands as its own message (the
  // buffer-replay conversion's shape) — overwriting it would drop that block.
  const pushPendingThinking = (id: string) => {
    if (!pendingThinking) return;
    out.push({ id, type: 'assistant', content: '', timestamp: new Date(baseTs + out.length).toISOString(), thinking: pendingThinking });
    pendingThinking = undefined;
  };
  for (const seg of segments) {
    if (seg.type === 'thinking') {
      pushPendingThinking(`${mid}-thinking-${out.length}`);
      pendingThinking = seg.content;
      continue;
    }
    if (seg.type === 'user') {
      // A mid-turn steer the turn took. One it dropped unexecuted is not part of the
      // conversation, so it is not recorded as a sent message.
      if (seg.dropped) continue;
      pushPendingThinking(`${mid}-thinking-${out.length}`);
      out.push({ id: `${mid}-user-${out.length}`, type: 'user', content: seg.content, timestamp: seg.timestamp ?? new Date(baseTs + out.length).toISOString() });
      continue;
    }
    const ts = new Date(baseTs + out.length).toISOString();
    if (seg.type === 'text') {
      out.push({ id: `${mid}-text-${out.length}`, type: 'assistant', content: seg.content, timestamp: ts, thinking: pendingThinking });
      pendingThinking = undefined;
    } else if (seg.type === 'tool') {
      out.push({
        id: `${mid}-tool-${seg.toolCall.id}`,
        type: 'tool_use',
        content: `Calling ${seg.toolCall.name}`,
        timestamp: ts,
        toolName: seg.toolCall.name,
        toolInput: seg.toolCall.input,
        thinking: pendingThinking,
        ...(seg.status !== 'pending' && seg.toolCall.output !== undefined && {
          toolResult: {
            success: seg.status === 'completed',
            output: seg.status === 'completed' ? seg.toolCall.output : undefined,
            error: seg.status === 'error' ? seg.toolCall.output : undefined,
            ...(seg.toolCall.images?.length ? { images: seg.toolCall.images } : {}),
          },
        }),
      });
      pendingThinking = undefined;
    } else if (seg.type === 'interactive' && unansweredCodexQuestionAsHistory(seg, ts)) {
      // Still-open Codex question → the transcript's own (open, pinned) shape.
      out.push(unansweredCodexQuestionAsHistory(seg, ts)!);
      pendingThinking = undefined;
    } else if (seg.type === 'interactive') {
      const tcId = seg.toolCall?.id || seg.id;
      // An answered question keeps its answer (flattened like buffer replay) — history
      // draws a question without a result as unanswered.
      const r = seg.interactionType === 'question' && seg.status === 'responded' ? seg.response : undefined;
      const answer = typeof r === 'string' ? r : Array.isArray(r) ? r.join(', ') : r ? Object.values(r).flat().join(', ') : undefined;
      out.push({
        id: `${mid}-tool-${tcId}`,
        type: 'tool_use',
        content: `Calling ${seg.toolCall?.name || 'AskUserQuestion'}`,
        timestamp: ts,
        toolName: seg.toolCall?.name || 'AskUserQuestion',
        toolInput: seg.toolCall?.input,
        thinking: pendingThinking,
        ...(answer && { toolResult: { success: true, output: answer } }),
      });
      pendingThinking = undefined;
    }
  }
  pushPendingThinking(`${mid}-thinking`);
  return out;
}
