/** Existing conversation strip: live context, truthful turn labels and scoped controls. */
import type { ComponentProps, ReactElement } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RunnerInstanceDetail, RunnerInstanceRow } from '@hammoc/shared';

const handlers = vi.hoisted(() => new Map<string, (data?: unknown) => void>());
const socketFns = vi.hoisted(() => ({ join: vi.fn(), leave: vi.fn(), rejoin: vi.fn() }));
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data?: unknown) => void) => handlers.set(event, cb),
    off: (event: string) => handlers.delete(event),
  }),
  joinProjectRoom: socketFns.join,
  leaveProjectRoom: socketFns.leave,
  rejoinProjectRooms: socketFns.rejoin,
}));

const api = vi.hoisted(() => ({ getInstance: vi.fn(), listInstances: vi.fn(), pause: vi.fn(), resume: vi.fn() }));
const toast = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));
vi.mock('sonner', () => ({ toast }));

import { RunnerOwnershipBanner } from '../RunnerOwnershipBanner';
import { ApiError } from '../../services/api/client';
import { useChainStore } from '../../stores/chainStore';

const renderBanner = (ui: ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);
const renderExpandedBanner = (ui: ReactElement) => {
  const result = renderBanner(ui);
  fireEvent.click(screen.getByTestId('runner-banner-toggle'));
  return result;
};
/** The value beside a label in the expanded overview's label–value list. */
const field = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling;
const row = (overrides: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
  instanceId: 'inst-1',
  scriptName: 'stories.hm.js',
  displayName: '스토리 일괄 처리',
  createdAt: '2026-10-05T04:00:00Z',
  state: 'running',
  ...overrides,
});
const detail = (overrides: Partial<RunnerInstanceDetail> = {}): RunnerInstanceDetail => ({
  instance: row(),
  hasFinalValue: false,
  ownedSessionIds: ['session-1'],
  sessions: [{ sessionId: 'session-1', title: '로그인 기능 검토', ownerInstanceId: 'inst-1', owned: true, runnerTurn: true, isStreaming: true, isWaiting: false, hasPendingQuestion: false }],
  children: [],
  trace: [],
  traceAvailable: true,
  ...overrides,
});
const banner = (overrides: Partial<ComponentProps<typeof RunnerOwnershipBanner>> = {}) => (
  <RunnerOwnershipBanner owner={{ instanceId: 'inst-1', displayName: '스토리 일괄 처리' }} driving projectSlug="proj" sessionId="session-1" {...overrides} />
);

