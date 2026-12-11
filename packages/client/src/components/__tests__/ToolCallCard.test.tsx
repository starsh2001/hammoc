/**
 * ToolCallCard Tests
 * [Source: Story 3.5 - Task 6]
 *
 * The component now:
 * - Shows tool_use with compact card (tool name, checkmark, and path display)
 * - Shows tool_result only for errors (success results are not rendered)
 * - Edit/Write tools show line changes and Diff button (same card format)
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ToolCallCard } from '../ToolCallCard';
import { ToolCard } from '../ToolCard';
import type { HistoryMessage } from '@hammoc/shared';

// Mock DiffViewer
vi.mock('../LazyDiffViewer', () => ({
  LazyDiffViewer: vi.fn(({ filePath, onClose }: { filePath: string; onClose?: () => void }) => (
    <div data-testid="mock-diff-viewer">
      <span>DiffViewer: {filePath}</span>
      <button onClick={onClose}>Close</button>
    </div>
  )),
}));

// Mock ToolResultRenderer
vi.mock('../ToolResultRenderer', () => ({
  ToolResultRenderer: vi.fn(({ toolName, result }: { toolName: string; result?: string }) => (
    result ? <div data-testid="mock-tool-result-renderer">{toolName}: {result}</div> : null
  )),
}));

describe('ToolCallCard', () => {
  const toolUseMessage: HistoryMessage = {
    id: 'msg-1',
    type: 'tool_use',
    content: 'Calling Read',
    timestamp: '2026-01-15T10:00:00Z',
    toolName: 'Read',
    toolInput: { file_path: '/src/index.ts' },
  };

  const toolResultSuccess: HistoryMessage = {
    id: 'msg-2',
    type: 'tool_result',
    content: 'file content here',
    timestamp: '2026-01-15T10:00:01Z',
    toolResult: {
      success: true,
      output: 'export const app = express();',
    },
  };

  const toolResultError: HistoryMessage = {
    id: 'msg-3',
    type: 'tool_result',
    content: 'File not found',
    timestamp: '2026-01-15T10:00:01Z',
    toolResult: {
      success: false,
      error: 'ENOENT: no such file or directory',
    },
  };

  it('should render tool_use with tool name', () => {
    render(<ToolCallCard message={toolUseMessage} />);

    expect(screen.getByText('Read')).toBeInTheDocument();
  });

  it('should render tool_use with file path from toolInput', () => {
    render(<ToolCallCard message={toolUseMessage} />);

    // ToolPathDisplay shows the file path
    expect(screen.getByText(/index\.ts/)).toBeInTheDocument();
  });

  it('should not render successful Edit tool_result (already shown via tool_use)', () => {
    const editToolResult: HistoryMessage = {
      ...toolResultSuccess,
      toolName: 'Edit',
    };
    const { container } = render(<ToolCallCard message={editToolResult} />);

    // Edit success results return null
    expect(container.firstChild).toBeNull();
  });

  it('should not render successful Read tool_result (already shown via tool_use)', () => {
    const readToolResult: HistoryMessage = {
      ...toolResultSuccess,
      toolName: 'Read',
      toolInput: { file_path: '/src/index.ts' },
    };
    const { container } = render(<ToolCallCard message={readToolResult} />);

    // Read success results return null (skipped like Edit/Write)
    expect(container.firstChild).toBeNull();
  });

  it('should render failed tool_result with error', () => {
    render(<ToolCallCard message={toolResultError} />);

    expect(screen.getByText(/ENOENT/)).toBeInTheDocument();
  });

  it('should have correct aria label for tool_use', () => {
    render(<ToolCallCard message={{ ...toolUseMessage, toolResult: { success: true, output: 'x' } }} />);

    expect(screen.getByRole('listitem')).toHaveAttribute(
      'aria-label',
      '도구 완료: Read'
    );
  });

  // RU-03.2.3 v2 #6 (owner decision ①): a settled call with no result record is not
  // shown as done — it is running while the conversation has a turn in progress,
  // otherwise a neutral "no result" (the engine died before writing one).
  describe('a call without a result record', () => {
    it('shows a neutral "no result" when no turn is running', () => {
      render(<ToolCallCard message={toolUseMessage} />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 결과 없음: Read');
      expect(screen.getByText('결과 없음')).toBeInTheDocument();
      expect(document.querySelector('.text-green-500')).toBeNull();
    });

    it('shows it as running while the conversation has a turn in progress', () => {
      render(<ToolCallCard message={toolUseMessage} turnInProgress />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 실행 중: Read');
      expect(screen.queryByText('결과 없음')).not.toBeInTheDocument();
      expect(document.querySelector('.animate-spin')).not.toBeNull();
    });

    it('keeps a call with a result as completed even while a turn runs', () => {
      render(<ToolCallCard message={{ ...toolUseMessage, toolResult: { success: true, output: 'x' } }} turnInProgress />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 완료: Read');
      expect(document.querySelector('.text-green-500')).not.toBeNull();
    });

    it('keeps a failed call as failed', () => {
      render(<ToolCallCard message={{ ...toolUseMessage, toolResult: { success: false, error: 'boom' } }} />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 실패: Read');
    });
  });

  // RU-03.2.3 v2 #1: only the engine's record of a user deny reads as "rejected" —
  // a tool's own "Permission denied" failure keeps its error text on the card.
  describe('user deny vs. a permission failure', () => {
    const failedCall = (error: string): HistoryMessage => ({
      ...toolUseMessage,
      toolName: 'Bash',
      toolInput: { command: 'ls /root' },
      toolResult: { success: false, error },
    });

    it('shows a tool\'s own "Permission denied" as a failure with its error', () => {
      const error = "ls: cannot open directory '/root': Permission denied";
      render(<ToolCallCard message={failedCall(error)} />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 실패: Bash');
      expect(screen.getByText(error)).toBeInTheDocument();
      expect(screen.queryByText('거절됨')).not.toBeInTheDocument();
    });

    it('shows an EACCES read failure as a failure', () => {
      render(<ToolCallCard message={failedCall('EACCES: permission denied, open \'/etc/shadow\'')} />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 실패: Bash');
    });

    it.each([
      ['Hammoc permission callback', 'User denied permission'],
      ['Claude Code deny', "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."],
    ])('shows the %s record as rejected', (_source, error) => {
      render(<ToolCallCard message={failedCall(error)} />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 거절됨: Bash');
      expect(screen.getByText('거절됨')).toBeInTheDocument();
    });
  });

  // RU-08 v2 #42: the server's English reason for a Codex command still running
  // at the turn's end reads translated on the failure card (live and reloaded
  // cards both pass through here); any other error text stays as recorded.
  describe('a failure reason the server wrote', () => {
    const STILL_RUNNING = 'Still running when the turn ended, so it was stopped.';
    const failedCommand = (error: string): HistoryMessage => ({
      ...toolUseMessage,
      toolName: 'shell_command',
      toolInput: { command: 'sleep 60' },
      toolResult: { success: false, error },
    });

    it('shows the "still running when the turn ended" reason in the user\'s language, still as a failure', () => {
      render(<ToolCallCard message={failedCommand(STILL_RUNNING)} />);

      expect(screen.getByRole('listitem')).toHaveAttribute('aria-label', '도구 실패: Command');
      expect(screen.getByText('턴이 끝날 때 아직 실행 중이어서 정리되었습니다.')).toBeInTheDocument();
      expect(screen.queryByText(STILL_RUNNING)).not.toBeInTheDocument();
    });

    it('keeps other error text, including one that only quotes the sentence, as recorded (control)', () => {
      const interrupted = 'Ended without output or an exit code — the command was interrupted.';
      const quoted = `echo: ${STILL_RUNNING}`;
      const { unmount } = render(<ToolCallCard message={failedCommand(interrupted)} />);
      expect(screen.getByText(interrupted)).toBeInTheDocument();
      unmount();
      render(<ToolCallCard message={failedCommand(quoted)} />);
      expect(screen.getByText(quoted)).toBeInTheDocument();
    });
  });

  it('should have correct aria label for failed tool_result', () => {
    render(<ToolCallCard message={toolResultError} />);

    expect(screen.getByRole('listitem')).toHaveAttribute(
      'aria-label',
      '도구 결과: 실패'
    );
  });

  it('should display Wrench icon for tool_use', () => {
    const { container } = render(<ToolCallCard message={toolUseMessage} />);

    // Lucide icons render as SVG
    const svgs = container.querySelectorAll('svg');
    expect(svgs.length).toBeGreaterThan(0);
  });

  it('should display CheckCircle icon for tool_use (completed state)', () => {
    const { container } = render(<ToolCallCard message={{ ...toolUseMessage, toolResult: { success: true, output: 'x' } }} />);

    // tool_use shows Wrench, CheckCircle, and possibly icons from ToolPathDisplay
    const svgs = container.querySelectorAll('svg');
    expect(svgs.length).toBeGreaterThanOrEqual(2); // At least Wrench + CheckCircle
  });

  it('should display XCircle icon for failed result', () => {
    const { container } = render(<ToolCallCard message={toolResultError} />);

    const svg = container.querySelector('svg');
    expect(svg).toBeInTheDocument();
  });

  it('should show failure message for failed tool_result', () => {
    render(<ToolCallCard message={toolResultError} />);

    expect(screen.getByText('도구 실패')).toBeInTheDocument();
  });

  it('should truncate long error messages', () => {
    const longError = 'a'.repeat(600);
    const message: HistoryMessage = {
      ...toolResultError,
      toolResult: {
        success: false,
        error: longError,
      },
    };

    render(<ToolCallCard message={message} />);

    // Error is sliced to 500 characters
    const errorText = screen.getByText((_, element) => {
      return element?.textContent?.length === 500;
    });
    expect(errorText).toBeInTheDocument();
  });

  it('should render TodoWrite with todo items', () => {
    const todoMessage: HistoryMessage = {
      id: 'msg-todo',
      type: 'tool_use',
      content: 'Updating todos',
      timestamp: '2026-01-15T10:00:00Z',
      toolName: 'TodoWrite',
      toolInput: {
        todos: [
          { content: 'Task 1', status: 'completed' },
          { content: 'Task 2', status: 'in_progress' },
          { content: 'Task 3', status: 'pending' },
        ],
      },
    };

    render(<ToolCallCard message={todoMessage} />);

    expect(screen.getByText('Update Todos')).toBeInTheDocument();
    expect(screen.getByText('Task 1')).toBeInTheDocument();
    expect(screen.getByText('Task 2')).toBeInTheDocument();
    expect(screen.getByText('Task 3')).toBeInTheDocument();
  });

  // Edit/Write tool tests - collapsible path with Diff button
  it('renders Edit tool with collapsed filename and line changes', () => {
    const editMessage: HistoryMessage = {
      id: 'msg-edit',
      type: 'tool_use',
      content: 'Editing file',
      timestamp: '2026-01-15T10:00:00Z',
      toolName: 'Edit',
      toolInput: { file_path: '/src/app.ts', old_string: 'line1\nline2', new_string: 'line1\nline2\nline3' },
    };

    render(<ToolCallCard message={editMessage} />);

    // Same card format with tool name
    expect(screen.getByText('Edit')).toBeInTheDocument();
    // Collapsed: shows filename only
    expect(screen.getByText('app.ts')).toBeInTheDocument();
    // Line changes displayed
    expect(screen.getByText('+3')).toBeInTheDocument();
    expect(screen.getByText('-2')).toBeInTheDocument();
    // Diff button always visible alongside collapsed filename
    expect(screen.getByRole('button', { name: 'Diff 보기' })).toBeInTheDocument();
  });

  it('expands to show full path and Diff button', () => {
    const editMessage: HistoryMessage = {
      id: 'msg-edit',
      type: 'tool_use',
      content: 'Editing file',
      timestamp: '2026-01-15T10:00:00Z',
      toolName: 'Edit',
      toolInput: { file_path: '/src/app.ts', old_string: 'old', new_string: 'new' },
    };

    render(<ToolCallCard message={editMessage} />);

    // Click to expand
    fireEvent.click(screen.getByRole('button', { name: '전체 경로 보기' }));

    // Full path shown
    expect(screen.getByText('/src/app.ts')).toBeInTheDocument();
    // Diff button now visible
    expect(screen.getByRole('button', { name: 'Diff 보기' })).toBeInTheDocument();
  });

  it('renders Write tool with line changes', () => {
    const writeMessage: HistoryMessage = {
      id: 'msg-write',
      type: 'tool_use',
      content: 'Writing file',
      timestamp: '2026-01-15T10:00:00Z',
      toolName: 'Write',
      toolInput: { file_path: '/src/new.ts', content: 'line1\nline2\nline3' },
    };

    render(<ToolCallCard message={writeMessage} />);

    expect(screen.getByText('Write')).toBeInTheDocument();
    expect(screen.getByText('new.ts')).toBeInTheDocument();
    // Write: original is empty, so -0
    expect(screen.getByText('+3')).toBeInTheDocument();
    expect(screen.getByText('-0')).toBeInTheDocument();
  });

  it('opens DiffViewer when Diff button is clicked after expanding', () => {
    const editMessage: HistoryMessage = {
      id: 'msg-edit',
      type: 'tool_use',
      content: 'Editing file',
      timestamp: '2026-01-15T10:00:00Z',
      toolName: 'Edit',
      toolInput: { file_path: '/src/app.ts', old_string: 'old', new_string: 'new' },
    };

    render(<ToolCallCard message={editMessage} />);

    // DiffViewer not shown initially
    expect(screen.queryByTestId('mock-diff-viewer')).not.toBeInTheDocument();

    // Expand first
    fireEvent.click(screen.getByRole('button', { name: '전체 경로 보기' }));

    // Click Diff button
    fireEvent.click(screen.getByRole('button', { name: 'Diff 보기' }));

    // DiffViewer shown
    expect(screen.getByTestId('mock-diff-viewer')).toBeInTheDocument();
    expect(screen.getByText('DiffViewer: /src/app.ts')).toBeInTheDocument();
  });

  it('closes DiffViewer when close button is clicked', () => {
    const editMessage: HistoryMessage = {
      id: 'msg-edit',
      type: 'tool_use',
      content: 'Editing file',
      timestamp: '2026-01-15T10:00:00Z',
      toolName: 'Edit',
      toolInput: { file_path: '/src/app.ts', old_string: 'old', new_string: 'new' },
    };

    render(<ToolCallCard message={editMessage} />);

    // Expand and open DiffViewer
    fireEvent.click(screen.getByRole('button', { name: '전체 경로 보기' }));
    fireEvent.click(screen.getByRole('button', { name: 'Diff 보기' }));
    expect(screen.getByTestId('mock-diff-viewer')).toBeInTheDocument();

    // Close DiffViewer
    fireEvent.click(screen.getByText('Close'));
    expect(screen.queryByTestId('mock-diff-viewer')).not.toBeInTheDocument();
  });

  it('renders default card for non-Edit/Write tool_use', () => {
    render(<ToolCallCard message={toolUseMessage} />);

    expect(screen.queryByRole('button', { name: 'Diff 보기' })).not.toBeInTheDocument();
    expect(screen.getByText('Read')).toBeInTheDocument();
  });

  // Story 7.2 - tool icon and expand/collapse tests
  describe('tool detail expand/collapse (Story 7.2)', () => {
    it('shows path display for Read tool via ToolPathDisplay', () => {
      const readMessage: HistoryMessage = {
        id: 'msg-read',
        type: 'tool_use',
        content: 'Reading file',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Read',
        toolInput: { file_path: '/src/app.ts', limit: 100 },
      };

      render(<ToolCallCard message={readMessage} />);

      // Shows collapsed filename via ToolPathDisplay
      expect(screen.getByText('app.ts')).toBeInTheDocument();

      // Expand to see full path
      const toggle = screen.getByRole('button', { name: '전체 내용 보기' });
      fireEvent.click(toggle);
      expect(screen.getByText('/src/app.ts')).toBeInTheDocument();
    });

    it('shows expand toggle for Grep tool with extra params', () => {
      const grepMessage: HistoryMessage = {
        id: 'msg-grep',
        type: 'tool_use',
        content: 'Searching',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Grep',
        toolInput: { pattern: 'import.*from', path: '/src' },
      };

      render(<ToolCallCard message={grepMessage} />);

      // Shows pattern as primary display info
      expect(screen.getByText('import.*from')).toBeInTheDocument();

      // Expand to see extra params (path)
      const toggle = screen.getByRole('button', { name: '전체 내용 보기' });
      fireEvent.click(toggle);
      expect(screen.getByText(/path/)).toBeInTheDocument();
      expect(screen.getByText('/src')).toBeInTheDocument();
    });

    it('does not show detail toggle for Bash tool (shows full command)', () => {
      const bashMessage: HistoryMessage = {
        id: 'msg-bash',
        type: 'tool_use',
        content: 'Running command',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
      };

      render(<ToolCallCard message={bashMessage} />);

      // Bash shows command text directly via ToolPathDisplay
      expect(screen.getByText('npm test')).toBeInTheDocument();
    });

    it('does not show detail toggle for Edit tool (uses own collapse)', () => {
      const editMessage: HistoryMessage = {
        id: 'msg-edit',
        type: 'tool_use',
        content: 'Editing',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Edit',
        toolInput: { file_path: '/src/app.ts', old_string: 'old', new_string: 'new' },
      };

      render(<ToolCallCard message={editMessage} />);

      // Edit has its own collapse button for path
      expect(screen.getByRole('button', { name: '전체 경로 보기' })).toBeInTheDocument();
    });
  });

  // Story 7.3 - tool_result rendering integration
  describe('tool_result rendering (Story 7.3)', () => {
    it('skips result rendering for Read tool_result (success)', () => {
      const readResult: HistoryMessage = {
        id: 'msg-read-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Read',
        toolInput: { file_path: '/src/index.ts' },
        toolResult: { success: true, output: 'const x = 1;' },
      };

      const { container } = render(<ToolCallCard message={readResult} />);

      // Read success results return null (already shown via tool_use card)
      expect(container.firstChild).toBeNull();
    });

    it('renders ToolResultRenderer for Bash tool_result', () => {
      const bashResult: HistoryMessage = {
        id: 'msg-bash-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        toolResult: { success: true, output: 'All tests passed' },
      };

      render(<ToolCallCard message={bashResult} />);

      expect(screen.getByTestId('mock-tool-result-renderer')).toBeInTheDocument();
    });

    it('renders ToolResultRenderer for Glob tool_result', () => {
      const globResult: HistoryMessage = {
        id: 'msg-glob-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Glob',
        toolResult: { success: true, output: 'file1.ts\nfile2.ts' },
      };

      render(<ToolCallCard message={globResult} />);

      expect(screen.getByTestId('mock-tool-result-renderer')).toBeInTheDocument();
    });

    it('renders ToolResultRenderer for Grep tool_result', () => {
      const grepResult: HistoryMessage = {
        id: 'msg-grep-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Grep',
        toolResult: { success: true, output: 'src/app.ts:1:import' },
      };

      render(<ToolCallCard message={grepResult} />);

      expect(screen.getByTestId('mock-tool-result-renderer')).toBeInTheDocument();
    });

    it('skips result rendering for Edit tool_result (success)', () => {
      const editResult: HistoryMessage = {
        id: 'msg-edit-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Edit',
        toolResult: { success: true, output: 'File edited' },
      };

      const { container } = render(<ToolCallCard message={editResult} />);

      expect(container.firstChild).toBeNull();
    });

    it('skips result rendering for Write tool_result (success)', () => {
      const writeResult: HistoryMessage = {
        id: 'msg-write-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Write',
        toolResult: { success: true, output: 'File written' },
      };

      const { container } = render(<ToolCallCard message={writeResult} />);

      expect(container.firstChild).toBeNull();
    });

    it('skips result rendering for TodoWrite tool_result (success)', () => {
      const todoResult: HistoryMessage = {
        id: 'msg-todo-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'TodoWrite',
        toolResult: { success: true, output: 'Todos updated' },
      };

      const { container } = render(<ToolCallCard message={todoResult} />);

      expect(container.firstChild).toBeNull();
    });

    it('renders Bash tool_use with description collapsed, expands to show command and collapsible output', () => {
      const bashUse: HistoryMessage = {
        id: 'msg-bash-use',
        type: 'tool_use',
        content: 'Running command',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Bash',
        toolInput: { command: 'npm test', description: 'Run tests' },
        toolResult: { success: true, output: 'All tests passed' },
      };

      render(<ToolCallCard message={bashUse} resultOutput="All tests passed" />);

      // Collapsed: shows description
      expect(screen.getByText('Bash')).toBeInTheDocument();
      expect(screen.getByText('Run tests')).toBeInTheDocument();

      // Expand ToolPathDisplay to see command (IN)
      const toggle = screen.getByRole('button', { name: '전체 내용 보기' });
      fireEvent.click(toggle);
      expect(screen.getByText(/IN/)).toBeInTheDocument();
      expect(screen.getByText('npm test')).toBeInTheDocument();

      // Output is in collapsible "결과 보기" section
      const resultToggle = screen.getByRole('button', { name: /결과 보기/ });
      expect(resultToggle).toBeInTheDocument();
      fireEvent.click(resultToggle);
      expect(screen.getByText(/All tests passed/)).toBeInTheDocument();
    });

    it('does not show output when Bash tool_use has no resultOutput', () => {
      const bashUse: HistoryMessage = {
        id: 'msg-bash-use',
        type: 'tool_use',
        content: 'Running command',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
      };

      render(<ToolCallCard message={bashUse} />);

      // Shows command directly (no description, so command is primary)
      expect(screen.getByText('Bash')).toBeInTheDocument();
      expect(screen.getByText('npm test')).toBeInTheDocument();
    });

    it('still shows error for failed tool_result (existing behavior)', () => {
      const errorResult: HistoryMessage = {
        id: 'msg-error-result',
        type: 'tool_result',
        content: '',
        timestamp: '2026-01-15T10:00:01Z',
        toolName: 'Read',
        toolResult: { success: false, error: 'File not found' },
      };

      render(<ToolCallCard message={errorResult} />);

      expect(screen.getByText(/File not found/)).toBeInTheDocument();
      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();
    });
  });

  // The replayed task list (utils/taskChecklist) must survive a session reload:
  // history cards read the result from a different field than live cards do, so
  // this path needs its own coverage.
  describe('replayed task checklist (history reload)', () => {
    const created = (id: number, subject: string) => `Task #${id} created successfully: ${subject}`;

    const taskUse = (
      id: string,
      toolName: string,
      toolInput: Record<string, unknown>,
      output?: string,
      success = true
    ): HistoryMessage => ({
      id,
      type: 'tool_use',
      content: '',
      timestamp: '2026-01-15T10:00:00Z',
      toolName,
      toolInput,
      toolResult: output !== undefined || !success ? { success, output, error: success ? undefined : 'boom' } : undefined,
    } as HistoryMessage);

    async function seedHistory(messages: HistoryMessage[]) {
      const { useMessageStore } = await import('../../stores/messageStore');
      const { __resetTaskChecklistCache } = await import('../../hooks/useTaskChecklist');
      __resetTaskChecklistCache();
      useMessageStore.setState({ messages });
    }

    afterEach(async () => {
      const { useMessageStore } = await import('../../stores/messageStore');
      const { __resetTaskChecklistCache } = await import('../../hooks/useTaskChecklist');
      useMessageStore.setState({ messages: [] });
      __resetTaskChecklistCache();
    });

    it('renders a restored TaskCreate as the full list as of that create', async () => {
      const messages = [
        taskUse('m1', 'TaskCreate', { subject: 'A' }, created(1, 'A')),
        taskUse('m2', 'TaskCreate', { subject: 'B' }, created(2, 'B')),
      ];
      await seedHistory(messages);

      // Second create: the card must show the list grown to A + B
      render(<ToolCallCard message={messages[1]} resultOutput={messages[1].toolResult?.output} />);

      expect(screen.getByText('Task List')).toBeInTheDocument();
      expect(screen.queryByText('Create Task')).not.toBeInTheDocument();
      expect(screen.getByText('A')).toBeInTheDocument();
      expect(screen.getByText('B')).toBeInTheDocument();
    });

    it('renders a restored TaskUpdate with the subject carried from the earlier create', async () => {
      const messages = [
        taskUse('m1', 'TaskCreate', { subject: 'Wire the parser' }, created(1, 'Wire the parser')),
        taskUse('m2', 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status'),
      ];
      await seedHistory(messages);

      render(<ToolCallCard message={messages[1]} resultOutput={messages[1].toolResult?.output} />);

      // The stored update result has no subject — it comes from the replay
      expect(screen.getByText('Task List')).toBeInTheDocument();
      expect(screen.getByText('Wire the parser')).toBeInTheDocument();
      expect(screen.queryByText('Updated task #1 status')).not.toBeInTheDocument();
    });

    it('leaves a failed restored task call as an ordinary error card', async () => {
      const messages = [
        taskUse('m1', 'TaskCreate', { subject: 'A' }, created(1, 'A')),
        taskUse('m2', 'TaskUpdate', { taskId: '1', status: 'completed' }, undefined, false),
      ];
      await seedHistory(messages);

      render(<ToolCallCard message={messages[1]} />);

      expect(screen.queryByText('Task List')).not.toBeInTheDocument();
      expect(screen.getByText('Update Task')).toBeInTheDocument();
    });

    it('leaves non-task tools untouched', async () => {
      const messages = [taskUse('m1', 'TaskCreate', { subject: 'A' }, created(1, 'A'))];
      await seedHistory(messages);

      const bash: HistoryMessage = {
        id: 'm9',
        type: 'tool_use',
        content: '',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
      };
      render(<ToolCallCard message={bash} />);

      expect(screen.getByText('Bash')).toBeInTheDocument();
      expect(screen.queryByText('Task List')).not.toBeInTheDocument();
    });
  });

  /**
   * Some tools answer with a picture. Before this, a tool result was a string
   * and nothing else, so an image-producing tool could only ever describe its
   * output — the card showed text (or base64) where the image belonged.
   */
  describe('tool-produced images', () => {
    const imageToolUse: HistoryMessage = {
      id: 'img-1',
      type: 'tool_use',
      content: '',
      timestamp: '2026-08-19T09:09:36Z',
      toolName: 'imagegen',
      toolInput: { prompt: 'a flat red circle' },
      toolResult: {
        success: true,
        output: 'Saved to C:\\gen\\call_1.png',
        images: [
          {
            url: '/api/projects/p/sessions/s/images/abc0123456789def.png',
            thumbnailUrl: '/api/projects/p/sessions/s/images/abc0123456789def_thumb.png',
            mimeType: 'image/png',
            name: 'generated-image.png',
          },
        ],
      },
    };

    it('renders the picture, preferring the thumbnail', () => {
      render(<ToolCallCard message={imageToolUse} />);

      const strip = screen.getByTestId('tool-result-images');
      const img = strip.querySelector('img');
      expect(img).toBeInTheDocument();
      expect(img).toHaveAttribute('src', '/api/projects/p/sessions/s/images/abc0123456789def_thumb.png');
      expect(img).toHaveAttribute('alt', 'generated-image.png');
    });

    it('names the card by its tool, not a raw identifier', () => {
      render(<ToolCallCard message={imageToolUse} />);
      expect(screen.getByText('Image Generation')).toBeInTheDocument();
    });

    it('falls back to a text placeholder when the file cannot be fetched', () => {
      render(<ToolCallCard message={imageToolUse} />);

      const img = screen.getByTestId('tool-result-images').querySelector('img')!;
      fireEvent.error(img);

      expect(screen.getByTestId('tool-result-images').querySelector('img')).toBeNull();
      expect(screen.getByText('generated-image.png')).toBeInTheDocument();
    });

    it('renders no strip when the tool produced no images', () => {
      render(<ToolCallCard message={toolUseMessage} />);
      expect(screen.queryByTestId('tool-result-images')).not.toBeInTheDocument();
    });
  });

  // Codex file-change diff surfacing — the live card ('file_change' changes
  // array) and the restored card ('apply_patch' envelope) both get per-file
  // rows with a Diff button feeding the same DiffViewer Edit/Write uses.
  describe('Codex file-change diff rows', () => {
    it('renders per-file rows with kind badge and opens the DiffViewer (live file_change)', () => {
      render(
        <ToolCard
          toolName="file_change"
          toolInput={{ changes: [{ path: 'D:\\w\\notes.md', kind: { type: 'add' }, diff: 'hello\n' }] }}
          status="completed"
        />
      );

      expect(screen.getByText('[add]')).toBeInTheDocument();
      expect(screen.getByText('notes.md')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Diff 보기' }));
      expect(screen.getByTestId('mock-diff-viewer')).toBeInTheDocument();
      expect(screen.getByText('DiffViewer: D:\\w\\notes.md')).toBeInTheDocument();
    });

    it('renders rows from a restored apply_patch envelope (history path)', () => {
      const message: HistoryMessage = {
        id: 'msg-apply-patch',
        type: 'tool_use',
        content: '',
        timestamp: '2026-01-15T10:00:00Z',
        toolName: 'apply_patch',
        toolInput: { input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch\n' },
      };

      render(<ToolCallCard message={message} />);

      expect(screen.getByText('[update]')).toBeInTheDocument();
      expect(screen.getByText('app.ts')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Diff 보기' }));
      expect(screen.getByText('DiffViewer: src/app.ts')).toBeInTheDocument();
    });

    it('shows a delete row without a Diff button when no content rode the record', () => {
      render(
        <ToolCard
          toolName="file_change"
          toolInput={{ changes: [{ path: 'tmp/gone.txt', kind: { type: 'delete' } }] }}
          status="completed"
        />
      );

      expect(screen.getByText('[delete]')).toBeInTheDocument();
      expect(screen.getByText('gone.txt')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Diff 보기' })).not.toBeInTheDocument();
    });
  });

  // After a turn ends the transcript is rebuilt from the rollout; a restored card
  // must keep what the live card showed — what ran, and what it returned.
  describe('restored Codex tool cards (history reload)', () => {
    const restored = (toolName: string, toolInput: Record<string, unknown>): HistoryMessage => ({
      id: `msg-${toolName}`,
      type: 'tool_use',
      content: '',
      timestamp: '2026-10-13T05:32:00Z',
      toolName,
      toolInput,
      toolResult: { success: true, output: `${toolName} output` },
    });

    it('shows a command card\'s whole command line, not its last path segment, and opens its result', () => {
      const command = `'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -Command 'Get-Content -LiteralPath docs/plan.md'`;
      const message = restored('command_execution', { command, cwd: 'file:///D:/repo' });
      render(<ToolCallCard message={message} resultOutput={message.toolResult?.output} />);

      expect(screen.getByText(command)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /결과 보기/ }));
      expect(screen.getByText('command_execution: command_execution output')).toBeInTheDocument();
    });

    it('shows the program an exec card ran and opens its result', () => {
      const program = 'text(await tools.exec_command({cmd:"git status --short"}));';
      const message = restored('exec', { input: program });
      render(<ToolCallCard message={message} resultOutput={message.toolResult?.output} />);

      expect(screen.getByText(program)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /결과 보기/ }));
      expect(screen.getByText('exec: exec output')).toBeInTheDocument();
    });

    it('opens the result of any other completed tool the same way', () => {
      const message = restored('spawn_agent', { task_name: 'storage' });
      render(<ToolCallCard message={message} resultOutput={message.toolResult?.output} />);

      fireEvent.click(screen.getByRole('button', { name: /결과 보기/ }));
      expect(screen.getByText('spawn_agent: spawn_agent output')).toBeInTheDocument();
    });
  });
});

