/**
 * ProjectListPage Tests
 * [Source: Story 3.2 - Task 4]
 * [Extended: Story 3.6 - Task 7: New project dialog integration]
 */

// @vitest-environment jsdom
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BrowserRouter } from 'react-router-dom';
import { ProjectListPage } from '../ProjectListPage';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useDashboardStore } from '../../stores/dashboardStore';
import { api } from '../../services/api/client';
import type { ProjectInfo, DashboardProjectStatus, CreateProjectResponse } from '@hammoc/shared';
import { toast } from 'sonner';

// Mock useDashboard hook
const mockGetProjectStatus = vi.fn();
const mockUseDashboard = {
  projectStatuses: new Map(),
  totals: { totalSessions: 0, activeSessions: 0, runnersRunning: 0, terminals: 0 },
  isLoading: false,
  getProjectStatus: mockGetProjectStatus,
  projectStatusCheck: () => 'confirmed',
};

vi.mock('../../hooks/useDashboard', () => ({
  useDashboard: () => mockUseDashboard,
}));

// Mock react-router-dom's useNavigate
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// Mock the project store
vi.mock('../../stores/projectStore');

// Mock NewProjectDialog - capture props for testing
let _capturedDialogProps: {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (
    projectSlug: string,
    isExisting: boolean,
    bmadSetupError?: string,
    bmadSetupErrorCode?: CreateProjectResponse['bmadSetupErrorCode'],
  ) => void;
} | null = null;

vi.mock('../../components/NewProjectDialog', () => ({
  NewProjectDialog: (props: {
    isOpen: boolean;
    onClose: () => void;
    onSuccess: (projectSlug: string, isExisting: boolean, bmadSetupError?: string, bmadSetupErrorCode?: CreateProjectResponse['bmadSetupErrorCode']) => void;
  }) => {
    _capturedDialogProps = props;
    return props.isOpen ? (
      <div data-testid="new-project-dialog">
        <button onClick={props.onClose}>닫기</button>
        <button onClick={() => props.onSuccess('new-project-slug', false)}>새 프로젝트 생성</button>
        <button onClick={() => props.onSuccess('existing-slug', true)}>기존 프로젝트</button>
      </div>
    ) : null;
  },
}));

