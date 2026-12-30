/**
 * GrovespecNodeDetail Tests
 * [Source: Story 42.4 - Task 3.5]
 *
 * fileSystemApi is mocked at the deep relative path (bmadWidgets idiom,
 * adjusted to this file's depth); real i18n resources (ko) render so key
 * misses fail loudly. Async fetch renders settle through findBy / waitFor —
 * no act() warnings.
 */

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FileReadResponse, GrovespecReviewCycle, GrovespecReviewEvidence, GrovespecTreeNode } from '@hammoc/shared';
import { GrovespecNodeDetail } from '../GrovespecNodeDetail';
import { ApiError } from '../../../../services/api/client';
// Korean screen text joins a particle to the bracket before it (RU-13.2 v2 verify22 #29).
import { joinParticleAfterBracket as ko } from '../../../../utils/koreanParticleJoin';

const mockReadFile = vi.fn();
vi.mock('../../../../services/api/fileSystem.js', () => ({
  fileSystemApi: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
  },
}));

const mockRequestFileNavigation = vi.fn();
vi.mock('../../../../stores/fileStore.js', () => {
  const state = { requestFileNavigation: (...args: unknown[]) => mockRequestFileNavigation(...args) };
  // getState: a Markdown link in a Change Log entry opens through the store directly.
  return { useFileStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state }) };
});

const mockGetEvidence = vi.fn();
vi.mock('../../../../services/api/methodologyStatus.js', () => ({
  methodologyStatusApi: {
    getGrovespecReviewEvidence: (...args: unknown[]) => mockGetEvidence(...args),
  },
}));

function fileResponse(content: string | null, opts?: Partial<FileReadResponse>): FileReadResponse {
  return {
    content,
    isBinary: content === null,
    isLarge: false,
    size: content?.length ?? 0,
    mimeType: 'text/markdown',
    mtime: '2026-07-23T00:00:00Z',
    ...opts,
  };
}

function makeNode(overrides?: Partial<GrovespecTreeNode>): GrovespecTreeNode {
  return {
    id: 'TASK-5',
    name: 'panel',
    status: 'draft',
    blockedBy: [],
    filePath: 'docs/tasks/TASK-5.md',
    children: [],
    ...overrides,
  };
}

function cycle(overrides: Partial<GrovespecReviewCycle>): GrovespecReviewCycle {
  return {
    nodeId: 'TASK-5',
    kind: 'review',
    openIssues: [],
    adjudications: [],
    ...overrides,
  };
}

const FULL_DOC = [
  '---',
  'id: TASK-5',
  '---',
  '## Contract',
  'takes: raw rows\ngives: panel model',
  '## AC',
  '- [x] renders',
  '- [ ] filters',
  '## Change Log',
  '- 2026-07-20 — detailed',
].join('\n');

function renderDetail(
  node = makeNode(),
  reviews: GrovespecReviewCycle[] = [],
  unresolvedBlockedBy: string[] = [],
  pendingApprovals: Array<{ nodeId: string; kind: GrovespecReviewCycle['kind'] }> = [],
) {
  return render(
    <GrovespecNodeDetail
      node={node}
      reviews={reviews}
      projectSlug="test-slug"
      unresolvedBlockedBy={unresolvedBlockedBy}
      pendingApprovals={pendingApprovals}
    />,
  );
}

/** The Change Log as shown: one Markdown list item per entry, in document order. */
const logLines = () =>
  within(screen.getByTestId('grovespec-change-log')).getAllByRole('listitem').map((li) => li.textContent);

const CHANGELOG_PATH = 'docs/tasks/changelog/TASK-5.md';
const notFound = () => new ApiError(404, 'FILE_NOT_FOUND', 'File not found');

/** Task and Change Log file reads by path — no Change Log file unless given. */
function mockFiles(task: FileReadResponse, changeLog: FileReadResponse | Error = notFound()) {
  mockReadFile.mockImplementation((_slug: string, path: string) =>
    path === CHANGELOG_PATH
      ? changeLog instanceof Error ? Promise.reject(changeLog) : Promise.resolve(changeLog)
      : Promise.resolve(task),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFiles(fileResponse(FULL_DOC));
});

