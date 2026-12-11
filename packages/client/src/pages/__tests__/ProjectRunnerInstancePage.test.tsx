/**
 * Story 54.3 Task 8.9 / 9.4 — the instance detail: only the actions the state allows,
 * the header meta, hidden empty sections, the error-pause guide, the result, session release
 * confirmation and per-session pause, children in the tree, the not-found notice, and resume disabled when
 * scripts cannot run here (AC8).
 * Story 54.5 — the modified badge and original comparison, and the
 * edit-and-resume panel (state gating, dry-run preview with the instance
 * arguments, confirmed resume with the edited source, load saved script).
 */

import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { Link, MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RunnerInstanceDetail, RunnerSessionSummary } from '@hammoc/shared';

vi.mock('../../services/socket', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn() }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
}));

const api = vi.hoisted(() => ({
  listInstances: vi.fn(),
  getInstance: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  abort: vi.fn(),
  deleteInstance: vi.fn(),
  releaseSession: vi.fn(),
  getInstanceSource: vi.fn(),
  dryRun: vi.fn(),
  readScript: vi.fn(),
}));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));
const schedules = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock('../../services/api/promptSchedulesApi', () => ({ promptSchedulesApi: schedules }));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="codemirror" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));
vi.mock('../../components/LazyDiffViewer', () => ({
  LazyDiffViewer: ({ original, modified }: { original: string; modified: string }) => (
    <div data-testid="diff-viewer">
      <pre data-testid="diff-original">{original}</pre>
      <pre data-testid="diff-modified">{modified}</pre>
    </div>
  ),
}));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { ProjectRunnerInstancePage } from '../ProjectRunnerInstancePage';
import { useScriptRunnerStore } from '../../stores/scriptRunnerStore';
import { ApiError } from '../../services/api/client';

function detail(state: RunnerInstanceDetail['instance']['state'], extra: Partial<RunnerInstanceDetail> = {}): RunnerInstanceDetail {
  return {
    instance: {
      instanceId: 'i1',
      scriptName: 'greet',
      displayName: 'greet #1',
      createdAt: '2026-09-27T00:00:00Z',
      state,
    },
    hasFinalValue: false,
    ownedSessionIds: [],
    children: [],
    trace: [],
    traceAvailable: true,
    ...extra,
  };
}

