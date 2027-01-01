/**
 * GrovespecLoopCard Tests — the `grovespec next` runner-loop card (Story 55.2).
 *
 * The spawn path is asserted at the API-module seam (generated source → hub
 * createInstance → instance-detail navigation); navigation, toasts and the
 * settings probe are mocked at their module seams.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import {
  RUNNER_RUN_LEVEL_REQUIRED,
  type EngineProvider,
  type GrovespecNodeStatus,
  type GrovespecReviewCycle,
  type GrovespecStatusResponse,
  type GrovespecTreeNode,
  type RunnerInstanceRow,
} from '@hammoc/shared';
import { ApiError } from '../../../../services/api/client';
import type { ComponentProps } from 'react';
import { GrovespecLoopCard as LoopCardView } from '../GrovespecLoopCard';
import { useProjectSettingsRead } from '../../../../hooks/useProjectSettingsRead';
import { effectiveEngineOf } from '../../../../hooks/useProjectEffectiveEngine';
import { methodologyLoopMaxOf, useMethodologyLoopMax } from '../../../../hooks/useMethodologyLoopMax';
import { loopEngineFor, type LoopEngineState } from '../../MethodologyEngineSelect';

/** The card with its cap read from the project settings, as the overview hands it down (Story 66.1). */
function GrovespecLoopCard(props: Omit<ComponentProps<typeof LoopCardView>, 'cap'>) {
  const cap = useMethodologyLoopMax(props.projectSlug, 'grovespecLoopMax');
  return <LoopCardView {...props} cap={cap} />;
}
import i18n from '../../../../i18n';
import { grovespecNextV2, grovespecStatusV2, grovespecStatusV2Unanswered } from '../../../../test-utils/grovespecV2Fixtures';

const CLAUDE_READY: LoopEngineState = { engine: 'claude', blocked: null };
import { buildGrovespecNextLoopScript } from '../../../../utils/grovespecLoop';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// useMethodologyLoopMax subscribes to the settings-changed feed.
vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const mockCreateInstance = vi.fn();
vi.mock('../../../../services/api/scriptRunner', () => ({
  scriptRunnerApi: { createInstance: (...args: unknown[]) => mockCreateInstance(...args) },
}));

// The project's loop cap (project settings › GroveSpec). Default: no override.
const mockGetSettings = vi.fn();
vi.mock('../../../../services/api/projects', () => ({
  projectsApi: { getSettings: (...args: unknown[]) => mockGetSettings(...args) },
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
    },
  };
}