describe('GrovespecNodeDetail — body sections', () => {
  it('fetches the task file and renders the Change Log as Markdown — never the Contract or the AC', async () => {
    renderDetail();

    expect(await screen.findByTestId('grovespec-change-log')).toBeInTheDocument();
    expect(mockReadFile).toHaveBeenCalledWith('test-slug', 'docs/tasks/TASK-5.md');

    // The Contract and the AC are read in the editor, not on the card (owner decision 2026-12-28).
    expect(screen.queryByText('Contract')).not.toBeInTheDocument();
    expect(screen.queryByText(/raw rows|panel model/)).not.toBeInTheDocument();
    expect(screen.queryByText('AC')).not.toBeInTheDocument();
    expect(screen.queryByText(/^(renders|filters|1\/2)$/)).not.toBeInTheDocument();
    expect(logLines()).toEqual(['2026-07-20 — detailed']);
    expect(within(screen.getByTestId('grovespec-change-log')).getByText('2026-07-20').tagName).toBe('STRONG');
  });

  it('renders an entry\'s own Markdown', async () => {
    mockFiles(fileResponse('## Change Log\n- 2026-07-21 — split `parseRows` out of **panel**'));
    renderDetail();

    const log = await screen.findByTestId('grovespec-change-log');
    expect(within(log).getByText('parseRows').tagName).toBe('CODE');
    expect(within(log).getByText('panel').tagName).toBe('STRONG');
    expect(logLines()).toEqual(['2026-07-21 — split parseRows out of panel']);
  });

  it('opens a link in an entry in this project', async () => {
    mockFiles(fileResponse('## Change Log\n- 2026-07-22 — moved to [rows.ts](src/rows.ts)'));
    renderDetail();

    fireEvent.click(within(await screen.findByTestId('grovespec-change-log')).getByRole('link', { name: 'rows.ts' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'src/rows.ts', undefined);
  });

  it('has no open button of its own — the focus header\'s file icon opens the node file', async () => {
    renderDetail();
    await screen.findByTestId('grovespec-change-log');

    expect(screen.queryByTitle('docs/tasks/TASK-5.md')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '스펙 열기' })).not.toBeInTheDocument();
  });

  it('shows no body for a file without a Change Log section (a legacy header)', async () => {
    mockReadFile.mockResolvedValue(fileResponse('## 개요\n한국어 헤더 문서\n## 변경 이력\n- 2026-01-01 — 옛 기록'));
    renderDetail();

    await waitFor(() => expect(screen.queryByLabelText('노드 파일 로드 중…')).not.toBeInTheDocument());
    expect(mockReadFile).toHaveBeenCalledTimes(1); // no Change Log section → no Change Log file to read
    expect(screen.queryByText('Change Log')).not.toBeInTheDocument();
    expect(screen.queryByText(/옛 기록|한국어 헤더/)).not.toBeInTheDocument();
  });

  it('shows the error notice when the fetch fails', async () => {
    mockReadFile.mockRejectedValue(new Error('boom'));
    renderDetail();

    expect(await screen.findByText('노드 파일을 불러오지 못했습니다')).toBeInTheDocument();
  });

  it('shows the binary and large-file notices instead of sections', async () => {
    mockReadFile.mockResolvedValue(fileResponse(null));
    const { unmount } = renderDetail();
    expect(await screen.findByText('바이너리 파일 — 섹션을 표시할 수 없습니다')).toBeInTheDocument();
    unmount();

    mockReadFile.mockResolvedValue(fileResponse(null, { isLarge: true, isBinary: false }));
    renderDetail();
    expect(await screen.findByText('파일이 너무 큽니다 — 파일을 열어 확인하세요')).toBeInTheDocument();
    expect(screen.queryByText('Change Log')).not.toBeInTheDocument();
  });

  it('renders only the no-file notice for the body when filePath is absent — reviews and next step still render', () => {
    renderDetail(makeNode({ filePath: undefined, status: 'sketch' }), [
      cycle({ kind: 'verify', status: 'in-progress' }),
    ]);

    expect(mockReadFile).not.toHaveBeenCalled();
    expect(screen.getByText('이 노드의 파일이 없습니다')).toBeInTheDocument();
    expect(screen.getByText('스펙 검증')).toBeInTheDocument();
    expect(screen.getByText('다음 스텝: grovespec grow')).toBeInTheDocument();
  });
});

