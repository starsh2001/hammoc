/**
 * RU-04.2.1 v2 verdict regressions (Story 65.4) — the GroveSpec node detail
 * follows the node it shows: the body re-reads when the status poll moves the
 * node (#7), the open review evidence follows the review it describes (#8),
 * and the next-step line agrees with the next-step card (#15 · #24).
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FileReadResponse, GrovespecReviewCycle, GrovespecTreeNode } from '@hammoc/shared';
import { GrovespecNodeDetail } from '../GrovespecNodeDetail';

const mockReadFile = vi.fn();
vi.mock('../../../../services/api/fileSystem.js', () => ({
  fileSystemApi: { readFile: (...args: unknown[]) => mockReadFile(...args) },
}));

vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (selector: (state: { requestFileNavigation: () => void }) => unknown) =>
    selector({ requestFileNavigation: vi.fn() }),
}));

const mockGetEvidence = vi.fn();
vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: { getGrovespecReviewEvidence: (...args: unknown[]) => mockGetEvidence(...args) },
}));

const file = (content: string): FileReadResponse => ({
  content,
  isBinary: false,
  isTruncated: false,
  size: content.length,
  mimeType: 'text/markdown',
  mtime: '2026-10-26T00:00:00Z',
});

const node = (over: Partial<GrovespecTreeNode> = {}): GrovespecTreeNode => ({
  id: 'TASK-4',
  name: 'panel',
  status: 'draft',
  blockedBy: [],
  filePath: 'docs/tasks/TASK-4.md',
  children: [],
  ...over,
});

const cycle = (over: Partial<GrovespecReviewCycle>): GrovespecReviewCycle => ({
  nodeId: 'TASK-4',
  kind: 'review',
  openIssues: [],
  adjudications: [],
  ...over,
});

beforeEach(() => {
  // Reset, not clear: a queued answer a failing case never consumed must not leak into the next.
  mockReadFile.mockReset();
  mockGetEvidence.mockReset();
});

describe('RU-04.2.1 v2 — GroveSpec node detail', () => {
  it('#7 re-reads the task file when the status poll moves the node, and shows the new body', async () => {
    mockReadFile.mockResolvedValueOnce(file('## Contract\nold contract\n'));
    const { rerender } = render(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);
    expect(await screen.findByText('old contract')).toBeInTheDocument();

    mockReadFile.mockResolvedValueOnce(file('## Contract\nnew contract\n'));
    rerender(<GrovespecNodeDetail node={node({ status: 'approved' })} reviews={[]} projectSlug="proj" />);

    expect(await screen.findByText('new contract')).toBeInTheDocument();
    expect(mockReadFile).toHaveBeenCalledTimes(2);
  });

  it('#7 an unchanged node is not re-read', async () => {
    mockReadFile.mockResolvedValue(file('## Contract\nsame\n'));
    const { rerender } = render(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);
    await screen.findByText('same');

    rerender(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);

    expect(mockReadFile).toHaveBeenCalledTimes(1);
  });

  it('#8 the open evidence is read again when the review it describes names another commit', async () => {
    mockReadFile.mockResolvedValue(file('## Contract\nc\n'));
    mockGetEvidence.mockResolvedValue({
      nodeId: 'TASK-4',
      reason: 'not-canonical',
      cycleStatus: 'passed',
      previousCycleSeal: false,
      head: 'c'.repeat(40),
      test: {},
    });
    const sealed = (commit: string) => cycle({ status: 'passed', approvedBy: 'machine', reviewedCommit: commit });
    const { rerender } = render(
      <GrovespecNodeDetail node={node({ status: 'done' })} reviews={[sealed('a'.repeat(40))]} projectSlug="proj" />,
    );
    fireEvent.click(await screen.findByRole('button', { name: '근거 보기' }));
    await waitFor(() => expect(mockGetEvidence).toHaveBeenCalledTimes(1));

    rerender(<GrovespecNodeDetail node={node({ status: 'done' })} reviews={[sealed('b'.repeat(40))]} projectSlug="proj" />);

    await waitFor(() => expect(mockGetEvidence).toHaveBeenCalledTimes(2));
  });

  it('#24 an escalated draft makes no next-step claim', async () => {
    mockReadFile.mockResolvedValue(file('## Contract\nc\n'));
    render(
      <GrovespecNodeDetail
        node={node({ status: 'draft' })}
        reviews={[cycle({ kind: 'verify', status: 'escalated', round: 5, maxRounds: 5 })]}
        projectSlug="proj"
      />,
    );
    await screen.findByText('c');

    expect(screen.queryByText(/다음 스텝: grovespec/)).not.toBeInTheDocument();
  });

  it('#15 a reopened draft the runtime routes to grow says grow', async () => {
    mockReadFile.mockResolvedValue(file('## Contract\nc\n'));
    render(<GrovespecNodeDetail node={node({ status: 'draft' })} reviews={[]} projectSlug="proj" growNeeded />);
    await screen.findByText('c');

    expect(screen.getByText('다음 스텝: grovespec grow')).toBeInTheDocument();
  });

  it('#6 the bundled template AC (plain items with sub-items) is listed, not 0/0', async () => {
    mockReadFile.mockResolvedValue(file('## AC\n- one claim\n  - the fixture\n- second claim\n'));
    render(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);

    expect(await screen.findByText('one claim')).toBeInTheDocument();
    expect(screen.getByText('the fixture')).toBeInTheDocument();
    expect(screen.getAllByTestId('grovespec-ac-item')).toHaveLength(2);
  });
});