function renderDetail(id = 'i1') {
  return render(
    <MemoryRouter initialEntries={[`/project/proj/runner/${id}`]}>
      <Routes>
        <Route path="/project/:projectSlug/runner/:instanceId" element={<ProjectRunnerInstancePage />} />
        <Route path="/project/:projectSlug/runner" element={<div data-testid="hub-route" />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderWithProjectSwitch() {
  return render(
    <MemoryRouter initialEntries={['/project/proj/runner/i1']}>
      <Link to="/project/other/runner/i1">Open another project</Link>
      <Routes>
        <Route path="/project/:projectSlug/runner/:instanceId" element={<ProjectRunnerInstancePage />} />
        <Route path="/project/:projectSlug/runner" element={<div data-testid="hub-route" />} />
      </Routes>
    </MemoryRouter>,
  );
}

const button = (name: string) => screen.getByRole('button', { name });

async function openFold(testId: string) {
  const fold = await screen.findByTestId(testId);
  const summary = fold.querySelector('summary');
  if (!summary) throw new Error(`${testId} must have an accessible summary`);
  if (!fold.hasAttribute('open')) fireEvent.click(summary);
  expect(fold).toHaveAttribute('open');
  return fold;
}

function session(sessionId: string, extra: Partial<RunnerSessionSummary> = {}): RunnerSessionSummary {
  return {
    sessionId,
    title: `Conversation ${sessionId}`,
    ownerInstanceId: 'i1',
    ownerDisplayName: 'greet #1',
    isStreaming: false,
    isWaiting: false,
    hasPendingQuestion: false,
    runnerTurn: false,
    owned: true,
    ...extra,
  };
}

async function startEditing() {
  await openFold('runner-source');
  const edit = await screen.findByTestId('runner-edit-resume');
  await act(async () => fireEvent.click(edit));
}

describe('ProjectRunnerInstancePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
    api.listInstances.mockResolvedValue({ instances: [], restoreFailures: [], isolation: { available: true } });
    api.getInstanceSource.mockResolvedValue({ originalSource: 'return 1;', currentSource: 'return 1;', modified: false, scriptName: 'greet' });
    api.readScript.mockResolvedValue({ name: 'greet', source: 'return "saved";', mtime: 'm', params: {} });
  });

  it('running: pause is the main action; ending the run is folded away; a conversation offers no pause of its own', async () => {
    api.getInstance.mockResolvedValue(detail('running', { ownedSessionIds: ['s1'], sessions: [session('s1', { isStreaming: true })] }));
    api.pause.mockResolvedValue({ instance: detail('running').instance });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByRole('button', { name: '일시정지' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '재개' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '실행 종료' })).not.toBeVisible();
    expect(screen.getByTestId('runner-more-actions')).not.toHaveAttribute('open');
    fireEvent.click(within(lifecycle).getByRole('button', { name: '일시정지' }));
    await waitFor(() => expect(api.pause).toHaveBeenCalledWith('proj', 'i1'));
    // The conversation in progress is one tap away from the top of the page.
    const live = screen.getByTestId('runner-live-session');
    expect(live).toHaveAttribute('href', '/project/proj/session/s1');
    expect(live).toHaveTextContent('지금 작업 중인 대화');
    expect(live).toHaveTextContent('Conversation s1');
    expect(screen.queryByRole('button', { name: /멈추고 입력/ })).not.toBeInTheDocument();
  });

  it('paused: continuing is the main action and a held conversation opens for direct input', async () => {
    api.getInstance.mockResolvedValue(detail('paused', { ownedSessionIds: ['s1'], sessions: [session('s1')] }));
    api.pause.mockResolvedValue({ instance: detail('paused').instance });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByRole('button', { name: '재개' })).toBeVisible();
    expect(screen.getByTestId('runner-more-actions')).not.toHaveAttribute('open');
    expect(screen.queryByRole('button', { name: '일시정지' })).not.toBeInTheDocument();
    expect(screen.getByTestId('runner-work-session-link')).toHaveAttribute('href', '/project/proj/session/s1');
    expect(api.pause).not.toHaveBeenCalled();
  });

  it('a pending pause stays visible and can be called off before it lands', async () => {
    api.getInstance.mockResolvedValue(detail('running', { instance: { ...detail('running').instance, pausePending: true } }));
    api.resume.mockResolvedValue({ instance: detail('running').instance });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByTestId('runner-pause-pending')).toHaveTextContent('지금 답변이 끝나면 멈춰요');
    expect(within(lifecycle).queryByRole('button', { name: '일시정지' })).not.toBeInTheDocument();
    fireEvent.click(within(lifecycle).getByRole('button', { name: '일시정지 취소' }));
    await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1'));
  });

  it('a called-off pause says the resume is booked, and pausing again stays possible', async () => {
    api.getInstance.mockResolvedValue(detail('running', { instance: { ...detail('running').instance, resumeQueued: true } }));
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByTestId('runner-resume-queued')).toHaveTextContent('재개 예약됨');
    expect(within(lifecycle).queryByTestId('runner-pause-pending')).not.toBeInTheDocument();
    expect(within(lifecycle).getByRole('button', { name: '일시정지' })).toBeVisible();
  });

  it('a run standing for members an interjection holds names them (Story 59.2)', async () => {
    const held = { ...detail('paused').instance, instanceId: 'c1', displayName: '하위 검토', parentInstanceId: 'i1', interjectionHeld: true as const };
    const free = { ...detail('running').instance, instanceId: 'c2', displayName: '다른 하위', parentInstanceId: 'i1' };
    api.getInstance.mockResolvedValue(detail('awaiting-children', { children: [held, free], descendants: [held, free] }));
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByTestId('runner-held-members')).toHaveTextContent('하위 검토');
    expect(within(lifecycle).getByTestId('runner-held-members')).not.toHaveTextContent('다른 하위');
  });

  it('a resume that left held members says so (Story 59.2)', async () => {
    api.getInstance.mockResolvedValue(detail('paused'));
    api.resume.mockResolvedValue({ instance: detail('running').instance, skippedHeld: [{ instanceId: 'c1', displayName: '하위 검토' }] });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    fireEvent.click(within(lifecycle).getByRole('button', { name: '재개' }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('하위 검토')));
  });

  describe('Story 59.3 — its own interjection hold takes the status line', () => {
    const heldInstance = (state: 'running' | 'paused' | 'error-paused', extra: Partial<RunnerInstanceDetail['instance']> = {}) => ({
      ...detail(state).instance,
      interjectionHeld: true as const,
      ...extra,
    });

    it('stopping after this step: why, and the conversation the message reached', async () => {
      api.getInstance.mockResolvedValue(detail('running', {
        instance: heldInstance('running', { pausePending: true, interjection: { sessionId: 's9', by: 'person', via: 'direct', sessionTitle: '설계 검토' } }),
      }));
      renderDetail();
      expect(await screen.findByTestId('runner-interjection-hint')).toHaveTextContent(
        "이 단계가 끝나면 러너가 멈춰요 — '설계 검토' 대화에 보낸 메시지. 재개하면 이 단계의 결과를 다시 받아 이어 가요."
      );
      expect(screen.getByTestId('runner-interjection-conversation')).toHaveAttribute('href', '/project/proj/session/s9');
    });

    it('stopped: the cause and the resume that asks again', async () => {
      api.getInstance.mockResolvedValue(detail('paused', {
        instance: heldInstance('paused', { interjection: { sessionId: 's9', by: 'schedule', via: 'queued', promptHead: '매일 리포트' } }),
      }));
      renderDetail();
      expect(await screen.findByTestId('runner-interjection-hint')).toHaveTextContent(
        "러너가 멈췄어요 — 예약 발송 '매일 리포트'. 재개하면 이 단계의 결과를 다시 받아 이어 가요."
      );
    });

    it('held with no cause known: the generic wording and no link', async () => {
      api.getInstance.mockResolvedValue(detail('error-paused', { instance: heldInstance('error-paused') }));
      renderDetail();
      expect(await screen.findByTestId('runner-interjection-hint')).toHaveTextContent('러너가 멈췄어요 — 대화에 들어온 메시지.');
      expect(screen.queryByTestId('runner-interjection-conversation')).not.toBeInTheDocument();
    });

    it('control: a pause no interjection holds keeps the plain hint', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      renderDetail();
      expect(await screen.findByText('러너가 일시정지돼 있어요. 준비되면 재개하세요.')).toBeInTheDocument();
      expect(screen.queryByTestId('runner-interjection-hint')).not.toBeInTheDocument();
    });

    it('a resume that left several held members says so in the plural (INTJ-105 ⑶)', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      api.resume.mockResolvedValue({
        instance: detail('running').instance,
        skippedHeld: [{ instanceId: 'c1', displayName: '하위 A' }, { instanceId: 'c2', displayName: '하위 B' }],
      });
      renderDetail();
      const lifecycle = await screen.findByTestId('runner-lifecycle');
      fireEvent.click(within(lifecycle).getByRole('button', { name: '재개' }));
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith('하위 A, 하위 B은(는) 끼어들기로 멈춰 있어 함께 재개하지 않았어요. 각 대화에서 재개를 누르세요.')
      );
    });
  });

  it('a run held by a full disk names the drive — and still offers pause (2026-10-11)', async () => {
    api.getInstance.mockResolvedValue(
      detail('running', {
        instance: {
          ...detail('running').instance,
          waitingForDisk: [{ mount: 'C:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 }],
        },
      })
    );
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByTestId('runner-waiting-for-disk')).toHaveTextContent('디스크 공간 대기 (C:)');
    expect(within(lifecycle).getByRole('button', { name: '일시정지' })).toBeVisible();
  });

  it('a tree whose member waits for a turn slot says so with the cap; none waiting shows nothing (RU-14.1 v2 #13)', async () => {
    const queued = { ...detail('running').instance, instanceId: 'c1', displayName: '하위', parentInstanceId: 'i1', waitingForTurnSlot: { cap: 8 } };
    api.getInstance.mockResolvedValue(detail('awaiting-children', { children: [queued], descendants: [queued] }));
    const view = renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByTestId('runner-waiting-for-turn-slot')).toHaveTextContent('동시 실행 상한 8');
    view.unmount();

    useScriptRunnerStore.getState().reset();
    api.getInstance.mockResolvedValue(detail('running'));
    renderDetail();
    const plain = await screen.findByTestId('runner-lifecycle');
    expect(within(plain).queryByTestId('runner-waiting-for-turn-slot')).not.toBeInTheDocument();
  });

  it('with no conversation live the jump link keeps the one the run last took up — also once it stopped or ended', async () => {
    api.getInstance.mockResolvedValue(detail('running', {
      ownedSessionIds: ['s1', 's2'],
      sessions: [session('s1'), session('s2')],
      lastSessionId: 's2',
    }));
    const { unmount } = renderDetail();
    const live = await screen.findByTestId('runner-live-session');
    expect(live).toHaveAttribute('href', '/project/proj/session/s2');
    expect(live).toHaveTextContent('최근 작업한 대화');
    unmount();
    for (const state of ['paused', 'error-paused', 'completed', 'aborted'] as const) {
      useScriptRunnerStore.getState().reset();
      api.getInstance.mockResolvedValue(detail(state, { sessions: [session('s1', { owned: false })], lastSessionId: 's1' }));
      const view = renderDetail();
      const kept = await screen.findByTestId('runner-live-session');
      expect(kept).toHaveAttribute('href', '/project/proj/session/s1');
      expect(kept).toHaveTextContent('최근 작업한 대화');
      view.unmount();
    }
  });

  it('an ended run works nowhere: a person replying in one of its conversations does not make it live', async () => {
    api.getInstance.mockResolvedValue(detail('completed', {
      sessions: [session('s1', { owned: false, isStreaming: true }), session('s2', { owned: false })],
      lastSessionId: 's2',
    }));
    renderDetail();
    const kept = await screen.findByTestId('runner-live-session');
    expect(kept).toHaveAttribute('href', '/project/proj/session/s2');
    expect(kept).toHaveTextContent('최근 작업한 대화');
  });

  it('a conversation waiting on a person comes before one that is replying', async () => {
    api.getInstance.mockResolvedValue(detail('running', {
      sessions: [session('s1', { isStreaming: true, runnerTurn: true }), session('s2', { isWaiting: true })],
    }));
    renderDetail();
    const live = await screen.findByTestId('runner-live-session');
    expect(live).toHaveAttribute('href', '/project/proj/session/s2');
    expect(live).toHaveTextContent('외 1개');
  });

  it('a usage-limit stop shows its auto-resume time beside resume, and the booking can be cancelled', async () => {
    const stopped = detail('error-paused', {
      instance: { ...detail('error-paused').instance, stateReason: 'limit', autoResume: { scheduleId: 'sched-9', fireAt: Date.now() + 3_600_000 } },
    });
    api.getInstance.mockResolvedValue(stopped);
    schedules.cancel.mockResolvedValue({ ok: true });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    expect(within(lifecycle).getByTestId('runner-auto-resume')).toHaveTextContent('자동 재개 예정');
    expect(within(lifecycle).getByRole('button', { name: '재개' })).toBeVisible();
    fireEvent.click(within(lifecycle).getByRole('button', { name: '자동 재개 취소' }));
    await waitFor(() => expect(schedules.cancel).toHaveBeenCalledWith('sched-9'));
    expect(toast.success).toHaveBeenCalledWith('자동 재개 예약을 취소했어요.');
  });

  it('a parent waiting for child work can pause the whole run', async () => {
    api.getInstance.mockResolvedValue(detail('awaiting-children'));
    api.pause.mockResolvedValue({ instance: detail('awaiting-children').instance });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    fireEvent.click(within(lifecycle).getByRole('button', { name: '일시정지' }));
    await waitFor(() => expect(api.pause).toHaveBeenCalledWith('proj', 'i1'));
  });

  it.each([
    { state: 'paused', nested: false },
    { state: 'error-paused', nested: true },
  ] as const)('a waiting parent can continue its $state child work without offering parent code editing (nested=$nested)', async ({ state, nested }) => {
    const child = { ...detail(nested ? 'awaiting-children' : state).instance, instanceId: 'c1', parentInstanceId: 'i1', rootInstanceId: 'i1' };
    const grandchild = { ...detail(state).instance, instanceId: 'c2', parentInstanceId: 'c1', rootInstanceId: 'i1' };
    api.getInstance.mockResolvedValue(detail('awaiting-children', {
      children: [child],
      descendants: nested ? [child, grandchild] : undefined,
    }));
    api.resume.mockResolvedValue({ instance: detail('awaiting-children').instance });
    renderDetail();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    const continueButton = within(lifecycle).getByRole('button', { name: '재개' });
    expect(continueButton).toBeVisible();
    fireEvent.click(continueButton);
    await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1'));
    await openFold('runner-source');
    await screen.findByTestId('runner-exec');
    expect(screen.queryByTestId('runner-edit-resume')).not.toBeInTheDocument();
  });

  it('shows named root-to-parent context and a relative start time without requiring raw identifiers', async () => {
    const createdAt = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    const parent = { ...detail('paused').instance, instanceId: 'p1', displayName: '기능 검토', parentInstanceId: 'r0', rootInstanceId: 'r0' };
    const root = { ...detail('running').instance, instanceId: 'r0', displayName: '전체 개발 작업' };
    api.getInstance.mockResolvedValue(detail('paused', {
      instance: { ...detail('paused').instance, scriptName: null, createdAt, parentInstanceId: 'p1', rootInstanceId: 'r0', depth: 2 },
      ancestors: [root, parent],
    }));
    renderDetail();
    const meta = await screen.findByTestId('runner-detail-meta');
    expect(meta).toHaveTextContent('저장되지 않은 스크립트');
    expect(meta).toHaveTextContent('3분 전 시작');
    expect(meta.querySelector('time')).toHaveAttribute('title', new Date(createdAt).toLocaleString());
    expect(within(meta).getAllByRole('link').map((link) => link.textContent)).toEqual(['전체 개발 작업', '기능 검토']);
    expect(within(meta).getByRole('link', { name: '기능 검토' })).toHaveAttribute('href', '/project/proj/runner/p1');
    expect(within(meta).getByRole('link', { name: '전체 개발 작업' })).toHaveAttribute('href', '/project/proj/runner/r0');
    expect(meta).not.toHaveTextContent('p1');
    expect(meta).not.toHaveTextContent('r0');
  });

  it('older detail data still links to its parent and does not duplicate a direct root link', async () => {
    api.getInstance.mockResolvedValue(detail('paused', { instance: { ...detail('paused').instance, parentInstanceId: 'r0', rootInstanceId: 'r0', depth: 1 } }));
    renderDetail();
    const meta = await screen.findByTestId('runner-detail-meta');
    expect(meta).toHaveTextContent('greet');
    expect(within(meta).getAllByRole('link')).toHaveLength(1);
    expect(within(meta).getByRole('link', { name: '상위 작업' })).toHaveAttribute('href', '/project/proj/runner/r0');
  });

  it('current work stays visible while code and historical records are closed by default', async () => {
    api.getInstance.mockResolvedValue(detail('running'));
    renderDetail();
    expect(await screen.findByTestId('runner-work-tree')).toBeVisible();
    expect(screen.queryByTestId('runner-live-session')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-children')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-args')).not.toBeInTheDocument();
    for (const testId of ['runner-source', 'runner-trace']) {
      const fold = screen.getByTestId(testId);
      expect(fold.tagName).toBe('DETAILS');
      expect(fold).not.toHaveAttribute('open');
    }
    expect(screen.queryByTestId('runner-source-view')).not.toBeInTheDocument();
  });

  it('opening code shows the live position directly without a second source-view action', async () => {
    api.getInstance.mockResolvedValue(detail('running', { executionSites: [{ path: 'main', line: 1, endLine: 1, loops: [] }] }));
    renderDetail();
    await openFold('runner-source');
    const exec = await screen.findByTestId('runner-exec');
    expect(exec).toBeVisible();
    expect(exec.querySelector('[data-line="1"]')).toHaveAttribute('data-active', 'true');
    expect(screen.queryByTestId('runner-source-view')).not.toBeInTheDocument();
  });

  it('an ended run shows its code without suggesting that the last position is still running', async () => {
    api.getInstance.mockResolvedValue(detail('completed', { executionSites: [{ path: 'main', line: 1, endLine: 1, loops: [] }] }));
    renderDetail();
    await openFold('runner-source');
    const exec = await screen.findByTestId('runner-exec');
    expect(exec).toHaveTextContent('return 1;');
    expect(exec.querySelector('[data-active="true"]')).toBeNull();
    expect(screen.queryByTestId('runner-source-view')).not.toBeInTheDocument();
  });

  it('delete is only offered for an ended root, lives in more actions, and requires confirmation', async () => {
    api.getInstance.mockResolvedValue(detail('running'));
    const live = renderDetail();
    await screen.findByTestId('runner-instance-detail');
    expect(screen.queryByTestId('runner-delete')).not.toBeInTheDocument();
    live.unmount();
    useScriptRunnerStore.getState().reset();
    api.getInstance.mockResolvedValue(detail('completed', { instance: { ...detail('completed').instance, rootInstanceId: 'r0', parentInstanceId: 'r0' } }));
    const child = renderDetail();
    await screen.findByTestId('runner-instance-detail');
    expect(screen.queryByTestId('runner-delete')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-lifecycle')).not.toBeInTheDocument();
    child.unmount();
    useScriptRunnerStore.getState().reset();
    api.getInstance.mockResolvedValue(detail('aborted'));
    api.deleteInstance.mockResolvedValue({ success: true });
    renderDetail();
    await screen.findByTestId('runner-instance-detail');
    expect(screen.getByTestId('runner-delete')).not.toBeVisible();
    await openFold('runner-more-actions');
    fireEvent.click(screen.getByTestId('runner-delete'));
    expect(api.deleteInstance).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(api.deleteInstance).toHaveBeenCalledWith('proj', 'i1'));
    expect(await screen.findByTestId('hub-route')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('실행 기록을 삭제했습니다.');
  });

  it('error-paused keeps the reason and continuation guide; a refused continue shows the server error', async () => {
    api.getInstance.mockResolvedValue(detail('error-paused', { instance: { ...detail('error-paused').instance, stateReason: 'SCRIPT_RUNNER_ENGINE_ERROR: boom' } }));
    api.resume.mockRejectedValue(new ApiError(409, 'SCRIPT_RUNNER_INVALID_STATE', '인스턴스의 현재 상태에서는 할 수 없는 조작입니다'));
    renderDetail();
    const reason = await screen.findByTestId('runner-error-reason');
    expect(reason).toHaveTextContent('오류로 멈춘 이유');
    expect(reason).toHaveAttribute('data-tone', 'error');
    expect(reason).toHaveTextContent('SCRIPT_RUNNER_ENGINE_ERROR: boom');
    // RU-15.2 v2 #24: the server's text above stays; the user's-language line leads.
    expect(within(reason).getByTestId('runner-stop-reason-summary')).toHaveTextContent('엔진이 오류로 답하지 못했어요.');
    expect(within(reason).getByTestId('runner-stop-reason-raw')).toHaveTextContent('SCRIPT_RUNNER_ENGINE_ERROR: boom');
    expect(screen.queryByRole('button', { name: '일시정지' })).not.toBeInTheDocument();
    fireEvent.click(button('재개'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('인스턴스의 현재 상태에서는 할 수 없는 조작입니다'));
  });

  it('a turn stopped from its conversation reads as that, not as an engine error', async () => {
    api.getInstance.mockResolvedValue(detail('error-paused', { instance: { ...detail('error-paused').instance, stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered' } }));
    renderDetail();
    const reason = await screen.findByTestId('runner-error-reason');
    expect(reason).toHaveTextContent('대화에서 러너의 답변이 중단되었습니다.');
    expect(reason).not.toHaveTextContent('SCRIPT_RUNNER_TURN_STOPPED');
    // RU-15.2 v2 #14: a stop someone meant is a hold — neutral heading and tone, the guide stays.
    expect(reason).toHaveAttribute('data-tone', 'hold');
    expect(reason).toHaveTextContent('멈춘 이유');
    expect(reason).not.toHaveTextContent('오류');
    expect(reason.className).not.toMatch(/red/);
    expect(reason).toHaveTextContent('끝나지 않은 작업부터 다시 진행합니다');
    // RU-15.2 v2 #15: the head card's badge is a hold too.
    const badge = screen.getAllByTestId('runner-state-badge')[0];
    expect(badge).toHaveAttribute('data-state', 'error-paused');
    expect(badge).toHaveAttribute('data-tone', 'paused');
    expect(badge.className).not.toMatch(/red/);
    // RU-15.2 v2 #16: so is the head card's big status icon.
    const icon = screen.getByTestId('runner-detail-status-icon');
    expect(icon.querySelector('svg.lucide-pause')).not.toBeNull();
    expect(icon.querySelector('svg.lucide-circle-alert')).toBeNull();
    // RU-15.2 v2 #20: and its tile takes the same hold tone.
    expect(icon).toHaveAttribute('data-tone', 'paused');
    expect(icon.className).toMatch(/amber/);
    expect(icon.className).not.toMatch(/red/);
  });

  it('an engine error keeps the warning icon on the head card (RU-15.2 v2 #16)', async () => {
    api.getInstance.mockResolvedValue(detail('error-paused', { instance: { ...detail('error-paused').instance, stateReason: 'SCRIPT_RUNNER_ENGINE_ERROR: boom' } }));
    renderDetail();
    await screen.findByTestId('runner-error-reason');
    const icon = screen.getByTestId('runner-detail-status-icon');
    expect(icon.querySelector('svg.lucide-circle-alert')).not.toBeNull();
    expect(icon.querySelector('svg.lucide-pause')).toBeNull();
    // RU-15.2 v2 #20: the tile is red like the badge and the reason box, not amber.
    expect(icon).toHaveAttribute('data-tone', 'error');
    expect(icon.className).toMatch(/red/);
    expect(icon.className).not.toMatch(/amber/);
  });

  it('a manual pause keeps the amber hold tile on the head card (RU-15.2 v2 #20)', async () => {
    api.getInstance.mockResolvedValue(detail('paused'));
    renderDetail();
    const icon = await screen.findByTestId('runner-detail-status-icon');
    expect(icon).toHaveAttribute('data-tone', 'paused');
    expect(icon.querySelector('svg.lucide-pause')).not.toBeNull();
    expect(icon.className).toMatch(/amber/);
  });

  it('completed text is readable directly; structured values and initial inputs are details on demand', async () => {
    api.getInstance.mockResolvedValue(detail('completed', { hasFinalValue: true, finalValue: { ok: 1 }, invocationArgs: { who: 'kim' } }));
    renderDetail();
    const result = await screen.findByTestId('runner-final-value');
    const raw = result.querySelector('details')!;
    expect(raw).not.toHaveAttribute('open');
    fireEvent.click(raw.querySelector('summary')!);
    expect(raw).toHaveAttribute('open');
    expect(raw).toHaveTextContent('"ok": 1');
    await openFold('runner-source');
    const args = await openFold('runner-args');
    expect(args).toHaveTextContent('"who": "kim"');
    for (const name of ['일시정지', '재개', '실행 종료']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });

  it('a plain completion message is rendered without JSON quotation marks', async () => {
    api.getInstance.mockResolvedValue(detail('completed', { hasFinalValue: true, finalValue: '로그인 기능 검토를 완료했습니다.' }));
    renderDetail();
    const result = await screen.findByTestId('runner-final-value');
    expect(within(result).getByText('로그인 기능 검토를 완료했습니다.')).toBeVisible();
    expect(result.querySelector('pre')).toBeNull();
  });

  it('ending execution asks first, explains the child cascade, then aborts', async () => {
    api.getInstance.mockResolvedValue(detail('paused'));
    api.abort.mockResolvedValue({ instance: detail('aborted').instance });
    renderDetail();
    await openFold('runner-more-actions');
    fireEvent.click(button('실행 종료'));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('하위 작업을 종료합니다');
    expect(api.abort).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '실행 종료' }));
    await waitFor(() => expect(api.abort).toHaveBeenCalledWith('proj', 'i1'));
  });

  it('release sits on the named conversation and requires a consequence warning', async () => {
    api.getInstance.mockResolvedValue(detail('paused', { ownedSessionIds: ['sess-1'], sessions: [session('sess-1', { title: '로그인 검토 대화' })] }));
    api.releaseSession.mockResolvedValue({ success: true });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: '로그인 검토 대화 · 러너 연결 끊기' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('로그인 검토 대화');
    expect(dialog).toHaveTextContent(/실패/);
    expect(api.releaseSession).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '연결 끊기' }));
    await waitFor(() => expect(api.releaseSession).toHaveBeenCalledWith('proj', 'i1', 'sess-1'));
  });

  it('child work remains reachable independently of the optional historical trace', async () => {
    const child = { ...detail('paused').instance, instanceId: 'c1', displayName: '기능 검토', parentInstanceId: 'i1', rootInstanceId: 'i1', depth: 1 };
    api.getInstance.mockResolvedValue(detail('paused', { children: [child], traceAvailable: false }));
    renderDetail();
    const tree = await screen.findByTestId('runner-work-tree');
    expect(within(tree).getByRole('heading', { name: '기능 검토' })).toBeVisible();
    expect(within(tree).getByRole('link', { name: /기능 검토/ })).toHaveAttribute('href', '/project/proj/runner/c1');
    expect(screen.queryByTestId('runner-children')).not.toBeInTheDocument();
    await openFold('runner-trace');
    expect(screen.getByTestId('runner-trace-unavailable')).toBeVisible();
  });

  it('keeps the latest progress message in the summary and exposes past logs through the folded record', async () => {
    const running = detail('running', { trace: [{ kind: 'log', order: 0, path: 'main', seq: 0, message: 'story 2/5: 55.4' }] });
    api.getInstance.mockResolvedValue({ ...running, instance: { ...running.instance, lastLog: 'story 2/5: 55.4' } });
    renderDetail();
    expect(await screen.findByTestId('runner-last-log')).toHaveTextContent('story 2/5: 55.4');
    await openFold('runner-trace');
    expect(within(screen.getByTestId('runner-trace-tree')).getByTestId('runner-trace-node')).toHaveAttribute('data-kind', 'log');
  });

  it('an unknown execution renders the not-found notice with a path back to the list', async () => {
    api.getInstance.mockRejectedValue(new ApiError(404, 'RUNNER_INSTANCE_NOT_FOUND', 'x'));
    renderDetail('debug-abc');
    const notice = await screen.findByTestId('runner-instance-not-found');
    expect(notice).toHaveTextContent(/찾을 수 없습니다/);
    fireEvent.click(within(notice).getByRole('link', { name: /목록으로/ }));
    expect(await screen.findByTestId('hub-route')).toBeInTheDocument();
  });

  it('isolation unavailable disables continue while ending remains possible', async () => {
    api.listInstances.mockResolvedValue({ instances: [], restoreFailures: [], isolation: { available: false, reason: 'no binary' } });
    api.getInstance.mockResolvedValue(detail('paused'));
    renderDetail();
    expect(await screen.findByTestId('runner-isolation-banner')).toBeInTheDocument();
    expect(button('재개')).toBeDisabled();
    await openFold('runner-more-actions');
    expect(button('실행 종료')).not.toBeDisabled();
  });

  it('a delete that finishes after leaving its project cannot redirect the new detail or show an old success message', async () => {
    const next = detail('running', { instance: { ...detail('running').instance, displayName: '다른 프로젝트 작업' } });
    api.getInstance.mockImplementation((projectSlug: string) => Promise.resolve(projectSlug === 'other' ? next : detail('completed')));
    let finishDelete!: (result: { success: boolean }) => void;
    api.deleteInstance.mockReturnValue(new Promise((resolve) => { finishDelete = resolve; }));
    renderWithProjectSwitch();
    await openFold('runner-more-actions');
    fireEvent.click(screen.getByTestId('runner-delete'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    expect(api.deleteInstance).toHaveBeenCalledWith('proj', 'i1');
    fireEvent.click(screen.getByRole('link', { name: 'Open another project' }));
    await screen.findByRole('heading', { name: '다른 프로젝트 작업', level: 1 });
    await act(async () => finishDelete({ success: true }));
    expect(screen.getByRole('heading', { name: '다른 프로젝트 작업', level: 1 })).toBeVisible();
    expect(screen.queryByTestId('hub-route')).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'rejected'])('an old pause %s after project navigation cannot toast or refresh the previous project', async (outcome) => {
    const next = detail('running', { instance: { ...detail('running').instance, displayName: '다른 프로젝트 작업' } });
    api.getInstance.mockImplementation((projectSlug: string) => Promise.resolve(projectSlug === 'other' ? next : detail('running')));
    let finishPause!: (result: unknown) => void;
    let failPause!: (error: unknown) => void;
    api.pause.mockReturnValue(new Promise((resolve, reject) => { finishPause = resolve; failPause = reject; }));
    renderWithProjectSwitch();
    const lifecycle = await screen.findByTestId('runner-lifecycle');
    fireEvent.click(within(lifecycle).getByRole('button', { name: '일시정지' }));
    expect(api.pause).toHaveBeenCalledWith('proj', 'i1');
    fireEvent.click(screen.getByRole('link', { name: 'Open another project' }));
    await screen.findByRole('heading', { name: '다른 프로젝트 작업', level: 1 });
    const oldListReads = api.listInstances.mock.calls.filter(([projectSlug]) => projectSlug === 'proj').length;
    const oldDetailReads = api.getInstance.mock.calls.filter(([projectSlug]) => projectSlug === 'proj').length;
    await act(async () => {
      if (outcome === 'resolved') finishPause({ instance: detail('paused').instance });
      else failPause(new ApiError(409, 'SCRIPT_RUNNER_INVALID_STATE', 'old request failed'));
    });
    expect(screen.getByRole('heading', { name: '다른 프로젝트 작업', level: 1 })).toBeVisible();
    expect(api.listInstances.mock.calls.filter(([projectSlug]) => projectSlug === 'proj')).toHaveLength(oldListReads);
    expect(api.getInstance.mock.calls.filter(([projectSlug]) => projectSlug === 'proj')).toHaveLength(oldDetailReads);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(button('일시정지')).not.toBeDisabled();
  });

  describe('Story 54.5 — source, modified badge, edit and resume', () => {
    it('unmodified: no badge, a read-only source view; modified: badge + comparison of original and current', async () => {
      api.getInstance.mockResolvedValue(detail('completed'));
      const { unmount } = renderDetail();
      await openFold('runner-source');
      expect(screen.queryByTestId('runner-modified-badge')).not.toBeInTheDocument();
      expect(await screen.findByTestId('runner-exec')).toHaveTextContent('return 1;');
      unmount();

      api.getInstanceSource.mockResolvedValue({ originalSource: 'return 1;', currentSource: 'return 2;', modified: true, scriptName: 'greet' });
      renderDetail();
      const badge = await screen.findByTestId('runner-modified-badge');
      expect(badge).toHaveTextContent('수정됨');
      expect(badge).toHaveAttribute('aria-label', '처음 시작할 때와 스크립트 코드가 달라졌습니다');
      await openFold('runner-source');
      expect(screen.getByTestId('runner-source-compare')).toHaveTextContent('처음 코드와 비교');
      fireEvent.click(screen.getByTestId('runner-source-compare'));
      expect(screen.getByTestId('diff-original')).toHaveTextContent('return 1;');
      expect(screen.getByTestId('diff-modified')).toHaveTextContent('return 2;');
    });

    it('an unreadable source is said so, never shown as unmodified', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      api.getInstanceSource.mockRejectedValue(new ApiError(400, 'SCRIPT_RUNNER_CHECKPOINT_FORMAT', 'meta 불가독'));
      renderDetail();
      await openFold('runner-source');
      expect(await screen.findByTestId('runner-source-error')).toHaveTextContent('meta 불가독');
      expect(screen.queryByTestId('runner-modified-badge')).not.toBeInTheDocument();
    });

    it('edit-and-resume is offered only on paused / error-paused with isolation available', async () => {
      for (const state of ['running', 'awaiting-children', 'completed'] as const) {
        api.getInstance.mockResolvedValue(detail(state));
        const { unmount } = renderDetail();
        await openFold('runner-source');
        await screen.findByTestId('runner-exec');
        expect(screen.queryByTestId('runner-edit-resume')).not.toBeInTheDocument();
        unmount();
        useScriptRunnerStore.getState().reset();
      }
      for (const state of ['paused', 'error-paused'] as const) {
        api.getInstance.mockResolvedValue(detail(state));
        const { unmount } = renderDetail();
        await openFold('runner-source');
        expect(await screen.findByTestId('runner-edit-resume')).toBeVisible();
        unmount();
        useScriptRunnerStore.getState().reset();
      }
      api.listInstances.mockResolvedValue({ instances: [], restoreFailures: [], isolation: { available: false, reason: 'no binary' } });
      api.getInstance.mockResolvedValue(detail('paused'));
      renderDetail();
      await screen.findByTestId('runner-isolation-banner');
      await openFold('runner-source');
      await screen.findByTestId('runner-exec');
      expect(screen.queryByTestId('runner-edit-resume')).not.toBeInTheDocument();
    });

    it('previews the edit with the instance arguments, then resumes with the edited source after confirmation', async () => {
      api.getInstance.mockResolvedValue(detail('paused', { invocationArgs: { who: 'kim' } }));
      api.dryRun.mockResolvedValue({ outcome: { status: 'completed', value: 'ok' }, trace: [] });
      api.resume.mockResolvedValue({ instance: detail('running').instance });
      renderDetail();
      await startEditing();
      const panel = await screen.findByTestId('runner-edit-resume-panel');
      expect(panel).toHaveTextContent('실제로 재개할 때 어떤 호출이 기존 결과를 다시 쓰는지는 보여주지 않습니다');
      const editor = within(panel).getByTestId('codemirror');
      expect(editor).toHaveValue('return 1;');
      fireEvent.change(editor, { target: { value: 'return 3;' } });

      fireEvent.click(within(panel).getByTestId('runner-edit-preview'));
      await waitFor(() => expect(api.dryRun).toHaveBeenCalledWith('proj', { source: 'return 3;', args: { who: 'kim' } }));
      expect(await within(panel).findByTestId('runner-dry-run-result')).toBeInTheDocument();

      fireEvent.click(within(panel).getByTestId('runner-edit-resume-confirm'));
      expect(await screen.findByText(/처음으로 달라진 호출부터는 새로 실행합니다/)).toBeInTheDocument();
      expect(api.resume).not.toHaveBeenCalled();
      const dialog = screen.getByRole('dialog', { name: '수정한 코드로 재개' });
      fireEvent.click(within(dialog).getByRole('button', { name: '이 코드로 재개' }));
      await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1', 'return 3;'));
      // The source is re-read right away so the modified badge can follow.
      await waitFor(() => expect(api.getInstanceSource.mock.calls.length).toBeGreaterThanOrEqual(2));
    });

    it('an unchanged buffer resumes without a source; a refused resume keeps the panel and buffer', async () => {
      api.getInstance.mockResolvedValue(detail('error-paused'));
      api.resume.mockResolvedValueOnce({ instance: detail('running').instance });
      renderDetail();
      await startEditing();
      fireEvent.click(await screen.findByTestId('runner-edit-resume-confirm'));
      fireEvent.click(within(screen.getByRole('dialog', { name: '수정한 코드로 재개' })).getByRole('button', { name: '이 코드로 재개' }));
      await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1', undefined));

      api.resume.mockRejectedValueOnce(new ApiError(409, 'SCRIPT_RUNNER_INVALID_STATE', '상태 충돌'));
      await startEditing();
      const panel = await screen.findByTestId('runner-edit-resume-panel');
      fireEvent.change(within(panel).getByTestId('codemirror'), { target: { value: 'return 9;' } });
      fireEvent.click(within(panel).getByTestId('runner-edit-resume-confirm'));
      fireEvent.click(within(screen.getByRole('dialog', { name: '수정한 코드로 재개' })).getByRole('button', { name: '이 코드로 재개' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('상태 충돌'));
      expect(within(screen.getByTestId('runner-edit-resume-panel')).getByTestId('codemirror')).toHaveValue('return 9;');
    });

    it('load saved script fills the buffer; a deleted saved script disables it', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      const { unmount } = renderDetail();
      await startEditing();
      const load = await screen.findByTestId('runner-edit-load-saved');
      await waitFor(() => expect(load).not.toBeDisabled());
      fireEvent.click(load);
      expect(within(screen.getByTestId('runner-edit-resume-panel')).getByTestId('codemirror')).toHaveValue('return "saved";');
      unmount();

      useScriptRunnerStore.getState().reset();
      api.readScript.mockRejectedValue(new ApiError(404, 'HARNESS_FILE_NOT_FOUND', 'gone'));
      renderDetail();
      await startEditing();
      const disabled = await screen.findByTestId('runner-edit-load-saved');
      await waitFor(() => expect(disabled).toBeDisabled());
      expect(disabled).toHaveAttribute('title', '저장 스크립트 greet을(를) 더 이상 찾을 수 없습니다.');
    });
  });

  describe('RU-15 2회차 remediation (2026-09-30)', () => {
    it('#2: 편집 버퍼가 재개 가능 상태 이탈(다른 경로의 재개)을 살아남는다 — 재개만 비활성', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      renderDetail();
      await startEditing();
      const panel = await screen.findByTestId('runner-edit-resume-panel');
      fireEvent.change(within(panel).getByTestId('codemirror'), { target: { value: 'return 42;' } });

      // Another path resumes the instance (a second tab, or the 55.4
      // limit-release schedule's unattended resume) → state broadcast.
      api.getInstance.mockResolvedValue(detail('running'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      const kept = screen.getByTestId('runner-edit-resume-panel');
      expect(within(kept).getByTestId('codemirror')).toHaveValue('return 42;');
      expect(screen.getByTestId('runner-edit-not-resumable')).toBeInTheDocument();
      expect(within(kept).getByTestId('runner-edit-resume-confirm')).toBeDisabled();

      // It pauses again: the buffer is still there and resume re-enables.
      api.getInstance.mockResolvedValue(detail('paused'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      const back = screen.getByTestId('runner-edit-resume-panel');
      expect(within(back).getByTestId('codemirror')).toHaveValue('return 42;');
      expect(screen.queryByTestId('runner-edit-not-resumable')).not.toBeInTheDocument();
      expect(within(back).getByTestId('runner-edit-resume-confirm')).not.toBeDisabled();
    });

    it('검증 신규-1: 손대지 않은 버퍼는 소스가 밖에서 바뀌어도 일반 재개로 간다 (+변경 고지)', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      api.resume.mockResolvedValue({ instance: detail('running').instance });
      renderDetail();
      await startEditing(); // seed = 'return 1;'
      await screen.findByTestId('runner-edit-resume-panel');

      // Another tab edit-resumes with a DIFFERENT source, then it pauses again.
      api.getInstanceSource.mockResolvedValue({ originalSource: 'return 1;', currentSource: 'return 2;', modified: true, scriptName: 'greet' });
      api.getInstance.mockResolvedValue(detail('running'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      api.getInstance.mockResolvedValue(detail('paused'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));

      // The outside change is announced — as what a plain resume really
      // does (runs the changed source), not "overwrites" (RU-15.2 v2 #21)…
      const notice = await screen.findByTestId('runner-edit-source-changed');
      expect(notice).toHaveAttribute('data-resume', 'plain');
      expect(notice).toHaveTextContent('고치지 않고 재개하면 화면의 코드가 아니라 바뀐 최신 코드로 이어집니다');
      expect(notice).not.toHaveTextContent('덮어씁니다');
      // …and an untouched buffer resumes PLAIN (undefined) — the stale seed
      // is never sent as an "edit" that would revert the other tab's change.
      const panel = screen.getByTestId('runner-edit-resume-panel');
      expect(within(panel).getByTestId('codemirror')).toHaveValue('return 1;');
      fireEvent.click(within(panel).getByTestId('runner-edit-resume-confirm'));
      fireEvent.click(within(screen.getByRole('dialog', { name: '수정한 코드로 재개' })).getByRole('button', { name: '이 코드로 재개' }));
      await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1', undefined));
    });

    it('2차 검증 V2-1: 외부 변경 뒤 의도적으로 시드와 같은 내용으로 되돌린 버퍼는 편집본으로 전송된다', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      api.resume.mockResolvedValue({ instance: detail('running').instance });
      // The saved script equals the seed — "load saved" is the deliberate revert.
      api.readScript.mockResolvedValue({ name: 'greet', source: 'return 1;', mtime: 'm', params: {} });
      renderDetail();
      await startEditing(); // seed = 'return 1;'
      await screen.findByTestId('runner-edit-resume-panel');

      // Another tab changes the source to 'return 2;' and it pauses again.
      api.getInstanceSource.mockResolvedValue({ originalSource: 'return 1;', currentSource: 'return 2;', modified: true, scriptName: 'greet' });
      api.getInstance.mockResolvedValue(detail('running'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      api.getInstance.mockResolvedValue(detail('paused'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      expect(await screen.findByTestId('runner-edit-source-changed')).toHaveAttribute('data-resume', 'plain');

      // The user deliberately loads the saved script (== seed) to revert.
      const load = screen.getByTestId('runner-edit-load-saved');
      await waitFor(() => expect(load).not.toBeDisabled());
      fireEvent.click(load);
      // Now the resume is an edit that overwrites the outside change — and
      // the notice says exactly that (RU-15.2 v2 #21).
      const overwrite = screen.getByTestId('runner-edit-source-changed');
      expect(overwrite).toHaveAttribute('data-resume', 'edited');
      expect(overwrite).toHaveTextContent('이 내용으로 재개하면 그 변경을 덮어씁니다');
      const panel = screen.getByTestId('runner-edit-resume-panel');
      fireEvent.click(within(panel).getByTestId('runner-edit-resume-confirm'));
      fireEvent.click(within(screen.getByRole('dialog', { name: '수정한 코드로 재개' })).getByRole('button', { name: '이 코드로 재개' }));
      // What is on screen runs — not the other tab's 'return 2;'.
      await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1', 'return 1;'));
    });

    it('손댄 버퍼가 최신 소스와 같으면 일반 재개 (불필요한 새 세대 없음)', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      api.resume.mockResolvedValue({ instance: detail('running').instance });
      renderDetail();
      await startEditing();
      const panel = await screen.findByTestId('runner-edit-resume-panel');
      const editor = within(panel).getByTestId('codemirror');
      fireEvent.change(editor, { target: { value: 'return 5;' } });
      fireEvent.change(editor, { target: { value: 'return 1;' } }); // typed back to the current source
      fireEvent.click(within(panel).getByTestId('runner-edit-resume-confirm'));
      fireEvent.click(within(screen.getByRole('dialog', { name: '수정한 코드로 재개' })).getByRole('button', { name: '이 코드로 재개' }));
      await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1', undefined));
    });

    it('RU-15.2 v2 #21: 외부 변경 뒤 버퍼를 최신 소스와 같게 맞추면 안내가 사라진다 (화면 = 돌 코드)', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      api.resume.mockResolvedValue({ instance: detail('running').instance });
      renderDetail();
      await startEditing(); // seed = 'return 1;'
      const panel = await screen.findByTestId('runner-edit-resume-panel');

      api.getInstanceSource.mockResolvedValue({ originalSource: 'return 1;', currentSource: 'return 2;', modified: true, scriptName: 'greet' });
      api.getInstance.mockResolvedValue(detail('running'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      api.getInstance.mockResolvedValue(detail('paused'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      expect(await screen.findByTestId('runner-edit-source-changed')).toHaveAttribute('data-resume', 'plain');

      // A different edit → overwrite notice.
      fireEvent.change(within(panel).getByTestId('codemirror'), { target: { value: 'return 9;' } });
      expect(screen.getByTestId('runner-edit-source-changed')).toHaveAttribute('data-resume', 'edited');
      // Typed to the latest source → plain resume of exactly what is shown.
      fireEvent.change(within(panel).getByTestId('codemirror'), { target: { value: 'return 2;' } });
      expect(screen.queryByTestId('runner-edit-source-changed')).not.toBeInTheDocument();
      fireEvent.click(within(panel).getByTestId('runner-edit-resume-confirm'));
      fireEvent.click(within(screen.getByRole('dialog', { name: '수정한 코드로 재개' })).getByRole('button', { name: '이 코드로 재개' }));
      await waitFor(() => expect(api.resume).toHaveBeenCalledWith('proj', 'i1', undefined));
    });

    it('#2: 소스 재조회 실패도 편집 패널을 언마운트하지 않는다', async () => {
      api.getInstance.mockResolvedValue(detail('paused'));
      renderDetail();
      await startEditing();
      const panel = await screen.findByTestId('runner-edit-resume-panel');
      fireEvent.change(within(panel).getByTestId('codemirror'), { target: { value: 'return 7;' } });

      // The state change triggers a source refetch that now fails.
      api.getInstanceSource.mockRejectedValue(new ApiError(500, 'X', 'meta 불가독'));
      api.getInstance.mockResolvedValue(detail('error-paused'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      expect(await screen.findByTestId('runner-source-error')).toBeInTheDocument();
      expect(within(screen.getByTestId('runner-edit-resume-panel')).getByTestId('codemirror')).toHaveValue('return 7;');
    });
  });

  describe('RU-15 2nd pass', () => {
    it('#4: a kept-stale detail shows the refresh-failed banner; the next success clears it', async () => {
      api.getInstance.mockResolvedValue(detail('running'));
      renderDetail();
      expect(await screen.findByTestId('runner-instance-detail')).toBeInTheDocument();
      expect(screen.queryByTestId('runner-detail-stale')).not.toBeInTheDocument();
      // a refetch fails while the last good detail is on screen
      const { ApiError } = await import('../../services/api/client');
      api.getInstance.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      expect(screen.getByTestId('runner-instance-detail')).toBeInTheDocument();
      expect(screen.getByTestId('runner-detail-stale')).toBeInTheDocument();
      // the next successful poll clears the banner
      await act(() => useScriptRunnerStore.getState().fetchDetail('proj', 'i1'));
      expect(screen.queryByTestId('runner-detail-stale')).not.toBeInTheDocument();
    });
  });
});

describe('ProjectRunnerInstancePage — RU-15.2 v2 verdict findings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
    api.listInstances.mockResolvedValue({ instances: [], restoreFailures: [], isolation: { available: true } });
    api.readScript.mockResolvedValue({ name: 'greet', source: 'return "saved";', mtime: 'm', params: {} });
  });

  const stoppedAt = (state: 'error-paused' | 'paused', at: string) =>
    detail(state, { instance: { ...detail(state).instance, stoppedAt: at } });

  it('#3: a new stop in the same state (a resume elsewhere ended the last one) re-reads the source', async () => {
    api.getInstanceSource.mockResolvedValueOnce({ originalSource: 'S0', currentSource: 'S0', modified: false, scriptName: 'greet' });
    api.getInstance.mockResolvedValueOnce(stoppedAt('error-paused', '2026-10-26T01:00:00.000Z'));
    renderDetail();
    await screen.findByTestId('runner-lifecycle');
    await waitFor(() => expect(api.getInstanceSource).toHaveBeenCalledTimes(1));

    // Another tab resumed with S2 and the run stopped again — the refetch
    // sees the same state string, but a new stop.
    api.getInstanceSource.mockResolvedValueOnce({ originalSource: 'S0', currentSource: 'S2', modified: true, scriptName: 'greet' });
    api.getInstance.mockResolvedValueOnce(stoppedAt('error-paused', '2026-10-26T01:05:00.000Z'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchDetail('proj', 'i1');
    });
    await waitFor(() => expect(api.getInstanceSource).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('runner-modified-badge')).toBeInTheDocument();

    // A refetch of the SAME stop is the polling loop — no source read (SM Decision 6).
    api.getInstance.mockResolvedValueOnce(stoppedAt('error-paused', '2026-10-26T01:05:00.000Z'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchDetail('proj', 'i1');
    });
    expect(api.getInstanceSource).toHaveBeenCalledTimes(2);
  });

  it('#12: a first detail read that failed for a passing reason offers a retry, and the retry opens the run', async () => {
    api.getInstanceSource.mockResolvedValue({ originalSource: 'return 1;', currentSource: 'return 1;', modified: false, scriptName: 'greet' });
    api.getInstance.mockRejectedValueOnce(new ApiError(500, 'X', '잠시 읽지 못했습니다'));
    renderDetail();
    const notice = await screen.findByTestId('runner-instance-not-found');
    expect(notice).toHaveTextContent('잠시 읽지 못했습니다');
    const retry = within(notice).getByTestId('runner-detail-load-retry');
    expect(retry).toHaveTextContent('자동으로 다시 시도합니다.');
    api.getInstance.mockResolvedValueOnce(detail('error-paused'));
    fireEvent.click(within(retry).getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByTestId('runner-lifecycle')).toBeInTheDocument();
  });

  it('#12: a 404 keeps the not-found notice without a retry', async () => {
    api.getInstance.mockRejectedValue(new ApiError(404, 'RUNNER_INSTANCE_NOT_FOUND', 'x'));
    renderDetail('ghost');
    const notice = await screen.findByTestId('runner-instance-not-found');
    expect(within(notice).queryByTestId('runner-detail-load-retry')).not.toBeInTheDocument();
  });

  describe('more actions menu placement (RU-15.2 v2 verify22 신규-A, verdict #26)', () => {
    const MENU_HEIGHT = 100; // two touch rows
    const rect = (top: number, bottom: number) =>
      ({ top, bottom, left: 300, right: 344, width: 44, height: bottom - top, x: 300, y: top, toJSON: () => ({}) }) as DOMRect;

    /** Phone window 800 tall; the fold's button (and the fold) spans buttonTop..buttonTop+44. */
    function mockLayout(at: { buttonTop: number }) {
      const spies = [
        vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800),
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
          return this.dataset.testid === 'runner-more-actions-menu' ? MENU_HEIGHT : 0;
        }),
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
          if (this.tagName === 'SUMMARY' || this.dataset.testid === 'runner-more-actions') {
            return rect(at.buttonTop, at.buttonTop + 44);
          }
          return rect(0, 0);
        }),
      ];
      return () => spies.forEach((spy) => spy.mockRestore());
    }

    async function openMenu() {
      api.getInstance.mockResolvedValue(detail('running'));
      renderDetail();
      const fold = await openFold('runner-more-actions');
      const menu = within(fold).getByTestId('runner-more-actions-menu');
      await waitFor(() => expect(menu).toHaveAttribute('data-placement'));
      return menu;
    }

    it('a bar pushed to the bottom of a phone screen opens the menu upward, inside the window', async () => {
      // Below: 767 + 4 + 100 = 871 > 792. Above: 723 - 4 - 100 = 619 >= 8.
      const restore = mockLayout({ buttonTop: 723 });
      try {
        const menu = await openMenu();
        expect(menu).toHaveAttribute('data-placement', 'up');
        expect(menu).toHaveClass('bottom-full');
        expect(menu).not.toHaveClass('top-full');
        expect(menu.style.visibility).toBe('');
        expect(button('실행 종료')).toBeVisible();
      } finally {
        restore();
      }
    });

    it('with room below, the menu opens below the button', async () => {
      // 194 + 4 + 100 = 298 <= 792
      const restore = mockLayout({ buttonTop: 150 });
      try {
        const menu = await openMenu();
        expect(menu).toHaveAttribute('data-placement', 'down');
        expect(menu).toHaveClass('top-full');
      } finally {
        restore();
      }
    });

    it('an open upward menu re-places itself when a scroll sticks the bar to the top', async () => {
      const at = { buttonTop: 723 };
      const restore = mockLayout(at);
      try {
        const menu = await openMenu();
        expect(menu).toHaveAttribute('data-placement', 'up');
        // The sticky bar now sits at the top edge: above would leave the window.
        at.buttonTop = 0;
        act(() => {
          window.dispatchEvent(new Event('scroll'));
        });
        expect(menu).toHaveAttribute('data-placement', 'down');
        expect(menu).toHaveClass('top-full');
      } finally {
        restore();
      }
    });
  });
});
