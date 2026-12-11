/**
 * Codex's non-blocking question (`request_user_input_async`) — the answer format
 * and the "is it still open" rule, shared by the server engine (which sends the
 * answer), the history-window summary (open questions before the window) and the
 * client (cards, pinning).
 *
 * An answer is a user message with one `<question> → <answer>` line per question.
 * A question counts as answered only when such a message follows it — an
 * unrelated message leaves it open, so it stays pinned until really answered.
 * An answer carries no question id, so one answer answers ONE question: two
 * open questions with the same titles need two answers, taken earliest first
 * (RU-08 v2 #14 — before, one answer closed every question that shared its titles).
 */

import type { HistoryMessage } from '../types/history.js';

/** The tool name Codex gives the question call in the transcript. */
export const CODEX_ASYNC_QUESTION_TOOL = 'request_user_input_async';

/** One answer line's prefix — the title whitespace-folded and trimmed, so a
 *  multi-line or padded title survives the send path's trim and stays one line. */
function answerPrefix(title: string): string {
  const folded = title.replace(/\s+/g, ' ').trim();
  return folded ? `${folded} → ` : '→ ';
}

/** The answer message for `answers[i]` to `titles[i]`; '' when any answer is missing. */
export function formatCodexAnswer(titles: readonly string[], answers: readonly string[]): string {
  if (titles.length === 0 || answers.length !== titles.length || answers.some((a) => !a.trim())) return '';
  return titles.map((title, i) => `${answerPrefix(title)}${answers[i]}`).join('\n');
}

/** The answers `text` carries for these questions (joined ' | '), or null if it does not answer them. */
export function parseCodexAnswer(titles: readonly string[], text: string): string | null {
  const lines = text.split('\n');
  const answers = titles.map((title) => {
    const prefix = answerPrefix(title);
    const line = lines.find((l) => l.startsWith(prefix));
    return line === undefined ? null : line.slice(prefix.length);
  });
  return titles.length > 0 && answers.every((a) => a !== null) ? answers.join(' | ') : null;
}

/** The question titles of a restored question message. */
export function codexQuestionTitles(question: HistoryMessage): string[] {
  const raw = Array.isArray(question.toolInput?.questions)
    ? (question.toolInput.questions as Array<{ title?: string }>)
    : [];
  return raw.map((q) => q.title ?? '');
}

export function isCodexQuestion(message: HistoryMessage): boolean {
  return message.type === 'tool_use' && message.toolName === CODEX_ASYNC_QUESTION_TOOL;
}

/** The user message among `later` that answers `question`, with its answers; null while open. */
export function findCodexAnswerMessage(
  question: HistoryMessage,
  later: readonly HistoryMessage[],
): { message: HistoryMessage; answer: string } | null {
  const titles = codexQuestionTitles(question);
  for (const m of later) {
    if (m.type !== 'user' || typeof m.content !== 'string') continue;
    const answer = parseCodexAnswer(titles, m.content);
    if (answer !== null) return { message: m, answer };
  }
  return null;
}

/** The answer to `question` among `later` messages, or null while it is open. */
export function findCodexAnswer(question: HistoryMessage, later: readonly HistoryMessage[]): string | null {
  return findCodexAnswerMessage(question, later)?.answer ?? null;
}

/** A question card's pick: the question it answers and the answers it carries. */
export interface CodexCardPick {
  question: HistoryMessage;
  answer: string;
}

/**
 * Walk `messages` in order pairing each answer with the question it answers: a user
 * message answers the earliest still-open question it fits, and never two questions
 * with the same titles. `earlier` = questions before `messages` (a history window's
 * prefix), open before the first message. Returns the pairs and what stays open.
 */
function pairCodexAnswers(
  messages: readonly HistoryMessage[],
  earlier: readonly HistoryMessage[],
): { picks: Array<{ message: HistoryMessage } & CodexCardPick>; open: HistoryMessage[] } {
  const open = [...earlier];
  const picks: Array<{ message: HistoryMessage } & CodexCardPick> = [];
  for (const m of messages) {
    if (isCodexQuestion(m)) {
      open.push(m);
      continue;
    }
    if (m.type !== 'user' || typeof m.content !== 'string') continue;
    const answeredTitles = new Set<string>();
    for (let i = 0; i < open.length; ) {
      const question = open[i];
      const titles = codexQuestionTitles(question);
      const key = titles.map(answerPrefix).join('\n');
      const answer = answeredTitles.has(key) ? null : parseCodexAnswer(titles, m.content);
      if (answer === null) {
        i++;
        continue;
      }
      answeredTitles.add(key);
      picks.push({ message: m, question, answer });
      open.splice(i, 1);
    }
  }
  return { picks, open };
}

/**
 * The user messages in `messages` that are a question card's pick: message id → pick.
 * `earlier` = questions before `messages` (a history window's prefix) whose answer may be in it.
 */
export function findCodexCardPicks(
  messages: readonly HistoryMessage[],
  earlier: readonly HistoryMessage[] = [],
): Map<string, CodexCardPick> {
  const picks = new Map<string, CodexCardPick>();
  for (const { message, question, answer } of pairCodexAnswers(messages, earlier).picks) {
    picks.set(message.id, { question, answer });
  }
  return picks;
}

/** The pick `text` is for one of `questions`, or null if it answers none. */
export function findCodexPick(questions: readonly HistoryMessage[], text: string): CodexCardPick | null {
  for (const question of questions) {
    const answer = parseCodexAnswer(codexQuestionTitles(question), text);
    if (answer !== null) return { question, answer };
  }
  return null;
}

/**
 * The questions with no answer after them: those in `messages`, and the `earlier`
 * ones (a history window's prefix) that no message in `messages` answers.
 */
export function findOpenCodexQuestions(
  messages: readonly HistoryMessage[],
  earlier: readonly HistoryMessage[] = [],
): HistoryMessage[] {
  return pairCodexAnswers(messages, earlier).open;
}
