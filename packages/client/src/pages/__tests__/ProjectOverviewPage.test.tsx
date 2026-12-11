import { render, screen, fireEvent, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectOverviewPage } from '../ProjectOverviewPage';
import { useSessionStore } from '../../stores/sessionStore';
import { useBoardStore } from '../../stores/boardStore';
import i18n from '../../i18n';

const navigate = vi.fn();
vi.mock('react-router-dom', () => ({
  useParams: () => ({ projectSlug: 'test-slug' }),
  useNavigate: () => navigate,
}));
vi.mock('../../stores/sessionStore');
vi.mock('../../stores/boardStore');

function setup(isLoading = false, withSession = true) {
  vi.mocked(useSessionStore).mockReturnValue({
    sessions: withSession ? [{
      sessionId: 'existing-session', name: 'Named session', firstPrompt: 'Original prompt',
      messageCount: 12, isStreaming: true, modified: new Date().toISOString(),
    }] : [],
    fetchSessions: vi.fn(), resetSearchState: vi.fn(), isLoading, isRefreshing: false, error: null,
  } as unknown as ReturnType<typeof useSessionStore>);
}

describe('ProjectOverviewPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setup();
    vi.mocked(useBoardStore).mockReturnValue({
      items: [{ id: 'issue-1', type: 'issue', title: 'Recent issue', status: 'open' }],
      fetchBoard: vi.fn(), isLoading: false, error: null,
    } as unknown as ReturnType<typeof useBoardStore>);
  });

  it('uses project tabs for common navigation, including empty projects', () => {
    setup(false, false);
    render(<ProjectOverviewPage />);
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    for (const key of ['nextSteps.newSession', 'overview.fileExplore']) {
      expect(screen.queryByRole('button', { name: i18n.t(`common:${key}`) })).not.toBeInTheDocument();
    }
  });

  it('preserves session statistics and named-session navigation', () => {
    render(<ProjectOverviewPage />);
    const activeLabel = screen.getByText(i18n.t('common:overview.activeSessions'));
    expect(within(activeLabel.parentElement!).getByText('1')).toBeInTheDocument();
    expect(screen.queryByText(i18n.t('common:overview.activeSessionsCount', { count: 1 }))).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Named session/ }));
    expect(navigate).toHaveBeenLastCalledWith('/project/test-slug/session/existing-session');
    expect(screen.getByTestId('overview-session-name-tag')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: i18n.t('common:overview.recentIssues') })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Recent issue/ }));
    expect(navigate).toHaveBeenLastCalledWith('/project/test-slug/board');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:overview.viewAll') }));
    expect(navigate).toHaveBeenLastCalledWith('/project/test-slug/sessions');
  });

  it('does not claim zero sessions while their initial load is pending', () => {
    setup(true, false);
    render(<ProjectOverviewPage />);
    expect(screen.getAllByText('—')).toHaveLength(3);
    expect(screen.queryByText(i18n.t('common:overview.sessionsEmpty'))).not.toBeInTheDocument();
  });

  it('loads board issues even when there is no methodology content', () => {
    render(<ProjectOverviewPage />);
    expect(useBoardStore().fetchBoard).toHaveBeenCalledWith('test-slug');
    expect(screen.getByRole('button', { name: /Recent issue/ })).toBeVisible();
  });

  it('distinguishes pending and failed board loads from an empty board', () => {
    const board = useBoardStore();
    vi.mocked(useBoardStore).mockReturnValue({ ...board, items: [], isLoading: true });
    const { rerender } = render(<ProjectOverviewPage />);
    expect(screen.getByRole('status', { name: i18n.t('common:loading') })).toBeVisible();
    expect(screen.queryByText(i18n.t('common:overview.noIssues'))).not.toBeInTheDocument();
    vi.mocked(useBoardStore).mockReturnValue({ ...board, items: [], error: 'Board unavailable' });
    rerender(<ProjectOverviewPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('Board unavailable');
    expect(screen.queryByText(i18n.t('common:overview.noIssues'))).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:button.retry') }));
    expect(board.fetchBoard).toHaveBeenCalledTimes(2);
  });
});