// RU-04.2.1 v2 verify9 신규-A: a GroveSpec v0.28.0 Task keeps only a link line
// in its Change Log section; the entries live in changelog/TASK-N.md.
describe('GrovespecNodeDetail — Change Log file (GroveSpec v0.28.0)', () => {
  const LINKED_DOC = [
    '## Change Log',
    '<!-- The entries live in their own file, changelog/TASK-5.md beside this one -->',
    '- [changelog/TASK-5.md](changelog/TASK-5.md)',
  ].join('\n');
  const CHANGELOG_FILE = '# TASK-5 · Change Log\n\n- 2026-11-01 — sketched\n- 2026-11-03 — implemented\n';

  it('shows the Change Log file entries instead of the link line', async () => {
    mockFiles(fileResponse(LINKED_DOC), fileResponse(CHANGELOG_FILE));
    renderDetail();

    await screen.findByTestId('grovespec-change-log');
    expect(logLines()).toEqual(['2026-11-01 — sketched', '2026-11-03 — implemented']);
    expect(screen.queryByText(/changelog\/TASK-5\.md/)).not.toBeInTheDocument();
    expect(mockReadFile).toHaveBeenCalledWith('test-slug', CHANGELOG_PATH);
  });

  it('shows an empty history for a new node whose Change Log file does not exist yet', async () => {
    mockFiles(fileResponse(LINKED_DOC));
    renderDetail();

    expect(await screen.findByText('Change Log')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-change-log')).not.toBeInTheDocument();
    expect(screen.queryByText(/changelog\/TASK-5\.md/)).not.toBeInTheDocument();
    expect(screen.queryByText('Change Log 파일을 불러오지 못했습니다')).not.toBeInTheDocument();
  });

  it('says the Change Log file could not be read instead of showing an empty history', async () => {
    mockFiles(fileResponse(LINKED_DOC), new ApiError(500, 'FS_READ_ERROR', 'boom'));
    renderDetail();

    expect(await screen.findByText('Change Log 파일을 불러오지 못했습니다')).toBeInTheDocument();
    expect(screen.getByText('Change Log')).toBeInTheDocument(); // under its own label
    expect(screen.queryByTestId('grovespec-change-log')).not.toBeInTheDocument();
  });

  it('reads an unmoved section first and a Change Log file a step started early after it', async () => {
    mockFiles(fileResponse(FULL_DOC), fileResponse(CHANGELOG_FILE));
    renderDetail();

    await screen.findByTestId('grovespec-change-log');
    expect(logLines()).toEqual(['2026-07-20 — detailed', '2026-11-01 — sketched', '2026-11-03 — implemented']);
  });
});

describe('GrovespecNodeDetail — review cycles (status-response source)', () => {
  it('renders node-scoped verify/review cycles with round, status pill, and open issues; excludes tree-verify', async () => {
    renderDetail(makeNode(), [
      cycle({ kind: 'verify', round: 2, maxRounds: 5, status: 'passed' }),
      cycle({
        kind: 'review',
        round: 5,
        maxRounds: 5,
        status: 'escalated',
        openIssues: [
          // 0.13+ classification field, and a legacy pre-0.13 graded entry.
          { category: 'normal-use-bug', where: 'panel.ts', what: 'race on refresh' },
          { severity: 'high', where: 'store.ts', what: 'stale cache' },
        ],
      }),
      cycle({ nodeId: 'tree', kind: 'tree-verify', status: 'in-progress' }),
      cycle({ nodeId: 'TASK-9', kind: 'review', status: 'in-progress' }),
    ]);

    expect(await screen.findByText('리뷰 사이클')).toBeInTheDocument();
    expect(screen.getByText('스펙 검증')).toBeInTheDocument();
    expect(screen.getByText('라운드 2/5')).toBeInTheDocument();
    expect(screen.getByText('통과')).toBeInTheDocument();
    expect(screen.getByText('코드 리뷰')).toBeInTheDocument();
    expect(screen.getByText('라운드 5/5')).toBeInTheDocument();
    expect(screen.getByText('에스컬레이트')).toBeInTheDocument();
    expect(screen.getByText('normal-use-bug')).toBeInTheDocument();
    expect(screen.getByText('panel.ts')).toBeInTheDocument();
    expect(screen.getByText('race on refresh')).toBeInTheDocument();
    expect(screen.getByText('high')).toBeInTheDocument();
    expect(screen.getByText('store.ts')).toBeInTheDocument();
    expect(screen.getByText('stale cache')).toBeInTheDocument();
    // tree-verify and other-node cycles are not this node's rows
    expect(screen.getAllByText(/스펙 검증|코드 리뷰/)).toHaveLength(2);
  });

  it('renders a verbatim gray pill for an out-of-contract cycle status and omits absent round fields', async () => {
    renderDetail(makeNode(), [cycle({ kind: 'review', status: 'stalled' })]);

    expect(await screen.findByText('stalled')).toBeInTheDocument();
    expect(screen.queryByText(/라운드/)).not.toBeInTheDocument();
  });

  it('omits the review section entirely when the node has no cycles', async () => {
    renderDetail();

    await screen.findByTestId('grovespec-change-log');
    expect(screen.queryByText('리뷰 사이클')).not.toBeInTheDocument();
  });
});

describe('GrovespecNodeDetail — next-step hint (display only)', () => {
  it('shows the presentation-map step for an actionable status', async () => {
    renderDetail(makeNode({ status: 'sketch' }));
    expect(await screen.findByText('다음 스텝: grovespec grow')).toBeInTheDocument();
  });

  it('splits the reviewed hint by the review cycle, like the runtime (0.18 humanWaits/takeable/stepFor)', async () => {
    // The server lists the review record as sealed (passed + pending + seal evidence).
    const serverSeal = [{ nodeId: 'TASK-5', kind: 'review' as const }];
    // Sealed and clean → nothing to decide: the approve step.
    const sealed = renderDetail(makeNode({ status: 'reviewed' }), [
      cycle({ status: 'passed', approvedBy: 'pending' }),
    ], [], serverSeal);
    expect(await screen.findByText('다음 스텝: grovespec approve')).toBeInTheDocument();
    sealed.unmount();

    // Sealed but the record still lists an issue → the one human wait.
    const stuck = renderDetail(makeNode({ status: 'reviewed' }), [
      cycle({ status: 'passed', approvedBy: 'pending', openIssues: [{ what: 'left open' }] }),
    ], [], serverSeal);
    expect(await stuck.findByText('통과했지만 기록에 이슈가 남아 있음 — 먼저 정리 필요')).toBeInTheDocument();
    stuck.unmount();

    // verify15 신규-A: the same passed + pending records WITHOUT the server's
    // seal (no seal evidence — approve would refuse) are pre-seal records the
    // runtime drives itself: fix with an issue left, another review when clean.
    const unsealedIssues = renderDetail(makeNode({ status: 'reviewed' }), [
      cycle({ status: 'passed', approvedBy: 'pending', openIssues: [{ what: 'left open' }] }),
    ]);
    expect(await unsealedIssues.findByText('다음 스텝: grovespec fix')).toBeInTheDocument();
    expect(screen.queryByText(/이슈가 남아 있음/)).not.toBeInTheDocument();
    unsealedIssues.unmount();
    const unsealedClean = renderDetail(makeNode({ status: 'reviewed' }), [
      cycle({ status: 'passed', approvedBy: 'pending' }),
    ]);
    expect(await unsealedClean.findByText('다음 스텝: grovespec review')).toBeInTheDocument();
    expect(screen.queryByText('다음 스텝: grovespec approve')).not.toBeInTheDocument();
    unsealedClean.unmount();

    // Open issues (not sealed awaiting) → fix.
    const withIssues = renderDetail(makeNode({ status: 'reviewed' }), [
      cycle({ status: 'in-progress', openIssues: [{ what: 'left open' }] }),
    ]);
    expect(await withIssues.findByText('다음 스텝: grovespec fix')).toBeInTheDocument();
    withIssues.unmount();

    // No cycle at all (between rounds / legacy) → another review round, never
    // a human-wait claim over machine work.
    renderDetail(makeNode({ status: 'reviewed' }));
    expect(await screen.findByText('다음 스텝: grovespec review')).toBeInTheDocument();
    expect(screen.queryByText(/이슈가 남아 있음/)).not.toBeInTheDocument();
  });

  it('shows no hint for done and for out-of-enum statuses', async () => {
    const { unmount } = renderDetail(makeNode({ status: 'done' }));
    await screen.findByTestId('grovespec-change-log');
    expect(screen.queryByText(/다음 스텝/)).not.toBeInTheDocument();
    expect(screen.queryByText(/이슈가 남아 있음/)).not.toBeInTheDocument();
    unmount();

    renderDetail(makeNode({ status: 'in-progress' }));
    await screen.findByTestId('grovespec-change-log');
    expect(screen.queryByText(/다음 스텝/)).not.toBeInTheDocument();
  });
});

describe('GrovespecNodeDetail — unresolved blocked_by line', () => {
  it('spells out the unresolved blockers the mobile ⛓ badge collapses to a count', async () => {
    renderDetail(makeNode({ status: 'sketch' }), [], ['TASK-8', 'TASK-11']);

    await screen.findByTestId('grovespec-change-log'); // settle the async body fetch first
    // Reuses the next-step card's blocked-line phrasing (ko: "⛓ {{ids}} done 대기").
    expect(screen.getByText('⛓ TASK-8, TASK-11 done 대기')).toBeInTheDocument();
  });

  it('omits the blocked line when there are no unresolved blockers', async () => {
    renderDetail();

    await screen.findByTestId('grovespec-change-log');
    expect(screen.queryByText(/done 대기/)).not.toBeInTheDocument();
  });
});

describe('GrovespecNodeDetail — stale response discipline', () => {
  it('drops the stale first response when the focus moves before it resolves', async () => {
    let resolveFirst: (value: FileReadResponse) => void = () => {};
    mockReadFile.mockImplementation((_slug: string, path: string) => {
      if (path.includes('/changelog/')) return Promise.reject(notFound());
      if (path === 'docs/tasks/TASK-1.md') {
        return new Promise<FileReadResponse>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(fileResponse('## Change Log\n- 2026-07-21 — second node entry'));
    });

    const { rerender } = renderDetail(makeNode({ id: 'TASK-1', filePath: 'docs/tasks/TASK-1.md' }));
    rerender(
      <GrovespecNodeDetail
        node={makeNode({ id: 'TASK-2', filePath: 'docs/tasks/TASK-2.md' })}
        reviews={[]}
        projectSlug="test-slug"
      />,
    );

    await screen.findByTestId('grovespec-change-log');
    expect(logLines()).toEqual(['2026-07-21 — second node entry']);

    // The first (stale) response resolves late — it must not clobber the view.
    resolveFirst(fileResponse('## Change Log\n- 2026-07-20 — stale first entry'));
    await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('test-slug', 'docs/tasks/changelog/TASK-1.md'));
    await waitFor(() => expect(logLines()).toEqual(['2026-07-21 — second node entry']));
  });
});

describe('GrovespecNodeDetail — review evidence (Story BS-43)', () => {
  const RC = 'f39dff80960702dab0cfdf19b5d9ebc2f8ea1a20';
  const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
  const sealed = (overrides: Partial<GrovespecReviewCycle> = {}) =>
    cycle({
      status: 'passed',
      approvedBy: 'machine',
      reviewedCommit: RC,
      recordPath: '.grovespec/review/TASK-5.review.yaml',
      testLogPath: '.grovespec/review/TASK-5.test.log',
      ...overrides,
    });
  const evidence = (overrides: Partial<GrovespecReviewEvidence> = {}): GrovespecReviewEvidence => ({
    nodeId: 'TASK-5',
    reason: null,
    cycleStatus: 'passed',
    reviewedCommit: RC,
    previousCycleSeal: false,
    target: { commit: RC, subject: 'TASK-5: implement panel', authoredAt: '2026-10-01T00:00:00+09:00' },
    scope: {
      commits: [{ commit: RC, subject: 'TASK-5: implement panel' }],
      files: [
        { repoPath: 'docs/tasks/TASK-5.md', path: 'docs/tasks/TASK-5.md' },
        { repoPath: 'src/panel.ts', path: 'src/panel.ts' },
        { repoPath: '../shared/util.ts', path: null },
      ],
    },
    current: { commitsSince: 2, dirty: false, changedFiles: [{ repoPath: 'src/panel.ts', path: 'src/panel.ts' }] },
    head: HEAD,
    test: {
      lastTest: { command: 'npm test -- --run', exit: 0, when: '2026-10-01T01:02:03.000Z', commit: RC },
      logPath: '.grovespec/review/TASK-5.test.log',
      versusTarget: 'same',
      versusHead: 'different',
    },
    ...overrides,
  });
  const expand = () => fireEvent.click(screen.getByRole('button', { name: '근거 보기' }));

  beforeEach(() => {
    mockGetEvidence.mockResolvedValue(evidence());
  });

  it('summarizes the sealed target, the verdict owner and the record from the status response — no fetch until opened', async () => {
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expect(await screen.findByText('검토 근거')).toBeInTheDocument();
    expect(screen.getByText('f39dff8')).toBeInTheDocument();
    expect(screen.getByText('기계 판정(사람 확인 전)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '전체 커밋 id 복사' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '검토 기록 열기' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', '.grovespec/review/TASK-5.review.yaml');
    expect(screen.getByRole('button', { name: '근거 보기' })).toHaveAttribute('aria-expanded', 'false');
    expect(mockGetEvidence).not.toHaveBeenCalled();
  });

  it('says the reviewed version is unknown instead of substituting anything, and names a legacy record', async () => {
    renderDetail(makeNode({ status: 'implemented' }), [sealed({ reviewedCommit: undefined, approvedBy: undefined })]);
    // The value follows the "검토 대상" label on one line — it must not repeat the label.
    const value = await screen.findByText('버전 미상 — 기록에 없음');
    const cells = Array.from(value.parentElement?.children ?? []).map((c) => c.textContent);
    expect(cells).toEqual(['검토 대상', '버전 미상 — 기록에 없음']);
    expect(cells.join(' ').split('검토 대상').length - 1).toBe(1);
    expect(screen.getByText('기록 없음')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '전체 커밋 id 복사' })).toBeNull();
  });

  it('flags a previous-cycle seal on an in-progress cycle', async () => {
    renderDetail(makeNode({ status: 'reviewed' }), [sealed({ status: 'in-progress', approvedBy: 'pending' })]);
    expect(await screen.findByText('이전 검토 주기가 봉인한 버전 — 지금 진행 중인 검토의 대상이 아님')).toBeInTheDocument();
    expect(screen.getByText('결정 대기')).toBeInTheDocument();
  });

  it('adds no commit evidence to a spec (verify) cycle', async () => {
    renderDetail(makeNode({ status: 'approved' }), [cycle({ kind: 'verify', status: 'passed', recordPath: 'x.verify.yaml' })]);
    await screen.findByTestId('grovespec-change-log');
    expect(screen.queryByText('검토 근거')).toBeNull();
  });

  it('opens on demand once: scope with the no-base header, changed files, and the recorded test', async () => {
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    expect(screen.getByRole('button', { name: '근거 접기' })).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('기준: 기록되지 않음 · 대상: f39dff8')).toBeInTheDocument();
    expect(mockGetEvidence).toHaveBeenCalledTimes(1);
    expect(mockGetEvidence).toHaveBeenCalledWith('test-slug', 'TASK-5');
    expect(screen.getByText(/여러 검토 주기의 커밋이 섞일 수 있어/)).toBeInTheDocument();
    expect(screen.getByText('이 노드의 파일 1개가 검토 이후 바뀜 — 과거 검토는 지금 내용을 본 것이 아님')).toBeInTheDocument();
    expect(screen.getByText('현재 HEAD abcdef0')).toBeInTheDocument();
    expect(screen.getByText(/노드 파일은 검토·승인 단계가 상태를 고쳐 쓰므로/)).toBeInTheDocument();
    expect(screen.getByText(/파일은 지금 내용으로 열립니다/)).toBeInTheDocument();
    // outside the project → text, not a button
    expect(screen.getByText('../shared/util.ts').closest('button')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'src/panel.ts' })[0]);
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', 'src/panel.ts');
    // test record, verbatim and compared — never a quality claim
    expect(screen.getByText('npm test -- --run')).toBeInTheDocument();
    expect(screen.getByText('통과로 기록됨')).toBeInTheDocument();
    expect(screen.getByText('검토 대상 버전에서 실행')).toBeInTheDocument();
    expect(screen.getByText('현재 버전에서 실행된 기록 아님')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '테스트 로그 열기' }));
    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-slug', '.grovespec/review/TASK-5.test.log');
  });

  it.each([
    ['nothing moved', { commitsSince: 0, dirty: false, changedFiles: [] }, undefined, '검토 이후 바뀐 것 없음'],
    ['others moved', { commitsSince: 3, dirty: false, changedFiles: [] }, undefined,
      '검토 이후 변경(커밋 3개)이 있지만 이 노드의 파일은 바뀌지 않음 — 다른 파일 변경의 영향은 판단하지 않음'],
    ['only uncommitted', { commitsSince: 0, dirty: true, changedFiles: [] }, undefined,
      '검토 이후 변경(미커밋 변경)이 있지만 이 노드의 파일은 바뀌지 않음 — 다른 파일 변경의 영향은 판단하지 않음'],
    ['no task files, later commits', { commitsSince: 2, dirty: false, changedFiles: [] }, { commits: [], files: [] },
      '노드의 파일을 정할 수 없어 비교 불가 — 검토 이후 변경(커밋 2개) 있음'],
    ['no task files, nothing later', { commitsSince: 0, dirty: false, changedFiles: [] }, { commits: [], files: [] },
      '노드의 파일을 정할 수 없어 비교 불가 — 검토 이후 변경 없음'],
    // The task file is left out of the comparison, so it alone is no comparison set.
    ['only the task file, later commits', { commitsSince: 2, dirty: false, changedFiles: [] },
      { commits: [{ commit: RC, subject: 'TASK-5: spec only' }], files: [{ repoPath: 'docs/tasks/TASK-5.md', path: 'docs/tasks/TASK-5.md' }] },
      '노드의 파일을 정할 수 없어 비교 불가 — 검토 이후 변경(커밋 2개) 있음'],
  ])('relation to now: %s', async (_label, current, scope, line) => {
    mockGetEvidence.mockResolvedValue(evidence({ current, ...(scope && { scope }) }));
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    expect(await screen.findByText(ko(line))).toBeInTheDocument();
    if (scope) {
      if (scope.commits.length === 0) expect(screen.getByText('이 노드 id 로 기록된 커밋 없음 — 범위 확인 필요')).toBeInTheDocument();
      expect(screen.queryByText('검토 이후 바뀐 것 없음')).toBeNull();
      expect(screen.queryByText(/이 노드의 파일은 바뀌지 않음/)).toBeNull();
    }
  });

  it.each([
    ['non-zero exit', { lastTest: { exit: 1, commit: RC }, versusTarget: 'same' as const, versusHead: 'same' as const },
      ['실패 또는 중단으로 기록됨 (exit 1)']],
    ['log only', { logPath: 'l.log', versusTarget: null, versusHead: null }, ['로그만 있음 — 실행 결과 기록 없음']],
    ['nothing', { versusTarget: null, versusHead: null }, ['실행 기록 없음']],
    ['other version', { lastTest: { exit: 0, commit: HEAD }, versusTarget: 'different' as const, versusHead: 'same' as const },
      ['검토 대상과 다른 버전(abcdef0)에서 실행']],
    ['no target', { lastTest: { exit: 0, commit: HEAD }, versusTarget: 'no-target' as const, versusHead: 'same' as const },
      ['검토 대상 버전 미상 — 비교 불가']],
    ['unsealed', { lastTest: { exit: 0, commit: HEAD }, versusTarget: 'unsealed' as const, versusHead: 'same' as const },
      ['이번 검토 주기의 대상이 아직 봉인되지 않음 — 비교하지 않음']],
  ])('test record: %s', async (label, test, lines) => {
    mockGetEvidence.mockResolvedValue(evidence({ test }));
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    for (const line of lines) expect(await screen.findByText(ko(line))).toBeInTheDocument();
    if (label !== 'non-zero exit') expect(screen.queryByText('검토 대상 버전에서 실행')).toBeNull();
    if (!('logPath' in test)) expect(screen.queryByRole('button', { name: '테스트 로그 열기' })).toBeNull();
  });

  // RU-04.1 #36 · verify5 신규-A: a side that is not a canonical id gets no same/different.
  it.each([
    ['unresolved target', { reason: 'not-canonical' as const, reviewedCommit: RC.slice(0, 7), target: undefined, scope: undefined, current: undefined },
      { lastTest: { exit: 0, commit: RC }, versusTarget: 'target-unresolved' as const, versusHead: 'different' as const },
      ['검토 대상 버전을 확인할 수 없음 — 비교 불가', '현재 버전에서 실행된 기록 아님']],
    ['short run commit', {},
      { lastTest: { exit: 0, commit: RC.slice(0, 7) }, versusTarget: 'run-unresolved' as const, versusHead: 'run-unresolved' as const },
      ['실행 버전을 정식 커밋 id 로 확인할 수 없음 — 검토 대상과 비교 불가', '실행 버전을 정식 커밋 id 로 확인할 수 없음 — 현재 버전과 비교 불가']],
  ])('test record: %s is not compared', async (label, rest, test, lines) => {
    mockGetEvidence.mockResolvedValue(evidence({ ...rest, test }));
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    for (const line of lines) expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.queryByText(/검토 대상과 다른 버전/)).toBeNull();
    expect(screen.queryByText('검토 대상 버전에서 실행')).toBeNull();
    if (label === 'short run commit') expect(screen.queryByText('현재 버전에서 실행된 기록 아님')).toBeNull();
  });

  it('a resolution failure names one reason, replaces scope and relation, and still shows the test', async () => {
    mockGetEvidence.mockResolvedValue(
      evidence({ reason: 'not-canonical', target: undefined, scope: undefined, current: undefined }),
    );
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    expect(await screen.findByText('검토 대상 확인 불가: 정식 커밋 id 아님')).toBeInTheDocument();
    expect(screen.getByText('변경 범위·현재와의 관계: 비교 불가 — 정식 커밋 id 아님')).toBeInTheDocument();
    expect(screen.queryByText(/기준: 기록되지 않음/)).toBeNull();
    expect(screen.getByText('통과로 기록됨')).toBeInTheDocument();
  });

  it('a record without reviewed_commit reads as a value inside both reason frames — no repeated "검토 대상"', async () => {
    mockGetEvidence.mockResolvedValue(
      evidence({ reason: 'no-reviewed-commit', target: undefined, scope: undefined, current: undefined }),
    );
    renderDetail(makeNode({ status: 'implemented' }), [sealed({ reviewedCommit: undefined })]);
    expand();
    expect(await screen.findByText('검토 대상 확인 불가: 기록에 버전이 없음')).toBeInTheDocument();
    expect(screen.getByText('변경 범위·현재와의 관계: 비교 불가 — 기록에 버전이 없음')).toBeInTheDocument();
    expect(screen.queryByText(/검토 대상.*검토 대상/)).toBeNull();
  });

  it('a failed fetch stays inside the block — the rest of the detail renders — and retry reads again', async () => {
    mockGetEvidence.mockRejectedValueOnce(new Error('network'));
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    expect(await screen.findByText(/근거를 불러오지 못했습니다/)).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-change-log')).toBeInTheDocument();
    expect(screen.getByText('코드 리뷰')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByText('기준: 기록되지 않음 · 대상: f39dff8')).toBeInTheDocument();
    expect(mockGetEvidence).toHaveBeenCalledTimes(2);
  });

  it('never caches: collapsing and opening again reads again', async () => {
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    await screen.findByText('기준: 기록되지 않음 · 대상: f39dff8');
    fireEvent.click(screen.getByRole('button', { name: '근거 접기' }));
    expand();
    await screen.findByText('기준: 기록되지 않음 · 대상: f39dff8');
    expect(mockGetEvidence).toHaveBeenCalledTimes(2);
  });

  it('moving to another node collapses the block and drops the late answer of the old one', async () => {
    let resolveOld: (v: GrovespecReviewEvidence) => void = () => {};
    mockGetEvidence.mockReturnValueOnce(new Promise((r) => { resolveOld = r; }));
    const { rerender } = renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    const other = makeNode({ id: 'TASK-6', status: 'done', filePath: 'docs/tasks/TASK-6.md' });
    rerender(
      <GrovespecNodeDetail node={other} reviews={[sealed({ nodeId: 'TASK-6' })]} projectSlug="test-slug" />,
    );
    resolveOld(evidence());
    await waitFor(() => expect(screen.getByRole('button', { name: '근거 보기' })).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.queryByText('기준: 기록되지 않음 · 대상: f39dff8')).toBeNull();
    expect(mockGetEvidence).toHaveBeenCalledTimes(1);
  });

  it('opens from the keyboard (native button, Enter and Space)', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const user = userEvent.setup();
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    const toggle = screen.getByRole('button', { name: '근거 보기' });
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('is read-only and never phrases a verdict on validity', async () => {
    renderDetail(makeNode({ status: 'done' }), [sealed()]);
    expand();
    await screen.findByText('기준: 기록되지 않음 · 대상: f39dff8');
    const names = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    for (const forbidden of [/재실행/, /승인/, /커밋하/, /push/i, /rerun/i]) {
      expect(names.some((n) => forbidden.test(n))).toBe(false);
    }
    const text = document.body.textContent ?? '';
    for (const forbidden of ['검증 실패', '무효', '통과함', '유효함']) expect(text).not.toContain(forbidden);
  });
});

