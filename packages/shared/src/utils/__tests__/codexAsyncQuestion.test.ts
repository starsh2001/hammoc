/**
 * RU-08 v2 #14 — an answer message carries no question id, so one answer
 * answers ONE question: two open questions with the same titles need two.
 */
import { describe, it, expect } from 'vitest';
import type { HistoryMessage } from '../../types/history.js';
import {
  CODEX_ASYNC_QUESTION_TOOL,
  findCodexCardPicks,
  findOpenCodexQuestions,
  formatCodexAnswer,
} from '../codexAsyncQuestion.js';

const question = (id: string, title: string): HistoryMessage => ({
  id,
  type: 'tool_use',
  content: '',
  timestamp: '2026-10-26T00:00:00Z',
  toolName: CODEX_ASYNC_QUESTION_TOOL,
  toolInput: { questions: [{ title, options: ['Yes', 'No'] }] },
});
const user = (id: string, content: string): HistoryMessage => ({
  id,
  type: 'user',
  content,
  timestamp: '2026-10-26T00:00:01Z',
});

describe('codex async questions — one answer per question (RU-08 v2 #14)', () => {
  const q1 = question('q1', 'Continue?');
  const q2 = question('q2', 'Continue?');
  const answer = user('a1', formatCodexAnswer(['Continue?'], ['Yes']));

  it('keeps the second same-title question open after one answer', () => {
    expect(findOpenCodexQuestions([q1, q2, answer]).map((q) => q.id)).toEqual(['q2']);
    expect(findOpenCodexQuestions([q1, q2, answer, user('a2', answer.content)])).toEqual([]);
  });

  it('an answer before a repeated question does not answer it', () => {
    expect(findOpenCodexQuestions([q1, answer, q2]).map((q) => q.id)).toEqual(['q2']);
  });

  it('a question before the window shares the same rule with the window', () => {
    // q1 sits in the prefix; the window holds q2 and one answer.
    expect(findOpenCodexQuestions([q2, answer], [q1]).map((q) => q.id)).toEqual(['q2']);
  });

  it('the card picks bind the one answer to one question', () => {
    const picks = findCodexCardPicks([q1, q2, answer]);
    expect([...picks.keys()]).toEqual(['a1']);
    expect(picks.get('a1')?.question.id).toBe('q1');
  });

  it('one message still answers questions with different titles', () => {
    const qa = question('qa', 'Proceed?');
    const qb = question('qb', 'Target?');
    const both = user('ab', `${formatCodexAnswer(['Proceed?'], ['Yes'])}\n${formatCodexAnswer(['Target?'], ['prod'])}`);
    expect(findOpenCodexQuestions([qa, qb, both])).toEqual([]);
  });
});
