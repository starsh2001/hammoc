/**
 * Story 54.3 Task 8.9 / 8.10 — the runner hub page: instance list and empty
 * state, restore-failure release flow, the invocation form generated from a
 * declaration (4 types, required, default, declaration error fallback), ad-hoc
 * run, dry run, and the isolation banner that disables execution.
 * Story 54.5 — dry runs carry the invocation arguments, ad-hoc args must be a
 * JSON object, and saved scripts are edited in place (optimistic save, the
 * stale-write choice, the deleted-file path, unsaved-leave confirmation).
 */

import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { Link, MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Methodology, ProjectInfo, RunnerInstanceListResponse, RunnerScriptEntry } from '@hammoc/shared';

const socketHandlers = vi.hoisted(() => new Map<string, (data: unknown) => void>());
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, cb: (data: unknown) => void) => socketHandlers.set(event, cb),
    off: (event: string) => socketHandlers.delete(event),
  }),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
}));

const api = vi.hoisted(() => ({
  listInstances: vi.fn(),
  getInstance: vi.fn(),
  listScripts: vi.fn(),
  readScript: vi.fn(),
  createInstance: vi.fn(),
  dryRun: vi.fn(),
  releaseRestoreFailure: vi.fn(),
  createScript: vi.fn(),
  deleteScript: vi.fn(),
  updateScript: vi.fn(),
  deleteInstance: vi.fn(),
}));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: api }));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

// StoryRunLauncher's catalog read (2회차 #6 tests drive the generate flow).
const bmadApi = vi.hoisted(() => ({ getStoryCatalog: vi.fn() }));
vi.mock('../../services/api/bmadStatus', () => ({ bmadStatusApi: bmadApi }));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="codemirror" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

import { ProjectRunnerPage } from '../ProjectRunnerPage';
import { useScriptRunnerStore } from '../../stores/scriptRunnerStore';
import { useProjectStore } from '../../stores/projectStore';

function project(methodology: Methodology): ProjectInfo {
  return {
    projectSlug: 'proj', originalPath: '/work/proj', sessionCount: 0,
    lastModified: '2026-10-04T00:00:00Z', methodology, isBmadProject: methodology === 'bmad',
  };
}

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  instanceId: id,
  scriptName: null,
  displayName: `ad-hoc #${id}`,
  createdAt: '2026-09-27T00:00:00Z',
  state: 'completed',
  ...extra,
});

function listResponse(partial: Partial<RunnerInstanceListResponse> = {}): RunnerInstanceListResponse {
  return { instances: [], restoreFailures: [], isolation: { available: true }, ...partial } as RunnerInstanceListResponse;
}

const SCRIPTS: RunnerScriptEntry[] = [
  {
    name: 'greet',
    size: 10,
    mtime: 'm',
    params: {
      who: { type: 'string', required: true, description: '인사할 대상' },
      n: { type: 'number', default: 3 },
      loud: { type: 'boolean' },
      extra: { type: 'json' },
    },
  },
  { name: 'broken', size: 5, mtime: 'm', paramsError: '@hammoc-params is not valid JSON' },
];

/** Edit and delete live inside the shown read-only source — open it first
 * (the action row is only Run / Dry run / View source) and wait for the read. */
async function showSource() {
  fireEvent.click(screen.getByRole('button', { name: '소스 보기' }));
  await screen.findByTestId('runner-script-edit');
  return screen.getByTestId('runner-script-source');
}

