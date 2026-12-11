/**
 * WeavedocMaterialsCard Tests
 * [Source: Story 45.4 - Task 2.6; WeaveDoc 0.11.0 material-centric rework]
 *
 * Real i18n resources (ko forced by the test setup); fileStore and the runtime
 * API are mocked, following the WeavedocTruthRow idiom.
 *
 * The load-bearing cases are the 0.11.0 judgments a reader would take at face
 * value: a material that answers from its own lines with zero cards is NOT
 * owed extraction, a selected record is NOT a partial one, and the four
 * conversion-verification states never fold into one "unverified". The
 * retracted row keeps its absence assertions — `intake` and `verification`
 * are LIVE MATERIALS ONLY, so a chip there would manufacture a judgment.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocMaterialFragmentsAnswer } from '@hammoc/shared';

import { WeavedocMaterialsCard } from '../WeavedocMaterialsCard';
import {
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

const mockGetFragments = vi.fn<(slug: string, id: string) => Promise<WeavedocMaterialFragmentsAnswer>>();
vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: {
    getWeavedocMaterialFragments: (slug: string, id: string) => mockGetFragments(slug, id),
  },
}));

const MATERIALS = [
  makeWeavedocMaterial('m001', {
    title: '1차 회의록',
    role: '근거',
    origin: 'conversation',
    status: 'converted',
    intake: 'anchored',
    answerBasis: 'fragments',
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
    answerBasis: 'fragments',
    verification: 'stale',
    coverage: { mode: 'selected', lines: ['- §1 대금 정정 → t002 (문서 d1 이 쓰는 사실만)'] },
  }),
  // Retracted: neither ledger classified it, so `intake`/`verification` are defaults.
  makeWeavedocMaterial('m004', { title: '철회된 초안', status: 'retracted' }),
  // A material older than 0.11.0: no answer_basis, no cards, no record → owed.
  makeWeavedocMaterial('m005', { title: '옛 자료', status: 'converted', verification: 'failed' }),
];

const TRUTHS = [
  makeWeavedocTruth('t001', { source: 'm002', claim: '계약 기간은 12개월' }),
  makeWeavedocTruth('t002', { source: 'm003', claim: '잔금은 6천만원' }),
];

const CATALOG_ROWS = MATERIALS.map((m) => ({ id: m.id }));

function renderCard(overrides: WeavedocStatusOverrides = {}) {
  return render(
    <WeavedocMaterialsCard
      data={makeWeavedocStatus({
        materials: MATERIALS,
        truths: TRUTHS,
        catalog: { exists: true, rows: CATALOG_ROWS },
        counts: { materials: 4, fragmentsBasis: 2 },
        intake: { anchored: 1, declared: 1, undeclared: 2 },
        unminedMaterialIds: ['m005'],
        answerableMaterialIds: ['m001'],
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
    expect(screen.getByTestId('weavedoc-materials-legend')).toHaveTextContent('검색 준비');
    const distribution = screen.getByTestId('weavedoc-intake-distribution');
    expect(distribution).toHaveTextContent('anchored 1');
    expect(distribution).toHaveTextContent('declared 1');
    expect(distribution).not.toHaveTextContent('legacy-unbound');
  });

  it('shows the four axes of a row: search readiness, answer basis, curation, conversion', () => {
    renderCard();

    const row = screen.getByTestId('weavedoc-material-m001');
    expect(row).toHaveTextContent('1차 회의록');
    expect(row).toHaveTextContent('근거 · conversation');
    expect(screen.getByTestId('weavedoc-material-original-m001')).toHaveTextContent('source.md');
    expect(screen.getByTestId('weavedoc-material-search-m001')).toHaveTextContent('검색 가능');
    expect(screen.getByTestId('weavedoc-material-basis-m001')).toHaveTextContent('원문 답변');
    expect(screen.getByTestId('weavedoc-material-conversion-m001')).toHaveTextContent('미검증');
  });

  // RU-04.2.2 v2 verify12 신규-B (#23): the row showed the tail of source_path as
  // the original's name, while the detail of the same material said it has none.
  it('shows no original name on a row whose material has no original file, as its detail says', () => {
    renderCard();

    expect(screen.queryByTestId('weavedoc-material-original-m003')).not.toBeInTheDocument();
    mockGetFragments.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m003'));
    expect(screen.getByTestId('weavedoc-material-detail-m003')).toHaveTextContent('이 자료 폴더에 없습니다 — 지워졌거나 옮겨졌거나');
  });

  it('reads zero cards on a material that answers from its own lines as complete, not owed', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-material-curation-m001')).toHaveTextContent('진실 없음 — 원문으로 답함');
    expect(screen.getByTestId('weavedoc-material-curation-m001')).not.toHaveTextContent('추출 대기');
    // The same zero on a material without answer_basis keeps the truths-only meaning: owed.
    expect(screen.getByTestId('weavedoc-material-basis-m005')).toHaveTextContent('진실 전용');
    expect(screen.getByTestId('weavedoc-material-curation-m005')).toHaveTextContent('추출 대기');
  });

  it('prints full and selected records apart, with the cards each holds', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-material-curation-m002')).toHaveTextContent('전체 추출 · 진실 1');
    expect(screen.getByTestId('weavedoc-material-curation-m003')).toHaveTextContent('선택 정리 · 진실 1');
  });

  it('keeps verified, unverified, failed and changed-since-verified as four different chips', () => {
    renderCard();

    expect(screen.getByTestId('weavedoc-material-conversion-m002')).toHaveTextContent('검증됨');
    expect(screen.getByTestId('weavedoc-material-conversion-m001')).toHaveTextContent('미검증');
    expect(screen.getByTestId('weavedoc-material-conversion-m005')).toHaveTextContent('검증 실패');
    expect(screen.getByTestId('weavedoc-material-conversion-m003')).toHaveTextContent('원본 변경');
  });

  it('withholds a retracted material from search and shows NO live reading for it', () => {
    renderCard();

    const row = screen.getByTestId('weavedoc-material-m004');
    expect(screen.getByTestId('weavedoc-material-retracted-m004')).toHaveTextContent('검색 제외 (철회)');
    // Defaults are the absence of a judgment — printing them would manufacture one.
    expect(screen.queryByTestId('weavedoc-material-conversion-m004')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-material-basis-m004')).not.toBeInTheDocument();
    expect(row).not.toHaveTextContent('undeclared');
    expect(row).not.toHaveTextContent('미검증');
  });

  it('lists originals still in the inbox as waiting for conversion', () => {
    renderCard({ inbox: ['3차회의록.pdf'] });

    expect(screen.getByTestId('weavedoc-inbox-3차회의록.pdf')).toHaveTextContent('변환 대기');
  });

  it('flags a material whose ruling went pending', () => {
    renderCard({
      effects: {
        state: 'ok',
        displaced: [{ key: 'k1', state: 'pending', material: 'm001', sides: 'm001 §1', date: '2026-11-08' }],
      },
    });

    expect(screen.getByTestId('weavedoc-material-attention-m001')).toHaveTextContent('판정 효력 확인');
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

  it('opens a row into original → converted → fragments → linked truths, cutting fragments on demand', async () => {
    mockGetFragments.mockResolvedValue({
      ok: true,
      material: 'm003',
      rev: 'a'.repeat(64),
      effectsKnown: true,
      pending: [],
      corrections: [],
      fragments: [
        {
          cite: 'm003@aaaaaaaa:L19#1098ffce',
          path: ['2차 회의록', '1. 대금 정정'],
          kind: 'text',
          lines: [19, 19],
          quote: '잔금은 6천만원으로 정정한다.',
          tableHeader: null,
          evidence: true,
          machineProposed: false,
          effect: { mayAnswer: true, labels: [], displaced: [], correctedBy: [], needsCheck: false },
          cards: ['t002'],
        },
      ],
    });
    renderCard();

    expect(mockGetFragments).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m003'));
    const detail = screen.getByTestId('weavedoc-material-detail-m003');
    expect(detail).toHaveTextContent('원문');
    expect(detail).toHaveTextContent('변환본');
    expect(detail).toHaveTextContent('검색 구간');
    expect(detail).toHaveTextContent('연결된 진실');
    // No stored "fragmented" state is claimed — the cut is computed now.
    expect(detail).toHaveTextContent('따로 저장된 "구간화 완료" 기록은 없습니다');
    expect(mockGetFragments).toHaveBeenCalledWith('test-slug', 'm003');

    await waitFor(() => expect(screen.getByTestId('weavedoc-material-fragment-count')).toHaveTextContent('지금 구간 1개'));
    expect(screen.getByTestId('weavedoc-fragment-m003@aaaaaaaa:L19#1098ffce')).toHaveTextContent('답변 근거 가능');
    expect(detail).toHaveTextContent('t002');
    expect(screen.getByTestId('weavedoc-material-coverage')).toHaveTextContent('선택 정리');
    expect(detail).toHaveTextContent('문서 d1 이 쓰는 사실만');
  });

  // RU-04.2.2 v2 verify16 신규-B (#28): "the rulings could not be read" is said only
  // where the rulings could change an answer — a material that answers from its lines.
  const unreadable = (material: string, labels: string[]): WeavedocMaterialFragmentsAnswer => ({
    ok: true,
    material,
    rev: 'd'.repeat(64),
    effectsKnown: false,
    pending: [],
    corrections: [],
    fragments: [
      {
        cite: `${material}@dddddddd:L3#00000001`,
        path: ['자료', '1. 기간'],
        kind: 'text',
        lines: [3, 3],
        quote: '계약 기간은 12개월이다.',
        tableHeader: null,
        evidence: true,
        machineProposed: false,
        effect: { mayAnswer: false, labels, displaced: [], correctedBy: [], needsCheck: false },
        cards: [],
      },
    ],
  });

  it('gives a truth-only material no unreadable-rulings warning or badge — its lines never answer', async () => {
    mockGetFragments.mockResolvedValue(
      unreadable('m002', ['rulings unreadable — current effect unknown', 'truth-only material']),
    );
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m002'));
    const detail = screen.getByTestId('weavedoc-material-detail-m002');
    await waitFor(() => expect(screen.getByTestId('weavedoc-material-fragment-count')).toBeInTheDocument());
    expect(detail).toHaveTextContent('진실 카드로만 답하므로');
    expect(detail).not.toHaveTextContent('온전히 읽지 못해 지금은 이 구간들을');
    const row = screen.getByTestId('weavedoc-fragment-m002@dddddddd:L3#00000001');
    expect(row.querySelector('[data-testid="weavedoc-fragment-reason-truthOnly"]')).not.toBeNull();
    expect(row.querySelector('[data-testid="weavedoc-fragment-reason-effectsUnknown"]')).toBeNull();
  });

  it('keeps the unreadable-rulings warning and badge on a material that answers from its lines', async () => {
    mockGetFragments.mockResolvedValue(unreadable('m001', ['rulings unreadable — current effect unknown']));
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    const detail = screen.getByTestId('weavedoc-material-detail-m001');
    await waitFor(() => expect(screen.getByTestId('weavedoc-material-fragment-count')).toBeInTheDocument());
    expect(detail).toHaveTextContent('온전히 읽지 못해 지금은 이 구간들을');
    const row = screen.getByTestId('weavedoc-fragment-m001@dddddddd:L3#00000001');
    expect(row.querySelector('[data-testid="weavedoc-fragment-reason-effectsUnknown"]')).not.toBeNull();
  });

  it('says a fragments-basis material with no cards is complete in its truths step', async () => {
    mockGetFragments.mockResolvedValue({ ok: true, material: 'm001', rev: 'b'.repeat(64), effectsKnown: true, pending: [], corrections: [], fragments: [] });
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    expect(screen.getByTestId('weavedoc-material-no-truths')).toHaveTextContent('원문으로 답하므로 정상');
    await waitFor(() => expect(screen.getByTestId('weavedoc-material-fragment-count')).toBeInTheDocument());
  });

  it("says once, above its fragments, the labels every fragment of the material carries", async () => {
    mockGetFragments.mockResolvedValue({ ok: true, material: 'm001', rev: 'b'.repeat(64), effectsKnown: true, pending: [], corrections: [], fragments: [] });
    renderCard({ materials: [{ ...MATERIALS[0], stage: 'plan', dated: '2026-11-01' }, ...MATERIALS.slice(1)] });

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    const labels = screen.getByTestId('weavedoc-material-labels-m001');
    expect(labels).toHaveTextContent('계획 단계 자료');
    expect(labels).toHaveTextContent('대화 — 각 발언은 말한 사람의 것으로 인용합니다');
    expect(labels).toHaveTextContent('자료 날짜 2026-11-01');
    await waitFor(() => expect(screen.getByTestId('weavedoc-material-fragment-count')).toBeInTheDocument());
  });

  it('prints a runtime refusal as a sentence, not a failure', async () => {
    mockGetFragments.mockResolvedValue({ ok: false, reason: 'outside-project' });
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m002'));
    await waitFor(() =>
      expect(screen.getByTestId('weavedoc-material-fragments-refused')).toHaveTextContent('프로젝트 밖'),
    );
  });

  // RU-04.2.2 v2 verify6 신규-C: recompute is the only way to cut a material
  // again, and it existed only after a successful cut — never after the
  // timeout, network error or refusal that needs it.
  it.each([
    ['a network error', () => mockGetFragments.mockRejectedValueOnce(new Error('timeout'))],
    ['a runtime failure', () => mockGetFragments.mockResolvedValueOnce({ ok: false, reason: 'failed', message: 'runtime timed out' })],
  ])('offers recompute after %s', async (_label, fail) => {
    fail();
    mockGetFragments.mockResolvedValueOnce({ ok: true, material: 'm002', rev: 'c'.repeat(64), effectsKnown: true, pending: [], corrections: [], fragments: [] });
    renderCard();

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m002'));
    const recompute = await screen.findByTestId('weavedoc-material-fragments-recompute');
    expect(screen.queryByTestId('weavedoc-material-fragment-count')).not.toBeInTheDocument();

    fireEvent.click(recompute);
    expect(mockGetFragments).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByTestId('weavedoc-material-fragment-count')).toHaveTextContent('지금 구간 0개'));
  });

  // RU-04.2.2 v2 verify6 신규-D: the human-turn effect rows land here.
  it('opens the rows a jump names and scrolls to them, ignoring the signal it mounted with', () => {
    mockGetFragments.mockReturnValue(new Promise(() => {}));
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    const data = makeWeavedocStatus({
      materials: MATERIALS,
      truths: TRUTHS,
      catalog: { exists: true, rows: CATALOG_ROWS },
      effects: {
        state: 'ok',
        displaced: [{ key: 'k1', state: 'pending', material: 'm001', sides: 'm001 §1', date: '2026-11-08' }],
        // m001 is both — its chip names the ruling, yet the correction jump still opens it.
        corrections: [
          { target: 'm003', by: 'm005', section: '§9', scope: 'needs-check' },
          { target: 'm001', by: 'm005', section: '§2', scope: 'needs-check' },
        ],
      },
    });
    const { rerender } = render(
      <WeavedocMaterialsCard data={data} projectSlug="test-slug" focus={{ attention: 'pending', nonce: 1 }} />,
    );
    expect(screen.queryByTestId('weavedoc-material-detail-m001')).not.toBeInTheDocument();
    expect(scrollSpy).not.toHaveBeenCalled();

    rerender(<WeavedocMaterialsCard data={data} projectSlug="test-slug" focus={{ attention: 'pending', nonce: 2 }} />);
    expect(screen.getByTestId('weavedoc-material-detail-m001')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-material-detail-m003')).not.toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('weavedoc-material-toggle-m001'));
    rerender(<WeavedocMaterialsCard data={data} projectSlug="test-slug" focus={{ attention: 'unclear', nonce: 3 }} />);
    expect(screen.getByTestId('weavedoc-material-detail-m001')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-material-detail-m003')).toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-material-detail-m002')).not.toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledTimes(2);
    scrollSpy.mockRestore();
  });

  // RU-04.2.2 v2 verify7 #20-가: the list is its own scroll box, so scrolling
  // the card left a row far down a long list hidden inside the box. The jump
  // scrolls the first row it names, which moves the box and the page together.
  it('scrolls the first row a jump names into view, not just the card head', () => {
    mockGetFragments.mockReturnValue(new Promise(() => {}));
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    const data = makeWeavedocStatus({
      materials: MATERIALS,
      truths: TRUTHS,
      catalog: { exists: true, rows: CATALOG_ROWS },
      effects: {
        state: 'ok',
        displaced: [{ key: 'k1', state: 'pending', material: 'm003', sides: 'm003 §1', date: '2026-11-08' }],
        corrections: [],
      },
    });
    const { rerender } = render(<WeavedocMaterialsCard data={data} projectSlug="test-slug" focus={null} />);

    rerender(<WeavedocMaterialsCard data={data} projectSlug="test-slug" focus={{ attention: 'pending', nonce: 1 }} />);
    expect(screen.getByTestId('weavedoc-material-detail-m003')).toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(screen.getByTestId('weavedoc-material-m003'));
    expect(screen.getByTestId('weavedoc-materials-list')).toContainElement(scrollSpy.mock.contexts[0] as HTMLElement);
    scrollSpy.mockRestore();
  });

  it('shows the empty state without re-offering the gather skill', () => {
    // The offer card is the overlay's only launch surface.
    renderCard({ materials: [], counts: { materials: 0 }, intake: {} });

    expect(screen.getByTestId('weavedoc-materials-empty')).toHaveTextContent('아직 자료가 없습니다');
    expect(screen.queryByTestId('weavedoc-intake-distribution')).not.toBeInTheDocument();
  });
});
