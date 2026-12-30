/**
 * WeaveDoc display rules across the overview cards (0.11.0 → 0.12.0 schema 4)
 * [Source: WeaveDoc 0.11.0 support — the material-centric dashboard; WeaveDoc 0.12.0 current truths]
 *
 * One file for the rules the 0.11.0 and schema-4 contracts added to cards that
 * already had their own suites, so the semantics read together:
 *  - the zero conflict count is RECORDED open conflicts, never "no conflicts";
 *  - conversion verification keeps its four states apart;
 *  - the runtime's review work (re-judgments, cleanup) surfaces on the human
 *    turn, and an account the runtime could not give stays unknown — never zero;
 *  - the schema-3 answer-from-source displays (answer basis, moved rulings,
 *    unclear corrections) are gone;
 *  - owed propagation, a document's re-review reason and its required facts all
 *    surface;
 *  - a verify.md that is `not-run` reads as "no verification yet".
 */

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { WeavedocSummaryCard } from '../WeavedocSummaryCard';
import { WeavedocHumanTurnCard } from '../WeavedocHumanTurnCard';
import { WeavedocDocumentsCard } from '../WeavedocDocumentsCard';
import { WeavedocOpenItemsCard } from '../WeavedocOpenItemsCard';
import {
  makeWeavedocDocument,
  makeWeavedocJudgment,
  makeWeavedocMaterial,
  makeWeavedocStatus,
  makeWeavedocTruth,
} from '../../../../test-utils/weavedocFixtures';
import { curationOf, materialLifecycle, truthsByMaterial } from '../../../../utils/weavedocMaterials';

vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (selector: (state: { requestFileNavigation: () => void }) => unknown) =>
    selector({ requestFileNavigation: vi.fn() }),
}));
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<typeof import('react-router-dom')>('react-router-dom')),
  useNavigate: () => vi.fn(),
}));

describe('summary card', () => {
  it('words zero as recorded open conflicts, never as no conflicts', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus({ openItems: { conflicts: 0 } })} isRefreshing={false} />);

    expect(screen.getByText('기록된 열린 충돌 0건')).toBeInTheDocument();
    expect(screen.queryByText(/충돌 없음/)).not.toBeInTheDocument();
  });

  it('keeps the conversion states apart and shows no answer-basis split', () => {
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({
          counts: { materials: 5, truths: 2 },
          materialVerification: { verified: 1, unrecorded: 2, failed: 1, stale: 1 },
          inbox: ['next.pdf'],
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.queryByTestId('weavedoc-summary-basis')).not.toBeInTheDocument();
    const conversion = screen.getByTestId('weavedoc-summary-conversion');
    expect(conversion).toHaveTextContent('검증됨 1');
    expect(conversion).toHaveTextContent('미검증 2');
    expect(conversion).toHaveTextContent('검증 실패 1');
    expect(conversion).toHaveTextContent('원본 변경 1');
    expect(screen.getByTestId('weavedoc-summary-inbox')).toHaveTextContent('변환 대기 1');
  });
});