describe('ProjectListPage', () => {
  const mockProjects: ProjectInfo[] = [
    {
      originalPath: '/Users/user/my-project',
      projectSlug: 'abc123',
      sessionCount: 5,
      lastModified: '2026-02-01T10:00:00Z',
      methodology: 'bmad',
      isBmadProject: true,
    },
    {
      originalPath: '/Users/user/another-project',
      projectSlug: 'def456',
      sessionCount: 2,
      lastModified: '2026-01-31T15:00:00Z',
      methodology: 'none',
      isBmadProject: false,
    },
  ];

  const mockFetchProjects = vi.fn();
  const mockClearError = vi.fn();

  // Helper to create mock store state with defaults
  const createMockState = (overrides: Partial<ReturnType<typeof useProjectStore>> = {}) => ({
    projects: [] as ProjectInfo[],
    isLoading: false,
    isRefreshing: false,
    error: null,
    fetchProjects: mockFetchProjects,
    clearError: mockClearError,
    isCreating: false,
    createError: null,
    pathValidation: null,
    isValidating: false,
    createProject: vi.fn(),
    validatePath: vi.fn(),
    clearCreateError: vi.fn(),
    clearPathValidation: vi.fn(),
    abortCreation: vi.fn(),
    deleteProject: vi.fn(),
    setupBmad: vi.fn().mockResolvedValue({ success: true }),
    bmadVersions: [],
    fetchBmadVersions: vi.fn(),
    // Story 43.4 - methodology install wiring (ProjectListPage now consumes these)
    installMethodology: vi.fn().mockResolvedValue({ success: true }),
    methodologyBundles: [],
    fetchMethodologyBundles: vi.fn(),
    showHidden: false,
    hideProject: vi.fn(),
    unhideProject: vi.fn(),
    setShowHidden: vi.fn(),
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
    vi.clearAllMocks();
    // Statuses decide which section a card lands in — never carry one over
    mockGetProjectStatus.mockReset();
    _capturedDialogProps = null;
    // Sort order / pinned-collapse persist in localStorage — reset between tests
    localStorage.clear();
    // Set default mock state
    vi.mocked(useProjectStore).mockReturnValue(createMockState());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const renderPage = () => {
    return render(
      <BrowserRouter>
        <ProjectListPage />
      </BrowserRouter>
    );
  };

  // RU-13.1 v2 #42: a bind to one IPv6 address now reaches this header
  describe('server address', () => {
    const renderWithServerInfo = async (localIP: string | null) => {
      vi.spyOn(api, 'get').mockImplementation(async (path: string) =>
        path === '/server/info' ? { version: '1.0.0', hostname: 'h', localIP, port: 3000 } : {}
      );
      renderPage();
      await act(async () => {
        await Promise.resolve();
      });
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('shows an IPv4 address as host:port', async () => {
      await renderWithServerInfo('192.168.1.11');
      expect(screen.getByText('192.168.1.11:3000')).toBeInTheDocument();
    });

    it('brackets an IPv6 address', async () => {
      await renderWithServerInfo('2001:db8::1');
      expect(screen.getByText('[2001:db8::1]:3000')).toBeInTheDocument();
    });

    it('falls back to localhost when the server reports no address', async () => {
      await renderWithServerInfo(null);
      expect(screen.getByText('localhost:3000')).toBeInTheDocument();
    });
  });

  describe('loading state', () => {
    it('renders skeleton loading state', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ isLoading: true }));

      renderPage();

      expect(screen.getByRole('status', { name: '로딩 중' })).toBeInTheDocument();
    });

    it('shows spinner on refresh button while loading', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ isLoading: true }));

      renderPage();

      const refreshButton = screen.getByLabelText('새로고침 중...');
      expect(refreshButton).toBeDisabled();
    });
  });

  describe('error state', () => {
    it('renders error message', () => {
      vi.mocked(useProjectStore).mockReturnValue(
        createMockState({ error: '프로젝트 목록을 불러오는 중 오류가 발생했습니다.' })
      );

      renderPage();

      expect(screen.getByText('오류가 발생했습니다')).toBeInTheDocument();
      expect(screen.getByText('프로젝트 목록을 불러오는 중 오류가 발생했습니다.')).toBeInTheDocument();
    });

    it('renders retry button on error', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ error: '에러 발생' }));

      renderPage();

      expect(screen.getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
    });

    it('calls clearError and fetchProjects on retry', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ error: '에러 발생' }));

      renderPage();

      fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));

      expect(mockClearError).toHaveBeenCalled();
      expect(mockFetchProjects).toHaveBeenCalled();
    });
  });

  describe('empty state', () => {
    it('renders empty state message when no projects', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState());

      renderPage();

      expect(screen.getByText('프로젝트가 없습니다')).toBeInTheDocument();
      expect(screen.getByText('Claude Code로 프로젝트를 시작하면 여기에 표시됩니다.')).toBeInTheDocument();
    });

    it('renders new project button in empty state', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState());

      renderPage();

      expect(screen.getByRole('button', { name: '새 프로젝트 만들기' })).toBeInTheDocument();
    });

    it('opens new project dialog when empty state button clicked', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState());

      renderPage();

      expect(screen.queryByTestId('new-project-dialog')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트 만들기' }));

      expect(screen.getByTestId('new-project-dialog')).toBeInTheDocument();
    });
  });

  describe('project list', () => {
    it('renders project cards', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      expect(screen.getByText('~/my-project')).toBeInTheDocument();
      expect(screen.getByText('~/another-project')).toBeInTheDocument();
    });

    it('renders BMad badge for BMad projects', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      // Only the project card badge renders "BMad" (BrandLogo no longer contains "BMad" text)
      const bmadElements = screen.getAllByText('BMad v4');
      expect(bmadElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('pinned section & sort order', () => {
    it('renders pinned projects inside a collapsible section above the grid', () => {
      const projects = [
        { ...mockProjects[0] },
        { ...mockProjects[1], pinned: true },
      ];
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects }));

      renderPage();

      const section = screen.getByTestId('pinned-projects-section');
      expect(within(section).getByText('another-project')).toBeInTheDocument();
      expect(within(section).queryByText('my-project')).not.toBeInTheDocument();
      // Rest section header separates the pinned section from the plain grid
      expect(screen.getByTestId('rest-projects-toggle')).toHaveTextContent('일반 프로젝트');

      fireEvent.click(screen.getByTestId('pinned-projects-toggle'));
      expect(within(section).queryByText('another-project')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('pinned-projects-toggle'));
      expect(within(section).getByText('another-project')).toBeInTheDocument();
    });

    it('hides the pinned section when no project is pinned', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      expect(screen.queryByTestId('pinned-projects-section')).not.toBeInTheDocument();
      // Rest section renders even when it's the only group
      expect(screen.getByTestId('rest-projects-toggle')).toHaveTextContent('일반 프로젝트');
    });

    it('groups projects like the session list: pinned > active > unread > rest, first match wins', () => {
      const names = ['idle', 'finished', 'streaming', 'busy-pinned', 'both'];
      const projects = names.map((name): ProjectInfo => ({
        ...mockProjects[1],
        originalPath: `/Users/user/${name}`,
        projectSlug: name,
        pinned: name === 'busy-pinned',
      }));
      const statuses: Record<string, DashboardProjectStatus> = {
        finished: { projectSlug: 'finished', activeSessionCount: 0, totalSessionCount: 3, terminalCount: 0, unreadSessionCount: 2 },
        streaming: { projectSlug: 'streaming', activeSessionCount: 1, totalSessionCount: 3, terminalCount: 0 },
        'busy-pinned': { projectSlug: 'busy-pinned', activeSessionCount: 1, totalSessionCount: 3, terminalCount: 0, unreadSessionCount: 1 },
        both: { projectSlug: 'both', activeSessionCount: 1, totalSessionCount: 3, terminalCount: 0, unreadSessionCount: 1 },
      };
      mockGetProjectStatus.mockImplementation((slug: string) => statuses[slug]);
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects }));

      renderPage();

      const namesIn = (section: string) =>
        names.filter((name) => within(screen.getByTestId(`${section}-projects-section`)).queryByText(name));
      expect(namesIn('pinned')).toEqual(['busy-pinned']);
      expect(namesIn('active')).toEqual(['streaming', 'both']);
      expect(namesIn('unread')).toEqual(['finished']);
      expect(namesIn('rest')).toEqual(['idle']);
      expect(screen.getByTestId('active-projects-toggle')).toHaveTextContent('활성화됨');
      expect(screen.getByTestId('unread-projects-toggle')).toHaveTextContent('읽지 않음');

      const order = ['pinned', 'active', 'unread', 'rest'].map((s) => screen.getByTestId(`${s}-projects-section`));
      for (let i = 1; i < order.length; i++) {
        expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }

      fireEvent.click(screen.getByTestId('active-projects-toggle'));
      expect(within(screen.getByTestId('active-projects-section')).queryByText('streaming')).not.toBeInTheDocument();
      expect(localStorage.getItem('hammoc:activeProjectsCollapsed')).toBe('1');
    });

    it('moves a card to another section when its live status changes', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      const { rerender } = renderPage();
      expect(within(screen.getByTestId('rest-projects-section')).getByText('my-project')).toBeInTheDocument();
      expect(screen.queryByTestId('active-projects-section')).not.toBeInTheDocument();

      // useDashboard hands out a new lookup whenever a status event lands
      const streaming: DashboardProjectStatus = { projectSlug: 'abc123', activeSessionCount: 1, totalSessionCount: 5, terminalCount: 0 };
      mockUseDashboard.getProjectStatus = vi.fn((slug: string) => (slug === 'abc123' ? streaming : undefined));
      try {
        rerender(<BrowserRouter><ProjectListPage /></BrowserRouter>);
        expect(within(screen.getByTestId('active-projects-section')).getByText('my-project')).toBeInTheDocument();
        expect(within(screen.getByTestId('rest-projects-section')).queryByText('my-project')).not.toBeInTheDocument();
      } finally {
        mockUseDashboard.getProjectStatus = mockGetProjectStatus;
      }
    });

    it('sorts by display name when the sort select switches to name', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      // Default 'recent' keeps store order: my-project first
      const before = screen.getByText('my-project').compareDocumentPosition(screen.getByText('another-project'));
      expect(before & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      fireEvent.change(screen.getByTestId('project-sort-select'), { target: { value: 'name' } });

      // Name order: another-project < my-project
      const after = screen.getByText('another-project').compareDocumentPosition(screen.getByText('my-project'));
      expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(localStorage.getItem('hammoc:projectSortOrder')).toBe('name');
    });
  });

  describe('interactions', () => {
    it('fetches projects on mount', () => {
      renderPage();

      expect(mockFetchProjects).toHaveBeenCalledTimes(1);
    });

    it('calls window.location.reload on refresh button click', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      // Mock window.location.reload
      const reloadMock = vi.fn();
      Object.defineProperty(window, 'location', {
        value: { ...window.location, reload: reloadMock },
        writable: true,
      });

      renderPage();

      fireEvent.click(screen.getByLabelText('새로고침'));

      expect(reloadMock).toHaveBeenCalledTimes(1);
    });

    it('navigates to project detail on card click', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      // Click first project card
      const projectCards = screen.getAllByRole('button');
      // Find the project card (not the refresh/settings buttons)
      const projectCard = projectCards.find(btn =>
        btn.getAttribute('aria-label')?.includes('프로젝트:')
      );

      if (projectCard) {
        fireEvent.click(projectCard);
        expect(mockNavigate).toHaveBeenCalledWith('/project/abc123');
      }
    });
  });

  describe('header', () => {
    it('renders page title', () => {
      renderPage();

      expect(screen.getByRole('heading', { name: '프로젝트 리스트' })).toBeInTheDocument();
    });

    it('renders settings button', () => {
      renderPage();

      expect(screen.getByLabelText('설정')).toBeInTheDocument();
    });

    it('renders refresh button', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      expect(screen.getByLabelText('새로고침')).toBeInTheDocument();
    });

    it('renders new project button', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      expect(screen.getByRole('button', { name: '새 프로젝트' })).toBeInTheDocument();
    });

    it('opens new project dialog when header button clicked', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      expect(screen.queryByTestId('new-project-dialog')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트' }));

      expect(screen.getByTestId('new-project-dialog')).toBeInTheDocument();
    });
  });

  describe('new project dialog', () => {
    it('closes dialog when close button clicked', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      // Open dialog
      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트' }));
      expect(screen.getByTestId('new-project-dialog')).toBeInTheDocument();

      // Close dialog
      fireEvent.click(screen.getByRole('button', { name: '닫기' }));
      expect(screen.queryByTestId('new-project-dialog')).not.toBeInTheDocument();
    });

    it('navigates to new session when new project created', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      // Open dialog
      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트' }));

      // Simulate new project creation success
      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트 생성' }));

      expect(mockNavigate).toHaveBeenCalledWith('/project/new-project-slug');
    });

    it('navigates to existing project session list', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      // Open dialog
      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트' }));

      // Simulate existing project navigation
      fireEvent.click(screen.getByRole('button', { name: '기존 프로젝트' }));

      expect(mockNavigate).toHaveBeenCalledWith('/project/existing-slug');
    });

    // RU-13.6 v2 verify30 #40 (Story 9.2 AC6): a failed install tells how to install it again —
    // only when the card menu's "Install methodology" can succeed.
    it('a failed create-time methodology install names the card menu item to retry with', () => {
      const info = vi.spyOn(toast, 'info');
      renderPage();
      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트' }));

      act(() => _capturedDialogProps!.onSuccess('new-project-slug', false, '방법론 설치 중 오류가 발생했습니다.', 'METHODOLOGY_SETUP_FAILED'));

      const message = info.mock.calls[0][0] as string;
      expect(message).toContain('방법론 설치 중 오류가 발생했습니다.');
      expect(message).toContain("'방법론 설치'");
      expect(mockNavigate).toHaveBeenCalledWith('/project/new-project-slug');
    });

    it('a refused install (home folder) gets no retry hint — the card menu would refuse it too', () => {
      const info = vi.spyOn(toast, 'info');
      renderPage();
      fireEvent.click(screen.getByRole('button', { name: '새 프로젝트' }));

      act(() => _capturedDialogProps!.onSuccess('new-project-slug', false, '홈 폴더에는 방법론을 설치할 수 없습니다.', 'METHODOLOGY_HOME_REFUSED'));

      const message = info.mock.calls[0][0] as string;
      expect(message).toContain('홈 폴더에는 방법론을 설치할 수 없습니다.');
      expect(message).not.toContain("'방법론 설치'");
    });
  });

  describe('dashboard integration (Story 20.3)', () => {
    const dashboardStatusA: DashboardProjectStatus = {
      projectSlug: 'abc123',
      activeSessionCount: 2,
      totalSessionCount: 5,
      terminalCount: 1,
    };

    const dashboardStatusB: DashboardProjectStatus = {
      projectSlug: 'def456',
      activeSessionCount: 1,
      totalSessionCount: 3,
      terminalCount: 0,
    };

    it('renders DashboardSummaryBar with totals from useDashboard hook', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      mockUseDashboard.totals = { totalSessions: 10, activeSessions: 3, runnersRunning: 0, terminals: 1 };

      renderPage();

      // DashboardSummaryBar renders card layout with labels and values
      const summary = screen.getByRole('status', { name: '대시보드 요약' });
      expect(summary).toBeInTheDocument();
      expect(within(summary).getByText('활성')).toBeInTheDocument();
      expect(within(summary).getByText('터미널')).toBeInTheDocument();
      expect(within(summary).getByText('프로젝트')).toBeInTheDocument();

      // Reset
      mockUseDashboard.totals = { totalSessions: 0, activeSessions: 0, runnersRunning: 0, terminals: 0 };
    });

    it('passes correct dashboardStatus to each ProjectCard via getProjectStatus', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      mockGetProjectStatus.mockImplementation((slug: string) => {
        if (slug === 'abc123') return dashboardStatusA;
        if (slug === 'def456') return dashboardStatusB;
        return undefined;
      });

      renderPage();

      // getProjectStatus should be called for each project
      expect(mockGetProjectStatus).toHaveBeenCalledWith('abc123');
      expect(mockGetProjectStatus).toHaveBeenCalledWith('def456');
    });

    it('preserves existing project list functionality with dashboard wired', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      mockUseDashboard.totals = { totalSessions: 5, activeSessions: 1, runnersRunning: 0, terminals: 0 };

      renderPage();

      // Project cards still render
      expect(screen.getByText('~/my-project')).toBeInTheDocument();
      expect(screen.getByText('~/another-project')).toBeInTheDocument();

      // Navigation still works
      const projectCards = screen.getAllByRole('button');
      const projectCard = projectCards.find(btn =>
        btn.getAttribute('aria-label')?.includes('프로젝트:')
      );
      if (projectCard) {
        fireEvent.click(projectCard);
        expect(mockNavigate).toHaveBeenCalledWith('/project/abc123');
      }

      // Reset
      mockUseDashboard.totals = { totalSessions: 0, activeSessions: 0, runnersRunning: 0, terminals: 0 };
    });

    it('DashboardSummaryBar always renders even when all totals are zero', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      mockUseDashboard.totals = { totalSessions: 0, activeSessions: 0, runnersRunning: 0, terminals: 0 };

      renderPage();

      // DashboardSummaryBar should always render
      expect(screen.getByRole('status', { name: '대시보드 요약' })).toBeInTheDocument();
    });
  });

  describe('Representative residence (Story 60.1)', () => {
    const residence: ProjectInfo = {
      originalPath: '/Users/user/.hammoc/representative',
      projectSlug: '-Users-user--hammoc-representative',
      sessionCount: 4,
      lastModified: '2026-02-01T11:00:00Z',
      methodology: 'none',
      isBmadProject: false,
      isRepresentativeResidence: true,
    };

    it('never shows the residence as a card, in the project count, or in the hidden count', () => {
      vi.mocked(useProjectStore).mockReturnValue(
        createMockState({ projects: [residence, ...mockProjects, { ...mockProjects[1], projectSlug: 'hid', hidden: true }] }),
      );

      renderPage();

      expect(mockGetProjectStatus).not.toHaveBeenCalledWith(residence.projectSlug);
      expect(mockGetProjectStatus).toHaveBeenCalledWith('abc123');
      const summary = screen.getByRole('status', { name: '대시보드 요약' });
      const projectsCard = within(summary).getByText('프로젝트').parentElement!;
      expect(within(projectsCard).getByText('2')).toBeInTheDocument();
    });

    it('stays out even with "show hidden" on', () => {
      vi.mocked(useProjectStore).mockReturnValue(
        createMockState({ projects: [{ ...residence, hidden: true }, ...mockProjects], showHidden: true }),
      );

      renderPage();

      expect(mockGetProjectStatus).not.toHaveBeenCalledWith(residence.projectSlug);
      expect(screen.getByText('~/my-project')).toBeInTheDocument();
    });

    it('shows the Hami card first, right above the summary bar, when projects are visible (BS-45)', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));

      renderPage();

      const card = screen.getByTestId('hami-card');
      const summary = screen.getByRole('status', { name: '대시보드 요약' });
      expect(card.nextElementSibling).toBe(summary);
    });

    it('BS-47: hides the card while the assistant is turned off', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      usePreferencesStore.setState({ preferences: { assistantEnabled: false } });

      renderPage();

      expect(screen.queryByTestId('hami-card')).not.toBeInTheDocument();
      usePreferencesStore.setState({ preferences: {} });
    });

    it('hides the card when no project is visible (the residence alone does not count)', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: [residence] }));

      renderPage();

      expect(screen.queryByTestId('hami-card')).not.toBeInTheDocument();
    });
  });

  // RU-09.2.1 v2 #16: the summary totals add up the dashboard status rows; no full status
  // response follows a delete, so the page drops the deleted project's row itself.
  describe('project delete × summary totals', () => {
    const deleteFirstCard = async () => {
      fireEvent.click(screen.getAllByRole('button', { name: '프로젝트 메뉴' })[0]);
      fireEvent.click(screen.getByRole('menuitem', { name: '프로젝트 삭제' }));
      await act(async () => {
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
      });
    };

    it("a delete that succeeds removes the project's status row", async () => {
      const removeProject = vi.spyOn(useDashboardStore.getState(), 'removeProject').mockImplementation(() => {});
      const deleteProject = vi.fn().mockResolvedValue(true);
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: [mockProjects[0]], deleteProject }));
      renderPage();
      await deleteFirstCard();
      expect(deleteProject).toHaveBeenCalledWith('abc123', false);
      expect(removeProject).toHaveBeenCalledWith('abc123');
      removeProject.mockRestore();
    });

    it('a refused delete leaves the row', async () => {
      const removeProject = vi.spyOn(useDashboardStore.getState(), 'removeProject').mockImplementation(() => {});
      const deleteProject = vi.fn().mockResolvedValue(false);
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: [mockProjects[0]], deleteProject }));
      renderPage();
      await deleteFirstCard();
      expect(deleteProject).toHaveBeenCalled();
      expect(removeProject).not.toHaveBeenCalled();
      removeProject.mockRestore();
    });
  });

  // RU-09.2.1 v2 verify18 #27: the narrow-screen ⋮ menu (role="menu") closes on Escape
  describe('overflow menu', () => {
    it.each([
      ['with projects', mockProjects],
      ['with no projects', []],
    ])('closes on Escape (%s)', (_label, projects) => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects }));
      renderPage();
      const toggle = screen.getAllByRole('button', { name: '메뉴' })[0];
      fireEvent.click(toggle);
      expect(screen.getByRole('menu')).toBeInTheDocument();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });
  });

  // RU-09.2.1 v2 #30: jsdom computes no stacking, so this is a fence on the
  // z values only — the layout sweep (Z-02-01) is the real check. The list box
  // makes no stacking context, so the cards' kebab wrappers (z-10, and z-20 on
  // the open card) compete with the sticky header in the page's root layer;
  // the header must outrank them, yet stay under the dialogs (z-50).
  describe('header stacking (RU-09.2.1 v2 #30)', () => {
    const zOf = (el: Element | null): number => {
      const m = el?.className.toString().match(/(?:^|\s)z-(\d+)(?:\s|$)/);
      if (!m) throw new Error(`no z class on ${el?.outerHTML.slice(0, 80)}`);
      return Number(m[1]);
    };

    it('main header sits above every card kebab wrapper and the open card', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      const { container } = renderPage();
      const header = container.querySelector('header');
      const kebabs = screen.getAllByRole('button', { name: '프로젝트 메뉴' });
      expect(kebabs.length).toBeGreaterThan(0);
      for (const k of kebabs) expect(zOf(header)).toBeGreaterThan(zOf(k.parentElement));
      fireEvent.click(kebabs[0]);
      const openCard = kebabs[0].parentElement!.parentElement;
      expect(zOf(header)).toBeGreaterThan(zOf(openCard));
      expect(zOf(header)).toBeLessThan(50);
    });

    it('error-state header uses the same layer', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ error: '에러 발생' }));
      const { container } = renderPage();
      const z = zOf(container.querySelector('header'));
      expect(z).toBeGreaterThan(20);
      expect(z).toBeLessThan(50);
    });
  });

  // Story 66.4 (AC 1, 3): where the list shown stands, said in the header; a re-read dims the
  // cards but never their status line; the summary numbers dim while a card is not confirmed.
  describe('list states (Story 66.4)', () => {
    const NOW = new Date('2026-02-01T12:00:00Z').getTime();

    afterEach(() => {
      mockUseDashboard.projectStatusCheck = () => 'confirmed';
    });

    it('a failed read with a list drawn: the list stays, the header says when it was last confirmed — no error screen', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({
        projects: mockProjects, error: '에러 발생', listSource: { origin: 'server', asOf: NOW - 60_000 },
      } as never));
      renderPage();
      expect(screen.queryByText('오류가 발생했습니다')).toBeNull();
      expect(screen.getByText('~/my-project')).toBeInTheDocument();
      expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'failed');
    });

    it('a failed read with nothing drawn: the error screen, as before', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ error: '에러 발생', listSource: null } as never));
      renderPage();
      expect(screen.getByText('오류가 발생했습니다')).toBeInTheDocument();
    });

    it('a stored copy drawn while the read failed: the copy is shown, marked offline', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({
        projects: mockProjects, error: '에러 발생', listSource: { origin: 'copy', asOf: NOW - 120_000 },
      } as never));
      renderPage();
      expect(screen.getByText('~/my-project')).toBeInTheDocument();
      expect(screen.getByTestId('list-state')).toHaveAttribute('data-list-state', 'offline');
      expect(screen.queryByText('오류가 발생했습니다')).toBeNull();
    });

    it('a slow re-read dims the cards after a moment — never their status line; a quick one changes nothing', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({
        projects: mockProjects, isRefreshing: true, listSource: { origin: 'server', asOf: NOW - 10_000 },
      } as never));
      mockUseDashboard.projectStatusCheck = () => 'checking';
      renderPage();
      const dimmable = () => screen.getAllByTestId('project-card-dimmable');
      expect(dimmable()[0].className).not.toContain('opacity-60');
      act(() => { vi.advanceTimersByTime(300); });
      for (const el of dimmable()) expect(el.className).toContain('opacity-60');
      for (const el of screen.getAllByTestId('project-card-meta')) expect(el.className).toContain('opacity-60');
      for (const line of screen.getAllByTestId('project-status-loading')) {
        expect(line.closest('[data-testid="project-card-dimmable"]')).toBeNull();
        expect(line.closest('.opacity-60')).toBeNull();
      }
    });

    it('a copy being read again does not dim (it is already marked as a copy)', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({
        projects: mockProjects, isRefreshing: true, listSource: { origin: 'copy', asOf: NOW - 120_000 },
      } as never));
      renderPage();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.getAllByTestId('project-card-dimmable')[0].className).not.toContain('opacity-60');
    });

    it('a card whose status could not be read says so in its status line', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      mockUseDashboard.projectStatusCheck = () => 'failed';
      renderPage();
      expect(screen.getAllByTestId('project-status-failed')).toHaveLength(2);
    });

    it('the summary numbers dim after a moment while a card is not confirmed, and not when all are', () => {
      vi.mocked(useProjectStore).mockReturnValue(createMockState({ projects: mockProjects }));
      mockUseDashboard.projectStatusCheck = () => 'checking';
      const { unmount } = renderPage();
      const summary = () => screen.getByRole('status', { name: '대시보드 요약' });
      expect(summary().querySelector('[data-dimmed]')).toBeNull();
      act(() => { vi.advanceTimersByTime(300); });
      expect(summary().querySelectorAll('[data-dimmed]').length).toBeGreaterThan(0);
      unmount();
      mockUseDashboard.projectStatusCheck = () => 'confirmed';
      renderPage();
      act(() => { vi.advanceTimersByTime(300); });
      expect(summary().querySelector('[data-dimmed]')).toBeNull();
    });
  });
});
