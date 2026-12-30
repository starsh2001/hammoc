/**
 * WeavedocOfferCard Tests
 * [Source: Story 45.2 - Task 4.5]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WeavedocOfferCard } from '../WeavedocOfferCard';
import { startSessionWithPrompt } from '../../../../utils/startSessionWithPrompt';
import {
  makeWeavedocDocument,
  makeWeavedocJudgment,
  makeWeavedocStatus,
  makeWeavedocTruth,
  type WeavedocStatusOverrides,
} from '../../../../test-utils/weavedocFixtures';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('../../../../utils/uuid.js', () => ({
  generateUUID: () => 'mock-uuid-1234',
}));

vi.mock('../../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-uuid-1234'),
}));

const renderCard = (overrides: WeavedocStatusOverrides = {}, isRefreshing?: boolean) =>
  render(
    <WeavedocOfferCard
      data={makeWeavedocStatus(overrides)}
      projectSlug="test-slug"
      isRefreshing={isRefreshing}
    />,
  );

/** Mine-ready fixture: truths + materials (three still unmined), no documents yet. */
const mineReady: WeavedocStatusOverrides = {
  counts: { truths: 263, materials: 37 },
  unminedMaterialIds: ['m035', 'm036', 'm037'],
};

describe('WeavedocOfferCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [{}, '빈 원천 · 자료 수집부터'],
    [{ counts: { materials: 4 }, unminedMaterialIds: ['m001', 'm002', 'm003', 'm004'] }, '자료 유입됨 · 사실 추출 전'],
    [mineReady, '원천 구축됨 · 문서 작성 가능'],
    [
      { counts: { truths: 10 }, documents: [makeWeavedocDocument('d001', 'planned')] },
      '문서 작업 중',
    ],
  ] as Array<[WeavedocStatusOverrides, string]>)('shows the phase pill %#', (overrides, label) => {
    renderCard(overrides);

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('renders the offer list with the primary first and accented', () => {
    renderCard(mineReady);

    const buttons = screen.getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('문서 plan 시작');
    expect(buttons[0].className).toContain('bg-violet-50');
    expect(buttons[1]).toHaveTextContent('map 으로 사실 추출');
    expect(buttons[1].className).not.toContain('bg-violet-50');
    expect(screen.getByText('gaps 감사')).toBeInTheDocument();
  });

  it('uses offer wording, never an instruction', () => {
    renderCard(mineReady);

    expect(screen.getByText('다음 단계')).toBeInTheDocument();
    expect(
      screen.getByText('사실 카드로 문서를 설계합니다'),
    ).toBeInTheDocument();
  });

  it('states the waiting-work count as a conditional offer reason', () => {
    // The map offer rides the unmined count, not the generic "you can now…"
    // line — three unmined materials in the fixture surface as the reason.
    renderCard(mineReady);

    expect(screen.getByText('아직 사실을 뽑지 않은 자료 3건')).toBeInTheDocument();
  });

  it('dispatches the BARE skill command and navigates to the new session on click', () => {
    renderCard(mineReady);

    fireEvent.click(screen.getByText('문서 plan 시작'));

    // No argument: WeaveDoc skills resolve their own target from the mine.
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'weavedoc plan',
      origin: 'weavedoc-offer:plan',
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-uuid-1234');
  });

  it('threads the dashboard engine override into the dispatch (explicit beats the chain)', () => {
    render(
      <WeavedocOfferCard data={makeWeavedocStatus(mineReady)} projectSlug="test-slug" engine="codex" />,
    );

    fireEvent.click(screen.getByText('문서 plan 시작'));

    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'weavedoc plan',
      engine: 'codex',
      origin: 'weavedoc-offer:plan',
    });
  });

  it('promotes conflict ruling to the accented primary and dispatches map', () => {
    renderCard({ ...mineReady, openItems: { conflicts: 2 } });

    const buttons = screen.getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('map 으로 충돌 해소');
    expect(buttons[0]).toHaveTextContent('열린 충돌 2건');
    expect(buttons[0].className).toContain('bg-violet-50');
    // The phase offer is demoted, not hidden — upstream keeps it legal.
    expect(buttons[1]).toHaveTextContent('문서 plan 시작');
    expect(buttons[1].className).not.toContain('bg-violet-50');

    fireEvent.click(screen.getByText('map 으로 충돌 해소'));
    // Ruling is map's step 5 — the conflicts offer launches map, bare.
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'weavedoc map',
      origin: 'weavedoc-offer:conflicts',
    });
  });

  it('dispatches the verify offer with its own bare command', () => {
    renderCard({
      ...mineReady,
      truths: [makeWeavedocTruth('t1', { judgment: makeWeavedocJudgment({ axes: { V: 'unverified', S: 'ok', C: 'settled', W: 'clean' } }) })],
    });

    expect(screen.getByText('검증이 끝나지 않은 카드 1개')).toBeInTheDocument();
    fireEvent.click(screen.getByText('사실 검증'));

    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'weavedoc verify',
      origin: 'weavedoc-offer:verify',
    });
  });

  it('disables the offers and shows the refreshing row while revalidating', () => {
    renderCard(mineReady, true);

    expect(screen.getByText('프로젝트 상태 갱신 중…')).toBeInTheDocument();
    expect(screen.getByText('문서 plan 시작').closest('button')).toBeDisabled();
  });

  // WeaveDoc 0.11.0 — reasons the runtime's status gives under map, gather and verify.
  it('titles a map offer up for owed propagation alone as propagation, not extraction', () => {
    renderCard({
      counts: { truths: 2, materials: 2 },
      openItems: { propagationOwed: true },
      propagation: { state: 'ok', owed: true, recordAbsent: true, changes: ['(no record)'], documents: [] },
    });

    expect(screen.getByText('map 으로 전파 반영')).toBeInTheDocument();
    expect(screen.getByText('전파 대기 — 문서 0개를 재검토 대상으로 표시')).toBeInTheDocument();
    expect(screen.queryByText('map 으로 사실 추출')).not.toBeInTheDocument();
  });

  it('gives gather the inbox count and verify the material conversions apart from the cards', () => {
    renderCard({
      counts: { truths: 2, materials: 3 },
      inbox: ['a.pdf'],
      materialVerification: { unrecorded: 3 },
    });

    expect(screen.getByText('변환 대기 원문 1개 (inbox)')).toBeInTheDocument();
    expect(screen.getByText('변환 검증이 필요한 자료 3개')).toBeInTheDocument();
  });

  // WeaveDoc 0.12.0 (handoff §3): re-judgments are verify's work even with no V
  // debt, and an account the runtime could not give is not "nothing to verify".
  it("gives verify the runtime's re-judgment count, and says so when the judgment could not be read", () => {
    const { unmount } = renderCard({ counts: { truths: 4, materials: 1 }, categoryCounts: { review: 2 } });
    expect(screen.getByText('재판정을 기다리는 카드 2개')).toBeInTheDocument();
    unmount();

    renderCard({
      counts: { truths: 4, materials: 1 },
      currentTruths: { state: 'unknown', reason: 'currency-unreadable', warnings: [] },
    });
    expect(screen.getByText('런타임 판정을 읽지 못해 verify 할 일을 셀 수 없습니다')).toBeInTheDocument();
  });
});
