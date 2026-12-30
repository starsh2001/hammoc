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
import { ApiError } from '../../../../services/api/client';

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
  isLarge: false,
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

/** The node file reads as `body()`; the node has no Change Log file of its own. */
function serve(body: () => string) {
  mockReadFile.mockImplementation((_slug: string, path: string) =>
    path.includes('/changelog/')
      ? Promise.reject(new ApiError(404, 'FILE_NOT_FOUND', 'File not found'))
      : Promise.resolve(file(body())),
  );
}
/** Reads of the node file itself — each also asks for the Change Log file beside it. */
const nodeReads = () => mockReadFile.mock.calls.filter(([, path]) => !String(path).includes('/changelog/')).length;

beforeEach(() => {
  // Reset, not clear: a queued answer a failing case never consumed must not leak into the next.
  mockReadFile.mockReset();
  mockGetEvidence.mockReset();
});

describe('RU-04.2.1 v2 — GroveSpec node detail', () => {
  it('#7 re-reads the task file when the status poll moves the node, and shows the new body', async () => {
    let body = '## Change Log\n- old entry\n';
    serve(() => body);
    const { rerender } = render(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);
    expect(await screen.findByText('old entry')).toBeInTheDocument();

    body = '## Change Log\n- new entry\n';
    rerender(<GrovespecNodeDetail node={node({ status: 'approved' })} reviews={[]} projectSlug="proj" />);

    expect(await screen.findByText('new entry')).toBeInTheDocument();
    expect(nodeReads()).toBe(2);
  });

  it('#7 an unchanged node is not re-read', async () => {
    serve(() => '## Change Log\n- same\n');
    const { rerender } = render(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);
    await screen.findByText('same');

    rerender(<GrovespecNodeDetail node={node()} reviews={[]} projectSlug="proj" />);

    expect(nodeReads()).toBe(1);
  });

  it('#8 the open evidence is read again when the review it describes names another commit', async () => {
    serve(() => '## Change Log\n- c\n');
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
    serve(() => '## Change Log\n- c\n');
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
    serve(() => '## Change Log\n- c\n');
    render(<GrovespecNodeDetail node={node({ status: 'draft' })} reviews={[]} projectSlug="proj" growNeeded />);
    await screen.findByText('c');

    expect(screen.getByText('다음 스텝: grovespec grow')).toBeInTheDocument();
  });
});
