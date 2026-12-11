/**
 * WeavedocSearchCard Tests
 * [Source: WeaveDoc 0.11.0 — one search over cards and the materials' own lines]
 *
 * The runtime packet is mocked at the API seam. What is pinned here is what a
 * reader takes at face value: cards and fragments are listed apart, every
 * fragment says what it may do now (the runtime's verdict, never a score), a
 * search runs only when asked, and "nothing found" is never worded as absence.
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocSearchAnswer } from '@hammoc/shared';

import { WeavedocSearchCard } from '../WeavedocSearchCard';
import { makeWeavedocMaterial, makeWeavedocStatus, makeWeavedocTruth } from '../../../../test-utils/weavedocFixtures';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string, line?: number) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

const mockSearch = vi.fn<(slug: string, query: string) => Promise<WeavedocSearchAnswer>>();
vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: { searchWeavedoc: (slug: string, query: string) => mockSearch(slug, query) },
}));

const DATA = makeWeavedocStatus({
  truths: [makeWeavedocTruth('t002', { source: 'm003', claim: '잔금은 6천만원' })],
  materials: [
    makeWeavedocMaterial('m001', { title: '1차 회의록', answerBasis: 'fragments', filePath: 'materials/m001/converted.md' }),
    makeWeavedocMaterial('m003', { title: '2차 회의록', answerBasis: 'fragments', filePath: 'materials/m003/converted.md' }),
  ],
});

const fragment = (over: Partial<Extract<WeavedocSearchAnswer, { ok: true }>['fragments'][number]> = {}) => ({
  cite: 'm003@c606ab31:L19#1098ffce',
  path: ['2차 회의록', '1. 대금 정정'],
  kind: 'text',
  lines: [19, 19] as [number, number],
  quote: '잔금은 6천만원으로 정정한다.',
  tableHeader: null,
  machineProposed: false,
  effect: { mayAnswer: true, labels: [], displaced: [], correctedBy: [], needsCheck: false },
  cards: ['t002'],
  material: {
    id: 'm003',
    title: '2차 회의록',
    origin: 'conversation',
    status: 'converted',
    stage: '',
    dated: '',
    answerBasis: 'fragments' as const,
    conversion: 'unverified',
  },
  labels: ['CONVERSION UNVERIFIED'],
  conflicts: [],
  sameTextElsewhere: [],
  notes: [],
  ...over,
});

const PACKET: WeavedocSearchAnswer = {
  ok: true,
  query: '잔금',
  lanes: { lexical: 'ran', semantic: 'off' },
  corpus: { materials: 4, fragments: 8, cards: 2, withheldRetractedFragments: 0 },
  truths: [
    {
      id: 't002',
      claim: '잔금은 6천만원',
      source: 'm003',
      location: '§1',
      tags: ['대금'],
      labels: '',
      verification: 'unverified',
      body: '> 잔금은 6천만원으로 정정한다.',
      conflicts: [],
      adjudications: [],
      linked: false,
      recordWith: null,
    },
  ],
  fragments: [
    fragment({ notes: [{ kind: 'machine-note', text: '> [machine-note] Proposed terms:\n> Monthly fee is 500.' }] }),
    fragment({
      cite: 'm001@8d510653:L26#7fe7f8a8',
      path: ['1차 회의록', '2. 대금'],
      kind: 'table-row',
      lines: [26, 26],
      quote: '| 잔금 | 7천만원 |',
      tableHeader: '| 항목 | 금액 |\n| --- | --- |',
      effect: { mayAnswer: false, labels: ['corrected by m003'], displaced: [], correctedBy: ['m003'], needsCheck: false },
      cards: [],
      material: { ...fragment().material, id: 'm001', title: '1차 회의록' },
    }),
  ],
  conflicts: [],
  pendingDisplacements: [],
  effects: { known: true, malformedLines: [], outsideSection: [] },
  noneFound: false,
};

const renderCard = () => render(<WeavedocSearchCard data={DATA} projectSlug="test-slug" />);

describe('WeavedocSearchCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('searches only when asked — typing alone reads nothing', () => {
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('lists cards and fragments apart, each fragment with what it may do now', async () => {
    mockSearch.mockResolvedValue(PACKET);
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());
    expect(mockSearch).toHaveBeenCalledWith('test-slug', '잔금');
    expect(screen.getByText('진실 — 정본')).toBeInTheDocument();
    expect(screen.getByText('원문 구간 — 자료의 줄')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-search-truth-t002')).toHaveTextContent('검증 기록 없음');

    const current = screen.getByTestId('weavedoc-fragment-m003@c606ab31:L19#1098ffce');
    expect(current).toHaveTextContent('답변 근거 가능');
    expect(current).toHaveTextContent('잔금은 6천만원으로 정정한다.');
    // An answer leaning on a fragment names its material's unverified conversion.
    expect(current).toHaveTextContent('미검증');
    // A note beside the fragment is context — all of it, not its first line.
    expect(current).toHaveTextContent('Monthly fee is 500.');

    const corrected = screen.getByTestId('weavedoc-fragment-m001@8d510653:L26#7fe7f8a8');
    expect(corrected).toHaveTextContent('정정됨 (m003)');
    expect(corrected).not.toHaveTextContent('답변 근거 가능');
    expect(corrected).toHaveTextContent('표 머리');
  });

  it("carries the material's labels with each fragment — who the line is from, and its date", async () => {
    mockSearch.mockResolvedValue({
      ...PACKET,
      fragments: [
        fragment({ material: { ...fragment().material, origin: 'research', dated: '2025-01-01' } }),
        fragment({ cite: 'm001@8d510653:L26#7fe7f8a8', material: { ...fragment().material, id: 'm001', origin: 'file' } }),
      ],
    });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());

    const research = screen.getByTestId('weavedoc-fragment-m003@c606ab31:L19#1098ffce');
    expect(research).toHaveTextContent('기계가 조사한 자료 — 누가 말한 내용이 아닙니다');
    expect(research).toHaveTextContent('자료 날짜 2025-01-01');
    // A file with no date carries neither label.
    const file = screen.getByTestId('weavedoc-fragment-m001@8d510653:L26#7fe7f8a8');
    expect(within(file).queryByTestId('weavedoc-fragment-origin')).toBeNull();
    expect(within(file).queryByTestId('weavedoc-fragment-dated')).toBeNull();
  });

  it('shows both sides of an open conflict, each with its source and verbatim quote', async () => {
    mockSearch.mockResolvedValue({
      ...PACKET,
      conflicts: [
        {
          id: 'c001',
          candidates: [
            { claim: '잔금 6천만원', source: 'm003', location: '§1', quote: '금요일까지 잔금 6000만원 납부' },
            { claim: '잔금 7천만원', source: 'm001', location: '§2', quote: '토요일까지 잔금 7000만원 납부' },
          ],
        },
      ],
    });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());

    // The second side's material is not among the fragments found; its words still show.
    expect(screen.getByTestId('weavedoc-search-conflict-c001-0')).toHaveTextContent('(m003 §1)');
    expect(screen.getByTestId('weavedoc-search-conflict-c001-0')).toHaveTextContent('금요일까지 잔금 6000만원 납부');
    expect(screen.getByTestId('weavedoc-search-conflict-c001-1')).toHaveTextContent('(m001 §2)');
    expect(screen.getByTestId('weavedoc-search-conflict-c001-1')).toHaveTextContent('토요일까지 잔금 7000만원 납부');
  });

  it('says no fragment answers while the rulings cannot be read whole (WeaveDoc 0.11.0 tag)', async () => {
    const unknown = { mayAnswer: false, labels: ['rulings unreadable — current effect unknown'], displaced: [], correctedBy: [], needsCheck: false };
    mockSearch.mockResolvedValue({
      ...PACKET,
      effects: { known: false, malformedLines: [], outsideSection: [12] },
      fragments: [fragment({ effect: unknown })],
    });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());

    expect(screen.getByTestId('weavedoc-search-effects-unknown')).toHaveTextContent('어떤 원문 구간도 답의 근거로 쓰지 않습니다');
    const row = screen.getByTestId('weavedoc-fragment-m003@c606ab31:L19#1098ffce');
    expect(within(row).getByTestId('weavedoc-fragment-reason-effectsUnknown')).toHaveTextContent('판정 효력 미확인');
    expect(row).not.toHaveTextContent('답변 근거 가능');
  });

  // RU-04.2.2 v2 verify16 신규-B (#28): a truth-only material's lines never answer,
  // so unreadable rulings change nothing for them — the overview does not ask about
  // rulings in such a mine, and the search must not say the rulings are what hold
  // its lines back.
  it('says nothing about unreadable rulings when every line found is from a truth-only material', async () => {
    const truthOnly = {
      mayAnswer: false,
      labels: ['rulings unreadable — current effect unknown', 'truth-only material'],
      displaced: [],
      correctedBy: [],
      needsCheck: false,
    };
    mockSearch.mockResolvedValue({
      ...PACKET,
      effects: { known: false, malformedLines: [], outsideSection: [] },
      fragments: [fragment({ effect: truthOnly, material: { ...fragment().material, answerBasis: 'truths' } })],
    });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());

    expect(screen.queryByTestId('weavedoc-search-effects-unknown')).not.toBeInTheDocument();
    const row = screen.getByTestId('weavedoc-fragment-m003@c606ab31:L19#1098ffce');
    expect(within(row).getByTestId('weavedoc-fragment-reason-truthOnly')).toBeInTheDocument();
    expect(within(row).queryByTestId('weavedoc-fragment-reason-effectsUnknown')).not.toBeInTheDocument();
  });

  it('names the other side of a [record] ruling and a verification no one can read', async () => {
    const base = (PACKET as Extract<WeavedocSearchAnswer, { ok: true }>).truths[0];
    mockSearch.mockResolvedValue({
      ...PACKET,
      truths: [
        { ...base, verification: "unknown (ledger verdict 'verifed' is not a verdict)" },
        { ...base, id: 't005', claim: '잔금은 7천만원', linked: true, recordWith: 't002' },
      ],
    });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());

    expect(screen.getByTestId('weavedoc-search-truth-t002')).toHaveTextContent('검증 상태 확인 불가');
    expect(screen.getByTestId('weavedoc-search-truth-t002')).not.toHaveTextContent('verifed');
    expect(screen.getByTestId('weavedoc-search-truth-linked-t005')).toHaveTextContent('t002 카드와 함께 [record] 로 판정된 다른 쪽');
  });

  it('refuses to search over a conflict ledger it cannot read, and says why', async () => {
    mockSearch.mockResolvedValue({ ok: false, reason: 'conflicts-unreadable', message: 'conflicts.json cannot be read' });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-refused')).toHaveTextContent('충돌 장부'));
    expect(screen.queryByTestId('weavedoc-search-results')).toBeNull();
  });

  it('opens a fragment at its line in the converted copy', async () => {
    mockSearch.mockResolvedValue(PACKET);
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());

    fireEvent.click(screen.getAllByLabelText('변환본에서 이 줄 열기')[0]);
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'materials/m003/converted.md', 19);
  });

  it('says nothing-found as this search, never as the mine lacking it', async () => {
    mockSearch.mockResolvedValue({ ...PACKET, truths: [], fragments: [], noneFound: true } as WeavedocSearchAnswer);
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '없는말' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('weavedoc-search-none')).toHaveTextContent('원천에 없다는 뜻은 아닙니다'),
    );
  });

  it('renders a refusal as the reason the runtime was not asked', async () => {
    mockSearch.mockResolvedValue({ ok: false, reason: 'mine-changed' });
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    fireEvent.click(screen.getByTestId('weavedoc-search-submit'));

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-refused')).toHaveTextContent('두 번 바뀌어'));
  });
});
