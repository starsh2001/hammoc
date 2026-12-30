/**
 * BackupRunSection (Story 49.2, Epic 49)
 *
 * Settings › Backup › the execution half: start / follow / cancel a round, choose the optional
 * file-history root, and resolve the config entries the code could not classify.
 *
 * Rendered inside {@link BackupSettingsSection}, not as its own screen — the owner arrives here
 * having just configured a destination, and splitting the two across pages would separate
 * "am I set up" from "did it work".
 *
 * ## No `id`/`htmlFor`, anywhere
 *
 * `SettingsPage` mounts every section **twice** (desktop pane + mobile accordion), so any `id`
 * exists twice in the document and every label binds to whichever copy came first — on mobile,
 * a label would drive the desktop input. Labels wrap their inputs instead, which is
 * duplicate-safe. 49.1 found this the hard way, in a browser.
 *
 * The same duplication applies to the first-backup dialog, and there it needs no defence: the
 * desktop and mobile containers are shown at mutually exclusive breakpoints, so one of them is
 * always display-none — and a `position: fixed` child of a display-none ancestor is not
 * rendered, not focusable, and not read by assistive tech. One dialog is visible at a time
 * without any ownership mechanism. What genuinely does need handling is the socket
 * subscription, since both mounts run effects; that is refcounted in the store, not guarded here.
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Ban,
  Check,
  Loader2,
  Play,
  ShieldAlert,
  Undo2,
} from 'lucide-react';
import type { BackupPlanEntry, BackupRunFailureReason, BackupRunState } from '@hammoc/shared';
import { useBackupStore, isBackupRunActive } from '../../stores/backupStore';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';

/** Failure reason → `settings` translation key. The server sends an enum; the screen localizes. */
const RUN_REASON_KEY: Record<BackupRunFailureReason, string> = {
  'binary-missing': 'backup.verify.binaryMissing',
  'version-unsupported': 'backup.verify.versionUnsupported',
  'connector-missing': 'backup.verify.connectorMissing',
  'host-key-mismatch': 'backup.verify.hostKeyMismatch',
  'repository-missing': 'backup.verify.repositoryMissing',
  'credentials-rejected': 'backup.verify.credentialsRejected',
  'bucket-missing': 'backup.verify.bucketMissing',
  network: 'backup.verify.network',
  'permission-denied': 'backup.verify.permissionDenied',
  'repo-locked': 'backup.verify.repoLocked',
  'gdrive-signed-out': 'backup.verify.gdriveSignedOut',
  // The verify line names verification; a backup round is not one.
  unknown: 'backup.unknownFailure',
  // The one reason that exists only on the execution axis: our redaction left a secret behind,
  // so the round never started. A code defect, not something the owner can retry away.
  'redaction-leak': 'backup.run.reason.redactionLeak',
};

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const TERMINAL: ReadonlyArray<BackupRunState['status']> = [
  'succeeded',
  'partial',
  'failed',
  'cancelled',
];

interface Props {
  /** Every readiness axis holds and the feature is switched on. */
  canRun: boolean;
  /** Why the start button is disabled, already localized. Empty when it is not. */
  blockedReason: string;
  buttonClass: string;
}

