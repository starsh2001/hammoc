/**
 * WeavedocSummaryCard Tests
 * [Source: Story 45.2 - Task 2.4; WeaveDoc 0.12.0 schema 4]
 *
 * The current-truth numbers are the runtime's `list` summary verbatim, so the
 * fixtures set them directly (`categoryCounts`). The load-bearing case is the
 * unknown account: it must render the reason and no number at all.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { WeavedocSummaryCard } from '../WeavedocSummaryCard';
import { makeWeavedocStatus } from '../../../../test-utils/weavedocFixtures';

const populated = {
  counts: { truths: 263, tags: 35, materials: 37, fullText: 34 },
  categoryCounts: { eligible: 175, pending: 1, review: 60, unknown: 0, inflight: 0, blocked: 20, uncurated: 7 },
};

describe('WeavedocSummaryCard', () => {
  it("shows the runtime's account — E of T usable now, and each reason the rest is not", () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus(populated)} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('263');
    expect(screen.getByTestId('weavedoc-stat-tags')).toHaveTextContent('35');
    expect(screen.getByTestId('weavedoc-stat-materials')).toHaveTextContent('37');
    expect(screen.getByTestId('weavedoc-stat-fullText')).toHaveTextContent('34');
    expect(screen.getByTestId('weavedoc-current-headline')).toHaveTextContent('263개 중 175개 지금 사용 가능');
    expect(screen.getByRole('img', { name: /현재 사실/ })).toHaveAccessibleName(
      /지금 사용 가능 175 \(66.5%\).*충돌 미결 1 \(0.4%\).*재판정 대기 60 \(22.8%\)/,
    );
    expect(parseFloat(screen.getByTestId('weavedoc-stack-eligible').style.width)).toBeCloseTo(66.54, 2);
    expect(screen.getByTestId('weavedoc-legend-eligible')).toHaveTextContent('지금 사용 가능175(66.5%)');
    // A zero is an answer the runtime gave, so it is listed.
    expect(screen.getByTestId('weavedoc-legend-inflight')).toHaveTextContent('쓰기 진행 중0(0%)');
    expect(screen.queryByTestId('weavedoc-stack-inflight')).not.toBeInTheDocument();
    // `unverified` exists only under strict authority.
    expect(screen.queryByTestId('weavedoc-legend-unverified')).not.toBeInTheDocument();
    expect(screen.getByText(/권한: standard/)).toBeInTheDocument();
    expect(screen.getByText('WeaveDoc')).toBeInTheDocument();
    // The removed displays stay removed.
    expect(screen.queryByTestId('weavedoc-summary-basis')).not.toBeInTheDocument();
  });

  it('lists unverified under strict authority', () => {
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({ ...populated, categoryCounts: { ...populated.categoryCounts, unverified: 3 }, summary: { authority: 'strict' } })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByTestId('weavedoc-legend-unverified')).toHaveTextContent('미검증3');
    expect(screen.getByText(/권한: strict/)).toBeInTheDocument();
  });

  it("renders an unknown account as unknown with the runtime's reason — never as zero", () => {
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({
          counts: { truths: 12, materials: 3 },
          currentTruths: { state: 'unknown', reason: 'currency-unreadable', message: 'unexpected token', warnings: [] },
        })}
        isRefreshing={false}
      />,
    );

    const unknown = screen.getByTestId('weavedoc-current-unknown');
    expect(unknown).toHaveTextContent('판정하지 못했습니다 — currency-unreadable');
    expect(unknown).toHaveTextContent('(unexpected token)');
    expect(screen.queryByTestId('weavedoc-current-headline')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-distribution')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^weavedoc-legend-/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0개 지금 사용 가능/)).not.toBeInTheDocument();
  });

  it('reads an absent account (an older server) as unknown, not as zero', () => {
    const data = makeWeavedocStatus({ counts: { truths: 5 } });
    delete data.currentTruths;
    render(<WeavedocSummaryCard data={data} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-current-unknown')).toHaveTextContent('런타임 응답 없음');
    expect(screen.queryByTestId('weavedoc-current-headline')).not.toBeInTheDocument();
  });

  it('shows an empty mine without misleading percentages or colored segments', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus()} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stat-truths')).toHaveTextContent('0');
    expect(screen.getByTestId('weavedoc-distribution-empty')).toHaveTextContent('아직 등록된 사실이 없습니다');
    expect(screen.getByRole('img')).toHaveAccessibleName(/아직 등록된 사실이 없습니다/);
    expect(screen.getByTestId('weavedoc-distribution')).toBeEmptyDOMElement();
    expect(screen.queryByTestId('weavedoc-legend-eligible')).not.toBeInTheDocument();
  });

  it('fills the bar when every truth is usable without clearing an open conflict', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus({
      counts: { truths: 10 }, openItems: { conflicts: 1 },
      categoryCounts: { eligible: 10 },
    })} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-stack-eligible')).toHaveStyle({ width: '100%' });
    expect(screen.getByText('기록된 열린 충돌 1건 · 확정 차단')).toBeInTheDocument();
  });

  it('says how many open conflicts have no target card, and shows the runtime warnings by code', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus({
      ...populated,
      summary: { unknownScope: 2 },
    })} isRefreshing={false} />);
    expect(screen.getByTestId('weavedoc-current-unknown-scope')).toHaveTextContent('대상 카드가 없는 열린 충돌 2건');

    const data = makeWeavedocStatus(populated);
    data.currentTruths!.warnings = [{ code: 'UNMAPPED-MATERIALS', message: '3 materials unmapped' }];
    render(<WeavedocSummaryCard data={data} isRefreshing={false} />);
    expect(screen.getByTestId('weavedoc-current-warnings')).toHaveTextContent('UNMAPPED-MATERIALS');
  });

  it('keeps material conversion apart from the truths account', () => {
    const data = makeWeavedocStatus({ ...populated, materialVerification: { verified: 9, unrecorded: 2 } });
    render(<WeavedocSummaryCard data={data} isRefreshing={false} />);

    expect(screen.getByTestId('weavedoc-summary-conversion')).toHaveTextContent('변환 검증: 검증됨 9 · 미검증 2');
    expect(screen.getByTestId('weavedoc-legend-eligible')).toHaveTextContent('175');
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
    // turn a state the machine never established into a shipping clearance. The
    // runtime refuses its account on the same unreadable ledger, so no category
    // count can carry a zero in either.
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({
          ...populated,
          openItems: { conflicts: null },
          currentTruths: { state: 'unknown', reason: 'conflicts-unreadable', warnings: [] },
        })}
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
