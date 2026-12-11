/**
 * GrovespecOverview Tests
 * [Source: Story 42.2 - Task 6.1]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GrovespecOverview } from '../GrovespecOverview';
import { useMethodologyStatus } from '../../hooks/useMethodologyStatus';
import { useProjectStore } from '../../stores/projectStore';
import type {
  GrovespecNodeStatus,
  GrovespecStatusResponse,
  Methodology,
  ProjectInfo,
} from '@hammoc/shared';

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
  data?: GrovespecStatusResponse | null;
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

    const { container } = render(<GrovespecOverview />);

    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('shows the inline error card with retry on fetch failure', () => {
    setupMocks({ project: makeProject('grovespec'), error: '스캔 실패' });

    render(<GrovespecOverview />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('GroveSpec 현황 로드 실패')).toBeInTheDocument();
    expect(screen.getByText('스캔 실패')).toBeInTheDocument();

    fireEvent.click(screen.getByText('다시 시도'));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  // ISSUE-124: cached data + refetch failure → stale notice, not the red error card
  it('shows the stale notice instead of the error card when cached data is visible', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData, error: '스캔 실패' });

    render(<GrovespecOverview />);

    expect(screen.getByTestId('methodology-stale-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('methodology-load-error')).not.toBeInTheDocument();
    expect(screen.queryByText('GroveSpec 현황 로드 실패')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /grovespec implement → TASK-2/ })).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
  });

  it('renders the summary card and next-step card on success', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData });

    render(<GrovespecOverview />);

    // Summary: badge + progress
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    // Next steps: the approved node's implement recommendation
    expect(screen.getByText('grovespec implement → TASK-2 · auth')).toBeInTheDocument();
    // Work tree card joined below the next steps (Story 42.3)
    expect(screen.getByText('작업 트리 (Grove)')).toBeInTheDocument();
    // Spec docs card shares the 2-col grid with the tree card (Story 42.4)
    expect(screen.getByText('스펙 문서')).toBeInTheDocument();
    // Base overview still present
    expect(screen.getByTestId('project-overview-page')).toBeInTheDocument();
  });

  it('renders no GroveSpec cards for non-GroveSpec projects and skips the fetch', () => {
    setupMocks({ project: makeProject('none') });

    render(<GrovespecOverview />);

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

    render(<GrovespecOverview />);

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

    render(<GrovespecOverview />);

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
        formatVersion: { state: 'mismatch', declared: '2' },
        parseErrors: [
          { source: 'config', file: '.grovespec/config.yaml', message: "declares format version '2'" },
        ],
      },
    });

    render(<GrovespecOverview />);

    expect(screen.getByTestId('grovespec-version-banner-mismatch')).toBeInTheDocument();
    expect(screen.getByText('포맷 버전 불일치')).toBeInTheDocument();
    // The refusal line rides the parse notice (the weavedoc pairing)…
    expect(screen.getByTestId('grovespec-parse-notice')).toBeInTheDocument();
    // …and the cards are blocked: no summary badge, no tree, no spec docs.
    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
    expect(screen.queryByText('작업 트리 (Grove)')).not.toBeInTheDocument();
    expect(screen.queryByText('스펙 문서')).not.toBeInTheDocument();
  });

  it('a duplicate version declaration (ambiguous) blocks the cards with the red banner', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: { ...mockGrovespecData, formatVersion: { state: 'ambiguous', declared: null } },
    });

    render(<GrovespecOverview />);

    expect(screen.getByTestId('grovespec-version-banner-ambiguous')).toBeInTheDocument();
    expect(screen.getByText('버전 선언 중복')).toBeInTheDocument();
    expect(screen.queryByText('GroveSpec')).not.toBeInTheDocument();
  });

  it('pre-versioning renders a non-blocking advisory with the cards intact', () => {
    setupMocks({
      project: makeProject('grovespec'),
      data: { ...mockGrovespecData, formatVersion: { state: 'pre-versioning', declared: null } },
    });

    render(<GrovespecOverview />);

    expect(screen.getByTestId('grovespec-version-advisory')).toBeInTheDocument();
    // Cards still render — the contract reads a pre-versioning install as format 1.
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
  });

  it('a pre-gate payload without formatVersion renders exactly as before (supported)', () => {
    setupMocks({ project: makeProject('grovespec'), data: mockGrovespecData });

    render(<GrovespecOverview />);

    expect(screen.queryByTestId('grovespec-version-advisory')).not.toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-version-banner-mismatch')).not.toBeInTheDocument();
    expect(screen.getByText('GroveSpec')).toBeInTheDocument();
  });
});
