import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HistoryMessage } from '@hammoc/shared';
import { CodexAsyncQuestionCard, CodexQuestionAnswerContext } from '../CodexAsyncQuestionCard';
import { findCodexAnswer as findAsyncAnswer } from '@hammoc/shared';
import { formatAsyncAnswer, unansweredCodexQuestionAsHistory } from '../../utils/codexAsyncQuestion';

vi.mock('../LazyDiffViewer', () => ({ LazyDiffViewer: () => null }));

const single = { questions: [{ title: 'Which color?', options: ['Red', 'Blue'] }] };

function renderWith(send: ((text: string) => boolean) | null, props: Parameters<typeof CodexAsyncQuestionCard>[0]) {
  return render(
    <CodexQuestionAnswerContext.Provider value={send}>
      <CodexAsyncQuestionCard {...props} />
    </CodexQuestionAnswerContext.Provider>
  );
}

const msg = (type: HistoryMessage['type'], content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id: `${type}-${content}`, type, content, timestamp: '2026-10-03T00:00:00Z', ...extra }) as HistoryMessage;

describe('CodexAsyncQuestionCard', () => {
  it('sends the pick as a "<question> → <answer>" message and waits for the transcript, not claiming it answered', async () => {
    const send = vi.fn(() => true);
    renderWith(send, { toolInput: single, answerMessage: null });

    expect(screen.getByText('Which color?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Blue' }));

    expect(send).toHaveBeenCalledWith('Which color? → Blue');
    // sending: still the question, no longer clickable — only the transcript answer marks it answered
    expect(screen.getByRole('button', { name: 'Red' })).toBeDisabled();
  });

  it('answers every question on its own line when several are asked', async () => {
    const send = vi.fn(() => true);
    const { container } = renderWith(send, {
      toolInput: { questions: [{ title: 'Color?', options: ['Red', 'Blue'] }, { title: 'Size?', options: ['S', 'L'] }] },
      answerMessage: null,
    });

    await userEvent.click(screen.getByRole('button', { name: 'Red' }));
    await userEvent.click(screen.getByRole('button', { name: 'L' }));
    const buttons = container.querySelectorAll('button');
    await userEvent.click(buttons[buttons.length - 1]); // the submit-all button

    expect(send).toHaveBeenCalledWith('Color? → Red\nSize? → L');
  });

  it('renders the title as Markdown — option explanations ride in it as a list', () => {
    const title = '**Which mode?**\n\n- **Fast:** skips checks\n- **Safe:** runs every check';
    renderWith(vi.fn(), { toolInput: { questions: [{ title, options: ['Fast', 'Safe'] }] }, answerMessage: null });

    const question = screen.getByTestId('question-text');
    expect(within(question).getByText('Which mode?').tagName).toBe('STRONG');
    expect(within(question).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Fast: skips checks',
      'Safe: runs every check',
    ]);
  });

  it("keeps a line break inside one of the title's paragraphs", () => {
    const title = 'Which mode?\nFast skips checks; Safe runs every one.';
    renderWith(vi.fn(), { toolInput: { questions: [{ title, options: ['Fast', 'Safe'] }] }, answerMessage: null });

    const question = screen.getByTestId('question-text');
    const paragraph = within(question).getByText(/Which mode\?/);
    expect(paragraph.textContent).toBe(title);
    expect(paragraph.querySelectorAll('br')).toHaveLength(1);
  });

  // RU-03.2.3 v2 #5: a send path that dropped the answer (chain full, no session) leaves the card answerable
  it('stays answerable when the send path dropped the answer', async () => {
    const send = vi.fn(() => false);
    renderWith(send, { toolInput: single, answerMessage: null });

    await userEvent.click(screen.getByRole('button', { name: 'Blue' }));

    expect(send).toHaveBeenCalledWith('Which color? → Blue');
    expect(screen.getByRole('button', { name: 'Red' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Red' }));
    expect(send).toHaveBeenLastCalledWith('Which color? → Red');
  });

  it('shows the transcript answer when one is found', () => {
    renderWith(vi.fn(), { toolInput: single, answerMessage: 'Which color? → Red' });

    expect(screen.getByTestId('question-text')).toHaveTextContent('Which color?');
    expect(screen.getByTestId('question-answer')).toHaveTextContent('Red');
    expect(screen.queryByRole('button', { name: 'Blue' })).not.toBeInTheDocument();
  });

  // RU-03.2.3 v2 #22: each question keeps its text with its own answer under it — even an
  // answer that itself holds the ' | ' the joined one-line answer used to separate them.
  it('#22 shows each question with its own answer under it', () => {
    renderWith(vi.fn(), {
      toolInput: { questions: [{ title: 'Color?', options: ['Red', 'Blue'] }, { title: 'Note?', options: ['None'] }] },
      answerMessage: 'Color? → Red\nNote? → a | b',
    });

    const sections = screen.getAllByTestId('closed-question');
    expect(sections).toHaveLength(2);
    expect(within(sections[0]).getByTestId('question-text')).toHaveTextContent('Color?');
    expect(within(sections[0]).getByTestId('question-answer')).toHaveTextContent(/^Red$/);
    expect(within(sections[1]).getByTestId('question-text')).toHaveTextContent('Note?');
    expect(within(sections[1]).getByTestId('question-answer')).toHaveTextContent(/^a \| b$/);
  });

  it('shows the question disabled while the input is locked', () => {
    renderWith(null, { toolInput: single, answerMessage: null });

    expect(screen.getByText('Which color?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Blue' })).toBeDisabled();
  });
});

