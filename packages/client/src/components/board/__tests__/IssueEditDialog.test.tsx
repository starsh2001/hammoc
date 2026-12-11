/**
 * IssueEditDialog Component Tests
 * [Source: Story 21.3 - Task 7]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useLayoutEffect } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IssueEditDialog } from '../IssueEditDialog';
import { useFileStore } from '../../../stores/fileStore';
import type { BoardItem } from '@hammoc/shared';
import { boardApi } from '../../../services/api/board';

const mockIssue: BoardItem = {
  id: 'issue-1',
  type: 'issue',
  title: 'Fix login bug',
  status: 'Open',
  description: 'Login form does not validate',
  severity: 'high',
  issueType: 'bug',
};

describe('IssueEditDialog', () => {
  const mockOnClose = vi.fn();
  const mockOnSubmit = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockOnSubmit.mockResolvedValue(undefined);
  });

  it('should not render when open is false', () => {
    render(
      <IssueEditDialog open={false} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );
    expect(screen.queryByText('이슈 편집')).not.toBeInTheDocument();
  });

  it('should not render when issue is null', () => {
    render(
      <IssueEditDialog open={true} issue={null} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );
    expect(screen.queryByText('이슈 편집')).not.toBeInTheDocument();
  });

  it('should populate form with issue data', () => {
    render(
      <IssueEditDialog open={true} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );
    expect(screen.getByText('이슈 편집')).toBeInTheDocument();
    expect(screen.getByLabelText(/제목/)).toHaveValue('Fix login bug');
    expect(screen.getByLabelText(/설명/)).toHaveValue('Login form does not validate');
    expect(screen.getByLabelText(/심각도/)).toHaveValue('high');
    expect(screen.getByLabelText(/타입/)).toHaveValue('bug');
  });

  it('should call onSubmit with correct data when submitted', async () => {
    const user = userEvent.setup();
    render(
      <IssueEditDialog open={true} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );

    // Modify title
    const titleInput = screen.getByLabelText(/제목/);
    await user.clear(titleInput);
    await user.type(titleInput, 'Updated title');
    await user.click(screen.getByText('저장'));

    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith('issue-1', expect.objectContaining({
        title: 'Updated title',
      }), []);
    });
  });

  it('should disable submit when title is empty', async () => {
    const user = userEvent.setup();
    render(
      <IssueEditDialog open={true} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );

    const titleInput = screen.getByLabelText(/제목/);
    await user.clear(titleInput);
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
  });

  it('should close dialog when Escape key is pressed', () => {
    render(
      <IssueEditDialog open={true} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockOnClose).toHaveBeenCalled();
  });

  it('should close dialog when overlay is clicked', () => {
    render(
      <IssueEditDialog open={true} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );
    const overlay = document.querySelector('.bg-black\\/50');
    if (overlay) {
      fireEvent.click(overlay);
    }
    expect(mockOnClose).toHaveBeenCalled();
  });

  it('should not close when submit fails', async () => {
    mockOnSubmit.mockRejectedValue(new Error('API error'));
    const user = userEvent.setup();
    render(
      <IssueEditDialog open={true} issue={mockIssue} onClose={mockOnClose} onSubmit={mockOnSubmit} />,
    );

    await user.click(screen.getByText('저장'));

    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalled();
    });

    expect(screen.getByLabelText(/제목/)).toHaveValue('Fix login bug');
    expect(screen.getByText('저장')).not.toBeDisabled();
  });
});

// Story BS-42: linked GroveSpec node list
describe('IssueEditDialog — GroveSpec links', () => {
  it('lists each node with name, status, recheck, and not-in-tree; rows with a file open the editor', () => {
    const original = useFileStore.getState().openFileInEditor;
    const openFileInEditor = vi.fn();
    useFileStore.setState({ openFileInEditor });
    render(
      <IssueEditDialog
        open
        issue={{ ...mockIssue, linkedGrovespecNodes: ['TASK-2', 'TASK-9', 'TASK-3'] }}
        projectSlug="proj"
        linkStatus={{
          complete: false,
          nodes: [
            { id: 'TASK-2', kind: 'present', name: 'Login form', status: 'done', filePath: 'tasks/TASK-2.md', recheckOpen: true },
            { id: 'TASK-9', kind: 'missing' },
            { id: 'TASK-3', kind: 'present', name: 'No task file', status: 'draft', recheckOpen: false },
          ],
        }}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    const list = screen.getByTestId('grovespec-link-list');
    expect(list).toHaveTextContent('연결된 GroveSpec 노드');
    expect(list).toHaveTextContent('Login form');
    expect(list).toHaveTextContent('done');
    expect(list).toHaveTextContent('재확인 후보');
    expect(list).toHaveTextContent('트리에 없음');

    fireEvent.click(screen.getByRole('button', { name: /TASK-2/ }));
    expect(openFileInEditor).toHaveBeenCalledWith('proj', 'tasks/TASK-2.md');
    // No task file → not clickable
    expect(screen.queryByRole('button', { name: /TASK-3/ })).not.toBeInTheDocument();
    useFileStore.setState({ openFileInEditor: original });
  });

  // RU-09.2.2 v2 verify6 new-A (#15): a long linked-node line must wrap inside its row instead
  // of pushing the dialog body sideways — jsdom does not lay out, so assert the cell rules.
  it('lets the id cell shrink and wrap so a long line stays inside the row', () => {
    const longToken = 'X'.repeat(80);
    const longSentence = 'TASK-12 — a hand-written description appended after the node id';
    render(
      <IssueEditDialog
        open
        issue={{ ...mockIssue, linkedGrovespecNodes: ['TASK-2', longToken, longSentence] }}
        projectSlug="proj"
        linkStatus={{
          complete: true,
          nodes: [
            { id: 'TASK-2', kind: 'present', name: 'Login form', status: 'done', filePath: 'tasks/TASK-2.md', recheckOpen: false },
            { id: longToken, kind: 'missing' },
            { id: longSentence, kind: 'missing' },
          ],
        }}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    const cells = screen.getAllByTestId('grovespec-link-id');
    expect(cells.map((c) => c.textContent)).toEqual(['TASK-2', longToken, longSentence]);
    for (const cell of cells) {
      expect(cell.className).not.toContain('flex-shrink-0');
      expect(cell.className).toContain('min-w-0');
      expect(cell.className).toContain('[overflow-wrap:anywhere]');
    }
    // The chips beside it keep their size.
    expect(screen.getAllByText('트리에 없음')[0].className).toContain('flex-shrink-0');
  });

  it('shows ids only while the status is unknown', () => {
    render(
      <IssueEditDialog
        open
        issue={mockIssue}
        projectSlug="proj"
        linkStatus={{ complete: false, nodes: [{ id: 'TASK-2', kind: 'unknown' }] }}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    const list = screen.getByTestId('grovespec-link-list');
    expect(list).toHaveTextContent('TASK-2');
    expect(list).not.toHaveTextContent('트리에 없음');
    expect(list).not.toHaveTextContent('재확인 후보');
  });

  it('renders no list without links', () => {
    render(<IssueEditDialog open issue={mockIssue} onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(screen.queryByTestId('grovespec-link-list')).not.toBeInTheDocument();
  });
});

// RU-09.2.2 v2 #2·#3·#4·#12
describe('IssueEditDialog — clearing fields and attachments', () => {
  const withAttachment: BoardItem = {
    ...mockIssue,
    attachments: [{ filename: 'shot.png', originalName: 'shot.png', size: 1, mimeType: 'image/png' }],
  };
  const png = () => new File(['x'], 'new.png', { type: 'image/png' });
  let created: string[];
  let revoked: string[];

  beforeEach(() => {
    vi.restoreAllMocks();
    created = [];
    revoked = [];
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:preview-${created.length}`;
      created.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
  });

  it('#2 sends an empty severity and type so "Not selected" clears them', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<IssueEditDialog open issue={mockIssue} onClose={vi.fn()} onSubmit={onSubmit} />);

    await user.selectOptions(screen.getByLabelText(/심각도/), '');
    await user.selectOptions(screen.getByLabelText(/타입/), '');
    await user.click(screen.getByText('저장'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][1]).toMatchObject({ severity: '', issueType: '' });
  });

  it('SR-D v2 #3 sends only the fields the person changed, so a stale copy does not overwrite the rest', async () => {
    // The dialog opened from the board's copy; another device or an AI edited the
    // description since. Changing only the severity must leave the description alone.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<IssueEditDialog open issue={mockIssue} onClose={vi.fn()} onSubmit={onSubmit} />);

    await user.selectOptions(screen.getByLabelText(/심각도/), 'low');
    await user.click(screen.getByText('저장'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][1]).toEqual({ severity: 'low' });
  });

  it('#3 hands the added files to the save so they upload before the board refreshes', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const upload = vi.spyOn(boardApi, 'uploadAttachment');
    const { container } = render(
      <IssueEditDialog open issue={mockIssue} projectSlug="proj" onClose={vi.fn()} onSubmit={onSubmit} />,
    );
    const file = png();
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    fireEvent.click(screen.getByText('저장'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][2]).toEqual([file]);
    expect(upload).not.toHaveBeenCalled();
  });

  it('#3 tells the board to refresh after an existing attachment is deleted', async () => {
    vi.spyOn(boardApi, 'deleteAttachment').mockResolvedValue({ message: 'ok' });
    const onAttachmentsChange = vi.fn();
    render(
      <IssueEditDialog
        open
        issue={withAttachment}
        projectSlug="proj"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
        onAttachmentsChange={onAttachmentsChange}
      />,
    );
    fireEvent.click(screen.getAllByLabelText('첨부 삭제')[0]);

    await waitFor(() => expect(onAttachmentsChange).toHaveBeenCalledTimes(1));
    expect(screen.queryByAltText('shot.png')).not.toBeInTheDocument();
  });

  it('#4 shows a failed attachment delete and keeps the attachment listed', async () => {
    vi.spyOn(boardApi, 'deleteAttachment').mockRejectedValue(new Error('disk'));
    const onAttachmentsChange = vi.fn();
    render(
      <IssueEditDialog
        open
        issue={withAttachment}
        projectSlug="proj"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
        onAttachmentsChange={onAttachmentsChange}
      />,
    );
    fireEvent.click(screen.getAllByLabelText('첨부 삭제')[0]);

    expect(await screen.findByText('첨부를 삭제하지 못했습니다. 다시 시도해 주세요.')).toBeInTheDocument();
    expect(screen.getByAltText('shot.png')).toBeInTheDocument();
    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it('#12 releases pending preview URLs when the dialog unmounts unsaved', () => {
    const { container, unmount } = render(
      <IssueEditDialog open issue={mockIssue} projectSlug="proj" onClose={vi.fn()} onSubmit={vi.fn()} />,
    );
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [png()] } });
    expect(created).toHaveLength(1);

    unmount();
    expect(revoked).toEqual(created);
  });

  it('#12 releases pending preview URLs when the dialog closes unsaved', () => {
    const { container, rerender } = render(
      <IssueEditDialog open issue={mockIssue} projectSlug="proj" onClose={vi.fn()} onSubmit={vi.fn()} />,
    );
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [png()] } });
    expect(created).toHaveLength(1);

    rerender(<IssueEditDialog open={false} issue={null} projectSlug="proj" onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(revoked).toEqual(created);
  });
});

describe('IssueEditDialog — first frame after opening (RU-09.2.2 v2 verify4 new-A)', () => {
  const issueA: BoardItem = {
    ...mockIssue,
    attachments: [{ filename: 'a.png', originalName: 'a.png', size: 1, mimeType: 'image/png' }],
  };
  const issueB: BoardItem = {
    id: 'issue-2',
    type: 'issue',
    title: 'Board scroll jumps',
    status: 'Open',
    description: 'Scroll resets on refresh',
    severity: 'low',
    issueType: 'improvement',
  };

  type Frame = { title: string; description: string; severity: string; issueType: string; attachments: string[] };
  let frames: Frame[];

  // Renders beside the dialog and re-renders only when the board does, so its layout
  // effect reads the DOM of exactly the commit that opened the dialog — before any
  // passive effect of that commit has run and before the browser could paint.
  function FirstFrameProbe() {
    useLayoutEffect(() => {
      const title = document.getElementById('edit-issue-title') as HTMLInputElement | null;
      if (!title) return;
      frames.push({
        title: title.value,
        description: (document.getElementById('edit-issue-description') as HTMLTextAreaElement).value,
        severity: (document.getElementById('edit-issue-severity') as HTMLSelectElement).value,
        issueType: (document.getElementById('edit-issue-type') as HTMLSelectElement).value,
        attachments: Array.from(document.querySelectorAll('[role="dialog"] img')).map((img) => img.getAttribute('alt') ?? ''),
      });
    });
    return null;
  }

  function Board({ issue }: { issue: BoardItem | null }) {
    return (
      <>
        <IssueEditDialog open={!!issue} issue={issue} projectSlug="proj" onClose={vi.fn()} onSubmit={vi.fn()} />
        <FirstFrameProbe />
      </>
    );
  }

  beforeEach(() => {
    frames = [];
  });

  it('commits the issue values in the first frame of a dialog that was mounted closed', () => {
    const { rerender } = render(<Board issue={null} />);
    rerender(<Board issue={issueA} />);

    expect(frames[0]).toEqual({
      title: 'Fix login bug',
      description: 'Login form does not validate',
      severity: 'high',
      issueType: 'bug',
      attachments: ['a.png'],
    });
  });

  it('does not show the previously opened issue in the first frame of the next one', () => {
    const { rerender } = render(<Board issue={null} />);
    rerender(<Board issue={issueA} />);
    rerender(<Board issue={null} />);
    frames = [];
    rerender(<Board issue={issueB} />);

    expect(frames[0]).toEqual({
      title: 'Board scroll jumps',
      description: 'Scroll resets on refresh',
      severity: 'low',
      issueType: 'improvement',
      attachments: [],
    });
  });
});
