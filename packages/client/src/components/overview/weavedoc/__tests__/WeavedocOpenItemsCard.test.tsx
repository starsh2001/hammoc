/**
 * WeavedocOpenItemsCard Tests
 * [Source: Story 45.4 - Task 4.9]
 *
 * Real i18n resources (ko forced by the test setup); fileStore is mocked.
 *
 * Two cases carry this file:
 *
 *  - `conflictsState: 'unknown'`. The conflicts array is structurally empty
 *    there, so an ordinary rendering shows "0" and an empty state — the exact
 *    false claim that three earlier stories each built one layer against. Only
 *    ABSENCE assertions catch it, so this file asserts that "0", the empty-state
 *    text and any entry row are all missing.
 *  - The `verify-ledger.tsv` link. This story never reads that ledger, so a
 *    missing link produces no visible symptom anywhere and the AC tracing table
 *    still reads "ledger links present". It is asserted by path.
 *
 * Since Story BS-57 the items are ruled on the board (WeavedocItemDialog tests
 * carry the dispositions); this card keeps one line per axis — the count, the
 * ledger file, the way to the board — and the folded delta of a pre-0.9.0 mine.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WeavedocGap, WeavedocHumanQueueEntry, WeavedocQuestion } from '@hammoc/shared';


import { WeavedocOpenItemsCard } from '../WeavedocOpenItemsCard';
import type { WeavedocOpenFocus } from '../../../../utils/weavedocArtifacts';
import { startSessionWithPrompt } from '../../../../utils/startSessionWithPrompt';
import {
  makeWeavedocConflict,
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

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-session-id'),
}));

/** The single prompt a disposition dispatched — one click per assertion. */
function sentPrompt(): string {
  expect(startSessionWithPrompt).toHaveBeenCalledTimes(1);
  return vi.mocked(startSessionWithPrompt).mock.calls[0][0].prompt;
}

const QUOTE = '첫 줄\n  들여쓴 둘째 줄';

const CONFLICTS = [
  makeWeavedocConflict('c002', {
    created: '2026-07-30',
    note: '두 자료가 데뷔 연도를 다르게 적었습니다',
    candidates: [
      {
        claim: '데뷔는 2019년',
        source: 'm034',
        location: '§2.1',
        quote: QUOTE,
        tags: ['연표'],
        note: '바이블 본문',
      },
      { claim: '데뷔는 2020년', source: 'm999' },
    ],
  }),
];

const HUMAN_QUEUE: WeavedocHumanQueueEntry[] = [
  { state: 'open', ownership: 'user-only', text: '[open] [user-only] 세하 나이', untagged: false },
  { state: 'open', ownership: 'recommended', text: '[open] [recommended] 레퍼런스 대조', untagged: false },
  { state: 'open', ownership: 'machine', text: '[open] [machine] digest 재계산', untagged: false },
  { state: 'deferred', text: '[deferred] 태그 없는 항목', untagged: true },
  { state: 'ruled', ownership: 'user-only', text: '[ruled] 이미 판정함', untagged: false },
];

const QUESTIONS: WeavedocQuestion[] = [
  { status: 'open', text: '[open] 데뷔 시점은?', waiting: true, unrecognized: false },
  { status: 'proposed', text: '[proposed] 리더는 세하로?', waiting: true, unrecognized: false },
  { status: '???', text: '형식이 깨진 행', waiting: false, unrecognized: true },
  { status: 'answered', text: '[answered] 멤버는 5명', waiting: false, unrecognized: false },
];

const GAPS: WeavedocGap[] = [
  { section: 'open', kind: 'declared', conf: 'high', text: '[declared] 연표 미확정', malformed: false },
  { section: 'open', kind: 'symmetry', conf: 'low', text: '[symmetry] 서술 불균형', malformed: false },
  { section: 'open', text: '- 종류를 못 읽은 줄', malformed: true },
  { section: 'accepted', kind: 'declared', conf: 'high', text: '[declared] 의도적 공백', malformed: false },
];

