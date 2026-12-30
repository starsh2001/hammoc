/**
 * GrovespecNextStepCard Tests
 * [Source: Story 42.2 - Task 3.5]
 */

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  GrovespecNodeStatus,
  GrovespecReviewCycle,
  GrovespecStatusResponse,
  GrovespecTreeNode,
} from '@hammoc/shared';
import { GrovespecNextStepCard } from '../GrovespecNextStepCard';
import { startSessionWithPrompt } from '../../../../utils/startSessionWithPrompt';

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

vi.mock('../../../../utils/uuid.js', () => ({
  generateUUID: () => 'mock-uuid-1234',
}));

vi.mock('../../../../utils/startSessionWithPrompt', () => ({
  startSessionWithPrompt: vi.fn(() => 'mock-uuid-1234'),
}));

function node(
  id: string,
  name: string,
  status?: string,
  opts?: { blockedBy?: string[]; children?: GrovespecTreeNode[] },
): GrovespecTreeNode {
  return {
    id,
    name,
    ...(status !== undefined && { status }),
    blockedBy: opts?.blockedBy ?? [],
    children: opts?.children ?? [],
  };
}

function emptyCounts(): Record<GrovespecNodeStatus, number> {
  return { sketch: 0, draft: 0, approved: 0, implemented: 0, reviewed: 0, fixed: 0, done: 0 };
}

function makeData(overrides: {
  tree?: GrovespecTreeNode[];
  derived?: Partial<GrovespecStatusResponse['derived']>;
  reviews?: GrovespecReviewCycle[];
  specDocs?: Partial<GrovespecStatusResponse['specDocs']>;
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
    tree: overrides.tree ?? [],
    derived: {
      statusCounts: emptyCounts(),
      progress: { done: 0, total: 0 },
      nodeCount: 0,
      maxDepth: 0,
      actionableIds: [],
      confirmGateIds: [],
      escalated: [],
      ...overrides.derived,
    },
    reviews: overrides.reviews ?? [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref', fileCount: 0 },
      findings: { exists: false, path: 'docs/findings.md' },
      restructuring: { exists: false, path: 'docs/restructuring.md' },
      taskFileCount: 0,
      ...overrides.specDocs,
    },
  };
}

/** Build-phase fixture: done root with a fixed and a sketch child actionable. */
function buildData(): GrovespecStatusResponse {
  return makeData({
    tree: [
      node('TASK-1', 'root', 'done', {
        children: [node('TASK-2', 'theme', 'fixed'), node('TASK-3', 'billing', 'sketch')],
      }),
    ],
    derived: {
      nodeCount: 3,
      progress: { done: 1, total: 3 },
      actionableIds: ['TASK-2', 'TASK-3'],
    },
    // The sketch child arms the decomposition gate — an open (legacy passed)
    // tree cycle keeps this fixture in the build phase.
    reviews: [
      { nodeId: 'tree', kind: 'tree-verify', status: 'passed', openIssues: [], adjudications: [] },
    ],
  });
}