// Story BS-55: a long Change Log folds to its newest entries.
describe('GrovespecNodeDetail — a long Change Log folds (Story BS-55)', () => {
  const LONG_DOC = [
    '## Contract',
    ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6'].join('\n'),
    '## AC',
    ...Array.from({ length: 7 }, (_, i) => `- [ ] criterion ${i + 1}`),
    '## Change Log',
    ...Array.from({ length: 5 }, (_, i) => `- 2026-11-0${i + 1} — entry ${i + 1}`),
  ].join('\n');

  /** Any node file reads as `doc`; no Change Log file exists. */
  function mockDoc(doc: string) {
    mockReadFile.mockImplementation((_slug: string, path: string) =>
      path.includes('/changelog/') ? Promise.reject(notFound()) : Promise.resolve(fileResponse(doc)),
    );
  }
  const renderFormat = (format: '1' | '2', node = makeNode()) =>
    render(<GrovespecNodeDetail node={node} reviews={[]} projectSlug="test-slug" format={format} />);

  it.each(['1', '2'] as const)('format %s: the newest three entries — the rest behind "more", and back', async (format) => {
    mockDoc(LONG_DOC);
    renderFormat(format);

    await screen.findByTestId('grovespec-change-log');
    // The Contract and the AC stay in the editor.
    expect(screen.queryByText(/line 1|criterion/)).not.toBeInTheDocument();
    expect(logLines()).toEqual(['2026-11-03 — entry 3', '2026-11-04 — entry 4', '2026-11-05 — entry 5']);

    fireEvent.click(screen.getByRole('button', { name: '이전 기록 2개 더 보기' }));
    expect(logLines()).toHaveLength(5);
    expect(logLines()[0]).toBe('2026-11-01 — entry 1');

    fireEvent.click(screen.getByRole('button', { name: '접기' }));
    expect(logLines()).toHaveLength(3);
  });

  it('starts folded again on another node', async () => {
    mockDoc(LONG_DOC);
    const { rerender } = renderFormat('2');
    fireEvent.click(await screen.findByRole('button', { name: '이전 기록 2개 더 보기' }));
    expect(logLines()).toHaveLength(5);

    rerender(
      <GrovespecNodeDetail node={makeNode({ id: 'TASK-6', filePath: 'docs/tasks/TASK-6.md' })} reviews={[]} projectSlug="test-slug" format="2" />,
    );
    await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('test-slug', 'docs/tasks/TASK-6.md'));
    expect(await screen.findByRole('button', { name: '이전 기록 2개 더 보기' })).toBeInTheDocument();
    expect(logLines()).toHaveLength(3);
  });

  it('offers no "more" for sections within their limits', async () => {
    mockDoc(FULL_DOC);
    renderFormat('2');
    await screen.findByTestId('grovespec-change-log');
    expect(screen.queryByRole('button', { name: /더 보기|접기/ })).not.toBeInTheDocument();
  });
});
