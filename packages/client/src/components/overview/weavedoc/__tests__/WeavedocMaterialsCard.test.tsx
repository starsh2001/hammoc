/**
 * WeavedocMaterialsCard Tests
 * [Source: Story 45.4 - Task 2.6; WeaveDoc 0.11.0 material-centric rework; 0.12.0 schema 4]
 *
 * Real i18n resources (ko forced by the test setup); fileStore is mocked,
 * following the WeavedocTruthRow idiom.
 *
 * The load-bearing cases are the judgments a reader would take at face value:
 * owed extraction is the runtime's material-debt list, a selected record is NOT
 * a partial one, and the four conversion-verification states never fold into
 * one "unverified". Schema 4 has no material that answers from its own lines,
 * so no answer basis, no fragments and no ruling flags are drawn. The retracted
 * row keeps its absence assertions — `intake` and `verification` are LIVE
 * MATERIALS ONLY, so a chip there would manufacture a judgment.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { WeavedocMaterialsCard } from '../WeavedocMaterialsCard';
import {
  makeWeavedocJudgment,
  makeWeavedocMaterial,
  makeWeavedocStatus,
  makeWeavedocTruth,
  type WeavedocStatusOverrides,
} from '../../../../test-utils/weavedocFixtures';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string, line?: number) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));


const MATERIALS = [
  makeWeavedocMaterial('m001', {
    title: '1차 회의록',
    role: '근거',
    origin: 'conversation',
    status: 'converted',
    intake: 'anchored',
    sourcePath: 'inbox/1차회의록.md',
    originals: ['source.md'],
    filePath: 'materials/m001/converted.md',
  }),
  makeWeavedocMaterial('m002', {
    title: '계약서 초안',
    role: '근거',
    origin: 'file',
    status: 'verified',
    intake: 'declared',
    verification: 'verified',
    coverage: { mode: 'full', lines: ['- §1 기간 → t001'] },
  }),
  makeWeavedocMaterial('m003', {
    title: '2차 회의록',
    status: 'converted',
    // A path-shaped origin, but no `source.*` moved into the folder.
    sourcePath: 'inbox/2차회의록.md',
    verification: 'stale',
    coverage: { mode: 'selected', lines: ['- §1 대금 정정 → t002 (문서 d1 이 쓰는 사실만)'] },
  }),
  // Retracted: neither ledger classified it, so `intake`/`verification` are defaults.
  makeWeavedocMaterial('m004', { title: '철회된 초안', status: 'retracted' }),
  // No cards, no record, and the runtime's debt list names it → owed.
  makeWeavedocMaterial('m005', { title: '옛 자료', status: 'converted', verification: 'failed' }),
];

const TRUTHS = [
  makeWeavedocTruth('t001', { source: 'm002', claim: '계약 기간은 12개월' }),
  makeWeavedocTruth('t002', {
    source: 'm003',
    claim: '잔금은 6천만원',
    judgment: makeWeavedocJudgment({ category: 'review', blockers: ['C:review'] }),
  }),
];

const CATALOG_ROWS = MATERIALS.map((m) => ({ id: m.id }));

function renderCard(overrides: WeavedocStatusOverrides = {}) {
  return render(
    <WeavedocMaterialsCard
      data={makeWeavedocStatus({
        materials: MATERIALS,
        truths: TRUTHS,
        catalog: { exists: true, rows: CATALOG_ROWS },
        counts: { materials: 4 },
        intake: { anchored: 1, declared: 1, undeclared: 2 },
        unminedMaterialIds: ['m005'],
        ...overrides,
      })}
      projectSlug="test-slug"
    />,
  );
}

describe('WeavedocMaterialsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the census count, the legend and the intake distribution, omitting the zero declarations', () => {
    renderCard();

    expect(screen.getByText('자료 4')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-materials-legend')).toHaveTextContent('이 자료에 근거한 사실');
    const distribution = screen.getByTestId('weavedoc-intake-distribution');
    expect(distribution).toHaveTextContent('anchored 1');
    expect(distribution).toHaveTextContent('declared 1');
    expect(distribution).not.toHaveTextContent('legacy-unbound');
  });

  it('shows a live row with its curation and conversion — no search or answer-basis chips', () => {
    renderCard();

    const row = screen.getByTestId('weavedoc-material-m001');
    expect(row).toHaveTextContent('1차 회의록');
    expect(row).toHaveTextContent('근거 · conversation');
    expect(screen.getByTestId('weavedoc-material-original-m001')).toHaveTextContent('source.md');
    expect(screen.getByTestId('weavedoc-material-curation-m001')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-material-conversion-m001')).toHaveTextContent('미검증');
    // A live material needs no lifecycle chip; schema 4 has no answer basis.
    expect(screen.queryByTestId('weavedoc-material-lifecycle-m001')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-material-basis-m001')).not.toBeInTheDocument();
    expect(row).not.toHaveTextContent('검색 가능');
  });

  it('marks a collected material as unratified', () => {
    renderCard({ materials: [makeWeavedocMaterial('m009', { status: 'collected' })], catalog: { exists: false, rows: [] } });

    expect(screen.getByTestId('weavedoc-material-lifecycle-m009')).toHaveTextContent('승인 대기');
    expect(screen.getByTestId('weavedoc-material-curation-m009')).toHaveTextContent('승인 대기');
  });

  // RU-04.2.2 v2 verify12 신규-B (#23): the row showed the tail of source_path as
  // the original's name, while the detail of the same material said it has none.
  it('shows no original name on a row whose material has no original file, as its detail says', () => {
    renderCard();

    expect(screen.queryByTestId('weavedoc-material-original-m003')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m003'));
    expect(screen.getByTestId('weavedoc-material-detail-m003')).toHaveTextContent('이 자료 폴더에 없습니다 — 지워졌거나 옮겨졌거나');
  });

  it("reads owed extraction off the runtime's debt list, and a material it does not list as cited", () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-material-curation-m005')).toHaveTextContent('추출 대기');
    // No card of its own, no record, not on the debt list: another card's evidence cites it.
    expect(screen.getByTestId('weavedoc-material-curation-m001')).toHaveTextContent('근거로 인용됨');
    expect(screen.getByTestId('weavedoc-material-curation-m001')).not.toHaveTextContent('추출 대기');
  });

  it('prints full and selected records apart, with the cards each holds', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-material-curation-m002')).toHaveTextContent('전체 추출 · 사실 1');
    expect(screen.getByTestId('weavedoc-material-curation-m003')).toHaveTextContent('선택 정리 · 사실 1');
  });

  it('keeps verified, unverified, failed and changed-since-verified as four different chips', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-material-conversion-m002')).toHaveTextContent('검증됨');
    expect(screen.getByTestId('weavedoc-material-conversion-m001')).toHaveTextContent('미검증');
    expect(screen.getByTestId('weavedoc-material-conversion-m005')).toHaveTextContent('검증 실패');
    expect(screen.getByTestId('weavedoc-material-conversion-m003')).toHaveTextContent('원본 변경');
  });

  it('marks a retracted material and shows NO live reading for it', () => {
    renderCard();

    const row = screen.getByTestId('weavedoc-material-m004');
    expect(screen.getByTestId('weavedoc-material-retracted-m004')).toHaveTextContent('철회됨');
    // Defaults are the absence of a judgment — printing them would manufacture one.
    expect(screen.queryByTestId('weavedoc-material-conversion-m004')).not.toBeInTheDocument();
    expect(row).not.toHaveTextContent('undeclared');
    expect(row).not.toHaveTextContent('미검증');
  });

  it('lists originals still in the inbox as waiting for conversion', () => {
    renderCard({ inbox: ['3차회의록.pdf'] });

    expect(screen.getByTestId('weavedoc-inbox-3차회의록.pdf')).toHaveTextContent('변환 대기');
  });

  it('says nothing about the catalog when the two id sets agree', () => {
    renderCard();

    // A real mine sits here almost always; a diff line at rest is noise.
    expect(screen.queryByTestId('weavedoc-catalog-mismatch')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-catalog-absent')).not.toBeInTheDocument();
    expect(screen.getByText('catalog.md 열기')).toBeInTheDocument();
  });

  it('reports the id sets that diverge in both directions', () => {
    renderCard({
      catalog: { exists: true, rows: [{ id: 'm001' }, { id: 'm002' }, { id: 'm004' }, { id: 'm005' }, { id: 'm099' }] },
    });

    const line = screen.getByTestId('weavedoc-catalog-mismatch');
    expect(line).toHaveTextContent('m003');
    expect(line).toHaveTextContent('m099');
  });

  it('treats m5 and m005 as one id, as the contract does (RU-04.2.2 v2 #13)', () => {
    renderCard({
      materials: [...MATERIALS.slice(0, 4), makeWeavedocMaterial('m5', { title: '짧은 표기' })],
      catalog: { exists: true, rows: CATALOG_ROWS },
    });

    // Without canonical comparison the one material lands in BOTH directions:
    // "not indexed" (m5) and "no such material" (m005) at once.
    expect(screen.queryByTestId('weavedoc-catalog-mismatch')).not.toBeInTheDocument();
  });

  it('says the generated index is missing and offers no link to it', () => {
    renderCard({ catalog: { exists: false, rows: [] } });

    expect(screen.getByTestId('weavedoc-catalog-absent')).toBeInTheDocument();
    expect(screen.queryByText('catalog.md 열기')).not.toBeInTheDocument();
  });

  it('opens the converted copy, the intake ledger and the catalog at their contract paths', () => {
    renderCard();

    fireEvent.click(screen.getAllByLabelText('자료 파일 열기')[0]);
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'materials/m001/converted.md');

    fireEvent.click(screen.getByText('intake-ledger 열기'));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'materials/intake-ledger.tsv');

    fireEvent.click(screen.getByText('catalog.md 열기'));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'catalog.md');
  });

  it('opens a row into original → converted → the truths grounded on it, with no fragment step', () => {
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m003'));
    const detail = screen.getByTestId('weavedoc-material-detail-m003');
    expect(detail).toHaveTextContent('원문');
    expect(detail).toHaveTextContent('변환본');
    expect(detail).toHaveTextContent('이 자료에 근거한 사실');
    expect(detail).not.toHaveTextContent('검색 구간');
    // Each grounded card carries the runtime's category.
    expect(screen.getByTestId('weavedoc-material-truth-t002')).toHaveTextContent('잔금은 6천만원');
    expect(screen.getByTestId('weavedoc-material-truth-t002')).toHaveTextContent('재판정 대기');
    expect(screen.getByTestId('weavedoc-material-coverage')).toHaveTextContent('선택 정리');
    expect(detail).toHaveTextContent('문서 d1 이 쓰는 사실만');
  });

  it("joins a card by its primary citation as well as by its source", () => {
    renderCard({
      truths: [
        makeWeavedocTruth('t010', {
          claim: '인용으로 이어진 카드',
          judgment: makeWeavedocJudgment({ cite: { material: 'm5', title: null, location: '§2' } }),
        }),
      ],
    });

    // m5 spells m005: one id, as the server reads it.
    expect(screen.getByTestId('weavedoc-material-curation-m005')).toHaveTextContent('사실 1 · 추출 기록 없음');
    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m005'));
    expect(screen.getByTestId('weavedoc-material-truth-t010')).toBeInTheDocument();
  });

  it('says a material no card is grounded on has none, in its truths step', () => {
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    expect(screen.getByTestId('weavedoc-material-no-truths')).toHaveTextContent('연결된 사실 카드가 없습니다');
  });

  it('says once the labels every fact grounded on the material carries', () => {
    renderCard({ materials: [{ ...MATERIALS[0], stage: 'plan', dated: '2026-11-01' }, ...MATERIALS.slice(1)] });

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    const labels = screen.getByTestId('weavedoc-material-labels-m001');
    expect(labels).toHaveTextContent('계획 단계 자료');
    expect(labels).toHaveTextContent('대화 — 각 발언은 말한 사람의 것으로 인용합니다');
    expect(labels).toHaveTextContent('자료 날짜 2026-11-01');
  });

  it('shows the empty state without re-offering the gather skill', () => {
    // The offer card is the overlay's only launch surface.
    renderCard({ materials: [], counts: { materials: 0 }, intake: {} });

    expect(screen.getByTestId('weavedoc-materials-empty')).toHaveTextContent('아직 자료가 없습니다');
    expect(screen.queryByTestId('weavedoc-intake-distribution')).not.toBeInTheDocument();
  });
});