describe('human-turn card (schema 4)', () => {
  it("lists the runtime's review work — re-judgments and cleanup — and jumps to each in the browser", () => {
    const onJump = vi.fn();
    render(
      <WeavedocHumanTurnCard
        data={makeWeavedocStatus({ categoryCounts: { review: 3, uncurated: 2 } })}
        onJump={onJump}
      />,
    );

    const row = screen.getByTestId('weavedoc-human-truthWork');
    expect(row).toHaveTextContent('검토를 기다리는 사실');
    fireEvent.click(within(row).getByRole('button', { name: '재판정 대기 3' }));
    expect(onJump).toHaveBeenLastCalledWith('truthsReview');
    fireEvent.click(within(row).getByRole('button', { name: '정리 필요 2' }));
    expect(onJump).toHaveBeenLastCalledWith('truthsUncurated');
  });

  it('omits the review row when the runtime counts no review work', () => {
    render(<WeavedocHumanTurnCard data={makeWeavedocStatus({ questions: [], openItems: { questions: 1 } })} />);

    expect(screen.queryByTestId('weavedoc-human-truthWork')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-human-current')).not.toBeInTheDocument();
  });

  it("keeps an account the runtime could not give visible as unknown, with its reason — not as zero", () => {
    render(
      <WeavedocHumanTurnCard
        data={makeWeavedocStatus({
          currentTruths: { state: 'unknown', reason: 'relations-unreadable', message: '## Adjudications missing', warnings: [] },
        })}
      />,
    );

    const row = screen.getByTestId('weavedoc-human-current');
    expect(row).toHaveTextContent('현재 사실 — 판정 불가 (relations-unreadable)');
    expect(row).toHaveTextContent('## Adjudications missing');
    expect(screen.queryByTestId('weavedoc-human-truthWork')).not.toBeInTheDocument();
  });

  it('carries no moved-ruling or unclear-correction rows any more', () => {
    render(<WeavedocHumanTurnCard data={makeWeavedocStatus({ categoryCounts: { review: 1 } })} />);

    expect(screen.queryByTestId('weavedoc-human-displaced')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-human-corrections')).not.toBeInTheDocument();
  });
});

describe('documents card', () => {
  it("prints a stale document's re-review reason", () => {
    render(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({
          documents: [makeWeavedocDocument('d2', 'stale', { staleReason: '2026-11-07 m003 (new) — impact on this document unknown' })],
        })}
        projectSlug="test-slug"
      />,
    );

    expect(screen.getByTestId('weavedoc-document-stale-reason-d2')).toHaveTextContent('재검토 사유: 2026-11-07 m003 (new)');
  });

  // RU-04.2.2 v2 verify6 신규-B: nothing on disk clears stale_reason once a review
  // brings the document back, so on a done document the line is history.
  it('keeps the re-review reason off a document that is no longer stale', () => {
    const reason = '2026-11-07 m003 (new) — impact on this document unknown';
    render(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({
          documents: [
            makeWeavedocDocument('d1', 'done', { staleReason: reason }),
            makeWeavedocDocument('d2', 'stale', { staleReason: reason }),
          ],
        })}
        projectSlug="test-slug"
      />,
    );

    expect(screen.queryByTestId('weavedoc-document-stale-reason-d1')).not.toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-document-stale-reason-d2')).toHaveTextContent('재검토 사유');
  });

  it('shows owed propagation with the documents it would mark, and an unknown state as unknown', () => {
    const { unmount } = render(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({
          documents: [makeWeavedocDocument('d1', 'done')],
          propagation: {
            state: 'ok',
            owed: true,
            recordAbsent: false,
            changes: ['m003'],
            documents: [{ docId: 'd1', certain: true, reason: 'cited evidence changed: m003 re-converted' }],
          },
        })}
        projectSlug="test-slug"
      />,
    );
    const owed = screen.getByTestId('weavedoc-propagation-owed');
    expect(owed).toHaveTextContent('자료 변경 1건');
    expect(owed).toHaveTextContent('d1');
    expect(owed).toHaveTextContent('인용한 근거가 바뀜');
    unmount();

    render(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({ documents: [makeWeavedocDocument('d1', 'done')], propagation: { state: 'unknown' } })}
        projectSlug="test-slug"
      />,
    );
    expect(screen.getByTestId('weavedoc-propagation-unknown')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-propagation-owed')).not.toBeInTheDocument();
  });

  it('counts the required facts beside the cited ones, and the ones the runtime holds back', () => {
    const truths = [
      makeWeavedocTruth('t001'),
      makeWeavedocTruth('t002', { judgment: makeWeavedocJudgment({ category: 'review' }) }),
    ];
    render(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({
          truths,
          // `t2` spells t002 — one id, as the server reads it; t009 is not a card at all.
          documents: [makeWeavedocDocument('d1', 'drafting', { citedTruths: ['t001'], requiredTruths: ['t001', 't2', 't009'] })],
        })}
        projectSlug="test-slug"
      />,
    );

    expect(screen.getByTestId('weavedoc-document-d1')).toHaveTextContent('인용 사실 1 · 필수 3 · scope 0');
    const held = screen.getByTestId('weavedoc-document-required-ineligible-d1');
    expect(held).toHaveTextContent('필수 사실 2개 지금 사용 불가');
    expect(held).toHaveAttribute('title', 't2, t009');
  });

  it('claims nothing about required facts while the runtime judgment is unknown', () => {
    render(
      <WeavedocDocumentsCard
        data={makeWeavedocStatus({
          truths: [makeWeavedocTruth('t001', { judgment: undefined })],
          currentTruths: { state: 'unknown', reason: 'currency-unreadable', warnings: [] },
          documents: [makeWeavedocDocument('d1', 'drafting', { requiredTruths: ['t001'] })],
        })}
        projectSlug="test-slug"
      />,
    );

    expect(screen.queryByTestId('weavedoc-document-required-ineligible-d1')).not.toBeInTheDocument();
  });
});