describe('GrovespecNextStepCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const candidate = { node: 'TASK-2', from: 'TASK-1', need: 'Changed retry contract', declared: '2026-10-04T00:00:00Z', closed: '', verdict: '' };

  it('rechecks the entire armed set from an all-done tree without showing completion', () => {
    const data = makeData({
      tree: [node('TASK-1', 'origin', 'done'), node('TASK-2', 'consumer', 'done')],
      derived: { nodeCount: 2, progress: { done: 2, total: 2 } },
    });
    data.recheck = { state: 'armed', path: '.grovespec/candidates.yaml', open: [candidate], armed: [candidate], waiting: [], broken: null };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" engine="codex" />);
    expect(screen.queryByText('프로젝트 완료')).not.toBeInTheDocument();
    expect(screen.getByTestId('grovespec-recheck-candidates')).toHaveTextContent('TASK-2 · 변경 출처 TASK-1 · 재확인 가능');
    expect(screen.getByText(candidate.need)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /grovespec recheck/ }));
    expect(startSessionWithPrompt).toHaveBeenCalledWith({ projectSlug: 'test-slug', prompt: 'grovespec recheck', engine: 'codex', origin: 'grovespec:recheck' });
  });

  it('keeps waiting candidates visible alongside runnable ordinary work', () => {
    const data = buildData();
    data.recheck = { state: 'waiting', path: '.grovespec/candidates.yaml', open: [candidate], armed: [], waiting: [candidate], broken: null };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    expect(screen.getByTestId('grovespec-recheck-candidates')).toHaveTextContent('출처 작업 완료 대기');
    expect(screen.getByRole('button', { name: /grovespec review → TASK-2/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /grovespec recheck/ })).not.toBeInTheDocument();
  });

  it('groups the consumers of one origin change into a single row with the need shown once', () => {
    const data = buildData();
    const shared = { from: 'TASK-9', need: 'Cam takes camera parameters as data', declared: '2026-10-10T00:00:00Z', closed: '', verdict: '' };
    const other = { node: 'TASK-2', from: 'TASK-8', need: 'PolyAruco loses its file-path constructor', declared: '2026-10-10T00:00:00Z', closed: '', verdict: '' };
    const open = [{ node: 'TASK-2', ...shared }, { node: 'TASK-3', ...shared }, { node: 'TASK-4', ...shared }, other];
    data.recheck = { state: 'waiting', path: '.grovespec/candidates.yaml', open, armed: [], waiting: open, broken: null };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    const box = screen.getByTestId('grovespec-recheck-candidates');
    // Collapsed by default: title and count stay visible above the actions.
    const title = within(box).getByText('재확인 후보');
    expect(title).toBeVisible();
    expect(within(box).getByText('4')).toBeVisible();
    expect(within(box).getByText(shared.need)).not.toBeVisible();
    fireEvent.click(title.closest('summary')!);
    expect(within(box).getByText(shared.need)).toBeVisible();
    const rows = within(box).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('TASK-2, TASK-3, TASK-4 · 변경 출처 TASK-9 · 출처 작업 완료 대기');
    expect(within(box).getAllByText(shared.need)).toHaveLength(1);
    // A consumer named by two origins keeps a row, and its reason, per origin.
    expect(rows[1]).toHaveTextContent('TASK-2 · 변경 출처 TASK-8 · 출처 작업 완료 대기');
    expect(rows[1]).toHaveTextContent(other.need);
  });

  it('offers ledger inspection and a diagnostic conversation for unreadable state', () => {
    const data = buildData();
    data.recheck = { state: 'broken', path: '.grovespec/candidates.yaml', open: [], armed: [], waiting: [], broken: 'Invalid node/from entry' };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(/진행 기록을 읽을 수 없습니다/)).toBeVisible();
    expect(within(alert).getByText('Invalid node/from entry')).not.toBeVisible();
    fireEvent.click(alert.querySelector('summary')!);
    expect(within(alert).getByText('Invalid node/from entry')).toBeVisible();
    expect(screen.queryByText(/착수 가능/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '.grovespec/candidates.yaml' }));
    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', '.grovespec/candidates.yaml');
    fireEvent.click(screen.getByRole('button', { name: /진행 상태 문제 확인/ }));
    expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].prompt).toContain('.grovespec/candidates.yaml');
    expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].prompt).not.toBe('grovespec recheck');
  });

  it('keeps an uncomputable retro state as a collapsed alert above the diagnosis action', () => {
    const data = makeData({
      tree: [node('TASK-1', 'origin', 'done')],
      derived: { nodeCount: 1, progress: { done: 1, total: 1 } },
    });
    data.milestone = { records: [], owed: false, broken: 'no readable anchor' };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    const alert = screen.getByTestId('grovespec-retro-problem');
    expect(within(alert).getByText(/회고가 필요한지 판단할 수 없습니다/)).toBeVisible();
    expect(within(alert).getByText('no readable anchor')).not.toBeVisible();
    fireEvent.click(alert.querySelector('summary')!);
    expect(within(alert).getByText('no readable anchor')).toBeVisible();
    expect(screen.getByRole('button', { name: /회고 상태 점검/ })).toBeEnabled();
  });

  it('leaves stale recommendations visible but prevents dispatch', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" isStale />);
    const button = screen.getByRole('button', { name: /grovespec review → TASK-2/ });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(startSessionWithPrompt).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('최신 상태를 확인하지 못했습니다');
  });

  it('renders lifecycle-reverse sorted recommendation buttons with the first as primary', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" />);

    const buttons = screen.getAllByRole('button');
    // fixed (TASK-2) outranks sketch (TASK-3).
    expect(buttons[0]).toHaveTextContent('grovespec review → TASK-2 · theme');
    expect(buttons[0].className).toContain('bg-emerald-50');
    expect(buttons[1]).toHaveTextContent('grovespec grow → TASK-3 · billing');
    expect(buttons[1].className).not.toContain('bg-emerald-50');
  });

  it('shows the breadcrumb subline on node recommendations', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" />);

    expect(screen.getByText('root › theme')).toBeInTheDocument();
  });

  it('shows the build phase pill with the actionable count', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" />);

    expect(screen.getByText(/빌드 단계 · 착수 가능 2/)).toBeInTheDocument();
  });

  it('navigates to a fresh session with the encoded ?task= skill command on click', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" />);

    fireEvent.click(screen.getByText('grovespec review → TASK-2 · theme'));

    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec review TASK-2',
      origin: 'grovespec:review:TASK-2',
      // A review repeats under one id: the node's round rides with the record (RU-04.2.1 v2 #10).
      originRound: 'fixed|none',
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-uuid-1234');
  });

  it('threads the dashboard engine override into the dispatch (explicit beats the chain)', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" engine="codex" />);

    fireEvent.click(screen.getByText('grovespec review → TASK-2 · theme'));

    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec review TASK-2',
      engine: 'codex',
      origin: 'grovespec:review:TASK-2',
      // A review repeats under one id: the node's round rides with the record (RU-04.2.1 v2 #10).
      originRound: 'fixed|none',
    });
  });

  it('disables recommendation buttons and shows the refreshing row while refreshing', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" isRefreshing />);

    expect(screen.getByText('프로젝트 상태 갱신 중…')).toBeInTheDocument();
    expect(screen.getByText('grovespec review → TASK-2 · theme').closest('button')).toBeDisabled();
  });

  it('renders blocked, stuck-gate, and escalation lines in the amber box above the actions', () => {
    const data = makeData({
      tree: [
        node('TASK-1', 'root', 'done', {
          children: [
            node('TASK-2', 'auth', 'implemented'),
            node('TASK-11', '윤초 보정', 'sketch', { blockedBy: ['TASK-2'] }),
            node('TASK-16', 'profile', 'reviewed'),
            node('TASK-18', 'theme', 'fixed'),
          ],
        }),
      ],
      derived: {
        nodeCount: 5,
        progress: { done: 1, total: 5 },
        actionableIds: ['TASK-2', 'TASK-16', 'TASK-18'],
        confirmGateIds: ['TASK-16'],
        pendingApprovals: [{ nodeId: 'TASK-16', kind: 'review' }],
        escalated: [{ nodeId: 'TASK-18', kind: 'review' }],
      },
      reviews: [
        {
          nodeId: 'TASK-16',
          kind: 'review',
          status: 'passed',
          approvedBy: 'pending',
          openIssues: [{ what: 'left open' }],
          adjudications: [],
        },
        {
          nodeId: 'TASK-18',
          kind: 'review',
          status: 'escalated',
          round: 5,
          maxRounds: 5,
          openIssues: [],
          adjudications: [],
        },
      ],
    });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    expect(screen.getByText('막힘 · 사람 판단 대기')).toBeInTheDocument();
    // ① blocked line with unresolved ids
    expect(screen.getByText('⛓ TASK-2 done 대기')).toBeInTheDocument();
    // ② stuck gate line — sealed passed with an issue left (excluded from the buttons)
    expect(screen.getByText(/리뷰는 통과했지만 기록에 이슈가 남아 있음/)).toBeInTheDocument();
    // ③ escalation line with merged rounds
    expect(screen.getByText(/리뷰 5\/5R → escalate/)).toBeInTheDocument();
    // Excluded from action buttons:
    expect(screen.queryByText(/TASK-16 · profile/)).not.toBeInTheDocument();
    expect(screen.queryByText(/TASK-18 · theme/)).not.toBeInTheDocument();
  });

  it('renders a fix-needed node as a fix button and a clean seal as an approve button (BS-15, 0.18)', () => {
    const data = makeData({
      tree: [
        node('TASK-1', 'root', 'done', {
          children: [node('TASK-2', 'auth parser', 'reviewed'), node('TASK-3', 'theme', 'reviewed')],
        }),
      ],
      derived: {
        nodeCount: 3,
        progress: { done: 1, total: 3 },
        actionableIds: ['TASK-2', 'TASK-3'],
        // TASK-2's review left open issues; TASK-3's came back clean.
        confirmGateIds: ['TASK-3'],
        pendingApprovals: [{ nodeId: 'TASK-3', kind: 'review' }],
        fixNeededIds: ['TASK-2'],
      },
      reviews: [
        { nodeId: 'TASK-3', kind: 'review', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] },
      ],
    });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    const fixButton = screen.getByText('grovespec fix → TASK-2 · auth parser');
    expect(fixButton).toBeInTheDocument();
    expect(screen.getByText('root › auth parser')).toBeInTheDocument();
    // The clean seal is nothing to decide — an approve step, not a human line.
    expect(screen.getByText('grovespec approve → TASK-3 · theme')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-attention-notice')).not.toBeInTheDocument();

    // Clicking dispatches the fix skill command at click time (no artifact writes).
    fireEvent.click(fixButton.closest('button')!);
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec fix TASK-2',
      origin: 'grovespec:fix:TASK-2',
      // A fix repeats under one id after a second review: the node's round rides with the record (RU-04.2.1 v2 verify3 #10).
      originRound: 'reviewed|none',
    });
  });

  it('labels a tree-verify escalation as tree verification instead of a task id', () => {
    const data = makeData({
      tree: [node('TASK-1', 'root', 'sketch')],
      derived: {
        nodeCount: 1,
        progress: { done: 0, total: 1 },
        escalated: [{ nodeId: 'tree', kind: 'tree-verify' }],
      },
      reviews: [
        {
          nodeId: 'tree',
          kind: 'tree-verify',
          status: 'escalated',
          round: 3,
          maxRounds: 3,
          openIssues: [],
          adjudications: [],
        },
      ],
    });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    // Target the escalation row itself — the phase badge now also reads
    // "스펙 트리 검증 단계", so a loose substring match would be ambiguous.
    expect(screen.getByText('⚠ 스펙 트리 검증')).toBeInTheDocument();
  });

  it('renders no amber box when there is nothing blocked, gated, or escalated', () => {
    render(<GrovespecNextStepCard data={buildData()} projectSlug="test-slug" />);

    expect(screen.queryByText('막힘 · 사람 판단 대기')).not.toBeInTheDocument();
  });

  it('recommends grovespec plan (#0) on an initialized project whose tree is still empty', () => {
    render(<GrovespecNextStepCard data={makeData({})} projectSlug="test-slug" />);

    const planButton = screen.getByText('grovespec plan → 트리 설계');
    expect(planButton).toBeInTheDocument();
    expect(screen.getByText(/계획 단계 · 착수 가능 1/)).toBeInTheDocument();

    fireEvent.click(planButton);
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec plan',
      origin: 'grovespec:plan',
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-uuid-1234');
  });

  it('recommends grovespec plan (#N) with the parked count when all done but backlog remains', () => {
    const data = makeData({
      tree: [node('TASK-1', 'root', 'done')],
      derived: { nodeCount: 1, progress: { done: 1, total: 1 }, followupsTotal: 3 },
    });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    expect(screen.getByText('grovespec plan → 트리 설계')).toBeInTheDocument();
    expect(screen.getByText(/밀린 일 3건/)).toBeInTheDocument();
  });

  it('recommends grovespec init only when the tree file itself is missing', () => {
    const data = makeData({ specDocs: { tree: { exists: false, path: 'docs/tree.md' } } });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    const initButton = screen.getByText('grovespec init → 프로젝트 스캐폴드');
    expect(initButton).toBeInTheDocument();

    fireEvent.click(initButton);
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec init',
      origin: 'grovespec:init',
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-uuid-1234');
  });

  it('replaces node recommendations with the bare grovespec verify in the tree-gate phase', () => {
    const data = makeData({
      tree: [node('TASK-1', 'root', 'sketch')],
      derived: { nodeCount: 1, progress: { done: 0, total: 1 }, actionableIds: ['TASK-1'] },
    });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    const gateButton = screen.getByText('grovespec verify → 스펙 트리');
    expect(gateButton).toBeInTheDocument();
    expect(screen.queryByText(/TASK-1/)).not.toBeInTheDocument();

    fireEvent.click(gateButton);
    expect(startSessionWithPrompt).toHaveBeenCalledWith({
      projectSlug: 'test-slug',
      prompt: 'grovespec verify',
      origin: 'grovespec:tree-gate',
    });
    expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/session/mock-uuid-1234');
  });

  it('shows the completed phase pill with the PartyPopper idiom and no action buttons', () => {
    const data = makeData({
      tree: [node('TASK-1', 'root', 'done')],
      derived: {
        nodeCount: 1,
        progress: { done: 1, total: 1 },
        statusCounts: { ...emptyCounts(), done: 1 },
      },
    });
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);

    expect(screen.getByText('빌드 완료')).toBeInTheDocument();
    expect(screen.queryByText(/grovespec /)).not.toBeInTheDocument();
  });

});

