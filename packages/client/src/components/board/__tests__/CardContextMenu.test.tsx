/**
 * CardContextMenu Component Tests
 * [Source: Story 21.3 - Task 7]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CardContextMenu } from '../CardContextMenu';
import type { BoardItem } from '@hammoc/shared';

const issueItem: BoardItem = {
  id: 'issue-1',
  type: 'issue',
  title: 'Fix login bug',
  status: 'Open',
  description: 'Login form does not validate',
  severity: 'high',
  issueType: 'bug',
};

const issueWithLinkedStory: BoardItem = {
  ...issueItem,
  linkedStory: 'story-21.1',
};

const issueWithLinkedEpic: BoardItem = {
  ...issueItem,
  linkedEpic: 'epic-21',
};

const issueInProgress: BoardItem = {
  ...issueItem,
  status: 'In Progress',
};

const issueReadyForReviewFail: BoardItem = {
  ...issueItem,
  status: 'Ready for Review',
  gateResult: 'FAIL',
};

const issueReadyForReview: BoardItem = {
  ...issueItem,
  status: 'Ready for Review',
};

const issueReadyForDone: BoardItem = {
  ...issueItem,
  status: 'Ready for Done',
};

const storyDraft: BoardItem = {
  id: 'story-21.1',
  type: 'story',
  title: 'Board API',
  status: 'Draft',
  epicNumber: 21,
};

const storyApproved: BoardItem = {
  ...storyDraft,
  status: 'Approved',
};

const storyReadyForReview: BoardItem = {
  ...storyDraft,
  status: 'Ready for Review',
};

const storyReadyForReviewPass: BoardItem = {
  ...storyDraft,
  status: 'Ready for Review',
  gateResult: 'PASS',
};

const storyReadyForReviewFail: BoardItem = {
  ...storyDraft,
  status: 'Ready for Review',
  gateResult: 'FAIL',
};

const storyDone: BoardItem = {
  ...storyDraft,
  status: 'Done',
};

const storyClosed: BoardItem = {
  ...storyDraft,
  status: 'Closed',
};

const epicItem: BoardItem = {
  id: 'epic-21',
  type: 'epic',
  title: 'Project Board',
  status: 'In Progress',
  epicNumber: 21,
  storyProgress: { total: 3, done: 1 },
};

describe('CardContextMenu', () => {
  const mockQuickFix = vi.fn();
  const mockPromote = vi.fn();
  const mockEdit = vi.fn();
  const mockClose = vi.fn();
  const mockWorkflowAction = vi.fn();
  const mockViewEpicStories = vi.fn();
  const mockIssueStatusChange = vi.fn();
  const mockRequestQAReview = vi.fn();

  const allCallbacks = {
    onQuickFix: mockQuickFix,
    onPromote: mockPromote,
    onEdit: mockEdit,
    onClose: mockClose,
    onWorkflowAction: mockWorkflowAction,
    onViewEpicStories: mockViewEpicStories,
    onIssueStatusChange: mockIssueStatusChange,
    onRequestQAReview: mockRequestQAReview,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Issue card menu', () => {
    it('should render 5 menu items for issue card', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));

      expect(screen.getByText('바로 작업하기')).toBeInTheDocument();
      expect(screen.getByText('스토리로 승격')).toBeInTheDocument();
      expect(screen.getByText('에픽으로 승격')).toBeInTheDocument();
      expect(screen.getByText('편집')).toBeInTheDocument();
      expect(screen.getByText('닫기')).toBeInTheDocument();
    });

    it('should disable "스토리로 승격" when linkedStory exists', () => {
      render(<CardContextMenu item={issueWithLinkedStory} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));

      const promoteBtn = screen.getByText('스토리로 승격');
      expect(promoteBtn).toBeDisabled();
      expect(promoteBtn).toHaveAttribute('title', '이미 스토리로 승격됨');
    });

    it('should disable "에픽으로 승격" when linkedEpic exists', () => {
      render(<CardContextMenu item={issueWithLinkedEpic} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));

      const promoteBtn = screen.getByText('에픽으로 승격');
      expect(promoteBtn).toBeDisabled();
      expect(promoteBtn).toHaveAttribute('title', '이미 에픽으로 승격됨');
    });

    it('should call onQuickFix when "바로 작업하기" is clicked', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('바로 작업하기'));

      expect(mockQuickFix).toHaveBeenCalledWith(issueItem);
    });

    it('should call onPromote with "story" when "스토리로 승격" is clicked', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('스토리로 승격'));

      expect(mockPromote).toHaveBeenCalledWith(issueItem, 'story');
    });

    it('should call onPromote with "epic" when "에픽으로 승격" is clicked', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('에픽으로 승격'));

      expect(mockPromote).toHaveBeenCalledWith(issueItem, 'epic');
    });

    it('should call onEdit when "편집" is clicked', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('편집'));

      expect(mockEdit).toHaveBeenCalledWith(issueItem);
    });

    it('should call onClose when "닫기" is clicked', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('닫기'));

      expect(mockClose).toHaveBeenCalledWith(issueItem);
    });

    it('should render "개발 이어가기" for In Progress issue', () => {
      render(<CardContextMenu item={issueInProgress} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('개발 이어가기')).toBeInTheDocument();
    });

    it('should call onWorkflowAction when "개발 이어가기" is clicked', () => {
      render(<CardContextMenu item={issueInProgress} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('개발 이어가기'));
      expect(mockWorkflowAction).toHaveBeenCalledWith(issueInProgress);
    });

    it('should not render menu for Ready for Review issue (no gate)', () => {
      const { container } = render(<CardContextMenu item={issueReadyForReview} {...allCallbacks} />);
      // No menu items for issue in ready-for-review state — component returns null
      expect(container.innerHTML).toBe('');
    });

    it('should render "이슈 완료" for Ready for Done issue', () => {
      render(<CardContextMenu item={issueReadyForDone} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('이슈 완료')).toBeInTheDocument();
    });

    it('should call onIssueStatusChange with Done when "이슈 완료" is clicked for Ready for Done issue', () => {
      render(<CardContextMenu item={issueReadyForDone} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('이슈 완료'));
      expect(mockIssueStatusChange).toHaveBeenCalledWith(issueReadyForDone, 'Done');
    });

    it('should not render menu for Ready for Review with FAIL gate issue', () => {
      const { container } = render(<CardContextMenu item={issueReadyForReviewFail} {...allCallbacks} />);
      // No menu items for issue in qa-failed state — component returns null
      expect(container.innerHTML).toBe('');
    });

  });

  describe('Story card menu', () => {
    it('should render "스토리 검증" for Draft status', () => {
      render(<CardContextMenu item={storyDraft} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('스토리 검증')).toBeInTheDocument();
    });

    it('should render "개발 시작" for Approved status', () => {
      render(<CardContextMenu item={storyApproved} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('개발 시작')).toBeInTheDocument();
    });

    it('should render "QA 리뷰 요청" for Ready for Review status (no gate)', () => {
      render(<CardContextMenu item={storyReadyForReview} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('QA 리뷰 요청')).toBeInTheDocument();
    });

    it('should render "스토리 완료" for Ready for Review status with PASS gate', () => {
      render(<CardContextMenu item={storyReadyForReviewPass} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('스토리 완료')).toBeInTheDocument();
    });

    it('should render "QA 반영" for Ready for Review status with FAIL gate', () => {
      render(<CardContextMenu item={storyReadyForReviewFail} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('QA 반영')).toBeInTheDocument();
    });

    it('should render "QA 재요청" for Ready for Review status with PASS gate when onRequestQAReview provided', () => {
      const mockRequestQA = vi.fn();
      render(<CardContextMenu item={storyReadyForReviewPass} {...allCallbacks} onRequestQAReview={mockRequestQA} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('스토리 완료')).toBeInTheDocument();
      expect(screen.getByText('QA 재요청')).toBeInTheDocument();
    });

    it('should call onRequestQAReview when "QA 재요청" is clicked', () => {
      const mockRequestQA = vi.fn();
      render(<CardContextMenu item={storyReadyForReviewPass} {...allCallbacks} onRequestQAReview={mockRequestQA} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('QA 재요청'));
      expect(mockRequestQA).toHaveBeenCalledWith(storyReadyForReviewPass);
    });

    it('should not render "QA 재요청" for Ready for Review status without gate result', () => {
      const mockRequestQA = vi.fn();
      render(<CardContextMenu item={storyReadyForReview} {...allCallbacks} onRequestQAReview={mockRequestQA} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.queryByText('QA 재요청')).not.toBeInTheDocument();
    });

    it('should call onWorkflowAction when workflow action is clicked', () => {
      render(<CardContextMenu item={storyDraft} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('스토리 검증'));
      expect(mockWorkflowAction).toHaveBeenCalledWith(storyDraft);
    });

    it('should not render menu button for Done story', () => {
      const { container } = render(<CardContextMenu item={storyDone} {...allCallbacks} />);
      expect(container.innerHTML).toBe('');
    });

    it('should not render menu button for Closed story', () => {
      const { container } = render(<CardContextMenu item={storyClosed} {...allCallbacks} />);
      expect(container.innerHTML).toBe('');
    });
  });

  describe('Epic card menu', () => {
    it('should render "하위 스토리 보기" for epic card', () => {
      render(<CardContextMenu item={epicItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('하위 스토리 보기')).toBeInTheDocument();
    });

    it('should call onViewEpicStories when clicked', () => {
      render(<CardContextMenu item={epicItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      fireEvent.click(screen.getByText('하위 스토리 보기'));
      expect(mockViewEpicStories).toHaveBeenCalledWith(epicItem);
    });
  });

  describe('Menu behavior', () => {
    it('should close menu on outside click', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('바로 작업하기')).toBeInTheDocument();

      fireEvent.mouseDown(document.body);
      expect(screen.queryByText('바로 작업하기')).not.toBeInTheDocument();
    });

    it('should close menu on Escape key', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));
      expect(screen.getByText('바로 작업하기')).toBeInTheDocument();

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByText('바로 작업하기')).not.toBeInTheDocument();
    });

    it('should navigate menu items with ArrowDown and ArrowUp', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));

      // ArrowDown should focus first item
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      const firstItem = screen.getByText('바로 작업하기');
      expect(firstItem.className).toContain('bg-gray-100');

      // ArrowDown again should focus second item
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      const secondItem = screen.getByText('스토리로 승격');
      expect(secondItem.className).toContain('bg-gray-100');

      // ArrowUp should go back to first item
      fireEvent.keyDown(document, { key: 'ArrowUp' });
      expect(firstItem.className).toContain('bg-gray-100');
    });

    it('should select focused item with Enter', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      fireEvent.click(screen.getByLabelText('카드 메뉴'));

      fireEvent.keyDown(document, { key: 'ArrowDown' });
      fireEvent.keyDown(document, { key: 'Enter' });
      expect(mockQuickFix).toHaveBeenCalledWith(issueItem);
    });

    it('should toggle menu on button click', () => {
      render(<CardContextMenu item={issueItem} {...allCallbacks} />);
      const button = screen.getByLabelText('카드 메뉴');

      fireEvent.click(button);
      expect(screen.getByText('바로 작업하기')).toBeInTheDocument();

      fireEvent.click(button);
      expect(screen.queryByText('바로 작업하기')).not.toBeInTheDocument();
    });
  });
});

// Story BS-36: the engine comes from the board's run-engine selector, so the
// menu carries no "(Codex)" variants (Story 41.5's variants were removed).
describe('CardContextMenu — no engine variants', () => {
  const mockQuickFix = vi.fn();
  const mockWorkflowAction = vi.fn();
  const mockPromote = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Open issue: one Quick Action and no "(Codex)" items', () => {
    render(
      <CardContextMenu
        item={issueItem}
        onQuickFix={mockQuickFix}
        onWorkflowAction={mockWorkflowAction}
        onPromote={mockPromote}
      />
    );
    fireEvent.click(screen.getByLabelText('카드 메뉴'));

    expect(screen.getAllByText('바로 작업하기')).toHaveLength(1);
    expect(screen.queryByText(/\(Codex\)/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('바로 작업하기'));
    expect(mockQuickFix).toHaveBeenCalledWith(issueItem);
  });

  it('In Progress issue: one Resume Development and no "(Codex)" items', () => {
    render(
      <CardContextMenu
        item={issueInProgress}
        onQuickFix={mockQuickFix}
        onWorkflowAction={mockWorkflowAction}
      />
    );
    fireEvent.click(screen.getByLabelText('카드 메뉴'));

    expect(screen.queryByText(/\(Codex\)/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('개발 이어가기'));
    expect(mockWorkflowAction).toHaveBeenCalledWith(issueInProgress);
  });
});

// Story BS-42: GroveSpec entry / resume / complete matrix
describe('CardContextMenu — GroveSpec issue link', () => {
  const onGrovespecIssue = vi.fn();
  const onWorkflowAction = vi.fn();
  const onIssueStatusChange = vi.fn();
  const linked: BoardItem = { ...issueInProgress, linkedGrovespecNodes: ['TASK-2'] };
  const done = { nodes: [], complete: true };
  const notDone = { nodes: [], complete: false };

  const open = (item: BoardItem, props: Record<string, unknown> = {}) => {
    render(
      <CardContextMenu
        item={item}
        onQuickFix={vi.fn()}
        onWorkflowAction={onWorkflowAction}
        onIssueStatusChange={onIssueStatusChange}
        {...props}
      />,
    );
    fireEvent.click(screen.getByLabelText('카드 메뉴'));
  };
  const labels = () => screen.getAllByRole('menuitem').map((el) => el.textContent);

  beforeEach(() => vi.clearAllMocks());

  it('Open issue: entry shown only when the callback is given (GroveSpec projects)', () => {
    open(issueItem, { onGrovespecIssue });
    fireEvent.click(screen.getByText('GroveSpec 작업으로 진행'));
    expect(onGrovespecIssue).toHaveBeenCalledWith(issueItem);
  });

  it('Open issue without the callback (non-GroveSpec) has no entry', () => {
    open(issueItem);
    expect(screen.queryByText('GroveSpec 작업으로 진행')).not.toBeInTheDocument();
    expect(screen.getByText('바로 작업하기')).toBeInTheDocument();
  });

  it('In Progress, unlinked: resume plus the GroveSpec entry again', () => {
    open(issueInProgress, { onGrovespecIssue });
    expect(labels()).toEqual(['개발 이어가기', 'GroveSpec 작업으로 진행']);
  });

  it('In Progress, linked, not complete: resume only', () => {
    open(linked, { onGrovespecIssue, linkStatus: notDone });
    expect(labels()).toEqual(['개발 이어가기']);
  });

  it('In Progress, linked, complete: resume plus a manual "Complete Issue"', () => {
    open(linked, { onGrovespecIssue, linkStatus: done });
    expect(labels()).toEqual(['개발 이어가기', '이슈 완료']);
    fireEvent.click(screen.getByText('이슈 완료'));
    expect(onIssueStatusChange).toHaveBeenCalledWith(linked, 'Done');
  });

  it('complete is ignored outside In Progress', () => {
    open({ ...issueItem, linkedGrovespecNodes: ['TASK-2'] }, { onGrovespecIssue, linkStatus: done });
    expect(screen.queryByText('이슈 완료')).not.toBeInTheDocument();
  });
});

// RU-09.2.2 v2 #7
describe('CardContextMenu — placement near the viewport edge', () => {
  function openAt(buttonTop: number, menuHeight: number, viewportHeight = 800) {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: viewportHeight });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: buttonTop, bottom: buttonTop + 20, left: 300, right: 320, width: 20, height: 20, x: 300, y: buttonTop,
      toJSON: () => ({}),
    } as DOMRect);
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(menuHeight);
    render(<CardContextMenu item={issueItem} onEdit={vi.fn()} onClose={vi.fn()} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /메뉴/ }));
    const menu = screen.getByRole('menu');
    rect.mockRestore();
    height.mockRestore();
    return menu;
  }

  it('opens below the button when it fits', () => {
    const menu = openAt(100, 200);
    expect(menu.style.top).toBe('124px');
  });

  it('flips above a button near the bottom so the lower items stay reachable', () => {
    const menu = openAt(740, 200);
    expect(menu.style.top).toBe('536px'); // 740 - 4 gap - 200
    expect(menu.style.visibility).not.toBe('hidden');
  });

  it('caps the height and scrolls inside when neither side fits', () => {
    const menu = openAt(140, 400, 300);
    // room below 300-160-12 = 128, room above 140-12 = 128 → stays below, capped
    expect(menu.style.top).toBe('164px');
    expect(menu.style.maxHeight).toBe('128px');
    expect(menu.style.overflowY).toBe('auto');
  });
});
