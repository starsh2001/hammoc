/**
 * RU-09.2.1 v2 verify30 신규-A — the quick panel's session row marks a turn parked on a
 * question card the same way the session list row does (cyan dot, "pending question"
 * tooltip and badge), driven by the real session store and its question-change signal.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';
import type { SessionListItem } from '@hammoc/shared';
import i18n from '../../i18n';

const { listMock, socketHandlers } = vi.hoisted(() => ({
  listMock: vi.fn(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  socketHandlers: new Map<string, (data: any) => void>(),
}));

vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: listMock },
}));

vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on: (event: string, cb: (data: any) => void) => {
      socketHandlers.set(event, cb);
    },
  }),
}));

import { SessionQuickAccessPanel } from '../SessionQuickAccessPanel';
import { useSessionStore } from '../../stores/sessionStore';

const row = (sessionId: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({
  sessionId,
  firstPrompt: `prompt ${sessionId}`,
  messageCount: 1,
  created: '2026-12-01T00:00:00Z',
  modified: '2026-12-01T00:00:00Z',
  ...extra,
});

async function listenersReady(): Promise<void> {
  // Module-level registration runs on a 0ms timer after import.
  for (let i = 0; i < 50 && !socketHandlers.has('session:question-change'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(socketHandlers.has('session:question-change')).toBe(true);
}

const t = (key: string) => i18n.t(key, { ns: 'chat' });

async function renderPanel(sessions: SessionListItem[]) {
  listMock.mockResolvedValue({ sessions, hasMore: false, total: sessions.length });
  render(<SessionQuickAccessPanel projectSlug="proj" onSelectSession={vi.fn()} />);
  await act(async () => {});
}

describe('SessionQuickAccessPanel pending question (RU-09.2.1 v2 verify30 신규-A)', () => {
  beforeEach(async () => {
    await listenersReady();
    listMock.mockReset();
    useSessionStore.setState({
      sessions: [],
      currentProjectSlug: null,
      searchQuery: '',
      error: null,
      _lastFetchedAt: 0,
    });
  });

  it('marks a streaming row waiting on a question with the badge and the pending-question tooltip', async () => {
    await renderPanel([row('a', { isStreaming: true, hasPendingQuestion: true })]);

    const item = screen.getByTestId('session-item-a');
    expect(within(item).getByTestId('quick-session-pending-question-badge')).toHaveTextContent(
      t('sessionListItem.pendingQuestion'),
    );
    expect(within(item).getByTestId('quick-session-status-dot')).toHaveAttribute(
      'title',
      t('sessionListItem.pendingQuestion'),
    );
  });

  // RU-09.2.1 v2 verify32 신규-B (owner answer Q73 ⓒ): with the runner badge beside it the
  // meta line cannot hold every item at full width. jsdom cannot measure layout, so this pins
  // the chosen rule: the line stays one line (no wrap), only the badge labels ellipsize, and
  // the dot, message count and time neither shrink nor break mid-word.
  it('keeps the meta line on one line beside the runner badge — only the badge label ellipsizes', async () => {
    await renderPanel([
      row('a', {
        isStreaming: true,
        hasPendingQuestion: true,
        messageCount: 128,
        runnerOwner: { instanceId: 'inst-1', displayName: 'code-review-fix' },
      }),
    ]);

    const item = screen.getByTestId('session-item-a');
    const dot = within(item).getByTestId('quick-session-status-dot');
    const meta = dot.parentElement!;
    expect(meta).toHaveClass('flex');
    expect(meta).not.toHaveClass('flex-wrap');
    expect(dot).toHaveClass('flex-shrink-0');

    const badge = within(item).getByTestId('quick-session-pending-question-badge');
    expect(badge).toHaveClass('min-w-0');
    expect(badge).toHaveAttribute('title', t('sessionListItem.pendingQuestion'));
    const label = within(badge).getByText(t('sessionListItem.pendingQuestion'));
    expect(label).not.toBe(badge);
    expect(label).toHaveClass('truncate');

    const count = within(meta).getByText('128');
    expect(count).toHaveClass('flex-shrink-0', 'whitespace-nowrap');
    const time = within(meta).getByTestId('quick-session-time');
    expect(time).toHaveClass('flex-shrink-0', 'whitespace-nowrap');

    expect(within(meta).getByTestId('quick-session-runner-badge')).toHaveClass('min-w-0');
  });

  it('keeps a plain streaming row on the streaming tooltip with no badge', async () => {
    await renderPanel([row('a', { isStreaming: true })]);

    const item = screen.getByTestId('session-item-a');
    expect(within(item).queryByTestId('quick-session-pending-question-badge')).not.toBeInTheDocument();
    expect(within(item).getByTestId('quick-session-status-dot')).toHaveAttribute(
      'title',
      t('sessionQuickAccess.streaming'),
    );
  });

  it('drops the badge when the question is answered (session:question-change false)', async () => {
    await renderPanel([row('a', { isStreaming: true, hasPendingQuestion: true })]);
    expect(screen.getByTestId('quick-session-pending-question-badge')).toBeInTheDocument();

    act(() => {
      socketHandlers.get('session:question-change')!({
        sessionId: 'a',
        hasPendingQuestion: false,
        projectSlug: 'proj',
      });
    });

    const item = screen.getByTestId('session-item-a');
    expect(within(item).queryByTestId('quick-session-pending-question-badge')).not.toBeInTheDocument();
    expect(within(item).getByTestId('quick-session-status-dot')).toHaveAttribute(
      'title',
      t('sessionQuickAccess.streaming'),
    );
  });
});
