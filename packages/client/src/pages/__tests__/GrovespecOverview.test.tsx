/**
 * GrovespecOverview Tests
 * [Source: Story 42.2 - Task 6.1]
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrovespecOverview } from '../GrovespecOverview';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';
import { useProjectStore } from '../../stores/projectStore';
import type {
  GrovespecAnyStatusResponse,
  GrovespecNodeStatus,
  GrovespecStatusResponse,
  Methodology,
  ProjectInfo,
} from '@hammoc/shared';
import { grovespecStatusV2, grovespecStatusV2Unanswered } from '../../test-utils/grovespecV2Fixtures';
import { projectsApi } from '../../services/api/projects';

// Mock react-router-dom (useParams for the page, useNavigate for the next-step card)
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

// Engine-selector availability probes (MethodologyEngineSelect) — settled and
// available, so the selector renders inert and no test here needs to care.
vi.mock('../../hooks/useCliStatus', () => ({
  useCliStatus: () => ({ isAvailable: true, isLoading: false }),
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({
    codexStatus: { cliInstalled: true, authenticated: true },
    isLoading: false,
  }),
}));

// Mock ProjectOverviewPage sentinel
vi.mock('../ProjectOverviewPage.js', () => ({
  ProjectOverviewPage: () => <div data-testid="project-overview-page">Base Overview</div>,
}));

// Mock uuid
vi.mock('../../utils/uuid.js', () => ({
  generateUUID: () => 'mock-uuid-1234',
}));

function emptyCounts(): Record<GrovespecNodeStatus, number> {
  return { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 };
}

const mockGrovespecData: GrovespecStatusResponse = {
  config: {
    paths: {
      brief: 'docs/brief.md',
      tree: 'docs/tree.md',
      conventions: 'docs/conventions.md',
      tasks: 'docs/tasks',
      ref: 'docs/ref',
      findings: 'docs/findings.md',
      restructuring: 'docs/restructuring.md',
      review: '.grovespec/review',
    },
  },
  tree: [
    {
      id: 'TASK-1',
      name: 'root',
      status: 'done',
      blockedBy: [],
      children: [
        { id: 'TASK-2', name: 'auth', status: 'approved', blockedBy: [], children: [] },
      ],
    },
  ],
  derived: {
    statusCounts: { ...emptyCounts(), done: 1, approved: 1 },
    progress: { done: 1, total: 2 },
    nodeCount: 2,
    maxDepth: 2,
    actionableIds: ['TASK-2'],
    confirmGateIds: [],
    escalated: [],
  },
  reviews: [],
  specDocs: {
    brief: { exists: true, path: 'docs/brief.md' },
    conventions: { exists: true, path: 'docs/conventions.md' },
    tree: { exists: true, path: 'docs/tree.md' },
    ref: { exists: false, path: 'docs/ref', fileCount: 0 },
    findings: { exists: false, path: 'docs/findings.md' },
    restructuring: { exists: false, path: 'docs/restructuring.md' },
    taskFileCount: 2,
  },
};

function makeProject(methodology: Methodology): ProjectInfo {
  return {
    originalPath: '/Users/user/proj',
    projectSlug: 'test-slug',
    sessionCount: 0,
    lastModified: '2026-07-23T00:00:00Z',
    methodology,
    isBmadProject: methodology === 'bmad',
  };
}

const mockRetry = vi.fn();

function setupMocks(opts: {
  project: ProjectInfo;
  data?: GrovespecAnyStatusResponse | null;
  envelopeMethodology?: Methodology;
  isLoading?: boolean;
  isRefreshing?: boolean;
  error?: string | null;
}) {
  vi.mocked(useProjectStore).mockReturnValue({
    projects: [opts.project],
  } as ReturnType<typeof useProjectStore>);

  const methodology = opts.data ? (opts.envelopeMethodology ?? 'grovespec') : null;
  vi.mocked(useMethodologyStatus).mockReturnValue({
    data: opts.data && methodology ? { methodology, status: opts.data } : null,
    methodology,
    status: opts.data ?? null,
    isLoading: opts.isLoading ?? false,
    isRefreshing: opts.isRefreshing ?? false,
    error: opts.error ?? null,
    retry: mockRetry,
  });
}

describe('GrovespecOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the GroveSpec skeleton during loading alongside the base overview', () => {
    setupMocks({ project: makeProject('grovespec'), isLoading: true });

    const { container } = render(<GrovespecOverview runs={null} />);

    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('shows the inline error card with retry on fetch failure', () => {
    setupMocks({ project: makeProject('grovespec'), error: '스캔 실패' });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('GroveSpec 현황 로드 실패')).toBeInTheDocument();
    expect(screen.getByText('스캔 실패')).toBeInTheDocument();

    fireEvent.click(screen.getByText('다시 시도'));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  // ISSUE-124: cached data + refetch failure → stale notice, not the red error card
  it('shows the stale notice instead of the error card when cached data is visible', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData, error: '스캔 실패' });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByTestId('methodology-stale-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('methodology-load-error')).not.toBeInTheDocument();
    expect(screen.queryByText('GroveSpec 현황 로드 실패')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /grovespec implement → TASK-2/ })).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
  });

  it('renders the summary card and next-step card on success', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData });

    render(<GrovespecOverview runs={null} />);

    // Summary: badge + progress
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    // Next steps: the approved node's implement recommendation
    expect(screen.getByText('grovespec implement → TASK-2 · auth')).toBeInTheDocument();
    // Work tree card joined below the next steps (Story 42.3)
    expect(screen.getByText('스펙 트리 (Grove)')).toBeInTheDocument();
    // Spec docs card shares the 2-col grid with the tree card (Story 42.4)
    expect(screen.getByText('스펙 문서')).toBeInTheDocument();
    // Base overview still present
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('renders no GroveSpec cards for non-GroveSpec projects and skips the fetch', () => {
    setupMocks({ project: makeProject('none') });

    render(<GrovespecOverview runs={null} />);

    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
    // Gated hook call: undefined slug → no fetch
    expect(vi.mocked(useMethodologyStatus)).toHaveBeenCalledWith(undefined, { pollIntervalMs: 5000 });
  });

  it('renders no cards when the envelope discriminator mismatches the store (external transition guard)', () => {
    // Store still says grovespec but the endpoint re-resolved to bmad on disk.
    setupMocks({
      project: makeProject('grovespec'),
      data: mockGrovespecData,
      envelopeMethodology: 'bmad',
    });

    render(<GrovespecOverview runs={null} />);

    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('surfaces parseErrors as the amber banner with file and source', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: {
        ...mockGrovespecData,
        parseErrors: [
          { source: 'task', file: 'docs/tasks/TASK-7.md', message: 'bad frontmatter' },
        ],
      },
    });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByText('GroveSpec 아티팩트 파싱 오류')).toBeInTheDocument();
    expect(
      screen.getByText('아티팩트 1개 파싱에 실패해 현황이 불완전할 수 있습니다. 해당 파일을 확인하세요:'),
    ).toBeInTheDocument();
    expect(screen.getByText('docs/tasks/TASK-7.md')).toBeInTheDocument();
    // Cards still render around the banner (degraded, not failed)
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
  });

  // Format-version gate (FORMATS.md "The format version", GroveSpec 0.26.0)

  it('a closed gate (mismatch) shows the version banner and blocks every card', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: {
        ...mockGrovespecData,
        formatVersion: { state: 'mismatch', declared: '3' },
        parseErrors: [
          { source: 'config', file: '.grovespec/config.yaml', message: "declares format version '3'" },
        ],
      },
    });

    render(<GrovespecOverview runs={null} />);

    const banner = screen.getByTestId('grovespec-version-banner-mismatch');
    expect(screen.getByText('포맷 버전 불일치')).toBeInTheDocument();
    // The banner names what this dashboard reads — both formats, in the reader's list form.
    expect(banner).toHaveTextContent("포맷 버전 '3'을(를) 선언했지만");
    expect(banner).toHaveTextContent('읽을 수 있는 포맷은 1 및 2입니다');
    // The refusal line rides the parse notice (the weavedoc pairing)…
    expect(screen.getByTestId('grovespec-parse-notice')).toBeInTheDocument();
    // …and the cards are blocked: no summary badge, no tree, no spec docs.
    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
    expect(screen.queryByText('스펙 트리 (Grove)')).not.toBeInTheDocument();
    expect(screen.queryByText('스펙 문서')).not.toBeInTheDocument();
  });

  it('a duplicate version declaration (ambiguous) blocks the cards with the red banner', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: { ...mockGrovespecData, formatVersion: { state: 'ambiguous', declared: null } },
    });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByTestId('grovespec-version-banner-ambiguous')).toBeInTheDocument();
    expect(screen.getByText('버전 선언 중복')).toBeInTheDocument();
    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
  });

  it('pre-versioning renders a non-blocking advisory with the cards intact', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: { ...mockGrovespecData, formatVersion: { state: 'pre-versioning', declared: null } },
    });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByTestId('grovespec-version-advisory')).toBeInTheDocument();
    // Cards still render — the contract reads a pre-versioning install as format 1.
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
  });

  it('a pre-gate payload without formatVersion renders exactly as before (supported)', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData });

    render(<GrovespecOverview runs={null} />);

    expect(screen.queryByTestId('grovespec-version-advisory')).not.toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-version-banner-mismatch')).not.toBeInTheDocument();
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
  });

  // Format 2 (GroveSpec 1.0) — its own cards behind the same gate and notices.

  it('renders the format-2 cards for a GroveSpec 1.0 project, and none of the format-1 ones', () => {
    setupMocks({ project: makeProject('grovespec'), data: grovespecStatusV2() });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
    expect(screen.getByText('33%')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-v2-package-counts')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-next-v2')).toHaveTextContent('작업 패키지 WP-1 구현 · the totals row');
    expect(screen.getByTestId('grovespec-packages-card')).toBeInTheDocument();
    expect(screen.getByText('스펙 트리 (Grove)')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-docs-v2')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-loop-ask')).toBeInTheDocument();
    // A format-2 payload is no format-1 status: neither the gate advisory nor the runtime banner.
    expect(screen.queryByTestId('grovespec-version-advisory')).not.toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-runtime-problem')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('says once, above the cards, that the format-2 runtime did not answer — the file-read cards still render', () => {
    const problem = 'status --json exited 1: config.yaml: version 2 needs runtime 1.0';
    setupMocks({ project: makeProject('grovespec'), data: grovespecStatusV2Unanswered(problem) });

    render(<GrovespecOverview runs={null} />);

    const banner = screen.getByTestId('grovespec-runtime-problem');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('GroveSpec 런타임이 응답하지 않았습니다');
    expect(banner).toHaveTextContent('응답할 때까지 알 수 없습니다 — 비어 있는 것이 아닙니다.');
    expect(banner).toHaveTextContent(problem);
    expect(screen.getAllByText(problem)).toHaveLength(1);
    // The runtime's refusal also rides the parse notice, as every unreadable source does.
    expect(screen.getByTestId('grovespec-parse-notice')).toHaveTextContent('.grovespec/config.yaml');
    expect(screen.getByText('스펙 트리 (Grove)')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-docs-v2')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-next-v2')).toHaveTextContent('다음 단계를 정하지 못하는 이유 진단');
  });

  it('a closed gate blocks the format-2 cards too', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: { ...grovespecStatusV2(), formatVersion: { state: 'mismatch', declared: '3' } },
    });

    render(<GrovespecOverview runs={null} />);

    expect(screen.getByTestId('grovespec-version-banner-mismatch')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-next-v2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-packages-card')).not.toBeInTheDocument();
  });

  // BS-52 — a newer bundled GroveSpec, offered above the cards of either format.

  it('offers a newer bundled GroveSpec for a format-1 and a format-2 project', () => {
    setupMocks({ project: makeProject('grovespec'), data: { ...mockGrovespecData, upgrade: { from: '0.30.1', to: '1.0.0', migrates: true } } });
    const { unmount } = render(<GrovespecOverview runs={null} />);
    expect(screen.getByTestId('grovespec-upgrade-offer')).toHaveTextContent('GroveSpec 1.0.0');
    unmount();
    setupMocks({ project: makeProject('grovespec'), data: { ...grovespecStatusV2(), upgrade: { from: '1.0.0', to: '1.0.1', migrates: false } } });
    render(<GrovespecOverview runs={null} />);
    expect(screen.getByTestId('grovespec-upgrade-offer')).toHaveTextContent('GroveSpec 1.0.1');
  });

  it('offers nothing without an offer, and nothing behind a closed gate', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData });
    const { unmount } = render(<GrovespecOverview runs={null} />);
    expect(screen.queryByTestId('grovespec-upgrade-offer')).not.toBeInTheDocument();
    unmount();
    setupMocks({
      project: makeProject('grovespec'),
      data: { ...mockGrovespecData, formatVersion: { state: 'mismatch', declared: '3' }, upgrade: { from: '0.30.1', to: '1.0.0', migrates: true } },
    });
    render(<GrovespecOverview runs={null} />);
    expect(screen.queryByTestId('grovespec-upgrade-offer')).not.toBeInTheDocument();
  });

  it('keeps the outcome on screen when the upgrade turns the format-1 answer into a format-2 one', async () => {
    const upgrade = vi.spyOn(projectsApi, 'upgradeGrovespec').mockResolvedValueOnce({
      upgraded: true,
      from: '0.30.1',
      to: '1.0.0',
      commits: [{ sha: 'aaaaaaa1111', subject: 'chore(grovespec): upgrade GroveSpec 0.30.1 -> 1.0.0 (runtime and skills)' }],
    });
    setupMocks({ project: makeProject('grovespec'), data: { ...mockGrovespecData, upgrade: { from: '0.30.1', to: '1.0.0', migrates: true } } });
    const { rerender } = render(<GrovespecOverview runs={null} />);
    fireEvent.click(screen.getByTestId('grovespec-upgrade-button'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '올리기' }));
    expect(await screen.findByTestId('grovespec-upgrade-done')).toBeInTheDocument();
    expect(mockRetry).toHaveBeenCalled();
    // The next status read answers as format 2, without an offer.
    setupMocks({ project: makeProject('grovespec'), data: grovespecStatusV2() });
    rerender(<GrovespecOverview runs={null} />);
    expect(screen.getByTestId('grovespec-next-v2')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-upgrade-done')).toBeInTheDocument();
    upgrade.mockRestore();
  });
});
