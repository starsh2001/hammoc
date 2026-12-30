/**
 * GrovespecTreeCard Tests — format 2 (GroveSpec 1.0).
 *
 * The same card renders a format-2 tree: three record states instead of the
 * gate statuses, `built` as the state that resolves a blocker, the drift mark,
 * and the record facts in the focus detail (the real GrovespecNodeDetail, so
 * the facts are read where they render). Format-1 behavior stays covered by
 * GrovespecTreeCard.test.tsx.
 *
 * Real i18n resources (ko forced by the test setup); synthetic payloads from
 * the client's format-2 fixture.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FileReadResponse, GrovespecStatusResponseV2, GrovespecTreeNode } from '@hammoc/shared';
import { GrovespecTreeCard } from '../GrovespecTreeCard';
import { ApiError } from '../../../../services/api/client';
import { grovespecNodeV2, grovespecStatusV2 } from '../../../../test-utils/grovespecV2Fixtures';

const mockUseIsMobile = vi.fn((): boolean => false);
vi.mock('../../../../hooks/useIsMobile', () => ({
  useIsMobile: () => mockUseIsMobile(),
}));

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

const mockReadFile = vi.fn();
vi.mock('../../../../services/api/fileSystem.js', () => ({
  fileSystemApi: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
  },
}));

function fileResponse(content: string): FileReadResponse {
  return { content, isBinary: false, isLarge: false, size: content.length, mimeType: 'text/markdown', mtime: '2026-12-20T00:00:00Z' };
}

/** A spec file whose Change Log lives inline; no Change Log file beside it. The detail shows only that log. */
const TASK_DOC = ['## Contract', 'takes: rows', 'gives: a totals row', '## AC', '- [ ] sums the rows', '## Change Log', '- 2026-12-01 — sums the rows'].join('\n');

const renderCard = (data: GrovespecStatusResponseV2) => render(<GrovespecTreeCard data={data} projectSlug="test-slug" />);

/** The fixture tree with one node replaced. */
function withNode(id: string, patch: Partial<GrovespecTreeNode>): GrovespecStatusResponseV2 {
  const patchTree = (nodes: GrovespecTreeNode[]): GrovespecTreeNode[] =>
    nodes.map((n) => (n.id === id ? { ...n, ...patch } : { ...n, children: patchTree(n.children) }));
  const data = grovespecStatusV2();
  return { ...data, tree: patchTree(data.tree) };
}

/** The row div is the direct parent of the name span. */
function rowOf(name: string): HTMLElement {
  const row = screen.getAllByText(name)[0].closest('div');
  if (!row) throw new Error(`row not found for ${name}`);
  return row;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseIsMobile.mockReturnValue(false);
  mockReadFile.mockImplementation((_slug: string, path: string) =>
    path.includes('/changelog/')
      ? Promise.reject(new ApiError(404, 'FILE_NOT_FOUND', 'File not found'))
      : Promise.resolve(fileResponse(TASK_DOC)),
  );
});

describe('GrovespecTreeCard — format 2 rows', () => {
  it('labels each row by its record — planned, in progress, built — never as an unknown status', () => {
    renderCard(grovespecStatusV2());

    expect(within(rowOf('app shell')).getByText('구현됨')).toBeInTheDocument();
    expect(within(rowOf('totals')).getByText('진행 중')).toBeInTheDocument();
    expect(within(rowOf('export')).getByText('계획됨')).toBeInTheDocument();
    expect(screen.queryByText('알 수 없음')).not.toBeInTheDocument();
    // Built is the finished record: its name is muted like a format-1 done node.
    expect(within(rowOf('app shell')).getByText('app shell')).toHaveClass('text-gray-500');
  });

  it('keeps a blocker unresolved until it is built', () => {
    const { unmount } = renderCard(grovespecStatusV2());
    // SPEC-3 waits on SPEC-2, still in progress.
    expect(within(rowOf('export')).getByText('⛓SPEC-2')).toBeInTheDocument();
    unmount();

    renderCard(withNode('SPEC-2', { status: 'built' }));
    expect(within(rowOf('export')).queryByText(/⛓/)).not.toBeInTheDocument();
  });

  it('marks a node whose code moved outside a GroveSpec step', () => {
    renderCard(withNode('SPEC-2', { drift: true }));

    const marks = screen.getAllByTestId('grovespec-tree-row-drift');
    expect(marks).toHaveLength(1);
    expect(within(rowOf('totals')).getByTestId('grovespec-tree-row-drift')).toHaveAttribute(
      'title',
      'GroveSpec 단계 밖에서 코드가 바뀌었습니다 — 다음 계획에서 스펙을 맞춥니다',
    );
  });
});

