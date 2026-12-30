/**
 * BoardCard Component Tests
 * [Source: Story 21.2 - Task 12, Story 21.3 - Task 7]
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { BoardCard } from '../BoardCard';
import type { BoardItem } from '@hammoc/shared';

const issueItem: BoardItem = {
  id: 'issue-1',
  type: 'issue',
  title: 'Fix login bug',
  status: 'Open',
  description: 'Login form does not validate email properly',
  severity: 'high',
  issueType: 'bug',
};

const storyItem: BoardItem = {
  id: 'story-21.1',
  type: 'story',
  title: 'Board API Implementation',
  status: 'Done',
  epicNumber: 21,
};

const epicItem: BoardItem = {
  id: 'epic-21',
  type: 'epic',
  title: 'Project Board',
  status: 'In Progress',
  epicNumber: 21,
  storyProgress: { total: 3, done: 1 },
};

describe('BoardCard', () => {
  describe('Type badges', () => {
    it('should render [I] badge for issue type', () => {
      render(<BoardCard item={issueItem} />);
      expect(screen.getByText('[I]')).toBeInTheDocument();
    });

    it('should render [S] badge for story type', () => {
      render(<BoardCard item={storyItem} />);
      expect(screen.getByText('[S]')).toBeInTheDocument();
    });

    it('should render [E] badge for epic type', () => {
      render(<BoardCard item={epicItem} />);
      expect(screen.getByText('[E]')).toBeInTheDocument();
    });
  });

  describe('WeaveDoc card (Story BS-57)', () => {
    it('badges the item kind, names the conflict, and opens on a click', () => {
      const onCardClick = vi.fn();
      const conflict: BoardItem = {
        id: 'weavedoc-conflict:c-001', type: 'weavedoc', title: 'Ships in May | Ships in June', status: 'open',
        weavedoc: { kind: 'conflict', file: '.weavedoc-state/conflicts.json', conflict: { id: 'c-001', targets: [], candidates: [] } as never },
      };
      render(<BoardCard item={conflict} onCardClick={onCardClick} />);

      expect(screen.getByText('[C]')).toBeInTheDocument();
      expect(screen.getByText('c-001')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Ships in May | Ships in June'));
      expect(onCardClick).toHaveBeenCalledWith(conflict);
    });

    it('says the gap kind and a weak signal, and the queue ownership', () => {
      const { rerender } = render(
        <BoardCard item={{ id: 'g', type: 'weavedoc', title: 'Maybe a glossary', status: 'open', weavedoc: { kind: 'gap', file: 'gaps.md', gapKind: 'reference', gapConf: 'low' } }} />,
      );
      expect(screen.getByText('[G]')).toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-card-detail')).toHaveTextContent('reference');
      expect(screen.getByTestId('weavedoc-card-detail')).toHaveTextContent('약한 신호');

      rerender(
        <BoardCard item={{ id: 'h', type: 'weavedoc', title: 'Pick the market', status: 'open', weavedoc: { kind: 'humanQueue', file: 'truths/verify.md', ownership: 'userOnly' } }} />,
      );
      expect(screen.getByText('[H]')).toBeInTheDocument();
      expect(screen.getByTestId('weavedoc-card-detail')).toHaveTextContent('나만 판정 가능');
    });
  });

  describe('Issue card', () => {
    it('should render title and description preview', () => {
      render(<BoardCard item={issueItem} />);
      expect(screen.getByText('Fix login bug')).toBeInTheDocument();
      expect(screen.getByText('Login form does not validate email properly')).toBeInTheDocument();
    });

    it('should render severity badge', () => {
      render(<BoardCard item={issueItem} />);
      expect(screen.getByText('high')).toBeInTheDocument();
    });

    it('should render all severity levels', () => {
      const severities = ['low', 'medium', 'high', 'critical'] as const;
      for (const severity of severities) {
        const { unmount } = render(
          <BoardCard item={{ ...issueItem, severity }} />,
        );
        expect(screen.getByText(severity)).toBeInTheDocument();
        unmount();
      }
    });

    it('should render issue type text', () => {
      render(<BoardCard item={issueItem} />);
      expect(screen.getByText('bug')).toBeInTheDocument();
    });
  });

  describe('Story card', () => {
    it('should render epic number', () => {
      render(<BoardCard item={storyItem} />);
      expect(screen.getByText('Epic #21')).toBeInTheDocument();
    });
  });

  describe('Epic card', () => {
    it('should render story progress bar with text', () => {
      render(<BoardCard item={epicItem} />);
      expect(screen.getByText('1/3')).toBeInTheDocument();
    });

    it('should render progress bar with correct width', () => {
      const { container } = render(<BoardCard item={epicItem} />);
      const progressBar = container.querySelector('.bg-blue-500.rounded-full');
      expect(progressBar).toBeInTheDocument();
      expect((progressBar as HTMLElement).style.width).toBe('33.33333333333333%');
    });

    it('should render 0% progress when total is 0', () => {
      const emptyEpic: BoardItem = {
        ...epicItem,
        storyProgress: { total: 0, done: 0 },
      };
      const { container } = render(<BoardCard item={emptyEpic} />);
      const progressBar = container.querySelector('.bg-blue-500.rounded-full');
      expect((progressBar as HTMLElement).style.width).toBe('0%');
    });
  });

  describe('Status badge', () => {
    it('should render status label on issue card', () => {
      render(<BoardCard item={issueItem} />);
      expect(screen.getByText('Open')).toBeInTheDocument();
    });

    it('should render status label on story card', () => {
      render(<BoardCard item={storyItem} />);
      expect(screen.getByText('Done')).toBeInTheDocument();
    });

    it('should render status label on epic card', () => {
      render(<BoardCard item={epicItem} />);
      expect(screen.getByText('In Progress')).toBeInTheDocument();
    });

    it('should render Blocked status with red badge', () => {
      const blockedStory: BoardItem = {
        id: 'story-blocked',
        type: 'story',
        title: 'Blocked Feature',
        status: 'Blocked',
        epicNumber: 1,
      };
      const { container: _container } = render(<BoardCard item={blockedStory} />);
      const badge = screen.getByText('Blocked');
      expect(badge).toBeInTheDocument();
      expect(badge.className).toContain('bg-red-100');
    });

    it.each([
      ['Blocked — waiting on the owner: alpha checklist (2026-10-05)', 'Blocked'],
      ['Deferred — scope revision first · after Epic 10 (2026-10-06)', 'Deferred'],
    ])('shows only the status name of an annotated Status line %j', (status, label) => {
      render(<BoardCard item={{ ...storyItem, status }} />);
      const badge = screen.getByText(label);
      expect(badge).toHaveAttribute('title', status);
      expect(screen.queryByText(status)).not.toBeInTheDocument();
    });
  });

  describe('Context menu integration', () => {
    it('should render ⋮ button when action callbacks are provided', () => {
      render(
        <BoardCard item={issueItem} onQuickFix={vi.fn()} onEdit={vi.fn()} />,
      );
      expect(screen.getByLabelText('카드 메뉴')).toBeInTheDocument();
    });

    it('should show context menu when ⋮ button is clicked', () => {
      render(
        <BoardCard
          item={issueItem}
          onQuickFix={vi.fn()}
          onPromote={vi.fn()}
          onEdit={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('바로 작업하기')).toBeInTheDocument();
    });

    it('should not render ⋮ button for Done story without callbacks', () => {
      render(<BoardCard item={storyItem} />);
      expect(screen.queryByLabelText('카드 메뉴')).not.toBeInTheDocument();
    });

    it('should not render ⋮ button for Done story even with workflow callback', () => {
      render(<BoardCard item={storyItem} onWorkflowAction={vi.fn()} />);
      expect(screen.queryByLabelText('카드 메뉴')).not.toBeInTheDocument();
    });
  });
});

// Story BS-42: linked GroveSpec node chips + "linked work done"
describe('BoardCard — GroveSpec links', () => {
  const linked: BoardItem = {
    ...issueItem,
    status: 'In Progress',
    linkedGrovespecNodes: ['TASK-1', 'TASK-2', 'TASK-3', 'TASK-4', 'TASK-5'],
  };

  it('shows at most 3 chips and a "+N" overflow', () => {
    render(<BoardCard item={linked} />);
    const chips = screen.getByTestId('grovespec-link-chips');
    expect(chips).toHaveTextContent('TASK-1');
    expect(chips).toHaveTextContent('TASK-3');
    expect(chips).not.toHaveTextContent('TASK-4');
    expect(chips).toHaveTextContent('+2');
  });

  it('renders no chips for an issue without links', () => {
    render(<BoardCard item={issueItem} />);
    expect(screen.queryByTestId('grovespec-link-chips')).not.toBeInTheDocument();
  });

  it('shows "연결 작업 완료" on an In Progress card only when complete', () => {
    const { rerender } = render(
      <BoardCard item={linked} getGrovespecLinks={() => ({ nodes: [], complete: true })} />,
    );
    expect(screen.getByText('연결 작업 완료')).toBeInTheDocument();
    rerender(<BoardCard item={linked} getGrovespecLinks={() => ({ nodes: [], complete: false })} />);
    expect(screen.queryByText('연결 작업 완료')).not.toBeInTheDocument();
    rerender(
      <BoardCard item={{ ...linked, status: 'Open' }} getGrovespecLinks={() => ({ nodes: [], complete: true })} />,
    );
    expect(screen.queryByText('연결 작업 완료')).not.toBeInTheDocument();
  });
});

// Story BS-55: GroveSpec 1.0 work packages and works — read-only cards
describe('BoardCard — GroveSpec packages and works', () => {
  const pkg: BoardItem = {
    id: 'WP-3',
    type: 'package',
    title: 'the totals row',
    status: 'fix',
    filePath: 'docs/packages/WP-3.md',
    storyProgress: { total: 4, done: 1 },
    works: [{ id: 'W1', title: 'Sum', status: 'Done' }],
  };
  const work: BoardItem = { id: 'WP-3/W2', type: 'work', title: 'Round', status: 'In Progress', filePath: 'docs/packages/WP-3.md' };
  const every = {
    onQuickFix: vi.fn(), onPromote: vi.fn(), onEdit: vi.fn(), onClose: vi.fn(), onReopen: vi.fn(), onDelete: vi.fn(),
    onWorkflowAction: vi.fn(), onValidateAndFixAction: vi.fn(), onValidateOnlyAction: vi.fn(), onViewEpicStories: vi.fn(),
    onCreateNextStory: vi.fn(), onRequestQAReview: vi.fn(), onIssueStatusChange: vi.fn(), onCommitAndComplete: vi.fn(),
    onGrovespecIssue: vi.fn(),
  };

  it('a package card shows [P], its id and title, its badge and how many works are done', () => {
    render(<BoardCard item={pkg} />);
    expect(screen.getByText('[P]')).toBeInTheDocument();
    expect(screen.getByText('WP-3')).toBeInTheDocument();
    expect(screen.getByText('the totals row')).toBeInTheDocument();
    expect(screen.getByText('Fixing')).toBeInTheDocument();
    expect(screen.getByText('1/4')).toBeInTheDocument();
  });

  it('a work card shows [W], its package-qualified id and its badge', () => {
    render(<BoardCard item={work} />);
    expect(screen.getByText('[W]')).toBeInTheDocument();
    expect(screen.getByText('WP-3/W2')).toBeInTheDocument();
    expect(screen.getByText('In Progress')).toBeInTheDocument();
  });

  it('neither has a card menu, whatever the board passes; both open on click', () => {
    const onCardClick = vi.fn();
    const { rerender } = render(<BoardCard item={pkg} {...every} onCardClick={onCardClick} />);
    expect(screen.queryByLabelText('카드 메뉴')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('the totals row'));
    expect(onCardClick).toHaveBeenLastCalledWith(pkg);
    rerender(<BoardCard item={work} {...every} onCardClick={onCardClick} />);
    expect(screen.queryByLabelText('카드 메뉴')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Round'));
    expect(onCardClick).toHaveBeenLastCalledWith(work);
    for (const fn of Object.values(every)) expect(fn).not.toHaveBeenCalled();
  });

  it('a planned package reads To Do', () => {
    render(<BoardCard item={{ ...pkg, status: 'planned' }} />);
    expect(screen.getByText('To Do')).toBeInTheDocument();
  });
});