describe('RunnerOwnershipBanner', () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
    api.getInstance.mockResolvedValue(detail());
    api.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
    api.pause.mockResolvedValue({ instance: row({ state: 'paused' }) });
    api.resume.mockResolvedValue({ instance: row(), skippedHeld: [] });
  });

  it('names the task and current turn, keeping the task status separate', async () => {
    renderExpandedBanner(banner());
    const surface = screen.getByTestId('runner-ownership-banner');
    expect(surface).toHaveAccessibleName('러너');
    expect(surface).toHaveTextContent('스토리 일괄 처리');
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'running'));
    expect(field('상태')).toHaveTextContent('러너가 이 대화에서 작업 중이에요');
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지');
  });

  it('lays the overview out as labeled rows, with a stop reason only when there is one', async () => {
    api.getInstance.mockResolvedValue(
      detail({ instance: row({ state: 'error-paused', stateReason: '검토가 필요합니다', lastLog: '세 번째 작업을 검토하고 있습니다' }) })
    );
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('멈춘 이유')).toHaveTextContent('검토가 필요합니다'));
    expect(field('상태')).toHaveTextContent('오류로 멈췄어요');
    expect(field('대화')).toHaveTextContent('로그인 기능 검토');
    expect(field('진행 내용')).toHaveTextContent('세 번째 작업을 검토하고 있습니다');

    api.getInstance.mockResolvedValue(detail());
    await act(async () => handlers.get('runner:instance-progress')!({ projectSlug: 'proj', instanceId: 'inst-1' }));
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'running'));
    expect(screen.queryByText('멈춘 이유')).not.toBeInTheDocument();
    expect(field('진행 내용')).toHaveTextContent('아직 남긴 진행 기록이 없어요');
  });

  it('a turn its conversation stopped reads as a hold, not as an error (RU-15.2 v2 #14)', async () => {
    api.getInstance.mockResolvedValue(
      detail({
        instance: row({
          state: 'error-paused',
          stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session session-1 was stopped from its conversation before it answered',
        }),
      })
    );
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('멈춘 이유')).toHaveTextContent('대화에서 러너의 답변이 중단되었습니다.'));
    expect(field('상태')).toHaveTextContent('대화에서 멈췄어요. 재개하면 이 단계부터 다시 이어 가요.');
    expect(field('상태')).not.toHaveTextContent('오류');
    expect(field('멈춘 이유')!.className).not.toMatch(/red/);
    expect(screen.getByText('멈춘 이유', { selector: 'dt' }).className).not.toMatch(/red/);
    // RU-15.2 v2 #15: the status row's badge is a hold too.
    expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'error-paused');
    expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-tone', 'paused');
    expect(screen.getByTestId('runner-state-badge').className).not.toMatch(/red/);
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개');
  });

  // RU-15.2 v2 #24: a reason Hammoc defined says what happened in the reader's
  // language; the server's text (code, sentence, engine message) stays beneath it.
  it("an engine-error stop reads in the user's language, the server text kept beneath it", async () => {
    const raw = 'SCRIPT_RUNNER_ENGINE_ERROR: spawned turn ended in an API error: Invalid API key · Fix external API key';
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'error-paused', stateReason: raw }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-stop-reason-summary')).toHaveTextContent('엔진이 오류로 답하지 못했어요.'));
    expect(screen.getByTestId('runner-stop-reason-raw')).toHaveTextContent(raw);
    expect(field('멈춘 이유')).toContainElement(screen.getByTestId('runner-stop-reason-summary'));
  });

  it.each([
    ["a script's own throw", 'y-boom'],
    ['a code Hammoc does not define', 'MY_SCRIPT_CODE: out of coffee'],
    ['a server-side sentence', 'container exited unexpectedly (code=1, signal=null)'],
  ])('%s is shown as written, with no translated line', async (_case, reason) => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'error-paused', stateReason: reason }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-stop-reason-raw')).toHaveTextContent(reason));
    expect(screen.queryByTestId('runner-stop-reason-summary')).not.toBeInTheDocument();
  });

  it('preserves the compact driving strip instead of adding a card surface', async () => {
    renderBanner(banner());
    const surface = screen.getByTestId('runner-ownership-banner');
    expect(surface).toHaveAttribute('role', 'banner');
    expect(surface).toHaveClass('w-full', 'content-container', 'banner-full-mobile', 'sticky', 'top-0', 'z-10');
    expect(surface).toHaveClass('bg-indigo-100', 'dark:bg-indigo-900/40', 'border-b', 'border-indigo-300', 'dark:border-indigo-700');
    expect(surface.firstElementChild).toHaveClass('px-4', 'py-2', 'flex', 'items-center', 'gap-2', 'min-w-0');
    expect(surface.querySelector('.rounded-2xl, .shadow-sm')).not.toBeInTheDocument();
    await act(async () => {});
  });

  it('preserves the compact holding strip', async () => {
    api.getInstance.mockResolvedValue(detail({ lastSessionId: 'session-1' }));
    renderBanner(banner({ driving: false }));
    const surface = screen.getByTestId('runner-ownership-lockbar');
    expect(surface).toHaveAttribute('role', 'banner');
    await waitFor(() => expect(surface).toHaveAttribute('data-tone', 'active'));
    expect(surface).toHaveClass('bg-indigo-100', 'dark:bg-indigo-900/40', 'border-b', 'border-indigo-300', 'dark:border-indigo-700');
    expect(surface.firstElementChild).toHaveClass('px-4', 'py-2', 'flex', 'items-center', 'gap-2', 'min-w-0');
    expect(surface.querySelector('.rounded-2xl, .shadow-sm')).not.toBeInTheDocument();
    await act(async () => {});
  });

  it('reads live task state before expanding, and keeps the overview folded', async () => {
    renderBanner(banner());
    expect(api.getInstance).toHaveBeenCalledWith('proj', 'inst-1', expect.anything());
    expect(screen.getByTestId('runner-banner-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('runner-banner-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('runner-banner-open')).toHaveAttribute('href', '/project/proj/runner/inst-1');
    expect(screen.getByTestId('runner-banner-open')).toHaveTextContent('작업 상세');
    expect(screen.getByTestId('runner-banner-toggle')).not.toHaveTextContent('현황');
    expect(screen.queryByTestId('runner-banner-primary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-state-badge')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '작업 현황 보기' }));
    expect(screen.getByTestId('runner-banner-toggle')).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('로그인 기능 검토');
    fireEvent.click(screen.getByRole('button', { name: '작업 현황 닫기' }));
    expect(screen.queryByTestId('runner-banner-summary')).not.toBeInTheDocument();
    expect(socketFns.leave).not.toHaveBeenCalled();
  });

  it("does not label a person's own turn in the held conversation as automatic execution (ISSUE-161)", async () => {
    const value = detail({ instance: row({ state: 'paused' }) });
    value.sessions![0].runnerTurn = false;
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    expect(screen.queryByTestId('runner-ownership-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('직접 보낸 메시지에 답변하는 중이에요');
  });

  it("a person's turn always carries the conversation-only wording (Story 59.2 retired the run-wide wait)", async () => {
    const value = detail();
    value.sessions![0].runnerTurn = false;
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner());
    await waitFor(() =>
      expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('다른 대화의 작업은 계속돼요')
    );
  });

  it('a runner turn says a message goes in at once and the run stops after this step (Story 59.2)', async () => {
    renderExpandedBanner(banner());
    await waitFor(() =>
      expect(field('상태')).toHaveTextContent('메시지를 보내면 바로 반영되고, 이 단계가 끝나면 러너가 멈춰요')
    );
  });

  describe('Story 59.2 — status and controls follow the member driving the conversation', () => {
    const childTree = (childState: RunnerInstanceRow['state'], extra: Partial<RunnerInstanceRow> = {}, rootState: RunnerInstanceRow['state'] = 'awaiting-children') => {
      const child = row({ instanceId: 'child', displayName: '기능 검토', parentInstanceId: 'inst-1', state: childState, ...extra });
      const value = detail({ instance: row({ state: rootState }), children: [child], descendants: [child] });
      value.sessions![0].ownerInstanceId = 'child';
      return value;
    };

    it('pauses the child, not the run', async () => {
      api.getInstance.mockResolvedValue(childTree('running', {}, 'running'));
      renderExpandedBanner(banner());
      await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지'));
      fireEvent.click(screen.getByTestId('runner-banner-primary'));
      expect(api.pause).toHaveBeenCalledWith('proj', 'child');
      await waitFor(() => expect(api.getInstance).toHaveBeenCalledTimes(2));
    });

    it("calls off the child's pending pause", async () => {
      api.getInstance.mockResolvedValue(childTree('running', { pausePending: true }, 'running'));
      renderExpandedBanner(banner());
      await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지 취소'));
      fireEvent.click(screen.getByTestId('runner-banner-primary'));
      expect(api.resume).toHaveBeenCalledWith('proj', 'child');
      await waitFor(() => expect(api.getInstance).toHaveBeenCalledTimes(2));
    });

    it("shows the child's state while the parent only waits for it", async () => {
      api.getInstance.mockResolvedValue(childTree('paused'));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'paused'));
      expect(screen.getByTitle('일시정지된 상태예요. 재개하면 멈춘 지점부터 이어져요.')).toHaveTextContent('일시정지됨');
    });

    it('names the members a resume left held', async () => {
      api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'paused' }) }));
      api.resume.mockResolvedValue({ instance: row(), skippedHeld: [{ instanceId: 'kid', displayName: '하위 검토' }] });
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
      fireEvent.click(screen.getByTestId('runner-banner-primary'));
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('하위 검토')));
    });
  });

  it('a run held by a full disk says which drive it waits on (2026-10-11)', async () => {
    api.getInstance.mockResolvedValue(
      detail({ instance: row({ waitingForDisk: [{ mount: 'C:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 }] }) })
    );
    renderExpandedBanner(banner({ driving: false }));
    const strip = () => screen.getByTestId('runner-ownership-lockbar');
    await waitFor(() => expect(strip()).toHaveTextContent('C:의 남은 공간이 멈춤 기준보다 적어서 러너가 다음 작업을 기다리고 있어요'));
    expect(strip()).toHaveTextContent('디스크 공간 대기');
  });

  it('a run whose next turn waits for a turn slot says why, with the cap (RU-14.1 v2 #13)', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ waitingForTurnSlot: { cap: 8 } }) }));
    renderExpandedBanner(banner({ driving: false }));
    const strip = () => screen.getByTestId('runner-ownership-lockbar');
    await waitFor(() => expect(strip()).toHaveTextContent('러너 턴 8개가 모두 쓰이고 있어서 러너가 다음 작업을 기다리고 있어요'));
    expect(strip()).toHaveTextContent('턴 자리 대기');
  });

  it('shows the actual owning task beneath the root task', async () => {
    const child = row({ instanceId: 'child', displayName: '개발 작업', parentInstanceId: 'inst-1' });
    const grandchild = row({ instanceId: 'grandchild', displayName: '로그인 기능 검토', parentInstanceId: 'child' });
    const value = detail({ children: [child], descendants: [child, grandchild] });
    value.sessions![0].ownerInstanceId = 'grandchild';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner());
    await waitFor(() => expect(field('담당 작업')).toHaveTextContent('스토리 일괄 처리 › 개발 작업 › 로그인 기능 검토'));
  });

  it('pauses the whole run (no conversation to unlock) and explains turn-boundary waiting', async () => {
    let finish!: (value: unknown) => void;
    api.pause.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.pause).toHaveBeenCalledWith('proj', 'inst-1');
    expect(screen.getByTestId('runner-banner-primary')).toBeDisabled();
    expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('지금 답변이 끝나면 일시정지돼요');
    await act(async () => finish({ instance: row({ state: 'paused' }) }));
    await waitFor(() => expect(api.getInstance).toHaveBeenCalledTimes(2));
  });

  it('keeps a pending pause visible after the request returns and offers to call it off', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ pausePending: true }) }));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지 취소'));
    expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('지금 답변이 끝나면 일시정지돼요');
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).toHaveBeenCalledWith('proj', 'inst-1');
    expect(api.pause).not.toHaveBeenCalled();
    await waitFor(() => expect(api.getInstance).toHaveBeenCalledTimes(2));
  });

  it('says a resume is booked once a pending pause is called off', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ resumeQueued: true }) }));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('일시정지를 취소했어요'));
    expect(screen.getByTitle('일시정지를 취소했어요. 지금 답변이 끝나면 바로 이어서 진행해요.')).toHaveTextContent('재개 예약됨');
    // Pausing again is still possible — it drops the booked resume.
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지');
  });

  it('says when a usage-limit stop resumes by itself (Story 55.4)', async () => {
    api.getInstance.mockResolvedValue(
      detail({
        instance: row({
          state: 'error-paused',
          autoResume: { scheduleId: 's1', fireAt: Date.now() + 3_600_000, cause: 'usage-limit' },
        }),
      })
    );
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('사용량 한도로 멈췄어요'));
    expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('자동 재개');
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개');
  });

  // RU-15.2 v2 #29: a transient-error retry is not a usage-limit reset, and a
  // reservation booked before the cause was recorded names neither.
  it.each([
    ['transient', '서버가 일시적으로 응답하지 못해 멈췄어요'],
    [undefined, '멈춘 작업을'],
  ] as const)('an auto-resume booked for cause %s does not say usage limit', async (cause, expected) => {
    api.getInstance.mockResolvedValue(
      detail({
        instance: row({
          state: 'error-paused',
          stateReason: 'API Error: 529 Overloaded',
          autoResume: { scheduleId: 's1', fireAt: Date.now() + 3_600_000, ...(cause ? { cause } : {}) },
        }),
      })
    );
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent(expected));
    expect(screen.getByTestId('runner-banner-summary')).not.toHaveTextContent('사용량 한도');
    // The short label names no cause and stays as it was.
    expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('자동 재개');
  });

  it('says the run is paused instead of a plain linked state', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'paused' }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    expect(screen.getByTitle('일시정지된 상태예요. 재개하면 멈춘 지점부터 이어져요.')).toHaveTextContent('일시정지됨');
  });

  it.each(['paused', 'error-paused'] as const)('resumes the actual owner when it is %s, not the waiting root (Story 59.2)', async (state) => {
    const child = row({ instanceId: 'child', displayName: '기능 검토', parentInstanceId: 'inst-1', state });
    const value = detail({ instance: row({ state: 'awaiting-children' }), children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).toHaveBeenCalledWith('proj', 'child');
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
  });

  it('offers whole-tree resume for a waiting root with a stopped deeper descendant', async () => {
    const child = row({ instanceId: 'child', parentInstanceId: 'inst-1', state: 'awaiting-children' });
    const grandchild = row({ instanceId: 'grandchild', parentInstanceId: 'child', state: 'paused' });
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'awaiting-children' }), children: [child], descendants: [child, grandchild] }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).toHaveBeenCalledWith('proj', 'inst-1');
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
  });

  it('does not infer resume eligibility merely because the root is waiting — it offers the pause instead', async () => {
    const child = row({ instanceId: 'child', parentInstanceId: 'inst-1', state: 'running' });
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'awaiting-children' }), children: [child], descendants: [child] }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'awaiting-children'));
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지');
  });

  it('resumes only the paused actual member when the root is still running', async () => {
    const child = row({ instanceId: 'child', parentInstanceId: 'inst-1', state: 'paused' });
    const value = detail({ children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).toHaveBeenCalledWith('proj', 'child');
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
  });

  it('resumes a stopped root rather than guessing from the streaming signal', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'error-paused', stateReason: '검토가 필요합니다' }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).toHaveBeenCalledWith('proj', 'inst-1');
    expect(api.pause).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
  });

  it('does not offer actions from ownership alone', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'completed' }) }));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'completed'));
    expect(screen.queryByTestId('runner-banner-primary')).not.toBeInTheDocument();
  });

  it.each(['completed', 'aborted'] as const)('says the conversation\'s task ended when its actual owner is %s — the run itself can still be paused', async (state) => {
    const child = row({ instanceId: 'child', displayName: '종료한 하위 작업', parentInstanceId: 'inst-1', state });
    const value = detail({ children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('담당 작업')).toHaveTextContent(child.displayName));
    expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('이 대화에서 맡은 작업은 끝났어요');
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지');
  });

  it('offers recovery first for an error-stopped owner', async () => {
    const child = row({ instanceId: 'child', parentInstanceId: 'inst-1', state: 'error-paused' });
    const value = detail({ children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개'));
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).toHaveBeenCalledWith('proj', 'child');
    expect(api.pause).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
  });

  it('disables resume when execution support is unavailable', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'paused' }) }));
    api.listInstances.mockResolvedValue({ isolation: { available: false, reason: '실행 환경을 사용할 수 없습니다' } });
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeDisabled());
    expect(screen.getByTestId('runner-banner-primary')).toHaveAttribute('title', '실행 환경을 사용할 수 없습니다');
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    expect(api.resume).not.toHaveBeenCalled();
  });

  it('refreshes for descendant progress, session state changes and reconnect while folded', async () => {
    const child = row({ instanceId: 'child', parentInstanceId: 'inst-1' });
    api.getInstance.mockResolvedValue(detail({ children: [child], descendants: [child] }));
    const { unmount } = renderBanner(banner());
    await act(async () => {});
    expect(screen.queryByTestId('runner-banner-primary')).not.toBeInTheDocument();
    await act(async () => handlers.get('runner:instance-progress')!({ projectSlug: 'proj', instanceId: 'other' }));
    expect(api.getInstance).toHaveBeenCalledTimes(1);
    await act(async () => handlers.get('runner:instance-progress')!({ projectSlug: 'proj', instanceId: 'child' }));
    await act(async () => handlers.get('session:waiting-change')!({ projectSlug: 'proj', sessionId: 'session-1', waiting: true }));
    await act(async () => handlers.get('session:stream-change')!({ projectSlug: 'proj', sessionId: 'session-1', active: false }));
    await act(async () => handlers.get('connect')!());
    expect(api.getInstance).toHaveBeenCalledTimes(5);
    // Story 66.1: the socket re-joins its rooms itself on connect — the banner only re-reads.
    expect(socketFns.rejoin).not.toHaveBeenCalled();
    expect(screen.queryByTestId('runner-banner-summary')).not.toBeInTheDocument();
    unmount();
    expect(socketFns.leave).toHaveBeenCalledWith('proj');
    expect(handlers.size).toBe(0);
  });

  it('keeps the last good task readable but disables controls after a failed refresh', async () => {
    api.getInstance.mockResolvedValueOnce(detail({ instance: row({ lastLog: '세 번째 작업을 검토하고 있습니다' }) }));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    api.getInstance.mockRejectedValueOnce(new Error('offline'));
    await act(async () => handlers.get('runner:instance-progress')!({ projectSlug: 'proj', instanceId: 'inst-1' }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-stale')).toBeInTheDocument());
    expect(screen.getByTestId('runner-banner-primary')).toBeDisabled();
    expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('세 번째 작업을 검토하고 있습니다');
    api.getInstance.mockResolvedValue(detail());
    await act(async () => handlers.get('connect')!());
    await waitFor(() => expect(screen.queryByTestId('runner-banner-stale')).not.toBeInTheDocument());
    expect(screen.getByTestId('runner-banner-primary')).toBeEnabled();
  });

  it('stops polling a run that does not exist (404) — notice stays, no 3s retry', async () => {
    api.getInstance.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'not found'));
    renderBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-stale')).toBeInTheDocument());
    const calls = api.getInstance.mock.calls.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 3300)); });
    expect(api.getInstance).toHaveBeenCalledTimes(calls); // missing ≠ transient — no timer
  }, 10000);

  it('keeps retrying a transient failure on the 3s timer', async () => {
    api.getInstance.mockRejectedValue(new Error('offline'));
    renderBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-stale')).toBeInTheDocument());
    const calls = api.getInstance.mock.calls.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 3300)); });
    expect(api.getInstance.mock.calls.length).toBeGreaterThan(calls);
  }, 10000);

  it('shows a failed initial read and does not guess a control action', async () => {
    api.getInstance.mockRejectedValue(new Error('not found'));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent('작업 현황을 불러오지 못했습니다'));
    expect(screen.queryByTestId('runner-banner-primary')).not.toBeInTheDocument();
  });

  it('keeps the server as final authority and reports a refused control request', async () => {
    api.pause.mockRejectedValue(new Error('refused'));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('runner-banner-primary')).toBeEnabled();
  });

  it('does not apply an old control failure or refresh to a different conversation', async () => {
    let rejectPause!: (reason: Error) => void;
    api.pause.mockReturnValue(new Promise((_, reject) => { rejectPause = reject; }));
    const { rerender } = renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    const next = detail({ instance: row({ instanceId: 'inst-2', displayName: '다른 작업' }) });
    next.sessions![0].sessionId = 'session-2';
    next.sessions![0].ownerInstanceId = 'inst-2';
    api.getInstance.mockResolvedValue(next);
    rerender(<MemoryRouter>{banner({ owner: { instanceId: 'inst-2', displayName: '다른 작업' }, sessionId: 'session-2' })}</MemoryRouter>);
    expect(screen.getByTestId('runner-banner-toggle')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByTestId('runner-banner-toggle'));
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    await act(async () => rejectPause(new Error('old request failed')));
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.getInstance).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle('다른 작업')).toHaveTextContent('다른 작업');
  });

  it('does not show a pending control failure after leaving the banner', async () => {
    let rejectPause!: (reason: Error) => void;
    api.pause.mockReturnValue(new Promise((_, reject) => { rejectPause = reject; }));
    const { unmount } = renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
    fireEvent.click(screen.getByTestId('runner-banner-primary'));
    unmount();
    await act(async () => rejectPause(new Error('old request failed')));
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.getInstance).toHaveBeenCalledOnce();
  });

  it('keeps the task title bounded and omits controls without project context', () => {
    renderBanner(<RunnerOwnershipBanner owner={{ instanceId: 'inst-1', displayName: 'x'.repeat(200) }} driving />);
    expect(screen.getByTitle('x'.repeat(200))).toHaveClass('truncate');
    expect(screen.queryByTestId('runner-banner-open')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-banner-toggle')).not.toBeInTheDocument();
    expect(api.getInstance).not.toHaveBeenCalled();
  });
});