function renderHub() {
  return render(
    <MemoryRouter initialEntries={['/project/proj/runner']}>
      <Routes>
        <Route path="/project/:projectSlug/runner" element={<ProjectRunnerPage />} />
        <Route path="/project/:projectSlug/runner/:instanceId" element={<div data-testid="detail-route" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProjectRunnerPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
    useProjectStore.setState({ projects: [project('none')] });
    api.listScripts.mockResolvedValue({ scripts: SCRIPTS });
    bmadApi.getStoryCatalog.mockResolvedValue({ stories: [] });
  });

  it('shows the empty state with no instances', async () => {
    api.listInstances.mockResolvedValue(listResponse());
    renderHub();
    expect(await screen.findByTestId('runner-instances-empty')).toBeInTheDocument();
  });

  it.each(['none', 'grovespec', 'weavedoc'] as const)('does not request a BMad catalog for %s projects', async (methodology) => {
    useProjectStore.setState({ projects: [project(methodology)] });
    api.listInstances.mockResolvedValue(listResponse());
    renderHub();
    fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
    expect(await screen.findByTestId('runner-adhoc-editor')).toBeInTheDocument();
    expect(bmadApi.getStoryCatalog).not.toHaveBeenCalled();
    expect(screen.queryByTestId('runner-story-launcher')).not.toBeInTheDocument();
  });

  it('waits for the current project methodology before loading its catalog', async () => {
    useProjectStore.setState({ projects: [{ ...project('bmad'), projectSlug: 'other-project' }] });
    api.listInstances.mockResolvedValue(listResponse());
    bmadApi.getStoryCatalog.mockResolvedValue({ stories: [{ storyNum: '1.1', title: 'first' }] });
    renderHub();
    fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
    await screen.findByTestId('runner-adhoc-editor');
    expect(bmadApi.getStoryCatalog).not.toHaveBeenCalled();
    act(() => useProjectStore.setState({ projects: [project('bmad')] }));
    expect(await screen.findByTestId('runner-story-launcher')).toBeInTheDocument();
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledTimes(1);
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledWith('proj');
  });

  it('reacts to methodology changes without losing the draft or reusing stale catalog state', async () => {
    api.listInstances.mockResolvedValue(listResponse());
    bmadApi.getStoryCatalog.mockResolvedValue({ stories: [{ storyNum: '1.1', title: 'first' }] });
    renderHub();
    fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
    const editor = within(await screen.findByTestId('runner-adhoc-editor')).getByTestId('codemirror');
    fireEvent.change(editor, { target: { value: 'return "keep my draft";' } });
    act(() => useProjectStore.setState({ projects: [project('bmad')] }));
    fireEvent.click(await screen.findByText('스토리 일괄 실행 코드 만들기'));
    fireEvent.change(screen.getByTestId('story-launcher-script'), { target: { value: 'greet' } });
    fireEvent.click(within(screen.getByTestId('story-launcher-stories')).getByRole('checkbox'));
    expect(screen.getByTestId('story-launcher-generate')).toBeEnabled();

    act(() => useProjectStore.setState({ projects: [project('none')] }));
    expect(screen.queryByTestId('runner-story-launcher')).not.toBeInTheDocument();
    expect(editor).toHaveValue('return "keep my draft";');
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledTimes(1);

    bmadApi.getStoryCatalog.mockResolvedValue({ stories: [{ storyNum: '2.1', title: 'fresh' }] });
    act(() => useProjectStore.setState({ projects: [project('bmad')] }));
    fireEvent.click(await screen.findByText('스토리 일괄 실행 코드 만들기'));
    expect(screen.getByTestId('story-launcher-stories')).toHaveTextContent('2.1');
    expect(screen.getByTestId('story-launcher-stories')).not.toHaveTextContent('1.1');
    expect(screen.getByTestId('story-launcher-generate')).toBeDisabled();
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledTimes(2);
    expect(editor).toHaveValue('return "keep my draft";');
    expect(api.createInstance).not.toHaveBeenCalled();
  });

  it('ignores a pending catalog response after BMad is disabled', async () => {
    useProjectStore.setState({ projects: [project('bmad')] });
    api.listInstances.mockResolvedValue(listResponse());
    let resolveCatalog!: (value: { stories: { storyNum: string; title: string }[] }) => void;
    bmadApi.getStoryCatalog.mockReturnValueOnce(new Promise((resolve) => { resolveCatalog = resolve; }));
    renderHub();
    fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledTimes(1);
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledWith('proj');
    act(() => useProjectStore.setState({ projects: [project('none')] }));
    await act(async () => resolveCatalog({ stories: [{ storyNum: '1.1', title: 'stale' }] }));
    expect(screen.queryByTestId('runner-story-launcher')).not.toBeInTheDocument();
    expect(screen.getByTestId('runner-adhoc-editor')).toBeInTheDocument();
    expect(bmadApi.getStoryCatalog).toHaveBeenCalledTimes(1);
  });

  it('lists roots with their state and folds children under the root', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('r1', { state: 'error-paused', stateReason: 'boom' }),
          row('c1', { parentInstanceId: 'r1', rootInstanceId: 'r1', depth: 1, displayName: 'kid #1', state: 'paused' }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('확인이 필요해요')).toBeInTheDocument();
    expect(within(rows[0]).getByText('boom')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '하위 인스턴스 1개 펼치기' }));
    expect(screen.getAllByTestId('runner-instance-row')).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId('runner-instance-row')[1]);
    expect(await screen.findByTestId('detail-route')).toBeInTheDocument();
  });

  // RU-15.2 v2 #24: a reason Hammoc defined leads with the user's-language line; the server's text follows.
  it("a row's engine-error reason reads in the user's language, the server text after it", async () => {
    const raw = 'SCRIPT_RUNNER_ENGINE_ERROR: spawned turn ended in an API error: Invalid API key';
    api.listInstances.mockResolvedValue(
      listResponse({ instances: [row('r1', { state: 'error-paused', stateReason: raw })] as RunnerInstanceListResponse['instances'] }),
    );
    renderHub();
    const [first] = await screen.findAllByTestId('runner-instance-row');
    const line = within(first).getByText(`엔진이 오류로 답하지 못했어요. — ${raw}`);
    expect(line).toHaveAttribute('title', `엔진이 오류로 답하지 못했어요. — ${raw}`);
  });

  it('says when a usage-limit stop resumes by itself (Story 55.4)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('r1', { state: 'error-paused', autoResume: { scheduleId: 's1', fireAt: Date.now() + 3_600_000 } }),
          row('r2', { state: 'error-paused' }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    const booked = rows.find((r) => r.getAttribute('data-instance-id') === 'r1')!;
    expect(within(booked).getByTestId('runner-auto-resume-note')).toHaveTextContent('자동 재개 예정');
    const plain = rows.find((r) => r.getAttribute('data-instance-id') === 'r2')!;
    expect(within(plain).queryByTestId('runner-auto-resume-note')).not.toBeInTheDocument();
  });

  it('says when a run waits for disk space, and on which drive (2026-10-11)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('r1', { state: 'running', waitingForDisk: [{ mount: 'D:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 }] }),
          row('r2', { state: 'running' }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    const waiting = rows.find((r) => r.getAttribute('data-instance-id') === 'r1')!;
    expect(within(waiting).getByTestId('runner-waiting-for-disk-note')).toHaveTextContent('디스크 공간 대기 (D:)');
    const plain = rows.find((r) => r.getAttribute('data-instance-id') === 'r2')!;
    expect(within(plain).queryByTestId('runner-waiting-for-disk-note')).not.toBeInTheDocument();
  });

  it('says when a run waits for a turn slot, with the cap (RU-14.1 v2 #13)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('r1', { state: 'running', waitingForTurnSlot: { cap: 8 } }),
          row('r2', { state: 'running' }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    const waiting = within(rows.find((r) => r.getAttribute('data-instance-id') === 'r1')!).getByTestId('runner-waiting-for-turn-slot-note');
    expect(waiting).toHaveTextContent('러너 턴 자리를 기다리는 중 (동시 실행 상한 8) · 자리가 나면 알아서 이어서 진행');
    expect(waiting).toHaveAttribute('title', expect.stringContaining('러너 턴 8개가 모두 쓰이고 있어서'));
    const plain = rows.find((r) => r.getAttribute('data-instance-id') === 'r2')!;
    expect(within(plain).queryByTestId('runner-waiting-for-turn-slot-note')).not.toBeInTheDocument();
  });

  it('names each drive with its own threshold when the waiting volumes differ (RU-13.3 v2 verify2 신규-1)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('r1', {
            state: 'running',
            waitingForDisk: [
              { mount: '/mnt/small', freeBytes: 200 * 1024 ** 2, criticalBytes: 256 * 1024 ** 2 },
              { mount: '/', freeBytes: 300 * 1024 ** 2, criticalBytes: 512 * 1024 ** 2 },
            ],
          }),
          row('r2', {
            state: 'running',
            waitingForDisk: [
              { mount: 'D:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 },
              { mount: 'E:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 },
            ],
          }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    const mixed = within(rows.find((r) => r.getAttribute('data-instance-id') === 'r1')!).getByTestId('runner-waiting-for-disk-note');
    expect(mixed).toHaveAttribute('title', expect.stringContaining('/mnt/small < 256 MB, / < 512 MB'));
    const shared = within(rows.find((r) => r.getAttribute('data-instance-id') === 'r2')!).getByTestId('runner-waiting-for-disk-note');
    expect(shared).toHaveAttribute('title', expect.stringContaining('D:, E:의 남은 공간이 512 MB보다 적어서'));
  });

  it('a row an interjection holds says why — stopping, stopped, or with no cause known (Story 59.3)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('r1', { state: 'running', interjectionHeld: true, interjection: { sessionId: 's1', by: 'person', via: 'direct', sessionTitle: '설계 검토' } }),
          row('r2', { state: 'paused', interjectionHeld: true, interjection: { sessionId: 's2', by: 'agent', via: 'queued', callerSessionId: 'c', callerTitle: '총괄' } }),
          row('r3', { state: 'error-paused', interjectionHeld: true }),
          row('r4', { state: 'paused' }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    const note = (id: string) => within(rows.find((r) => r.getAttribute('data-instance-id') === id)!).queryByTestId('runner-interjection-note');
    expect(note('r1')).toHaveTextContent("이 단계가 끝나면 멈춰요 — '설계 검토' 대화에 보낸 메시지");
    expect(note('r2')).toHaveTextContent("끼어들기로 멈춤 — '총괄' 대화의 AI가 보낸 메시지");
    expect(note('r3')).toHaveTextContent('끼어들기로 멈춤 — 대화에 들어온 메시지');
    expect(note('r4')).not.toBeInTheDocument();
  });

  it('shows the latest log line of a row, and none when the instance has not logged', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [row('r1', { lastLog: 'story 2/5: 55.4' }), row('r2', { state: 'completed' })] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const rows = await screen.findAllByTestId('runner-instance-row');
    const withLog = rows.find((r) => r.getAttribute('data-instance-id') === 'r1')!;
    expect(within(withLog).getByTestId('runner-instance-last-log')).toHaveTextContent('story 2/5: 55.4');
    const silent = rows.find((r) => r.getAttribute('data-instance-id') === 'r2')!;
    expect(within(silent).queryByTestId('runner-instance-last-log')).not.toBeInTheDocument();
  });

  it('separates in-progress trees from ended ones; only ended roots can be deleted', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('run', { state: 'running' }),
          row('held', { state: 'paused' }),
          row('done', { state: 'completed' }),
          row('gone', { state: 'aborted' }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    renderHub();
    const active = await screen.findByTestId('runner-group-active');
    const ended = screen.getByTestId('runner-group-ended');
    const ids = (el: HTMLElement) =>
      within(el).getAllByTestId('runner-instance-row').map((r) => r.getAttribute('data-instance-id')).sort();
    expect(ids(active)).toEqual(['held', 'run']);
    expect(ids(ended)).toEqual(['done', 'gone']);
    expect(within(active).getByText('진행 중 (2)')).toBeInTheDocument();
    expect(within(ended).getByText('종료됨 (2)')).toBeInTheDocument();
    expect(within(active).queryByTestId('runner-instance-delete')).not.toBeInTheDocument();
    expect(within(ended).getAllByTestId('runner-instance-delete')).toHaveLength(2);
  });

  it('deletes one ended run after confirmation, and every ended run at once', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({ instances: [row('done'), row('gone', { state: 'aborted' }), row('run', { state: 'running' })] as RunnerInstanceListResponse['instances'] }),
    );
    api.deleteInstance.mockResolvedValue({ success: true });
    renderHub();
    await screen.findByTestId('runner-group-ended');
    fireEvent.click(screen.getByRole('button', { name: 'ad-hoc #done 삭제' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(api.deleteInstance).toHaveBeenCalledWith('proj', 'done'));
    expect(toast.success).toHaveBeenCalledWith('실행 기록을 삭제했습니다.');

    api.deleteInstance.mockClear();
    const { ApiError } = await import('../../services/api/client');
    api.deleteInstance
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new ApiError(409, 'SCRIPT_RUNNER_INVALID_STATE', 'held'));
    fireEvent.click(screen.getByTestId('runner-delete-ended'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(api.deleteInstance).toHaveBeenCalledTimes(2));
    expect(api.deleteInstance.mock.calls.map((c) => c[1]).sort()).toEqual(['done', 'gone']);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('1건은 아직 세션을 잡고 있거나 하위 인스턴스가 끝나지 않아 삭제하지 못했습니다.'),
    );
  });

  it('leaves the runs the server keeps out of the bulk delete, its count and the row delete (RU-15.2 v2 #19)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [
          row('done'),
          row('gone', { state: 'aborted' }),
          row('kept', { deleteBlocked: true }),
        ] as RunnerInstanceListResponse['instances'],
      }),
    );
    api.deleteInstance.mockResolvedValue({ success: true });
    renderHub();
    const ended = await screen.findByTestId('runner-group-ended');
    const rows = within(ended).getAllByTestId('runner-instance-row');
    const kept = rows.find((r) => r.getAttribute('data-instance-id') === 'kept')!;
    expect(within(kept).getByTestId('runner-instance-delete-blocked')).toHaveTextContent('지금은 삭제할 수 없습니다');
    expect(screen.queryByRole('button', { name: 'ad-hoc #kept 삭제' })).not.toBeInTheDocument();
    expect(within(ended).getAllByTestId('runner-instance-delete')).toHaveLength(2);

    fireEvent.click(screen.getByTestId('runner-delete-ended'));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('종료된 실행 2건의 기록을 모두 삭제할까요?');
    expect(dialog).toHaveTextContent('끝나지 않은 1건은 건너뜁니다.');
    fireEvent.click(within(dialog).getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('종료된 실행 기록을 모두 삭제했습니다.'));
    expect(api.deleteInstance.mock.calls.map((c) => c[1]).sort()).toEqual(['done', 'gone']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a bulk delete that fails on the wire is not reported as a held run (RU-15.2 v2 #19)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({ instances: [row('done'), row('gone', { state: 'aborted' })] as RunnerInstanceListResponse['instances'] }),
    );
    api.deleteInstance.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderHub();
    await screen.findByTestId('runner-group-ended');
    fireEvent.click(screen.getByTestId('runner-delete-ended'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('1건은 요청이 실패해 삭제하지 못했습니다. 다시 시도해 주세요.'),
    );
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('세션을 잡고'));
  });

  it('a bulk delete the server did not answer (a proxy 502 page) is one failed-request toast, not one per row (RU-15.2 v2 verify16 C)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        instances: [row('done'), row('gone', { state: 'aborted' }), row('old', { state: 'aborted' })] as RunnerInstanceListResponse['instances'],
      }),
    );
    const { ApiError, requestFailedMessage } = await import('../../services/api/client');
    const bad = (id: string) =>
      new ApiError(502, 'UNKNOWN_ERROR', requestFailedMessage(502, 'Bad Gateway', `/api/projects/proj/runner/instances/${id}`));
    api.deleteInstance
      .mockRejectedValueOnce(bad('done'))
      .mockRejectedValueOnce(bad('gone'))
      .mockRejectedValueOnce(bad('old'));
    renderHub();
    await screen.findByTestId('runner-group-ended');
    fireEvent.click(screen.getByTestId('runner-delete-ended'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('3건은 요청이 실패해 삭제하지 못했습니다. 다시 시도해 주세요.'),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('/api/'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a bulk delete refused for the same reason with a message naming each run is told once (RU-15.2 v2 verify16 C)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({ instances: [row('done'), row('gone', { state: 'aborted' })] as RunnerInstanceListResponse['instances'] }),
    );
    const { ApiError } = await import('../../services/api/client');
    api.deleteInstance
      .mockRejectedValueOnce(new ApiError(404, 'INSTANCE_NOT_FOUND', '실행 done 를 찾을 수 없습니다'))
      .mockRejectedValueOnce(new ApiError(404, 'INSTANCE_NOT_FOUND', '실행 gone 를 찾을 수 없습니다'));
    renderHub();
    await screen.findByTestId('runner-group-ended');
    fireEvent.click(screen.getByTestId('runner-delete-ended'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(api.deleteInstance).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('를 찾을 수 없습니다'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a bulk delete refused because the project is moving says so, not that the runs are held (RU-15.2 v2 verify15 #19)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({ instances: [row('done'), row('gone', { state: 'aborted' })] as RunnerInstanceListResponse['instances'] }),
    );
    const moving = '프로젝트를 옮기는 중입니다. 끝난 뒤 다시 시도해 주세요.';
    const { ApiError } = await import('../../services/api/client');
    api.deleteInstance
      .mockRejectedValueOnce(new ApiError(409, 'PROJECT_RELOCATING', moving))
      .mockRejectedValueOnce(new ApiError(409, 'PROJECT_RELOCATING', moving));
    renderHub();
    await screen.findByTestId('runner-group-ended');
    fireEvent.click(screen.getByTestId('runner-delete-ended'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(moving));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('세션을 잡고'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('hides the bulk delete when every ended run is one the server keeps (RU-15.2 v2 #19)', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({ instances: [row('kept', { deleteBlocked: true })] as RunnerInstanceListResponse['instances'] }),
    );
    renderHub();
    await screen.findByTestId('runner-group-ended');
    expect(screen.queryByTestId('runner-delete-ended')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-instance-delete')).not.toBeInTheDocument();
  });

  it('releases a restore failure after confirmation; the table row has no release button', async () => {
    api.listInstances.mockResolvedValue(
      listResponse({
        restoreFailures: [
          { instanceId: 'bad-1', reason: 'unreadable meta.json', sessionIds: ['s1', 's2'] },
          { instanceId: '(session-locks)', reason: 'session locks not restored' },
        ],
      }),
    );
    api.releaseRestoreFailure.mockResolvedValue({ releasedSessionIds: ['s1', 's2'] });
    renderHub();
    const rows = await screen.findAllByTestId('runner-restore-failure-row');
    expect(within(rows[1]).queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(within(rows[0]).getByRole('button', { name: '잠금 해제' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '잠금 해제' }));
    await waitFor(() => expect(api.releaseRestoreFailure).toHaveBeenCalledWith('proj', 'bad-1'));
    expect(toast.success).toHaveBeenCalledWith('세션 2개의 잠금을 풀었습니다.');
  });

  it('generates the invocation form from the declaration and runs with typed args', async () => {
    api.listInstances.mockResolvedValue(listResponse());
    api.createInstance.mockResolvedValue({ instance: row('new', { displayName: 'greet #1', state: 'running' }) });
    renderHub();
    fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
    const form = screen.getByTestId('runner-invocation-form');
    expect(within(form).getByLabelText(/who/)).toHaveValue('');
    expect(within(form).getByText('필수')).toBeInTheDocument();
    expect(within(form).getByLabelText(/^n/)).toHaveValue(3);
    expect(within(form).getByLabelText(/loud/)).not.toBeChecked();
    expect(within(form).getByText('인사할 대상')).toBeInTheDocument();
    const run = screen.getByRole('button', { name: '실행' });
    expect(run).toBeDisabled();
    // Untouched: marked required, not reported as a mistake; leaving it empty does.
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.blur(within(form).getByLabelText(/who/));
    expect(within(form).getByRole('alert')).toHaveTextContent('값을 입력해야 합니다.');
    expect(within(form).getByLabelText(/who/)).toHaveAttribute('aria-invalid', 'true');

    fireEvent.change(within(form).getByLabelText(/who/), { target: { value: 'kim' } });
    fireEvent.change(within(form).getByLabelText(/extra/), { target: { value: '{"a":1}' } });
    fireEvent.click(within(form).getByLabelText(/loud/));
    expect(run).not.toBeDisabled();
    fireEvent.click(run);
    await waitFor(() =>
      expect(api.createInstance).toHaveBeenCalledWith('proj', { scriptName: 'greet', args: { who: 'kim', n: 3, loud: true, extra: { a: 1 } } }),
    );
    expect(await screen.findByTestId('detail-route')).toBeInTheDocument();
  });

  it('a script row counts its parameters only when it has some; a parameterless script shows no form and only run / dry run / view source', async () => {
    api.listInstances.mockResolvedValue(listResponse());
    api.listScripts.mockResolvedValue({ scripts: [...SCRIPTS, { name: 'plain', size: 3, mtime: 'm', params: {} }] });
    api.readScript.mockResolvedValue({ name: 'plain', source: 'return 1;', mtime: 'm1', params: {} });
    renderHub();
    expect(await screen.findByRole('option', { name: /greet/ })).toHaveTextContent('파라미터 4개');
    const plain = screen.getByRole('option', { name: /plain/ });
    expect(plain).not.toHaveTextContent('파라미터');
    fireEvent.click(plain);
    expect(screen.queryByTestId('runner-invocation-form')).not.toBeInTheDocument();
    expect(screen.queryByText('이 스크립트는 파라미터가 없습니다.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '실행' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '드라이런' })).toBeEnabled();
    // Managing the file is not in the run row — it appears with the source.
    expect(screen.queryByTestId('runner-script-edit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-script-delete')).not.toBeInTheDocument();
    const source = await showSource();
    expect(within(source).getByTestId('runner-script-edit')).toHaveTextContent('편집');
    expect(within(source).getByTestId('runner-script-delete')).toHaveTextContent('삭제');
    fireEvent.click(screen.getByRole('button', { name: '소스 숨기기' }));
    expect(screen.queryByTestId('runner-script-source')).not.toBeInTheDocument();
  });

  it('instance times are relative, with the full date on hover', async () => {
    const createdAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    api.listInstances.mockResolvedValue(listResponse({ instances: [row('r1', { createdAt })] as RunnerInstanceListResponse['instances'] }));
    renderHub();
    const [listed] = await screen.findAllByTestId('runner-instance-row');
    const time = listed.querySelector('time')!;
    expect(time).toHaveTextContent('5분 전');
    expect(time).toHaveAttribute('dateTime', createdAt);
    expect(time).toHaveAttribute('title', new Date(createdAt).toLocaleString());
  });

  it('a malformed declaration falls back to a raw JSON-arguments box and still runs', async () => {
    api.listInstances.mockResolvedValue(listResponse());
    api.createInstance.mockResolvedValue({ instance: row('b', { displayName: 'broken #1', state: 'running' }) });
    renderHub();
    fireEvent.click(await screen.findByRole('option', { name: /broken/ }));
    const form = screen.getByTestId('runner-invocation-form');
    expect(form).toHaveAttribute('data-fallback', 'true');
    fireEvent.change(within(form).getByLabelText('인자 (JSON, 선택 사항)'), { target: { value: '{"x":' } });
    expect(screen.getByRole('button', { name: '실행' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('인자 (JSON, 선택 사항)'), { target: { value: '{"x":1}' } });
    fireEvent.click(screen.getByRole('button', { name: '실행' }));
    await waitFor(() => expect(api.createInstance).toHaveBeenCalledWith('proj', { scriptName: 'broken', args: { x: 1 } }));
  });

  it('runs and dry-runs ad-hoc source; the dry-run result renders its tree', async () => {
    api.listInstances.mockResolvedValue(listResponse());
    api.dryRun.mockResolvedValue({
      outcome: { status: 'completed', value: 'r(hi)#1' },
      trace: [{ kind: 'call', order: 0, path: 'main', seq: 0, prompt: 'hi', status: 'completed', response: 'r(hi)#1', resends: 0 }],
    });
    api.createInstance.mockResolvedValue({ instance: row('adhoc', { state: 'running' }) });
    renderHub();
    fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
    fireEvent.change(await screen.findByTestId('codemirror'), { target: { value: `return await (await api.session()).prompt('hi');` } });
    fireEvent.click(screen.getByRole('button', { name: '드라이런' }));
    const result = await screen.findByTestId('runner-dry-run-result');
    expect(within(result).getByText('hi')).toBeInTheDocument();
    expect(api.dryRun).toHaveBeenCalledWith('proj', { source: `return await (await api.session()).prompt('hi');` });

    fireEvent.click(screen.getByRole('button', { name: '실행' }));
    await waitFor(() => expect(api.createInstance).toHaveBeenCalledWith('proj', { source: `return await (await api.session()).prompt('hi');` }));
  });

  it('isolation unavailable: banner with the reason, run / dry run disabled (AC8)', async () => {
    api.listInstances.mockResolvedValue(listResponse({ isolation: { available: false, reason: 'load isolated-vm failed' } }));
    renderHub();
    const banner = await screen.findByTestId('runner-isolation-banner');
    expect(banner).toHaveTextContent('이 서버에서는 스크립트를 실행할 수 없습니다');
    expect(banner).toHaveTextContent('load isolated-vm failed');
    fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
    expect(screen.getByRole('button', { name: '실행' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '드라이런' })).toBeDisabled();
  });

  it('a create refused as ISOLATION_UNAVAILABLE toasts the isolation headline (AC8 race)', async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockResolvedValue(listResponse());
    api.createInstance.mockRejectedValue(new ApiError(400, 'SCRIPT_RUNNER_ISOLATION_UNAVAILABLE', '이 서버에서는 스크립트 실행을 지원하지 않습니다: x'));
    renderHub();
    fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
    fireEvent.change(await screen.findByTestId('codemirror'), { target: { value: 'return 1;' } });
    fireEvent.click(screen.getByRole('button', { name: '실행' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('이 서버에서는 스크립트를 실행할 수 없습니다', {
        description: '이 서버에서는 스크립트 실행을 지원하지 않습니다: x',
      }),
    );
  });

  describe('Story 54.5', () => {
    beforeEach(() => {
      api.listInstances.mockResolvedValue(listResponse());
      api.readScript.mockResolvedValue({ name: 'greet', source: 'return api.args;', mtime: 'm1', version: 'v1', params: {} });
    });

    const openEditor = async () => {
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      return within(source).getByTestId('codemirror');
    };

    it('a saved-script dry run carries the form arguments; the hint says so', async () => {
      api.dryRun.mockResolvedValue({ outcome: { status: 'completed', value: 1 }, trace: [] });
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      fireEvent.change(within(screen.getByTestId('runner-invocation-form')).getByLabelText(/who/), { target: { value: 'kim' } });
      // The hint is the dry-run button's own title now — no standing paragraph.
      const hint = '세션을 쓰지 않고, 입력한 인자와 가짜 응답으로 실행 흐름을 미리 확인합니다.';
      expect(screen.getByRole('button', { name: '드라이런' })).toHaveAttribute('title', hint);
      expect(screen.queryByText(hint)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '드라이런' }));
      await waitFor(() => expect(api.dryRun).toHaveBeenCalledWith('proj', { scriptName: 'greet', args: { who: 'kim', n: 3, loud: false } }));
    });

    it('ad-hoc arguments that are not a JSON object block run and dry run with an inline error', async () => {
      api.dryRun.mockResolvedValue({ outcome: { status: 'completed', value: 1 }, trace: [] });
      renderHub();
      fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
      fireEvent.change(await screen.findByTestId('codemirror'), { target: { value: 'return api.args;' } });
      const argsBox = screen.getByLabelText('인자 (JSON, 선택 사항)');
      fireEvent.change(argsBox, { target: { value: '[1, 2]' } });
      expect(screen.getByRole('alert')).toHaveTextContent('인자는 JSON 객체여야 합니다');
      expect(screen.getByRole('button', { name: '실행' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '드라이런' })).toBeDisabled();
      fireEvent.change(argsBox, { target: { value: '{"a":1}' } });
      fireEvent.click(screen.getByRole('button', { name: '드라이런' }));
      await waitFor(() => expect(api.dryRun).toHaveBeenCalledWith('proj', { source: 'return api.args;', args: { a: 1 } }));
    });

    it('edit → save sends the read mtime and content version and refreshes the library', async () => {
      api.updateScript.mockResolvedValue({ mtime: 'm2', version: 'v2' });
      renderHub();
      const editor = await openEditor();
      expect(editor).toHaveValue('return api.args;');
      expect(screen.getByTestId('runner-script-save')).toBeDisabled();
      fireEvent.change(editor, { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      // RU-15.1 v2 #3: the version refuses a write that kept the mtime (coarse-mtime volumes).
      await waitFor(() =>
        expect(api.updateScript).toHaveBeenCalledWith('proj', 'greet', 'return 2;', expect.objectContaining({ mtime: 'm1', version: 'v1' })),
      );
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('greet을(를) 저장했습니다.'));
      expect(api.listScripts.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId('runner-script-save')).not.toBeInTheDocument();
    });

    it('a stale write offers reload-latest or overwrite (retry with the current mtime)', async () => {
      const { ApiError } = await import('../../services/api/client');
      api.updateScript
        .mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'm9', currentVersion: 'v9' }))
        .mockResolvedValueOnce({ mtime: 'm10', version: 'v10' });
      renderHub();
      fireEvent.change(await openEditor(), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      const stale = await screen.findByTestId('runner-script-stale');
      expect(stale).toHaveTextContent('다른 곳에서 먼저 바뀌었습니다');
      expect(within(stale).getByRole('button', { name: '최신본 불러오기 (내 편집 버림)' })).toBeInTheDocument();
      fireEvent.click(within(stale).getByRole('button', { name: '내 편집으로 덮어쓰기' }));
      await waitFor(() =>
        expect(api.updateScript).toHaveBeenLastCalledWith('proj', 'greet', 'return 2;', expect.objectContaining({ mtime: 'm9', version: 'v9' })),
      );
    });

    it('reload-latest discards the edit and shows the latest file', async () => {
      const { ApiError } = await import('../../services/api/client');
      api.updateScript.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'm9' }));
      renderHub();
      fireEvent.change(await openEditor(), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      const stale = await screen.findByTestId('runner-script-stale');
      api.readScript.mockResolvedValueOnce({ name: 'greet', source: 'return "theirs";', mtime: 'm9', params: {} });
      fireEvent.click(within(stale).getByRole('button', { name: '최신본 불러오기 (내 편집 버림)' }));
      await waitFor(() => expect(within(screen.getByTestId('runner-script-source')).getByTestId('codemirror')).toHaveValue('return "theirs";'));
      expect(screen.queryByTestId('runner-script-save')).not.toBeInTheDocument();
    });

    it('a deleted file leads to save-as-new', async () => {
      const { ApiError } = await import('../../services/api/client');
      api.updateScript.mockRejectedValueOnce(new ApiError(404, 'HARNESS_FILE_NOT_FOUND', 'gone'));
      api.createScript.mockResolvedValue({ mtime: 'n1' });
      renderHub();
      fireEvent.change(await openEditor(), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      const missing = await screen.findByTestId('runner-script-missing');
      fireEvent.change(within(missing).getByLabelText('스크립트 이름'), { target: { value: 'greet2' } });
      fireEvent.click(within(missing).getByRole('button', { name: '새 이름으로 저장' }));
      await waitFor(() => expect(api.createScript).toHaveBeenCalledWith('proj', 'greet2', 'return 2;'));
    });

    it('leaving an unsaved edit (another script, the other tab) asks first', async () => {
      renderHub();
      fireEvent.change(await openEditor(), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByRole('option', { name: /broken/ }));
      const dialog = await screen.findByRole('dialog', { name: '변경을 버릴까요?' });
      fireEvent.click(within(dialog).getByRole('button', { name: '취소' }));
      expect(screen.getByRole('option', { name: /greet/ })).toHaveAttribute('aria-selected', 'true');

      fireEvent.click(screen.getByRole('tab', { name: '직접 작성' }));
      const tabDialog = await screen.findByRole('dialog', { name: '변경을 버릴까요?' });
      fireEvent.click(within(tabDialog).getByRole('button', { name: '버리기' }));
      expect(screen.getByRole('tab', { name: '직접 작성' })).toHaveAttribute('aria-selected', 'true');
    });
  });

  describe('RU-15 remediation', () => {
    beforeEach(() => {
      api.listInstances.mockResolvedValue(listResponse());
      api.readScript.mockResolvedValue({ name: 'greet', source: 'return 1;', mtime: 'm1', params: {} });
    });

    it('#1: the ad-hoc draft survives a tab switch', async () => {
      renderHub();
      fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
      fireEvent.change(await screen.findByTestId('codemirror'), { target: { value: 'return 1;' } });
      fireEvent.change(screen.getByLabelText('인자 (JSON, 선택 사항)'), { target: { value: '{"a":1}' } });
      fireEvent.click(screen.getByRole('tab', { name: '저장 스크립트' }));
      expect(await screen.findByTestId('runner-script-list')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: '직접 작성' }));
      expect(await screen.findByTestId('codemirror')).toHaveValue('return 1;');
      expect(screen.getByLabelText('인자 (JSON, 선택 사항)')).toHaveValue('{"a":1}');
    });

    it('the launch tabs follow the arrow keys, and a phone can jump to the launch panel', async () => {
      renderHub();
      const saved = await screen.findByRole('tab', { name: '저장 스크립트' });
      expect(saved).toHaveAttribute('tabindex', '0');
      expect(screen.getByRole('tab', { name: '직접 작성' })).toHaveAttribute('tabindex', '-1');
      fireEvent.keyDown(saved, { key: 'ArrowRight' });
      const adhoc = screen.getByRole('tab', { name: '직접 작성' });
      expect(adhoc).toHaveAttribute('aria-selected', 'true');
      expect(adhoc).toHaveFocus();
      expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', adhoc.id);
      expect(screen.getByTestId('runner-jump-launch')).toHaveTextContent('새로 실행');
    });

    it('#8: run and dry run are locked while a saved-script edit is unsaved', async () => {
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      const form = screen.getByTestId('runner-invocation-form');
      fireEvent.change(within(form).getByLabelText(/who/), { target: { value: 'kim' } });
      const run = screen.getByRole('button', { name: '실행' });
      expect(run).not.toBeDisabled();
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      fireEvent.change(within(source).getByTestId('codemirror'), { target: { value: 'return 2;' } });
      expect(run).toBeDisabled();
      expect(run).toHaveAttribute('title', '저장하지 않은 편집이 있습니다. 저장하거나 취소한 뒤 실행하세요.');
      // The reason is on screen too — a tooltip never reaches a phone.
      expect(screen.getByTestId('runner-save-before-run')).toHaveTextContent('저장하지 않은 편집이 있습니다.');
      expect(screen.getByRole('button', { name: '드라이런' })).toBeDisabled();
      // discard the edit — both unlock again
      fireEvent.click(screen.getByRole('button', { name: '취소' }));
      const dialog = await screen.findByRole('dialog', { name: '변경을 버릴까요?' });
      fireEvent.click(within(dialog).getByRole('button', { name: '버리기' }));
      expect(run).not.toBeDisabled();
      expect(screen.getByRole('button', { name: '드라이런' })).not.toBeDisabled();
    });

    it('#6: a late read response for the previous script never fills the new selection', async () => {
      let resolveRead!: (v: unknown) => void;
      api.readScript.mockReturnValueOnce(
        new Promise((r) => {
          resolveRead = r;
        }),
      );
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      // The source read (now started by "view source") is still in flight…
      fireEvent.click(screen.getByRole('button', { name: '소스 보기' }));
      fireEvent.click(screen.getByRole('option', { name: /broken/ }));
      resolveRead({ name: 'greet', source: 'return "greet";', mtime: 'm1', params: {} });
      await waitFor(() => expect(screen.getByRole('option', { name: /broken/ })).toHaveAttribute('aria-selected', 'true'));
      expect(screen.queryByTestId('runner-script-source')).not.toBeInTheDocument();
    });

    it('#7: typing during an in-flight save stays open, dirty against the new baseline', async () => {
      let resolveSave!: (v: unknown) => void;
      api.updateScript.mockReturnValueOnce(
        new Promise((r) => {
          resolveSave = r;
        }),
      );
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      const editor = within(source).getByTestId('codemirror');
      fireEvent.change(editor, { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      fireEvent.change(editor, { target: { value: 'return 22;' } });
      resolveSave({ mtime: 'm2' });
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      // the write carried the buffer as of the click…
      expect(api.updateScript).toHaveBeenCalledWith('proj', 'greet', 'return 2;', expect.objectContaining({ mtime: 'm1' }));
      // …and the newer buffer is still open and saveable, not discarded
      expect(within(screen.getByTestId('runner-script-source')).getByTestId('codemirror')).toHaveValue('return 22;');
      await waitFor(() => expect(screen.getByTestId('runner-script-save')).toBeEnabled());
    });

    it('2nd pass #1: the ad-hoc draft survives a full page unmount (store-owned)', async () => {
      const first = renderHub();
      fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
      fireEvent.change(await screen.findByTestId('codemirror'), { target: { value: 'return 42;' } });
      fireEvent.change(screen.getByLabelText('인자 (JSON, 선택 사항)'), { target: { value: '{"n":1}' } });
      first.unmount(); // the run-success navigation unmounts the whole hub page
      renderHub();
      fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
      expect(await screen.findByTestId('codemirror')).toHaveValue('return 42;');
      expect(screen.getByLabelText('인자 (JSON, 선택 사항)')).toHaveValue('{"n":1}');
    });

    it('2nd pass #2: a late delete response never clears a selection that moved on', async () => {
      let resolveDelete!: (v: unknown) => void;
      api.deleteScript.mockReturnValueOnce(
        new Promise((r) => {
          resolveDelete = r;
        }),
      );
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      // Delete lives with the shown source, not in the run row.
      expect(screen.queryByTestId('runner-script-delete')).not.toBeInTheDocument();
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-delete'));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: '삭제' }));
      // while the delete is in flight, the user selects another script
      fireEvent.click(screen.getByRole('option', { name: /broken/ }));
      resolveDelete({ affectedInstances: [] });
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(screen.getByRole('option', { name: /broken/ })).toHaveAttribute('aria-selected', 'true');
    });

    it('2nd pass #2: a late save-as-new response never hijacks a selection that moved on', async () => {
      const { ApiError } = await import('../../services/api/client');
      api.updateScript.mockRejectedValueOnce(new ApiError(404, 'HARNESS_FILE_NOT_FOUND', 'gone'));
      let resolveCreate!: (v: unknown) => void;
      api.createScript.mockReturnValueOnce(
        new Promise((r) => {
          resolveCreate = r;
        }),
      );
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      fireEvent.change(within(source).getByTestId('codemirror'), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      const missing = await screen.findByTestId('runner-script-missing');
      fireEvent.change(within(missing).getByLabelText('스크립트 이름'), { target: { value: 'greet2' } });
      fireEvent.click(within(missing).getByRole('button', { name: '새 이름으로 저장' }));
      // while the create is in flight, the user abandons the edit for another script
      fireEvent.click(screen.getByRole('option', { name: /broken/ }));
      const dialog = await screen.findByRole('dialog', { name: '변경을 버릴까요?' });
      fireEvent.click(within(dialog).getByRole('button', { name: '버리기' }));
      resolveCreate({ mtime: 'n1' });
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(screen.getByRole('option', { name: /broken/ })).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByTestId('runner-script-source')).not.toBeInTheDocument();
    });

    it('3rd pass ①: typing during an in-flight save-as-new keeps the newer buffer open', async () => {
      const { ApiError } = await import('../../services/api/client');
      api.updateScript.mockRejectedValueOnce(new ApiError(404, 'HARNESS_FILE_NOT_FOUND', 'gone'));
      let resolveCreate!: (v: unknown) => void;
      api.createScript.mockReturnValueOnce(
        new Promise((r) => {
          resolveCreate = r;
        }),
      );
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      const editor = within(source).getByTestId('codemirror');
      fireEvent.change(editor, { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      const missing = await screen.findByTestId('runner-script-missing');
      fireEvent.change(within(missing).getByLabelText('스크립트 이름'), { target: { value: 'greet2' } });
      fireEvent.click(within(missing).getByRole('button', { name: '새 이름으로 저장' }));
      fireEvent.change(editor, { target: { value: 'return 22;' } });
      resolveCreate({ mtime: 'n1' });
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      // the new script holds the clicked-time content…
      expect(api.createScript).toHaveBeenCalledWith('proj', 'greet2', 'return 2;');
      // …and the newer buffer stays open under the original selection
      expect(screen.getByRole('option', { name: /greet/ })).toHaveAttribute('aria-selected', 'true');
      expect(within(screen.getByTestId('runner-script-source')).getByTestId('codemirror')).toHaveValue('return 22;');
    });

    it('2nd pass #6: confirming the discard from "hide source" actually hides the panel', async () => {
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      fireEvent.change(within(source).getByTestId('codemirror'), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByRole('button', { name: '소스 숨기기' }));
      const dialog = await screen.findByRole('dialog', { name: '변경을 버릴까요?' });
      fireEvent.click(within(dialog).getByRole('button', { name: '버리기' }));
      expect(screen.queryByTestId('runner-script-source')).not.toBeInTheDocument();
    });

    it('#13: a library refetch under an unchanged declaration keeps the form inputs', async () => {
      api.listScripts.mockImplementation(async () => ({ scripts: JSON.parse(JSON.stringify(SCRIPTS)) as RunnerScriptEntry[] }));
      api.updateScript.mockResolvedValue({ mtime: 'm2' });
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      const form = screen.getByTestId('runner-invocation-form');
      fireEvent.change(within(form).getByLabelText(/who/), { target: { value: 'kim' } });
      // a save in the same panel refetches the library → fresh script objects
      await showSource();
      fireEvent.click(screen.getByTestId('runner-script-edit'));
      const source = await screen.findByTestId('runner-script-source');
      fireEvent.change(within(source).getByTestId('codemirror'), { target: { value: 'return 2;' } });
      fireEvent.click(screen.getByTestId('runner-script-save'));
      await waitFor(() => expect(api.listScripts.mock.calls.length).toBeGreaterThanOrEqual(2));
      await waitFor(() => expect(screen.queryByTestId('runner-script-save')).not.toBeInTheDocument());
      expect(within(screen.getByTestId('runner-invocation-form')).getByLabelText(/who/)).toHaveValue('kim');
    });
  });

  describe('RU-15 2회차 remediation (2026-09-30)', () => {
    beforeEach(() => {
      api.listInstances.mockResolvedValue(listResponse());
      api.readScript.mockResolvedValue({ name: 'greet', source: 'return 1;', mtime: 'm1', params: {} });
    });

    it('#1: 응답 전 "편집" 이중 클릭이 불가능하고, 열린 버퍼는 늦은 읽기 응답에 덮이지 않는다', async () => {
      let resolveRead!: (v: unknown) => void;
      api.readScript.mockReturnValueOnce(
        new Promise((r) => {
          resolveRead = r;
        }),
      );
      renderHub();
      fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
      // The source read now starts at "view source" (edit sits inside the
      // shown source): while it is in flight the button is locked, a second
      // click is inert.
      const view = screen.getByRole('button', { name: '소스 보기' });
      fireEvent.click(view);
      expect(view).toBeDisabled();
      fireEvent.click(view);
      resolveRead({ name: 'greet', source: 'old source', mtime: 'm1', params: {} });
      const edit = await screen.findByTestId('runner-script-edit');
      fireEvent.click(edit);
      // A second Edit click is impossible: the edit button is gone once the buffer is open.
      expect(screen.queryByTestId('runner-script-edit')).not.toBeInTheDocument();
      const source = await screen.findByTestId('runner-script-source');
      const editor = within(source).getByTestId('codemirror');
      expect(editor).toHaveValue('old source');
      fireEvent.change(editor, { target: { value: 'new unsaved edit' } });
      // Exactly ONE read went out — no second response exists to reset the buffer.
      expect(api.readScript).toHaveBeenCalledTimes(1);
      expect(within(screen.getByTestId('runner-script-source')).getByTestId('codemirror')).toHaveValue('new unsaved edit');
    });

    it('#6: 스토리 런처 "생성"이 비어 있지 않은 즉석 초안을 확인 없이 덮지 않는다', async () => {
      useProjectStore.setState({ projects: [project('bmad')] });
      bmadApi.getStoryCatalog.mockResolvedValue({ stories: [{ storyNum: '1.1', title: 'first', status: 'Draft' }] });
      renderHub();
      fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
      const editor = await screen.findByTestId('runner-adhoc-editor');
      fireEvent.change(within(editor).getByTestId('codemirror'), { target: { value: 'my precious draft' } });
      // The launcher is a fold, collapsed by default — open it, then pick a script + a story and generate.
      fireEvent.click(await screen.findByText('스토리 일괄 실행 코드 만들기'));
      fireEvent.change(await screen.findByTestId('story-launcher-script'), { target: { value: 'greet' } });
      fireEvent.click(within(await screen.findByTestId('story-launcher-stories')).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('story-launcher-generate'));
      // A confirmation intercepts the replacement; cancel keeps the draft.
      const dialog = await screen.findByRole('dialog', { name: '작성 중인 초안을 교체할까요?' });
      fireEvent.click(within(dialog).getByRole('button', { name: '취소' }));
      expect(within(screen.getByTestId('runner-adhoc-editor')).getByTestId('codemirror')).toHaveValue('my precious draft');
      // Confirming replaces it with the generated driver code.
      fireEvent.click(screen.getByTestId('story-launcher-generate'));
      const dialog2 = await screen.findByRole('dialog', { name: '작성 중인 초안을 교체할까요?' });
      fireEvent.click(within(dialog2).getByRole('button', { name: '교체' }));
      const generated = (within(screen.getByTestId('runner-adhoc-editor')).getByTestId('codemirror') as HTMLTextAreaElement).value;
      expect(generated).toContain('await api.run(`greet`, { "who": `1.1` });');
    });

    it('#6: 빈 초안에는 확인 없이 바로 생성한다', async () => {
      useProjectStore.setState({ projects: [project('bmad')] });
      bmadApi.getStoryCatalog.mockResolvedValue({ stories: [{ storyNum: '2.2', title: 'second', status: 'Draft' }] });
      renderHub();
      fireEvent.click(await screen.findByRole('tab', { name: '직접 작성' }));
      await screen.findByTestId('runner-adhoc-editor');
      fireEvent.click(await screen.findByText('스토리 일괄 실행 코드 만들기'));
      fireEvent.change(await screen.findByTestId('story-launcher-script'), { target: { value: 'greet' } });
      fireEvent.click(within(await screen.findByTestId('story-launcher-stories')).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('story-launcher-generate'));
      expect(screen.queryByRole('dialog', { name: '작성 중인 초안을 교체할까요?' })).not.toBeInTheDocument();
      expect(within(screen.getByTestId('runner-adhoc-editor')).getByTestId('codemirror')).not.toHaveValue('');
    });
  });
});

describe('ProjectRunnerPage — RU-15.2 v2 verdict findings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useScriptRunnerStore.getState().reset();
    useProjectStore.setState({ projects: [project('none')] });
    api.listScripts.mockResolvedValue({ scripts: SCRIPTS });
    api.listInstances.mockResolvedValue(listResponse());
    api.readScript.mockResolvedValue({ name: 'greet', source: 'return "proj greet";', mtime: 'm-proj', params: {} });
  });

  function renderSwitchable() {
    return render(
      <MemoryRouter initialEntries={['/project/proj/runner']}>
        <Link to="/project/other/runner">Open another project</Link>
        <Routes>
          <Route path="/project/:projectSlug/runner" element={<ProjectRunnerPage />} />
          <Route path="/project/:projectSlug/runner/:instanceId" element={<div data-testid="detail-route" />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("#8: moving to another project's runner tab drops the open source, selection and dry-run result", async () => {
    api.dryRun.mockResolvedValue({ outcome: { status: 'completed', value: 1 }, trace: [] });
    renderSwitchable();
    fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
    fireEvent.change(within(screen.getByTestId('runner-invocation-form')).getByLabelText(/who/), { target: { value: 'kim' } });
    await showSource();
    fireEvent.click(screen.getByRole('button', { name: '드라이런' }));
    await screen.findByTestId('runner-dry-run-result');
    fireEvent.click(screen.getByRole('link', { name: 'Open another project' }));
    // Same script name in the next project: nothing of the previous one stays attached.
    await screen.findByRole('option', { name: /greet/ });
    expect(screen.getByRole('option', { name: /greet/ })).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByTestId('runner-script-source')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runner-dry-run-result')).not.toBeInTheDocument();
  });

  it('#2: a save answered after moving to another project leaves that project on screen', async () => {
    let resolveSave!: (v: unknown) => void;
    api.updateScript.mockReturnValueOnce(new Promise((r) => (resolveSave = r)));
    renderSwitchable();
    fireEvent.click(await screen.findByRole('option', { name: /greet/ }));
    await showSource();
    fireEvent.click(screen.getByTestId('runner-script-edit'));
    const source = await screen.findByTestId('runner-script-source');
    fireEvent.change(within(source).getByTestId('codemirror'), { target: { value: 'return 2;' } });
    fireEvent.click(screen.getByTestId('runner-script-save'));
    fireEvent.click(screen.getByRole('link', { name: 'Open another project' }));
    await waitFor(() => expect(useScriptRunnerStore.getState().projectSlug).toBe('other'));
    await screen.findByTestId('runner-instances-empty');
    api.listInstances.mockClear();
    api.listScripts.mockClear();
    await act(async () => {
      resolveSave({ mtime: 'm2' });
    });
    expect(toast.success).toHaveBeenCalled();
    expect(api.listInstances).not.toHaveBeenCalledWith('proj');
    expect(api.listScripts).not.toHaveBeenCalledWith('proj');
    expect(useScriptRunnerStore.getState().projectSlug).toBe('other');
    expect(screen.getByTestId('runner-instances-empty')).toBeInTheDocument();
  });

  it('#10: a failed list refetch over a shown list says the list is stale', async () => {
    renderHub();
    await screen.findByTestId('runner-instances-empty');
    expect(screen.queryByTestId('runner-list-stale')).not.toBeInTheDocument();
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValueOnce(new ApiError(500, 'X', 'blip'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchList('proj');
    });
    expect(screen.getByTestId('runner-list-stale')).toBeInTheDocument();
    expect(screen.getByTestId('runner-instances-empty')).toBeInTheDocument(); // the last list stays
    await act(async () => {
      await useScriptRunnerStore.getState().fetchList('proj');
    });
    expect(screen.queryByTestId('runner-list-stale')).not.toBeInTheDocument();
  });

  it('#31: a list refetch that 404s (project gone) shows the server error, not the stale notice, and drops the rows', async () => {
    api.listInstances.mockResolvedValue(listResponse({ instances: [row('r1')] }));
    renderHub();
    await screen.findByText('ad-hoc #r1');
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValueOnce(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    await act(async () => {
      await useScriptRunnerStore.getState().fetchList('proj');
    });
    expect(screen.queryByTestId('runner-list-stale')).not.toBeInTheDocument();
    expect(screen.getByText('프로젝트를 찾을 수 없습니다: proj')).toBeInTheDocument();
    expect(screen.queryByText('ad-hoc #r1')).not.toBeInTheDocument();
  });

  it("#31: a hub whose first reads 404'd shows the list and scripts once the project registers again", async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    api.listScripts.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    renderHub();
    await screen.findByText('프로젝트를 찾을 수 없습니다: proj');
    await waitFor(() => expect(useScriptRunnerStore.getState().scriptsError?.status).toBe(404));
    api.listInstances.mockResolvedValue(listResponse());
    api.listScripts.mockResolvedValue({ scripts: SCRIPTS });
    await act(async () => {
      socketHandlers.get('project:list-change')!({ projectSlug: 'proj', change: 'created' });
    });
    expect(await screen.findByTestId('runner-instances-empty')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /greet/ })).toBeInTheDocument();
    expect(screen.queryByTestId('runner-scripts-error')).not.toBeInTheDocument();
  });

  it('verify31 신규-A: a gone project is said once — the launch panel neither repeats the 404 nor offers a retry', async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    api.listScripts.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    renderHub();
    await screen.findByText('프로젝트를 찾을 수 없습니다: proj');
    await waitFor(() => expect(useScriptRunnerStore.getState().scriptsError?.status).toBe(404));
    expect(screen.getAllByText('프로젝트를 찾을 수 없습니다: proj')).toHaveLength(1);
    expect(screen.queryByTestId('runner-scripts-error')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '다시 시도' })).not.toBeInTheDocument();
  });

  it('verify31 신규-A: a script 404 answered before the list read does not flash in the panel', async () => {
    const { ApiError } = await import('../../services/api/client');
    let rejectList!: (err: unknown) => void;
    api.listInstances.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    api.listInstances.mockReturnValueOnce(new Promise((_, reject) => (rejectList = reject)));
    api.listScripts.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    renderHub();
    await waitFor(() => expect(useScriptRunnerStore.getState().scriptsError?.status).toBe(404));
    expect(screen.queryByTestId('runner-scripts-error')).not.toBeInTheDocument();
    expect(screen.queryByText('프로젝트를 찾을 수 없습니다: proj')).not.toBeInTheDocument();
    await act(async () => {
      rejectList(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    });
    expect(screen.getAllByText('프로젝트를 찾을 수 없습니다: proj')).toHaveLength(1);
    expect(screen.queryByTestId('runner-scripts-error')).not.toBeInTheDocument();
  });

  it('verify31 신규-A: a script 404 with the list read fine is still told in the panel', async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listInstances.mockResolvedValue(listResponse());
    api.listScripts.mockRejectedValue(new ApiError(404, 'PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다: proj'));
    renderHub();
    const failure = await screen.findByTestId('runner-scripts-error');
    expect(within(failure).getByRole('alert')).toHaveTextContent('프로젝트를 찾을 수 없습니다: proj');
  });

  it('#11: a failed first script-library read says so and can be read again', async () => {
    const { ApiError } = await import('../../services/api/client');
    api.listScripts.mockRejectedValueOnce(new ApiError(500, 'X', '라이브러리를 읽지 못했습니다'));
    renderHub();
    const failure = await screen.findByTestId('runner-scripts-error');
    expect(within(failure).getByRole('alert')).toHaveTextContent('라이브러리를 읽지 못했습니다');
    fireEvent.click(within(failure).getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('option', { name: /greet/ })).toBeInTheDocument();
    expect(screen.queryByTestId('runner-scripts-error')).not.toBeInTheDocument();
  });
});
