/**
 * WeavedocHumanTurnCard Tests
 * [Source: Story 45.2 - Task 3.5; Story 45.4 - Task 5.5; ISSUE-131]
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { WeavedocHumanTurnCard } from '../WeavedocHumanTurnCard';
import type { WeavedocJumpTarget } from '../../../../utils/weavedocArtifacts';
import {
  makeWeavedocStatus,
  type WeavedocStatusOverrides,
} from '../../../../test-utils/weavedocFixtures';

const renderCard = (
  overrides: WeavedocStatusOverrides = {},
  onJump?: (target: WeavedocJumpTarget) => void,
) => render(<WeavedocHumanTurnCard data={makeWeavedocStatus(overrides)} onJump={onJump} />);

describe('WeavedocHumanTurnCard', () => {
  it('omits the notice when nothing is waiting on the human', () => {
    const { container } = renderCard({ openItems: { conflicts: 0 } });
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('weavedoc-human-conflicts')).not.toBeInTheDocument();
  });

  it('renders every counted item and omits the zero-count ones', () => {
    renderCard({
      counts: { fullText: 34 },
      openItems: {
        conflicts: 3,
        questions: 2,
        gaps: 5,
        staleDocuments: 1,
        unconfirmedDeltaBlocks: 40,
      },
      humanQueueOpen: { userOnly: 2 },
      lastConfirmed: '2026-08-01',
    });

    expect(screen.getByTestId('weavedoc-human-conflicts')).toHaveTextContent('열린 충돌 3건');
    expect(screen.getByTestId('weavedoc-human-delta')).toHaveTextContent('미확인 변경 40블록');
    expect(screen.getByTestId('weavedoc-human-delta')).toHaveTextContent('마지막 확인 2026-08-01');
    expect(screen.getByTestId('weavedoc-human-questions')).toHaveTextContent('열린 질문 2건');
    expect(screen.getByTestId('weavedoc-human-gaps')).toHaveTextContent('열린 갭 5건');
    expect(screen.getByTestId('weavedoc-human-stale')).toHaveTextContent('stale 문서 1건');
    expect(screen.queryByTestId('weavedoc-human-empty')).not.toBeInTheDocument();
  });

  it('renders an unknown conflict count as unknown and never as an empty state', () => {
    renderCard({ openItems: { conflicts: null } });

    expect(screen.getByTestId('weavedoc-human-conflicts')).toHaveTextContent(
      '열린 충돌 — 확인 불가',
    );
    expect(screen.queryByTestId('weavedoc-human-empty')).not.toBeInTheDocument();
  });

  it('keeps the human queue split by ownership instead of a single total', () => {
    // `user-only 2` and `machine 2` say different things about who may rule,
    // so a merged total would destroy the meaning.
    renderCard({
      humanQueueOpen: { userOnly: 2, recommended: 1, machine: 4, untagged: 1 },
    });

    expect(screen.getByTestId('weavedoc-hqUserOnly')).toHaveTextContent('나만 판정 가능 2');
    expect(screen.getByTestId('weavedoc-hqRecommended')).toHaveTextContent('사람 판정 권장 1');
    expect(screen.getByTestId('weavedoc-hqMachine')).toHaveTextContent('기계 판정 가능 4');
    expect(screen.getByTestId('weavedoc-hqUntagged')).toHaveTextContent('소유권 태그 없음 1');
    // No merged "8" anywhere in the row.
    expect(screen.getByTestId('weavedoc-human-hq')).not.toHaveTextContent('8');
  });

  it('omits the zero ownership buckets but keeps the row', () => {
    renderCard({ humanQueueOpen: { machine: 3 } });

    expect(screen.getByTestId('weavedoc-hqMachine')).toHaveTextContent('기계 판정 가능 3');
    expect(screen.queryByTestId('weavedoc-hqUserOnly')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-hqUntagged')).not.toBeInTheDocument();
  });

  it('appends the weak-signal share to the gap row', () => {
    renderCard({ openItems: { gaps: 5, gapsLowConf: 3 } });

    expect(screen.getByTestId('weavedoc-human-gaps')).toHaveTextContent('열린 갭 5건');
    expect(screen.getByTestId('weavedoc-human-gaps')).toHaveTextContent('+3 약한 신호');
  });

  it('says so plainly when the changelog carries no confirmation at all', () => {
    renderCard({ openItems: { unconfirmedDeltaBlocks: 12 }, lastConfirmed: null });

    expect(screen.getByTestId('weavedoc-human-delta')).toHaveTextContent('확인 기록 없음');
  });

  it('is empty when only full-text artifacts remain (ISSUE-131)', () => {
    // Full-text cards are a STATISTIC, not a backlog: nothing is pending on any
    // of them and no ledger drains, so a mine holding 34 of them and nothing
    // else really has nothing waiting on a person. Under a title that says
    // otherwise, that number read as 34 unfinished chores. It lives on the
    // summary card's stat row now.
    renderCard({ counts: { fullText: 34 }, openItems: { conflicts: 0 } });

    expect(screen.queryByTestId('weavedoc-human-fulltext')).not.toBeInTheDocument();
    expect(screen.queryByTestId('weavedoc-human-notice')).not.toBeInTheDocument();
  });

  it('renders no buttons or links when the page hands down no jump', () => {
    renderCard({ counts: { fullText: 2 }, openItems: { conflicts: 1, questions: 1 } });

    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('sends each row to its own destination', () => {
    // Story 45.2 held these back because "a handler now would have nowhere to
    // go"; Story 45.4 built the places they go.
    const onJump = vi.fn();
    renderCard(
      {
        counts: { fullText: 2 },
        openItems: {
          conflicts: 1,
          questions: 1,
          gaps: 2,
          staleDocuments: 1,
          unconfirmedDeltaBlocks: 3,
        },
        humanQueueOpen: { userOnly: 1, machine: 2 },
      },
      onJump,
    );

    expect(screen.getByTestId('weavedoc-human-hq')).not.toBeVisible();
    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    // Six rows, six buttons — the full-text row is gone, and `fullText: 2` in
    // the fixture is what proves it does not come back.
    expect(screen.queryAllByRole('button')).toHaveLength(6);

    const rows: Array<[string, WeavedocJumpTarget]> = [
      ['weavedoc-human-conflicts', 'conflicts'],
      // One button for the whole label: the four ownership numbers describe one
      // group with one destination, not four.
      ['weavedoc-human-hq', 'humanQueue'],
      ['weavedoc-human-delta', 'delta'],
      ['weavedoc-human-questions', 'questions'],
      ['weavedoc-human-gaps', 'gaps'],
      ['weavedoc-human-stale', 'documents'],
    ];
    for (const [testId, target] of rows) {
      onJump.mockClear();
      fireEvent.click(within(screen.getByTestId(testId)).getByRole('button'));
      expect(onJump).toHaveBeenCalledTimes(1);
      expect(onJump).toHaveBeenCalledWith(target);
    }
  });

  it('keeps the unknown-conflict row clickable too', () => {
    const onJump = vi.fn();
    renderCard({ openItems: { conflicts: null } }, onJump);

    fireEvent.click(screen.getByTestId('weavedoc-human-notice').querySelector('summary')!);
    fireEvent.click(within(screen.getByTestId('weavedoc-human-conflicts')).getByRole('button'));
    expect(onJump).toHaveBeenCalledWith('conflicts');
  });
});
