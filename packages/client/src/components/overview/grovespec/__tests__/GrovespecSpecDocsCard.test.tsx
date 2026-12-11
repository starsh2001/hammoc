/**
 * GrovespecSpecDocsCard Tests
 * [Source: Story 42.4 - Task 2.5]
 *
 * Real i18n resources (ko forced by the test setup, 42.2 idiom); fileStore is
 * mocked with requestFileNavigation inside the selector state (42.3 idiom).
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GrovespecReviewCycle, GrovespecStatusResponse } from '@hammoc/shared';
import { GrovespecSpecDocsCard } from '../GrovespecSpecDocsCard';

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (
    selector: (state: { requestFileNavigation: (slug: string, path: string) => void }) => unknown,
  ) => selector({ requestFileNavigation: mockRequestFileNavigation }),
}));

function makeData(overrides?: {
  specDocs?: Partial<GrovespecStatusResponse['specDocs']>;
  reviews?: GrovespecReviewCycle[];
}): GrovespecStatusResponse {
  return {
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
    tree: [],
    derived: {
      statusCounts: { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 },
      progress: { done: 0, total: 0 },
      nodeCount: 0,
      maxDepth: 0,
      actionableIds: [],
      confirmGateIds: [],
      escalated: [],
    },
    reviews: overrides?.reviews ?? [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref', fileCount: 0 },
      findings: { exists: false, path: 'docs/findings.md' },
      restructuring: { exists: false, path: 'docs/restructuring.md' },
      taskFileCount: 6,
      ...overrides?.specDocs,
    },
  };
}

function cycle(overrides: Partial<GrovespecReviewCycle>): GrovespecReviewCycle {
  return {
    nodeId: 'TASK-1',
    kind: 'review',
    openIssues: [],
    adjudications: [],
    ...overrides,
  };
}

function renderCard(data: GrovespecStatusResponse = makeData()) {
  return render(<GrovespecSpecDocsCard data={data} projectSlug="test-slug" />);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GrovespecSpecDocsCard — core rows', () => {
  it('renders the three core documents with bold names and the core-count pill', () => {
    renderCard();

    expect(screen.getByText('스펙 문서')).toBeInTheDocument();
    expect(screen.getByText('핵심 3/3')).toBeInTheDocument();
    expect(screen.getByText('brief.md')).toBeInTheDocument();
    expect(screen.getByText('conventions.md')).toBeInTheDocument();
    expect(screen.getByText('tree.md')).toBeInTheDocument();
  });

  it('opens the file through the path button with the project slug and resolved path', () => {
    renderCard();

    fireEvent.click(screen.getByRole('button', { name: 'docs/brief.md' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'docs/brief.md');
  });

  it('renders the amber missing badge and no create button for an absent core document', () => {
    renderCard(makeData({ specDocs: { conventions: { exists: false, path: 'docs/conventions.md' } } }));

    expect(screen.getByText('핵심 2/3')).toBeInTheDocument();
    expect(screen.getByText('없음')).toBeInTheDocument();
    // No path button for the missing doc and no create-agent button anywhere
    expect(screen.queryByRole('button', { name: 'docs/conventions.md' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(2); // the two remaining path buttons only
  });
});

describe('GrovespecSpecDocsCard — ref row', () => {
  it('renders the frozen label and file count when ref/ exists', () => {
    renderCard(makeData({ specDocs: { ref: { exists: true, path: 'docs/ref', fileCount: 2 } } }));

    expect(screen.getByText('ref/ (고정)')).toBeInTheDocument();
    expect(screen.getByText('docs/ref · 2개')).toBeInTheDocument();
  });

  it('renders the gray optional circle without a count when ref/ is absent', () => {
    renderCard();

    expect(screen.getByText('ref/')).toBeInTheDocument();
    expect(screen.queryByText(/frozen/)).not.toBeInTheDocument();
  });
});

describe('GrovespecSpecDocsCard — deliverables / backlog', () => {
  it('renders the tasks directory with the node count', () => {
    renderCard();

    expect(screen.getByText('docs/tasks/')).toBeInTheDocument();
    expect(screen.getByText('6개 노드')).toBeInTheDocument();
  });

  it('draws one trailing slash for directory paths the server already ends in "/" (default config shape)', () => {
    const data = makeData();
    data.config.paths.tasks = 'docs/tasks/';
    data.config.paths.review = '.grovespec/review/';
    renderCard(data);

    expect(screen.getByText('docs/tasks/')).toBeInTheDocument();
    expect(screen.getByText('.grovespec/review/')).toBeInTheDocument();
    expect(screen.queryByText(/\/\/$/)).not.toBeInTheDocument();
  });

  it('marks a slash-less directory path as a directory with one trailing slash', () => {
    renderCard();

    expect(screen.getByText('docs/tasks/')).toBeInTheDocument();
    expect(screen.getByText('.grovespec/review/')).toBeInTheDocument();
  });

  it('omits findings and restructuring rows entirely when absent', () => {
    renderCard();

    expect(screen.queryByText('findings.md')).not.toBeInTheDocument();
    expect(screen.queryByText('restructuring.md')).not.toBeInTheDocument();
  });

  it('renders existing backlog files with their labels and opens them on path click', () => {
    renderCard(
      makeData({
        specDocs: {
          findings: { exists: true, path: 'docs/findings.md' },
          restructuring: { exists: true, path: 'docs/restructuring.md' },
        },
      }),
    );

    expect(screen.getByText('findings.md')).toBeInTheDocument();
    expect(screen.getByText('브라운필드 백로그 — 노드')).toBeInTheDocument();
    expect(screen.getByText('restructuring.md')).toBeInTheDocument();
    expect(screen.getByText('브라운필드 백로그 — 트리')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'docs/findings.md' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'docs/findings.md');
  });

  it('counts only in-progress review cycles, including the zero case', () => {
    const { unmount } = renderCard(
      makeData({
        reviews: [
          cycle({ status: 'in-progress' }),
          cycle({ nodeId: 'TASK-2', kind: 'verify', status: 'in-progress' }),
          cycle({ nodeId: 'TASK-3', status: 'passed' }),
          cycle({ nodeId: 'tree', kind: 'tree-verify', status: 'escalated' }),
        ],
      }),
    );
    expect(screen.getByText('리뷰 사이클 2개 진행')).toBeInTheDocument();
    unmount();

    renderCard();
    expect(screen.getByText('리뷰 사이클 0개 진행')).toBeInTheDocument();
  });

  it('gives directory rows (ref/, tasks/, review/) no buttons', () => {
    renderCard(makeData({ specDocs: { ref: { exists: true, path: 'docs/ref', fileCount: 2 } } }));

    // All buttons are the three core path buttons — none for directories.
    const buttons = screen.getAllByRole('button').map((b) => b.textContent);
    expect(buttons).toEqual(['docs/brief.md', 'docs/conventions.md', 'docs/tree.md']);
  });
});

describe('GrovespecSpecDocsCard — milestone records', () => {
  it('omits the row before any milestone closes', () => {
    renderCard();
    expect(screen.queryByTestId('grovespec-retro-records')).not.toBeInTheDocument();
  });

  it('lists each retro record and opens it', () => {
    const data = makeData();
    data.milestone = {
      records: [{ n: 1, path: '.grovespec/review/retro-1.md' }, { n: 2, path: '.grovespec/review/retro-2.md' }],
      owed: false,
      broken: null,
    };
    renderCard(data);
    fireEvent.click(screen.getByText('retro-2.md'));
    expect(screen.getByText('retro-1.md')).toBeInTheDocument();
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', '.grovespec/review/retro-2.md');
  });
});