describe('RunnerOwnershipBanner — the strip colour follows its status (2026-10-21)', () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
    api.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
  });
  const strip = () => screen.getByRole('banner', { name: '러너' });
  const waiting = () => {
    const value = detail();
    value.sessions![0] = { ...value.sessions![0], isStreaming: true, runnerTurn: false, isWaiting: true };
    return value;
  };
  const finishedMember = () => {
    const child = row({ instanceId: 'child', parentInstanceId: 'inst-1', state: 'completed' });
    const value = detail({ children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    return value;
  };

  it.each([
    ['the run works here', () => detail(), true, 'active', '실행 중'],
    ['the run is between turns here', () => detail({ lastSessionId: 'session-1' }), false, 'active', '대기 중'],
    ['an answer is awaited here', waiting, false, 'attention', '확인 대기'],
    ['a pause is booked', () => detail({ instance: row({ pausePending: true }) }), true, 'hold', '일시정지 중'],
    ['the run is paused', () => detail({ instance: row({ state: 'paused' }) }), false, 'hold', '일시정지됨'],
    [
      'a usage-limit stop resumes by itself',
      () => detail({ instance: row({ state: 'error-paused', autoResume: { scheduleId: 's1', fireAt: Date.now() + 3_600_000 } }) }),
      false,
      'hold',
      '자동 재개',
    ],
    ['a full disk holds the next turn', () => detail({ instance: row({ waitingForDisk: [{ mount: 'C:\\', freeBytes: 0, criticalBytes: 1 }] }) }), false, 'hold', '디스크 공간 대기'],
    ['the next turn waits for a turn slot (RU-14.1 v2 #13)', () => detail({ instance: row({ waitingForTurnSlot: { cap: 8 } }) }), false, 'hold', '턴 자리 대기'],
    ['an error stopped the run', () => detail({ instance: row({ state: 'error-paused', stateReason: 'boom' }) }), false, 'error', '확인 필요'],
    [
      'its conversation stopped the turn',
      () => detail({ instance: row({ state: 'error-paused', stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session session-1 was stopped from its conversation before it answered' }) }),
      false,
      'hold',
      '확인 필요',
    ],
    ["this conversation's task is done", finishedMember, false, 'idle', '이 대화 작업 완료'],
    ['the run moved on to another conversation', () => detail({ lastSessionId: 'session-2' }), false, 'idle', '다른 대화에서 진행 중'],
  ] as const)('%s → %s', async (_case, value, driving, tone, label) => {
    api.getInstance.mockResolvedValue(value());
    renderBanner(banner({ driving }));
    await waitFor(() => expect(strip()).toHaveAttribute('data-tone', tone));
    expect(strip()).toHaveTextContent(label);
  });

  // RU-15.2 v2 #23 (owner answer Q39 ⓐ): before the task state arrives the
  // strip asserts nothing it does not know — "running" only when this
  // conversation's turn is going, otherwise a neutral "loading".
  it('stays neutral "loading" until the task state has loaded, then shows the real state', async () => {
    let answer: (value: RunnerInstanceDetail) => void = () => {};
    api.getInstance.mockReturnValue(new Promise<RunnerInstanceDetail>((resolve) => { answer = resolve; }));
    renderBanner(banner({ driving: false }));
    expect(strip()).toHaveAttribute('data-tone', 'idle');
    expect(strip()).toHaveClass('bg-gray-100');
    expect(strip()).not.toHaveClass('bg-indigo-100');
    expect(strip()).toHaveTextContent('불러오는 중');
    expect(strip()).not.toHaveTextContent('대기 중');
    // The answer: an error stopped the run → red "확인 필요".
    await act(async () => answer(detail({ instance: row({ state: 'error-paused', stateReason: 'boom' }) })));
    await waitFor(() => expect(strip()).toHaveAttribute('data-tone', 'error'));
    expect(strip()).toHaveTextContent('확인 필요');
  });

  it('a running turn here reads as running even before the task state has loaded', async () => {
    api.getInstance.mockReturnValue(new Promise(() => {}));
    renderBanner(banner({ driving: true }));
    expect(strip()).toHaveAttribute('data-tone', 'active');
    expect(strip()).toHaveTextContent('실행 중');
    await act(async () => {});
  });

  it('a run that cannot be read (404) stays neutral and says so — never "waiting"', async () => {
    api.getInstance.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'not found'));
    renderBanner(banner({ driving: false }));
    await waitFor(() => expect(strip()).toHaveTextContent('불러오지 못함'));
    expect(strip()).toHaveAttribute('data-tone', 'idle');
    expect(strip()).not.toHaveTextContent('대기 중');
  });

  it('a transient first-read failure keeps the neutral "loading" while it retries', async () => {
    api.getInstance.mockRejectedValue(new Error('offline'));
    renderBanner(banner({ driving: false }));
    await waitFor(() => expect(screen.getByTestId('runner-banner-stale')).toBeInTheDocument());
    expect(strip()).toHaveAttribute('data-tone', 'idle');
    expect(strip()).toHaveTextContent('불러오는 중');
  });

  it('paints the whole strip in the tone — the surface, the overview and its button', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'error-paused', stateReason: 'boom' }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(strip()).toHaveAttribute('data-tone', 'error'));
    expect(strip()).toHaveClass('bg-red-100', 'dark:bg-red-900/40', 'border-red-300', 'dark:border-red-700');
    expect(strip()).not.toHaveClass('bg-indigo-100');
    expect(screen.getByTestId('runner-banner-summary')).toHaveClass('border-red-200');
    expect(screen.getByTestId('runner-banner-primary')).toHaveClass('border-red-300');
  });

  it('a moved-on conversation explains where the work went', async () => {
    api.getInstance.mockResolvedValue(detail({ lastSessionId: 'session-2' }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('상태')).toHaveTextContent('러너는 지금 다른 대화에서 작업하고 있어요'));
    expect(strip()).toHaveClass('bg-gray-100');
    // The run still goes on — pausing it from here stays possible.
    expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지');
  });

  it('a stopped run shows its stop in an earlier conversation too, not "moved on"', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'paused' }), lastSessionId: 'session-2' }));
    renderBanner(banner({ driving: false }));
    await waitFor(() => expect(strip()).toHaveAttribute('data-tone', 'hold'));
    expect(strip()).toHaveTextContent('일시정지됨');
  });
});

