/**
 * CodexAsyncQuestionCard — Codex's non-blocking question (request_user_input_async),
 * as restored from the transcript. The answer format and the "still open" rule are
 * shared (@hammoc/shared codexAsyncQuestion). An open card answers through the chat's
 * normal send path (a new turn). An answered card is shown once, where its answer
 * entered the conversation — not where Codex asked (Codex keeps working after asking).
 */

import { createContext, useContext, useState } from 'react';
import { InteractiveResponseCard } from './InteractiveResponseCard';
import type { InteractiveQuestion } from '../stores/chatStore';
import { CODEX_ASYNC_QUESTION_TOOL, parseCodexAnswer } from '@hammoc/shared';
import { formatAsyncAnswer } from '../utils/codexAsyncQuestion';

/**
 * The chat's send path, provided by ChatPage. Absent (input locked) → the card is disabled.
 * Returns false when it dropped the text (nothing will go out) — the card stays answerable.
 */
export const CodexQuestionAnswerContext = createContext<((text: string) => boolean) | null>(null);

interface CodexAsyncQuestionCardProps {
  toolInput?: Record<string, unknown>;
  /** The answer message (where the card renders), or null while the question is open. */
  answerMessage?: string | null;
}

export function CodexAsyncQuestionCard({ toolInput, answerMessage }: CodexAsyncQuestionCardProps) {
  const send = useContext(CodexQuestionAnswerContext);
  // Sent but not yet seen in the transcript: shown as sending, never as answered —
  // only the transcript's answer message makes the card answered.
  const [sent, setSent] = useState(false);

  const raw = Array.isArray(toolInput?.questions)
    ? (toolInput.questions as Array<{ title?: string; options?: string[] | null }>)
    : [];
  const questions: InteractiveQuestion[] = raw.map((q) => ({
    question: q.title ?? '',
    header: '',
    choices: (q.options ?? []).map((o) => ({ label: o, value: o })),
  }));
  const titles = questions.map((q) => q.question);
  // Each question's own answer line, so the answered card shows it under that question —
  // the answers joined into one line said nothing about which was whose (RU-03.2.3 v2 #22).
  const answer = answerMessage == null ? undefined : Object.fromEntries(
    titles.flatMap((title) => {
      const line = parseCodexAnswer([title], answerMessage);
      return line === null ? [] : [[title, line]];
    }),
  );

  return (
    <InteractiveResponseCard
      type="question"
      toolName={CODEX_ASYNC_QUESTION_TOOL}
      toolInput={toolInput}
      choices={questions[0]?.choices ?? []}
      questions={questions}
      status={answerMessage != null ? 'responded' : sent ? 'sending' : 'waiting'}
      response={answer}
      disabled={!send}
      onRespond={(_approved, value) => {
        const text = formatAsyncAnswer(titles, value);
        if (!text || !send) return;
        // Sending only once the send path took the answer (RU-03.2.3 v2 #5).
        if (send(text)) setSent(true);
      }}
    />
  );
}
