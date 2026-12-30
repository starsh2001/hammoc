/**
 * WeavedocMineBrowser Tests
 * [Source: Story 45.3 - Task 3.9]
 *
 * Real i18n resources (ko forced by the test setup); fileStore and useIsMobile
 * are mocked, following the GrovespecTreeCard idiom.
 *
 * The load-bearing cases are the two unknown states: `conflictsState: 'unknown'`
 * (the involved-id list is structurally empty) and an unjudged mine
 * (`currentTruths` unknown — no card carries a category). An ordinary "no
 * results" rendering would state a claim nobody established, so both cases
 * assert the ABSENCE of the count line and the empty-result text, which is the
 * only way to catch the failure mode.
 *
 * The census fixture deliberately sets `counts.truths` (4) higher than the
 * number of parsed cards (3), so the result denominator proves it follows the
 * rows the browser can draw rather than the file count.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocStatus } from '@hammoc/shared';

import { WeavedocMineBrowser } from '../WeavedocMineBrowser';
import type { WeavedocMineFocus } from '../../../../utils/weavedocMine';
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
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

const mockUseIsMobile = vi.fn((): boolean => false);
vi.mock('../../../../hooks/useIsMobile', () => ({
  useIsMobile: () => mockUseIsMobile(),
}));

const TRUTHS = [
  makeWeavedocTruth('t1', {
    source: 'm001',
    tags: ['음악'],
    claim: '야시장 가사 전문',
    fullText: true,
  }),
  makeWeavedocTruth('t2', {
    source: 'm002',
    tags: ['세하'],
    claim: 'SUNO 핵심 원칙',
    assumptions: ['clean dry vocals 기준'],
    provenance: 'adopted',
    judgment: makeWeavedocJudgment({ category: 'review', blockers: ['C:review'] }),
  }),
  makeWeavedocTruth('t3', {
    source: 'm001',
    tags: ['음악', '세하'],
    claim: '캐릭터 설정 방침',
    judgment: makeWeavedocJudgment({ category: 'uncurated', blockers: ['S:check'] }),
  }),
];

function makeMine(overrides: WeavedocStatusOverrides = {}): WeavedocStatus {
  return makeWeavedocStatus({
    truths: TRUTHS,
    materials: [
      makeWeavedocMaterial('m001', { role: '바이블', title: 'Complete Bible v5.0' }),
      makeWeavedocMaterial('m002', { role: '가이드라인' }),
    ],
    // 4 files counted by the census, 3 of them parsed into cards.
    counts: { truths: 4, tags: 2, materials: 2, fullText: 1 },
    tagFrequency: [
      { tag: '음악', count: 2 },
      { tag: '세하', count: 2 },
    ],
    truthsBySource: [
      { materialId: 'm001', count: 2 },
      { materialId: 'm002', count: 1 },
    ],
    conflictInvolvedTruthIds: ['t2'],
    ...overrides,
  });
}

function renderBrowser(overrides: WeavedocStatusOverrides = {}, focus?: WeavedocMineFocus | null) {
  return render(
    <WeavedocMineBrowser data={makeMine(overrides)} projectSlug="test-slug" focus={focus} />,
  );
}

const visibleIds = () =>
  screen
    .getAllByTestId(/^weavedoc-truth-t/)
    .map((row) => row.getAttribute('data-testid')?.replace('weavedoc-truth-', ''));

const searchBox = () => screen.getByPlaceholderText(/claim/);

describe('WeavedocMineBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseIsMobile.mockReturnValue(false);
  });

  it('renders the header summary from the server rollup', () => {
    renderBrowser();

    expect(screen.getByText('원천 — 사실 브라우저')).toBeInTheDocument();
    expect(screen.getByText('사실 4 · 태그 2 · 자료 2')).toBeInTheDocument();
  });

  describe('sidebar', () => {
    it('lists sources with their material role, count and bar', () => {
      renderBrowser();

      const row = screen.getByTestId('weavedoc-source-m001');
      expect(row).toHaveTextContent('m001 · 바이블');
      expect(row).toHaveTextContent('2');
      // Widest bar belongs to the largest bucket.
      expect(row.querySelector('div[style*="width"]')).toHaveStyle({ width: '100%' });
    });

    it('keeps a dangling source visible as its bare id', () => {
      renderBrowser({ truthsBySource: [{ materialId: 'm404', count: 1 }] });

      expect(screen.getByTestId('weavedoc-source-m404')).toHaveTextContent('m404');
    });

    it('lists the tag cloud with global counts', () => {
      renderBrowser();

      expect(screen.getByTestId('weavedoc-tag-음악')).toHaveTextContent('음악2');
    });

    it('keeps the sidebar counts global while a filter narrows the list', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m002'));

      // Still the server's number, not "how many are showing".
      expect(screen.getByTestId('weavedoc-source-m001')).toHaveTextContent('2');
      expect(screen.getByTestId('weavedoc-tag-음악')).toHaveTextContent('음악2');
    });
  });

  describe('filters', () => {
    it('selects a single source and clears it on a second click', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m001'));
      expect(visibleIds()).toEqual(['t1', 't3']);

      fireEvent.click(screen.getByTestId('weavedoc-source-m001'));
      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
    });

    it('replaces the selected source rather than adding to it', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m001'));
      fireEvent.click(screen.getByTestId('weavedoc-source-m002'));

      expect(visibleIds()).toEqual(['t2']);
    });

    it('ORs two selected tags', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-tag-음악'));
      fireEvent.click(screen.getByTestId('weavedoc-tag-세하'));

      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
    });

    it('clears every axis from the header button', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m002'));
      fireEvent.change(searchBox(), { target: { value: 'SUNO' } });
      fireEvent.click(screen.getByTestId('weavedoc-mine-clear'));

      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
      expect(searchBox()).toHaveValue('');
      expect(screen.queryByTestId('weavedoc-mine-clear')).not.toBeInTheDocument();
    });
  });

  describe('lenses', () => {
    it('counts each lens on its own, not on top of the current slice', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m002'));

      expect(screen.getByTestId('weavedoc-lens-all')).toHaveTextContent('전체3');
      expect(screen.getByTestId('weavedoc-lens-fullText')).toHaveTextContent('전문1');
      expect(screen.getByTestId('weavedoc-lens-eligible')).toHaveTextContent('지금 사용 가능1');
      expect(screen.getByTestId('weavedoc-lens-review')).toHaveTextContent('재판정 대기1');
      expect(screen.getByTestId('weavedoc-lens-uncurated')).toHaveTextContent('정리 필요1');
      expect(screen.getByTestId('weavedoc-lens-conflict')).toHaveTextContent('충돌 관련1');
    });

    it('shows "usable now" always and every other category only once a card carries it', () => {
      renderBrowser();

      expect(screen.getByTestId('weavedoc-lens-eligible')).toBeInTheDocument();
      // No card is blocked or pending — no row of zero chips.
      expect(screen.queryByTestId('weavedoc-lens-blocked')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-lens-pending')).not.toBeInTheDocument();
    });

    it.each([
      ['fullText', ['t1']],
      ['eligible', ['t1']],
      ['review', ['t2']],
      ['uncurated', ['t3']],
      ['conflict', ['t2']],
    ])('slices the list with the %s lens', (lens, expected) => {
      renderBrowser();

      fireEvent.click(screen.getByTestId(`weavedoc-lens-${lens}`));

      expect(visibleIds()).toEqual(expected);
    });

    it("says the category lenses are unknown, with the runtime's reason, when the mine was not judged", () => {
      renderBrowser({
        truths: TRUTHS.map((truth) => ({ ...truth, judgment: undefined })),
        currentTruths: { state: 'unknown', reason: 'conflicts-unreadable', warnings: [] },
      });

      expect(screen.getByTestId('weavedoc-lens-eligible')).toHaveTextContent('지금 사용 가능?');
      expect(screen.queryByTestId('weavedoc-lens-review')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('weavedoc-lens-eligible'));

      expect(screen.getByTestId('weavedoc-mine-judgment-unknown')).toHaveTextContent('conflicts-unreadable');
      // Never drawn as "0 usable".
      expect(screen.queryByTestId('weavedoc-mine-count')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-mine-empty-filter')).not.toBeInTheDocument();
      expect(screen.queryAllByTestId(/^weavedoc-truth-t/)).toHaveLength(0);
    });

    it('says the conflict lens is unknown instead of drawing it as empty', () => {
      // conflicts.json unreadable → the involved list is structurally empty.
      renderBrowser({
        machineState: { conflictsState: 'unknown' },
        conflictInvolvedTruthIds: [],
      });

      expect(screen.getByTestId('weavedoc-lens-conflict')).toHaveTextContent('충돌 관련?');

      fireEvent.click(screen.getByTestId('weavedoc-lens-conflict'));

      expect(screen.getByTestId('weavedoc-mine-conflict-unknown')).toHaveTextContent(
        '확인할 수 없습니다',
      );
      // Neither of the two ways this could be told as a fact.
      expect(screen.queryByTestId('weavedoc-mine-count')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-mine-empty-filter')).not.toBeInTheDocument();
      expect(screen.queryAllByTestId(/^weavedoc-truth-t/)).toHaveLength(0);
    });

    it('still shows the ordinary count when the conflict lens IS computable and empty', () => {
      renderBrowser({ conflictInvolvedTruthIds: [] });

      fireEvent.click(screen.getByTestId('weavedoc-lens-conflict'));

      expect(screen.getByTestId('weavedoc-lens-conflict')).toHaveTextContent('충돌 관련0');
      expect(screen.getByTestId('weavedoc-mine-empty-filter')).toBeInTheDocument();
    });
  });

  describe('search', () => {
    it('matches the meaning fields and highlights the hit in the claim, leaving the row collapsed', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: '야시장' } });

      expect(visibleIds()).toEqual(['t1']);
      expect(within(screen.getByTestId('weavedoc-truth-t1')).getByText('야시장')).toBeInTheDocument();
      // Schema-4 cards have no body: nothing auto-expands on a search.
      expect(screen.queryByTestId('weavedoc-truth-detail-t1')).not.toBeInTheDocument();
    });

    it('finds a card by an assumption it declares', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: 'vocals' } });

      expect(visibleIds()).toEqual(['t2']);
    });

    it('finds cards by a tag and highlights the tag', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: '세하' } });

      expect(visibleIds()).toEqual(['t2', 't3']);
      expect(screen.getByTestId('weavedoc-truth-t3').querySelector('mark')).toHaveTextContent('세하');
    });
  });

  describe('counts and empty states', () => {
    it('counts the rows it can draw, not the census file count', () => {
      renderBrowser();

      // counts.truths is 4; three cards parsed.
      expect(screen.getByTestId('weavedoc-mine-count')).toHaveTextContent('표시 3 · 전체 3');
    });

    it('updates the shown count as filters narrow the slice', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m002'));

      expect(screen.getByTestId('weavedoc-mine-count')).toHaveTextContent('표시 1 · 전체 3');
    });

    it('says the mine is empty when there are no truths at all', () => {
      renderBrowser({
        truths: [],
        truthsBySource: [],
        tagFrequency: [],
        counts: { truths: 0, tags: 0, materials: 2, fullText: 0 },
      });

      expect(screen.getByTestId('weavedoc-mine-empty')).toHaveTextContent('아직 사실이 없습니다');
      expect(screen.queryByTestId('weavedoc-mine-empty-filter')).not.toBeInTheDocument();
    });

    it('says the mine is unreadable, not empty, when the census counted files but no card parsed (ISSUE-124)', () => {
      // counts.truths stays 4 from the fixture — files exist, zero rows drew.
      renderBrowser({ truths: [], truthsBySource: [], tagFrequency: [] });

      expect(screen.getByTestId('weavedoc-mine-unreadable')).toHaveTextContent(
        '카드 파일 4개가 있지만 모두 읽지 못했습니다',
      );
      expect(screen.queryByTestId('weavedoc-mine-empty')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-mine-empty-filter')).not.toBeInTheDocument();
    });

    it('offers a way out when the filters match nothing', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: '존재하지 않는 문자열' } });
      const empty = screen.getByTestId('weavedoc-mine-empty-filter');
      expect(empty).toHaveTextContent('조건에 맞는 사실이 없습니다');

      fireEvent.click(within(empty).getByRole('button'));
      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
    });

    it('bounds the list in its own scroll box without dropping any row', () => {
      // The height cap is what keeps a few hundred truths from stretching the
      // overview; it must never turn into a cap on ROWS (SM Decision 7), so the
      // full slice is still in the DOM behind the scroll.
      renderBrowser();

      const list = screen.getByTestId('weavedoc-mine-list');
      expect(list.className).toContain('max-h-[70vh]');
      expect(list.className).toContain('overflow-y-auto');
      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
    });
  });

  describe('mobile', () => {
    it('collapses the sidebar behind a disclosure', () => {
      mockUseIsMobile.mockReturnValue(true);
      renderBrowser();

      expect(screen.getByTestId('weavedoc-mine-filter-toggle')).toHaveTextContent(
        '필터 (자료 2 · 태그 2)',
      );
      expect(screen.queryByTestId('weavedoc-source-m001')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('weavedoc-mine-filter-toggle'));
      expect(screen.getByTestId('weavedoc-source-m001')).toBeInTheDocument();
    });

    it('keeps the sidebar open on desktop with no toggle', () => {
      renderBrowser();

      expect(screen.queryByTestId('weavedoc-mine-filter-toggle')).not.toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-source-m001')).toBeInTheDocument();
    });
  });

  describe('focus jump', () => {
    it('switches the lens, clears the other axes and scrolls the card into view', () => {
      const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
      const { rerender } = renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-source-m002'));
      fireEvent.change(searchBox(), { target: { value: 'SUNO' } });
      fireEvent.click(screen.getByTestId('weavedoc-truth-t2'));
      scrollSpy.mockClear();

      rerender(
        <WeavedocMineBrowser
          data={makeMine()}
          projectSlug="test-slug"
          focus={{ lens: 'fullText', nonce: 1 }}
        />,
      );

      // A jump that kept the old filters would open onto zero rows.
      expect(visibleIds()).toEqual(['t1']);
      expect(searchBox()).toHaveValue('');
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      scrollSpy.mockRestore();
    });

    it("lands on a runtime category — the human turn's review rows", () => {
      const { rerender } = renderBrowser();

      rerender(
        <WeavedocMineBrowser data={makeMine()} projectSlug="test-slug" focus={{ lens: 'review', nonce: 1 }} />,
      );

      expect(visibleIds()).toEqual(['t2']);
      expect(screen.getByTestId('weavedoc-lens-review').className).toContain('bg-violet-500');
    });

    it('re-runs on a repeated request because the nonce changed', () => {
      const { rerender } = renderBrowser({}, { lens: 'fullText', nonce: 1 });

      fireEvent.click(screen.getByTestId('weavedoc-lens-all'));
      expect(visibleIds()).toEqual(['t1', 't2', 't3']);

      rerender(
        <WeavedocMineBrowser
          data={makeMine()}
          projectSlug="test-slug"
          focus={{ lens: 'fullText', nonce: 2 }}
        />,
      );

      expect(visibleIds()).toEqual(['t1']);
    });

    it('does not replay an old jump when the card remounts (RU-04.2.2 v2 #12)', () => {
      const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
      const view = renderBrowser({}, null);
      view.rerender(
        <WeavedocMineBrowser data={makeMine()} projectSlug="test-slug" focus={{ lens: 'fullText', nonce: 1 }} />,
      );
      fireEvent.click(screen.getByTestId('weavedoc-lens-all'));
      view.unmount();
      scrollSpy.mockClear();

      // The version gate closed and reopened: the page still holds nonce 1.
      renderBrowser({}, { lens: 'fullText', nonce: 1 });

      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
      expect(scrollSpy).not.toHaveBeenCalled();
      scrollSpy.mockRestore();
    });

    it('does nothing without a focus request', () => {
      renderBrowser({}, null);

      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
    });
  });

  describe('keyboard (BS-30)', () => {
    it('exposes a source row as a tabbable toggle button with aria-pressed', () => {
      renderBrowser();

      const row = screen.getByTestId('weavedoc-source-m001');
      expect(row).toHaveAttribute('role', 'button');
      expect(row).toHaveAttribute('tabindex', '0');
      expect(row).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(row);
      expect(row).toHaveAttribute('aria-pressed', 'true');
    });

    it.each([['Enter'], [' ']])('toggles the source filter with %j like a click', (key) => {
      renderBrowser();

      const row = screen.getByTestId('weavedoc-source-m001');
      expect(fireEvent.keyDown(row, { key })).toBe(false);
      expect(visibleIds()).toEqual(['t1', 't3']);
      expect(row).toHaveAttribute('aria-pressed', 'true');

      fireEvent.keyDown(row, { key });
      expect(visibleIds()).toEqual(['t1', 't2', 't3']);
      expect(row).toHaveAttribute('aria-pressed', 'false');
    });
  });
});
