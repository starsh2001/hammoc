/**
 * MethodologyOverview Tests
 * [Source: Story 43.3 - Task 5.2]
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MethodologyOverview } from '../MethodologyOverview';
import { useProjectStore } from '../../stores/projectStore';
import { projectsApi } from '../../services/api/projects';
import { toast } from 'sonner';
import type { Methodology, ProjectInfo } from '@hammoc/shared';

// Mock react-router-dom useParams (same pattern as BmadOverview.test.tsx)
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useParams: () => ({ projectSlug: 'test-slug' }),
  };
});

// Mock the project store
vi.mock('../../stores/projectStore.js');

// The banner's dashboard switch persists through the settings PATCH and then
// refetches the list — both seams mocked at module level.
vi.mock('../../services/api/projects.js', () => ({
  projectsApi: { updateSettings: vi.fn().mockResolvedValue({}) },
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// Mock the overview components with sentinels so we can assert which one renders
// (and the runner list handed in — Story 66.1).
vi.mock('../BmadOverview.js', () => ({
  BmadOverview: ({ runs }: { runs?: unknown }) => (
    <div data-testid="bmad-overview" data-runs={JSON.stringify(runs)}>BMad Overview</div>
  ),
}));
vi.mock('../GrovespecOverview.js', () => ({
  GrovespecOverview: () => <div data-testid="grovespec-overview">GroveSpec Overview</div>,
}));
vi.mock('../WeavedocOverview.js', () => ({
  WeavedocOverview: () => <div data-testid="weavedoc-overview">WeaveDoc Overview</div>,
}));
// The onboarding banner (Story BS-29) fetches on its own — a sentinel keeps
// the dispatcher tests about placement only.
vi.mock('../../components/overview/HarnessOnboardingBanner', () => ({
  HarnessOnboardingBanner: ({ projectSlug, engine }: { projectSlug: string; engine?: string }) => (
    <div data-testid="harness-onboarding-banner-sentinel" data-engine={engine ?? 'default'}>{projectSlug}</div>
  ),
}));
// The Codex hook notice (Story BS-40) also fetches on its own; the sentinel
// records whether any engine prop reached it (it must not get one).
vi.mock('../../components/overview/CodexHookApprovalNotice', () => ({
  CodexHookApprovalNotice: (props: { projectSlug: string }) => (
    <div data-testid="codex-hook-notice-sentinel" data-props={Object.keys(props).sort().join(',')}>{props.projectSlug}</div>
  ),
}));
// The stopped-runs notice (2026-10-21) shows the runner list this page reads (Story 66.1).
vi.mock('../../components/overview/RunnerStopsNotice', () => ({
  RunnerStopsNotice: ({ projectSlug, rows }: { projectSlug: string; rows: unknown }) => (
    <div data-testid="runner-stops-notice-sentinel" data-rows={JSON.stringify(rows)}>{projectSlug}</div>
  ),
}));
// The page's one runner-list read (Story 66.1) — the real hook on a mocked API and socket.
const runnerApi = vi.hoisted(() => ({ listInstances: vi.fn() }));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: runnerApi }));
const socketListeners = vi.hoisted(() => new Map<string, Set<(arg?: unknown) => void>>());
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (arg?: unknown) => void) => {
      if (!socketListeners.has(event)) socketListeners.set(event, new Set());
      socketListeners.get(event)!.add(cb);
    },
    off: (event: string, cb: (arg?: unknown) => void) => { socketListeners.get(event)?.delete(cb); },
    emit: vi.fn(),
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
}));
// The dashboards' engine pick (Story BS-33) — stubbed so no status probe runs.
const engineChoiceMock = vi.hoisted(() => vi.fn(() => ({ engine: undefined as string | undefined })));
vi.mock('../../components/overview/MethodologyEngineSelect.js', () => ({
  useMethodologyEngineChoice: engineChoiceMock,
}));
vi.mock('../ProjectOverviewPage.js', () => ({
  ProjectOverviewPage: () => <div data-testid="project-overview-page">Project Overview</div>,
}));

const fetchProjectsMock = vi.fn().mockResolvedValue(undefined);

function setupProjects(projects: ProjectInfo[]) {
  vi.mocked(useProjectStore).mockReturnValue({
    projects,
  } as ReturnType<typeof useProjectStore>);
  // The switch handler reads fetchProjects off getState() (not the hook), so the
  // auto-mocked store function needs its getState wired too.
  (useProjectStore as unknown as { getState: () => unknown }).getState = vi.fn(() => ({
    fetchProjects: fetchProjectsMock,
  }));
}

function makeProject(methodology: Methodology): ProjectInfo {
  return {
    originalPath: '/Users/user/proj',
    projectSlug: 'test-slug',
    sessionCount: 0,
    lastModified: '2026-07-19T00:00:00Z',
    methodology,
    isBmadProject: methodology === 'bmad',
  };
}

describe('MethodologyOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketListeners.clear();
    runnerApi.listInstances.mockResolvedValue({ instances: [] });
  });

  it('reads the runner list once for the stop notice and the dashboard, and once per reconnect (Story 66.1)', async () => {
    setupProjects([makeProject('bmad')]);
    const rows = [{ instanceId: 'run-1', status: 'paused' }];
    runnerApi.listInstances.mockResolvedValue({ instances: rows });
    render(<MethodologyOverview />);

    await waitFor(() =>
      expect(screen.getByTestId('runner-stops-notice-sentinel')).toHaveAttribute('data-rows', JSON.stringify(rows))
    );
    expect(screen.getByTestId('bmad-overview')).toHaveAttribute('data-runs', JSON.stringify(rows));
    expect(runnerApi.listInstances).toHaveBeenCalledTimes(1);

    act(() => { for (const cb of [...(socketListeners.get('connect') ?? [])]) cb(); });
    await act(async () => {});

    expect(runnerApi.listInstances).toHaveBeenCalledTimes(2);
  });

  it('routes bmad projects to BmadOverview', () => {
    setupProjects([makeProject('bmad')]);
    render(<MethodologyOverview />);

    expect(screen.getByTestId('bmad-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('project-overview-page')).not.toBeInTheDocument();
  });

  it('falls back to ProjectOverviewPage for none', () => {
    setupProjects([makeProject('none')]);
    render(<MethodologyOverview />);

    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
    expect(screen.queryByTestId('bmad-overview')).not.toBeInTheDocument();
    expect(screen.queryByTestId('methodology-marker-unreadable')).not.toBeInTheDocument();
  });

  it('says a methodology folder could not be read instead of showing a plain none project (RU-04.1 #35)', () => {
    setupProjects([{ ...makeProject('none'), unreadableMethodologyMarkers: ['bmad'] }]);
    render(<MethodologyOverview />);

    const notice = screen.getByTestId('methodology-marker-unreadable');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('방법론 폴더를 읽을 수 없습니다');
    expect(notice).toHaveTextContent('BMad');
  });

  it('routes grovespec projects to GrovespecOverview (Story 42.2)', () => {
    setupProjects([makeProject('grovespec')]);
    render(<MethodologyOverview />);

    expect(screen.getByTestId('grovespec-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('bmad-overview')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-overview-page')).not.toBeInTheDocument();
  });

  // Every methodology in the enum now has an overlay, so there is no
  // "unimplemented methodology" case left to cover — the `default:` branch is
  // exercised by the `none` and not-loaded cases above and below. Casting a
  // fake enum value back in would only test TypeScript.
  it('routes weavedoc projects to WeavedocOverview (Story 45.2)', () => {
    setupProjects([makeProject('weavedoc')]);
    render(<MethodologyOverview />);

    expect(screen.getByTestId('weavedoc-overview')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-overview')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-overview-page')).not.toBeInTheDocument();
  });

  it('falls back to ProjectOverviewPage when the project is not loaded (find → undefined)', () => {
    setupProjects([]);
    render(<MethodologyOverview />);

    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
    expect(screen.queryByTestId('bmad-overview')).not.toBeInTheDocument();
  });

  // Story 48.3 - the coexistence banner lives in the dispatcher so it precedes
  // whichever overview was routed to, including the `none` / not-loaded fallback.
  // Owner ask (2026-09-08): the banner is a PICKER, not just a notice — each
  // detected marker is a pill and clicking one switches the dashboard.
  it('renders the multiple-marker banner as a dashboard picker ALONGSIDE the routed overview', () => {
    setupProjects([{ ...makeProject('bmad'), detectedMethodologies: ['bmad', 'grovespec'] }]);
    render(<MethodologyOverview />);

    // Pin: the banner does not hijack routing — the overview still renders.
    expect(screen.getByTestId('bmad-overview')).toBeInTheDocument();
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('방법론 마커가 여러 개 감지되었습니다');
    // Brand labels, not raw enum values.
    expect(banner).toHaveTextContent('BMad v4, GroveSpec');
    // The file clean-up route is still named (the picker changes DISPLAY only).
    expect(banner).toHaveTextContent('방법론 전환');
    // One pill per detected marker; the routed one is the checked radio.
    expect(screen.getByTestId('methodology-dashboard-bmad')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('methodology-dashboard-grovespec')).toHaveAttribute('aria-checked', 'false');
  });

  it('clicking another pill persists the pick as methodologyOverride and refetches the list', async () => {
    setupProjects([{ ...makeProject('bmad'), detectedMethodologies: ['bmad', 'grovespec'] }]);
    render(<MethodologyOverview />);

    fireEvent.click(screen.getByTestId('methodology-dashboard-grovespec'));

    await waitFor(() =>
      expect(projectsApi.updateSettings).toHaveBeenCalledWith('test-slug', {
        methodologyOverride: 'grovespec',
      }),
    );
    // The refetch is what makes THIS dispatcher re-route (methodology arrives anew).
    await waitFor(() => expect(fetchProjectsMock).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('clicking the already-active pill is a no-op (no PATCH, no refetch)', async () => {
    setupProjects([{ ...makeProject('bmad'), detectedMethodologies: ['bmad', 'weavedoc'] }]);
    render(<MethodologyOverview />);

    fireEvent.click(screen.getByTestId('methodology-dashboard-bmad'));

    await new Promise((r) => setTimeout(r, 20));
    expect(projectsApi.updateSettings).not.toHaveBeenCalled();
    expect(fetchProjectsMock).not.toHaveBeenCalled();
  });

  it('a failed switch states it (toast) instead of silently staying put', async () => {
    vi.mocked(projectsApi.updateSettings).mockRejectedValueOnce(new Error('boom'));
    setupProjects([{ ...makeProject('bmad'), detectedMethodologies: ['bmad', 'weavedoc'] }]);
    render(<MethodologyOverview />);

    fireEvent.click(screen.getByTestId('methodology-dashboard-weavedoc'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('대시보드 전환에 실패했습니다.'));
    expect(fetchProjectsMock).not.toHaveBeenCalled();
  });

  // Story BS-29: one placement in the dispatcher covers every branch, below the
  // methodology picker and above the routed overview.
  it.each(['bmad', 'grovespec', 'weavedoc', 'none'] as const)(
    'places the harness onboarding banner exactly once for %s, between picker and overview',
    (m) => {
      setupProjects([{ ...makeProject(m), detectedMethodologies: ['bmad', 'grovespec'] }]);
      const { container } = render(<MethodologyOverview />);

      const sentinels = screen.getAllByTestId('harness-onboarding-banner-sentinel');
      expect(sentinels).toHaveLength(1);
      expect(sentinels[0]).toHaveTextContent('test-slug');
      const order = Array.from(container.querySelectorAll('[role="alert"], [data-testid$="-sentinel"], [data-testid$="-overview"], [data-testid="project-overview-page"]'));
      expect(order.map((el) => el.getAttribute('data-testid') ?? 'picker')).toEqual([
        'picker',
        'runner-stops-notice-sentinel',
        'harness-onboarding-banner-sentinel',
        'codex-hook-notice-sentinel',
        m === 'none' ? 'project-overview-page' : `${m}-overview`,
      ]);
    },
  );

  // Story BS-40: the Codex hook notice sits right under the onboarding banner on
  // every branch and ignores the engine pick.
  it.each(['bmad', 'grovespec', 'weavedoc', 'none'] as const)('mounts the Codex hook notice once, engine-free, for %s', (m) => {
    engineChoiceMock.mockReturnValue({ engine: 'claude' });
    setupProjects([makeProject(m)]);
    render(<MethodologyOverview />);

    const notices = screen.getAllByTestId('codex-hook-notice-sentinel');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveTextContent('test-slug');
    expect(notices[0]).toHaveAttribute('data-props', 'projectSlug');
    engineChoiceMock.mockReturnValue({ engine: undefined });
  });

  // 2026-10-21: this project's stopped runs head every dashboard, picker aside.
  it.each(['bmad', 'grovespec', 'weavedoc', 'none'] as const)('mounts the stopped-runs notice once for %s', (m) => {
    setupProjects([makeProject(m)]);
    render(<MethodologyOverview />);

    const notices = screen.getAllByTestId('runner-stops-notice-sentinel');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveTextContent('test-slug');
  });

  // Story BS-33: the banner follows the dashboard engine pick; the generic
  // overview shows no pick control, so there it follows the project default.
  it.each([
    ['bmad', 'codex'],
    ['grovespec', 'codex'],
    ['weavedoc', 'codex'],
    ['none', 'default'],
  ] as const)('passes the onboarding banner the engine pick for %s → %s', (m, expected) => {
    engineChoiceMock.mockReturnValue({ engine: 'codex' });
    setupProjects([makeProject(m)]);
    render(<MethodologyOverview />);

    expect(engineChoiceMock).toHaveBeenCalledWith('test-slug');
    expect(screen.getByTestId('harness-onboarding-banner-sentinel')).toHaveAttribute('data-engine', expected);
    engineChoiceMock.mockReturnValue({ engine: undefined });
  });

  it('renders no banner when the project carries no marker list', () => {
    setupProjects([makeProject('bmad')]);
    render(<MethodologyOverview />);

    expect(screen.getByTestId('bmad-overview')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
