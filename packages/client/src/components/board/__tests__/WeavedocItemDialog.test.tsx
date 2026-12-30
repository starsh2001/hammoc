/**
 * WeavedocItemDialog Tests
 * [Source: Story BS-57 — the dispositions moved here from the open-items card (ISSUE-131)]
 *
 * The cards are built by the shared `weavedocBoardItems` from the dashboard's fixtures, so these
 * tests run the same path the board does. The dispositions are asserted through the PROMPT each
 * button sends: the prompt is the contract with the WeaveDoc skill, and a button wired to the
 * wrong skill or stripped of the item it names looks identical on screen.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BoardItem, WeavedocBoardKind, WeavedocHumanQueueEntry, WeavedocStatus } from '@hammoc/shared';
import { weavedocBoardItems } from '@hammoc/shared';

import { WeavedocItemDialog } from '../WeavedocItemDialog';
import { startSessionWithPrompt } from '../../../utils/startSessionWithPrompt';
import {
  makeWeavedocConflict,
  makeWeavedocMaterial,
  makeWeavedocStatus,
  makeWeavedocTruth,
  type WeavedocStatusOverrides,
} from '../../../test-utils/weavedocFixtures';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ requestFileNavigation: mockRequestFileNavigation }) },
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-session-id'),
}));

/** The single prompt a disposition dispatched — one click per assertion. */
function sentPrompt(): string {
  expect(startSessionWithPrompt).toHaveBeenCalledTimes(1);
  return vi.mocked(startSessionWithPrompt).mock.calls[0][0].prompt;
}

const QUOTE = '첫 줄\n  들여쓴 둘째 줄';

const HUMAN_QUEUE: WeavedocHumanQueueEntry[] = [
  { state: 'open', ownership: 'user-only', text: '[open] [user-only] 세하 나이', untagged: false },
  { state: 'resolved', ownership: 'user-only', text: '- [resolved] [user-only] 끝난 듯한 항목', untagged: true, undeclaredState: true },
];

const BASE: WeavedocStatusOverrides = {
  truths: [makeWeavedocTruth('t042')],
  materials: [makeWeavedocMaterial('m034', { title: 'Complete Bible v5.0' })],
  machineState: {
    conflicts: [
      makeWeavedocConflict('c002', {
        created: '2026-07-30',
        note: '두 자료가 데뷔 연도를 다르게 적었습니다',
        candidates: [
          { claim: '데뷔는 2019년', source: 'm034', location: '§2.1', quote: QUOTE, tags: ['연표'], note: '바이블 본문' },
          { claim: '데뷔는 2020년', source: 'm999' },
        ],
      }),
    ],
  },
  verify: { status: 'escalated', round: 3, humanQueue: HUMAN_QUEUE },
  questions: [{ status: 'open', text: '[open] 데뷔 시점은?', waiting: true, unrecognized: false }],
  gaps: [
    { section: 'open', kind: 'declared', conf: 'high', text: '[declared] 연표 미확정', malformed: false },
    { section: 'open', kind: 'symmetry', conf: 'low', text: '[symmetry] 서술 불균형', malformed: false },
  ],
};

function cards(status: WeavedocStatus): BoardItem[] {
  return weavedocBoardItems(status).items;
}

function card(kind: WeavedocBoardKind, overrides: WeavedocStatusOverrides = {}, index = 0): BoardItem {
  const found = cards(makeWeavedocStatus({ ...BASE, ...overrides })).filter((i) => i.weavedoc?.kind === kind);
  expect(found.length).toBeGreaterThan(index);
  return found[index];
}

function renderDialog(item: BoardItem, engine?: 'claude' | 'codex') {
  const onClose = vi.fn();
  render(<WeavedocItemDialog item={item} projectSlug="test-slug" engine={engine} onClose={onClose} />);
  return onClose;
}