describe('findAsyncAnswer', () => {
  const question = msg('tool_use', '', { toolName: 'request_user_input_async', toolInput: single });

  it('counts only a message in the answer shape — an unrelated message leaves the question open', () => {
    expect(findAsyncAnswer(question, [msg('user', 'by the way, also fix the README')])).toBeNull();
    expect(findAsyncAnswer(question, [msg('user', 'unrelated'), msg('user', 'Which color? → Blue')])).toBe('Blue');
  });

  it('ignores assistant text that happens to have the shape', () => {
    expect(findAsyncAnswer(question, [msg('assistant', 'Which color? → Blue')])).toBeNull();
  });

  it('round-trips titles with line breaks, padding or no text — even after the send path trims the message', () => {
    for (const title of ['Approach?\n(A) fast  (B) safe', '  Padded?  ', '']) {
      const q = msg('tool_use', '', { toolName: 'request_user_input_async', toolInput: { questions: [{ title, options: ['x'] }] } });
      const sent = formatAsyncAnswer([title], 'x').trim();
      expect(findAsyncAnswer(q, [msg('user', sent)])).toBe('x');
    }
  });
});

describe('unansweredCodexQuestionAsHistory', () => {
  const seg = {
    id: 'call_Q', status: 'waiting',
    toolCall: { id: 'call_Q', input: { codexAsync: true } },
    questions: [{ question: 'Which color?', header: '', choices: [{ label: 'Red', value: 'Red' }] }],
  };

  it('turns a still-open live question into the transcript shape, so it stays open', () => {
    const m = unansweredCodexQuestionAsHistory(seg, 't')!;
    expect(m).toMatchObject({ id: 'call_Q', toolName: 'request_user_input_async', toolInput: { questions: [{ title: 'Which color?', options: ['Red'] }] } });
    expect(findAsyncAnswer(m, [])).toBeNull();
  });

  it('leaves answered or non-Codex questions to the normal conversion', () => {
    expect(unansweredCodexQuestionAsHistory({ ...seg, status: 'responded' }, 't')).toBeNull();
    expect(unansweredCodexQuestionAsHistory({ ...seg, toolCall: { id: 'x', input: {} } }, 't')).toBeNull();
  });
});
