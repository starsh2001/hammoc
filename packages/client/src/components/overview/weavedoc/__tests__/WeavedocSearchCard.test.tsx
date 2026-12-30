/**
 * WeavedocSearchCard Tests
 * [Source: WeaveDoc 0.12.0 — search protocol 2 over the current facts]
 *
 * The runtime packet is mocked at the API seam. What is pinned here is what a
 * reader takes at face value: the eligible facts are the answers (claim, cite,
 * judgment); the other side of a judged record/bind pair goes with its fact;
 * pending and blocked matches are references — an id, a category, blockers,
 * never a claim; unknown-scope conflicts and cut lists say so; a search runs
 * only when asked; "nothing found" is never worded as absence; and a refusal is
 * its reason, never zero results.
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocFact, WeavedocSearchAnswer, WeavedocSearchResult } from '@hammoc/shared';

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
  methodologyStatusApi: {
    searchWeavedoc: (slug: string, query: string) => mockSearch(slug, query),
    getWeavedocTruthEvidence: vi.fn(() => new Promise(() => {})),
  },
}));

const DATA = makeWeavedocStatus({
  truths: [
    makeWeavedocTruth('t002', { source: 'm003', claim: '잔금은 6천만원', filePath: 'truths/t002.md' }),
    makeWeavedocTruth('t005', { claim: '잔금 기한은 금요일' }),
  ],
  materials: [makeWeavedocMaterial('m003', { title: '2차 회의록', filePath: 'materials/m003/converted.md' })],
});

const fact = (over: Partial<WeavedocFact> = {}): WeavedocFact => ({
  id: 't002',
  claim: '잔금은 6천만원',
  tags: ['대금'],
  provenance: 'stated',
  asOf: null,
  assumptions: null,
  derivedFrom: null,
  labels: '(as_of: 2026-11)',
  fullText: null,
  relations: [],
  category: 'eligible',
  eligible: true,
  axes: { V: 'verified', S: 'ok', C: 'settled', W: 'clean' },
  blockers: [],
  cite: { material: 'm003', title: '2차 회의록', location: '§1 대금 정정' },
  ...over,
});

const PACKET: WeavedocSearchResult = {
  ok: true,
  query: '잔금',
  authority: 'standard',
  lanes: { lexical: 'ran', semantic: 'off' },
  facts: [fact()],
  related: [],
  pending: [],
  blocked: [],
  unknownScope: [],
  conflicts: [],
  truncated: { pending: false, blocked: false, unknownScope: false },
  counts: { cards: 40, matched: 3, eligibleMatched: 1, pendingMatched: 0, blockedMatched: 0, unknownScopeMatched: 0 },
  noneFound: false,
};

const renderCard = () => render(<WeavedocSearchCard data={DATA} projectSlug="test-slug" />);

async function search(answer: WeavedocSearchAnswer, query = '잔금') {
  mockSearch.mockResolvedValue(answer);
  renderCard();
  fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: query } });
  fireEvent.click(screen.getByTestId('weavedoc-search-submit'));
}

describe('WeavedocSearchCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('searches only when asked — typing alone reads nothing', () => {
    renderCard();

    fireEvent.change(screen.getByTestId('weavedoc-search-input'), { target: { value: '잔금' } });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('lists the usable facts as answers — claim, citation and the runtime judgment', async () => {
    await search(PACKET);

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-results')).toBeInTheDocument());
    expect(mockSearch).toHaveBeenCalledWith('test-slug', '잔금');
    expect(screen.getByText('답 — 지금 사용 가능한 현재 사실')).toBeInTheDocument();
    expect(screen.getByTestId('weavedoc-search-summary')).toHaveTextContent('사용 가능한 사실 1 · 카드 40개 중 3개 일치');
    expect(screen.getByTestId('weavedoc-search-summary')).toHaveTextContent('권한: standard');

    const answer = screen.getByTestId('weavedoc-search-fact-t002');
    expect(answer).toHaveTextContent('잔금은 6천만원');
    expect(answer).toHaveTextContent('m003 · 2차 회의록 · §1 대금 정정');
    expect(answer).toHaveTextContent('지금 사용 가능');
    expect(answer).toHaveTextContent('(as_of: 2026-11)');
    // Its grounding is one click away — as an audit read, not part of the answer.
    expect(within(answer).getByTestId('weavedoc-evidence-toggle-t002')).toHaveTextContent('감사용');

    fireEvent.click(within(answer).getByRole('button', { name: 't002' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'truths/t002.md');
  });

  it('shows what a verification state does not vouch for, and an adopted full text as the fact itself', async () => {
    await search({
      ...PACKET,
      facts: [
        fact({
          verification: { state: 'carried', reason: null, limit: 'carried from the v3 claim↔body verification' },
          fullText: '가사 첫 줄\n  둘째 줄',
        }),
      ],
    });

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-fact-t002')).toBeInTheDocument());
    expect(screen.getByTestId('weavedoc-search-fact-t002')).toHaveTextContent('carried from the v3 claim↔body verification');
    expect(screen.getByTestId('weavedoc-search-fulltext-t002').textContent).toBe('가사 첫 줄\n  둘째 줄');
  });

  it('carries the other side of a record/bind pair with its fact — a fact as a fact, an ineligible side as a reference', async () => {
    await search({
      ...PACKET,
      facts: [fact({ relations: [{ verdict: 'bind', with: ['t005', 't009'], tighter: 't002', issue: '기한 표현' }] })],
      related: [
        fact({ id: 't005', claim: '잔금 기한은 금요일', via: { verdict: 'bind', with: 't002' } }),
        { id: 't009', category: 'review', blockers: ['C:review'], via: { verdict: 'record', with: 't002' } },
      ],
    });

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-fact-t002')).toBeInTheDocument());
    const answer = screen.getByTestId('weavedoc-search-fact-t002');
    expect(answer).toHaveTextContent('[bind] t005, t009 (tighter: t002) — 기한 표현');
    const pairs = screen.getByTestId('weavedoc-search-related-t002');
    expect(within(pairs).getByTestId('weavedoc-search-related-t002-t005')).toHaveTextContent('[bind] 함께 볼 쪽:');
    expect(within(pairs).getByTestId('weavedoc-search-related-t002-t005')).toHaveTextContent('잔금 기한은 금요일');
    const ref = within(pairs).getByTestId('weavedoc-search-related-ref-t009');
    expect(ref).toHaveTextContent('재판정 대기');
    expect(ref).toHaveTextContent('C:review');
    // The pair goes WITH its fact: no separate "related" section.
    expect(screen.queryByTestId('weavedoc-search-related')).toBeNull();
  });

  it('lists pending and blocked matches as references only — no claim, never an answer', async () => {
    await search({
      ...PACKET,
      facts: [],
      pending: [{ id: 't005', category: 'pending', blockers: ['C:contested'], conflicts: ['c001'] }],
      blocked: [{ id: 't007', category: 'blocked', blockers: ['S:broken'] }],
      counts: { ...PACKET.counts, eligibleMatched: 0, pendingMatched: 1, blockedMatched: 1 },
    });

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-pending')).toBeInTheDocument());
    const pending = screen.getByTestId('weavedoc-search-pending-t005');
    expect(pending).toHaveTextContent('충돌 미결');
    expect(pending).toHaveTextContent('C:contested');
    expect(pending).toHaveTextContent('열린 충돌 c001');
    // The status payload knows t005's claim; a reference still never prints it.
    expect(pending).not.toHaveTextContent('잔금 기한은 금요일');
    expect(screen.getByTestId('weavedoc-search-pending')).toHaveTextContent('답이 아닌 참조');
    expect(screen.getByTestId('weavedoc-search-blocked-t007')).toHaveTextContent('S:broken');
    expect(screen.queryByText('답 — 지금 사용 가능한 현재 사실')).toBeNull();
  });

  it('says when the runtime cut a reference list', async () => {
    await search({
      ...PACKET,
      blocked: [{ id: 't007', category: 'blocked', blockers: ['S:broken'] }],
      truncated: { pending: false, blocked: true, unknownScope: false },
      counts: { ...PACKET.counts, blockedMatched: 57 },
    });

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-blocked')).toBeInTheDocument());
    expect(screen.getByTestId('weavedoc-search-blocked')).toHaveTextContent('57개 중 1개 표시 — 런타임이 목록을 잘랐습니다');
  });

  it('shows matching conflicts with no target card as unknown scope, and conflicts the results touch', async () => {
    await search({
      ...PACKET,
      unknownScope: [{ id: 'c004', targets: [], candidates: 2, tags: ['대금'], note: '기한 미정' }],
      conflicts: [{ id: 'c001', targets: ['t005', 't006'], candidates: 2, tags: [], note: null }],
    });

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-unknown-scope')).toBeInTheDocument());
    const unknown = screen.getByTestId('weavedoc-search-unknown-scope-c004');
    expect(unknown).toHaveTextContent('후보 값 2개 · 대상 —');
    expect(unknown).toHaveTextContent('기한 미정');
    expect(screen.getByTestId('weavedoc-search-unknown-scope')).toHaveTextContent('어떤 사실에 걸리는지 알 수 없음');
    expect(screen.getByTestId('weavedoc-search-conflict-c001')).toHaveTextContent('대상 t005, t006');
  });

  it('says nothing-found as this search, never as the mine lacking it', async () => {
    await search({ ...PACKET, facts: [], noneFound: true }, '없는말');

    await waitFor(() =>
      expect(screen.getByTestId('weavedoc-search-none')).toHaveTextContent('원천에 없다는 뜻은 아닙니다'),
    );
  });

  it.each([
    ['conflicts-unreadable', '충돌 장부'],
    ['currency-unreadable', '재판정 장부'],
    ['inflight-unreadable', 'truth apply 진행 표식'],
    ['relations-unreadable', '## Adjudications'],
    ['mine-changed', '두 번 바뀌어'],
    ['not-supported', 'migrate v4'],
  ] as const)('renders the %s refusal as its reason, not as zero results', async (reason, words) => {
    await search({ ok: false, reason, message: 'runtime said so' });

    await waitFor(() => expect(screen.getByTestId('weavedoc-search-refused')).toHaveTextContent(words));
    expect(screen.getByTestId('weavedoc-search-refused')).toHaveTextContent('(runtime said so)');
    expect(screen.queryByTestId('weavedoc-search-results')).toBeNull();
    expect(screen.queryByTestId('weavedoc-search-none')).toBeNull();
  });
});
