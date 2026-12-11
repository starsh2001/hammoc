/**
 * GrovespecSummaryCard Tests
 * [Source: Story 42.2 - Task 2.3]
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import type {
  GrovespecNodeStatus,
  GrovespecReviewCycle,
  GrovespecStatusResponse,
  GrovespecTreeNode,
} from '@hammoc/shared';
import { GrovespecSummaryCard } from '../GrovespecSummaryCard';

function emptyCounts(): Record<GrovespecNodeStatus, number> {
  return { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 };
}

function makeData(overrides?: {
  tree?: GrovespecTreeNode[];
  derived?: Partial<GrovespecStatusResponse['derived']>;
  reviews?: GrovespecReviewCycle[];
  specDocs?: Partial<GrovespecStatusResponse['specDocs']>;
}): GrovespecStatusResponse {
  return {
    config: {
      paths: {
        brief: 'docs/brief.md',
        tree: 'docs/tree.md',
        conventions: 'docs/conventions.md',
        tasks: 'docs/tasks',
        ref: 'docs/ref',
        findings: 'docs/findings.md',
        restructuring: 'docs/restructuring.md',
        review: '.grovespec/review',
      },
    },
    tree: overrides?.tree ?? [],
    derived: {
      statusCounts: emptyCounts(),
      progress: { done: 0, total: 0 },
      nodeCount: 0,
      maxDepth: 0,
      actionableIds: [],
      confirmGateIds: [],
      escalated: [],
      ...overrides?.derived,
    },
    reviews: overrides?.reviews ?? [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref', fileCount: 0 },
      findings: { exists: false, path: 'docs/findings.md' },
      restructuring: { exists: false, path: 'docs/restructuring.md' },
      taskFileCount: 0,
      ...overrides?.specDocs,
    },
  };
}

describe('GrovespecSummaryCard', () => {
  it('retains 100% task progress while explaining outstanding rechecks', () => {
    const data = makeData({ derived: { nodeCount: 1, progress: { done: 1, total: 1 }, statusCounts: { ...emptyCounts(), done: 1 } } });
    const candidate = { node: 'TASK-2', from: 'TASK-1', need: 'Changed contract', declared: '', closed: '', verdict: '' };
    data.recheck = { state: 'armed', path: '.grovespec/candidates.yaml', open: [candidate], armed: [candidate], waiting: [], broken: null };
    render(<GrovespecSummaryCard data={data} isRefreshing={false} />);
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('작업 완료')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-recheck-summary')).toHaveTextContent('재확인 후보 1건이 남아 있습니다');
    expect(screen.getByTestId('grovespec-stack-done')).toHaveStyle({ width: '100%' });
  });

  it('warns about an unreadable wait ledger even without candidate entries', () => {
    const data = makeData();
    data.recheck = { state: 'absent', path: '.grovespec/candidates.yaml', open: [], armed: [], waiting: [], broken: null, waitProblems: ['waits.yaml cannot be read'] };
    render(<GrovespecSummaryCard data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-recheck-summary')).toHaveTextContent('진행 기록 확인이 필요합니다');
  });
  it('renders the GroveSpec badge, progress %, and node stat', () => {
    render(
      <GrovespecSummaryCard
        data={makeData({
          derived: {
            statusCounts: { ...emptyCounts(), done: 2, sketch: 3 },
            progress: { done: 2, total: 5 },
            nodeCount: 5,
            maxDepth: 3,
          },
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect(screen.getByText('2/5')).toBeInTheDocument();
    expect(screen.getByText('노드')).toBeInTheDocument();
  });

  it('guards the 0/0 progress division (renders 0%)', () => {
    render(<GrovespecSummaryCard data={makeData()} isRefreshing={false} />);

    expect(screen.getByText('0%')).toBeInTheDocument();
  });

  it('shows greenfield when no node carries origin: mapped — backlog files alone prove nothing', () => {
    // A later planning pass can leave findings.md on a greenfield project; the
    // official discriminator is the frontmatter origin marker, not the file.
    render(
      <GrovespecSummaryCard
        data={makeData({
          tree: [{ id: 'TASK-1', name: 'Root', status: 'done', blockedBy: [], children: [] }],
          specDocs: { findings: { exists: true, path: 'docs/findings.md', openItemCount: 1 } },
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('greenfield')).toBeInTheDocument();
    expect(screen.queryByText('brownfield')).not.toBeInTheDocument();
  });

  it('shows brownfield when any node (even nested) carries origin: mapped', () => {
    render(
      <GrovespecSummaryCard
        data={makeData({
          tree: [
            {
              id: 'TASK-1',
              name: 'Root',
              status: 'done',
              blockedBy: [],
              children: [
                {
                  id: 'TASK-2',
                  name: 'Surveyed',
                  status: 'done',
                  origin: 'mapped',
                  blockedBy: [],
                  children: [],
                },
              ],
            },
          ],
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('brownfield')).toBeInTheDocument();
    expect(screen.queryByText('greenfield')).not.toBeInTheDocument();
  });

  it.each([
    // Legacy record (no approved_by, pre gate-binding model): upstream keeps
    // legacy tree records open, so bare `passed` still reads approved.
    ['passed', '작업 트리 승인됨'],
    ['in-progress', '작업 트리 검증중'],
    ['escalated', '작업 트리 에스컬레이트'],
  ] as const)('shows the tree gate pill for tree-verify status %s', (status, label) => {
    render(
      <GrovespecSummaryCard
        data={makeData({
          reviews: [
            { nodeId: 'tree', kind: 'tree-verify', status, openIssues: [], adjudications: [] },
          ],
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it.each([
    // Sealed-but-undecided: showing this as approved would claim a decision
    // nobody made — the misreport this state exists to prevent.
    ['pending', '작업 트리 승인 대기'],
    // The tree gate is human-only in every mode; machine never opens it.
    ['machine', '작업 트리 승인 대기'],
    ['human', '작업 트리 승인됨'],
  ] as const)('splits a passed cycle by approved_by %s', (approvedBy, label) => {
    render(
      <GrovespecSummaryCard
        data={makeData({
          // A sealed pending record: the server's seal list carries it.
          derived:
            approvedBy === 'pending'
              ? { pendingApprovals: [{ nodeId: 'tree', kind: 'tree-verify' }] }
              : undefined,
          reviews: [
            {
              nodeId: 'tree',
              kind: 'tree-verify',
              status: 'passed',
              approvedBy,
              openIssues: [],
              adjudications: [],
            },
          ],
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
    expect(
      screen.queryByText(label === '작업 트리 승인됨' ? '작업 트리 승인 대기' : '작업 트리 승인됨'),
    ).not.toBeInTheDocument();
  });

  it('reads a pending tree record without seal evidence as in progress, not awaiting approval', () => {
    // RU-04.2.1 verify16 residual-A: a passed + pending record the server's
    // seal list does not carry (pre-evidence or hand-edited) is not a human
    // wait — the runtime runs the tree verify again, which the next-step card
    // recommends from the same response.
    render(
      <GrovespecSummaryCard
        data={makeData({
          derived: { pendingApprovals: [] },
          reviews: [
            {
              nodeId: 'tree',
              kind: 'tree-verify',
              status: 'passed',
              approvedBy: 'pending',
              openIssues: [],
              adjudications: [],
            },
          ],
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('작업 트리 검증중')).toBeInTheDocument();
    expect(screen.queryByText('작업 트리 승인 대기')).not.toBeInTheDocument();
    expect(screen.queryByText('작업 트리 승인됨')).not.toBeInTheDocument();
  });

  it('shows the pending tree gate pill when no tree-verify cycle exists', () => {
    render(<GrovespecSummaryCard data={makeData()} isRefreshing={false} />);

    expect(screen.getByText('작업 트리 미검증')).toBeInTheDocument();
  });

  it('renders stacked-bar segments and legend entries only for non-zero statuses', () => {
    render(
      <GrovespecSummaryCard
        data={makeData({
          derived: {
            statusCounts: { ...emptyCounts(), sketch: 2, done: 1 },
            progress: { done: 1, total: 3 },
            nodeCount: 3,
            maxDepth: 1,
          },
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByTestId('grovespec-stack-sketch')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-stack-done')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-stack-draft')).not.toBeInTheDocument();

    expect(screen.getByTestId('grovespec-legend-sketch')).toHaveTextContent('스케치 2');
    expect(screen.getByTestId('grovespec-legend-done')).toHaveTextContent('완료 1');
    expect(screen.queryByTestId('grovespec-legend-approved')).not.toBeInTheDocument();
  });

  it('sizes stack segments proportionally to nodeCount (out-of-enum gap stays visible)', () => {
    render(
      <GrovespecSummaryCard
        data={makeData({
          derived: {
            // 4 nodes on disk but only 3 counted — one carries a verbatim
            // out-of-enum status, which the bar surfaces as a track gap.
            statusCounts: { ...emptyCounts(), sketch: 2, done: 1 },
            progress: { done: 1, total: 4 },
            nodeCount: 4,
            maxDepth: 1,
          },
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByTestId('grovespec-stack-sketch')).toHaveStyle({ width: '50%' });
    expect(screen.getByTestId('grovespec-stack-done')).toHaveStyle({ width: '25%' });
  });

  it('shows the background refresh indicator while refreshing', () => {
    render(<GrovespecSummaryCard data={makeData()} isRefreshing={true} />);

    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});

describe('GrovespecSummaryCard — milestone pill', () => {
  it('names the milestone in progress, then the closed milestone once nothing is owed', () => {
    const data = makeData({ derived: { nodeCount: 1, progress: { done: 1, total: 1 }, statusCounts: { ...emptyCounts(), done: 1 } } });
    data.milestone = { records: [{ n: 1, path: '.grovespec/review/retro-1.md' }], owed: true, broken: null };
    const { unmount } = render(<GrovespecSummaryCard data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-milestone-pill')).toHaveTextContent('마일스톤 2');
    unmount();
    data.milestone = { records: [{ n: 1, path: '.grovespec/review/retro-1.md' }], owed: false, broken: null };
    render(<GrovespecSummaryCard data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-milestone-pill')).toHaveTextContent('마일스톤 1 마감');
  });
});
