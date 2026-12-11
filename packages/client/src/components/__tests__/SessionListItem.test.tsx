/**
 * SessionListItem Tests
 * [Source: Story 3.4 - Task 3]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionListItem } from '../SessionListItem';
import type { SessionListItem as SessionListItemType } from '@hammoc/shared';

describe('SessionListItem', () => {
  beforeEach(() => {
    // Mock current date for consistent relative time
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mockSession: SessionListItemType = {
    sessionId: 'session-123',
    firstPrompt: '프로젝트 구조를 설명해줘',
    messageCount: 15,
    created: '2026-01-15T09:30:00Z',
    modified: '2026-02-01T10:00:00Z',
  };

  it('renders session first prompt', () => {
    render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

    expect(screen.getByText('프로젝트 구조를 설명해줘')).toBeInTheDocument();
  });

  it('renders message count', () => {
    render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

    expect(screen.getByText('15개 메시지')).toBeInTheDocument();
  });

  it('renders relative time for modified date', () => {
    render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

    expect(screen.getByText('2시간 전')).toBeInTheDocument();
  });

  it('calls onClick with sessionId when clicked', () => {
    const onClick = vi.fn();
    render(<SessionListItem session={mockSession} onClick={onClick} />);

    fireEvent.click(screen.getByRole('button'));

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledWith('session-123');
  });

  it('displays fallback text for empty firstPrompt', () => {
    const emptySession = { ...mockSession, firstPrompt: '' };
    render(<SessionListItem session={emptySession} onClick={vi.fn()} />);

    expect(screen.getByText('(빈 세션)')).toBeInTheDocument();
  });

  describe('named session title', () => {
    it('shows the assigned name with a tag marker instead of firstPrompt', () => {
      render(<SessionListItem session={{ ...mockSession, name: '릴리즈 준비' }} onClick={vi.fn()} />);

      expect(screen.getByText('릴리즈 준비')).toBeInTheDocument();
      expect(screen.getByTestId('session-name-tag')).toBeInTheDocument();
      expect(screen.queryByText('프로젝트 구조를 설명해줘')).not.toBeInTheDocument();
    });

    it('shows firstPrompt without a tag marker when unnamed', () => {
      render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

      expect(screen.getByText('프로젝트 구조를 설명해줘')).toBeInTheDocument();
      expect(screen.queryByTestId('session-name-tag')).not.toBeInTheDocument();
    });
  });

  describe('kick viewers menu item', () => {
    it('shows "다른 기기 연결 해제" only for waiting sessions', () => {
      const onKickViewers = vi.fn();
      render(
        <SessionListItem
          session={{ ...mockSession, isWaiting: true }}
          onClick={vi.fn()}
          onDelete={vi.fn()}
          onKickViewers={onKickViewers}
        />
      );

      fireEvent.click(screen.getByLabelText('세션 메뉴'));
      fireEvent.click(screen.getByTestId('session-kick-viewers'));
      expect(onKickViewers).toHaveBeenCalledWith('session-123');
    });

    it('hides the item when the session has no waiting viewer', () => {
      render(
        <SessionListItem
          session={mockSession}
          onClick={vi.fn()}
          onDelete={vi.fn()}
          onKickViewers={vi.fn()}
        />
      );

      fireEvent.click(screen.getByLabelText('세션 메뉴'));
      expect(screen.queryByTestId('session-kick-viewers')).not.toBeInTheDocument();
    });
  });

  describe('unread mark (blue dot)', () => {
    it('shows the dot and announces unread in the aria-label when unread', () => {
      render(<SessionListItem session={{ ...mockSession, unread: true }} onClick={vi.fn()} />);

      expect(screen.getByTestId('session-unread-dot')).toBeInTheDocument();
      expect(screen.getByRole('button').getAttribute('aria-label')).toContain('읽지 않은 답변');
    });

    it('hides the dot when the session is not unread', () => {
      render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

      expect(screen.queryByTestId('session-unread-dot')).not.toBeInTheDocument();
      expect(screen.getByRole('button').getAttribute('aria-label')).not.toContain('읽지 않은 답변');
    });
  });

  it('is accessible as a button element with aria-label', () => {
    render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

    const button = screen.getByRole('button');
    expect(button).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-label');
    expect(button.getAttribute('aria-label')).toContain('프로젝트 구조를 설명해줘');
    expect(button.getAttribute('aria-label')).toContain('15개');
  });

  it('handles keyboard navigation (Enter key)', () => {
    const onClick = vi.fn();
    render(<SessionListItem session={mockSession} onClick={onClick} />);

    const button = screen.getByRole('button');
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);

    expect(onClick).toHaveBeenCalled();
  });

  describe('keys bubbling from controls inside the card (RU-09.2.1 v2 #1)', () => {
    it('lets Space reach the rename input instead of opening the session', () => {
      const onClick = vi.fn();
      render(
        <SessionListItem session={mockSession} onClick={onClick} onRename={vi.fn()} isEditing />
      );

      const input = screen.getByPlaceholderText(/./);
      const notPrevented = fireEvent.keyDown(input, { key: ' ' });

      expect(notPrevented).toBe(true);
      expect(onClick).not.toHaveBeenCalled();
    });

    it('lets Enter on the ⋮ button and on a menu item act on that control', () => {
      const onClick = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} onDelete={vi.fn()} />);

      const kebab = screen.getByLabelText('세션 메뉴');
      expect(fireEvent.keyDown(kebab, { key: 'Enter' })).toBe(true);
      fireEvent.click(kebab);
      expect(fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Enter' })).toBe(true);

      expect(onClick).not.toHaveBeenCalled();
    });

    it('still opens the session on Space when the card itself has focus', () => {
      const onClick = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} />);

      fireEvent.keyDown(screen.getByRole('button'), { key: ' ' });

      expect(onClick).toHaveBeenCalledWith('session-123');
    });
  });

  // RU-09.2.1 v2 #31: a button-role element must not own other controls —
  // assistive tech flattens a button's children into it.
  describe('no controls inside the row button (RU-09.2.1 v2 #31)', () => {
    const rowButton = () =>
      screen.getAllByRole('button').find((el) => el.getAttribute('aria-label')?.includes('15개'))!;
    const assertNoNestedControls = () => {
      for (const el of document.querySelectorAll('[role="button"]')) {
        expect(el.querySelector('button, input, [role="button"], [role="menuitem"]')).toBeNull();
      }
    };

    it.each([
      ['normal', {}],
      ['selection mode', { selectionMode: true, onToggleSelect: vi.fn() }],
      ['renaming', { isEditing: true, onRename: vi.fn() }],
    ])('keeps ⋮ / checkbox / rename input out of the row button (%s)', (_label, extra) => {
      render(<SessionListItem session={mockSession} onClick={vi.fn()} onDelete={vi.fn()} {...extra} />);
      expect(rowButton()).toBeTruthy();
      // Selection mode draws the checkbox instead of ⋮; renaming draws the input.
      if ('selectionMode' in extra) expect(screen.getByRole('checkbox')).toBeInTheDocument();
      else expect(screen.getByRole('button', { name: '세션 메뉴' })).toBeInTheDocument();
      if ('isEditing' in extra) expect(screen.getByRole('textbox')).toBeInTheDocument();
      assertNoNestedControls();
    });

    it('opens the session from the row button by click, Enter and Space', () => {
      const onClick = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} onDelete={vi.fn()} />);
      fireEvent.click(rowButton());
      fireEvent.keyDown(rowButton(), { key: 'Enter' });
      fireEvent.keyDown(rowButton(), { key: ' ' });
      expect(onClick).toHaveBeenCalledTimes(3);
    });

    it('opens the session when the card content is clicked, and keeps focus on the row', () => {
      const onClick = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} />);
      fireEvent.click(screen.getByText('프로젝트 구조를 설명해줘'));
      expect(onClick).toHaveBeenCalledWith('session-123');
      expect(document.activeElement).toBe(rowButton());
    });

    it('⋮ does not open the session', () => {
      const onClick = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} onDelete={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: '세션 메뉴' }));
      expect(onClick).not.toHaveBeenCalled();
    });

    it('selection mode: the row toggles selection, the checkbox toggles it exactly once', () => {
      const onToggleSelect = vi.fn();
      const onClick = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} selectionMode onToggleSelect={onToggleSelect} />);
      fireEvent.keyDown(rowButton(), { key: 'Enter' });
      expect(onToggleSelect).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('checkbox'));
      expect(onToggleSelect).toHaveBeenCalledTimes(2);
      expect(onClick).not.toHaveBeenCalled();
    });

    it('the rename input keeps its own Space, Enter and Escape', () => {
      const onClick = vi.fn();
      const onRename = vi.fn();
      render(<SessionListItem session={mockSession} onClick={onClick} onRename={onRename} isEditing />);
      const input = screen.getByRole('textbox');
      expect(fireEvent.keyDown(input, { key: ' ' })).toBe(true);
      fireEvent.keyDown(input, { key: 'Escape' });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onClick).not.toHaveBeenCalled();
    });
  });

  it('displays correct relative time for days ago', () => {
    const oldSession: SessionListItemType = {
      ...mockSession,
      modified: '2026-01-29T12:00:00Z',
    };
    render(<SessionListItem session={oldSession} onClick={vi.fn()} />);

    expect(screen.getByText('3일 전')).toBeInTheDocument();
  });

  it('handles long firstPrompt (already truncated by API)', () => {
    const longPromptSession: SessionListItemType = {
      ...mockSession,
      firstPrompt: 'A'.repeat(100) + '...',
    };
    render(<SessionListItem session={longPromptSession} onClick={vi.fn()} />);

    expect(screen.getByText('A'.repeat(100) + '...')).toBeInTheDocument();
  });

  it('displays zero message count correctly', () => {
    const zeroMessageSession: SessionListItemType = {
      ...mockSession,
      messageCount: 0,
    };
    render(<SessionListItem session={zeroMessageSession} onClick={vi.fn()} />);

    expect(screen.getByText('0개 메시지')).toBeInTheDocument();
  });

  // Story 8.5 - Agent badge tests
  it('displays agent badge when agentInfo is provided (AC 5)', () => {
    render(
      <SessionListItem
        session={mockSession}
        onClick={vi.fn()}
        agentInfo={{ name: 'PM (Product Manager)', icon: '📋' }}
      />
    );

    const badge = screen.getByTestId('session-agent-badge');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveTextContent('📋');
    expect(badge).toHaveTextContent('PM (Product Manager)');
  });

  it('does not display agent badge when agentInfo is null', () => {
    render(
      <SessionListItem
        session={mockSession}
        onClick={vi.fn()}
        agentInfo={null}
      />
    );

    expect(screen.queryByTestId('session-agent-badge')).not.toBeInTheDocument();
  });

  it('uses aria-hidden on decorative icon', () => {
    render(<SessionListItem session={mockSession} onClick={vi.fn()} />);

    // The MessageSquare icon should have aria-hidden="true"
    const svg = screen.getByTestId('session-card').querySelector('svg');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
  });

  describe('engine badge (Epic 41, Story 41.4)', () => {
    // RU-09.1.2 v2 verify21 신규-B (#48): opened, not sent to — the engine is not decided yet.
    it('draws no engine badge on a row whose engine is undecided', () => {
      render(<SessionListItem session={{ ...mockSession, isWaiting: true, providerUnknown: true }} onClick={vi.fn()} />);
      expect(screen.queryByTestId('session-engine-badge')).toBeNull();
    });

    it('renders the read-only Codex badge for provider "codex"', () => {
      render(
        <SessionListItem
          session={{ ...mockSession, provider: 'codex' }}
          onClick={vi.fn()}
        />
      );

      const badge = screen.getByTestId('session-engine-badge');
      expect(badge).toHaveTextContent('Codex');
    });

    it('marks claude and legacy (absent-provider) sessions with the Claude badge', () => {
      const { rerender } = render(
        <SessionListItem session={{ ...mockSession, provider: 'claude' }} onClick={vi.fn()} />
      );
      expect(screen.getByTestId('session-engine-badge')).toHaveTextContent('Claude');

      rerender(<SessionListItem session={mockSession} onClick={vi.fn()} />);
      expect(screen.getByTestId('session-engine-badge')).toHaveTextContent('Claude');
    });

    it('keeps the export menu item for codex sessions (rollout-store export)', () => {
      render(
        <SessionListItem
          session={{ ...mockSession, provider: 'codex' }}
          onClick={vi.fn()}
          onExport={vi.fn()}
          onDelete={vi.fn()}
        />
      );

      // Open the kebab menu (ko test locale)
      fireEvent.click(screen.getByLabelText('세션 메뉴'));
      expect(screen.getByText('내보내기')).toBeInTheDocument();
      expect(screen.getByText('세션 삭제')).toBeInTheDocument();
    });

    it('keeps the export menu item for claude sessions (regression)', () => {
      render(
        <SessionListItem
          session={mockSession}
          onClick={vi.fn()}
          onExport={vi.fn()}
          onDelete={vi.fn()}
        />
      );

      fireEvent.click(screen.getByLabelText('세션 메뉴'));
      expect(screen.getByText('내보내기')).toBeInTheDocument();
    });
  });

  // RU-09.2.1 v2 #19: every card's kebab sits at z-10 in the list's one stacking
  // context, so the next card's kebab painted over an open menu. Since #29 the
  // menu is drawn on a body-level fixed layer (z-50), outside every card and the
  // list's stacking context, so no later card's kebab can paint over it.
  describe('open menu stacking (RU-09.2.1 v2 #19)', () => {
    it.each([false, true])('draws the open menu above the list, outside every card (nested=%s)', (nested) => {
      const { container } = render(
        <>
          <SessionListItem session={mockSession} onClick={vi.fn()} onDelete={vi.fn()} nested={nested} />
          <SessionListItem session={{ ...mockSession, sessionId: 'session-456' }} onClick={vi.fn()} onDelete={vi.fn()} nested={nested} />
        </>
      );
      fireEvent.click(screen.getAllByLabelText('세션 메뉴')[0]);
      const menu = screen.getByRole('menu');
      expect(container).not.toContainElement(menu);
      expect(menu.parentElement).toBe(document.body);
      expect(menu).toHaveClass('fixed', 'z-50');

      fireEvent.click(screen.getAllByLabelText('세션 메뉴')[0]);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
  });

  // RU-09.2.1 v2 #20: the first row (badges + ID) ran under the absolute kebab
  // in the card's top-right corner. With a kebab the row leaves that corner
  // free so the ID truncates before the button.
  describe('first row clears the kebab corner (RU-09.2.1 v2 #20)', () => {
    const idRow = () => screen.getByText('session-123').parentElement!;

    it('leaves room for the kebab on a regular card', () => {
      render(<SessionListItem session={mockSession} onClick={vi.fn()} onDelete={vi.fn()} />);
      expect(idRow()).toHaveClass('pr-5');
    });

    it('leaves more room on a nested card (smaller padding)', () => {
      render(<SessionListItem session={mockSession} onClick={vi.fn()} onDelete={vi.fn()} nested />);
      expect(idRow()).toHaveClass('pr-6');
    });

    it('keeps the full width when there is no kebab (selection mode / no actions)', () => {
      const { unmount } = render(
        <SessionListItem session={mockSession} onClick={vi.fn()} onDelete={vi.fn()} selectionMode />
      );
      expect(screen.queryByLabelText('세션 메뉴')).not.toBeInTheDocument();
      expect(idRow()).not.toHaveClass('pr-5');
      expect(idRow()).not.toHaveClass('pr-6');
      unmount();

      render(<SessionListItem session={mockSession} onClick={vi.fn()} />);
      expect(idRow()).not.toHaveClass('pr-5');
      expect(idRow()).not.toHaveClass('pr-6');
    });
  });
});
