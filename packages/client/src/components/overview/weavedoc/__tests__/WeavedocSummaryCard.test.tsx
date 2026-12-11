/**
 * WeavedocSummaryCard Tests
 * [Source: Story 45.2 - Task 2.4]
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { WeavedocSummaryCard } from '../WeavedocSummaryCard';
import { makeWeavedocStatus } from '../../../../test-utils/weavedocFixtures';

const populated = {
  counts: { truths: 263, tags: 35, materials: 37, fullText: 34, verifiedBound: 175 },
  truthVerification: { verified: 175, stale: 1, 'legacy-unbound': 60, failed: 20, unrecorded: 7 },
};

describe('WeavedocSummaryCard', () => {
  it('shows the total and truth-state shares, retaining the secondary counts', () => {
    render(
      <WeavedocSummaryCard data={makeWeavedocStatus(populated)} isRefreshing={false} />,
    );

    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('263');
    expect(screen.getByTestId('weavedoc-stat-tags')).toHaveTextContent('35');
    expect(screen.getByTestId('weavedoc-stat-materials')).toHaveTextContent('37');
    expect(screen.getByTestId('weavedoc-stat-fullText')).toHaveTextContent('34');
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: /진실 검증 상태 분포/ })).toHaveAccessibleName(
      /검증 유효 175 \(66.5%\).*재검증 필요 1 \(0.4%\).*옛 검증 기록 60 \(22.8%\)/,
    );
    expect(parseFloat(screen.getByTestId('weavedoc-stack-verified').style.width)).toBeCloseTo(66.54, 2);
    expect(screen.getByTestId('weavedoc-legend-verified')).toHaveTextContent('검증 유효175(66.5%)');
    expect(screen.getByText('WeaveDoc')).toBeInTheDocument();
    // The methodology's machine/human boundary line was removed: it restated
    // doctrine the dashboard does not need, and on a phone it cost a whole row
    // above the numbers people actually come for.
    expect(screen.queryByText(/무모순 = 기계 보증/)).not.toBeInTheDocument();
  });

  it('shows an empty mine without misleading percentages or colored segments', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus()} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('0');
    expect(screen.getByText('아직 등록된 진실이 없습니다')).toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAccessibleName(/아직 등록된 진실이 없습니다/);
    expect(screen.getByTestId('weavedoc-distribution')).toBeEmptyDOMElement();
    expect(screen.queryByTestId('weavedoc-legend-verified')).not.toBeInTheDocument();
  });

  it('fills the bar when all truths are verified without clearing an open conflict', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus({
      counts: { truths: 10, verifiedBound: 10 }, openItems: { conflicts: 1 },
      truthVerification: { verified: 10 },
    })} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stack-verified')).toHaveStyle({ width: '100%' });
    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('10');
    expect(screen.getByText('기록된 열린 충돌 1건 · 확정 차단')).toBeInTheDocument();
  });

  it('shows the real mine composition even when no current truth is verified', () => {
    const data = makeWeavedocStatus({
      counts: { truths: 510, verifiedBound: 0 },
      truthVerification: { verified: 0, stale: 1, 'legacy-unbound': 180, failed: 46, unrecorded: 283 },
    });
    // Verified materials must never leak into a distribution of truths.
    data.derived.verification.materials.verified = 9;
    render(<WeavedocSummaryCard data={data} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('510');
    expect(screen.getByTestId('weavedoc-legend-verified')).toHaveTextContent('검증 유효0(0%)');
    expect(screen.queryByTestId('weavedoc-stack-verified')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-legend-legacy-unbound')).toHaveTextContent('옛 검증 기록180(35.3%)');
    expect(screen.getByTestId('weavedoc-legend-stale')).toHaveTextContent('재검증 필요1(0.2%)');
    expect(screen.getByTestId('weavedoc-legend-unrecorded')).toHaveTextContent('검증 기록 없음283(55.5%)');
    const segments = [...screen.getByTestId('weavedoc-distribution').children] as HTMLElement[];
    expect(segments.reduce((sum, node) => sum + parseFloat(node.style.width), 0)).toBeCloseTo(100);
  });

  it('keeps unparseable truth files in the total as an explicit unclassified share', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus({
      counts: { truths: 4, verifiedBound: 1 },
      truthVerification: { verified: 1, unrecorded: 2 },
    })} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('4');
    expect(screen.getByTestId('weavedoc-stack-unclassified')).toHaveStyle({ width: '25%' });
    expect(screen.getByTestId('weavedoc-legend-unclassified')).toHaveTextContent('분류 불가1(25%)');
    expect(screen.getByTestId('weavedoc-legend-unrecorded')).toHaveTextContent('검증 기록 없음2(50%)');
  });

  it('shows the gate as passed when no conflict is open', () => {
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({ ...populated, openItems: { conflicts: 0 } })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('기록된 열린 충돌 0건')).toBeInTheDocument();
  });

  it('shows the gate as blocked with the open-conflict count', () => {
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({ ...populated, openItems: { conflicts: 1 } })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('기록된 열린 충돌 1건 · 확정 차단')).toBeInTheDocument();
    expect(screen.queryByText('기록된 열린 충돌 0건')).not.toBeInTheDocument();
  });

  it('shows the gate as unknown — never as passed or zero — when conflicts.json is unreadable', () => {
    // The whole point of this case is what is ABSENT: folding null into 0 would
    // turn a state the machine never established into a shipping clearance.
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({ ...populated, openItems: { conflicts: null } })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByText('충돌 확인 불가')).toBeInTheDocument();
    expect(screen.queryByText('기록된 열린 충돌 0건')).not.toBeInTheDocument();
    expect(screen.queryByText('통과')).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(/충돌 \d/)).not.toBeInTheDocument();
  });

  it('shows the background refresh indicator while revalidating', () => {
    const { rerender } = render(
      <WeavedocSummaryCard data={makeWeavedocStatus(populated)} isRefreshing={false} />,
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    rerender(<WeavedocSummaryCard data={makeWeavedocStatus(populated)} isRefreshing />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});