describe('GrovespecNextStepCard — RU-04.2.1 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('#14 an unreadable tree offers the diagnosis, never init', () => {
    render(
      <GrovespecNextStepCard
        data={makeData({ specDocs: { tree: { exists: false, path: 'docs/tree.md', unreadable: true } } })}
        projectSlug="proj"
      />,
    );

    expect(screen.getByText('스펙 트리 확인 필요')).toBeInTheDocument();
    expect(screen.queryByText(/초기화/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('읽을 수 없는 스펙 트리 확인'));
    expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].prompt).toMatch(/^Read docs\/tree\.md /);
  });

  it('#16 a sealed tree gate awaiting the person is listed as waiting, with no verify button', () => {
    render(
      <GrovespecNextStepCard
        data={makeData({
          tree: [node('TASK-1', 'root', 'sketch')],
          derived: { nodeCount: 1, progress: { done: 0, total: 1 }, pendingApprovals: [{ nodeId: 'tree', kind: 'tree-verify' }] },
          reviews: [
            { nodeId: 'tree', kind: 'tree-verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] },
          ],
        })}
        projectSlug="proj"
      />,
    );

    expect(screen.getByTestId('grovespec-tree-awaiting-human')).toHaveTextContent('스펙 트리 승인 대기');
    expect(screen.queryByRole('button', { name: /grovespec verify|스펙 트리 검증 실행/ })).not.toBeInTheDocument();
  });
});

