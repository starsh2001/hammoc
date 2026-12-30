/**
 * ISSUE-196: Codex image cleanup card (Settings › Codex Global Settings). Check what a
 * cleanup would look at, run it in the background, and follow its progress — the server
 * does the work; this card polls the round's state while it runs.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, Loader2 } from 'lucide-react';
import type { CodexImageCleanupPreview, CodexImageCleanupState } from '@hammoc/shared';
import { api } from '../../services/api/client';
import { appLocale, formatBytes } from '../../utils/formatters';
import { ConfirmModal } from '../ConfirmModal';

const IDLE_OPTIONS = [1, 7, 30] as const;
const POLL_MS = 1500;

function freedBytes(s: CodexImageCleanupState): number {
  return Math.max(0, s.bytesBefore - s.bytesAfter) + s.imageCopyBytesFreed + s.historyIndexBytesFreed;
}

export function CodexImageCleanupCard() {
  const { t } = useTranslation('settings');
  const [idleDays, setIdleDays] = useState<number>(1);
  const [preview, setPreview] = useState<CodexImageCleanupPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [state, setState] = useState<CodexImageCleanupState | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const poll = useCallback(async () => {
    try {
      const next = await api.get<CodexImageCleanupState>('/codex/image-cleanup');
      setState(next);
      if (next.status === 'running') pollRef.current = setTimeout(poll, POLL_MS);
      else setPreview(null);
    } catch {
      pollRef.current = setTimeout(poll, POLL_MS * 2);
    }
  }, []);

  useEffect(() => {
    void poll();
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [poll]);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setPreview(await api.get<CodexImageCleanupPreview>(`/codex/image-cleanup/preview?idleDays=${idleDays}`));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, [idleDays]);

  const start = useCallback(async () => {
    setConfirmOpen(false);
    try {
      setState(await api.post<CodexImageCleanupState>('/codex/image-cleanup', { idleDays }));
      if (pollRef.current) clearTimeout(pollRef.current);
      pollRef.current = setTimeout(poll, POLL_MS);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('codexImageCleanup.startFailed'));
    }
  }, [idleDays, poll, t]);

  const cancel = useCallback(async () => {
    try {
      setState(await api.post<CodexImageCleanupState>('/codex/image-cleanup/cancel'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const running = state?.status === 'running';
  const finished = state && (state.status === 'completed' || state.status === 'cancelled' || state.status === 'failed');
  const skippedParts = preview
    ? ([
        ['recent', 'skippedRecent'],
        ['running', 'skippedRunning'],
        ['fork-source', 'skippedForkSource'],
        ['zstd-unsupported', 'skippedZstd'],
      ] as const)
        .filter(([reason]) => (preview.skipped[reason] ?? 0) > 0)
        .map(([reason, key]) => t(`codexImageCleanup.${key}`, { count: preview.skipped[reason] }))
    : [];

  return (
    <div data-testid="codex-image-cleanup" className="pt-6 border-t border-gray-200 dark:border-surface-line">
      <h3 className="text-sm font-medium text-gray-900 dark:text-white mb-1">{t('codexImageCleanup.title')}</h3>
      <p className="text-xs text-gray-500 dark:text-gray-300 mb-3">{t('codexImageCleanup.description')}</p>

      {running && state ? (
        <div data-testid="codex-image-cleanup-progress" className="flex flex-wrap items-center gap-3 text-sm text-gray-900 dark:text-white">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>
            {state.phase === 'index'
              ? t('codexImageCleanup.progressIndex', { freed: formatBytes(freedBytes(state)) })
              : t('codexImageCleanup.progress', { done: state.done, total: state.total, freed: formatBytes(freedBytes(state)) })}
          </span>
          <button
            type="button"
            data-testid="codex-image-cleanup-cancel"
            onClick={cancel}
            className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-surface-line-strong hover:bg-gray-100 dark:hover:bg-surface-hover"
          >
            {t('codexImageCleanup.cancel')}
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="codex-image-cleanup-idle" className="block text-xs text-gray-600 dark:text-gray-300 mb-1">
                {t('codexImageCleanup.idleLabel')}
              </label>
              <select
                id="codex-image-cleanup-idle"
                data-testid="codex-image-cleanup-idle"
                value={idleDays}
                onChange={(e) => {
                  setIdleDays(Number(e.target.value));
                  setPreview(null);
                }}
                className="px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong
                           bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                           focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {IDLE_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {t(`codexImageCleanup.idle${d}`)}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              data-testid="codex-image-cleanup-check"
              onClick={check}
              disabled={checking}
              className="px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-surface-line-strong
                         hover:bg-gray-100 dark:hover:bg-surface-hover disabled:opacity-50 inline-flex items-center gap-2"
            >
              {checking && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
              {checking ? t('codexImageCleanup.checking') : t('codexImageCleanup.check')}
            </button>
          </div>

          {preview && (
            <div data-testid="codex-image-cleanup-preview" className="mt-3 space-y-1 text-sm text-gray-900 dark:text-white">
              <p>
                {t('codexImageCleanup.candidates', {
                  count: preview.candidates,
                  size: formatBytes(preview.candidateBytes),
                  total: preview.totalRecords,
                  totalSize: formatBytes(preview.totalBytes),
                })}
              </p>
              {skippedParts.length > 0 && (
                <p className="text-xs text-gray-500 dark:text-gray-300">{t('codexImageCleanup.skipped', { list: skippedParts.join(', ') })}</p>
              )}
              {preview.historyIndexBytes !== undefined && (
                <p className="text-xs text-gray-500 dark:text-gray-300">
                  {t('codexImageCleanup.historyIndex', { size: formatBytes(preview.historyIndexBytes) })}
                </p>
              )}
              {preview.lastBackupAt !== undefined ? (
                <p className="text-xs text-gray-500 dark:text-gray-300">
                  {t('codexImageCleanup.lastBackup', { when: new Date(preview.lastBackupAt).toLocaleString(appLocale()) })}
                </p>
              ) : (
                <p data-testid="codex-image-cleanup-no-backup" className="flex items-start gap-1 text-xs text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                  {t('codexImageCleanup.noBackup')}
                </p>
              )}
              {preview.blocked ? (
                <p data-testid="codex-image-cleanup-blocked" className="text-xs text-amber-600 dark:text-amber-400">
                  {t(`codexImageCleanup.blocked.${preview.blocked.code}`)}
                </p>
              ) : (
                preview.candidates > 0 && (
                  <button
                    type="button"
                    data-testid="codex-image-cleanup-start"
                    onClick={() => setConfirmOpen(true)}
                    className="mt-2 px-3 py-2 text-sm rounded-lg bg-red-600 hover:bg-red-700 text-white"
                  >
                    {t('codexImageCleanup.start')}
                  </button>
                )
              )}
            </div>
          )}
        </>
      )}

      {finished && state && (
        <div data-testid="codex-image-cleanup-result" className="mt-3 space-y-1 text-sm text-gray-900 dark:text-white">
          <p>
            {state.status === 'failed'
              ? t('codexImageCleanup.resultFailed', { reason: state.failure ?? '' })
              : t(state.status === 'completed' ? 'codexImageCleanup.resultCompleted' : 'codexImageCleanup.resultCancelled', {
                  changed: state.changed,
                  freed: formatBytes(freedBytes(state)),
                })}
          </p>
          {state.status !== 'failed' && (state.changed > 0 || state.historyIndexBytesFreed > 0) && (
            <p data-testid="codex-image-cleanup-breakdown" className="text-xs text-gray-500 dark:text-gray-300">
              {t('codexImageCleanup.resultBreakdown', {
                records: formatBytes(Math.max(0, state.bytesBefore - state.bytesAfter)),
                copies: formatBytes(state.imageCopyBytesFreed),
                index: formatBytes(state.historyIndexBytesFreed),
                images: state.imagesRemoved,
                generated: state.generatedStripped,
              })}
            </p>
          )}
          {state.errors.length > 0 && (
            <p className="text-xs text-amber-600 dark:text-amber-400">{t('codexImageCleanup.resultErrors', { count: state.errors.length })}</p>
          )}
          {state.historyIndexDeferred && (
            <p data-testid="codex-image-cleanup-index-deferred" className="text-xs text-gray-500 dark:text-gray-300">
              {t('codexImageCleanup.resultIndexDeferred')}
            </p>
          )}
          {state.skippedChanged > 0 && (
            <p className="text-xs text-gray-500 dark:text-gray-300">{t('codexImageCleanup.resultChanged', { count: state.skippedChanged })}</p>
          )}
        </div>
      )}

      <ConfirmModal
        isOpen={confirmOpen}
        title={t('codexImageCleanup.confirmTitle')}
        message={t('codexImageCleanup.confirmMessage', { count: preview?.candidates ?? 0 })}
        confirmText={t('codexImageCleanup.confirmButton')}
        onConfirm={start}
        onCancel={() => setConfirmOpen(false)}
        variant="danger"
      />
    </div>
  );
}