describe('RunnerOwnershipBanner — Story 59.3: why an interjection stops the run', () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
    api.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
    api.resume.mockResolvedValue({ instance: row(), skippedHeld: [] });
  });
  const held = (state: RunnerInstanceRow['state'], interjection?: RunnerInstanceRow['interjection'], extra: Partial<RunnerInstanceRow> = {}) =>
    row({ state, interjectionHeld: true, ...(interjection ? { interjection } : {}), ...extra });
  const summary = () => screen.getByTestId('runner-banner-summary');

  it('stopping after this step — a steered message', async () => {
    api.getInstance.mockResolvedValue(
      detail({ instance: held('running', { sessionId: 'session-1', by: 'person', via: 'direct' }, { pausePending: true }) })
    );
    renderExpandedBanner(banner());
    await waitFor(() => expect(field('상태')).toHaveTextContent('끼어든 메시지가 반영되고 있어요. 이 단계가 끝나면 러너가 멈춰요.'));
    // The short label stays the same.
    expect(screen.getByTestId('runner-ownership-banner')).toHaveTextContent('일시정지 중');
  });

  it('stopping after this step — a queued message', async () => {
    api.getInstance.mockResolvedValue(
      detail({ instance: held('running', { sessionId: 'session-1', by: 'person', via: 'queued' }, { pausePending: true }) })
    );
    renderExpandedBanner(banner());
    await waitFor(() => expect(field('상태')).toHaveTextContent('보낸 메시지는 이 단계가 끝난 뒤 처리되고, 러너는 그때 멈춰요.'));
  });

  it.each([
    [{ sessionId: 'session-1', by: 'person', via: 'direct' }, '이 대화에 보낸 메시지'],
    [{ sessionId: 'other', by: 'person', via: 'queued', sessionTitle: '설계 검토' }, "'설계 검토' 대화에 보낸 메시지"],
    [{ sessionId: 'session-1', by: 'agent', via: 'queued', callerSessionId: 'c', callerTitle: '총괄 대화' }, "'총괄 대화' 대화의 AI가 보낸 메시지"],
    [{ sessionId: 'session-1', by: 'schedule', via: 'queued', promptHead: '매일 아침 리포트' }, "예약 발송 '매일 아침 리포트'"],
    [{ sessionId: 'session-1' }, '대화에 들어온 메시지'],
    [undefined, '대화에 들어온 메시지'],
  ] as const)('stopped — the cause reads %#', async (interjection, cause) => {
    api.getInstance.mockResolvedValue(detail({ instance: held('paused', interjection) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() =>
      expect(field('상태')).toHaveTextContent(
        `러너가 멈췄어요 — ${cause}. 다 고쳤으면 재개를 누르세요. 재개하면 이 단계의 결과를 AI에게 다시 받아서 이어 가요.`
      )
    );
    expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('일시정지됨');
  });

  it('a long title is cut and never read as markup', async () => {
    const title = '<b>아주 긴 제목</b> '.repeat(8);
    api.getInstance.mockResolvedValue(detail({ instance: held('paused', { sessionId: 'x', by: 'person', via: 'queued', sessionTitle: title }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('상태')).toHaveTextContent('<b>아주 긴 제목</b>'));
    expect(field('상태')!.querySelector('b')).toBeNull();
    expect(field('상태')).toHaveTextContent('…');
  });

  it('an error stop keeps its reason and adds the interjection line', async () => {
    api.getInstance.mockResolvedValue(
      detail({ instance: held('error-paused', { sessionId: 'session-1', by: 'person', via: 'direct' }, { stateReason: '컨테이너가 종료됨' }) })
    );
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('멈춘 이유')).toHaveTextContent('컨테이너가 종료됨'));
    expect(field('상태')).toHaveTextContent('오류로 멈췄어요');
    expect(screen.getByTestId('runner-banner-interjection-error')).toHaveTextContent(
      '끼어든 메시지 때문에도 멈춰 있어요 — 이 대화에 보낸 메시지. 재개하면 이 단계의 결과를 AI에게 다시 받아서 이어 가요.'
    );
  });

  it('control: a pause no interjection holds keeps the plain wording', async () => {
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'paused' }) }));
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('상태')).toHaveTextContent('일시정지된 상태예요. 재개하면 멈춘 지점부터 이어져요.'));
    expect(screen.queryByTestId('runner-banner-interjection-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-banner-held-below')).not.toBeInTheDocument();
  });

  it("a child driving the conversation shows the child's cause, not the root's", async () => {
    const child = held('paused', { sessionId: 'session-1', by: 'person', via: 'direct' }, { instanceId: 'child', displayName: '기능 검토', parentInstanceId: 'inst-1' });
    const value = detail({ instance: row({ state: 'awaiting-children' }), children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('상태')).toHaveTextContent('러너가 멈췄어요 — 이 대화에 보낸 메시지.'));
  });

  it('a member waiting on a held member below it names that member', async () => {
    const child = held('paused', { sessionId: 'kid-session', by: 'person', via: 'queued' }, { instanceId: 'child', displayName: '하위 검토', parentInstanceId: 'inst-1' });
    api.getInstance.mockResolvedValue(detail({ instance: row({ state: 'awaiting-children' }), children: [child], descendants: [child] }));
    renderExpandedBanner(banner());
    await waitFor(() =>
      expect(screen.getByTestId('runner-banner-held-below')).toHaveTextContent(
        '끼어들기로 멈춘 하위 작업이 있어요: 하위 검토. 각 작업의 대화에서 재개를 누르세요.'
      )
    );
  });

  it('the auto-resume time is the driving member\'s own (INTJ-105 ⑷)', async () => {
    const fireAt = Date.now() + 3_600_000;
    const child = row({ instanceId: 'child', displayName: '기능 검토', parentInstanceId: 'inst-1', state: 'running' });
    const value = detail({ instance: row({ state: 'awaiting-children', autoResume: { scheduleId: 's1', fireAt, cause: 'usage-limit' } }), children: [child], descendants: [child] });
    value.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value);
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('일시정지'));
    expect(summary()).not.toHaveTextContent('사용량 한도로 멈췄어요');

    const stoppedChild = row({ ...child, state: 'error-paused', autoResume: { scheduleId: 's2', fireAt, cause: 'usage-limit' } });
    const value2 = detail({ instance: row({ state: 'awaiting-children' }), children: [stoppedChild], descendants: [stoppedChild] });
    value2.sessions![0].ownerInstanceId = 'child';
    api.getInstance.mockResolvedValue(value2);
    await act(async () => handlers.get('runner:instance-progress')!({ projectSlug: 'proj', instanceId: 'inst-1' }));
    await waitFor(() => expect(summary()).toHaveTextContent('사용량 한도로 멈췄어요'));
  });

  it('a held stop with an auto-resume booked says why, not when — the hold refuses that auto-resume', async () => {
    const fireAt = Date.now() + 3_600_000;
    api.getInstance.mockResolvedValue(
      detail({ instance: held('paused', { sessionId: 'session-1', by: 'person', via: 'queued' }, { autoResume: { scheduleId: 's1', fireAt, cause: 'usage-limit' } }) })
    );
    renderExpandedBanner(banner({ driving: false }));
    await waitFor(() => expect(field('상태')).toHaveTextContent('러너가 멈췄어요 — 이 대화에 보낸 메시지.'));
    expect(summary()).not.toHaveTextContent('사용량 한도로 멈췄어요');
    expect(screen.getByTestId('runner-ownership-lockbar')).toHaveTextContent('일시정지됨');
  });

  // RU-15.2 v2 #25: the step's turn ended and the stop landed, but the queued
  // message that made it goes out of the queue a moment later — until then the
  // stop is still on its way, never "paused, resume when fixed".
  describe('the stop landed while the interjected message is still queued', () => {
    const queued = { sessionId: 'session-1', by: 'person', via: 'queued', causeIds: ['chain-a'] } as const;
    const chain = (...items: Array<{ id: string; status?: 'pending' | 'sending' | 'sent' | 'failed' }>) =>
      useChainStore.setState({
        sessionId: 'session-1',
        chainItems: items.map(({ id, status = 'pending' }) => ({ id, content: id, status, createdAt: 0 })),
      });
    afterEach(() => useChainStore.setState({ sessionId: null, chainItems: [] }));

    it('keeps "pausing" with the queued wording and offers no resume', async () => {
      chain({ id: 'chain-a' });
      api.getInstance.mockResolvedValue(detail({ instance: held('paused', queued) }));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(field('상태')).toHaveTextContent('보낸 메시지는 이 단계가 끝난 뒤 처리되고, 러너는 그때 멈춰요.'));
      // The strip's own status, not the badge (that one is the server state, "paused").
      expect(screen.getByText('· 일시정지 중')).toBeInTheDocument();
      expect(screen.queryByTestId('runner-banner-primary')).not.toBeInTheDocument();
    });

    it('once the message has left the queue: "paused" with its cause and the resume', async () => {
      chain({ id: 'chain-a' });
      api.getInstance.mockResolvedValue(detail({ instance: held('paused', queued) }));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(screen.getByText('· 일시정지 중')).toBeInTheDocument());
      act(() => chain());
      await waitFor(() => expect(field('상태')).toHaveTextContent('러너가 멈췄어요 — 이 대화에 보낸 메시지. 다 고쳤으면 재개를 누르세요.'));
      expect(screen.getByText('· 일시정지됨')).toBeInTheDocument();
      expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개');
    });

    it("only the run's own queued input left: \"paused\" — never stuck on \"pausing\"", async () => {
      chain({ id: 'run-own-tail' });
      api.getInstance.mockResolvedValue(detail({ instance: held('paused', queued) }));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(screen.getByText('· 일시정지됨')).toBeInTheDocument());
      expect(screen.getByTestId('runner-banner-primary')).toHaveTextContent('재개');
    });

    it("another conversation's queue does not count", async () => {
      useChainStore.setState({ sessionId: 'session-2', chainItems: [{ id: 'chain-a', content: 'x', status: 'pending', createdAt: 0 }] });
      api.getInstance.mockResolvedValue(detail({ instance: held('paused', queued) }));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(screen.getByText('· 일시정지됨')).toBeInTheDocument());
    });
  });
});