describe('GrovespecTreeCard — format 2 focus detail', () => {
  it('shows the record facts above the task file: status, the package and its file — no per-node review; the node file opens from the header icon', async () => {
    renderCard(grovespecStatusV2());

    fireEvent.click(screen.getByText('totals'));

    const facts = await screen.findByTestId('grovespec-node-facts');
    expect(facts).toHaveTextContent('상태진행 중');
    expect(facts).toHaveTextContent('작업 패키지WP-1the totals row진행 중');
    fireEvent.click(within(facts).getByRole('button', { name: 'docs/packages/WP-1.md' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'docs/packages/WP-1.md');
    // The node's own file opens from the focus header's file icon, as on every row — one way to it, none in the detail.
    expect(screen.getAllByTitle('docs/specs/SPEC-2.md')).toHaveLength(1);
    fireEvent.click(within(screen.getByTestId('grovespec-focus-header')).getByTitle('docs/specs/SPEC-2.md'));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'docs/specs/SPEC-2.md');
    expect(mockReadFile).toHaveBeenCalledWith('test-slug', 'docs/specs/SPEC-2.md');
    // The Change Log entry, not the AC line of the same words: the detail shows no AC.
    expect(await screen.findByText(/sums the rows/)).toBeInTheDocument();
    expect(screen.queryByText('AC')).not.toBeInTheDocument();
    // Format 2 reviews packages: no per-node cycle section, no per-node step hint.
    expect(screen.queryByText('리뷰 사이클')).not.toBeInTheDocument();
    expect(screen.queryByText(/다음 스텝/)).not.toBeInTheDocument();
  });

  it('names what a planned node waits on in record words, and that no package holds it yet', async () => {
    renderCard(grovespecStatusV2());

    fireEvent.click(screen.getByText('export'));

    const facts = await screen.findByTestId('grovespec-node-facts');
    expect(facts).toHaveTextContent('아직 작업 패키지에 들어 있지 않습니다 — 다음 계획에서 묶입니다');
    expect(facts).toHaveTextContent('의존SPEC-2 totals · 아직 구현 전');
    // The format-1 blocker line ("… done 대기") would name a status format 2 does not have.
    expect(screen.queryByText(/done 대기/)).not.toBeInTheDocument();
  });

  it('says a built dependency is built, and a missing one is not in the tree', async () => {
    renderCard(withNode('SPEC-3', { blockedBy: ['SPEC-1', 'SPEC-9'] }));

    fireEvent.click(screen.getByText('export'));

    const facts = await screen.findByTestId('grovespec-node-facts');
    expect(facts).toHaveTextContent('SPEC-1 app shell · 구현됨');
    expect(facts).toHaveTextContent('SPEC-9 · 트리에 없음');
  });

  it('carries the drift note, the kind and where the node came from', async () => {
    renderCard(withNode('SPEC-2', { drift: true, role: 'feature', origin: 'mapped' }));

    fireEvent.click(screen.getByText('totals'));

    expect(await screen.findByTestId('grovespec-node-drift')).toHaveTextContent(
      'GroveSpec 단계 밖에서 코드가 바뀌었습니다 — 다음 계획에서 스펙을 맞춥니다',
    );
    expect(screen.getByTestId('grovespec-node-facts')).toHaveTextContent('종류기능 · 기존 코드에서 조사함');
  });

  it('says no package holds a node that is past planning but in none', async () => {
    const data = withNode('SPEC-2', { package: null });
    renderCard(data);

    fireEvent.click(screen.getByText('totals'));

    expect(await screen.findByTestId('grovespec-node-facts')).toHaveTextContent('지금 이 노드를 담은 작업 패키지가 없습니다');
  });

  it('says a node without a task file has none, and reads nothing', async () => {
    const data = grovespecStatusV2({ tree: [grovespecNodeV2('SPEC-1', 'built', { name: 'solo', filePath: undefined })] });
    renderCard(data);

    fireEvent.click(screen.getByText('solo'));

    await screen.findByTestId('grovespec-node-facts');
    expect(screen.getAllByText('이 노드의 파일이 없습니다')).toHaveLength(1);
    expect(within(screen.getByTestId('grovespec-focus-header')).queryByRole('button')).not.toBeInTheDocument();
    expect(mockReadFile).not.toHaveBeenCalled();
  });
});