describe('WeavedocItemDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing without an item', () => {
    render(<WeavedocItemDialog item={null} projectSlug="test-slug" onClose={vi.fn()} />);
    expect(screen.queryByTestId('weavedoc-item-dialog')).not.toBeInTheDocument();
  });

  it("opens the item's ledger file and closes", () => {
    const onClose = renderDialog(card('question'));
    fireEvent.click(screen.getByTestId('weavedoc-item-open-ledger'));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'questions.md');
    expect(onClose).toHaveBeenCalled();
  });

  describe('conflict', () => {
    it('says a person rules and never picks a candidate itself', () => {
      renderDialog(card('conflict'));
      const entry = screen.getByTestId('weavedoc-conflict-c002');
      expect(screen.getByTestId('weavedoc-item-dialog')).toHaveTextContent('c002');
      expect(entry).toHaveTextContent('생성 2026-07-30');
      expect(entry).toHaveTextContent('사람이 정할 것 — 기계는 고르지 않습니다');
      expect(entry).toHaveTextContent('두 자료가 데뷔 연도를 다르게 적었습니다');
      expect(screen.getByTestId('weavedoc-conflict-undecided-c002')).toHaveTextContent('미판정');
    });

    it('opens a target that joins a truth card and prints one that does not', () => {
      renderDialog(card('conflict', { machineState: { conflicts: [makeWeavedocConflict('c003', { targets: ['t042', 't999'] })] } }));
      const entry = screen.getByTestId('weavedoc-conflict-c003');
      fireEvent.click(within(entry).getByText('t042'));
      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'truths/t042.md');
      // A join miss keeps the id: it is still the honest thing to show.
      expect(within(entry).getByText('t999').tagName).toBe('SPAN');
    });

    it('joins a candidate source to its material, keeps a dangling id, and renders the quote as bytes', () => {
      renderDialog(card('conflict'));
      expect(screen.getByTestId('weavedoc-candidate-c002-0')).toHaveTextContent('m034 · Complete Bible v5.0');
      expect(screen.getByTestId('weavedoc-candidate-c002-1')).toHaveTextContent('m999');
      const quote = screen.getByTestId('weavedoc-candidate-quote-c002-0');
      expect(quote.textContent).toBe(QUOTE);
      expect(quote.className).toContain('whitespace-pre-wrap');
    });

    it('offers all five rulings — two on the candidate, three on the entry', () => {
      renderDialog(card('conflict'));
      const candidate = screen.getByTestId('weavedoc-candidate-c002-0');
      expect(within(candidate).getByTestId('weavedoc-conflict-ruling-adopt-c002-0')).toBeInTheDocument();
      expect(within(candidate).getByTestId('weavedoc-conflict-ruling-sameFact-c002-0')).toBeInTheDocument();
      const entryRulings = screen.getByTestId('weavedoc-conflict-rulings-c002');
      for (const ruling of ['keep', 'split', 'rejectAll']) {
        expect(within(entryRulings).getByTestId(`weavedoc-conflict-ruling-${ruling}-c002`)).toBeInTheDocument();
      }
    });

    it('sends a candidate ruling naming both the entry and the winning material, on the board engine', () => {
      const onClose = renderDialog(card('conflict'), 'codex');
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-adopt-c002-0'));

      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc map');
      expect(prompt).toContain('c002');
      // The skill matches on its own ruling vocabulary — a reworded label would read as no ruling.
      expect(prompt).toContain('새값 채택 (adopt a candidate)');
      expect(prompt).toContain('m034');
      expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].engine).toBe('codex');
      expect(onClose).toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-session-id');
    });

    it('sends an entry ruling with no candidate attached', () => {
      renderDialog(card('conflict'));
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-rejectAll-c002'));
      const prompt = sentPrompt();
      expect(prompt).toContain('전부 기각 (reject all)');
      expect(prompt).not.toContain('m034');
    });

    it('names WHICH candidate won when one material supplies two of them (RU-04.2.2 v2 #6)', () => {
      const item = card('conflict', {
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
      renderDialog(item);
      fireEvent.click(screen.getByTestId('weavedoc-conflict-ruling-adopt-c009-1'));
      expect(sentPrompt()).toContain('출시는 7월');
    });
  });

  describe('human queue', () => {
    it('shows who may rule and rules on that entry, carried verbatim', () => {
      renderDialog(card('humanQueue'));
      expect(screen.getByTestId('weavedoc-hq-ownership')).toHaveTextContent('나만 판정 가능');
      fireEvent.click(screen.getByTestId('weavedoc-hq-rule'));
      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc verify');
      expect(prompt).toContain('[open] [user-only] 세하 나이');
      expect(prompt).toContain('truths/verify.md');
    });

    it("points a verify.md ruling at the mine's configured truths directory (RU-04.2.2 v2 #9)", () => {
      const status = makeWeavedocStatus(BASE);
      status.config.paths.truths = 'facts';
      renderDialog(cards(status).find((i) => i.weavedoc?.kind === 'humanQueue')!);
      fireEvent.click(screen.getByTestId('weavedoc-hq-rule'));
      const prompt = sentPrompt();
      expect(prompt).toContain('facts/verify.md');
      expect(prompt).not.toContain('truths/verify.md');
    });

    it('labels an undeclared state word the way the bundled status does (RU-04.1 #23)', () => {
      renderDialog(card('humanQueue', {}, 1));
      expect(screen.getByTestId('weavedoc-hq-undeclared')).toHaveTextContent('선언되지 않은 상태 단어');
    });
  });

  describe('question', () => {
    it('composes the answer beside the question and carries both into the session', () => {
      renderDialog(card('question'));
      fireEvent.change(screen.getByTestId('weavedoc-question-answer-input'), { target: { value: '2019년 11월' } });
      fireEvent.click(screen.getByTestId('weavedoc-question-answer-send'));
      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc gather');
      expect(prompt).toContain('[open] 데뷔 시점은?');
      expect(prompt).toContain('2019년 11월');
    });

    it('does not send an empty or blank answer (RU-04.2.2 v2 #10)', () => {
      renderDialog(card('question'));
      const send = screen.getByTestId('weavedoc-question-answer-send');
      expect(send).toBeDisabled();
      fireEvent.change(screen.getByTestId('weavedoc-question-answer-input'), { target: { value: '   \n ' } });
      expect(send).toBeDisabled();
      fireEvent.click(send);
      expect(startSessionWithPrompt).not.toHaveBeenCalled();
    });
  });

  describe('gap', () => {
    it('offers fill and accept, carrying the gap verbatim', () => {
      renderDialog(card('gap'));
      fireEvent.click(screen.getByTestId('weavedoc-gap-accept'));
      const prompt = sentPrompt();
      expect(prompt).toContain('weavedoc gaps');
      expect(prompt).toContain('[declared] 연표 미확정');
      expect(prompt).toContain('Accept');
    });

    it('offers the same pair on a weak signal — conf: low is how sure the detector is', () => {
      renderDialog(card('gap', {}, 1));
      expect(screen.getByTestId('weavedoc-item-dialog')).toHaveTextContent('low');
      fireEvent.click(screen.getByTestId('weavedoc-gap-fill'));
      expect(sentPrompt()).toContain('[symmetry] 서술 불균형');
    });
  });
});