describe('RunnerOwnershipBanner — RU-15.2 v2 #1', () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
    api.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
  });

  it('a progress burst during a slow read is coalesced, and the in-flight answer still lands', async () => {
    const parent = row({ instanceId: 'root-1', displayName: '상위 작업' });
    api.getInstance.mockResolvedValueOnce(detail({ ancestors: [parent] }));
    renderExpandedBanner(banner());
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'running'));
    expect(api.getInstance).toHaveBeenCalledTimes(1);

    let answer!: (value: RunnerInstanceDetail) => void;
    api.getInstance.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const onProgress = handlers.get('runner:instance-progress')!;
    // Its own and its ancestor's progress, over and over, faster than a read answers.
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        onProgress({ projectSlug: 'proj', instanceId: 'inst-1' });
        onProgress({ projectSlug: 'proj', instanceId: 'root-1' });
      }
    });
    expect(api.getInstance).toHaveBeenCalledTimes(2);

    let followUp!: (value: RunnerInstanceDetail) => void;
    api.getInstance.mockReturnValueOnce(new Promise((resolve) => (followUp = resolve)));
    await act(async () => answer(detail({ ancestors: [parent], instance: row({ state: 'error-paused' }) })));
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'error-paused'));
    expect(api.getInstance).toHaveBeenCalledTimes(3); // one follow-up, not ten
    await act(async () => followUp(detail({ ancestors: [parent], instance: row({ state: 'paused' }) })));
    await waitFor(() => expect(screen.getByTestId('runner-state-badge')).toHaveAttribute('data-state', 'paused'));
    expect(api.getInstance).toHaveBeenCalledTimes(3);
  });
});

