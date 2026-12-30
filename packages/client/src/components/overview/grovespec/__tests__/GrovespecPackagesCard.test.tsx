/**
 * GrovespecPackagesCard Tests — the work packages of a format-2 (GroveSpec 1.0)
 * project: each package as the runtime reads it, its members by name, its
 * works, its file, and the review of a package with a result record.
 *
 * Real i18n resources (ko forced by the test setup); synthetic payloads from
 * the client's format-2 fixture.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GrovespecReviewCycle, GrovespecReviewEvidence, GrovespecStatusResponseV2 } from '@hammoc/shared';
import { GrovespecPackagesCard } from '../GrovespecPackagesCard';
import { grovespecStatusV2, grovespecStatusV2Unanswered } from '../../../../test-utils/grovespecV2Fixtures';

const mockOpenFile = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (selector: (state: { requestFileNavigation: typeof mockOpenFile }) => unknown) =>
    selector({ requestFileNavigation: mockOpenFile }),
}));

const mockGetEvidence = vi.fn();
vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: {
    getGrovespecReviewEvidence: (...args: unknown[]) => mockGetEvidence(...args),
  },
}));

const RC = 'f39dff8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const START = '1111111bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const renderCard = (data: GrovespecStatusResponseV2) => render(<GrovespecPackagesCard data={data} projectSlug="test-slug" />);

const sealed = (over: Partial<GrovespecReviewCycle> = {}): GrovespecReviewCycle => ({
  nodeId: 'WP-1',
  kind: 'review',
  round: 1,
  status: 'passed',
  consecutivePasses: 1,
  approvedBy: 'pending',
  openIssues: [],
  adjudications: [],
  reviewedCommit: RC,
  recordPath: '.grovespec/review/WP-1.yaml',
  ...over,
});

/** WP-1 in review with a sealed cycle. */
const inReview = (): GrovespecStatusResponseV2 => {
  const data = grovespecStatusV2({ reviews: [sealed()] });
  data.packages[0] = { ...data.packages[0], status: 'review' };
  return data;
};

const packageEvidence = (over: Partial<GrovespecReviewEvidence> = {}): GrovespecReviewEvidence => ({
  nodeId: 'WP-1',
  reason: null,
  members: ['SPEC-2'],
  start: { commit: START, subject: 'start WP-1: the totals row' },
  cycleStatus: 'passed',
  reviewedCommit: RC,
  previousCycleSeal: false,
  target: { commit: RC, subject: 'SPEC-2: totals row', authoredAt: '2026-12-20T00:00:00+09:00' },
  scope: {
    commits: [{ commit: RC, subject: 'SPEC-2: totals row' }],
    files: [
      { repoPath: 'docs/specs/SPEC-2.md', path: 'docs/specs/SPEC-2.md' },
      { repoPath: 'src/totals.ts', path: 'src/totals.ts' },
    ],
  },
  current: { commitsSince: 1, dirty: false, changedFiles: [{ repoPath: 'src/totals.ts', path: 'src/totals.ts' }] },
  head: '2222222ccccccccccccccccccccccccccccccccc',
  test: null,
  ...over,
});

