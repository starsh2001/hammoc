/**
 * Client-side glue for Codex's non-blocking question (request_user_input_async).
 * The answer format and the "still open" rule are shared (@hammoc/shared
 * codexAsyncQuestion); this adds the two client-only pieces. Pure (no React /
 * store imports): the chat store reaches this through salvageSegments, so a
 * component import here would be a cycle.
 */

import { CODEX_ASYNC_QUESTION_TOOL, formatCodexAnswer } from '@hammoc/shared';
import type { HistoryMessage } from '@hammoc/shared';
import type { InteractiveQuestion } from '../stores/chatStore';

type CardValue = string | string[] | Record<string, string | string[]> | undefined;

/** The answer message for a question card's pick ('' when anything is unanswered). */
export function formatAsyncAnswer(titles: string[], value: CardValue): string {
  const flat = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(', ') : v ?? '');
  const answers = value && typeof value === 'object' && !Array.isArray(value)
    ? titles.map((title) => flat(value[title]))
    : [flat(value)];
  return formatCodexAnswer(titles, answers);
}

/**
 * A live Codex async question that ended unanswered, in the transcript's own shape
 * (so it stays an open, pinned card) — for the paths that turn streaming segments
 * into history before the transcript arrives. Null for anything else.
 */
export function unansweredCodexQuestionAsHistory(
  seg: QuestionSegment,
  timestamp: string,
): HistoryMessage | null {
  return seg.status === 'responded' ? null : codexQuestionAsHistory(seg, timestamp);
}

type QuestionSegment = { id: string; status: string; toolCall?: { id: string; input?: Record<string, unknown> }; questions?: InteractiveQuestion[] };

/** A live Codex async question in the transcript's shape (answered or not); null for anything else. */
export function codexQuestionAsHistory(seg: QuestionSegment, timestamp: string): HistoryMessage | null {
  if (seg.toolCall?.input?.codexAsync !== true) return null;
  return {
    id: seg.toolCall.id || seg.id,
    type: 'tool_use',
    content: '',
    timestamp,
    toolName: CODEX_ASYNC_QUESTION_TOOL,
    toolInput: {
      questions: (seg.questions ?? []).map((q) => ({ title: q.question, options: q.choices.map((c) => c.label) })),
    },
  };
}
