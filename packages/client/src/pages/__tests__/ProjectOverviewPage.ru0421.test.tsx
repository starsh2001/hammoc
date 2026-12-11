/**
 * RU-04.2.1 v2 verdict regressions (Story 65.4) — the general overview counts
 * the whole project (#19), says a failed read instead of drawing zeros (#20),
 * and lists the most recently registered issues (#22).
 * The session store is the real one (only its API is mocked), so a search
 * left on the sessions screen is real shared state.
 */

import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardItem } from '@hammoc/shared';
import { ProjectOverviewPage } from '../ProjectOverviewPage';
import { useSessionStore } from '../../stores/sessionStore';
import { useBoardStore } from '../../stores/boardStore';
import { sessionsApi } from '../../services/api/sessions';
import { RecentIssuesCard } from '../../components/overview/RecentIssuesCard';
import i18n from '../../i18n';

vi.mock('react-router-dom', () => ({
  useParams: () => ({ projectSlug: 'proj' }),
  useNavigate: () => vi.fn(),
}));
vi.mock('../../stores/boardStore');
vi.mock('../../services/api/sessions', () => ({
  sessionsApi: { list: vi.fn() },
}));

const boardWith = (items: Array<Partial<BoardItem>>) =>
  vi.mocked(useBoardStore).mockReturnValue({
    items,
    fetchBoard: vi.fn(),
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useBoardStore>);

beforeEach(() => {
  vi.clearAllMocks();
  useSessionStore.setState({ sessions: [], currentProjectSlug: 'proj', searchQuery: '', error: null, errorType: 'none' });
  boardWith([]);
});

describe('RU-04.2.1 v2 — general overview', () => {
  it('#19 a search left on the sessions screen does not narrow the overview', async () => {
    useSessionStore.setState({ searchQuery: 'needle' });
    vi.mocked(sessionsApi.list).mockResolvedValue({ sessions: [], hasMore: false, total: 0 } as never);

    render(<ProjectOverviewPage />);

    await waitFor(() => expect(sessionsApi.list).toHaveBeenCalled());
    expect(vi.mocked(sessionsApi.list).mock.calls[0][1]).not.toHaveProperty('query');
  });

  it('#20 a first read that failed is said, with a retry — not zero sessions', async () => {
    vi.mocked(sessionsApi.list).mockRejectedValue(new Error('offline'));

    render(<ProjectOverviewPage />);

    expect(await screen.findByTestId('overview-sessions-error')).toBeInTheDocument();
    expect(screen.queryByText(i18n.t('common:overview.sessionsEmpty'))).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: i18n.t('common:button.retry') })).toBeInTheDocument();
    const totalLabel = screen.getByText(i18n.t('common:overview.totalSessions'));
    expect(totalLabel.parentElement).toHaveTextContent('—');
  });

  it('#22 recent issues are the highest registration numbers, whatever the listing order', () => {
    // Directory order (string order): ISSUE-10 … ISSUE-171 come before ISSUE-2 … ISSUE-99.
    const ids = [1, 10, 100, 171, 170, 2, 20, 95, 96, 97, 98, 99];
    boardWith(ids.map((n) => ({ id: `ISSUE-${n}`, type: 'issue', title: `issue ${n}`, status: 'Open' })));

    render(<RecentIssuesCard />);

    const titles = screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((t) => t.startsWith('issue'));
    expect(titles.map((t) => t.match(/issue (\d+)/)![1])).toEqual(['171', '170', '100', '99', '98']);
  });
});