const BASE: WeavedocStatusOverrides = {
  truths: [makeWeavedocTruth('t042')],
  materials: [makeWeavedocMaterial('m034', { title: 'Complete Bible v5.0' })],
  machineState: { conflicts: CONFLICTS },
  verify: { status: 'escalated', round: 3, consecutivePasses: 0, humanQueue: HUMAN_QUEUE },
  questions: QUESTIONS,
  gaps: GAPS,
  lastConfirmed: '2026-07-29',
  // Entries mirror the counts exactly — the server ships the very bullets it
  // counted, so a fixture where they disagree describes an impossible payload.
  unconfirmedBlocks: [
    {
      date: '2026-08-01',
      heading: '2026-08-01 세하 설정 보강',
      added: 3,
      edited: 1,
      removed: 0,
      entries: [
        { kind: 'added', text: 't210 [stated] 세하 생일은 3월 3일' },
        { kind: 'added', text: 't211 [stated] 세하 키는 158cm' },
        { kind: 'added', text: 't212 [derived] 학년은 고1로 환산' },
        { kind: 'edited', text: 't027 (재접지 — m013 정정 반영)' },
      ],
    },
    {
      date: '2026-08-05',
      heading: '2026-08-05 가사 전문 추가',
      added: 2,
      edited: 0,
      removed: 1,
      entries: [
        { kind: 'added', text: 't215 [stated] 야시장 가사 전문' },
        { kind: 'added', text: 't216 [stated] 후렴 반복 규칙' },
        { kind: 'removed', text: 't133 (근거 없는 추출)' },
      ],
    },
  ],
  openItems: {
    conflicts: 1,
    questions: 2,
    questionsUnrecognized: 1,
    gaps: 1,
    gapsLowConf: 1,
    gapsMalformed: 1,
    unconfirmedDeltaBlocks: 2,
  },
  humanQueueOpen: { userOnly: 1, recommended: 1, machine: 1, untagged: 1 },
};

function renderCard(overrides: WeavedocStatusOverrides = {}, focus?: WeavedocOpenFocus | null) {
  return render(
    <WeavedocOpenItemsCard
      data={makeWeavedocStatus({ ...BASE, ...overrides })}
      projectSlug="test-slug"
      focus={focus}
    />,
  );
}

/** The folded delta axis — open it. */
function openDelta() {
  fireEvent.click(screen.getByTestId('weavedoc-open-toggle-delta'));
  return screen.getByTestId('weavedoc-open-body-delta');
}