describe('GrovespecNextStepCard — align and work packages (ISSUE-188)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the owed hotfixes and starts their alignment ahead of node work', () => {
    const data = buildData();
    data.hotfixes = { owed: [{ commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', subject: 'hotfix: login crashed' }], broken: null };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    const box = screen.getByTestId('grovespec-hotfixes-owed');
    fireEvent.click(within(box).getByText('정렬을 기다리는 hotfix').closest('summary')!);
    expect(within(box).getByRole('listitem')).toHaveTextContent('a1b2c3d · login crashed');
    expect(screen.queryByRole('button', { name: /grovespec review → TASK-2/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /grovespec revise → hotfix 정렬/ }));
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'grovespec revise align a1b2c3d', origin: 'grovespec:align',
    }));
  });

  it('offers an open work package as one step with its members and model', () => {
    const data = buildData();
    data.packages = { path: '.grovespec/packages.yaml', problems: [], list: [{ id: 'WP-1', model: 'sonnet', nodes: ['TASK-2', 'TASK-3'], open: true }] };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    const button = screen.getByRole('button', { name: /grovespec package → WP-1/ });
    expect(button).toHaveTextContent('TASK-2 · TASK-3 · 모델 sonnet');
    expect(screen.queryByRole('button', { name: /→ TASK-2/ })).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(startSessionWithPrompt).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'grovespec package WP-1', origin: 'grovespec:package:WP-1',
    }));
  });

  it('a package ledger problem is an alert with the ledger link and a diagnosis', () => {
    const data = buildData();
    data.packages = { path: '.grovespec/packages.yaml', problems: ["no top-level 'packages:' list"], list: [] };
    render(<GrovespecNextStepCard data={data} projectSlug="test-slug" />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '.grovespec/packages.yaml' }));
    expect(mockOpenFile).toHaveBeenCalledWith('test-slug', '.grovespec/packages.yaml');
    fireEvent.click(screen.getByRole('button', { name: /진행 상태 문제 확인/ }));
    expect(vi.mocked(startSessionWithPrompt).mock.calls[0][0].prompt).toContain('grovespec.mjs package');
  });
});