describe('RunnerOwnershipBanner — RU-15.2 v2 verify24', () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
    api.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
    api.pause.mockResolvedValue({ instance: row({ state: 'paused' }) });
    api.resume.mockResolvedValue({ instance: row(), skippedHeld: [] });
  });
  const strip = () => screen.getByRole('banner');
  /** A summary read between turns: no stream here, so not the run's turn. */
  const betweenTurns = () => {
    const value = detail();
    value.sessions![0] = { ...value.sessions![0], isStreaming: false, runnerTurn: false };
    return value;
  };

  describe("신규-A — the turn's owner comes from the turn-start signal", () => {
    it("the run's re-ask turn after a resume never reads as a reply to my message", async () => {
      api.getInstance.mockResolvedValue(betweenTurns());
      const { rerender } = renderBanner(banner({ driving: false }));
      await waitFor(() => expect(strip()).toHaveTextContent('대기 중'));
      const calls = api.getInstance.mock.calls.length;

      // The run opens its turn: the watching tab streams on user:message, which says it is the run's.
      rerender(<MemoryRouter>{banner({ driving: true, runnerTurn: true })}</MemoryRouter>);
      expect(strip()).not.toHaveTextContent('내 메시지에 답변 중');
      expect(strip()).toHaveTextContent('실행 중');
      expect(screen.getByTestId('runner-ownership-banner')).toBeInTheDocument();
      // Before any re-read of the task — the summary still predates the turn.
      expect(api.getInstance).toHaveBeenCalledTimes(calls);
    });

    it("a person's turn said so by its start signal reads as a reply to my message at once", async () => {
      api.getInstance.mockResolvedValue(betweenTurns());
      const { rerender } = renderBanner(banner({ driving: false }));
      await waitFor(() => expect(strip()).toHaveTextContent('대기 중'));
      rerender(<MemoryRouter>{banner({ driving: true, runnerTurn: false })}</MemoryRouter>);
      expect(strip()).toHaveTextContent('내 메시지에 답변 중');
      expect(screen.getByTestId('runner-ownership-lockbar')).toBeInTheDocument();
    });

    it("the signal outranks a summary that predates the turn even when the summary says it is a person's", async () => {
      // A join's stream:status said the open turn is the run's; the summary was read before it.
      api.getInstance.mockResolvedValue(betweenTurns());
      renderBanner(banner({ driving: true, runnerTurn: true }));
      await waitFor(() => expect(api.getInstance).toHaveBeenCalled());
      await act(async () => {});
      expect(strip()).toHaveTextContent('실행 중');
      expect(strip()).not.toHaveTextContent('내 메시지에 답변 중');
    });

    it('with no signal (this tab\'s own send, an older server) the summary still decides', async () => {
      api.getInstance.mockResolvedValue(betweenTurns());
      renderBanner(banner({ driving: true }));
      await waitFor(() => expect(strip()).toHaveTextContent('내 메시지에 답변 중'));
    });
  });

  describe('신규-B — a task that could not be read says so once', () => {
    const unavailable = /작업 현황을 불러오지 못했습니다/;

    it.each([
      ['a run that does not exist (404)', () => new ApiError(404, 'NOT_FOUND', 'not found')],
      ['a transient failure', () => new Error('offline')],
    ])('%s: expanded, the sentence appears once; collapsed, the notice line says it', async (_case, error) => {
      api.getInstance.mockRejectedValue(error());
      renderBanner(banner());
      await waitFor(() => expect(screen.getByTestId('runner-banner-stale')).toHaveTextContent(unavailable));
      expect(screen.getAllByText(unavailable)).toHaveLength(1);

      fireEvent.click(screen.getByTestId('runner-banner-toggle'));
      expect(screen.getByTestId('runner-banner-summary')).toHaveTextContent(unavailable);
      expect(screen.getAllByText(unavailable)).toHaveLength(1);
      expect(screen.queryByTestId('runner-banner-stale')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('runner-banner-toggle'));
      expect(screen.getByTestId('runner-banner-stale')).toHaveTextContent(unavailable);
      expect(screen.getAllByText(unavailable)).toHaveLength(1);
    });

    it('a task read earlier keeps the "earlier information" notice while expanded', async () => {
      api.getInstance.mockResolvedValueOnce(detail());
      renderExpandedBanner(banner());
      await waitFor(() => expect(screen.getByTestId('runner-banner-primary')).toBeEnabled());
      api.getInstance.mockRejectedValue(new Error('offline'));
      await act(async () => handlers.get('runner:instance-progress')!({ projectSlug: 'proj', instanceId: 'inst-1' }));
      await waitFor(() =>
        expect(screen.getByTestId('runner-banner-stale')).toHaveTextContent('최신 상태를 불러오지 못해 이전 정보를 보여주고 있습니다.')
      );
      expect(screen.getByTestId('runner-banner-summary')).toBeInTheDocument();
    });
  });
});