/** timelog-3 shape: done root, one child parked at its sealed gate, one workable. */
function timelogData(): GrovespecStatusResponse {
  return makeData({
    tree: [
      node('TASK-1', 'root shell', 'done', {
        children: [node('TASK-2', 'store', 'draft'), node('TASK-3', 'rollup', 'draft')],
      }),
    ],
    derived: {
      nodeCount: 3,
      progress: { done: 1, total: 3 },
      actionableIds: ['TASK-2', 'TASK-3'],
      pendingApprovals: [{ nodeId: 'TASK-2', kind: 'verify' }],
      machineApprovedCount: 0,
      followupsTotal: 0,
    },
    reviews: [
      { nodeId: 'tree', kind: 'tree-verify', status: 'passed', approvedBy: 'human', openIssues: [], adjudications: [] },
      { nodeId: 'TASK-2', kind: 'verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] },
    ],
  });
}

/** Every actionable sealed clean — 0.18: the loop's own approve step in both modes. */
function cleanSealData(): GrovespecStatusResponse {
  return makeData({
    tree: [node('TASK-1', 'root', 'done', { children: [node('TASK-2', 'store', 'draft')] })],
    derived: {
      nodeCount: 2,
      progress: { done: 1, total: 2 },
      actionableIds: ['TASK-2'],
      pendingApprovals: [{ nodeId: 'TASK-2', kind: 'verify' }],
    },
    reviews: [
      { nodeId: 'TASK-2', kind: 'verify', status: 'passed', approvedBy: 'pending', openIssues: [], adjudications: [] },
    ],
  });
}

/** The one sealed node gate that waits on a human: passed, issues still listed. */
function stuckSealData(): GrovespecStatusResponse {
  const data = cleanSealData();
  data.reviews[0].openIssues = [{ what: 'left open' }];
  return data;
}

/** A runner button once the project's cap has arrived (both wait for it). */
async function enabledRunner(testId: string): Promise<HTMLElement> {
  const button = await screen.findByTestId(testId);
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

describe('GrovespecLoopCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({});
    mockCreateInstance.mockResolvedValue({
      instance: { instanceId: 'inst-7', displayName: '(ad-hoc) #1', state: 'created' },
    });
  });

  it('enables Ask and Auto for an armed recheck even when every task is done', async () => {
    const data = makeData({ tree: [node('TASK-1', 'origin', 'done')], derived: { nodeCount: 1, progress: { done: 1, total: 1 } } });
    const candidate = { node: 'TASK-2', from: 'TASK-1', need: 'Changed contract', declared: '', closed: '', verdict: '' };
    data.recheck = { state: 'armed', path: '.grovespec/candidates.yaml', open: [candidate], armed: [candidate], waiting: [], broken: null };
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    await enabledRunner('grovespec-loop-ask');
    await enabledRunner('grovespec-loop-auto');
    fireEvent.click(screen.getByTestId('grovespec-loop-ask'));
    await waitFor(() =>
      expect(mockCreateInstance).toHaveBeenCalledWith('test-slug', { source: buildGrovespecNextLoopScript(false, 100, 'claude'), label: 'grovespec-next' }),
    );
  });

  it('blocks both modes for a broken ledger even when Auto has clean gates to take', async () => {
    const data = cleanSealData();
    data.recheck = { state: 'broken', path: '.grovespec/candidates.yaml', open: [], armed: [], waiting: [], broken: 'Invalid node/from entry' };
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-blocked-reason')).toHaveTextContent('진행 기록을 읽을 수 없습니다');
    fireEvent.click(screen.getByTestId('grovespec-loop-auto'));
    expect(screen.queryByTestId('grovespec-auto-loop-dialog')).not.toBeInTheDocument();
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('disables an open Auto confirmation when the snapshot becomes stale', async () => {
    const data = timelogData();
    const { rerender } = render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    expect(screen.getByTestId('grovespec-auto-loop-dialog')).toBeInTheDocument();
    rerender(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} isStale />);
    expect(screen.getByTestId('grovespec-auto-loop-confirm')).toBeDisabled();
    fireEvent.click(screen.getByTestId('grovespec-auto-loop-confirm'));
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('blocks both runners while status is refreshing', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} isRefreshing />);
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-blocked-reason')).toHaveTextContent('갱신');
  });

  it('explains that armed rechecks precede any clean gate approvals in Auto', async () => {
    const data = cleanSealData();
    const candidate = { node: 'TASK-1', from: 'TASK-3', need: 'Changed contract', declared: '', closed: '', verdict: '' };
    data.recheck = { state: 'armed', path: '.grovespec/candidates.yaml', open: [candidate], armed: [candidate], waiting: [], broken: null };
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    expect(screen.getByTestId('grovespec-auto-loop-dialog')).toHaveTextContent('먼저 변경 영향을 재확인합니다. 이후 TASK-2');
  });

  it('loop branch: ask spawns the generated loop source and navigates to the instance', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    fireEvent.click(await enabledRunner('grovespec-loop-ask'));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-7'));
    expect(mockCreateInstance).toHaveBeenCalledTimes(1);
    const [slug, input] = mockCreateInstance.mock.calls[0];
    expect(slug).toBe('test-slug');
    // Default cap (no project override), plain ask prompt, NOTHING_TO_WORK exit;
    // the label names the instance after the command ("grovespec-next #N").
    expect(input).toEqual({ source: buildGrovespecNextLoopScript(false, 100, 'claude'), label: 'grovespec-next' });
  });

  it('auto asks for confirmation first, naming the sealed gates it would take', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    expect(mockCreateInstance).not.toHaveBeenCalled();

    const dialog = screen.getByTestId('grovespec-auto-loop-dialog');
    expect(dialog.textContent).toContain('TASK-2');

    fireEvent.click(screen.getByTestId('grovespec-auto-loop-confirm'));
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
    expect(mockCreateInstance.mock.calls[0][1].source).toContain('`grovespec next auto`');
    expect(mockCreateInstance.mock.calls[0][1].label).toBe('grovespec-next-auto');
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-7'));
  });

  // RU-13.3 v2 #30 — Escape is the confirmation's cancel, through the shared stack.
  it('Escape cancels the auto confirmation without spawning (RU-13.3 v2 #30)', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    const dialog = screen.getByTestId('grovespec-auto-loop-dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });

    expect(screen.queryByTestId('grovespec-auto-loop-dialog')).not.toBeInTheDocument();
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('ask and auto both run with the project cap from settings (loopMax baseline carried over)', async () => {
    mockGetSettings.mockResolvedValue({ grovespecLoopMax: 7 });
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    fireEvent.click(await enabledRunner('grovespec-loop-ask'));
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    fireEvent.click(screen.getByTestId('grovespec-auto-loop-confirm'));
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(2));

    expect(mockGetSettings).toHaveBeenCalledWith('test-slug');
    expect(mockCreateInstance.mock.calls[0][1].source).toContain('for (let i = 1; i <= 7; i++)');
    expect(mockCreateInstance.mock.calls[1][1].source).toContain('for (let i = 1; i <= 7; i++)');
    expect(mockCreateInstance.mock.calls[1][1].source).toContain('`grovespec next auto`');
  });

  it('keeps both runners off until the project cap has arrived', async () => {
    mockGetSettings.mockReturnValue(new Promise(() => {}));
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    const ask = await screen.findByTestId('grovespec-loop-ask');
    expect(ask).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    fireEvent.click(ask);
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('guards against double-click while a spawn is in flight (no queue gating anymore)', async () => {
    let resolveCreate!: (v: unknown) => void;
    mockCreateInstance.mockReturnValue(new Promise((r) => { resolveCreate = r; }));
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    const ask = await enabledRunner('grovespec-loop-ask');
    fireEvent.click(ask);
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
    fireEvent.click(ask);
    expect(mockCreateInstance).toHaveBeenCalledTimes(1);
    resolveCreate({ instance: { instanceId: 'inst-7', displayName: 'x', state: 'created' } });
    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
  });

  it('states the runner semantics honestly: card note + dialog note (AC3)', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    expect(await screen.findByTestId('grovespec-loop-runner-note')).toBeInTheDocument();
    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    const dialog = screen.getByTestId('grovespec-auto-loop-dialog');
    // The queue era's permission-mode line is gone — the dialog explains the
    // runner semantics (Claude headless, no permission pauses) instead.
    expect(dialog.textContent).toContain('Claude');
  });

  it('keeps both runners off with the engine reason while the project default engine is unresolved (BS-38)', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={{ engine: undefined, blocked: 'resolving' }} />);
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());

    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-engine-blocked')).toHaveTextContent(i18n.t('common:nextSteps.loopRunner.engineResolving'));
    expect(screen.queryByTestId('grovespec-loop-runner-note')).toBeNull();
  });

  it('an unavailable loop engine blocks both runners with the existing unavailable reason', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={{ engine: 'codex', blocked: 'unavailable' }} />);
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());

    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-engine-blocked')).toHaveTextContent(i18n.t('common:methodologyEngine.codexUnavailable'));
    expect(screen.getByTestId('grovespec-loop-runner-note')).toHaveTextContent(/codex/i);
  });

  it('the Claude loop engine is pinned explicitly too (BS-38)', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    fireEvent.click(await enabledRunner('grovespec-loop-ask'));
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
    expect(mockCreateInstance.mock.calls[0][1].source).toContain("api.session({ engine: 'claude' })");
  });

  it('pins the dashboard Codex pick into both loop sources; note and dialog say Codex', async () => {
    render(<GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={{ engine: 'codex', blocked: null }} />);

    expect(await screen.findByTestId('grovespec-loop-runner-note')).toHaveTextContent(/codex/i);

    fireEvent.click(await enabledRunner('grovespec-loop-ask'));
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(1));
    expect(mockCreateInstance.mock.calls[0][1]).toEqual({
      source: buildGrovespecNextLoopScript(false, 100, 'codex'),
      label: 'grovespec-next',
    });
    expect(mockCreateInstance.mock.calls[0][1].source).toContain("api.session({ engine: 'codex' })");

    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    expect(screen.getByTestId('grovespec-auto-loop-dialog').textContent).toMatch(/codex/i);
    fireEvent.click(screen.getByTestId('grovespec-auto-loop-confirm'));
    await waitFor(() => expect(mockCreateInstance).toHaveBeenCalledTimes(2));
    expect(mockCreateInstance.mock.calls[1][1].source).toContain("api.session({ engine: 'codex' })");
  });

  it('shows the waiting list rows with node ids', async () => {
    render(<GrovespecLoopCard data={stuckSealData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    expect((await screen.findByText(/TASK-2/)).textContent).toContain('TASK-2 store');
  });

  it('a clean seal is nothing to decide: ask and auto both run it (0.18), auto naming it', async () => {
    render(<GrovespecLoopCard data={cleanSealData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    await enabledRunner('grovespec-loop-ask');
    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    expect(screen.getByTestId('grovespec-auto-loop-dialog')).toHaveTextContent('TASK-2');
  });

  it('human-wait on a seal still listing issues: both buttons disabled (no mode approves past them)', async () => {
    render(<GrovespecLoopCard data={stuckSealData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
  });

  it('plan branch: loop-only card — both runners disabled under the "complete plan first" notice', async () => {
    const data = makeData({ derived: { nodeCount: 0 } });
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    expect(await screen.findByTestId('grovespec-loop-plan-notice')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    // The plan recommendation lives on the next-step card, not here.
    expect(screen.queryByTestId('grovespec-plan-cta')).not.toBeInTheDocument();
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('plan branch keeps auto off even when stale sealed gates would otherwise arm it', async () => {
    // All done + parked followups (plan #N) while a sealed clean gate lingers:
    // the loop must not run ahead of the due planning pass.
    const data = makeData({
      tree: [node('TASK-1', 'root', 'done')],
      derived: {
        nodeCount: 1,
        progress: { done: 1, total: 1 },
        pendingApprovals: [{ nodeId: 'TASK-1', kind: 'review' }],
        followupsTotal: 2,
      },
      reviews: [
        {
          nodeId: 'TASK-1',
          kind: 'review',
          status: 'passed',
          approvedBy: 'pending',
          openIssues: [],
          adjudications: [],
        },
      ],
    });
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    expect(await screen.findByTestId('grovespec-loop-plan-notice')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
  });

  it('renders the standing ratify badge, and renders ONLY it when everything else is done clean', async () => {
    const data = makeData({
      tree: [node('TASK-1', 'root', 'done')],
      derived: {
        nodeCount: 1,
        progress: { done: 1, total: 1 },
        machineApprovedCount: 2,
      },
    });
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    expect(await screen.findByTestId('grovespec-ratify-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-loop-ask')).not.toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-loop-plan-notice')).not.toBeInTheDocument();
  });

  it('renders nothing at all when done clean with no machine approvals', () => {
    const data = makeData({
      tree: [node('TASK-1', 'root', 'done')],
      derived: { nodeCount: 1, progress: { done: 1, total: 1 } },
    });
    const { container } = render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('GrovespecLoopCard — SR-B v2 #25: a start that waited on a dialog judges the running loop again', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({});
    mockCreateInstance.mockResolvedValue({
      instance: { instanceId: 'inst-7', displayName: 'grovespec-next #2', state: 'created' },
    });
  });

  const running: RunnerInstanceRow = {
    instanceId: 'inst-other',
    scriptName: null,
    displayName: 'grovespec-next #1',
    label: 'grovespec-next',
    createdAt: '2026-11-01T00:00:00.000Z',
    state: 'running',
  };
  const card = (runs: RunnerInstanceRow[]) => (
    <MemoryRouter>
      <GrovespecLoopCard data={timelogData()} projectSlug="test-slug" loopEngine={CLAUDE_READY} launches={{ runs, sessions: [], forgetSession: async () => {} }} />
    </MemoryRouter>
  );

  it('a loop another device started while the auto confirmation was open is opened, not doubled', async () => {
    const { rerender } = render(card([]));
    fireEvent.click(await enabledRunner('grovespec-loop-auto'));
    expect(screen.getByTestId('grovespec-auto-loop-dialog')).toBeInTheDocument();
    rerender(card([running]));
    fireEvent.click(screen.getByTestId('grovespec-auto-loop-confirm'));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-other'));
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('a loop started while the run-level pick was open is opened; the picked launch is not sent', async () => {
    mockCreateInstance.mockRejectedValueOnce(new ApiError(409, RUNNER_RUN_LEVEL_REQUIRED, 'pick'));
    const { rerender } = render(card([]));
    fireEvent.click(await enabledRunner('grovespec-loop-ask'));
    await screen.findByTestId('runner-run-level-dialog');
    rerender(card([running]));
    fireEvent.click(screen.getByTestId('runner-run-level-bypass'));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/project/test-slug/runner/inst-other'));
    expect(mockCreateInstance).toHaveBeenCalledTimes(1); // only the refused first attempt
  });
});

/**
 * RU-04.2.1 v2 #25 — the engine and the cap come from the same settings read.
 * The card runs on the real settings read here (not a prop fixture) — one read
 * for both, as the overview wires it (Story 66.1) — so a read that fails takes
 * both down together, as in the app.
 */
describe('GrovespecLoopCard — RU-04.2.1 v2 #25: settings it could not read block the loops with a retry', () => {
  function LiveEngineCard({ pick }: { pick?: EngineProvider }) {
    // As the overview wires it: one settings read for the engine and the cap (Story 66.1).
    const projectSettings = useProjectSettingsRead('test-slug', { followGlobalDefault: true });
    const loopEngine = loopEngineFor(
      {
        choice: pick ?? 'default',
        setChoice: () => {},
        engine: pick,
        degraded: false,
        claudeAvailable: true,
        codexAvailable: true,
      },
      effectiveEngineOf(projectSettings),
    );
    return <LoopCardView data={timelogData()} projectSlug="test-slug" loopEngine={loopEngine} cap={methodologyLoopMaxOf(projectSettings, 'grovespecLoopMax')} />;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockRejectedValue(new Error('500'));
  });

  it('on Default: both off, the reason with a retry, and no "runs on the default cap" line', async () => {
    render(<LiveEngineCard />);

    expect(await screen.findByTestId('grovespec-loop-engine-blocked')).toHaveTextContent(
      i18n.t('common:nextSteps.loopRunner.engineUnresolved'),
    );
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-engine-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('grovespec-loop-cap-unread')).toBeNull();
  });

  it('a retry that reads reads both again and frees the loops — no page reload', async () => {
    render(<LiveEngineCard />);
    const retry = await screen.findByTestId('grovespec-loop-engine-retry');
    mockGetSettings.mockResolvedValue({ effectiveProvider: 'codex', grovespecLoopMax: 9 });
    const before = mockGetSettings.mock.calls.length;

    fireEvent.click(retry);
    // While it reads, the reason is "checking", not the failure.
    expect(screen.getByTestId('grovespec-loop-engine-blocked')).toHaveTextContent(
      i18n.t('common:nextSteps.loopRunner.engineResolving'),
    );

    await enabledRunner('grovespec-loop-ask');
    expect(screen.getByTestId('grovespec-loop-auto')).toBeEnabled();
    expect(mockGetSettings.mock.calls.length - before).toBe(1); // one read for the engine and the cap (Story 66.1)
    expect(screen.queryByTestId('grovespec-loop-engine-blocked')).toBeNull();
    expect(screen.queryByTestId('grovespec-loop-cap-unread')).toBeNull();
    expect(screen.getByTestId('grovespec-loop-ask')).toHaveTextContent('9');
    expect(screen.getByTestId('grovespec-loop-runner-note')).toHaveTextContent(/codex/i);
  });

  it('a retry that fails again leaves it as it was', async () => {
    render(<LiveEngineCard />);
    fireEvent.click(await screen.findByTestId('grovespec-loop-engine-retry'));

    expect(await screen.findByTestId('grovespec-loop-engine-retry')).toBeInTheDocument();
    expect(screen.getByTestId('grovespec-loop-engine-blocked')).toHaveTextContent(
      i18n.t('common:nextSteps.loopRunner.engineUnresolved'),
    );
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.queryByTestId('grovespec-loop-cap-unread')).toBeNull();
  });

  it.each(['claude', 'codex'] as const)('a %s pick on the selector runs on the default cap and says so (#13)', async (pick) => {
    render(<LiveEngineCard pick={pick} />);

    expect(await screen.findByTestId('grovespec-loop-cap-unread')).toHaveTextContent('100');
    await enabledRunner('grovespec-loop-ask');
    expect(screen.queryByTestId('grovespec-loop-engine-blocked')).toBeNull();
  });
});

describe('GrovespecLoopCard — format 2 (GroveSpec 1.0): the runtime routes, the card reads its answer', () => {
  const stopped = (kind: string, lines: string[] = [`next: ${kind}`]) =>
    grovespecNextV2({ runnable: false, kind, target: null, step: null, skill: null, model: null, lines });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({});
    mockCreateInstance.mockResolvedValue({
      instance: { instanceId: 'inst-7', displayName: '(ad-hoc) #1', state: 'created' },
    });
  });

  it('runs the same loop on a runnable package step', async () => {
    render(<GrovespecLoopCard data={grovespecStatusV2()} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    fireEvent.click(await enabledRunner('grovespec-loop-ask'));

    await waitFor(() =>
      expect(mockCreateInstance).toHaveBeenCalledWith('test-slug', { source: buildGrovespecNextLoopScript(false, 100, 'claude'), label: 'grovespec-next' }),
    );
  });

  it('blocked: both runners off, saying every remaining package is blocked', async () => {
    render(
      <GrovespecLoopCard data={grovespecStatusV2({ next: stopped('blocked') })} projectSlug="test-slug" loopEngine={CLAUDE_READY} />,
    );

    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-blocked-reason')).toHaveTextContent(
      '남은 작업 패키지가 모두 막혀 있습니다 — 이유는 다음 작업 카드의 GroveSpec 보고에 있습니다.',
    );
    fireEvent.click(screen.getByTestId('grovespec-loop-auto'));
    expect(screen.queryByTestId('grovespec-auto-loop-dialog')).not.toBeInTheDocument();
    expect(mockCreateInstance).not.toHaveBeenCalled();
  });

  it('lists a ruling as the package and the runtime\'s own sentence, beside the tree approval', async () => {
    const data = grovespecStatusV2({
      next: stopped('waiting'),
      treeGate: { kind: 'decomposition', awaitingHuman: true, escalated: false },
      decisions: [{ kind: 'escalation', id: 'WP-2', text: 'Export as CSV or XLSX? The brief names both.' }],
    });
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    const notice = await screen.findByTestId('grovespec-waiting-notice');
    const rows = notice.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('스펙 트리 검증 · 스펙 트리 승인 대기');
    expect(rows[1]).toHaveTextContent('WP-2 the export button · Export as CSV or XLSX? The brief names both.');
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
  });

  it.each([
    ['no answer', grovespecStatusV2Unanswered()],
    ['an undecidable answer', grovespecStatusV2({ next: stopped('unreadable') })],
  ])('%s: both runners off, saying the runtime could not decide', async (_label, data) => {
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    expect(await screen.findByTestId('grovespec-loop-blocked-reason')).toHaveTextContent(
      'GroveSpec이 다음 단계를 정하지 못했거나 응답하지 않았습니다',
    );
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    expect(screen.getByTestId('grovespec-loop-auto')).toBeDisabled();
    // Format 1's ledger wording does not apply — format 2 keeps no recheck ledger.
    expect(screen.getByTestId('grovespec-loop-blocked-reason')).not.toHaveTextContent(
      i18n.t('common:nextSteps.grovespecRecheck.errorDesc'),
    );
  });

  it('a due plan: the follow-up notice in format-2 words, the initial one on an empty tree', async () => {
    const plan = grovespecNextV2({ kind: 'plan', target: null, step: null, skill: 'grovespec-plan', model: null, lines: ['next: plan'] });
    const { unmount } = render(
      <GrovespecLoopCard data={grovespecStatusV2({ next: plan })} projectSlug="test-slug" loopEngine={CLAUDE_READY} />,
    );
    expect(await screen.findByTestId('grovespec-loop-plan-notice')).toHaveTextContent(
      '모든 작업 패키지가 닫혔고 미뤄 둔 작업이 있습니다 — 다음 계획 차례입니다.',
    );
    expect(screen.getByTestId('grovespec-loop-ask')).toBeDisabled();
    unmount();

    render(<GrovespecLoopCard data={grovespecStatusV2({ next: plan, tree: [] })} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);
    expect(await screen.findByTestId('grovespec-loop-plan-notice')).toHaveTextContent(
      i18n.t('common:nextSteps.grovespecLoop.planInitialDesc'),
    );
  });

  it('auto names the package whose clean seal it would take first — never a recheck', async () => {
    const data = grovespecStatusV2({
      next: grovespecNextV2({ step: 'approve', skill: null, lines: ['next: WP-1 approve'] }),
      reviews: [
        { nodeId: 'WP-1', kind: 'review', status: 'passed', approvedBy: 'pending', reviewedCommit: 'abc1234', openIssues: [], adjudications: [] },
      ],
    });
    data.packages[0] = { ...data.packages[0], status: 'review' };
    render(<GrovespecLoopCard data={data} projectSlug="test-slug" loopEngine={CLAUDE_READY} />);

    fireEvent.click(await enabledRunner('grovespec-loop-auto'));

    const dialog = screen.getByTestId('grovespec-auto-loop-dialog');
    expect(dialog).toHaveTextContent(i18n.t('common:nextSteps.grovespecLoop.dialogFirstAction', { ids: 'WP-1' }));
    expect(dialog).not.toHaveTextContent('먼저 변경 영향을 재확인합니다');
  });

  it('nothing to do: only the standing ratify badge, or nothing at all', async () => {
    const { container, unmount } = render(
      <GrovespecLoopCard data={grovespecStatusV2({ next: stopped('nothing') })} projectSlug="test-slug" loopEngine={CLAUDE_READY} />,
    );
    expect(container).toBeEmptyDOMElement();
    unmount();

    render(
      <GrovespecLoopCard
        data={grovespecStatusV2({ next: stopped('nothing'), decisions: [{ kind: 'ratify', id: 'WP-1', text: 'Machine-approved.' }] })}
        projectSlug="test-slug"
        loopEngine={CLAUDE_READY}
      />,
    );
    expect(await screen.findByTestId('grovespec-ratify-badge')).toHaveTextContent('기계 승인 1');
    expect(screen.queryByTestId('grovespec-loop-ask')).not.toBeInTheDocument();
  });
});
