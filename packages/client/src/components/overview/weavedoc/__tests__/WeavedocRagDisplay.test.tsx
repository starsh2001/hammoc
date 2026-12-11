/**
 * WeaveDoc 0.11.0 display rules across the overview cards
 * [Source: WeaveDoc 0.11.0 support — the material-centric dashboard]
 *
 * One file for the rules the 0.11.0 contract added to cards that already had
 * their own suites, so the new semantics read together:
 *  - the zero conflict count is RECORDED open conflicts, never "no conflicts";
 *  - a mine whose materials answer from their own lines is complete with zero
 *    cards, and says so instead of reading empty as unfinished;
 *  - conversion verification keeps its four states apart;
 *  - a ruling whose span moved, a correction with no single section, owed
 *    propagation and a document's re-review reason all surface — and an
 *    unknown answer stays unknown;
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
  makeWeavedocMaterial,
  makeWeavedocStatus,
} from '../../../../test-utils/weavedocFixtures';
import { curationOf, searchReadiness, truthsByMaterial } from '../../../../utils/weavedocMaterials';
import { fragmentReasons, runtimeVerification } from '../../../../utils/weavedocFragments';
import { makeWeavedocTruth } from '../../../../test-utils/weavedocFixtures';

vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (selector: (state: { requestFileNavigation: () => void }) => unknown) =>
    selector({ requestFileNavigation: vi.fn() }),
}));
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<typeof import('react-router-dom')>('react-router-dom')),
  useNavigate: () => vi.fn(),
}));

describe('summary card (0.11.0)', () => {
  it('words zero as recorded open conflicts, never as no conflicts', () => {
    render(<WeavedocSummaryCard data={makeWeavedocStatus({ openItems: { conflicts: 0 } })} isRefreshing={false} />);

    expect(screen.getByText('기록된 열린 충돌 0건')).toBeInTheDocument();
    expect(screen.queryByText(/충돌 없음/)).not.toBeInTheDocument();
  });

  it('splits the materials by answer basis and keeps the conversion states apart', () => {
    render(
      <WeavedocSummaryCard
        data={makeWeavedocStatus({
          counts: { materials: 5, fragmentsBasis: 3, truths: 2 },
          materialVerification: { verified: 1, unrecorded: 2, failed: 1, stale: 1 },
          inbox: ['next.pdf'],
        })}
        isRefreshing={false}
      />,
    );

    expect(screen.getByTestId('weavedoc-summary-basis')).toHaveTextContent('원문 답변 3 · 진실 전용 2');
    const conversion = screen.getByTestId('weavedoc-summary-conversion');
    expect(conversion).toHaveTextContent('검증됨 1');
    expect(conversion).toHaveTextContent('미검증 2');
    expect(conversion).toHaveTextContent('검증 실패 1');
    expect(conversion).toHaveTextContent('원본 변경 1');
    expect(screen.getByTestId('weavedoc-summary-inbox')).toHaveTextContent('변환 대기 1');
  });

  it('reads zero cards as normal when the materials answer from their own lines', () => {
    render(
      <WeavedocSummaryCard data={makeWeavedocStatus({ counts: { materials: 2, fragmentsBasis: 2 } })} isRefreshing={false} />,
    );

    expect(screen.getByTestId('weavedoc-distribution-empty')).toHaveTextContent('카드가 없어도 정상');
  });
});

describe('human-turn card (0.11.0)', () => {
  it('lists rulings whose span moved, with their materials', () => {
    render(
      <WeavedocHumanTurnCard
        data={makeWeavedocStatus({
          openItems: { pendingDisplacements: 1 },
          effects: {
            state: 'ok',
            displaced: [{ key: 'k1', state: 'pending', material: 'm002', sides: 'm002 §3', date: '2026-11-08' }],
          },
        })}
      />,
    );

    expect(screen.getByTestId('weavedoc-human-displaced')).toHaveTextContent('판정 효력 확인 1건');
    expect(screen.getByTestId('weavedoc-human-displaced')).toHaveTextContent('m002');
  });

  it('keeps an unknown effect state visible as unknown, not as zero', () => {
    render(<WeavedocHumanTurnCard data={makeWeavedocStatus({ openItems: { pendingDisplacements: null } })} />);

    expect(screen.getByTestId('weavedoc-human-displaced')).toHaveTextContent('확인 불가');
  });

  it('lists corrections with no single section on a material that answers from its lines', () => {
    render(
      <WeavedocHumanTurnCard
        data={makeWeavedocStatus({
          materials: [makeWeavedocMaterial('m001', { answerBasis: 'fragments', status: 'converted' })],
          openItems: { correctionsToCheck: 1 },
          effects: { state: 'ok', corrections: [{ target: 'm001', by: 'm004', section: '§9', scope: 'needs-check' }] },
        })}
      />,
    );

    expect(screen.getByTestId('weavedoc-human-corrections')).toHaveTextContent('정정 범위 확인 1건');
    expect(screen.getByTestId('weavedoc-human-corrections')).toHaveTextContent('m004 → m001');
  });

  it('keeps corrections it cannot judge visible as unknown — a target the dashboard could not list', () => {
    render(
      <WeavedocHumanTurnCard
        data={makeWeavedocStatus({
          openItems: { pendingDisplacements: 0, correctionsToCheck: null },
          effects: { state: 'ok', corrections: [{ target: 'm010', by: 'm002', section: '§99', scope: 'needs-check' }] },
        })}
      />,
    );

    expect(screen.getByTestId('weavedoc-human-corrections')).toHaveTextContent('정정 범위 확인 — 확인 불가');
  });

  // RU-04.2.2 v2 verify6 신규-D: every row of this card is a jump; the two effect
  // rows were the only counted ones with nowhere to go.
  it('jumps from the moved-ruling and unclear-correction rows to the materials they name', () => {
    const onJump = vi.fn();
    render(
      <WeavedocHumanTurnCard
        data={makeWeavedocStatus({
          materials: [makeWeavedocMaterial('m001', { answerBasis: 'fragments', status: 'converted' })],
          openItems: { pendingDisplacements: 1, correctionsToCheck: 1 },
          effects: {
            state: 'ok',
            displaced: [{ key: 'k1', state: 'pending', material: 'm002', sides: 'm002 §3', date: '2026-11-08' }],
            corrections: [{ target: 'm001', by: 'm004', section: '§9', scope: 'needs-check' }],
          },
        })}
        onJump={onJump}
      />,
    );

    fireEvent.click(within(screen.getByTestId('weavedoc-human-displaced')).getByRole('button'));
    expect(onJump).toHaveBeenLastCalledWith('materialsPending');
    fireEvent.click(within(screen.getByTestId('weavedoc-human-corrections')).getByRole('button'));
    expect(onJump).toHaveBeenLastCalledWith('materialsUnclear');
    expect(onJump).toHaveBeenCalledTimes(2);
  });
});

describe('documents card (0.11.0)', () => {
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
});

describe('open-items card (0.11.0)', () => {
  it('reads a not-run verify.md as no verification yet, not as a round', () => {
    render(
      <WeavedocOpenItemsCard
        data={makeWeavedocStatus({ verify: { exists: true, status: 'not-run', round: 0, humanQueue: [] } })}
        projectSlug="test-slug"
      />,
    );
    // Section bodies are collapsed by default — open the queue's.
    fireEvent.click(screen.getByTestId('weavedoc-open-toggle-humanQueue'));

    expect(screen.getByTestId('weavedoc-verify-state')).toHaveTextContent('검증 없음');
    expect(screen.getByTestId('weavedoc-verify-state')).not.toHaveTextContent('round');
  });
});

describe('material and fragment derivations (0.11.0)', () => {
  const status = makeWeavedocStatus({ unminedMaterialIds: ['m002'] });

  it('never reads a fragments-basis material with no cards as owed', () => {
    const material = makeWeavedocMaterial('m001', { answerBasis: 'fragments', status: 'converted' });
    expect(curationOf(material, status, undefined)).toBe('not-needed');
    expect(curationOf(makeWeavedocMaterial('m002', { status: 'converted' }), status, undefined)).toBe('owed');
  });

  it('takes the coverage record over everything else, and the selected mode as its own state', () => {
    const material = makeWeavedocMaterial('m003', { answerBasis: 'fragments', coverage: { mode: 'selected', lines: [] } });
    expect(curationOf(material, status, undefined)).toBe('selected');
  });

  it('counts both card axes per material', () => {
    const map = truthsByMaterial([
      makeWeavedocTruth('t1', { source: 'm001' }),
      makeWeavedocTruth('t2', { source: 'm002', corroboratedBy: ['m001'] }),
    ]);
    expect(map.get('m001')?.extracted.map((t) => t.id)).toEqual(['t1']);
    expect(map.get('m001')?.corroborating.map((t) => t.id)).toEqual(['t2']);
  });

  it('withholds a retracted material and marks a collected one as unratified', () => {
    expect(searchReadiness(makeWeavedocMaterial('m1', { status: 'retracted' }))).toBe('withheld');
    expect(searchReadiness(makeWeavedocMaterial('m2', { status: 'collected' }))).toBe('unratified');
    expect(searchReadiness(makeWeavedocMaterial('m3', { status: 'converted' }))).toBe('searchable');
  });

  it("names a fragment's reasons from the runtime's effect, and a partial displacement as none", () => {
    expect(
      fragmentReasons({ mayAnswer: false, labels: ['truth-only material'], displaced: [], correctedBy: [], needsCheck: false }),
    ).toEqual(['truthOnly']);
    expect(
      fragmentReasons({ mayAnswer: false, labels: ['corrected by m003'], displaced: [], correctedBy: ['m003'], needsCheck: false }),
    ).toEqual(['corrected']);
    // A displaced span shorter than the fragment leaves the rest answering.
    expect(
      fragmentReasons({
        mayAnswer: true,
        labels: ['displaced k1'],
        displaced: [{ key: 'k1', text: 'x', by: null, said: 'y' }],
        correctedBy: [],
        needsCheck: false,
      }),
    ).toEqual([]);
    expect(
      fragmentReasons({
        mayAnswer: false,
        labels: ['displaced k1'],
        displaced: [{ key: 'k1', text: 'x', by: null, said: 'y' }],
        correctedBy: [],
        needsCheck: false,
      }),
    ).toEqual(['displaced']);
    // Rulings not read whole, or a line no one can parse: the effect itself is unknown (WeaveDoc 0.11.0 tag).
    for (const label of ['rulings unreadable — current effect unknown', 'a ruling line is malformed — current effect unknown']) {
      expect(
        fragmentReasons({ mayAnswer: false, labels: [label, 'displaced k1'], displaced: [{ key: 'k1', text: 'x', by: null, said: 'y' }], correctedBy: [], needsCheck: false }),
      ).toEqual(['effectsUnknown']);
      // RU-04.2.2 v2 verify16 신규-B (#28): a truth-only material answers nothing
      // whatever the rulings say, so the unknown effect is not its reason.
      expect(
        fragmentReasons({ mayAnswer: false, labels: [label, 'truth-only material'], displaced: [], correctedBy: [], needsCheck: false }),
      ).toEqual(['truthOnly']);
    }
  });

  it("maps the packet's verification words onto the status vocabulary", () => {
    expect(runtimeVerification('verified (digest-bound)')).toBe('verified');
    expect(runtimeVerification('stale (changed since verified)')).toBe('stale');
    expect(runtimeVerification('unverified')).toBe('unrecorded');
    expect(runtimeVerification('unknown (ledger unreadable)')).toBeNull();
  });
});
