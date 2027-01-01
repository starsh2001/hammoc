/**
 * Story BS-35: the project list hosts the relocation dialog and the unfinished-move
 * banner. A finished move takes the old project out of the list — the open dialog must
 * stay (it shows the result), so it holds the project it was opened for.
 */
// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BrowserRouter } from 'react-router-dom';
import type { ProjectInfo, RelocationRecord } from '@hammoc/shared';
import { ProjectListPage } from '../ProjectListPage';
import { useProjectStore } from '../../stores/projectStore';
import i18n from '../../i18n';

vi.mock('../../hooks/useDashboard', () => ({
  useDashboard: () => ({ projectStatuses: new Map(), totals: { totalSessions: 0, activeSessions: 0, runnersRunning: 0, terminals: 0 }, isLoading: false, getProjectStatus: vi.fn(), projectStatusCheck: () => 'confirmed' }),
}));
vi.mock('../../stores/projectStore');
vi.mock('../../components/NewProjectDialog', () => ({ NewProjectDialog: () => null }));
vi.mock('../../components/ProjectRelocationDialog', () => ({
  ProjectRelocationDialog: ({ project }: { project: ProjectInfo }) => <div data-testid="relocation-dialog-stub">{project.originalPath}</div>,
}));

const project: ProjectInfo = {
  originalPath: '/work/app',
  projectSlug: '-work-app',
  sessionCount: 1,
  lastModified: '2026-10-10T00:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

function state(projects: ProjectInfo[], unfinished: RelocationRecord[] = []) {
  return {
    projects,
    hasListed: true,
    isLoading: false,
    isRefreshing: false,
    error: null,
    fetchProjects: vi.fn(),
    clearError: vi.fn(),
    deleteProject: vi.fn(),
    installMethodology: vi.fn(),
    transitionMethodology: vi.fn(),
    methodologyBundles: [],
    fetchMethodologyBundles: vi.fn(),
    showHidden: false,
    hideProject: vi.fn(),
    unhideProject: vi.fn(),
    setShowHidden: vi.fn(),
    pinProject: vi.fn(),
    unpinProject: vi.fn(),
    unfinishedRelocations: unfinished,
    relocationRuns: {},
    fetchUnfinishedRelocations: vi.fn(),
    undoRelocation: vi.fn(),
  };
}

describe('ProjectListPage × relocation', () => {
  it('keeps the dialog open when the moved project leaves the list', () => {
    vi.mocked(useProjectStore).mockReturnValue(state([project]) as never);
    const { rerender } = render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    fireEvent.click(screen.getByLabelText('프로젝트 메뉴'));
    fireEvent.click(screen.getByTestId('project-menu-relocate'));
    expect(screen.getByTestId('relocation-dialog-stub')).toHaveTextContent('/work/app');

    vi.mocked(useProjectStore).mockReturnValue(state([{ ...project, originalPath: '/moved/app', projectSlug: '-moved-app' }]) as never);
    rerender(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    expect(screen.getByTestId('relocation-dialog-stub')).toHaveTextContent('/work/app');
  });

  it('shows the unfinished-move banner', () => {
    vi.mocked(useProjectStore).mockReturnValue(state([project], [{
      journalId: 'j1', fromPath: '/a', toPath: '/b', status: 'rollback-incomplete', interrupted: false, undoable: true,
      startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: false,
    }]) as never);
    render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    expect(screen.getByTestId('unfinished-relocation-banner')).toHaveTextContent('/a → /b');
    expect(screen.getByRole('button', { name: '되돌리기' })).toBeInTheDocument();
    expect(screen.queryByTestId('unfinished-relocation-settle')).not.toBeInTheDocument();
  });

  it('RU-09.1.1 v2 #35: a move whose backup is gone says why it is not settled yet, with no undo the server always refuses', () => {
    vi.mocked(useProjectStore).mockReturnValue(state([project], [{
      journalId: 'j2', fromPath: '/a', toPath: '/b', status: 'done', interrupted: false, undoable: false,
      startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: true,
      settleProblem: { reason: 'source-exists', path: '/a', code: 'SOURCE_STILL_EXISTS' },
    }]) as never);
    render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    expect(screen.getByTestId('unfinished-relocation-settle')).toHaveTextContent('/a 에 폴더가 있어 기록을 프로젝트 폴더 자리로 맞추지 못했습니다');
    expect(screen.queryByRole('button', { name: '되돌리기' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('unfinished-relocation-settle-path')).not.toBeInTheDocument();
  });

  it('RU-09.1.1 v2 verify40 #36: the tool\'s reason is shown in the user\'s language with the file it names, not its English text', () => {
    vi.mocked(useProjectStore).mockReturnValue(state([project], [{
      journalId: 'j3', fromPath: '/a', toPath: '/b', status: 'done', interrupted: false, undoable: false,
      startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: true,
      settleProblem: { reason: 'plan-failed', code: 'CLAUDE_MERGE_CONFLICT', path: '/home/u/.claude/projects/-a/memory/notes.md', message: 'Cannot merge Claude project folders: "memory\\notes.md" exists in both' },
    }]) as never);
    render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    const settle = screen.getByTestId('unfinished-relocation-settle');
    expect(settle).toHaveTextContent('두 Claude Code 프로젝트 폴더에 이름은 같고 내용이 다른 파일이 있어 합칠 수 없습니다');
    expect(settle).not.toHaveTextContent('Cannot merge');
    expect(screen.getByTestId('unfinished-relocation-settle-path')).toHaveTextContent('/home/u/.claude/projects/-a/memory/notes.md');
  });

  it('RU-09.1.1 v2 verify40 #37: a code the table lacks keeps the tool\'s text', () => {
    vi.mocked(useProjectStore).mockReturnValue(state([project], [{
      journalId: 'j4', fromPath: '/a', toPath: '/b', status: 'done', interrupted: false, undoable: false,
      startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: true,
      settleProblem: { reason: 'plan-failed', code: 'SOMETHING_NEW', message: 'something new happened' },
    }]) as never);
    render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    expect(screen.getByTestId('unfinished-relocation-settle')).toHaveTextContent('something new happened');
  });

  describe('the delete dialog says the move closes only as the server will close it', () => {
    const move = (listedSlugs: string[]): RelocationRecord => ({
      journalId: 'j6', fromPath: '/work/app', toPath: '/moved/app', fromSlug: '-work-app', toSlug: '-moved-app', status: 'undo-incomplete',
      interrupted: false, undoable: true, startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: false, listedSlugs,
    });
    const shown = (projects: ProjectInfo[], relocation: RelocationRecord) => {
      vi.mocked(useProjectStore).mockReturnValue(state(projects, [relocation]) as never);
      const view = render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
      fireEvent.click(screen.getAllByLabelText('프로젝트 메뉴')[0]);
      fireEvent.click(screen.getByText('프로젝트 삭제', { selector: 'button, button *' }));
      const closes = screen.queryByTestId('delete-closes-relocation') !== null;
      view.unmount();
      return closes;
    };

    it('RU-09.1.1 v2 verify89 new-D: not while a project it took along inside is still listed', () => {
      const inner: ProjectInfo = { ...project, originalPath: '/moved/app/inner', projectSlug: '-moved-app-inner' };
      expect(shown([project, inner], move(['-work-app', '-moved-app-inner']))).toBe(false);
      // With nothing it took along still listed, the move closes with the project — as before.
      expect(shown([project], move(['-work-app']))).toBe(true);
    });

    it('RU-09.1.1 v2 verify90 new-E: not while a project it took along keeps its record folder with no card', () => {
      // An undo the old place blocked: Inner's records are back under its old name, its folder is
      // not — the list shows no card for it, the server still holds the move for it.
      expect(shown([project], move(['-work-app', '-work-app-inner']))).toBe(false);
      // Nothing but the deleted project's own name left: the dialog says so.
      expect(shown([project], move([]))).toBe(true);
    });
  });

  it('RU-09.2.1 v2 #23: Hammoc\'s own unexpected error is told in the user\'s language, keeping its text as the detail', () => {
    vi.mocked(useProjectStore).mockReturnValue(state([project], [{
      journalId: 'j5', fromPath: '/a', toPath: '/b', status: 'done', interrupted: false, undoable: false,
      startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: true,
      settleProblem: { reason: 'plan-failed', code: 'INTERNAL', message: 'EIO: i/o error, open x.json' },
    }]) as never);
    render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
    const settle = screen.getByTestId('unfinished-relocation-settle');
    expect(settle).toHaveTextContent('Hammoc 안에서 예기치 못한 오류가 났습니다 — EIO: i/o error, open x.json');
  });

  describe('RU-09.1.1 v2 #85: a move whose folders went outside Hammoc can be removed from the list on the banner', () => {
    const move = (listedSlugs: string[]): RelocationRecord => ({
      journalId: 'j7', fromPath: '/work/app', toPath: '/moved/app', fromSlug: '-work-app', toSlug: '-moved-app', status: 'undo-incomplete',
      interrupted: false, undoable: true, startedAt: null, finishedAt: null, backupBytes: 0, backupForgotten: false, listedSlugs,
    });
    const folderMissing = { reason: 'tool-blocked' as const, code: 'MOVED_FOLDER_MISSING', message: 'The folder this move put at /moved/app is not there' };
    const other: ProjectInfo = { ...project, originalPath: '/work/other', projectSlug: '-work-other' };
    /** The banner after its undo was refused with `blocker`; the store's delete answers `deletes` in turn. */
    const refused = async (projects: ProjectInfo[], relocation: RelocationRecord, blocker = folderMissing, deletes: boolean[] = []) => {
      const s = state(projects, [relocation]);
      s.undoRelocation.mockResolvedValue({ started: false, rejected: 'blocked', details: { blockers: [blocker] } });
      for (const ok of deletes) s.deleteProject.mockResolvedValueOnce(ok);
      vi.mocked(useProjectStore).mockReturnValue(s as never);
      render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
      fireEvent.click(within(screen.getByTestId('unfinished-relocation-banner')).getByRole('button', { name: i18n.t('relocation.undo') }));
      await screen.findByTestId('unfinished-relocation-undo-refusal');
      return s;
    };
    const confirmRemove = () => {
      fireEvent.click(screen.getByTestId('unfinished-relocation-remove'));
      expect(screen.getByTestId('delete-closes-relocation')).toHaveTextContent(i18n.t('project.deleteClosesRelocation'));
      fireEvent.click(screen.getByRole('button', { name: i18n.t('button.delete') }));
    };

    it('no end is a card: the folder-missing refusal offers the project delete for the name the move still keeps', async () => {
      const s = await refused([other], move(['-moved-app']));
      expect(screen.getByTestId('unfinished-relocation-remove')).toHaveTextContent(i18n.t('relocation.removeFromList'));
      confirmRemove();
      await waitFor(() => expect(s.deleteProject).toHaveBeenCalledWith('-moved-app', false));
      expect(s.deleteProject).toHaveBeenCalledTimes(1);
    });

    it('every name the move keeps (a project it took along inside too) is deleted in turn — its own name last, the delete that closes it', async () => {
      const s = await refused([other], move(['-moved-app', '-moved-app-inner']), folderMissing, [true, true]);
      confirmRemove();
      await waitFor(() => expect(s.deleteProject).toHaveBeenCalledTimes(2));
      expect(s.deleteProject.mock.calls).toEqual([['-moved-app-inner', false], ['-moved-app', false]]);
    });

    it('a refused delete stops there, leaving the move open', async () => {
      const t = await refused([other], move(['-moved-app', '-moved-app-inner']), folderMissing, [false]);
      confirmRemove();
      await waitFor(() => expect(t.deleteProject).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 0));
      expect(t.deleteProject).toHaveBeenCalledTimes(1);
    });

    it('not while an end is still a card (hidden ones count)', async () => {
      await refused([{ ...project, projectSlug: '-moved-app', hidden: true }], move(['-moved-app']));
      expect(screen.queryByTestId('unfinished-relocation-remove')).not.toBeInTheDocument();
    });

    it('not when the move is of a folder that was no project — deleting the projects it took along would not close it', async () => {
      await refused([other], move(['-work-app-inner', '-moved-app-inner']));
      expect(screen.queryByTestId('unfinished-relocation-remove')).not.toBeInTheDocument();
    });

    it('not for a refusal other than the folder missing', async () => {
      await refused([other], move(['-moved-app']), { reason: 'tool-blocked' as const, code: 'BOTH_PATHS_EXIST', message: 'both exist' });
      expect(screen.queryByTestId('unfinished-relocation-remove')).not.toBeInTheDocument();
    });

    it('not before the list was read', async () => {
      const s = state([], [move(['-moved-app'])]);
      s.undoRelocation.mockResolvedValue({ started: false, rejected: 'blocked', details: { blockers: [folderMissing] } });
      vi.mocked(useProjectStore).mockReturnValue({ ...s, hasListed: false } as never);
      render(<BrowserRouter><ProjectListPage /></BrowserRouter>);
      fireEvent.click(within(screen.getByTestId('unfinished-relocation-banner')).getByRole('button', { name: i18n.t('relocation.undo') }));
      await screen.findByTestId('unfinished-relocation-undo-refusal');
      expect(screen.queryByTestId('unfinished-relocation-remove')).not.toBeInTheDocument();
    });
  });
});