// RU-03.2.3 v2 verify10 #15: a Claude SDK approval rides the tool card's inline buttons,
// and rejecting there stops the turn like every other reject — so it says so.
describe('ToolCard inline permission reject', () => {
  const hint = '거부하면 턴 전체가 멈춥니다 — 거부 후 계속은 없습니다. 부분 응답은 유지됩니다.';

  it('labels the plain tool reject as stopping the turn, with the shared hint', () => {
    const onPermissionRespond = vi.fn();
    render(
      <ToolCard toolName="Bash" toolInput={{ command: 'mkdir x' }} status="pending" permissionStatus="waiting" onPermissionRespond={onPermissionRespond} />
    );
    const reject = screen.getByRole('button', { name: '거부 (턴 중단)' });
    expect(reject).toHaveTextContent('거부 (턴 중단)');
    expect(reject).toHaveAttribute('title', hint);
    fireEvent.click(reject);
    expect(onPermissionRespond).toHaveBeenCalledWith(false);
    // The allow side is unchanged.
    expect(screen.getByRole('button', { name: '도구 실행 허용' })).toHaveTextContent('허용');
  });

  it('keeps the plan-mode [No] meaning (stay in planning) and adds the stop hint', () => {
    render(
      <ToolCard
        toolName="ExitPlanMode"
        toolInput={{ plan: '# plan' }}
        status="pending"
        permissionStatus="waiting"
        onPermissionRespond={vi.fn()}
        onPlanModeExit={vi.fn()}
      />
    );
    const no = screen.getByRole('button', { name: '거절 (계속 플래닝)' });
    expect(no).toHaveAttribute('title', hint);
    // RU-13.6 v2 #29: the button text is translated like its neighbours, not a bare "No".
    expect(no).toHaveTextContent('아니요');
  });
});

