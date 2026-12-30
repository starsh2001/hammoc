/**
 * ISSUE-195: archiving a project from the project list, and the archived projects dialog.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectArchivePreview, ProjectArchiveSummary, ProjectInfo } from '@hammoc/shared';

const api = vi.hoisted(() => ({
  archivePreview: vi.fn(),
  archive: vi.fn(),
  listArchives: vi.fn(),
  restoreArchive: vi.fn(),
  deleteArchive: vi.fn(),
}));
vi.mock('../../services/api/projects', () => ({ projectsApi: api }));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

import { ProjectArchiveDialog } from '../ProjectArchiveDialog';
import { ArchivedProjectsDialog } from '../ArchivedProjectsDialog';
import { ProjectCard } from '../ProjectCard';

const project: ProjectInfo = {
  originalPath: '/work/old-app',
  projectSlug: '-work-old-app',
  sessionCount: 2,
  lastModified: '2026-10-10T00:00:00Z',
  methodology: 'none',
  isBmadProject: false,
};

const preview: ProjectArchivePreview = {
  projectSlug: '-work-old-app',
  projectPath: '/work/old-app',
  name: 'old-app',
  projectBytes: 2048,
  projectFiles: 12,
  excluded: [{ path: 'node_modules', bytes: 5 * 1024 * 1024 }],
  excludedBytes: 5 * 1024 * 1024,
  claudeSessions: 2,
  codexSessions: 1,
  recordBytes: 4096,
  runnerRecordBytes: 0,
  activeSchedules: 1,
  answeringConversations: 0,
};

const summary: ProjectArchiveSummary = {
  archiveId: '20261228-120000-old-app',
  name: 'old-app',
  projectSlug: '-work-old-app',
  projectPath: '/work/old-app',
  archivedAt: '2026-12-28T12:00:00Z',
  archiveBytes: 1024,
  originalBytes: 6144,
  claudeSessions: 2,
  codexSessions: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ProjectCard — archive', () => {
  it('offers "Archive…" and hands the slug over without opening the project', () => {
    const onArchive = vi.fn();
    const onClick = vi.fn();
    render(<ProjectCard project={project} onClick={onClick} onArchive={onArchive} />);
    fireEvent.click(screen.getByLabelText('프로젝트 메뉴'));
    fireEvent.click(screen.getByTestId('project-menu-archive'));
    expect(onArchive).toHaveBeenCalledWith('-work-old-app');
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('ProjectArchiveDialog', () => {
  it('shows what goes in, what is left out and what is cancelled, then archives', async () => {
    api.archivePreview.mockResolvedValue(preview);
    api.archive.mockResolvedValue({ archive: summary, stoppedTurns: 0, closedTerminals: 0, cancelledSchedules: 1 });
    const onArchived = vi.fn();
    const onClose = vi.fn();
    render(<ProjectArchiveDialog project={project} onClose={onClose} onArchived={onArchived} />);

    await screen.findByTestId('project-archive-preview');
    expect(api.archivePreview).toHaveBeenCalledWith('-work-old-app');
    expect(screen.getByTestId('project-archive-excluded')).toHaveTextContent('node_modules');
    expect(screen.getByTestId('project-archive-excluded')).toHaveTextContent('5.0 MB');
    expect(screen.getByText(/예약 전송 1개/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('project-archive-confirm'));
    await waitFor(() => expect(onArchived).toHaveBeenCalled());
    expect(api.archive).toHaveBeenCalledWith('-work-old-app');
    expect(toastMock.success).toHaveBeenCalled();
    expect(toastMock.warning).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('cannot archive while blocked, and says why', async () => {
    api.archivePreview.mockResolvedValue({ ...preview, blocked: { code: 'runner-active' } });
    render(<ProjectArchiveDialog project={project} onClose={vi.fn()} onArchived={vi.fn()} />);
    expect(await screen.findByTestId('project-archive-blocked')).toHaveTextContent('스크립트 실행');
    expect(screen.getByTestId('project-archive-confirm')).toBeDisabled();
  });

  it('keeps the dialog open with the server message when the archive fails', async () => {
    api.archivePreview.mockResolvedValue(preview);
    api.archive.mockRejectedValue(new Error('A file changed while the archive was being made.'));
    const onArchived = vi.fn();
    render(<ProjectArchiveDialog project={project} onClose={vi.fn()} onArchived={onArchived} />);
    await screen.findByTestId('project-archive-preview');
    fireEvent.click(screen.getByTestId('project-archive-confirm'));
    expect(await screen.findByTestId('project-archive-error')).toHaveTextContent('A file changed');
    expect(onArchived).not.toHaveBeenCalled();
  });

  it('warns about what was left on disk', async () => {
    api.archivePreview.mockResolvedValue(preview);
    api.archive.mockResolvedValue({
      archive: summary,
      stoppedTurns: 0,
      closedTerminals: 0,
      cancelledSchedules: 0,
      left: ['/work/old-app'],
    });
    render(<ProjectArchiveDialog project={project} onClose={vi.fn()} onArchived={vi.fn()} />);
    await screen.findByTestId('project-archive-preview');
    fireEvent.click(screen.getByTestId('project-archive-confirm'));
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalled());
    expect(toastMock.warning.mock.calls[0][0]).toContain('/work/old-app');
  });
});

describe('ArchivedProjectsDialog', () => {
  it('lists the archives and restores one', async () => {
    api.listArchives
      .mockResolvedValueOnce({ archives: [summary], archiveDir: '/home/me/.hammoc/project-archives' })
      .mockResolvedValueOnce({ archives: [], archiveDir: '/home/me/.hammoc/project-archives' });
    api.restoreArchive.mockResolvedValue({ projectSlug: '-work-old-app', projectPath: '/work/old-app', restoredFiles: 12 });
    const onChanged = vi.fn();
    render(<ArchivedProjectsDialog onClose={vi.fn()} onChanged={onChanged} />);

    expect(await screen.findByTestId('archived-project-item')).toHaveTextContent('/work/old-app');
    expect(screen.getByText(/project-archives/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('archived-project-restore'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(api.restoreArchive).toHaveBeenCalledWith('20261228-120000-old-app');
    expect(await screen.findByTestId('archived-projects-empty')).toBeInTheDocument();
  });

  it('shows a refused restore on its row', async () => {
    api.listArchives.mockResolvedValue({ archives: [summary], archiveDir: '/d' });
    api.restoreArchive.mockRejectedValue(new Error('Something is already at /work/old-app.'));
    const onChanged = vi.fn();
    render(<ArchivedProjectsDialog onClose={vi.fn()} onChanged={onChanged} />);
    await screen.findByTestId('archived-project-item');
    fireEvent.click(screen.getByTestId('archived-project-restore'));
    expect(await screen.findByRole('alert')).toHaveTextContent('already at');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('deletes an archive only after the danger confirmation', async () => {
    api.listArchives
      .mockResolvedValueOnce({ archives: [summary], archiveDir: '/d' })
      .mockResolvedValueOnce({ archives: [], archiveDir: '/d' });
    api.deleteArchive.mockResolvedValue({ success: true });
    render(<ArchivedProjectsDialog onClose={vi.fn()} onChanged={vi.fn()} />);
    await screen.findByTestId('archived-project-item');
    fireEvent.click(screen.getByTestId('archived-project-delete'));
    expect(api.deleteArchive).not.toHaveBeenCalled();
    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs[dialogs.length - 1];
    fireEvent.click(Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent === '삭제')!);
    await waitFor(() => expect(api.deleteArchive).toHaveBeenCalledWith('20261228-120000-old-app'));
  });
});
