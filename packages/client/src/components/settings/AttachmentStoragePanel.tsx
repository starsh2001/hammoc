/**
 * AttachmentStoragePanel (Story BS-22)
 *
 * Project Settings › "첨부 보관": the manual-cleanup surface for text/code chat
 * attachments stored under `<project>/.hammoc/uploads/`.
 *
 * Two lines this screen holds (the BackupCapacitySection idiom):
 *  - **No auto-cleanup exists** (AC1). Hammoc never sweeps this folder by age,
 *    size, or session lifetime — every deletion starts from an explicit user
 *    action on this screen.
 *  - **The no-cleanup notice renders unconditionally** (AC6). It is policy, not
 *    state, so it stays visible whether the folder is empty, full, or unreadable.
 *
 * Zero new server surface: listing/deletion/viewing all reuse the generic
 * project file APIs (`fs/list`, `fs/delete`, `fs/raw`) and the shared viewer
 * routing. A dedicated endpoint here would fork the path-safety checks.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Download, Loader2, Paperclip, RefreshCw, Trash2 } from 'lucide-react';
import type { DirectoryEntry } from '@hammoc/shared';
import { fileSystemApi } from '../../services/api/fileSystem';
import { ApiError } from '../../services/api/client';
import { openProjectFile } from '../../utils/fileOpenUtils';
import { useProjectStore } from '../../stores/projectStore';
import { ConfirmModal } from '../ConfirmModal';
import { formatBytes } from './harness/contextBuilder/useReferenceFileSizes';
import { formatDateTime } from '../../utils/formatters';

const UPLOADS_DIR = '.hammoc/uploads';

type SortKey = 'size' | 'name' | 'modified';

export function AttachmentStoragePanel({ projectSlug }: { projectSlug: string }) {
  const { t } = useTranslation('settings');
  const projectRoot = useProjectStore(
    (s) => s.projects.find((p) => p.projectSlug === projectSlug)?.originalPath ?? '',
  );

  // `null` = no successful read yet, or the last read failed. Kept apart from
  // `[]` (a read that found nothing) so the head's count/total only ever states
  // what was actually read (AC7/AC11). A refresh after a successful read keeps
  // the previous list — and its numbers — on screen until the new one lands.
  const [listed, setListed] = useState<DirectoryEntry[] | null>(null);
  const entries = useMemo(() => listed ?? [], [listed]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Cleanup is the purpose, so the biggest files come first by default (AC9).
  const [sortKey, setSortKey] = useState<SortKey>('size');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteFailures, setDeleteFailures] = useState<string[]>([]);

  const load = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await fileSystemApi.listDirectory(projectSlug, UPLOADS_DIR);
      setListed(res.entries.filter((e) => e.type === 'file'));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DIRECTORY_NOT_FOUND') {
        // A project that never used attachments has no uploads folder — that is
        // the normal empty state (AC8), not an error.
        setListed([]);
      } else {
        setListed(null);
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsLoading(false);
    }
  }, [projectSlug]);

  // One fetch when the panel opens; refreshes are manual only (AC10).
  useEffect(() => {
    void load();
  }, [load]);

  const sorted = useMemo(() => {
    const list = [...entries];
    if (sortKey === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortKey === 'modified') list.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    else list.sort((a, b) => b.size - a.size);
    return list;
  }, [entries, sortKey]);

  const totalBytes = useMemo(() => entries.reduce((sum, e) => sum + e.size, 0), [entries]);
  const selectedBytes = useMemo(
    () => entries.reduce((sum, e) => (selected.has(e.name) ? sum + e.size : sum), 0),
    [entries, selected],
  );
  const allSelected = entries.length > 0 && selected.size === entries.length;

  const toggleOne = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(entries.map((e) => e.name)));
  };

  const handleRefresh = () => {
    setDeleteFailures([]);
    setSelected(new Set());
    void load();
  };

  // Partial failures are isolated (AC16): allSettled deletes what it can and
  // the failed names stay on screen until the next refresh/delete.
  const handleDelete = async () => {
    setConfirmOpen(false);
    setIsDeleting(true);
    const names = entries.filter((e) => selected.has(e.name)).map((e) => e.name);
    const results = await Promise.allSettled(
      names.map((name) => fileSystemApi.deleteEntry(projectSlug, `${UPLOADS_DIR}/${name}`)),
    );
    setDeleteFailures(names.filter((_, i) => results[i].status === 'rejected'));
    setSelected(new Set());
    setIsDeleting(false);
    await load();
  };

  const sortButton = (key: SortKey, label: string) => (
    <button
      type="button"
      onClick={() => setSortKey(key)}
      className={
        'px-2 py-1 rounded text-xs transition-colors '
        + (sortKey === key
          ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-200 font-medium'
          : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800')
      }
      data-testid={`attachment-storage-sort-${key}`}
      aria-pressed={sortKey === key}
    >
      {label}
    </button>
  );

  return (
    <div className="flex flex-col gap-4" data-testid="attachment-storage-panel">
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
          <Paperclip className="w-4 h-4" />
          {t('attachmentStorage.title')}
        </h3>
        <p className="text-xs text-gray-500 dark:text-gray-400">{t('attachmentStorage.subtitle')}</p>
      </div>

      {/* Always visible (AC6): no auto-cleanup IS the policy, not a state. */}
      <div
        className="flex items-start gap-2 p-3 rounded-md bg-gray-50 dark:bg-gray-800/40 border border-gray-200 dark:border-gray-700"
        data-testid="attachment-storage-no-cleanup-note"
      >
        <AlertTriangle className="w-4 h-4 mt-0.5 text-gray-400 shrink-0" />
        <p className="text-xs text-gray-600 dark:text-gray-300">{t('attachmentStorage.noAutoCleanup')}</p>
      </div>

      {/* ── summary head + refresh ── */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {listed && (
          <p className="text-xs text-gray-900 dark:text-white font-medium" data-testid="attachment-storage-summary">
            {t('attachmentStorage.fileCount', { count: listed.length })}
            {' · '}
            {t('attachmentStorage.totalSize', { size: formatBytes(totalBytes) })}
          </p>
        )}
        <button
          type="button"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
          data-testid="attachment-storage-refresh"
          disabled={isLoading}
          onClick={handleRefresh}
          aria-label={t('attachmentStorage.refreshAriaLabel')}
        >
          {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          <span>{t('attachmentStorage.refresh')}</span>
        </button>
        <div className="flex items-center gap-1" role="group" aria-label={t('attachmentStorage.sortLabel')}>
          <span className="text-xs text-gray-500 dark:text-gray-400">{t('attachmentStorage.sortLabel')}</span>
          {sortButton('size', t('attachmentStorage.sortSize'))}
          {sortButton('name', t('attachmentStorage.sortName'))}
          {sortButton('modified', t('attachmentStorage.sortModified'))}
        </div>
      </div>

      {/* ── selection toolbar ── */}
      {entries.length > 0 && !loadError && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleAll}
              data-testid="attachment-storage-select-all"
            />
            {t('attachmentStorage.selectAll')}
          </label>
          {selected.size > 0 && (
            <>
              <span className="text-xs text-gray-500 dark:text-gray-400" data-testid="attachment-storage-selected-summary">
                {t('attachmentStorage.selectedSummary', { count: selected.size, size: formatBytes(selectedBytes) })}
              </span>
              <button
                type="button"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-white bg-red-600 hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-600 transition-colors disabled:opacity-50"
                data-testid="attachment-storage-delete-selected"
                disabled={isDeleting}
                onClick={() => setConfirmOpen(true)}
              >
                {isDeleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                <span>{t('attachmentStorage.deleteSelected')}</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Partial-failure surface (AC16) — stays until refresh or the next delete. */}
      {deleteFailures.length > 0 && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="attachment-storage-delete-failures">
          {t('attachmentStorage.partialFailure', {
            count: deleteFailures.length,
            files: deleteFailures.join(', '),
          })}
        </p>
      )}

      {/* ── list / empty / error states ── */}
      {loadError ? (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="attachment-storage-error">
          {t('attachmentStorage.loadError')}
          <span className="block text-gray-500 dark:text-gray-400 font-mono">{loadError}</span>
        </p>
      ) : !isLoading && entries.length === 0 ? (
        <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="attachment-storage-empty">
          {t('attachmentStorage.empty')}
        </p>
      ) : (
        <ul className="divide-y divide-gray-200 dark:divide-gray-800 border border-gray-200 dark:border-gray-800 rounded-md">
          {sorted.map((entry) => (
            <li key={entry.name} className="flex items-center gap-2 px-3 py-2" data-testid="attachment-storage-item">
              <input
                type="checkbox"
                checked={selected.has(entry.name)}
                onChange={() => toggleOne(entry.name)}
                aria-label={t('attachmentStorage.selectFileAriaLabel', { name: entry.name })}
                data-testid={`attachment-storage-select-${entry.name}`}
              />
              <button
                type="button"
                className="flex-1 min-w-0 text-left text-xs text-gray-900 dark:text-gray-100 hover:underline break-all"
                onClick={() => openProjectFile(projectSlug, `${UPLOADS_DIR}/${entry.name}`, projectRoot)}
                aria-label={t('attachmentStorage.openAriaLabel', { name: entry.name })}
                data-testid={`attachment-storage-open-${entry.name}`}
              >
                {entry.name}
              </button>
              <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">{formatBytes(entry.size)}</span>
              {/* `!` per responsiveDisplayHardening — unlayered extension CSS must not win. */}
              <span className="shrink-0 hidden sm:inline! text-xs text-gray-500 dark:text-gray-400">
                {formatDateTime(entry.modifiedAt)}
              </span>
              <a
                href={fileSystemApi.getDownloadUrl(projectSlug, `${UPLOADS_DIR}/${entry.name}`)}
                download
                className="shrink-0 p-1 rounded text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800"
                aria-label={t('attachmentStorage.downloadAriaLabel', { name: entry.name })}
                data-testid={`attachment-storage-download-${entry.name}`}
              >
                <Download className="w-3.5 h-3.5" />
              </a>
            </li>
          ))}
        </ul>
      )}

      <ConfirmModal
        isOpen={confirmOpen}
        variant="danger"
        title={t('attachmentStorage.confirmTitle')}
        message={t('attachmentStorage.confirmMessage', {
          count: selected.size,
          size: formatBytes(selectedBytes),
        })}
        confirmText={t('attachmentStorage.deleteSelected')}
        onConfirm={() => void handleDelete()}
        onCancel={() => setConfirmOpen(false)}
      >
        {/* Both warnings (AC14): irreversible + dedup means multi-conversation reach. */}
        <div className="space-y-2" data-testid="attachment-storage-confirm-warnings">
          <p className="text-xs text-red-600 dark:text-red-400">{t('attachmentStorage.warnIrreversible')}</p>
          <p className="text-xs text-amber-700 dark:text-amber-300">{t('attachmentStorage.warnSharedReferences')}</p>
        </div>
      </ConfirmModal>
    </div>
  );
}
