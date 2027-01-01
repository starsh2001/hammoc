/**
 * BS-47 — the Hami side panel: past conversations grouped with light rows.
 * Story 63.3: one sheet under a title — the projects tab and the tab bar are gone.
 * Story 66.5: an unread conversation carries the session list's blue dot.
 */

import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SessionListItem } from '@hammoc/shared';

vi.mock('../../../utils/formatters', () => ({ formatRelativeTime: () => '방금 전' }));

import { HamiPanelBody, HamiPanelTitle, pastGroupOf } from '../HamiSidePanel';
import { useSessionStore } from '../../../stores/sessionStore';

const NOW = new Date('2026-10-15T12:00:00');
const session = (over: Partial<SessionListItem> & { sessionId: string }): SessionListItem => ({
  firstPrompt: `prompt ${over.sessionId}`,
  messageCount: 2,
  created: NOW.toISOString(),
  modified: NOW.toISOString(),
  ...over,
});
describe('pastGroupOf', () => {
  it('puts running or question-waiting first, then by day', () => {
    expect(pastGroupOf(session({ sessionId: 'a', isStreaming: true, modified: '2026-01-01T00:00:00' }), NOW)).toBe('active');
    expect(pastGroupOf(session({ sessionId: 'b', hasPendingQuestion: true }), NOW)).toBe('active');
    expect(pastGroupOf(session({ sessionId: 'c', modified: '2026-10-15T08:00:00' }), NOW)).toBe('today');
    expect(pastGroupOf(session({ sessionId: 'd', modified: '2026-10-14T20:00:00' }), NOW)).toBe('yesterday');
    expect(pastGroupOf(session({ sessionId: 'e', modified: '2026-10-10T20:00:00' }), NOW)).toBe('week');
    expect(pastGroupOf(session({ sessionId: 'f', modified: '2026-09-01T20:00:00' }), NOW)).toBe('earlier');
  });
});

describe('Hami panel title (Story 63.3)', () => {
  it('is the past conversations title — no tabs', () => {
    render(<HamiPanelTitle />);
    expect(screen.getByTestId('hami-panel-title')).toHaveTextContent('지난 대화');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });
});

describe('past conversations', () => {
  beforeEach(() => {
    useSessionStore.setState({
      sessions: [
        session({ sessionId: 'cur', isStreaming: true }),
        // A question only waits while its turn is open, so the list gives it streaming too (RU-03.2.2 verify5 A).
        session({ sessionId: 'q', isStreaming: true, hasPendingQuestion: true, name: '리뷰 결과 모아줘' }),
        session({ sessionId: 'old', modified: '2025-01-01T00:00:00Z' }),
      ],
      currentProjectSlug: 'res',
      isLoading: false,
      isSearching: false,
      hasMore: false,
      searchQuery: '',
      fetchSessions: vi.fn(),
      clearSearch: vi.fn(),
      resetSearchState: vi.fn(),
    });
  });

  it('groups light rows, marks the open one, answering and question-waiting — no engine badge', () => {
    const onSelect = vi.fn();
    render(<HamiPanelBody projectSlug="res" currentSessionId="cur" onSelectSession={onSelect} />);
    const active = screen.getByTestId('hami-past-group-active');
    expect(within(active).getByTestId('hami-past-cur')).toHaveAttribute('aria-current', 'true');
    expect(within(active).getByTestId('hami-past-cur')).toHaveTextContent('지금 보는 대화');
    const cur = within(active).getByTestId('hami-past-cur');
    expect(within(cur).getByTestId('hami-past-answering')).toHaveTextContent('답하는 중');
    expect(within(cur).queryByTestId('hami-past-question')).not.toBeInTheDocument();
    // Streaming with a pending question reads as question-waiting, not answering.
    const q = within(active).getByTestId('hami-past-q');
    expect(within(q).getByTestId('hami-past-question')).toHaveTextContent('질문 대기');
    expect(within(q).queryByTestId('hami-past-answering')).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-past-group-earlier')).toHaveTextContent('prompt old');
    expect(screen.queryByTestId('quick-session-engine-badge')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('hami-past-q'));
    expect(onSelect).toHaveBeenCalledWith('q');
  });

  // Story 66.5: the session list's dot, from the same row value the unread-change event keeps live.
  it('an unread row carries the blue dot before its title and says it to screen readers — live with the row value', () => {
    useSessionStore.setState({
      sessions: [
        session({ sessionId: 'cur', isStreaming: true }),
        session({ sessionId: 'b', name: '빌드 오류 모아줘', unread: true }),
        session({ sessionId: 'old', modified: '2025-01-01T00:00:00Z' }),
      ],
    });
    render(<HamiPanelBody projectSlug="res" currentSessionId="cur" onSelectSession={vi.fn()} />);
    const row = screen.getByTestId('hami-past-b');
    const dot = within(row).getByTestId('hami-past-unread');
    expect(dot).toHaveAttribute('title', '읽지 않은 답변');
    expect(dot).toHaveAttribute('aria-hidden', 'true');
    expect(dot.nextElementSibling).toHaveTextContent('빌드 오류 모아줘');
    expect(row).toHaveAccessibleName(/읽지 않은 답변/);
    const old = screen.getByTestId('hami-past-old');
    expect(within(old).queryByTestId('hami-past-unread')).not.toBeInTheDocument();
    expect(old).not.toHaveAccessibleName(/읽지 않은 답변/);
    expect(within(screen.getByTestId('hami-past-cur')).queryByTestId('hami-past-unread')).not.toBeInTheDocument();

    // The server's unread change lands on the same row value the session list reads.
    act(() => useSessionStore.getState().updateSessionUnread('old', true));
    expect(within(screen.getByTestId('hami-past-old')).getByTestId('hami-past-unread')).toBeInTheDocument();
    act(() => useSessionStore.getState().updateSessionUnread('b', false));
    expect(within(screen.getByTestId('hami-past-b')).queryByTestId('hami-past-unread')).not.toBeInTheDocument();
    expect(screen.getByTestId('hami-past-b')).not.toHaveAccessibleName(/읽지 않은 답변/);
  });

  it('says loading in words, not the raw key', () => {
    useSessionStore.setState({ isLoading: true });
    render(<HamiPanelBody projectSlug="res" onSelectSession={vi.fn()} />);
    expect(screen.getByTestId('hami-panel-loading')).toHaveTextContent('로딩 중');
  });
});