// RU-03.2.3 v2 verify16 신규-A: the plan-approval buttons are the permission chip's modes minus Plan,
// in chip order and under chip names — "Edits" hands over acceptEdits, "Auto" the classifier `auto`
// (the card used to label acceptEdits "Auto" and offered no classifier Auto at all).
describe('ToolCard plan-approval mode buttons', () => {
  it('offers Ask · Edits · Auto · Bypass and each hands over the matching mode', () => {
    const onPlanModeExit = vi.fn();
    render(
      <ToolCard
        toolName="ExitPlanMode"
        toolInput={{ plan: '# plan' }}
        status="pending"
        permissionStatus="waiting"
        onPermissionRespond={vi.fn()}
        onPlanModeExit={onPlanModeExit}
      />
    );
    const expected = [
      ['Ask', 'default'],
      ['Edits', 'acceptEdits'],
      ['Auto', 'auto'],
      ['Bypass', 'bypassPermissions'],
    ] as const;
    const modeOf = (btn: HTMLElement) => btn.textContent?.match(/[(（](Ask|Edits|Auto|Bypass)[)）]/)?.[1];
    const yesButtons = screen.getAllByRole('button').filter((btn) => modeOf(btn) !== undefined);
    expect(yesButtons.map(modeOf)).toEqual(expected.map(([label]) => label));
    yesButtons.forEach((btn, i) => {
      expect(btn.getAttribute('aria-label')).toContain(expected[i][0]);
      fireEvent.click(btn);
      expect(onPlanModeExit).toHaveBeenLastCalledWith(expected[i][1]);
    });
    expect(onPlanModeExit).toHaveBeenCalledTimes(4);
  });
});

// RU-03.2.3 v2 #12: the permission-wait correction belongs to the start it was counted
// against — a progress event's re-synced start already leaves the wait out.
describe('ToolCard running timer', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('does not subtract the permission wait again after a progress event re-syncs the start', () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    const card = (startedAt: number, permissionStatus: 'waiting' | 'approved') => (
      <ToolCard toolName="Bash" toolInput={{ command: 'make' }} status="pending" startedAt={startedAt} permissionStatus={permissionStatus} />
    );
    const { rerender } = render(card(t0, 'waiting'));
    act(() => { vi.advanceTimersByTime(120_000); }); // two minutes waiting for approval

    rerender(card(t0, 'approved'));
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(screen.getByText('3.0s')).toBeInTheDocument();

    // tool progress: the engine reports 5s of execution → start = now − 5s
    rerender(card(Date.now() - 5_000, 'approved'));
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByText('6.0s')).toBeInTheDocument();
  });
});