describe('WeavedocOpenItemsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('one line per axis', () => {
    it('keeps a line for all five axes and reads every count off derived.openItems', () => {
      renderCard();

      expect(screen.getByTestId('weavedoc-open-count-conflicts')).toHaveTextContent('1');
      // The human-queue count is the sum of four server-provided buckets — arithmetic on
      // `derived`, not a re-count of the array.
      expect(screen.getByTestId('weavedoc-open-count-humanQueue')).toHaveTextContent('4');
      expect(screen.getByTestId('weavedoc-open-count-delta')).toHaveTextContent('2');
      // Narrow on purpose: unreadable records and weak signals are said apart.
      expect(screen.getByTestId('weavedoc-open-count-questions')).toHaveTextContent('2');
      expect(screen.getByTestId('weavedoc-open-count-gaps')).toHaveTextContent('1');
    });

    it('lists no item and offers no disposition — those are on the board (Story BS-57)', () => {
      renderCard();

      const card = screen.getByTestId('weavedoc-open-card');
      for (const text of ['데뷔는 2019년', '세하 나이', '데뷔 시점은?', '연표 미확정']) {
        expect(card).not.toHaveTextContent(text);
      }
      expect(screen.queryByTestId('weavedoc-conflict-ruling-keep-c002')).not.toBeInTheDocument();
    });

    it('sends each axis with something waiting to the board, and offers no board button at zero', () => {
      renderCard({ gaps: [], openItems: { ...BASE.openItems, gaps: 0, gapsLowConf: 0, gapsMalformed: 0 } });

      for (const section of ['conflicts', 'humanQueue', 'questions']) {
        fireEvent.click(screen.getByTestId(`weavedoc-open-board-${section}`));
      }
      expect(mockNavigate).toHaveBeenCalledTimes(3);
      expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/board');
      // A zero-count axis keeps its line — "checked, empty" is not "not on screen".
      expect(screen.getByTestId('weavedoc-open-count-gaps')).toHaveTextContent('0');
      expect(screen.queryByTestId('weavedoc-open-board-gaps')).not.toBeInTheDocument();
    });

    it('drops the settled lists: no answered questions, no accepted gaps (owner ruling 4)', () => {
      renderCard();

      expect(screen.queryByTestId('weavedoc-questions-answered-toggle')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-gaps-accepted-toggle')).not.toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-open-card')).not.toHaveTextContent('의도적 공백');
    });

    it('says apart what the machine could not read and the weak signals', () => {
      renderCard();

      expect(screen.getByTestId('weavedoc-questions-unrecognized')).toHaveTextContent('기계가 못 읽은 기록 1건');
      expect(screen.getByTestId('weavedoc-gaps-malformed')).toHaveTextContent('기계가 못 읽은 기록 1건');
      expect(screen.getByTestId('weavedoc-gaps-low-conf')).toHaveTextContent('1');
    });

    it('drops the delta axis for a one-pass (WeaveDoc 0.9.0+) runtime, which has no review step', () => {
      renderCard({
        confirmation: 'retired',
        unconfirmedBlocks: [],
        openItems: { ...BASE.openItems, unconfirmedDeltaBlocks: 0 },
      });

      expect(screen.queryByTestId('weavedoc-open-section-delta')).not.toBeInTheDocument();
      for (const section of ['conflicts', 'humanQueue', 'questions', 'gaps']) {
        expect(screen.getByTestId(`weavedoc-open-section-${section}`)).toBeInTheDocument();
      }
    });
  });

  describe('conflicts (fail-closed)', () => {
    it('shows the count as unknown, says so, and offers no board button', () => {
      renderCard({
        machineState: { conflictsState: 'unknown', conflicts: [] },
        openItems: { ...BASE.openItems, conflicts: null },
      });

      expect(screen.getByTestId('weavedoc-open-count-conflicts')).toHaveTextContent('?');
      expect(screen.getByTestId('weavedoc-conflicts-unknown')).toHaveTextContent('확인할 수 없습니다');
      expect(screen.queryByTestId('weavedoc-open-board-conflicts')).not.toBeInTheDocument();
      // Unknown is not zero.
      expect(screen.getByTestId('weavedoc-open-section-conflicts')).not.toHaveTextContent(/^.*충돌\s*0/);
    });

    it('still hands over the conflicts.json link when it could not be read (ISSUE-126)', () => {
      renderCard({
        machineState: { conflictsState: 'unknown', conflicts: [] },
        openItems: { ...BASE.openItems, conflicts: null },
      });

      fireEvent.click(screen.getByTestId('weavedoc-open-file-conflicts'));
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', '.weavedoc-state/conflicts.json');
    });
  });

  describe('human queue', () => {
    it("prints verify.md's own state so an empty queue never reads as all clear", () => {
      renderCard({ humanQueueOpen: { userOnly: 0, recommended: 0, machine: 0, untagged: 0 } });

      const state = screen.getByTestId('weavedoc-verify-state');
      expect(state).toHaveTextContent('escalated');
      expect(state).toHaveTextContent('round 3');
      expect(state).toHaveTextContent('연속 통과 0');
      expect(screen.getByTestId('weavedoc-open-count-humanQueue')).toHaveTextContent('0');
    });
  });

  describe('unconfirmed delta (pre-0.9.0 mines)', () => {
    it('draws the boundary at the last dated confirmation and lists every block', () => {
      renderCard();
      const body = openDelta();

      expect(within(body).getByTestId('weavedoc-delta-boundary')).toHaveTextContent('마지막 확인 2026-07-29 이후');
      expect(within(body).getByTestId('weavedoc-delta-block-0')).toHaveTextContent('2026-08-01 세하 설정 보강');
      expect(within(body).getByTestId('weavedoc-delta-block-1')).toHaveTextContent('추가 2 · 수정 0 · 삭제 1');
    });

    it('expands a block into its counted bullets, verbatim', () => {
      renderCard();
      const body = openDelta();

      expect(within(body).queryByTestId('weavedoc-delta-block-body-0')).not.toBeInTheDocument();
      const row = within(body).getByTestId('weavedoc-delta-block-0');
      fireEvent.click(row);
      expect(row).toHaveAttribute('aria-expanded', 'true');

      const blockBody = within(body).getByTestId('weavedoc-delta-block-body-0');
      expect(within(blockBody).getAllByRole('listitem')).toHaveLength(4);
      expect(blockBody).toHaveTextContent('t212 [derived] 학년은 고1로 환산');
      expect(within(blockBody).getAllByText('added')).toHaveLength(3);
      // Reading is in-place; recording is not — expanding launches nothing.
      expect(startSessionWithPrompt).not.toHaveBeenCalled();
    });

    it('keeps a heading-only block as a plain row instead of a button onto nothing', () => {
      renderCard({
        unconfirmedBlocks: [{ date: '2026-08-09', heading: '2026-08-09 map', added: 0, edited: 0, removed: 0, entries: [] }],
        openItems: { ...BASE.openItems, unconfirmedDeltaBlocks: 1 },
      });

      expect(within(openDelta()).getByTestId('weavedoc-delta-block-0').tagName).toBe('DIV');
    });

    it('says so plainly when the changelog carries no confirmation at all', () => {
      renderCard({ lastConfirmed: null });

      expect(within(openDelta()).getByTestId('weavedoc-delta-boundary')).toHaveTextContent('확인된 적 없음');
    });

    it('offers both confirmations, neither as the quick path, on the dashboard engine', () => {
      render(<WeavedocOpenItemsCard data={makeWeavedocStatus(BASE)} projectSlug="test-slug" engine="codex" />);
      const body = openDelta();

      fireEvent.click(within(body).getByTestId('weavedoc-delta-confirm-blanket'));
      expect(sentPrompt()).toContain('weavedoc verify');
      expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].engine).toBe('codex');

      vi.mocked(startSessionWithPrompt).mockClear();
      fireEvent.click(within(body).getByTestId('weavedoc-delta-confirm-itemized'));
      expect(sentPrompt()).toContain('one block at a time');
    });

    it('hides the confirmations when there is nothing unconfirmed', () => {
      renderCard({ unconfirmedBlocks: [], openItems: { ...BASE.openItems, unconfirmedDeltaBlocks: 0 } });

      expect(within(openDelta()).queryByTestId('weavedoc-delta-actions')).not.toBeInTheDocument();
    });
  });

  describe('ledger links', () => {
    it('opens all six named artifacts at their contract paths', () => {
      renderCard();

      fireEvent.click(screen.getByTestId('weavedoc-open-file-conflicts'));
      fireEvent.click(screen.getByTestId('weavedoc-open-file-verify'));
      fireEvent.click(screen.getByTestId('weavedoc-open-file-verify-ledger'));
      openDelta();
      fireEvent.click(screen.getByTestId('weavedoc-open-file-changelog'));
      fireEvent.click(screen.getByTestId('weavedoc-open-file-questions'));
      fireEvent.click(screen.getByTestId('weavedoc-open-file-gaps'));

      expect(mockRequestFileNavigation.mock.calls.map(([, path]) => path)).toEqual([
        '.weavedoc-state/conflicts.json',
        'truths/verify.md',
        // Read by nothing on this card — opened only, and easy to lose silently.
        'truths/verify-ledger.tsv',
        'truths/changelog.md',
        'questions.md',
        'gaps.md',
      ]);
    });
  });

  describe('focus jump', () => {
    it('opens the delta and scrolls the card into view', () => {
      const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
      const { rerender } = renderCard({}, null);
      expect(screen.queryByTestId('weavedoc-open-body-delta')).not.toBeInTheDocument();
      scrollSpy.mockClear();

      rerender(
        <WeavedocOpenItemsCard data={makeWeavedocStatus(BASE)} projectSlug="test-slug" focus={{ section: 'delta', nonce: 1 }} />,
      );

      expect(screen.getByTestId('weavedoc-open-body-delta')).toBeInTheDocument();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      scrollSpy.mockRestore();
    });
  });
});