describe('open-items card (0.11.0)', () => {
  it('reads a not-run verify.md as no verification yet, not as a round', () => {
    render(
      <WeavedocOpenItemsCard
        data={makeWeavedocStatus({ verify: { exists: true, status: 'not-run', round: 0, humanQueue: [] } })}
        projectSlug="test-slug"
      />,
    );
    // The queue's line carries the verify state (Story BS-57: one line per axis, nothing folded).
    expect(screen.getByTestId('weavedoc-verify-state')).toHaveTextContent('검증 없음');
    expect(screen.getByTestId('weavedoc-verify-state')).not.toHaveTextContent('round');
  });
});

describe('material derivations (schema 4)', () => {
  const status = makeWeavedocStatus({ unminedMaterialIds: ['m002'] });

  it("reads owed work off the runtime's material-debt list", () => {
    expect(curationOf(makeWeavedocMaterial('m002', { status: 'converted' }), status, undefined)).toBe('owed');
    // Not owed, no record, no card of its own: another card's evidence cites it.
    expect(curationOf(makeWeavedocMaterial('m001', { status: 'converted' }), status, undefined)).toBe('cited');
    expect(curationOf(makeWeavedocMaterial('m003', { status: 'collected' }), status, undefined)).toBe('unratified');
  });

  it('takes the coverage record over everything else, and the selected mode as its own state', () => {
    const material = makeWeavedocMaterial('m002', { coverage: { mode: 'selected', lines: [] } });
    expect(curationOf(material, status, undefined)).toBe('selected');
  });

  it('reads a material with grounded cards and no record as carded, not owed', () => {
    expect(curationOf(makeWeavedocMaterial('m002'), status, [makeWeavedocTruth('t1', { source: 'm002' })])).toBe('carded');
  });

  it('joins cards by source or by primary citation, once each, in canonical id form', () => {
    const map = truthsByMaterial([
      makeWeavedocTruth('t1', { source: 'm001' }),
      makeWeavedocTruth('t2', { judgment: makeWeavedocJudgment({ cite: { material: 'm1', title: null, location: null } }) }),
      makeWeavedocTruth('t3', { source: 'm001', judgment: makeWeavedocJudgment({ cite: { material: 'm001', title: null, location: null } }) }),
    ]);
    expect(map.get('m001')?.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
  });

  it('names only the lifecycle states that are not simply live', () => {
    expect(materialLifecycle(makeWeavedocMaterial('m1', { status: 'retracted' }))).toBe('withdrawn');
    expect(materialLifecycle(makeWeavedocMaterial('m2', { status: 'collected' }))).toBe('unratified');
    expect(materialLifecycle(makeWeavedocMaterial('m3', { status: 'converted' }))).toBe('live');
  });
});
