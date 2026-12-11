/**
 * Story BS-35 (AC21–24): the project relocation dialog — recent move, preview, blockers,
 * the recent-write confirmation, the move and its progress / success / failure, undo,
 * delete backup. Store actions are replaced with fakes; run state is driven through the
 * store as the socket handlers would.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import type { ProjectInfo, RelocationPlanView, RelocationRecord } from '@hammoc/shared';
import { ProjectRelocationDialog, joinProjectPath, splitProjectPath } from '../ProjectRelocationDialog';
import { useProjectStore } from '../../stores/projectStore';
import i18n from '../../i18n';

vi.mock('../files/DirectoryBrowserDialog', () => ({
  DirectoryBrowserDialog: ({ isOpen, onSelect }: { isOpen: boolean; onSelect: (p: string) => void }) =>
    isOpen ? <button onClick={() => onSelect('/picked/parent')}>pick-parent</button> : null,
}));

const project: ProjectInfo = {
  originalPath: '/work/my-app',
  projectSlug: '-work-my-app',
  sessionCount: 1,
  lastModified: '2026-10-10T00:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

const view = (over: Partial<RelocationPlanView> = {}): RelocationPlanView => ({
  fromPath: '/work/my-app',
  toPath: '/work/renamed',
  fromSlug: '-work-my-app',
  toSlug: '-work-renamed',
  merge: false,
  caseOnly: false,
  providers: [{ provider: 'claude', files: 3, replacements: 12 }],
  notes: [],
  blockers: [],
  backupBytes: 2048,
  canApply: true,
  needsConfirmation: false,
  residentEngines: 0,
  residentEnginesEndBackgroundWork: false,
  ...over,
});

const recent: RelocationRecord = {
  journalId: 'j-old',
  fromPath: '/old/my-app',
  toPath: '/work/my-app',
  status: 'done',
  interrupted: false,
  undoable: true,
  startedAt: '2026-10-09T00:00:00Z',
  finishedAt: '2026-10-09T00:00:01Z',
  backupBytes: 4096,
  backupForgotten: false,
};

let fakes: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  fakes = {
    planRelocation: vi.fn(async () => ({ plan: view() })),
    applyRelocation: vi.fn(async () => ({ started: true, relocationId: 'r1' })),
    undoRelocation: vi.fn(async () => ({ started: true, relocationId: 'r2' })),
    forgetRelocationBackup: vi.fn(async () => ({ ok: true, freedBytes: 4096 })),
    fetchLastRelocation: vi.fn(async () => null),
    setWatchedRelocation: vi.fn(),
  };
  useProjectStore.setState({ ...fakes, relocationRuns: {} } as never);
});

afterEach(() => {
  useProjectStore.setState({ relocationRuns: {} } as never);
});

function setRun(over: Record<string, unknown>) {
  act(() => {
    useProjectStore.setState((s) => ({
      relocationRuns: { ...s.relocationRuns, r1: { relocationId: 'r1', kind: 'apply', projectSlug: project.projectSlug, initiatedHere: true, status: 'running', ...over } },
    }) as never);
  });
}

describe('path helpers', () => {
  it('splits and joins POSIX and Windows paths', () => {
    expect(splitProjectPath('/work/my-app')).toEqual({ parent: '/work', name: 'my-app', sep: '/' });
    expect(splitProjectPath('/top')).toEqual({ parent: '/', name: 'top', sep: '/' });
    expect(splitProjectPath('D:\\repo\\app')).toEqual({ parent: 'D:\\repo', name: 'app', sep: '\\' });
    expect(splitProjectPath('D:\\app')).toEqual({ parent: 'D:\\', name: 'app', sep: '\\' });
    expect(joinProjectPath('D:\\', 'x', '\\')).toBe('D:\\x');
    expect(joinProjectPath('/work', 'x', '/')).toBe('/work/x');
    expect(joinProjectPath('/work', '', '/')).toBe('');
  });
});

describe('ProjectRelocationDialog', () => {
  it('starts from the current location and previews the new one', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    // the current location (the new-location preview starts on the same path)
    expect(screen.getAllByText('/work/my-app').length).toBeGreaterThanOrEqual(1);
    const name = screen.getByLabelText('폴더 이름');
    expect(name).toHaveValue('my-app');
    expect(screen.getByTestId('relocation-apply')).toBeDisabled();
    fireEvent.change(name, { target: { value: 'renamed' } });
    expect(screen.getByTestId('relocation-target')).toHaveTextContent('/work/renamed');
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-plan')).toBeInTheDocument());
    expect(fakes.planRelocation).toHaveBeenCalledWith('-work-my-app', '/work/renamed');
    expect(screen.getByText(/2\.0 KB/)).toBeInTheDocument();
    expect(screen.getByTestId('relocation-apply')).toBeEnabled();
    // Changing the path invalidates the preview.
    fireEvent.change(name, { target: { value: 'other' } });
    expect(screen.getByTestId('relocation-apply')).toBeDisabled();
  });

  it('picks the parent folder from the directory browser', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('폴더 찾아보기'));
    fireEvent.click(screen.getByText('pick-parent'));
    expect(screen.getByTestId('relocation-target')).toHaveTextContent('/picked/parent/my-app');
  });

  it('shows blockers with their remedy and keeps Move disabled', async () => {
    fakes.planRelocation.mockResolvedValueOnce({ plan: view({ canApply: false, blockers: [{ reason: 'terminals', count: 2 }] }) });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-blockers')).toBeInTheDocument());
    expect(screen.getByText(/열린 터미널이 있습니다\(2개\)/)).toBeInTheDocument();
    expect(screen.getByText(/터미널을 닫으세요/)).toBeInTheDocument();
    expect(screen.getByTestId('relocation-apply')).toBeDisabled();
  });

  it('a recent outside write needs the confirmation checkbox, which rides the move', async () => {
    fakes.planRelocation.mockResolvedValueOnce({
      plan: view({ needsConfirmation: true, notes: [{ code: 'RECENT_SESSION_WRITE', level: 'error', provider: 'claude', message: 'x' }] }),
    });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-confirm-recent')).toBeInTheDocument());
    expect(screen.getByTestId('relocation-apply')).toBeDisabled();
    fireEvent.click(screen.getByTestId('relocation-confirm-recent'));
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.applyRelocation).toHaveBeenCalledWith('-work-my-app', '/work/renamed', true, expect.any(Function)));
  });

  it('follows the move: progress, then success with warnings, undo and delete backup', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.setWatchedRelocation).toHaveBeenCalledWith('r1'));
    // RU-09.1.1 v2 #68: the step in the user's language — not the tool's English label with its fixed `\`.
    setRun({ progress: { step: 2, total: 5, label: 'projects\\a -> b', provider: 'claude', stepKind: 'rename' } });
    expect(screen.getByTestId('relocation-progress')).toHaveTextContent('2/5단계 · Claude Code: 기록 폴더 이름 바꾸는 중');
    expect(screen.getByTestId('relocation-progress')).not.toHaveTextContent('projects');
    setRun({ progress: { step: 1, total: 1, label: 'move /a -> /b', provider: 'repo', stepKind: 'move-dir', longStep: true } });
    expect(screen.getByTestId('relocation-progress')).toHaveTextContent('프로젝트 폴더 옮기는 중');
    expect(screen.getByTestId('relocation-progress')).not.toHaveTextContent('/a');

    setRun({
      status: 'succeeded',
      result: {
        relocationId: 'r1', kind: 'apply', fromSlug: '-work-my-app', toSlug: '-work-renamed', fromPath: '/work/my-app', toPath: '/work/renamed',
        journalId: 'j1', backupBytes: 4096, warnings: [{ code: 'SOURCE_DELETE_FAILED', path: '/work/my-app', message: 'x' }],
      },
    });
    expect(screen.getByTestId('relocation-success')).toHaveTextContent('/work/renamed');
    expect(screen.getByText(/원본을 직접 지우세요: \/work\/my-app/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /백업 지우기 \(4\.0 KB\)/ }));
    fireEvent.click(screen.getAllByRole('button', { name: '백업 지우기' }).at(-1)!);
    await waitFor(() => expect(fakes.forgetRelocationBackup).toHaveBeenCalledWith('j1'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /백업 지우기 \(/ })).not.toBeInTheDocument());
  });

  // RU-09.1.1 v2 #66: the server tells an undo's kept files once, with their number — one line.
  it('an undo that kept later changes says so once, with how many files', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.setWatchedRelocation).toHaveBeenCalledWith('r1'));
    setRun({
      kind: 'undo',
      status: 'succeeded',
      result: {
        relocationId: 'r1', kind: 'undo', fromSlug: '-work-renamed', toSlug: '-work-my-app', fromPath: '/work/renamed', toPath: '/work/my-app',
        journalId: 'j1', backupBytes: 0, warnings: [{ code: 'KEPT_LATER_CHANGES', message: 'kept', count: 3 }],
      },
    });
    expect(screen.getAllByText(/이동 뒤에 생긴 변경은 유지했습니다/)).toHaveLength(1);
    expect(screen.getByTestId('relocation-success')).toHaveTextContent('파일 3개');
  });

  it('a failure with an incomplete rollback offers "retry undo"', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.applyRelocation).toHaveBeenCalled());
    setRun({ status: 'failed', failure: { relocationId: 'r1', kind: 'apply', projectSlug: project.projectSlug, code: 'SOURCE_BUSY', message: 'EPERM', journalId: 'j9', rollbackIncomplete: true } });
    expect(screen.getByTestId('relocation-failure')).toHaveTextContent('다른 프로그램이 프로젝트 폴더를 쓰고 있습니다');
    fireEvent.click(screen.getByRole('button', { name: /되돌리기 다시 시도/ }));
    await waitFor(() => expect(fakes.undoRelocation).toHaveBeenCalledWith('j9', project.projectSlug, expect.any(Function)));
  });

  it('shows the last move to this location with undo', async () => {
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent')).toHaveTextContent('/old/my-app → /work/my-app'));
    fireEvent.click(screen.getByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(fakes.undoRelocation).toHaveBeenCalledWith('j-old', project.projectSlug, expect.any(Function)));
  });

  it('an undo refused from the recent move says why, with the blockers', async () => {
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    fakes.undoRelocation.mockResolvedValueOnce({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'terminals', count: 1 }] } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(screen.getByTestId('relocation-undo-feedback')).toBeInTheDocument());
    expect(screen.getByTestId('relocation-undo-feedback')).toHaveTextContent(/열린 터미널이 있습니다\(1개\)/);
  });

  it('RU-09.1.1 v2 #35: the refused undo of a records-only move says it would split the records from the folder again', async () => {
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    fakes.undoRelocation.mockResolvedValueOnce({ started: false, rejected: 'not-undoable', details: { code: 'RECORDS_ONLY', message: 'x' } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(screen.getByTestId('relocation-undo-feedback')).toHaveTextContent('되돌리면 기록이 폴더와 다시 갈라집니다'));
  });

  // RU-09.1.1 v2 #76 (owner answer Q37 ⓐ): a finished move the server never undoes offers no undo — the reason instead.
  it.each([
    ['records-only', '되돌리면 기록이 폴더와 다시 갈라집니다'],
    ['engine-name-rename', 'Claude Code 가 쓰는 이름에 맞춘 것이라 되돌리지 않습니다'],
  ] as const)('#76 a %s move shows why it is not undone, and no undo', async (reason, text) => {
    fakes.fetchLastRelocation.mockResolvedValueOnce({ ...recent, undoable: false, notUndoableReason: reason });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent-not-undoable')).toHaveTextContent(text));
    expect(screen.queryByRole('button', { name: '되돌리기' })).not.toBeInTheDocument();
    // Its backup is kept — the tool's command line still reads it — and can be deleted as before.
    expect(screen.getByTestId('relocation-recent')).toHaveTextContent('백업 지우기');
    expect(screen.getByTestId('relocation-recent')).not.toHaveTextContent('백업이 지워져');
  });

  it('an undo refused or failing from the success screen is shown there', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.setWatchedRelocation).toHaveBeenCalledWith('r1'));
    setRun({
      status: 'succeeded',
      result: {
        relocationId: 'r1', kind: 'apply', fromSlug: '-work-my-app', toSlug: '-work-renamed', fromPath: '/work/my-app', toPath: '/work/renamed',
        journalId: 'j1', backupBytes: 4096, warnings: [],
      },
    });
    fakes.undoRelocation.mockResolvedValueOnce({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'relocation-running' }] } });
    fireEvent.click(screen.getByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(screen.getByTestId('relocation-success')).toContainElement(screen.getByTestId('relocation-undo-feedback')));
    expect(screen.getByTestId('relocation-blockers')).toBeInTheDocument();

    fakes.undoRelocation.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(screen.getByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(screen.getByTestId('relocation-undo-feedback')).toHaveTextContent('network down'));
  });

  it('a refused destination is explained in place', async () => {
    fakes.planRelocation.mockResolvedValueOnce({ rejected: 'invalid-path', details: { code: 'DEST_EXISTS' } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'taken' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-rejection')).toHaveTextContent('새 위치에 이미 무언가 있습니다'));
  });

  it('closing releases the watched run so its outcome is toasted', () => {
    const onClose = vi.fn();
    render(<ProjectRelocationDialog project={project} onClose={onClose} />);
    fireEvent.keyDown(screen.getByTestId('project-relocation-dialog'), { key: 'Escape' });
    expect(fakes.setWatchedRelocation).toHaveBeenCalledWith(null);
    expect(onClose).toHaveBeenCalled();
  });

  it('going away without the close button releases the watched run (RU-09.2.1 v2 #3)', async () => {
    const { unmount } = render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.setWatchedRelocation).toHaveBeenCalledWith('r1'));
    fakes.setWatchedRelocation.mockClear();

    unmount();

    expect(fakes.setWatchedRelocation).toHaveBeenLastCalledWith(null);
  });

  it('a start response arriving after the dialog went away does not claim the run (RU-09.2.1 v2 #3)', async () => {
    let answer!: (v: unknown) => void;
    fakes.applyRelocation.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const { unmount } = render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.applyRelocation).toHaveBeenCalled());

    unmount();
    await act(async () => { answer({ started: true, relocationId: 'r1' }); });

    expect(fakes.setWatchedRelocation).not.toHaveBeenCalledWith('r1');
  });

  it('tells the store, as the start response arrives, whether it is still up to show the run (RU-09.2.1 v2 #35)', async () => {
    let answer!: (v: unknown) => void;
    fakes.applyRelocation.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    const { unmount } = render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.applyRelocation).toHaveBeenCalled());
    const applyShown = fakes.applyRelocation.mock.calls[0][3] as () => boolean;
    expect(applyShown()).toBe(true);

    await act(async () => { answer({ started: false, rejected: 'blocked', details: { blockers: [] } }); });
    fireEvent.click(await screen.findByRole('button', { name: '되돌리기' }));
    await waitFor(() => expect(fakes.undoRelocation).toHaveBeenCalled());
    const undoShown = fakes.undoRelocation.mock.calls[0][2] as () => boolean;
    expect(undoShown()).toBe(true);

    unmount(); // closed before the response: the outcome must come as a toast
    expect(applyShown()).toBe(false);
    expect(undoShown()).toBe(false);
  });
});

describe('RU-09.2.1 v2 #22: an undo refusal speaks of undoing, not of moving or previewing', () => {
  afterAll(() => i18n.changeLanguage('ko'));

  const folderMissing = { reason: 'tool-blocked' as const, code: 'MOVED_FOLDER_MISSING', message: 'moved folder missing' };
  const turns = { reason: 'active-turns' as const, count: 1 };

  it.each([...SUPPORTED_LANGUAGES])('%s: the undo refusal header and remedies are the undo ones', async (lng) => {
    await i18n.changeLanguage(lng);
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    fakes.undoRelocation.mockResolvedValueOnce({ started: false, rejected: 'blocked', details: { blockers: [folderMissing, turns] } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('relocation.undo') }));
    const feedback = await screen.findByTestId('relocation-undo-feedback');

    expect(feedback).toHaveTextContent(i18n.t('relocation.rejected.undoBlocked'));
    expect(feedback).toHaveTextContent(i18n.t('relocation.undoRemedy.tool-blocked'));
    expect(feedback).toHaveTextContent(i18n.t('relocation.undoRemedy.active-turns'));
    expect(feedback).not.toHaveTextContent(i18n.t('relocation.rejected.blocked'));
    expect(feedback).not.toHaveTextContent(i18n.t('relocation.remedy.tool-blocked'));
    expect(feedback).not.toHaveTextContent(i18n.t('relocation.remedy.active-turns'));
    // the reason itself is unchanged
    expect(feedback).toHaveTextContent(i18n.t('relocation.code.MOVED_FOLDER_MISSING'));
  });

  it.each([...SUPPORTED_LANGUAGES])('%s: the same blockers refusing a preview keep the move wording', async (lng) => {
    await i18n.changeLanguage(lng);
    fakes.planRelocation.mockResolvedValueOnce({ rejected: 'blocked', details: { blockers: [{ reason: 'tool-blocked', code: 'BOTH_PATHS_EXIST', message: 'x' }, turns] } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(i18n.t('relocation.nameLabel')), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    const card = await screen.findByTestId('relocation-blockers');

    expect(screen.getByText(i18n.t('relocation.rejected.blocked'))).toBeInTheDocument();
    expect(card).toHaveTextContent(i18n.t('relocation.remedy.tool-blocked'));
    expect(card).toHaveTextContent(i18n.t('relocation.remedy.active-turns'));
    expect(screen.queryByText(i18n.t('relocation.rejected.undoBlocked'))).not.toBeInTheDocument();
  });
});

describe('RU-09.2.1 v2 #23: tool reason codes are drawn in the user language, not the server English', () => {
  const guardedText = 'guarded\\D--new already exists; left guarded\\D--old in place.';
  const guarded = { reason: 'tool-blocked' as const, code: 'HAMMOC_GUARDED_DIR_CONFLICT', message: guardedText };

  it('the preview refusal card draws the guarded-records conflict in Korean', async () => {
    fakes.planRelocation.mockResolvedValueOnce({ rejected: 'blocked', details: { blockers: [guarded] } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    const card = await screen.findByTestId('relocation-blockers');
    expect(card).toHaveTextContent('새 위치용 보호 기록');
    expect(card).not.toHaveTextContent(guardedText);
  });

  it('the undo refusal card draws the guarded-records conflict in Korean', async () => {
    fakes.fetchLastRelocation.mockResolvedValueOnce(recent);
    fakes.undoRelocation.mockResolvedValueOnce({ started: false, rejected: 'blocked', details: { blockers: [guarded] } });
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('relocation-recent')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('relocation.undo') }));
    const feedback = await screen.findByTestId('relocation-undo-feedback');
    expect(feedback).toHaveTextContent('새 위치용 보호 기록');
    expect(feedback).not.toHaveTextContent(guardedText);
  });

  it('a generic undo step failure is drawn in Korean with the tool text kept as its detail', async () => {
    render(<ProjectRelocationDialog project={project} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('폴더 이름'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByTestId('relocation-preview'));
    await waitFor(() => expect(screen.getByTestId('relocation-apply')).toBeEnabled());
    fireEvent.click(screen.getByTestId('relocation-apply'));
    await waitFor(() => expect(fakes.applyRelocation).toHaveBeenCalled());
    const raw = 'rewrite D:\\w\\x.json: changed since the move and no reverse mapping is recorded';
    setRun({ kind: 'undo', status: 'failed', failure: { relocationId: 'r1', kind: 'undo', projectSlug: project.projectSlug, code: 'UNDO_STEP_FAILED', message: raw, journalId: 'j9', rollbackIncomplete: true } });
    const failure = screen.getByTestId('relocation-failure');
    expect(failure).toHaveTextContent('되돌리는 중 한 단계가 실패했습니다');
    expect(failure).toHaveTextContent(raw);
  });
});
