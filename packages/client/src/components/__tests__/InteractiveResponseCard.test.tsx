/**
 * InteractiveResponseCard Tests
 * [Source: Story 7.1 - Task 7]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InteractiveResponseCard } from '../InteractiveResponseCard';
import type { InteractiveChoice, InteractiveStatus } from '../../stores/chatStore';
import { useChatStore } from '../../stores/chatStore';
import { useFileStore } from '../../stores/fileStore';
import { useMessageStore } from '../../stores/messageStore';

// Mock DiffViewer (CodeMirror MergeView does not run under jsdom)
vi.mock('../LazyDiffViewer', () => ({
  LazyDiffViewer: vi.fn(({ filePath }: { filePath: string }) => (
    <div data-testid="mock-diff-viewer">DiffViewer: {filePath}</div>
  )),
}));

describe('InteractiveResponseCard', () => {
  const permissionChoices: InteractiveChoice[] = [
    { label: '승인', value: 'approve' },
    { label: '거절', value: 'reject' },
  ];

  const questionChoices: InteractiveChoice[] = [
    { label: 'Option A', description: 'First option', value: 'Option A' },
    { label: 'Option B', description: 'Second option', value: 'Option B' },
    { label: 'Option C', value: 'Option C' },
  ];

  const defaultPermissionProps = {
    type: 'permission' as const,
    toolName: 'Bash',
    toolInput: { command: 'npm test' },
    choices: permissionChoices,
    status: 'waiting' as InteractiveStatus,
    onRespond: vi.fn(),
  };

  const defaultQuestionProps = {
    type: 'question' as const,
    toolName: 'AskUserQuestion',
    toolInput: {
      questions: [{
        question: 'Which option do you prefer?',
        header: 'Preference',
        options: [
          { label: 'Option A', description: 'First option' },
          { label: 'Option B', description: 'Second option' },
          { label: 'Option C' },
        ],
        multiSelect: false,
      }],
    },
    choices: questionChoices,
    status: 'waiting' as InteractiveStatus,
    onRespond: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // === Permission Mode Tests ===

  describe('Permission mode', () => {
    it('renders approve and reject buttons', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      expect(screen.getByLabelText('승인')).toBeInTheDocument();
      expect(screen.getByLabelText('거부 (턴 중단)')).toBeInTheDocument();
    });

    it('calls onRespond with approved=true when approve clicked', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      await user.click(screen.getByLabelText('승인'));
      expect(defaultPermissionProps.onRespond).toHaveBeenCalledWith(true);
    });

    it('calls onRespond with approved=false when reject clicked', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      await user.click(screen.getByLabelText('거부 (턴 중단)'));
      expect(defaultPermissionProps.onRespond).toHaveBeenCalledWith(false);
    });

    it('shows tool name in header', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      expect(screen.getByText(/권한 요청: Bash/)).toBeInTheDocument();
    });

    it('shows tool input details', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      expect(screen.getByText('npm test')).toBeInTheDocument();
    });
  });

  // === Codex presentation + deny semantics (Epic 41, Story 41.4) ===

  describe('codex presentation + deny semantics (Story 41.4)', () => {
    afterEach(() => {
      useChatStore.setState({ currentSessionProvider: 'claude' });
    });

    it('renders the friendly tool label for codex identifiers in the header', () => {
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          toolName="command_execution"
          toolInput={{ command: 'node -p 1', cwd: 'D:\\w' }}
        />
      );
      // 'command_execution' never surfaces raw — it reads as "Command"
      expect(screen.getByText(/권한 요청: Command/)).toBeInTheDocument();
      expect(screen.queryByText(/command_execution/)).not.toBeInTheDocument();
    });

    it('renders file_change approval as per-file rows with the diff open by default (single file)', () => {
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          toolName="file_change"
          toolInput={{ changes: [{ path: 'D:\\w\\probe.txt', kind: { type: 'add' }, diff: 'X\n' }] }}
        />
      );
      expect(screen.getByTestId('approval-file-diffs')).toBeInTheDocument();
      expect(screen.getByText('[add]')).toBeInTheDocument();
      expect(screen.getByText('D:\\w\\probe.txt')).toBeInTheDocument();
      // The single-file approval opens its inline diff without a click —
      // the patch content IS what is being judged.
      expect(screen.getByTestId('mock-diff-viewer')).toBeInTheDocument();
      expect(screen.getByText('DiffViewer: D:\\w\\probe.txt')).toBeInTheDocument();
    });

    it('keeps multi-file approval diffs collapsed until toggled', async () => {
      const user = userEvent.setup();
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          toolName="file_change"
          toolInput={{
            changes: [
              { path: 'a.txt', kind: { type: 'add' }, diff: 'A\n' },
              { path: 'b.txt', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-x\n+y\n' },
            ],
          }}
        />
      );
      expect(screen.queryByTestId('mock-diff-viewer')).not.toBeInTheDocument();

      const toggles = screen.getAllByLabelText('Diff 보기');
      await user.click(toggles[1]);
      expect(screen.getByText('DiffViewer: b.txt')).toBeInTheDocument();
    });

    it('falls back to the flat changes summary when extraction yields nothing', () => {
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          toolName="file_change"
          toolInput={{ changes: [{ kind: { type: 'add' } }] }}
        />
      );
      // No path on the entry — no rows, keep the summary line ('[add]' alone)
      expect(screen.queryByTestId('approval-file-diffs')).not.toBeInTheDocument();
      expect(screen.getByText(/\[add\]/)).toBeInTheDocument();
    });

    // RU-03.2.3 v2 #15: a person's reject stops the turn on every engine and every
    // approval kind (Codex MCP tools included), so the button says so everywhere —
    // one label and one engine-free hint, whatever the conversation's engine.
    it('says the reject stops the turn on every engine and approval kind', () => {
      const tools: Array<[string, Record<string, unknown>]> = [
        ['Bash', { command: 'npm test' }],
        ['command_execution', { command: 'x' }],
        ['file_change', { changes: null }],
        ['mcp__hammoc__hammoc_snippet_create', { name: 'probe', body: 'x' }],
      ];
      for (const engine of ['claude', 'codex'] as const) {
        useChatStore.setState({ currentSessionProvider: engine });
        for (const [toolName, toolInput] of tools) {
          const { unmount } = render(<InteractiveResponseCard {...defaultPermissionProps} toolName={toolName} toolInput={toolInput} />);
          const reject = screen.getByLabelText('거부 (턴 중단)');
          expect(reject).toHaveTextContent('거부 (턴 중단)');
          expect(reject).toHaveAttribute('title', '거부하면 턴 전체가 멈춥니다 — 거부 후 계속은 없습니다. 부분 응답은 유지됩니다.');
          expect(screen.queryByLabelText('거절')).not.toBeInTheDocument();
          unmount();
        }
      }
    });
  });

  // === Question Mode Tests ===

  describe('Question mode', () => {
    it('renders choice buttons', () => {
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      expect(screen.getByLabelText('Option A')).toBeInTheDocument();
      expect(screen.getByLabelText('Option B')).toBeInTheDocument();
      expect(screen.getByLabelText('Option C')).toBeInTheDocument();
    });

    it('renders "Other" button', () => {
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      expect(screen.getByLabelText('기타 (직접 입력)')).toBeInTheDocument();
    });

    it('hides the "Other" button when the question says free text is not supported (hasCustomOption: false)', () => {
      // CLI-scraped modals without a "Type something" row (e.g. the resume confirm menu) cannot
      // take a typed answer — offering Other would collect an answer no screen can receive.
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          questions={[{
            question: 'Resume this session?',
            header: 'Resume',
            choices: [
              { label: 'Resume from summary', value: 'Resume from summary' },
              { label: 'Resume full session as-is', value: 'Resume full session as-is' },
            ],
            multiSelect: false,
            hasCustomOption: false,
          }]}
        />,
      );
      expect(screen.getByLabelText('Resume from summary')).toBeInTheDocument();
      expect(screen.queryByLabelText('기타 (직접 입력)')).not.toBeInTheDocument();
    });

    it('keeps the "Other" button when hasCustomOption is undefined (SDK-mode questions)', () => {
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          questions={[{
            question: 'Which option do you prefer?',
            header: 'Preference',
            choices: questionChoices,
            multiSelect: false,
          }]}
        />,
      );
      expect(screen.getByLabelText('기타 (직접 입력)')).toBeInTheDocument();
    });

    it('calls onRespond with selected choice value', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('Option A'));
      expect(defaultQuestionProps.onRespond).toHaveBeenCalledWith(true, 'Option A');
    });

    it('shows question text from toolInput', () => {
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      expect(screen.getByText('Which option do you prefer?')).toBeInTheDocument();
    });

    it('renders the question text as Markdown — a decision laid out in sections and a table', () => {
      const question = '**Build on this tree?**\n\n**Reopened**\n\n| node | what changes |\n|---|---|\n| TASK-1 | deploy settings |\n\n**Recommended:** build on it.';
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          questions={[{ question, header: 'Tree', choices: questionChoices, multiSelect: false }]}
        />,
      );
      const text = screen.getByTestId('question-text');
      expect(within(text).getByText('Build on this tree?').tagName).toBe('STRONG');
      expect(within(text).getByRole('table')).toBeInTheDocument();
      expect(within(text).getByRole('cell', { name: 'deploy settings' })).toBeInTheDocument();
      expect(text.textContent).not.toContain('**');
    });

    const renderQuestion = (question: string, extra: Record<string, unknown> = {}) =>
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          questions={[{ question, header: 'Q', choices: questionChoices, multiSelect: false }]}
          {...extra}
        />,
      );

    // RU-03.2.3 verify12 new-A: a tag-shaped placeholder is the asker's text, not markup.
    it('keeps a tag-shaped placeholder in the question', () => {
      renderQuestion('Rename <Component> to <Widget>?\n\nSave it under <project>/docs or keep it?');
      const text = screen.getByTestId('question-text');
      expect(text.textContent).toContain('Rename <Component> to <Widget>?');
      expect(text.textContent).toContain('Save it under <project>/docs or keep it?');
    });

    // RU-03.2.3 verify13 new-A: a component named like an element (`<Link>`, `<Script>`) too.
    it('keeps a component placeholder that shares an element name in the question', () => {
      renderQuestion('Replace <Link> with <Button>?\n\nWrap it in <Script> from next/script, or keep it in _document? Pick one.');
      const text = screen.getByTestId('question-text');
      expect(text.textContent).toContain('Replace <Link> with <Button>?');
      expect(text.textContent).toContain('Wrap it in <Script> from next/script, or keep it in _document? Pick one.');
    });

    // RU-03.2.3 verify14 new-E·new-F: an element named in passing and never closed is text too —
    // it hid the placeholders after it, or showed them as `&lt;Widget>`.
    it('keeps the placeholders after an element named in passing in the question', () => {
      renderQuestion('Keep the CSS in a <style> block, or move it into <Widget>? Pick one.\n\nThen rename <Panel>.\n\nShould the logo be an inline <svg> or the <Logo> component?');
      const text = screen.getByTestId('question-text');
      expect(text.textContent).toContain('Keep the CSS in a <style> block, or move it into <Widget>? Pick one.');
      expect(text.textContent).toContain('Then rename <Panel>.');
      expect(text.textContent).toContain('Should the logo be an inline <svg> or the <Logo> component?');
      expect(text.textContent).not.toContain('&lt;');
    });

    // RU-03.2.3 verify12 new-B: only a line break inside a paragraph or item is kept — the
    // newlines between a nested or loose list's blocks were kept too and drew blank lines.
    it('keeps the line breaks inside a list item without keeping the ones between blocks', () => {
      renderQuestion('- **A:** first\n  more on A\n  - sub point\n\n- **B:** second');
      const text = screen.getByTestId('question-text');
      const [outer] = text.querySelectorAll('li');
      expect([...outer.querySelectorAll('br')].filter((br) => br.closest('li') === outer)).toHaveLength(1);
      expect(within(outer).getByText('sub point').querySelector('br')).toBeNull();
      for (const el of [text, ...text.querySelectorAll('*')]) {
        expect(el.getAttribute('class') ?? '').not.toContain('whitespace-pre');
      }
    });

    // RU-03.2.3 verify12 new-C: outside a conversation the card's own project resolves its links.
    it("resolves the question's file links and the option preview's images in the card's project", async () => {
      const requestFileNavigation = vi.fn();
      useFileStore.setState({ requestFileNavigation });
      useMessageStore.setState({ currentProjectSlug: 'proj-a' });
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          inConversation={false}
          projectSlug="proj-b"
          questions={[{
            question: 'Approve [the spec](docs/spec.md)?',
            header: 'Q',
            choices: [{ label: 'Yes', value: 'Yes', preview: 'Flow:\n\n![flow](docs/flow.png)' }, { label: 'No', value: 'No' }],
            multiSelect: false,
          }]}
        />,
      );
      await userEvent.click(screen.getByText('the spec'));
      expect(requestFileNavigation).toHaveBeenCalledWith('proj-b', 'docs/spec.md', undefined);
      await userEvent.click(screen.getByTestId('choice-preview-toggle'));
      expect(screen.getByRole('img', { name: 'flow' })).toHaveAttribute('src', '/api/projects/proj-b/fs/raw?path=docs%2Fflow.png');
      useMessageStore.setState({ currentProjectSlug: null });
    });

    it('shows per-option descriptions under the labels (not just as a hover tooltip)', () => {
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      // Option A / B carry descriptions; they now render as visible text under each label.
      expect(screen.getByText('First option')).toBeInTheDocument();
      expect(screen.getByText('Second option')).toBeInTheDocument();
    });
  });

  // === Multi-select Mode Tests ===

  describe('Multi-select mode', () => {
    const multiSelectProps = {
      ...defaultQuestionProps,
      multiSelect: true,
    };

    it('renders checkboxes instead of buttons', () => {
      render(<InteractiveResponseCard {...multiSelectProps} />);
      const checkboxes = screen.getAllByRole('checkbox');
      expect(checkboxes).toHaveLength(3);
    });

    it('renders submit button', () => {
      render(<InteractiveResponseCard {...multiSelectProps} />);
      expect(screen.getByLabelText('선택 제출')).toBeInTheDocument();
    });

    it('submit button is disabled when no selection', () => {
      render(<InteractiveResponseCard {...multiSelectProps} />);
      expect(screen.getByLabelText('선택 제출')).toBeDisabled();
    });

    it('calls onRespond with selected values on submit', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...multiSelectProps} />);

      const checkboxes = screen.getAllByRole('checkbox');
      await user.click(checkboxes[0]);
      await user.click(checkboxes[2]);
      await user.click(screen.getByLabelText('선택 제출'));

      expect(multiSelectProps.onRespond).toHaveBeenCalledWith(
        true,
        expect.arrayContaining(['Option A', 'Option C'])
      );
    });

    // RU-03.2.3 v2 #7 (owner decision ①): a multi-select question offers "Other" too —
    // only `hasCustomOption === false` hides it — and its text joins the ticked options.
    describe('"Other" free text', () => {
      it('sends the typed text after the ticked options', async () => {
        const user = userEvent.setup();
        render(<InteractiveResponseCard {...multiSelectProps} />);

        await user.click(screen.getAllByRole('checkbox')[0]);
        await user.click(screen.getByLabelText('기타 (직접 입력)'));
        await user.type(screen.getByLabelText('기타 응답 입력'), 'Option Z');
        await user.click(screen.getByLabelText('선택 제출'));

        expect(multiSelectProps.onRespond).toHaveBeenCalledWith(true, ['Option A', 'Option Z']);
      });

      // RU-03.2.3 v2 verify3 new-1 — the answer is a set; a CLI engine toggles once per entry.
      it('does not repeat a ticked option typed again as "Other"', async () => {
        const user = userEvent.setup();
        render(<InteractiveResponseCard {...multiSelectProps} />);

        await user.click(screen.getAllByRole('checkbox')[0]);
        await user.click(screen.getByLabelText('기타 (직접 입력)'));
        await user.type(screen.getByLabelText('기타 응답 입력'), ' Option A ');
        await user.click(screen.getByLabelText('선택 제출'));

        expect(multiSelectProps.onRespond).toHaveBeenCalledWith(true, ['Option A']);
      });

      it('answers with the text alone, and Enter submits a lone question', async () => {
        const user = userEvent.setup();
        render(<InteractiveResponseCard {...multiSelectProps} />);

        await user.click(screen.getByLabelText('기타 (직접 입력)'));
        expect(screen.getByLabelText('선택 제출')).toBeDisabled();
        await user.type(screen.getByLabelText('기타 응답 입력'), 'Only mine');
        expect(screen.getByLabelText('선택 제출')).toBeEnabled();
        await user.keyboard('{Enter}');

        expect(multiSelectProps.onRespond).toHaveBeenCalledWith(true, ['Only mine']);
      });

      it('Escape closes the entry and drops its text', async () => {
        const user = userEvent.setup();
        render(<InteractiveResponseCard {...multiSelectProps} />);

        await user.click(screen.getAllByRole('checkbox')[1]);
        await user.click(screen.getByLabelText('기타 (직접 입력)'));
        await user.type(screen.getByLabelText('기타 응답 입력'), 'gone');
        await user.keyboard('{Escape}');
        expect(screen.queryByLabelText('기타 응답 입력')).not.toBeInTheDocument();
        await user.click(screen.getByLabelText('선택 제출'));

        expect(multiSelectProps.onRespond).toHaveBeenCalledWith(true, ['Option B']);
      });

      it('is hidden when the question says free text is not supported', () => {
        render(
          <InteractiveResponseCard
            {...multiSelectProps}
            questions={[{ question: 'Q?', header: 'Q', choices: questionChoices, multiSelect: true, hasCustomOption: false }]}
          />,
        );
        expect(screen.queryByLabelText('기타 (직접 입력)')).not.toBeInTheDocument();
      });

      it('in a question set, the text is part of that question\'s answer', async () => {
        const user = userEvent.setup();
        const onRespond = vi.fn();
        render(
          <InteractiveResponseCard
            type="question"
            toolName="AskUserQuestion"
            choices={[]}
            questions={[
              { question: 'Pets?', header: 'Pets', multiSelect: true, choices: [{ label: 'Cat', value: 'Cat' }, { label: 'Dog', value: 'Dog' }] },
              { question: 'Color?', header: 'Color', multiSelect: false, choices: [{ label: 'Red', value: 'Red' }, { label: 'Blue', value: 'Blue' }] },
            ]}
            status="waiting"
            onRespond={onRespond}
          />,
        );

        const otherButtons = screen.getAllByLabelText('기타 (직접 입력)');
        await user.click(otherButtons[0]);
        await user.type(screen.getByLabelText('기타 응답 입력'), 'Hamster');
        await user.keyboard('{Enter}'); // in a set, Enter does not submit the set
        expect(onRespond).not.toHaveBeenCalled();
        await user.click(screen.getByLabelText('Red'));
        await user.click(screen.getByLabelText('전체 응답 제출'));

        expect(onRespond).toHaveBeenCalledWith(true, { 'Pets?': ['Hamster'], 'Color?': 'Red' });
      });
    });
  });

  // === "Other" Text Input Tests ===

  describe('Other text input', () => {
    it('shows text input when "Other" clicked', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('기타 (직접 입력)'));
      expect(screen.getByLabelText('기타 응답 입력')).toBeInTheDocument();
    });

    it('limits input to 1000 characters', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('기타 (직접 입력)'));

      const input = screen.getByLabelText('기타 응답 입력');
      expect(input).toHaveAttribute('maxLength', '1000');
    });

    it('does not submit empty or whitespace-only input', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('기타 (직접 입력)'));

      const submitBtn = screen.getByLabelText('기타 응답 제출');
      expect(submitBtn).toBeDisabled();

      const input = screen.getByLabelText('기타 응답 입력');
      await user.type(input, '   ');
      expect(submitBtn).toBeDisabled();
    });

    it('calls onRespond with trimmed text on submit', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('기타 (직접 입력)'));

      const input = screen.getByLabelText('기타 응답 입력');
      await user.type(input, '  custom answer  ');
      await user.click(screen.getByLabelText('기타 응답 제출'));

      expect(defaultQuestionProps.onRespond).toHaveBeenCalledWith(true, 'custom answer');
    });

    it('submits on Enter key', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('기타 (직접 입력)'));

      const input = screen.getByLabelText('기타 응답 입력');
      await user.type(input, 'my answer');
      await user.keyboard('{Enter}');

      expect(defaultQuestionProps.onRespond).toHaveBeenCalledWith(true, 'my answer');
    });

    // RU-03.2.3 v2 #8: an Enter that confirms an IME composition is not a submit
    it('does not submit on an Enter that confirms an IME composition', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      await user.click(screen.getByLabelText('기타 (직접 입력)'));

      const input = screen.getByLabelText('기타 응답 입력');
      await user.type(input, 'にほんご');
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

      expect(defaultQuestionProps.onRespond).not.toHaveBeenCalled();
      expect(screen.getByLabelText('기타 응답 입력')).toHaveValue('にほんご');

      fireEvent.keyDown(input, { key: 'Enter' });
      expect(defaultQuestionProps.onRespond).toHaveBeenCalledWith(true, 'にほんご');
    });
  });

  // === Status Tests ===

  describe('Responded state', () => {
    it('shows response summary and disables buttons for permission', () => {
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          status="responded"
          approved
        />
      );
      expect(screen.getByText('승인됨')).toBeInTheDocument();
      // Approve/reject buttons should not be visible in responded state
      expect(screen.queryByLabelText('승인')).not.toBeInTheDocument();
    });

    // RU-03.2.3 v2 #2: the outcome is the answer's flag, never its display text.
    it('reads an approval set in another language as approved', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} status="responded" response="Approved" approved />);
      expect(screen.getByText('승인됨')).toBeInTheDocument();
      expect(screen.queryByText('거절됨')).not.toBeInTheDocument();
    });

    it('shows a denial as rejected', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} status="responded" approved={false} />);
      expect(screen.getByText('거절됨')).toBeInTheDocument();
    });

    it('does not call a card settled on reconnect rejected — only that it was answered', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} status="responded" response="(reconnect 전 응답됨)" />);
      expect(screen.getByTestId('permission-outcome-unknown')).toHaveTextContent('(reconnect 전 응답됨)');
      expect(screen.queryByText('거절됨')).not.toBeInTheDocument();
      expect(screen.queryByText('승인됨')).not.toBeInTheDocument();
    });

    it('shows response for question type', () => {
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          status="responded"
          response="Option A"
        />
      );
      expect(screen.getByText('Option A')).toBeInTheDocument();
    });

    it('shows array response joined', () => {
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          status="responded"
          response={['Option A', 'Option C']}
        />
      );
      expect(screen.getByText('Option A, Option C')).toBeInTheDocument();
    });

    it('says a closed question with no answer went unanswered', () => {
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          status="responded"
        />
      );
      expect(screen.getByText('응답 없음')).toBeInTheDocument();
    });

    // RU-03.2.3 v2 #22 (owner Q40 ⓐ): closing takes away what would answer again, never what was asked.
    it('#22 a closed question with no answer keeps its text and shows the options dimmed, not answerable', async () => {
      const onRespond = vi.fn();
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          status="responded"
          onRespond={onRespond}
        />
      );
      expect(screen.getByTestId('question-text')).toHaveTextContent('Which option do you prefer?');
      const optionA = screen.getByRole('button', { name: /Option A/ });
      expect(optionA).toBeDisabled();
      expect(optionA).toHaveTextContent('First option');
      expect(screen.getByRole('button', { name: /Option C/ })).toBeDisabled();
      // No way to answer again: no "Other", no submit.
      expect(screen.queryByRole('button', { name: '기타 (직접 입력)' })).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      await userEvent.click(optionA);
      expect(onRespond).not.toHaveBeenCalled();
    });

    it('#22 an answered closed question keeps its text with the answer under it, options gone', () => {
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          status="responded"
          response="Option B"
        />
      );
      expect(screen.getByTestId('question-text')).toHaveTextContent('Which option do you prefer?');
      expect(screen.getByTestId('question-answer')).toHaveTextContent('Option B');
      expect(screen.queryByRole('button', { name: /Option A/ })).not.toBeInTheDocument();
      expect(screen.queryByText('응답 없음')).not.toBeInTheDocument();
    });

    it('#22 a closed question set puts each answer under its own question', () => {
      const questions = [
        { question: 'Which color?', header: 'Color', choices: [{ label: 'Red', value: 'Red' }, { label: 'Blue', value: 'Blue' }] },
        { question: 'Which sizes?', header: 'Size', multiSelect: true, choices: [{ label: 'S', value: 'S' }, { label: 'L', value: 'L' }] },
      ];
      render(
        <InteractiveResponseCard
          {...defaultQuestionProps}
          questions={questions}
          status="responded"
          response={{ 'Which color?': 'Blue', 'Which sizes?': ['S', 'L'] }}
        />
      );
      const sections = screen.getAllByTestId('closed-question');
      expect(sections).toHaveLength(2);
      expect(within(sections[0]).getByText('Color')).toBeInTheDocument();
      expect(within(sections[0]).getByTestId('question-text')).toHaveTextContent('Which color?');
      expect(within(sections[0]).getByTestId('question-answer')).toHaveTextContent(/^Blue$/);
      expect(within(sections[1]).getByText('Size')).toBeInTheDocument();
      expect(within(sections[1]).getByTestId('question-text')).toHaveTextContent('Which sizes?');
      expect(within(sections[1]).getByTestId('question-answer')).toHaveTextContent(/^S, L$/);
    });

    it('#22 a closed question set nobody answered shows every question with its options dimmed', () => {
      const questions = [
        { question: 'Which color?', header: 'Color', choices: [{ label: 'Red', value: 'Red' }] },
        { question: 'Which size?', header: 'Size', choices: [{ label: 'L', value: 'L' }] },
      ];
      render(<InteractiveResponseCard {...defaultQuestionProps} questions={questions} status="responded" />);
      const sections = screen.getAllByTestId('closed-question');
      expect(sections.map((s) => within(s).getByTestId('question-text').textContent)).toEqual(['Which color?', 'Which size?']);
      expect(screen.getByRole('button', { name: 'Red' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'L' })).toBeDisabled();
      expect(screen.getAllByText('응답 없음')).toHaveLength(1);
    });

    it('#22 an answer that names no question of a set stays one summary line under the questions', () => {
      const questions = [
        { question: 'Which color?', header: 'Color', choices: [{ label: 'Red', value: 'Red' }] },
        { question: 'Which size?', header: 'Size', choices: [{ label: 'L', value: 'L' }] },
      ];
      render(<InteractiveResponseCard {...defaultQuestionProps} questions={questions} status="responded" response="Red and L" />);
      expect(screen.getAllByTestId('question-text')).toHaveLength(2);
      expect(screen.queryByTestId('question-answer')).not.toBeInTheDocument();
      expect(screen.getByText('Red and L')).toBeInTheDocument();
    });
  });

  describe('Sending state', () => {
    it('disables buttons and shows spinner', () => {
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          status="sending"
        />
      );
      expect(screen.getByLabelText('승인')).toBeDisabled();
      expect(screen.getByLabelText('거부 (턴 중단)')).toBeDisabled();
      expect(screen.getByLabelText('전송 중')).toBeInTheDocument();
    });
  });

  describe('Error state', () => {
    it('shows error message and re-enables buttons', () => {
      render(
        <InteractiveResponseCard
          {...defaultPermissionProps}
          status="error"
          errorMessage="연결이 끊어졌습니다. 재연결 후 다시 시도하세요"
        />
      );
      expect(screen.getByText('연결이 끊어졌습니다. 재연결 후 다시 시도하세요')).toBeInTheDocument();
      // Buttons should be enabled for retry in error state
      expect(screen.getByLabelText('승인')).not.toBeDisabled();
    });
  });

  // === Accessibility Tests ===

  describe('Accessibility', () => {
    it('has role="group" and aria-labelledby', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      const card = screen.getByTestId('interactive-response-card');
      expect(card).toHaveAttribute('role', 'group');
      expect(card).toHaveAttribute('aria-labelledby');
    });

    it('all buttons have aria-label', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      const buttons = screen.getAllByRole('button');
      buttons.forEach((btn) => {
        expect(btn).toHaveAttribute('aria-label');
      });
    });

    it('supports keyboard navigation', async () => {
      const user = userEvent.setup();
      render(<InteractiveResponseCard {...defaultPermissionProps} />);

      // Tab to first button
      await user.tab();
      const approveBtn = screen.getByLabelText('승인');
      expect(approveBtn).toHaveFocus();

      // Tab to next button
      await user.tab();
      const rejectBtn = screen.getByLabelText('거부 (턴 중단)');
      expect(rejectBtn).toHaveFocus();

      // Enter to activate
      await user.keyboard('{Enter}');
      expect(defaultPermissionProps.onRespond).toHaveBeenCalledWith(false);
    });
  });

  // === Animation Tests ===

  describe('Animations', () => {
    it('applies fadeInUp animation class', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      const card = screen.getByTestId('interactive-response-card');
      expect(card.className).toContain('animate-fadeInUp');
    });

    it('applies motion-reduce to disable animations', () => {
      render(<InteractiveResponseCard {...defaultPermissionProps} />);
      const card = screen.getByTestId('interactive-response-card');
      expect(card.className).toContain('motion-reduce:animate-none');
    });
  });

  // RU-03.2.3 v2 #16: the 80% cap is the conversation's bubble width; a card outside a
  // conversation (decisions list) is its item's body and takes the item's width. jsdom lays
  // nothing out, so the width rule is pinned by class; the drawn width is the Z sweep's.
  describe('Width', () => {
    it('keeps the bubble width in a conversation (default)', () => {
      render(<InteractiveResponseCard {...defaultQuestionProps} />);
      expect(screen.getByTestId('interactive-response-card').className).toContain('max-w-[80%]');
    });

    it('takes the full width outside a conversation', () => {
      render(<InteractiveResponseCard {...defaultQuestionProps} inConversation={false} />);
      const card = screen.getByTestId('interactive-response-card');
      expect(card.className).not.toContain('max-w-[80%]');
      expect(card.className).toContain('w-full');
    });
  });
});

describe('InteractiveResponseCard — runner launch run-level choice', () => {
  it('offers Auto / Bypass instead of a plain approve, and answers with the pick', async () => {
    const onRespond = vi.fn();
    const user = userEvent.setup();
    render(
      <InteractiveResponseCard
        type="permission"
        toolName="mcp__hammoc__hammoc_runner_spawn"
        toolInput={{ source: 'return 1;' }}
        choices={[]}
        status="waiting"
        runLevelChoice
        onRespond={onRespond}
      />,
    );
    expect(screen.getByTestId('run-level-choice')).toBeInTheDocument();
    expect(screen.queryByLabelText('승인')).not.toBeInTheDocument();
    // RU-03.2.3 v2 #15: the run-level card's reject reads the same as every other.
    const reject = screen.getByRole('button', { name: '거부 (턴 중단)' });
    // RU-03.2.3 v2 verify10 #15: same accessible name and engine-free hint as the plain row.
    expect(reject).toHaveAttribute('aria-label', '거부 (턴 중단)');
    expect(reject).toHaveAttribute('title', '거부하면 턴 전체가 멈춥니다 — 거부 후 계속은 없습니다. 부분 응답은 유지됩니다.');
    await user.click(screen.getByTestId('run-level-bypass'));
    expect(onRespond).toHaveBeenCalledWith(true, 'bypassPermissions');
    await user.click(screen.getByTestId('run-level-auto'));
    expect(onRespond).toHaveBeenCalledWith(true, 'auto');
  });

  it('the answered card names the level it started at', () => {
    render(
      <InteractiveResponseCard
        type="permission"
        toolName="mcp__hammoc__hammoc_runner_spawn"
        toolInput={{ source: 'return 1;' }}
        choices={[]}
        status="responded"
        response="bypassPermissions"
        runLevelChoice
      />,
    );
    expect(screen.getByText('Bypass로 실행함')).toBeInTheDocument();
  });
});

describe('InteractiveResponseCard — option preview (ISSUE-165)', () => {
  const previewChoices: InteractiveChoice[] = [
    { label: '승인', preview: 'a.md\n  b.md', value: '승인' },
    { label: '보류', value: '보류' },
  ];
  const props = {
    type: 'question' as const,
    toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: '승인할까요?', header: '트리 게이트', options: [] }] },
    choices: previewChoices,
  };

  const toggleFor = (label: string) => screen.getByRole('button', { name: `미리보기: ${label}` });

  it('puts a preview toggle at the right of each option that has one — nothing open yet', () => {
    render(<InteractiveResponseCard {...props} status="waiting" onRespond={vi.fn()} />);

    const toggles = screen.getAllByTestId('choice-preview-toggle');
    expect(toggles).toHaveLength(1);
    expect(toggles[0]).toHaveAttribute('aria-expanded', 'false');
    // The toggle shares the option's row, after its answer button
    expect(toggles[0].previousElementSibling).toBe(screen.getByRole('button', { name: '승인' }));
    expect(screen.queryByTestId('choice-preview-panel')).not.toBeInTheDocument();
  });

  it('opens the preview right under its option without answering, and closes it again', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    render(<InteractiveResponseCard {...props} status="waiting" onRespond={onRespond} />);

    await user.click(toggleFor('승인'));
    expect(onRespond).not.toHaveBeenCalled();
    expect(toggleFor('승인')).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByTestId('choice-preview-panel');
    expect(panel.previousElementSibling).toContainElement(toggleFor('승인'));
    // Line breaks and the indent survive (shown verbatim)
    const preview = within(panel).getByTestId('choice-preview');
    expect(preview.textContent).toBe('a.md\n  b.md');
    expect(preview).toHaveAttribute('data-mode', 'verbatim');

    await user.click(toggleFor('승인'));
    expect(screen.queryByTestId('choice-preview-panel')).not.toBeInTheDocument();
  });

  it('the option itself still answers in one click', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    render(<InteractiveResponseCard {...props} status="waiting" onRespond={onRespond} />);

    await user.click(screen.getByRole('button', { name: '승인' }));
    expect(onRespond).toHaveBeenCalledWith(true, '승인');
  });

  it('a locked card still opens previews but does not answer', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    render(<InteractiveResponseCard {...props} status="waiting" disabled onRespond={onRespond} />);

    expect(screen.getByRole('button', { name: '승인' })).toBeDisabled();
    await user.click(toggleFor('승인'));
    expect(screen.getByTestId('choice-preview-panel')).toBeInTheDocument();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('renders a preview with a code fence as markdown', async () => {
    const user = userEvent.setup();
    render(
      <InteractiveResponseCard
        {...props}
        choices={[{ label: 'Hook', preview: 'Use a hook:\n\n```ts\nconst x = useThing();\n```', value: 'Hook' }, { label: 'Class', value: 'Class' }]}
        status="waiting"
        onRespond={vi.fn()}
      />,
    );
    await user.click(toggleFor('Hook'));
    const preview = screen.getByTestId('choice-preview');
    expect(preview).toHaveAttribute('data-mode', 'markdown');
    expect(preview.textContent).toContain('const x = useThing();');
    expect(preview.textContent).not.toContain('```');
  });

  it('in a multi-question card the toggle does not pick; the option does', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    render(
      <InteractiveResponseCard
        type="question"
        toolName="AskUserQuestion"
        choices={[]}
        questions={[
          { question: '레이아웃?', header: '레이아웃', multiSelect: false, choices: [
            { label: 'Grid', preview: '+---+---+\n| A | B |\n+---+---+', value: 'Grid' },
            { label: 'List', value: 'List' },
          ] },
          { question: '색?', header: '색', multiSelect: false, choices: [{ label: '파랑', value: '파랑' }, { label: '빨강', value: '빨강' }] },
        ]}
        status="waiting"
        onRespond={onRespond}
      />,
    );

    await user.click(toggleFor('Grid'));
    expect(screen.getByTestId('choice-preview').textContent).toBe('+---+---+\n| A | B |\n+---+---+');
    await user.click(screen.getByRole('button', { name: '파랑' }));
    expect(screen.getByRole('button', { name: '전체 응답 제출' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Grid' }));
    await user.click(screen.getByRole('button', { name: '전체 응답 제출' }));
    expect(onRespond).toHaveBeenCalledWith(true, { '레이아웃?': 'Grid', '색?': '파랑' });
  });

  it('in a multi-select question the toggle does not tick the option', async () => {
    const user = userEvent.setup();
    render(
      <InteractiveResponseCard
        type="question"
        toolName="AskUserQuestion"
        choices={[]}
        questions={[
          { question: '어느 것?', header: '고르기', multiSelect: true, choices: [
            { label: 'A', preview: '- one\n- two', value: 'A' },
            { label: 'B', value: 'B' },
          ] },
        ]}
        status="waiting"
        onRespond={vi.fn()}
      />,
    );

    await user.click(toggleFor('A'));
    expect(screen.getByTestId('choice-preview-panel')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'A' })).not.toBeChecked();
  });

  it('an answered (history) card keeps only the picked option\'s preview', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<InteractiveResponseCard {...props} status="responded" response="승인" />);

    const toggle = screen.getByTestId('choice-preview-toggle');
    expect(toggle).toHaveTextContent('미리보기: 승인');
    await user.click(toggle);
    expect(screen.getByTestId('choice-preview')).toBeInTheDocument();
    unmount();

    // Picked an option without a preview: nothing to reopen
    render(<InteractiveResponseCard {...props} status="responded" response="보류" />);
    expect(screen.queryByTestId('choice-preview-toggle')).not.toBeInTheDocument();
  });
});

// RU-03.2.3 v2 verify20 #23: a plan approval raised outside a turn has no tool card to attach to
// and comes as an independent approval card — it fell back to the plain approval (the plan as
// 200 characters of raw JSON, a bare "approve") instead of the tool card's plan body and mode buttons.
describe('InteractiveResponseCard — independent plan approval (ExitPlanMode)', () => {
  const longPlan = [
    '# Plan: create the board issue',
    '',
    '## Context',
    'x'.repeat(240),
    '',
    '## Steps',
    '1. write the issue file',
    '2. FINAL-STEP-MARKER verify it',
  ].join('\n');
  const planProps = {
    type: 'permission' as const,
    toolName: 'ExitPlanMode',
    toolInput: { plan: longPlan, allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }] },
    choices: [],
    status: 'waiting' as InteractiveStatus,
  };

  it('draws the whole plan as markdown, not the raw-JSON fallback', () => {
    render(<InteractiveResponseCard {...planProps} onRespond={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Plan: create the board issue' })).toBeInTheDocument();
    expect(screen.getByText(/FINAL-STEP-MARKER/)).toBeInTheDocument();
    expect(screen.getByText('run tests', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/\{"plan"/)).not.toBeInTheDocument();
  });

  it('offers the mode buttons — each approves with its mode — and the plan reject', () => {
    const onRespond = vi.fn();
    render(<InteractiveResponseCard {...planProps} onRespond={onRespond} />);
    expect(screen.queryByRole('button', { name: '승인' })).not.toBeInTheDocument();
    const modes = [
      ['Ask 모드로 승인', 'default'],
      ['Edits 모드로 승인', 'acceptEdits'],
      ['Auto 모드로 승인', 'auto'],
      ['Bypass 모드로 승인', 'bypassPermissions'],
    ] as const;
    for (const [label, mode] of modes) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(onRespond).toHaveBeenLastCalledWith(true, mode);
    }
    const reject = screen.getByRole('button', { name: '거절 (계속 플래닝)' });
    expect(reject).toHaveAttribute('title', '거부하면 턴 전체가 멈춥니다 — 거부 후 계속은 없습니다. 부분 응답은 유지됩니다.');
    fireEvent.click(reject);
    expect(onRespond).toHaveBeenLastCalledWith(false);
  });

  it('keeps the plan readable and drops the buttons once answered', () => {
    render(<InteractiveResponseCard {...planProps} status="responded" approved onRespond={vi.fn()} />);
    expect(screen.getByText(/FINAL-STEP-MARKER/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Auto 모드로 승인' })).not.toBeInTheDocument();
    expect(screen.getByText('승인됨')).toBeInTheDocument();
  });

  it('leaves a plain independent approval as it was', () => {
    render(<InteractiveResponseCard {...planProps} toolName="Bash" toolInput={{ command: 'npm test' }} onRespond={vi.fn()} />);
    expect(screen.getByRole('button', { name: '승인' })).toBeInTheDocument();
    expect(screen.queryByTestId('plan-approval')).not.toBeInTheDocument();
  });
});
