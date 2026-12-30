/**
 * GrovespecSummaryCardV2 Tests — the format-2 (GroveSpec 1.0) summary.
 *
 * Real i18n resources (ko forced by the test setup); synthetic payloads from
 * the client's format-2 fixture.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import type { GrovespecPackageV2, GrovespecReviewCycle, GrovespecStatusResponseV2 } from '@hammoc/shared';
import { GrovespecSummaryCardV2 } from '../GrovespecSummaryCardV2';
import { grovespecStatusV2, grovespecStatusV2Unanswered } from '../../../../test-utils/grovespecV2Fixtures';

const closedPackages = (): GrovespecPackageV2[] =>
  grovespecStatusV2().packages.map((p) => ({ ...p, status: 'closed' }));

describe('GrovespecSummaryCardV2', () => {
  it('shows built over every node, the three records as a bar and legend, the packages, the stage and the gate', () => {
    render(<GrovespecSummaryCardV2 data={grovespecStatusV2()} isRefreshing={false} />);

    expect(screen.getByText('33%')).toBeInTheDocument();
    expect(screen.getByText('구현 완료')).toBeInTheDocument();
    expect(screen.getByText('1/3')).toBeInTheDocument();
    for (const status of ['planned', 'in-progress', 'built']) {
      expect(screen.getByTestId(`grovespec-stack-${status}`)).toHaveStyle({ width: `${(1 / 3) * 100}%` });
    }
    expect(screen.getByTestId('grovespec-legend-planned')).toHaveTextContent('계획됨 1');
    expect(screen.getByTestId('grovespec-legend-in-progress')).toHaveTextContent('진행 중 1');
    expect(screen.getByTestId('grovespec-legend-built')).toHaveTextContent('구현됨 1');
    // In progress = open · review · fix; planned and closed counted apart.
    expect(screen.getByTestId('grovespec-v2-package-counts')).toHaveTextContent('작업 패키지 — 진행 1 · 예정 1 · 닫힘 0');
    expect(screen.getByTestId('grovespec-v2-stage')).toHaveTextContent('단계: 본 작업');
    // No pending tree gate on a laid tree = the gate is open.
    expect(screen.getByTestId('grovespec-v2-tree-gate')).toHaveTextContent('스펙 트리 승인됨');
    expect(screen.getByTestId('grovespec-milestone-pill')).toHaveTextContent('마일스톤 1');
    expect(screen.getByText('greenfield')).toBeInTheDocument();
  });

  it('counts review and fix as in progress', () => {
    const data = grovespecStatusV2();
    data.packages = [
      { ...data.packages[0], status: 'review' },
      { ...data.packages[1], status: 'fix' },
      { ...data.packages[1], id: 'WP-3', status: 'closed' },
      { ...data.packages[1], id: 'WP-4', status: 'dropped' },
    ];
    render(<GrovespecSummaryCardV2 data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-package-counts')).toHaveTextContent('진행 2 · 예정 0 · 닫힘 1');
  });

  const gates: Array<[string, NonNullable<GrovespecStatusResponseV2['treeGate']>, GrovespecReviewCycle[], string]> = [
    ['awaiting the person', { kind: 'decomposition', awaitingHuman: true, escalated: false }, [], '스펙 트리 승인 대기'],
    ['escalated', { kind: 'decomposition', awaitingHuman: false, escalated: true }, [], '스펙 트리 에스컬레이트'],
    [
      'being verified',
      { kind: 'decomposition', awaitingHuman: false, escalated: false },
      [{ nodeId: 'tree', kind: 'tree-verify', status: 'in-progress', openIssues: [], adjudications: [] }],
      '스펙 트리 검증중',
    ],
    ['not verified yet', { kind: 'fidelity', awaitingHuman: false, escalated: false }, [], '스펙 트리 미검증'],
  ];
  it.each(gates)('reads the tree gate off the runtime: %s', (_label, treeGate, reviews, text) => {
    const data = grovespecStatusV2({ treeGate, reviews });
    render(<GrovespecSummaryCardV2 data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-tree-gate')).toHaveTextContent(text);
  });

  it('an empty tree has no gate to call open', () => {
    const data = grovespecStatusV2({ tree: [], derived: { ...grovespecStatusV2().derived, nodeCount: 0, progress: { done: 0, total: 0 } } });
    render(<GrovespecSummaryCardV2 data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-tree-gate')).toHaveTextContent('스펙 트리 미검증');
    expect(screen.getByText('0%')).toBeInTheDocument();
  });

  it('says the retrospective is due only once no package is left in the queue', () => {
    const owedMidMilestone = grovespecStatusV2({ retro: { owed: true, n: 0, anchor: null, broken: null, records: [] } });
    const { unmount } = render(<GrovespecSummaryCardV2 data={owedMidMilestone} isRefreshing={false} />);
    expect(screen.queryByTestId('grovespec-v2-retro-owed')).not.toBeInTheDocument();
    unmount();

    const due = grovespecStatusV2({ packages: closedPackages(), retro: { owed: true, n: 0, anchor: null, broken: null, records: [] } });
    render(<GrovespecSummaryCardV2 data={due} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-retro-owed')).toHaveTextContent('회고 차례');
    expect(screen.getByTestId('grovespec-milestone-pill')).toHaveTextContent('마일스톤 1');
  });

  it('numbers milestones from the retro records: closed when nothing came after the last one', () => {
    const records = [{ n: 1, path: '.grovespec/review/retro-1.md' }, { n: 2, path: '.grovespec/review/retro-2.md' }];
    const closed = grovespecStatusV2({ packages: closedPackages(), retro: { owed: false, n: 2, anchor: 'abc1234', broken: null, records } });
    const { unmount } = render(<GrovespecSummaryCardV2 data={closed} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-milestone-pill')).toHaveTextContent('마일스톤 2 마감');
    unmount();

    const next = grovespecStatusV2({ retro: { owed: false, n: 2, anchor: 'abc1234', broken: null, records } });
    render(<GrovespecSummaryCardV2 data={next} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-milestone-pill')).toHaveTextContent('마일스톤 3');
  });

  it('names an unknowable retro state instead of calling it settled', () => {
    const data = grovespecStatusV2({ retro: { owed: false, n: 1, anchor: null, broken: 'retro-1.md has no readable anchor: line', records: [{ n: 1, path: 'r/retro-1.md' }] } });
    render(<GrovespecSummaryCardV2 data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-retro-broken')).toHaveTextContent('회고 상태를 알 수 없음');
    expect(screen.getByTestId('grovespec-v2-retro-broken')).toHaveAttribute('title', 'retro-1.md has no readable anchor: line');
  });

  it('counts the nodes whose code moved outside a GroveSpec step', () => {
    const data = grovespecStatusV2();
    data.derived = { ...data.derived, driftIds: ['TASK-2'] };
    render(<GrovespecSummaryCardV2 data={data} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-drift')).toHaveTextContent('노드 1개의 코드가 GroveSpec 단계 밖에서 바뀌었습니다');
  });

  it('renders a stage it does not know verbatim', () => {
    render(<GrovespecSummaryCardV2 data={grovespecStatusV2({ stage: 'polish' })} isRefreshing={false} />);
    expect(screen.getByTestId('grovespec-v2-stage')).toHaveTextContent('단계: polish');
  });

  it('leaves out every runtime-owned pill when the runtime did not answer — the tree records still show', () => {
    render(<GrovespecSummaryCardV2 data={grovespecStatusV2Unanswered()} isRefreshing={false} />);
    expect(screen.getByText('33%')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-legend-built')).toBeInTheDocument();
    for (const id of ['grovespec-v2-tree-gate', 'grovespec-milestone-pill', 'grovespec-v2-package-counts', 'grovespec-v2-retro-owed', 'grovespec-v2-stage']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
  });
});
