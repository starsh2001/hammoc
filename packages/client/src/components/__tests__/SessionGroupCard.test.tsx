/**
 * BS-34 — the session-list group card: a summary of its members, the card
 * toggles expansion only, the detail jump is its own button, and expanded
 * members render through the caller (nested session cards).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionListItem as SessionListItemType } from '@hammoc/shared';
import { SessionGroupCard } from '../SessionGroupCard';
import { SessionListItem } from '../SessionListItem';

const group = { kind: 'runner' as const, id: 'tree-1', label: '스토리 일괄 실행 #3' };
const row = (sessionId: string, extra: Partial<SessionListItemType> = {}): SessionListItemType => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 2,
  created: '2026-10-01T00:00:00Z',
  modified: '2026-10-01T00:00:00Z',
  ...extra,
});

function renderCard(expanded: boolean, overrides: Partial<Parameters<typeof SessionGroupCard>[0]> = {}) {
  const onToggle = vi.fn();
  const onOpenDetail = vi.fn();
  const onClick = vi.fn();
  const sessions = [
    row('a', { isStreaming: true, runnerOwner: { instanceId: 'tree-1', displayName: group.label } }),
    row('b', { unread: true, pinned: true }),
    row('c', { unread: true }),
  ];
  render(
    <SessionGroupCard
      group={group}
      sessions={sessions}
      expanded={expanded}
      onToggle={onToggle}
      onOpenDetail={onOpenDetail}
      renderSession={(s) => <SessionListItem key={s.sessionId} session={s} onClick={onClick} nested />}
      {...overrides}
    />,
  );
  return { onToggle, onOpenDetail, onClick };
}

describe('SessionGroupCard (BS-34)', () => {
  it('summarizes its members and stays collapsed until toggled', () => {
    const { onToggle, onOpenDetail } = renderCard(false);
    const toggle = screen.getByTestId('session-group-toggle');
    expect(toggle).toHaveTextContent('스토리 일괄 실행 #3');
    expect(toggle).toHaveTextContent('세션 3개');
    expect(screen.getByTestId('session-group-unread')).toHaveTextContent('안읽음 2');
    expect(screen.getByTestId('session-group-active')).toBeInTheDocument();
    expect(screen.queryByTestId('session-group-waiting')).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('session-group-members')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith('tree-1');
    expect(onOpenDetail).not.toHaveBeenCalled();
  });

  it('the detail button is separate from the card toggle', () => {
    const { onToggle, onOpenDetail } = renderCard(false);
    fireEvent.click(screen.getByTestId('session-group-detail'));
    expect(onOpenDetail).toHaveBeenCalledWith(group);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('expanded: members render as nested cards keeping their own marks; the runner badge drops the name', () => {
    const { onClick } = renderCard(true);
    expect(screen.getByTestId('session-group-toggle')).toHaveAttribute('aria-expanded', 'true');
    const members = screen.getByTestId('session-group-members');
    expect(members.querySelectorAll('[data-testid="session-unread-dot"]')).toHaveLength(2);
    expect(members.querySelectorAll('[data-testid="session-pinned-icon"]')).toHaveLength(1);
    const chips = screen.getAllByTestId('session-runner-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]).not.toHaveTextContent(group.label);
    expect(chips[0]).toHaveAttribute('aria-label', `${group.label} 러너가 쓰고 있는 세션`);
    fireEvent.click(screen.getByText('prompt b'));
    expect(onClick).toHaveBeenCalledWith('b');
  });
});