export function BackupRunSection({ canRun, blockedReason, buttonClass }: Props) {
  const { t } = useTranslation('settings');
  const {
    run,
    settings,
    isBusy,
    isStartingRun,
    firstBackupPrompt,
    targetsRejection,
    startRun,
    cancelRun,
    dismissFirstBackupPrompt,
    setIncludeFileHistory,
    classifyEntry,
    subscribe,
  } = useBackupStore();

  // Refcounted in the store, so the two mounts of this section share ONE socket listener rather
  // than running every handler twice.
  useEffect(() => subscribe(), [subscribe]);

  // Escape = "later" on the first-backup notice, through the shared stack. Both mounts register
  // while it is up; the dismissal is store state, so whichever is on top closes both.
  useOverlayEscape(firstBackupPrompt, dismissFirstBackupPrompt);

  // A restore rides the same run state (`operation: 'restore'`) and the restore section draws
  // it. Here it only means the runner is taken: no cancel button, progress or backup result of
  // this section's for it, whose wording would describe a backup (RU-13.5 v2 #7).
  const restoreRound = run.operation === 'restore';
  const runnerActive = isBackupRunActive(run.status);
  const active = runnerActive && !restoreRound;
  const restoreRunning = runnerActive && restoreRound;
  const progress = run.progress;
  const percent = progress?.percentDone !== undefined ? Math.round(progress.percentDone * 100) : null;

  const renderEntry = (entry: BackupPlanEntry, ignored: boolean) => (
    <li
      key={`${entry.scope}:${entry.rootPath}:${entry.name}`}
      className="flex items-center justify-between gap-2 py-1"
    >
      <span className="text-xs text-gray-700 dark:text-gray-200 font-mono [overflow-wrap:anywhere]">
        {entry.name}
        <span className="ml-1.5 text-gray-400 dark:text-gray-500">
          {t(`backup.run.scope.${entry.scope}`)}
        </span>
      </span>
      <span className="flex items-center gap-1 shrink-0">
        {ignored ? (
          <button
            type="button"
            className={buttonClass}
            disabled={isBusy}
            onClick={() => void classifyEntry(entry.scope, entry.name, null)}
          >
            <Undo2 className="w-3.5 h-3.5" />
            {t('backup.run.unclassified.undo')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={buttonClass}
              disabled={isBusy}
              onClick={() => void classifyEntry(entry.scope, entry.name, 'include')}
            >
              {t('backup.run.unclassified.include')}
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={isBusy}
              onClick={() => void classifyEntry(entry.scope, entry.name, 'ignore')}
            >
              {t('backup.run.unclassified.ignore')}
            </button>
          </>
        )}
      </span>
    </li>
  );

  return (
    <div className="space-y-3 pt-3 border-t border-gray-200 dark:border-surface-line-subtle" data-testid="backup-run-section">
      <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200">{t('backup.run.title')}</h4>

      {/* ── start / cancel ── */}
      <div className="flex flex-wrap items-center gap-2">
        {active ? (
          <button
            type="button"
            className={buttonClass}
            data-testid="backup-run-cancel"
            disabled={isBusy || run.status === 'cancelling'}
            onClick={() => void cancelRun()}
          >
            <Ban className="w-3.5 h-3.5" />
            {run.status === 'cancelling' ? t('backup.run.cancelling') : t('backup.run.cancel')}
          </button>
        ) : (
          <button
            type="button"
            className={buttonClass}
            data-testid="backup-run-start"
            disabled={isBusy || !canRun || restoreRunning}
            onClick={() => void startRun()}
          >
            {/* The pre-start check can hold the answer up to a minute (RU-13.5 v2 #23). */}
            {isStartingRun ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" data-testid="backup-run-start-spinner" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            {t('backup.run.start')}
          </button>
        )}
        {!active && isStartingRun && (
          <span className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-run-checking">
            {t('backup.run.checkingDestination')}
          </span>
        )}
        {restoreRunning && (
          <span className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-run-blocked">
            {t('backup.run.blocked.restoreRunning')}
          </span>
        )}
        {!active && !restoreRunning && !canRun && blockedReason && (
          <span className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-run-blocked">
            {blockedReason}
          </span>
        )}
        {active && run.incremental && (
          <span className="text-xs text-gray-500 dark:text-gray-400">{t('backup.run.incremental')}</span>
        )}
      </div>

      {/* ── file-history opt-in ── */}
      <label className="flex items-start gap-2 text-xs text-gray-800 dark:text-gray-100">
        <input
          type="checkbox"
          className="mt-0.5"
          data-testid="backup-file-history-toggle"
          checked={settings?.includeFileHistory === true}
          disabled={isBusy || runnerActive}
          onChange={(e) => void setIncludeFileHistory(e.target.checked)}
        />
        <span>
          {t('backup.run.fileHistory.label')}
          <span className="block text-gray-500 dark:text-gray-400">
            {t('backup.run.fileHistory.hint')}
          </span>
        </span>
      </label>

      {/* ── progress ── */}
      {active && (
        <div className="space-y-1.5" data-testid="backup-run-progress">
          <div className="h-1.5 rounded-full bg-gray-200 dark:bg-surface-line-subtle overflow-hidden">
            <div
              className="h-full bg-blue-500 transition-[width] duration-300"
              style={{ width: `${percent ?? 0}%` }}
            />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
            {percent !== null && <span>{percent}%</span>}
            {progress?.totalFiles !== undefined && (
              <span>
                {t('backup.run.progress.files', {
                  done: progress.filesDone ?? 0,
                  total: progress.totalFiles,
                })}
              </span>
            )}
            {progress?.totalBytes !== undefined && (
              <span>
                {formatBytes(progress.bytesDone ?? 0)} / {formatBytes(progress.totalBytes)}
              </span>
            )}
            {/* restic 0.19.1 never emitted an ETA on a piped run, so the line is simply absent
                rather than showing a fabricated one. */}
            {progress?.secondsRemaining !== undefined && (
              <span>
                {t('backup.run.progress.remaining', {
                  value: formatDuration(progress.secondsRemaining),
                })}
              </span>
            )}
            {progress?.errorCount ? (
              <span className="text-amber-600 dark:text-amber-400">
                {t('backup.run.progress.unreadable', { count: progress.errorCount })}
              </span>
            ) : null}
          </div>
          {progress?.currentFile && (
            <p className="text-[11px] text-gray-400 dark:text-gray-500 font-mono truncate">
              {progress.currentFile}
            </p>
          )}
        </div>
      )}

      {/* ── result ── */}
      {!restoreRound && TERMINAL.includes(run.status) && (
        <div
          className={`flex items-start gap-2 p-3 rounded-md border text-xs ${
            run.status === 'succeeded'
              ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
              : run.status === 'failed'
                ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800'
                : 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800'
          }`}
          data-testid="backup-run-result"
        >
          {run.status === 'succeeded' ? (
            <Check className="w-4 h-4 mt-0.5 text-green-500 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          )}
          <div className="space-y-1">
            <p className="text-gray-800 dark:text-gray-100">{t(`backup.run.status.${run.status}`)}</p>
            {run.result?.snapshotId && (
              <p className="text-gray-500 dark:text-gray-400 font-mono">{run.result.snapshotId}</p>
            )}
            {(run.result?.filesNew !== undefined || run.result?.dataAdded !== undefined) && (
              <p className="text-gray-500 dark:text-gray-400">
                {t('backup.run.result.files', {
                  added: run.result.filesNew ?? 0,
                  changed: run.result.filesChanged ?? 0,
                })}
                {run.result.dataAdded !== undefined && <span>{` · ${formatBytes(run.result.dataAdded)}`}</span>}
                {run.result.durationSeconds !== undefined && (
                  <span>{` · ${formatDuration(run.result.durationSeconds)}`}</span>
                )}
              </p>
            )}
            {run.status === 'cancelled' && (
              // Measured: cancelling leaves no snapshot, and the data already uploaded stays in
              // the repository without being reused. Saying so is more honest than "cancelled".
              <p className="text-gray-500 dark:text-gray-400">{t('backup.run.cancelledDetail')}</p>
            )}
            {run.failure && (
              <>
                <p className="text-red-700 dark:text-red-300">{t(RUN_REASON_KEY[run.failure.reason])}</p>
                {run.failure.errorMessage && (
                  <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                    {run.failure.errorMessage}
                  </p>
                )}
                <p className="text-gray-500 dark:text-gray-400">
                  {run.failure.retryable
                    ? t('backup.run.result.retryable')
                    : t('backup.run.result.notRetryable')}
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── redaction blocked: a defect in our own redaction, not a transient failure ── */}
      {run.report.redactionBlocked && run.report.redactionBlocked.paths.length > 0 && (
        <div
          className="flex items-start gap-2 p-3 rounded-md border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 text-xs"
          data-testid="backup-redaction-blocked"
        >
          <ShieldAlert className="w-4 h-4 mt-0.5 text-red-500 shrink-0" />
          <div className="space-y-1">
            <p className="text-red-700 dark:text-red-300">{t('backup.run.redactionBlocked.title')}</p>
            <p className="text-gray-600 dark:text-gray-300">{t('backup.run.redactionBlocked.body')}</p>
            {/* Dot-paths, never values — the point of the block is that a value is still there. */}
            <ul className="font-mono text-gray-500 dark:text-gray-400">
              {run.report.redactionBlocked.paths.map((dotPath) => (
                <li key={dotPath}>{dotPath}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* ── redaction skipped: a different thing entirely — the round still ran ── */}
      {run.report.redactionSkipped && run.report.redactionSkipped.files.length > 0 && (
        <div className="text-xs text-gray-600 dark:text-gray-300" data-testid="backup-redaction-skipped">
          <p>{t('backup.run.redactionSkipped.body')}</p>
          <ul className="font-mono text-gray-500 dark:text-gray-400 break-all">
            {run.report.redactionSkipped.files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </div>
      )}

      {/* ── unclassified entries ── */}
      {run.report.unclassified.length > 0 && (
        <div className="space-y-1" data-testid="backup-unclassified">
          <p className="text-xs text-gray-700 dark:text-gray-200">
            {t('backup.run.unclassified.title', { count: run.report.unclassified.length })}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t('backup.run.unclassified.body')}
          </p>
          <ul>{run.report.unclassified.map((entry) => renderEntry(entry, false))}</ul>
        </div>
      )}

      {run.report.ignored.length > 0 && (
        <details className="text-xs" data-testid="backup-ignored">
          <summary className="cursor-pointer text-gray-500 dark:text-gray-400">
            {t('backup.run.ignored.title', { count: run.report.ignored.length })}
          </summary>
          <ul>{run.report.ignored.map((entry) => renderEntry(entry, true))}</ul>
        </details>
      )}

      {targetsRejection && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="backup-targets-rejected">
          {t(`backup.run.rejected.${targetsRejection === 'protected-entry' ? 'protectedEntry' : 'invalidName'}`)}
        </p>
      )}

      {/* ── first-backup notice ── */}
      {firstBackupPrompt && (
        <div
          role="dialog"
          aria-label={t('backup.run.firstBackup.title')}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          data-testid="backup-first-run-dialog"
        >
          <div className="max-w-md w-full rounded-lg bg-white dark:bg-surface-sunken p-4 space-y-3 shadow-xl">
            <h4 className="text-sm font-semibold text-gray-900 dark:text-white">
              {t('backup.run.firstBackup.title')}
            </h4>
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {t('backup.run.firstBackup.body')}
            </p>
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {t('backup.run.firstBackup.background')}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={dismissFirstBackupPrompt}>
                {t('backup.run.firstBackup.cancel')}
              </button>
              <button
                type="button"
                className={buttonClass}
                data-testid="backup-first-run-confirm"
                disabled={isBusy}
                onClick={() => void startRun(true)}
              >
                {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{t('backup.run.firstBackup.confirm')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
