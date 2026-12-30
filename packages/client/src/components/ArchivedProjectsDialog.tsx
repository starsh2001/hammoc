/**
 * ArchivedProjectsDialog — the archived projects kept in Hammoc's data folder (ISSUE-195).
 * Each can be restored (its folder and conversation records go back where they were and it
 * returns to the project list) or deleted for good.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertCircle, AlertTriangle, ArchiveRestore, Loader2, Trash2, X } from 'lucide-react';
import type { ProjectArchiveSummary } from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { ConfirmModal } from './ConfirmModal';
import { formatBytes } from './RelocationRefusal';
import { formatDateTime } from '../utils/formatters';
import { useOverlayEscape } from '../hooks/useOverlayEscape';

interface ArchivedProjectsDialogProps {
  onClose: () => void;
  /** The archive list changed (a restore or a delete) — the page re-reads what it shows. */
  onChanged: () => void;
}

const BTN_PRIMARY =
  'min-h-[44px] px-3 py-2 text-sm font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-blue-500';
const BTN_DANGER_LINK =
  'min-h-[44px] px-3 py-2 text-sm rounded-md text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-red-500';

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function ArchivedProjectsDialog({ onClose, onChanged }: ArchivedProjectsDialogProps) {
  const { t } = useTranslation('common');
  const [archives, setArchives] = useState<ProjectArchiveSummary[] | null>(null);
  const [archiveDir, setArchiveDir] = useState('');
  const [listError, setListError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ archiveId: string; message: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectArchiveSummary | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await projectsApi.listArchives();
      setArchives(res.archives);
      setArchiveDir(res.archiveDir);
      setListError(null);
    } catch (err) {
      setListError(errorText(err, t('project.archive.listFailed')));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  useOverlayEscape(true, onClose);

  const handleRestore = async (a: ProjectArchiveSummary) => {
    setBusyId(a.archiveId);
    setRowError(null);
    try {
      const res = await projectsApi.restoreArchive(a.archiveId);
      toast.success(t('project.archive.restored', { name: a.name, path: res.projectPath }));
      onChanged();
      await load();
    } catch (err) {
      setRowError({ archiveId: a.archiveId, message: errorText(err, t('project.archive.restoreFailed')) });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    const a = deleteTarget;
    if (!a) return;
    setDeleteTarget(null);
    setBusyId(a.archiveId);
    setRowError(null);
    try {
      await projectsApi.deleteArchive(a.archiveId);
      toast.success(t('project.archive.deleted', { name: a.name }));
      onChanged();
      await load();
    } catch (err) {
      setRowError({ archiveId: a.archiveId, message: errorText(err, t('project.archive.deleteFailed')) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-projects-dialog-title"
        data-testid="archived-projects-dialog"
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4"
        onClick={onClose}
      >
        <div
          className="w-full sm:max-w-lg max-h-[90vh] overflow-y-auto rounded-t-xl sm:rounded-lg bg-white dark:bg-gray-900 p-4 sm:p-5 shadow-lg flex flex-col gap-4"
          onClick={(e) => e.stopPropagation()}
        >
          <header className="flex items-center justify-between gap-2">
            <h2 id="archived-projects-dialog-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {t('project.archive.listTitle')}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('button.close')}
              className="p-2 text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100"
            >
              <X className="w-4 h-4" />
            </button>
          </header>

          {listError ? (
            <p role="alert" className="flex gap-2 rounded-md bg-red-50 dark:bg-red-900/20 p-3 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
              {listError}
            </p>
          ) : archives === null ? (
            <p className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              {t('project.archive.loading')}
            </p>
          ) : archives.length === 0 ? (
            <p className="text-sm text-gray-600 dark:text-gray-300" data-testid="archived-projects-empty">
              {t('project.archive.empty')}
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {archives.map((a) => (
                <li
                  key={a.archiveId}
                  className="rounded-md border border-gray-200 dark:border-surface-line p-3 flex flex-col gap-2"
                  data-testid="archived-project-item"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100 [overflow-wrap:anywhere]">{a.name}</p>
                    <p className="text-xs font-mono text-gray-500 dark:text-gray-400 [overflow-wrap:anywhere]">{a.projectPath}</p>
                    <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">
                      {t('project.archive.itemMeta', {
                        date: formatDateTime(a.archivedAt),
                        size: formatBytes(a.archiveBytes),
                        original: formatBytes(a.originalBytes),
                        claude: a.claudeSessions,
                        codex: a.codexSessions,
                      })}
                    </p>
                  </div>
                  {a.projectFolderLeft && (
                    <p className="flex gap-2 text-xs text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                      {t('project.archive.folderLeft')}
                    </p>
                  )}
                  {rowError?.archiveId === a.archiveId && (
                    <p role="alert" className="flex gap-2 text-xs text-red-700 dark:text-red-300 [overflow-wrap:anywhere]">
                      <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                      {rowError.message}
                    </p>
                  )}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(a)}
                      disabled={busyId !== null}
                      className={`${BTN_DANGER_LINK} inline-flex items-center gap-1`}
                      data-testid="archived-project-delete"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                      {t('project.archive.delete')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRestore(a)}
                      disabled={busyId !== null}
                      className={`${BTN_PRIMARY} inline-flex items-center gap-1`}
                      data-testid="archived-project-restore"
                    >
                      {busyId === a.archiveId ? (
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <ArchiveRestore className="w-4 h-4" aria-hidden="true" />
                      )}
                      {t('project.archive.restore')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {archiveDir && (
            <p className="text-xs text-gray-500 dark:text-gray-400 [overflow-wrap:anywhere]">
              {t('project.archive.location', { path: archiveDir })}
            </p>
          )}
        </div>
      </div>

      <ConfirmModal
        isOpen={deleteTarget !== null}
        title={t('project.archive.deleteTitle')}
        message={t('project.archive.deleteMessage', { name: deleteTarget?.name ?? '' })}
        confirmText={t('project.archive.delete')}
        variant="danger"
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  );
}
