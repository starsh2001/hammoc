/**
 * WeavedocMineBrowser Tests
 * [Source: Story 45.3 - Task 3.9]
 *
 * Real i18n resources (ko forced by the test setup); fileStore and useIsMobile
 * are mocked, following the GrovespecTreeCard idiom.
 *
 * The load-bearing case is `conflictsState: 'unknown'`: the involved-id list is
 * structurally empty there, so an ordinary "no results" rendering would state
 * that no card is caught in a conflict — a claim nobody established. That case
 * asserts the ABSENCE of the count line and the empty-result text, which is the
 * only way to catch the failure mode.
 *
 * The census fixture deliberately sets `counts.truths` (4) higher than the
 * number of parsed cards (3), so the result denominator proves it follows the
 * rows the browser can draw rather than the file count.
 */

import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WeavedocStatus } from '@hammoc/shared';

import { WeavedocMineBrowser } from '../WeavedocMineBrowser';
import type { WeavedocMineFocus } from '../../../../utils/weavedocMine';
import {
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
    body: '네온이 흐르는 골목\n첫 줄',
    location: '§5.3 야시장',
    fullText: true,
    verification: 'verified',
  }),
  makeWeavedocTruth('t2', {
    source: 'm002',
    tags: ['세하'],
    claim: 'SUNO 핵심 원칙',
    body: 'clean dry vocals 는 항상 포함한다',
    provenance: 'adopted',
    verification: 'stale',
  }),
  makeWeavedocTruth('t3', {
    source: 'm001',
    tags: ['음악', '세하'],
    claim: '캐릭터 설정 방침',
    body: '본문 셋',
    // legacy-unbound is an exempted state — it must NOT land in `unverified`.
    verification: 'legacy-unbound',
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

/** Let the auto-expansion catch up with the query (it waits for typing to pause). */
const settle = () => act(() => { vi.advanceTimersByTime(300); });

describe('WeavedocMineBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseIsMobile.mockReturnValue(false);
  });

  it('renders the header summary from the server rollup', () => {
    renderBrowser();

    expect(screen.getByText('데이터 마인 — 진실 브라우저')).toBeInTheDocument();
    expect(screen.getByText('진실 4 · 태그 2 · 자료 2')).toBeInTheDocument();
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
      expect(screen.getByTestId('weavedoc-lens-recheck')).toHaveTextContent('재확인 우선1');
      expect(screen.getByTestId('weavedoc-lens-conflict')).toHaveTextContent('충돌 관련1');
    });

    it('excludes legacy-unbound cards from the unverified lens', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('weavedoc-lens-unverified'));

      expect(screen.getByTestId('weavedoc-lens-unverified')).toHaveTextContent('미검증1');
      expect(visibleIds()).toEqual(['t2']);
    });

    it.each([
      ['fullText', ['t1']],
      ['recheck', ['t2']],
      ['conflict', ['t2']],
    ])('slices the list with the %s lens', (lens, expected) => {
      renderBrowser();

      fireEvent.click(screen.getByTestId(`weavedoc-lens-${lens}`));

      expect(visibleIds()).toEqual(expected);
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
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('auto-expands a row whose verbatim body matches and highlights the hit', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: 'vocals' } });
      settle();

      expect(visibleIds()).toEqual(['t2']);
      const body = screen.getByTestId('weavedoc-truth-body-t2');
      expect(body).toBeInTheDocument();
      expect(within(body).getByText('vocals')).toBeInTheDocument();
    });

    it('leaves a claim-only match collapsed', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: '야시장 가사' } });

      expect(visibleIds()).toEqual(['t1']);
      expect(screen.queryByTestId('weavedoc-truth-body-t1')).not.toBeInTheDocument();
    });

    it('drops the manual expansion override when the query changes', () => {
      renderBrowser();

      fireEvent.change(searchBox(), { target: { value: 'vocals' } });
      settle();
      // Collapse the auto-expanded row by hand…
      fireEvent.click(screen.getByTestId('weavedoc-truth-t2'));
      expect(screen.queryByTestId('weavedoc-truth-body-t2')).not.toBeInTheDocument();

      // …then search again: the new search takes authority back.
      fireEvent.change(searchBox(), { target: { value: 'clean dry' } });
      settle();
      expect(screen.getByTestId('weavedoc-truth-body-t2')).toBeInTheDocument();
    });

    it('filters on every keystroke but expands bodies only once typing pauses (RU-04.2.2 v2 #5)', () => {
      renderBrowser();

      // A one-letter needle hits nearly every body; expanding them all on that
      // keystroke is what froze the input on a real mine.
      fireEvent.change(searchBox(), { target: { value: 'v' } });
      fireEvent.change(searchBox(), { target: { value: 'vocals' } });
      expect(visibleIds()).toEqual(['t2']);
      expect(screen.queryByTestId('weavedoc-truth-body-t2')).not.toBeInTheDocument();

      settle();
      expect(screen.getByTestId('weavedoc-truth-body-t2')).toBeInTheDocument();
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

      expect(screen.getByTestId('weavedoc-mine-empty')).toHaveTextContent('아직 진실이 없습니다');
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
      expect(empty).toHaveTextContent('조건에 맞는 진실이 없습니다');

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
      fireEvent.change(searchBox(), { target: { value: 'vocals' } });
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
