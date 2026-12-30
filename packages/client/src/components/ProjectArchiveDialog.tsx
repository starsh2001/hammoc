/**
 * ProjectArchiveDialog — pack a project into one compressed file under Hammoc's data folder,
 * together with its Claude / Codex conversation records and script-runner records, then remove
 * the originals to free their space (ISSUE-195).
 *
 * Flow: preview (what goes in, what is left out as rebuildable, what stops) → confirm →
 * archive (the server packs, reads the file back to verify it, and only then removes) →
 * toast. The archive can be restored from the "Archived projects" dialog.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertCircle, AlertTriangle, Archive, Info, Loader2, X } from 'lucide-react';
import type { ProjectArchivePreview, ProjectInfo } from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { formatBytes } from './RelocationRefusal';
import { useOverlayEscape } from '../hooks/useOverlayEscape';

interface ProjectArchiveDialogProps {
  project: ProjectInfo;
  onClose: () => void;
  /** The project was archived — it is gone from the list. */
  onArchived: () => void;
}

const BTN_DANGER =
  'min-h-[44px] px-4 py-2 text-sm font-medium rounded-md bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-red-500';
const BTN_SECONDARY =
  'min-h-[44px] px-4 py-2 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-blue-500';

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function ProjectArchiveDialog({ project, onClose, onArchived }: ProjectArchiveDialogProps) {
  const { t } = useTranslation('common');
  const [preview, setPreview] = useState<ProjectArchivePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [archiving, setArchiving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    try {
      setPreview(await projectsApi.archivePreview(project.projectSlug));
    } catch (err) {
      setPreview(null);
      setError(errorText(err, t('project.archive.previewFailed')));
    } finally {
      setLoading(false);
    }
  }, [project.projectSlug, t]);

  useEffect(() => {
    setError(null);
    void loadPreview();
  }, [loadPreview]);

  useOverlayEscape(true, onClose);

  const handleArchive = async () => {
    setArchiving(true);
    setError(null);
    try {
      const res = await projectsApi.archive(project.projectSlug);
      toast.success(
        t('project.archive.done', {
          name: res.archive.name,
          size: formatBytes(res.archive.archiveBytes),
          original: formatBytes(res.archive.originalBytes),
        }),
      );
      if (res.left && res.left.length > 0) {
        toast.warning(t('project.archive.leftBehind', { paths: res.left.join(', ') }), { duration: 15000 });
      }
      onArchived();
      onClose();
    } catch (err) {
      setError(errorText(err, t('project.archive.failed')));
      setArchiving(false);
      void loadPreview();
    }
  };

  const blockedText = (p: ProjectArchivePreview): string | null =>
    p.blocked ? t(`project.archive.blocked.${p.blocked.code}`, { path: p.blocked.path ?? '' }) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-archive-dialog-title"
      data-testid="project-archive-dialog"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-lg max-h-[90vh] overflow-y-auto rounded-t-xl sm:rounded-lg bg-white dark:bg-gray-900 p-4 sm:p-5 shadow-lg flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between gap-2">
          <h2 id="project-archive-dialog-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {t('project.archive.title')}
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

        <p className="text-xs font-mono text-gray-600 dark:text-gray-300 [overflow-wrap:anywhere]">{project.originalPath}</p>

        {archiving ? (
          <section className="flex flex-col gap-2" data-testid="project-archive-progress" aria-live="polite">
            <p className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              {t('project.archive.running')}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('project.archive.runningHint')}</p>
          </section>
        ) : loading ? (
          <p className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            {t('project.archive.loading')}
          </p>
        ) : preview ? (
          <section className="flex flex-col gap-3 text-sm text-gray-700 dark:text-gray-200" data-testid="project-archive-preview">
            <div>
              <p className="font-medium">{t('project.archive.includes')}</p>
              <ul className="mt-1 list-disc pl-5 text-xs text-gray-600 dark:text-gray-300 space-y-0.5">
                <li>{t('project.archive.includesFolder', { size: formatBytes(preview.projectBytes), files: preview.projectFiles })}</li>
                <li>
                  {t('project.archive.includesRecords', {
                    size: formatBytes(preview.recordBytes),
                    claude: preview.claudeSessions,
                    codex: preview.codexSessions,
                  })}
                </li>
                {preview.runnerRecordBytes > 0 && (
                  <li>{t('project.archive.includesRunner', { size: formatBytes(preview.runnerRecordBytes) })}</li>
                )}
              </ul>
            </div>

            {preview.excluded.length > 0 && (
              <div data-testid="project-archive-excluded">
                <p className="font-medium">{t('project.archive.excluded', { size: formatBytes(preview.excludedBytes) })}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">{t('project.archive.excludedHint')}</p>
                <ul className="mt-1 max-h-32 overflow-y-auto text-xs font-mono text-gray-600 dark:text-gray-300 space-y-0.5">
                  {preview.excluded.map((d) => (
                    <li key={d.path} className="flex justify-between gap-2">
                      <span className="[overflow-wrap:anywhere]">{d.path}</span>
                      <span className="shrink-0">{formatBytes(d.bytes)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {(preview.answeringConversations > 0 || preview.activeSchedules > 0) && (
              <div className="flex gap-2 rounded-md bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-200">
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <ul className="space-y-0.5">
                  {preview.answeringConversations > 0 && (
                    <li>{t('project.archive.stopsConversations', { count: preview.answeringConversations })}</li>
                  )}
                  {preview.activeSchedules > 0 && (
                    <li>{t('project.archive.cancelsSchedules', { count: preview.activeSchedules })}</li>
                  )}
                </ul>
              </div>
            )}

            {preview.blocked ? (
              <div
                className="flex gap-2 rounded-md bg-red-50 dark:bg-red-900/20 p-3 text-xs text-red-700 dark:text-red-300 [overflow-wrap:anywhere]"
                data-testid="project-archive-blocked"
              >
                <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{blockedText(preview)}</span>
              </div>
            ) : (
              <div className="flex gap-2 rounded-md bg-gray-50 dark:bg-surface-subtle p-3 text-xs text-gray-600 dark:text-gray-300">
                <Info className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{t('project.archive.explain')}</span>
              </div>
            )}
          </section>
        ) : null}

        {error && (
          <p
            role="alert"
            className="flex gap-2 rounded-md bg-red-50 dark:bg-red-900/20 p-3 text-xs text-red-700 dark:text-red-300 [overflow-wrap:anywhere]"
            data-testid="project-archive-error"
          >
            <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}

        <footer className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN_SECONDARY}>
            {t('button.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void handleArchive()}
            disabled={archiving || loading || !preview || !!preview.blocked}
            className={`${BTN_DANGER} inline-flex items-center gap-2`}
            data-testid="project-archive-confirm"
          >
            <Archive className="w-4 h-4" aria-hidden="true" />
            {t('project.archive.confirm')}
          </button>
        </footer>
      </div>
    </div>
  );
}
