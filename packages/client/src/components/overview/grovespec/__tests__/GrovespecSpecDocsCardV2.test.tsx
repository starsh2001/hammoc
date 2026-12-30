/**
 * GrovespecSpecDocsCardV2 Tests — the spec documents and records of a format-2
 * (GroveSpec 1.0) project: the core documents, the intent records, the work
 * folders, the issues (with the way to the board), the versions and the retro
 * records.
 *
 * Real i18n resources (ko forced by the test setup); synthetic payloads from
 * the client's format-2 fixture.
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GrovespecStatusResponseV2 } from '@hammoc/shared';
import { GrovespecSpecDocsCardV2 } from '../GrovespecSpecDocsCardV2';
import { grovespecStatusV2, grovespecStatusV2Unanswered } from '../../../../test-utils/grovespecV2Fixtures';

const mockNavigate = vi.fn();
const mockOpenFile = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => ({
  useFileStore: (selector: (state: { requestFileNavigation: typeof mockOpenFile }) => unknown) =>
    selector({ requestFileNavigation: mockOpenFile }),
}));
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const renderCard = (data: GrovespecStatusResponseV2) => render(<GrovespecSpecDocsCardV2 data={data} projectSlug="test-slug" />);

const withDocs = (over: Partial<GrovespecStatusResponseV2['specDocs']>, data = grovespecStatusV2()): GrovespecStatusResponseV2 => ({
  ...data,
  specDocs: { ...data.specDocs, ...over },
});

describe('GrovespecSpecDocsCardV2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists the core documents the way format 1 does, and opens one', () => {
    renderCard(withDocs({ conventions: { exists: false, path: 'docs/conventions.md' } }));

    const card = screen.getByTestId('grovespec-docs-v2');
    expect(within(card).getByText('스펙 문서')).toBeInTheDocument();
    expect(within(card).getByText('핵심 2/3')).toBeInTheDocument();
    expect(within(card).getByText('brief.md')).toBeInTheDocument();
    expect(within(card).getByText('없음')).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'docs/brief.md' }));
    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', 'docs/brief.md');
  });

  it('names the intent records as frozen with their count, or says there are none', () => {
    const { unmount } = renderCard(withDocs({ ref: { exists: true, path: 'docs/ref/', fileCount: 3 } }));
    const ref = screen.getByTestId('grovespec-docs-v2-ref');
    expect(ref).toHaveTextContent('의도 기록 (고정)');
    expect(ref).toHaveTextContent('docs/ref/ · 3개');
    unmount();

    renderCard(grovespecStatusV2());
    const none = screen.getByTestId('grovespec-docs-v2-ref');
    expect(none).toHaveTextContent('의도 기록 없음');
    expect(none).toHaveTextContent('docs/ref/');
  });

  it('counts the task files, the packages and the review cycles in progress', () => {
    renderCard(grovespecStatusV2({ reviews: [{ nodeId: 'WP-1', kind: 'review', status: 'in-progress', openIssues: [], adjudications: [] }] }));

    expect(screen.getByText('docs/specs/')).toBeInTheDocument();
    expect(screen.getByText('3개 노드')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-docs-v2-packages')).toHaveTextContent('docs/packages/패키지 2개');
    expect(screen.getByText('리뷰 사이클 1개 진행')).toBeInTheDocument();
  });

  it('shows open over all issue files, and opens the board where they are read', () => {
    renderCard(
      grovespecStatusV2({
        specDocs: { ...grovespecStatusV2().specDocs, issues: { exists: true, path: 'docs/issues/', fileCount: 5 } },
        backlog: { issues: 2, urgent: 0, total: 2, followups: 0, findings: 0, restructuring: 0, requests: 0 },
      }),
    );

    const issues = screen.getByTestId('grovespec-docs-v2-issues');
    expect(issues).toHaveTextContent('docs/issues/');
    expect(issues).toHaveTextContent('열림 2 / 전체 5');
    fireEvent.click(within(issues).getByRole('button', { name: '보드 열기' }));
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/board');
  });

  it('says no issue is filed when the issue folder does not exist', () => {
    renderCard(grovespecStatusV2());

    expect(screen.getByTestId('grovespec-docs-v2-issues')).toHaveTextContent('등록된 이슈 없음');
  });

  it('says only the file counts while the runtime did not answer — its empty lists would read as none', () => {
    renderCard(withDocs({ issues: { exists: true, path: 'docs/issues/', fileCount: 4 } }, grovespecStatusV2Unanswered()));

    expect(screen.getByTestId('grovespec-docs-v2-issues')).toHaveTextContent('이슈 파일 4개');
    expect(screen.getByTestId('grovespec-docs-v2-issues')).not.toHaveTextContent('열림');
    expect(screen.getByTestId('grovespec-docs-v2-packages')).not.toHaveTextContent('패키지 0개');
  });

  it('lists the versions made so far — kind, name, date — and opens a record', () => {
    renderCard(
      grovespecStatusV2({
        releases: [
          { kind: 'inhouse', n: 1, name: 'alpha one', anchor: 'aaa1111', date: '2026-12-01', path: 'docs/releases/inhouse-1.md' },
          { kind: 'service', n: 1, name: '', anchor: 'bbb2222', date: '', path: 'docs/releases/service-1.md' },
          { kind: 'beta', n: 1, name: 'odd kind', anchor: 'ccc3333', date: '2026-12-03', path: 'docs/releases/beta-1.md' },
        ],
      }),
    );

    const releases = screen.getByTestId('grovespec-releases');
    expect(within(releases).getByText('버전')).toBeInTheDocument();
    const [inhouse, service, beta] = within(releases).getAllByRole('listitem');
    expect(inhouse).toHaveTextContent('인하우스alpha one2026-12-01');
    // A version without a name reads as its file.
    expect(service).toHaveTextContent('서비스service-1.md');
    // A kind this reader does not know renders as written.
    expect(beta).toHaveTextContent('betaodd kind');

    fireEvent.click(within(inhouse).getByRole('button', { name: 'alpha one' }));
    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', 'docs/releases/inhouse-1.md');
  });

  it('omits the versions row before the first version', () => {
    renderCard(grovespecStatusV2());

    expect(screen.queryByTestId('grovespec-releases')).not.toBeInTheDocument();
  });

  it('lists the closed milestones\' retro records and opens one', () => {
    renderCard(
      grovespecStatusV2({
        retro: {
          owed: false,
          n: 2,
          anchor: 'ddd4444',
          broken: null,
          records: [
            { n: 1, path: '.grovespec/review/retro-1.md' },
            { n: 2, path: '.grovespec/review/retro-2.md' },
          ],
        },
      }),
    );

    const records = screen.getByTestId('grovespec-retro-records');
    expect(within(records).getByText('마일스톤 기록')).toBeInTheDocument();
    fireEvent.click(within(records).getByRole('button', { name: 'retro-2.md' }));
    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', '.grovespec/review/retro-2.md');
  });
});
