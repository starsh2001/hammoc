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
 * The dispositions (ISSUE-131) are asserted through the PROMPT each button
 * sends, not through the click landing anywhere: the prompt is the contract with
 * the WeaveDoc skill, and a button wired to the wrong skill or stripped of the
 * item it names looks identical on screen.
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

/** Section bodies are collapsed by default — open the one under test. */
function openSection(section: string) {
  fireEvent.click(screen.getByTestId(`weavedoc-open-toggle-${section}`));
  return screen.getByTestId(`weavedoc-open-body-${section}`);
}

describe('WeavedocOpenItemsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('sections and counts', () => {
    it('keeps a row for all five axes and reads every count off derived.openItems', () => {
      renderCard();

      expect(screen.getByTestId('weavedoc-open-count-conflicts')).toHaveTextContent('1');
      // The human-queue count is the sum of four server-provided buckets, which
      // is arithmetic on `derived`, not a re-count of the array.
      expect(screen.getByTestId('weavedoc-open-count-humanQueue')).toHaveTextContent('4');
      expect(screen.getByTestId('weavedoc-open-count-delta')).toHaveTextContent('2');
      // Narrow on purpose: unrecognized records and weak signals are separated
      // in the body instead of being folded into the headline number.
      expect(screen.getByTestId('weavedoc-open-count-questions')).toHaveTextContent('2');
      expect(screen.getByTestId('weavedoc-open-count-gaps')).toHaveTextContent('1');
    });

    it('keeps a zero-count section on screen', () => {
      renderCard({
        gaps: [],
        openItems: { ...BASE.openItems, gaps: 0, gapsLowConf: 0, gapsMalformed: 0 },
      });

      expect(screen.getByTestId('weavedoc-open-count-gaps')).toHaveTextContent('0');
      expect(within(openSection('gaps')).getByTestId('weavedoc-gaps-empty')).toBeInTheDocument();
    });

    it('drops the delta axis for a one-pass (WeaveDoc 0.9.0+) runtime, which has no review step', () => {
      // What the server sends for such a mine: no unconfirmed blocks, and the reason why.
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

    it('opens the conflict section by default and leaves the rest collapsed', () => {
      renderCard();

      expect(screen.getByTestId('weavedoc-open-body-conflicts')).toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-open-body-delta')).not.toBeInTheDocument();
      expect(screen.queryByTestId('weavedoc-open-body-gaps')).not.toBeInTheDocument();
    });

    it('leaves every section collapsed when no conflict blocks shipping', () => {
      renderCard({ machineState: { conflicts: [] }, openItems: { ...BASE.openItems, conflicts: 0 } });

      expect(screen.queryByTestId('weavedoc-open-body-conflicts')).not.toBeInTheDocument();
    });
  });

  describe('conflicts (fail-closed)', () => {
    it('shows the count as unknown and renders NOTHING beside the notice', () => {
      renderCard({
        machineState: { conflictsState: 'unknown', conflicts: [] },
        openItems: { ...BASE.openItems, conflicts: null },
      });

      expect(screen.getByTestId('weavedoc-open-count-conflicts')).toHaveTextContent('?');
      const body = screen.getByTestId('weavedoc-open-body-conflicts');
      const notice = within(body).getByTestId('weavedoc-conflicts-unknown');
      expect(notice).toHaveTextContent('확인할 수 없습니다');
      // Unknown is not zero: the notice is the ONLY thing in the body — no empty
      // state, no entry list, no count line beside it.
      expect(body.children).toHaveLength(1);
      expect(within(body).queryByTestId('weavedoc-conflicts-empty')).not.toBeInTheDocument();
      expect(within(body).queryByTestId('weavedoc-conflict-c002')).not.toBeInTheDocument();
      expect(screen.queryByText('열린 충돌이 없습니다')).not.toBeInTheDocument();
    });

    it('hands over the conflicts.json link from inside the unknown notice', () => {
      renderCard({
        machineState: { conflictsState: 'unknown', conflicts: [] },
        openItems: { ...BASE.openItems, conflicts: null },
      });

      // The one screen that says the file could not be read is where the reader
      // most wants to open it (ISSUE-126). Nested INSIDE the notice, so the
      // single-child guard above still measures what it was written to measure.
      const notice = screen.getByTestId('weavedoc-conflicts-unknown');
      fireEvent.click(within(notice).getByTestId('weavedoc-open-file-conflicts'));

      expect(mockRequestFileNavigation).toHaveBeenCalledWith(
        'test-slug',
        '.weavedoc-state/conflicts.json',
      );
    });

    it('says a person rules and never picks a candidate itself', () => {
      renderCard();

      const entry = screen.getByTestId('weavedoc-conflict-c002');
      expect(entry).toHaveTextContent('c002');
      expect(entry).toHaveTextContent('생성 2026-07-30');
      expect(entry).toHaveTextContent('사람이 정할 것 — 기계는 고르지 않습니다');
      expect(entry).toHaveTextContent('두 자료가 데뷔 연도를 다르게 적었습니다');
    });

    it('marks empty targets as undecided rather than as no target', () => {
      renderCard();

      expect(screen.getByTestId('weavedoc-conflict-undecided-c002')).toHaveTextContent('미판정');
    });

    it('opens a target that joins a truth card and prints one that does not', () => {
      renderCard({ machineState: { conflicts: [makeWeavedocConflict('c003', { targets: ['t042', 't999'] })] } });

      const entry = screen.getByTestId('weavedoc-conflict-c003');
      fireEvent.click(within(entry).getByText('t042'));
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'truths/t042.md');

      // A join miss keeps the id: it is still the honest thing to show.
      expect(within(entry).getByText('t999')).toBeInTheDocument();
      expect(within(entry).getByText('t999').tagName).toBe('SPAN');
    });

    it('joins a candidate source to its material and keeps a dangling id as-is', () => {
      renderCard();

      expect(screen.getByTestId('weavedoc-candidate-c002-0')).toHaveTextContent(
        'm034 · Complete Bible v5.0',
      );
      expect(screen.getByTestId('weavedoc-candidate-c002-1')).toHaveTextContent('m999');
    });

    it('renders the candidate quote as bytes, newlines and all', () => {
      renderCard();

      const quote = screen.getByTestId('weavedoc-candidate-quote-c002-0');
      expect(quote.textContent).toBe(QUOTE);
      expect(quote.className).toContain('whitespace-pre-wrap');
    });
  });

  describe('human queue', () => {
    it('splits the four ownership groups and never merges them', () => {
      renderCard();
      const body = openSection('humanQueue');

      expect(within(body).getByTestId('weavedoc-hq-userOnly')).toHaveTextContent('세하 나이');
      expect(within(body).getByTestId('weavedoc-hq-recommended')).toHaveTextContent('레퍼런스 대조');
      expect(within(body).getByTestId('weavedoc-hq-machine')).toHaveTextContent('digest 재계산');
      expect(within(body).getByTestId('weavedoc-hq-untagged')).toHaveTextContent('태그 없는 항목');
      // Ruled entries are closed and belong to verify.md, not to this queue.
      expect(body).not.toHaveTextContent('이미 판정함');
    });

    it('labels an undeclared state word the way the bundled status does (RU-04.1 #23)', () => {
      renderCard({
        verify: {
          status: 'escalated',
          round: 3,
          humanQueue: [
            { state: 'resolved', ownership: 'user-only', text: '- [resolved] [user-only] 끝난 듯한 항목', untagged: true, undeclaredState: true },
            { state: 'open', text: '- [open] 소유권 없는 항목', untagged: true },
          ],
        },
        humanQueueOpen: { userOnly: 0, recommended: 0, machine: 0, untagged: 2 },
      });
      const body = openSection('humanQueue');

      expect(within(body).getByTestId('weavedoc-hq-untagged')).toHaveTextContent('끝난 듯한 항목');
      expect(within(body).getByTestId('weavedoc-hq-undeclared-untagged-0')).toHaveTextContent(
        '선언되지 않은 상태 단어',
      );
      expect(within(body).queryByTestId('weavedoc-hq-undeclared-untagged-1')).not.toBeInTheDocument();
    });

    it("prints verify.md's own state so an empty queue never reads as all clear", () => {
      renderCard();
      const body = openSection('humanQueue');

      const state = within(body).getByTestId('weavedoc-verify-state');
      expect(state).toHaveTextContent('escalated');
      expect(state).toHaveTextContent('round 3');
      expect(state).toHaveTextContent('연속 통과 0');
    });

    it('shows the empty state without counting the ruled entries', () => {
      renderCard({
        verify: { status: 'escalated', round: 3, humanQueue: HUMAN_QUEUE.filter((e) => e.state === 'ruled') },
        humanQueueOpen: { userOnly: 0, recommended: 0, machine: 0, untagged: 0 },
      });
      const body = openSection('humanQueue');

      expect(within(body).getByTestId('weavedoc-hq-empty')).toHaveTextContent(
        '열린 항목이 없습니다',
      );
      expect(body).toHaveTextContent('escalated');
    });
  });

  describe('unconfirmed delta', () => {
    it('draws the boundary at the last dated confirmation and lists every block', () => {
      renderCard();
      const body = openSection('delta');

      expect(within(body).getByTestId('weavedoc-delta-boundary')).toHaveTextContent(
        '마지막 확인 2026-07-29 이후',
      );
      expect(within(body).getByTestId('weavedoc-delta-block-0')).toHaveTextContent(
        '2026-08-01 세하 설정 보강',
      );
      expect(within(body).getByTestId('weavedoc-delta-block-1')).toHaveTextContent(
        '추가 2 · 수정 0 · 삭제 1',
      );
    });

    it('expands a block into its counted bullets, verbatim', () => {
      renderCard();
      const body = openSection('delta');

      // Collapsed by default — forty blocks open at once would bury the list.
      expect(within(body).queryByTestId('weavedoc-delta-block-body-0')).not.toBeInTheDocument();

      const row = within(body).getByTestId('weavedoc-delta-block-0');
      fireEvent.click(row);
      expect(row).toHaveAttribute('aria-expanded', 'true');

      const blockBody = within(body).getByTestId('weavedoc-delta-block-body-0');
      // The counted bullets, in file order, with their kind as a chip — the
      // list length can never disagree with the header counts (3+1).
      expect(within(blockBody).getAllByRole('listitem')).toHaveLength(4);
      expect(blockBody).toHaveTextContent('t212 [derived] 학년은 고1로 환산');
      expect(blockBody).toHaveTextContent('t027 (재접지 — m013 정정 반영)');
      expect(within(blockBody).getAllByText('added')).toHaveLength(3);
      expect(within(blockBody).getByText('edited')).toBeInTheDocument();

      // Reading is in-place; recording is not — expanding launches nothing.
      expect(startSessionWithPrompt).not.toHaveBeenCalled();

      fireEvent.click(row);
      expect(within(body).queryByTestId('weavedoc-delta-block-body-0')).not.toBeInTheDocument();
    });

    it('keeps a heading-only block as a plain row instead of a button onto nothing', () => {
      renderCard({
        unconfirmedBlocks: [
          { date: '2026-08-09', heading: '2026-08-09 map', added: 0, edited: 0, removed: 0, entries: [] },
        ],
        openItems: { ...BASE.openItems, unconfirmedDeltaBlocks: 1 },
      });
      const body = openSection('delta');

      expect(within(body).getByTestId('weavedoc-delta-block-0').tagName).toBe('DIV');
    });

    it('says so plainly when the changelog carries no confirmation at all', () => {
      renderCard({ lastConfirmed: null });

      expect(within(openSection('delta')).getByTestId('weavedoc-delta-boundary')).toHaveTextContent(
        '확인된 적 없음',
      );
    });
  });

  describe('questions', () => {
    it('lists what waits, warns about unreadable records and folds the answered away', () => {
      renderCard();
      const body = openSection('questions');

      expect(body).toHaveTextContent('데뷔 시점은?');
      expect(body).toHaveTextContent('리더는 세하로?');
      // Not a pending ruling — a format failure, kept out of the waiting count.
      expect(within(body).getByTestId('weavedoc-questions-unrecognized')).toHaveTextContent(
        '기계가 못 읽은 기록 1건',
      );
      expect(within(body).queryByTestId('weavedoc-questions-answered')).not.toBeInTheDocument();

      fireEvent.click(within(body).getByTestId('weavedoc-questions-answered-toggle'));
      expect(within(body).getByTestId('weavedoc-questions-answered')).toHaveTextContent(
        '멤버는 5명',
      );
    });
  });

  describe('gaps', () => {
    it('separates open, weak-signal, unreadable and accepted', () => {
      renderCard();
      const body = openSection('gaps');

      expect(body).toHaveTextContent('연표 미확정');
      expect(within(body).getByTestId('weavedoc-gaps-low-conf')).toHaveTextContent('서술 불균형');
      expect(within(body).getByTestId('weavedoc-gaps-malformed')).toHaveTextContent(
        '기계가 못 읽은 기록 1건',
      );

      expect(within(body).queryByTestId('weavedoc-gaps-accepted')).not.toBeInTheDocument();
      fireEvent.click(within(body).getByTestId('weavedoc-gaps-accepted-toggle'));
      expect(within(body).getByTestId('weavedoc-gaps-accepted')).toHaveTextContent('의도적 공백');
    });
  });

  describe('ledger links', () => {
    it('opens all six named artifacts at their contract paths', () => {
      renderCard();

      fireEvent.click(screen.getByTestId('weavedoc-open-file-conflicts'));
      openSection('humanQueue');
      fireEvent.click(screen.getByTestId('weavedoc-open-file-verify'));
      fireEvent.click(screen.getByTestId('weavedoc-open-file-verify-ledger'));
      openSection('delta');
      fireEvent.click(screen.getByTestId('weavedoc-open-file-changelog'));
      openSection('questions');
      fireEvent.click(screen.getByTestId('weavedoc-open-file-questions'));
      openSection('gaps');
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

  describe('dispositions (ISSUE-131)', () => {
    it('offers all five conflict rulings — two on the candidate, three on the entry', () => {
      renderCard();

      // The candidate-scoped pair sits inside the candidate it would name, so
      // the reader never has to say afterwards which side they meant.
      const candidate = screen.getByTestId('weavedoc-candidate-c002-0');
      expect(within(candidate).getByTestId('weavedoc-conflict-ruling-adopt-c002-0')).toBeInTheDocument();
      expect(
        within(candidate).getByTestId('weavedoc-conflict-ruling-sameFact-c002-0'),
      ).toBeInTheDocument();

      const entryRulings = screen.getByTestId('weavedoc-conflict-rulings-c002');
      expect(within(entryRulings).getByTestId('weavedoc-conflict-ruling-keep-c002')).toBeInTheDocument();
      expect(within(entryRulings).getByTestId('weavedoc-conflict-ruling-split-c002')).toBeInTheDocument();
      expect(
        within(entryRulings).getByTestId('weavedoc-conflict-ruling-rejectAll-c002'),
      ).toBeInTheDocument();
    });

    it('sends a candidate ruling naming both the entry and the winning material', () => {
      renderCard();
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-adopt-c002-0'));

      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc map');
      expect(prompt).toContain('c002');
      // The skill matches on its own ruling vocabulary — a reworded label here
      // would read to it as no ruling at all.
      expect(prompt).toContain('새값 채택 (adopt a candidate)');
      expect(prompt).toContain('m034');
      expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-session-id');
    });

    it('threads the dashboard engine override into every disposition dispatch', () => {
      render(
        <WeavedocOpenItemsCard
          data={makeWeavedocStatus(BASE)}
          projectSlug="test-slug"
          engine="codex"
        />,
      );
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-adopt-c002-0'));

      expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].engine).toBe('codex');
    });

    it('sends an entry ruling with no candidate attached', () => {
      renderCard();
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-rejectAll-c002'));

      const prompt = sentPrompt();
      expect(prompt).toContain('전부 기각 (reject all)');
      expect(prompt).not.toContain('m034');
    });

    it('rules on one human-queue entry at a time, carrying that entry verbatim', () => {
      renderCard();
      const body = openSection('humanQueue');
      fireEvent.click(within(body).getByTestId('weavedoc-hq-rule-userOnly-0'));

      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc verify');
      expect(prompt).toContain('[open] [user-only] 세하 나이');
    });

    it('offers both delta confirmations and neither as the quick path', () => {
      renderCard();
      const body = openSection('delta');

      fireEvent.click(within(body).getByTestId('weavedoc-delta-confirm-blanket'));
      expect(sentPrompt()).toContain('weavedoc verify');

      vi.mocked(startSessionWithPrompt).mockClear();
      fireEvent.click(within(body).getByTestId('weavedoc-delta-confirm-itemized'));
      expect(sentPrompt()).toContain('one block at a time');
    });

    it('hides the delta confirmations when there is nothing unconfirmed', () => {
      renderCard({ unconfirmedBlocks: [], openItems: { ...BASE.openItems, unconfirmedDeltaBlocks: 0 } });

      expect(
        within(openSection('delta')).queryByTestId('weavedoc-delta-actions'),
      ).not.toBeInTheDocument();
    });

    it('composes the answer beside the question and carries both into the session', () => {
      renderCard();
      const body = openSection('questions');

      // Reading on one screen and answering on another means answering from memory.
      fireEvent.click(within(body).getByTestId('weavedoc-question-answer-0'));
      fireEvent.change(within(body).getByTestId('weavedoc-question-answer-input-0'), {
        target: { value: '2019년 11월' },
      });
      fireEvent.click(within(body).getByTestId('weavedoc-question-answer-send-0'));

      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc gather');
      expect(prompt).toContain('[open] 데뷔 시점은?');
      expect(prompt).toContain('2019년 11월');
    });

    it('closes the answer box on cancel without sending anything', () => {
      renderCard();
      const body = openSection('questions');

      fireEvent.click(within(body).getByTestId('weavedoc-question-answer-0'));
      fireEvent.click(within(body).getByTestId('weavedoc-question-answer-cancel-0'));

      expect(
        within(body).queryByTestId('weavedoc-question-answer-input-0'),
      ).not.toBeInTheDocument();
      expect(startSessionWithPrompt).not.toHaveBeenCalled();
    });

    it('names WHICH candidate won when one material supplies two of them (RU-04.2.2 v2 #6)', () => {
      renderCard({
        machineState: {
          conflicts: [
            makeWeavedocConflict('c009', {
              candidates: [
                { claim: '출시는 6월', source: 'm001', location: '§1' },
                { claim: '출시는 7월', source: 'm001', location: '§4' },
              ],
            }),
          ],
        },
      });

      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-adopt-c009-0'));
      const first = sentPrompt();
      vi.mocked(startSessionWithPrompt).mockClear();
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-adopt-c009-1'));
      const second = sentPrompt();

      expect(first).toContain('출시는 6월');
      expect(second).toContain('출시는 7월');
      expect(first).not.toBe(second);
    });

    it("points a verify.md ruling at the mine's configured truths directory (RU-04.2.2 v2 #9)", () => {
      const data = makeWeavedocStatus(BASE);
      data.config.paths.truths = 'facts';
      render(<WeavedocOpenItemsCard data={data} projectSlug="test-slug" />);
      const body = openSection('humanQueue');
      fireEvent.click(within(body).getByTestId('weavedoc-hq-rule-userOnly-0'));

      const prompt = sentPrompt();
      expect(prompt).toContain('facts/verify.md');
      expect(prompt).not.toContain('truths/verify.md');
    });

    it('keeps the answer on its question when a refetch drops an earlier one (RU-04.2.2 v2 #3)', () => {
      const q = (text: string): WeavedocQuestion => ({ status: 'open', text, waiting: true, unrecognized: false });
      const [q1, q2, q3] = [q('[open] Q1 첫 질문'), q('[open] Q2 둘째 질문'), q('[open] Q3 셋째 질문')];
      const view = render(
        <WeavedocOpenItemsCard data={makeWeavedocStatus({ ...BASE, questions: [q1, q2, q3] })} projectSlug="test-slug" />,
      );
      const body = openSection('questions');
      fireEvent.click(within(body).getByTestId('weavedoc-question-answer-1'));
      fireEvent.change(within(body).getByTestId('weavedoc-question-answer-input-1'), {
        target: { value: 'Q2 에 대한 답' },
      });

      // Another session closed Q1; the status refetch shifts every position.
      view.rerender(
        <WeavedocOpenItemsCard data={makeWeavedocStatus({ ...BASE, questions: [q2, q3] })} projectSlug="test-slug" />,
      );
      const after = screen.getByTestId('weavedoc-open-body-questions');
      expect(within(after).getByTestId('weavedoc-question-answer-input-0')).toHaveValue('Q2 에 대한 답');
      expect(within(after).queryByTestId('weavedoc-question-answer-input-1')).not.toBeInTheDocument();
      fireEvent.click(within(after).getByTestId('weavedoc-question-answer-send-0'));

      const prompt = sentPrompt();
      expect(prompt).toContain('Q2 둘째 질문');
      expect(prompt).not.toContain('Q3 셋째 질문');
    });

    it('does not send an empty or blank answer (RU-04.2.2 v2 #10)', () => {
      renderCard();
      const body = openSection('questions');
      fireEvent.click(within(body).getByTestId('weavedoc-question-answer-0'));

      const send = within(body).getByTestId('weavedoc-question-answer-send-0');
      expect(send).toBeDisabled();
      fireEvent.change(within(body).getByTestId('weavedoc-question-answer-input-0'), {
        target: { value: '   \n ' },
      });
      expect(send).toBeDisabled();
      fireEvent.click(send);
      expect(startSessionWithPrompt).not.toHaveBeenCalled();
    });

    it('offers fill and accept on headline gaps and on weak signals alike', () => {
      renderCard();
      const body = openSection('gaps');

      // conf: low says how sure the DETECTOR is, not which dispositions are legal.
      expect(within(body).getByTestId('weavedoc-gap-low-0-fill')).toBeInTheDocument();
      expect(within(body).getByTestId('weavedoc-gap-low-0-accept')).toBeInTheDocument();

      fireEvent.click(within(body).getByTestId('weavedoc-gap-0-accept'));
      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc gaps');
      expect(prompt).toContain('[declared] 연표 미확정');
      expect(prompt).toContain('Accept');
    });
  });

  describe('focus jump', () => {
    it('expands the requested section and scrolls the card into view', () => {
      const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
      const { rerender } = renderCard({}, null);
      expect(screen.queryByTestId('weavedoc-open-body-questions')).not.toBeInTheDocument();
      scrollSpy.mockClear();

      rerender(
        <WeavedocOpenItemsCard
          data={makeWeavedocStatus(BASE)}
          projectSlug="test-slug"
          focus={{ section: 'questions', nonce: 1 }}
        />,
      );

      expect(screen.getByTestId('weavedoc-open-body-questions')).toBeInTheDocument();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      scrollSpy.mockRestore();
    });

    it('leaves the sections the reader already opened alone', () => {
      const { rerender } = renderCard({}, null);
      fireEvent.click(screen.getByTestId('weavedoc-open-toggle-delta'));

      rerender(
        <WeavedocOpenItemsCard
          data={makeWeavedocStatus(BASE)}
          projectSlug="test-slug"
          focus={{ section: 'gaps', nonce: 1 }}
        />,
      );

      expect(screen.getByTestId('weavedoc-open-body-gaps')).toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-open-body-delta')).toBeInTheDocument();
    });
  });
});
