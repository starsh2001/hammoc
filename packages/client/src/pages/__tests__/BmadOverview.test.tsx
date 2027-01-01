/**
 * BmadOverview Tests
 * [Source: Story 12.2 - Task 5.2]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BmadOverview } from '../BmadOverview';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';
import { useProjectStore } from '../../stores/projectStore';
import type { BmadStatusResponse } from '@hammoc/shared';
import type { ProjectInfo } from '@hammoc/shared';

// Mock react-router-dom
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useParams: () => ({ projectSlug: 'test-slug' }),
    useNavigate: () => mockNavigate,
  };
});

// Mock hooks and stores
vi.mock('../../hooks/useMethodologyStatus.js');
vi.mock('../../stores/projectStore.js');

// Mock ProjectOverviewPage
vi.mock('../ProjectOverviewPage.js', () => ({
  ProjectOverviewPage: () => <div data-testid="project-dashboard-page">Base Dashboard</div>,
}));

// Mock uuid
vi.mock('../../utils/uuid.js', () => ({
  generateUUID: () => 'mock-uuid-1234',
}));

// Engine-selector availability probes (MethodologyEngineSelect) — settled and
// available, so the selector renders inert (GrovespecOverview.test pattern).
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ isAvailable: true, isLoading: false }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: { cliInstalled: true, authenticated: true },
    isLoading: false,
  }),
}));

// The launch buttons' "already going" lists, read and empty — a list not read
// yet would (rightly) hold every start (RU-04.2.1 v2 #5).
vi.mock('../../hooks/useDashboardLaunches.js', () => ({
  useDashboardLaunches: () => ({ runs: [], sessions: [], forgetSession: vi.fn() }),
}));

// Session-start helper — the NextStepRecommender dispatch rides through it.
vi.mock('../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-uuid-1234'),
}));

// Mock DocumentStatusCard (Story 12.3)
vi.mock('../../components/overview/DocumentStatusCard.js', () => ({
  DocumentStatusCard: () => (
    <div role="region" aria-label="문서 현황">문서 현황</div>
  ),
}));

// Mock EpicProgressCard (Story 12.4)
vi.mock('../../components/overview/EpicProgressCard.js', () => ({
  EpicProgressCard: () => (
    <div role="region" aria-label="에픽 진행률">에픽 진행률</div>
  ),
}));

const mockBmadData: BmadStatusResponse = {
  config: { prdFile: 'docs/prd.md' },
  documents: {
    prd: { exists: true, path: 'docs/prd.md' },
    architecture: { exists: false, path: 'docs/architecture.md' },
    supplementary: [],
  },
  auxiliaryDocuments: [{ type: 'stories', path: 'docs/stories', fileCount: 3 }],
  epics: [
    {
      number: 1,
      name: 'Foundation',
      stories: [
        { file: '1.1.story.md', status: 'Done' },
        { file: '1.2.story.md', status: 'Done' },
        { file: '1.3.story.md', status: 'In Progress' },
      ],
    },
    {
      number: 2,
      name: 'Chat',
      stories: [
        { file: '2.1.story.md', status: 'Done' },
        { file: '2.2.story.md', status: 'Approved' },
      ],
    },
  ],
};

const bmadProject: ProjectInfo = {
  originalPath: '/Users/user/my-bmad-project',
  projectSlug: 'test-slug',
  sessionCount: 3,
  lastModified: '2026-02-22T10:00:00Z',
  isBmadProject: true,
};

const nonBmadProject: ProjectInfo = {
  originalPath: '/Users/user/plain-project',
  projectSlug: 'test-slug',
  sessionCount: 1,
  lastModified: '2026-02-22T10:00:00Z',
  isBmadProject: false,
};

const mockRetry = vi.fn();

function setupMocks(opts: {
  project: ProjectInfo;
  data?: BmadStatusResponse | null;
  isLoading?: boolean;
  error?: string | null;
}) {
  vi.mocked(useProjectStore).mockReturnValue({
    projects: [opts.project],
  } as ReturnType<typeof useProjectStore>);

  // BmadOverview now consumes the unified methodology-status hook and casts the
  // envelope's `status` back to BmadStatusResponse (Story 43.3 rewire). The
  // regression pin: swapping the data source leaves every render assertion below
  // unchanged.
  vi.mocked(useMethodologyStatus).mockReturnValue({
    data: opts.data ? { methodology: 'bmad', status: opts.data } : null,
    methodology: opts.data ? 'bmad' : null,
    status: opts.data ?? null,
    isLoading: opts.isLoading ?? false,
    isRefreshing: false,
    error: opts.error ?? null,
    retry: mockRetry,
  });
}

describe('BmadOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // TC-BD-1: BMad project renders BMad section + base dashboard
  it('renders BMad section with badge alongside base dashboard for BMad projects', () => {
    setupMocks({ project: bmadProject, data: mockBmadData });

    render(<BmadOverview runs={null} />);

    expect(screen.getByText('BMad v4')).toBeInTheDocument();
    expect(screen.getByTestId('project-dashboard-page')).toBeInTheDocument();
  });

  // TC-BD-2: Non-BMad project renders only base dashboard (no BMad section)
  it('renders only base dashboard for non-BMad projects', () => {
    setupMocks({ project: nonBmadProject });

    render(<BmadOverview runs={null} />);

    expect(screen.getByTestId('project-dashboard-page')).toBeInTheDocument();
    expect(screen.queryByText('BMad v4')).not.toBeInTheDocument();
  });

  // TC-BD-3: Loading shows BMad skeleton without blocking base dashboard
  it('shows BMad skeleton during loading alongside base dashboard', () => {
    setupMocks({ project: bmadProject, isLoading: true });

    const { container } = render(<BmadOverview runs={null} />);

    const pulseElements = container.querySelectorAll('.animate-pulse');
    expect(pulseElements.length).toBeGreaterThan(0);
    expect(screen.getByTestId('project-dashboard-page')).toBeInTheDocument();
  });

  // TC-BD-4: Error shows inline error without blocking base dashboard
  it('shows inline BMad error alongside base dashboard on error', () => {
    setupMocks({ project: bmadProject, error: '스캔 실패' });

    render(<BmadOverview runs={null} />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('스캔 실패')).toBeInTheDocument();
    expect(screen.getByTestId('project-dashboard-page')).toBeInTheDocument();
  });

  // ISSUE-124: cached data + refetch failure → stale notice, not the red error card
  it('shows the stale notice instead of the error card when cached data is visible', () => {
    setupMocks({ project: bmadProject, data: mockBmadData, error: '스캔 실패' });

    render(<BmadOverview runs={null} />);

    expect(screen.getByTestId('methodology-stale-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('methodology-load-error')).not.toBeInTheDocument();
    expect(screen.getByText('스캔 실패')).toBeInTheDocument();

    fireEvent.click(screen.getByText('다시 시도'));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  // TC-BD-5: Retry button calls retry()
  it('calls retry when retry button is clicked', () => {
    setupMocks({ project: bmadProject, error: '에러 발생' });

    render(<BmadOverview runs={null} />);

    fireEvent.click(screen.getByText('다시 시도'));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  // TC-BD-6: Success shows BMad cards with summary
  it('shows document status, epic progress, and summary on success', () => {
    setupMocks({ project: bmadProject, data: mockBmadData });

    render(<BmadOverview runs={null} />);

    // BMad badge
    expect(screen.getByText('BMad v4')).toBeInTheDocument();

    // Document status section (mocked DocumentStatusCard)
    expect(screen.getByText('문서 현황')).toBeInTheDocument();

    // Epic progress section (mocked EpicProgressCard)
    expect(screen.getByText('에픽 진행률')).toBeInTheDocument();

    // Summary card: overall progress percentage
    expect(screen.getByText('60%')).toBeInTheDocument();

    // Base dashboard still present
    expect(screen.getByTestId('project-dashboard-page')).toBeInTheDocument();
  });

  // RU-04.1 v2: what the provider could not read or validate is listed, not
  // left to pass as an empty card.
  it('lists provider parseErrors in a read-error notice', () => {
    setupMocks({
      project: bmadProject,
      data: {
        ...mockBmadData,
        parseErrors: [{ source: 'gates', file: 'docs/qa/gates', message: 'could not be read (EACCES) — shown as empty' }],
      },
    });

    render(<BmadOverview runs={null} />);

    const notice = screen.getByTestId('bmad-read-notice');
    expect(notice).toHaveTextContent('BMad v4 파일 읽기 오류');
    expect(notice).toHaveTextContent('docs/qa/gates');
    expect(notice).toHaveTextContent('could not be read (EACCES)');
  });

  // TC-BD-7: BMad section not rendered when data is null (non-BMad)
  it('does not render BMad cards for non-BMad projects', () => {
    setupMocks({ project: nonBmadProject });

    render(<BmadOverview runs={null} />);

    expect(screen.queryByText('문서 현황')).not.toBeInTheDocument();
    expect(screen.queryByText('에픽 진행률')).not.toBeInTheDocument();
  });

  // TC-BD-8: BMad skeleton visible during loading state
  it('shows skeleton during loading state', () => {
    setupMocks({ project: bmadProject, isLoading: true });

    const { container } = render(<BmadOverview runs={null} />);

    // Skeleton should render with animate-pulse
    expect(container.querySelector('.animate-pulse')).toBeInTheDocument();
  });

  // Run-engine selector (GroveSpec/WeaveDoc parity): rendered at the top of the
  // BMad section, and an explicit pick rides every launch below it. The PROMPT
  // stays untouched in both cases — the BMad slash/snippet form is
  // engine-agnostic (native on Claude, a wrapper-skill description literal on
  // Codex), so the pick only pins the engine.
  it('renders the engine selector and threads an explicit Codex pick into a recommendation dispatch', async () => {
    localStorage.clear();
    setupMocks({ project: bmadProject, data: mockBmadData });

    render(<BmadOverview runs={null} />);

    expect(screen.getByTestId('methodology-engine-select')).toBeInTheDocument();

    // Pick Codex, then click a recommendation button (architecture is missing
    // in the fixture, so the backend-arch snippet recommendation exists).
    fireEvent.click(screen.getByTestId('methodology-engine-codex'));
    const { startSessionWithPrompt } = await import('../../utils/startSessionWithPrompt');
    fireEvent.click(screen.getByText('백엔드 아키텍처'));

    expect(startSessionWithPrompt).toHaveBeenCalledTimes(1);
    const call = vi.mocked(startSessionWithPrompt).mock.calls[0][0];
    expect(call.engine).toBe('codex');
    expect(call.prompt).toBe('%create-backend-arch');

    localStorage.clear();
  });

  it('omits the engine from the dispatch when the selector stays on Default', async () => {
    localStorage.clear();
    setupMocks({ project: bmadProject, data: mockBmadData });

    render(<BmadOverview runs={null} />);
    const { startSessionWithPrompt } = await import('../../utils/startSessionWithPrompt');
    fireEvent.click(screen.getByText('백엔드 아키텍처'));

    expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].engine).toBeUndefined();
  });
});