// RU-14.1 v2 verify9 new-B — the turn-slot and disk waits are read across the
// whole tree, but the banner follows the member driving this conversation: a
// stop of that member (error, pause, a booked auto-resume) is what a person
// must act on, so another member's wait never covers it, and the long text
// fills the placeholders of the status it shows.
describe("RunnerOwnershipBanner — another member's wait does not cover this member's stop", () => {
  beforeEach(() => {
    handlers.clear();
    vi.resetAllMocks();
    api.listInstances.mockResolvedValue({ isolation: { available: true }, instances: [], restoreFailures: [] });
  });
  const strip = () => screen.getByRole('banner', { name: '러너' });
  const lockbar = () => screen.getByTestId('runner-ownership-lockbar');
  const summary = () => screen.getByTestId('runner-banner-summary');
  const NO_TREE_WAIT = /턴 자리 대기|디스크 공간 대기/;
  const fireAt = Date.now() + 3_600_000;
  const WAITS = {
    'a turn slot': { waitingForTurnSlot: { cap: 8 } },
    'disk space': { waitingForDisk: [{ mount: 'C:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 }] },
  } satisfies Record<string, Partial<RunnerInstanceRow>>;
  const tree = (mine: Partial<RunnerInstanceRow>, wait: Partial<RunnerInstanceRow>) => {
    const own = row({ instanceId: 'child-1', displayName: '하위1', parentInstanceId: 'inst-1', ...mine });
    const other = row({ instanceId: 'child-2', displayName: '하위2', parentInstanceId: 'inst-1', state: 'running', ...wait });
    const value = detail({ instance: row({ state: 'awaiting-children' }), children: [own, other], descendants: [own, other] });
    value.sessions![0] = { ...value.sessions![0], ownerInstanceId: 'child-1', runnerTurn: false, isStreaming: false };
    return value;
  };

  describe.each(Object.entries(WAITS))('the other member waits for %s', (_wait, wait) => {
    it('an error stop of this member stays a red "action needed"', async () => {
      api.getInstance.mockResolvedValue(tree({ state: 'error-paused', stateReason: 'boom' }, wait));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(strip()).toHaveAttribute('data-tone', 'error'));
      expect(lockbar()).toHaveTextContent('확인 필요');
      expect(lockbar()).not.toHaveTextContent(NO_TREE_WAIT);
    });

    it('a pause of this member stays "paused"', async () => {
      api.getInstance.mockResolvedValue(tree({ state: 'paused' }, wait));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(summary()).toHaveTextContent('일시정지된 상태예요'));
      expect(lockbar()).not.toHaveTextContent(NO_TREE_WAIT);
    });

    it('a booked auto-resume of this member says when, with no raw placeholder', async () => {
      api.getInstance.mockResolvedValue(
        tree({ state: 'error-paused', stateReason: 'usage limit', autoResume: { scheduleId: 's1', fireAt, cause: 'usage-limit' } }, wait)
      );
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(lockbar()).toHaveTextContent('사용량 한도로 멈췄어요'));
      expect(lockbar()).toHaveTextContent('자동 재개');
      expect(lockbar()).not.toHaveTextContent(NO_TREE_WAIT);
      expect(lockbar().textContent).not.toContain('{{');
    });

    it('while this member runs, the wait still shows (control)', async () => {
      api.getInstance.mockResolvedValue(tree({ state: 'running' }, wait));
      renderExpandedBanner(banner({ driving: false }));
      await waitFor(() => expect(lockbar()).toHaveTextContent(NO_TREE_WAIT));
      expect(lockbar().textContent).not.toContain('{{');
    });
  });
});