describe('GrovespecPackagesCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEvidence.mockResolvedValue(packageEvidence());
  });

  it('shows each package as the runtime reads it: id, title, status, model, members by name, order, works', () => {
    renderCard(grovespecStatusV2());

    const card = screen.getByTestId('grovespec-packages-card');
    expect(within(card).getByText('작업 패키지')).toBeInTheDocument();
    expect(within(card).getByText('닫힘 0/2')).toBeInTheDocument();

    const wp1 = screen.getByTestId('grovespec-package-WP-1');
    expect(wp1).toHaveAttribute('open');
    expect(wp1).toHaveTextContent('WP-1');
    expect(wp1).toHaveTextContent('the totals row');
    expect(wp1).toHaveTextContent('진행 중');
    expect(wp1).toHaveTextContent('opus');
    // A member reads as its id and its tree name.
    expect(wp1).toHaveTextContent('SPEC-2totals');
    expect(wp1).toHaveTextContent('작업 항목 0/1');
    const [work] = within(wp1).getAllByTestId('grovespec-package-work');
    expect(work).toHaveTextContent('W1');
    expect(work).toHaveTextContent('totals');
    expect(work).toHaveTextContent('진행 중');

    const wp2 = screen.getByTestId('grovespec-package-WP-2');
    expect(wp2).toHaveAttribute('open');
    expect(wp2).toHaveTextContent('예정');
    expect(wp2).toHaveTextContent('sonnet');
    // The package it waits on, with that package's own status.
    expect(within(wp2).getByText('선행 패키지')).toBeInTheDocument();
    expect(wp2).toHaveTextContent('WP-1진행 중');
    expect(within(wp2).queryAllByTestId('grovespec-package-work')).toHaveLength(0);
  });

  it('keeps live packages open and folds the past ones into one line, closed and dropped each shown on its own (Story BS-55)', () => {
    const data = grovespecStatusV2();
    data.packages = [
      { ...data.packages[0], status: 'closed' },
      { ...data.packages[1], status: 'dropped' },
      { ...data.packages[1], id: 'WP-3', title: 'the import button', status: 'open', after: [] },
      { ...data.packages[1], id: 'WP-4', title: 'the old export', status: 'dropped', after: [] },
    ];
    renderCard(data);

    // Dropped ones stay out of the count.
    expect(screen.getByText('닫힘 1/2')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-package-WP-3')).toHaveAttribute('open');
    const past = screen.getByTestId('grovespec-packages-past');
    expect(past).toHaveTextContent('지난 패키지');
    const closedToggle = screen.getByTestId('grovespec-packages-past-closed');
    const droppedToggle = screen.getByTestId('grovespec-packages-past-dropped');
    expect(closedToggle).toHaveTextContent('닫힘 1');
    expect(droppedToggle).toHaveTextContent('취소 2');
    for (const id of ['WP-1', 'WP-2', 'WP-4']) expect(screen.queryByTestId(`grovespec-package-${id}`)).not.toBeInTheDocument();

    fireEvent.click(closedToggle);
    expect(closedToggle).toHaveAttribute('aria-expanded', 'true');
    const closed = screen.getByTestId('grovespec-package-WP-1');
    expect(closed).not.toHaveAttribute('open');
    expect(closed).not.toHaveClass('opacity-60');
    expect(screen.queryByTestId('grovespec-package-WP-2')).not.toBeInTheDocument();

    fireEvent.click(droppedToggle);
    for (const id of ['WP-2', 'WP-4']) {
      const dropped = screen.getByTestId(`grovespec-package-${id}`);
      expect(dropped).not.toHaveAttribute('open');
      expect(dropped).toHaveClass('opacity-60');
      expect(dropped).toHaveTextContent('취소됨');
    }

    fireEvent.click(closedToggle);
    expect(closedToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('grovespec-package-WP-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('grovespec-package-WP-2')).toBeInTheDocument();
  });

  it('offers only the past kind there is, and no past line without past packages', () => {
    const data = grovespecStatusV2();
    data.packages = [{ ...data.packages[0], status: 'closed' }];
    const { unmount } = renderCard(data);
    // No live package: the past line still stands alone.
    expect(screen.getByTestId('grovespec-packages-past-closed')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-packages-past-dropped')).not.toBeInTheDocument();
    unmount();

    renderCard(grovespecStatusV2());
    expect(screen.queryByTestId('grovespec-packages-past')).not.toBeInTheDocument();
  });

  it('opens the package file', () => {
    renderCard(grovespecStatusV2());

    fireEvent.click(screen.getByRole('button', { name: 'docs/packages/WP-1.md' }));

    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', 'docs/packages/WP-1.md');
  });

  it('says a package has no members when it names none', () => {
    const data = grovespecStatusV2();
    data.packages = [{ ...data.packages[0], nodes: [] }];
    renderCard(data);

    expect(screen.getByTestId('grovespec-package-WP-1')).toHaveTextContent('구성 노드 없음');
  });

  it('shows a package\'s review cycle and fetches its evidence only when asked', async () => {
    renderCard(inReview());

    const wp1 = screen.getByTestId('grovespec-package-WP-1');
    expect(wp1).toHaveTextContent('리뷰 중');
    expect(within(wp1).getByText('코드 리뷰')).toBeInTheDocument();
    expect(within(wp1).getByText('라운드 1')).toBeInTheDocument();
    expect(within(wp1).getByText('검토 근거')).toBeInTheDocument();
    expect(mockGetEvidence).not.toHaveBeenCalled();

    fireEvent.click(within(wp1).getByRole('button', { name: '검토 기록 열기' }));
    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', '.grovespec/review/WP-1.yaml');

    fireEvent.click(within(wp1).getByRole('button', { name: '근거 보기' }));
    expect(mockGetEvidence).toHaveBeenCalledWith('test-slug', 'WP-1');
    // The members, and the cycle's base: the package's start commit.
    expect(await screen.findByTestId('grovespec-evidence-members')).toHaveTextContent('구성 노드 SPEC-2');
    expect(screen.getByText('기준: 패키지 시작 1111111 · 대상: f39dff8')).toBeInTheDocument();
    expect(screen.getByText('start WP-1: the totals row')).toBeInTheDocument();
    expect(screen.getByText('패키지 시작 이후 구성 노드의 커밋(정렬한 hotfix 포함) — 이번 검토가 읽은 주기')).toBeInTheDocument();
    // The comparison in the package's words, the members' gate files held out.
    expect(screen.getByText('이 패키지의 파일 1개가 검토 이후 바뀜 — 과거 검토는 지금 내용을 본 것이 아님')).toBeInTheDocument();
    expect(
      screen.getByText('구성 노드의 노드 파일과 Change Log 파일은 검토·승인 단계가 고쳐 쓰므로 비교에서 뺐습니다'),
    ).toBeInTheDocument();
  });

  it('says a package cycle with no member commits needs its scope checked', async () => {
    mockGetEvidence.mockResolvedValue(
      packageEvidence({ scope: { commits: [], files: [] }, current: { commitsSince: 0, dirty: false, changedFiles: [] } }),
    );
    renderCard(inReview());

    fireEvent.click(screen.getByRole('button', { name: '근거 보기' }));

    expect(await screen.findByText('패키지 시작부터 검토 대상 사이에 구성 노드의 커밋 없음 — 범위 확인 필요')).toBeInTheDocument();
    expect(screen.getByText('패키지 파일을 정할 수 없어 비교 불가 — 검토 이후 변경 없음')).toBeInTheDocument();
  });

  it('names a missing start commit as the reason the scope is not compared — the reviewed commit itself resolved', async () => {
    mockGetEvidence.mockResolvedValue(
      packageEvidence({ reason: 'no-start', start: undefined, target: undefined, scope: undefined, current: undefined }),
    );
    renderCard(inReview());

    fireEvent.click(screen.getByRole('button', { name: '근거 보기' }));

    expect(
      await screen.findByText('변경 범위·현재와의 관계: 비교 불가 — 검토 대상 이전에 이 패키지의 시작 커밋이 없음'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/검토 대상 확인 불가/)).not.toBeInTheDocument();
    expect(screen.getByTestId('grovespec-evidence-members')).toHaveTextContent('SPEC-2');
  });

  it('lists the package files the runtime could not read', () => {
    renderCard(grovespecStatusV2({ packageProblems: ['docs/packages/WP-3.md: frontmatter does not parse'] }));

    const problems = screen.getByTestId('grovespec-package-problems');
    expect(within(problems).getByText('GroveSpec이 읽지 못한 패키지 파일')).toBeInTheDocument();
    expect(within(problems).getByText('docs/packages/WP-3.md: frontmatter does not parse')).toBeInTheDocument();
  });

  it('tells "no packages yet" apart from "the runtime did not answer"', () => {
    const { unmount } = renderCard(grovespecStatusV2({ packages: [] }));
    expect(screen.getByText('아직 작업 패키지가 없습니다 — 계획 단계에서 만들어집니다.')).toBeInTheDocument();
    unmount();

    renderCard(grovespecStatusV2Unanswered());
    expect(screen.getByText('GroveSpec이 응답할 때까지 알 수 없습니다.')).toBeInTheDocument();
    expect(screen.queryByText(/닫힘 \d/)).not.toBeInTheDocument();
  });
});
