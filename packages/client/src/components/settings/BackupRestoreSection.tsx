/**
 * BackupRestoreSection (Story 49.4, Epic 49)
 *
 * Settings › Backup › the READING half of the repository: snapshot list, two-point diff, and
 * the restore wizard (point-in-time by default — hard constraint 5), plus the post-restore
 * "what is empty" guidance.
 *
 * Rendered inside {@link BackupSettingsSection}, alongside the run/schedule sections — the
 * owner restores from the same place they configured.
 *
 * ## Server enforces, screen explains
 *
 * Every gate — foreign-machine, overwrite confirmation, active sessions — is enforced by the
 * server; the lock icons and disabled buttons here are a courtesy. The rejection panel is the
 * real feedback loop.
 *
 * ## No `id`/`htmlFor` (49.1's twice-mounted lesson), socket subscription refcounted in the
 * store — same rules as BackupRunSection, same reasons.
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Ban,
  Check,
  FileClock,
  GitCompare,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type {
  BackupRestoreGuidanceItem,
  BackupRestoreMode,
  BackupRestoreRejection,
  BackupRunFailureReason,
  BackupSnapshotSummary,
} from '@hammoc/shared';
import { useBackupStore, isBackupRunActive } from '../../stores/backupStore';
import { formatDateTime } from '../../utils/formatters';

/**
 * Failure reason → `settings` key (the verify family — restore failures share the causes).
 * `unknown` is action-neutral here because the verify line names verification; the snapshot
 * list and diff use their own action line for it instead (see `reasonOrFallback`).
 */
const RESTORE_REASON_KEY: Record<BackupRunFailureReason, string> = {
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
  unknown: 'backup.unknownFailure',
  'redaction-leak': 'backup.run.reason.redactionLeak',
};

/** A named reason's line, or the action's own line when the cause is missing or unknown. */
function reasonOrFallback(reason: BackupRunFailureReason | undefined, fallbackKey: string): string {
  return reason && reason !== 'unknown' ? RESTORE_REASON_KEY[reason] : fallbackKey;
}

const REJECTION_KEY: Record<BackupRestoreRejection, string> = {
  'foreign-machine': 'backup.restore.rejected.foreignMachine',
  'active-sessions': 'backup.restore.rejected.activeSessions',
  overlap: 'backup.restore.rejected.overlap',
  'not-ready': 'backup.restore.rejected.notReady',
  'confirm-required': 'backup.restore.rejected.confirmRequired',
  'invalid-target': 'backup.restore.rejected.invalidTarget',
  'snapshot-missing': 'backup.restore.rejected.snapshotMissing',
  // Story BS-35: a project relocation is rewriting the records a restore would overwrite.
  relocating: 'backup.restore.rejected.relocating',
};

const GUIDANCE_KIND_KEY: Record<BackupRestoreGuidanceItem['kind'], string> = {
  'credential-file': 'backup.restore.guidance.credentialFile',
  'redacted-field': 'backup.restore.guidance.redactedField',
  'web-push': 'backup.restore.guidance.webPush',
  tls: 'backup.restore.guidance.tls',
  'claude-login': 'backup.restore.guidance.claudeLogin',
  'codex-login': 'backup.restore.guidance.codexLogin',
  'auth-secrets': 'backup.restore.guidance.authSecrets',
  unclassified: 'backup.restore.guidance.unclassified',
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

interface Props {
  buttonClass: string;
  inputClass: string;
  labelClass: string;
}

export function BackupRestoreSection({ buttonClass, inputClass, labelClass }: Props) {
  const { t } = useTranslation('settings');
  const {
    run,
    isBusy,
    snapshots,
    snapshotsError,
    isSnapshotsLoading,
    diff,
    diffError,
    isDiffLoading,
    restoreRejection,
    restoreActiveSessions,
    restoreRoundSuperseded,
    loadSnapshots,
    loadDiff,
    clearDiff,
    startRestore,
    cancelRestore,
  } = useBackupStore();

  const [opened, setOpened] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<BackupRestoreMode>('in-place');
  const [folderPath, setFolderPath] = useState('');
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [excludedPaths, setExcludedPaths] = useState<ReadonlySet<string>>(new Set());
  const [compareFrom, setCompareFrom] = useState('');
  const [compareTo, setCompareTo] = useState('');

  const selected: BackupSnapshotSummary | undefined = useMemo(
    () => snapshots?.find((snapshot) => snapshot.id === selectedId),
    [snapshots, selectedId],
  );

  const restoreRun = run.operation === 'restore';
  // The finished round's result and guidance belong to the latest attempt only when no newer
  // attempt (in flight, or refused) stands in front of them — see the store field.
  const showRestoreOutcome = restoreRun && !restoreRoundSuperseded;
  const restoreActive = restoreRun && isBackupRunActive(run.status);
  const percent =
    run.progress?.percentDone !== undefined ? Math.round(run.progress.percentDone * 100) : null;

  const openList = () => {
    setOpened(true);
    if (!snapshots && !isSnapshotsLoading) void loadSnapshots();
  };

  const selectSnapshot = (snapshot: BackupSnapshotSummary) => {
    setSelectedId(snapshot.id);
    setConfirmOverwrite(false);
    setExcludedPaths(new Set());
  };

  const toggleExcluded = (p: string) => {
    setExcludedPaths((current) => {
      const next = new Set(current);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const includedPaths = selected ? selected.paths.filter((p) => !excludedPaths.has(p)) : [];
  const partialSelection = selected ? includedPaths.length !== selected.paths.length : false;
  const canStart =
    !!selected &&
    !selected.foreign &&
    includedPaths.length > 0 &&
    (mode === 'folder' ? folderPath.trim().length > 0 : confirmOverwrite);

  const handleStart = () => {
    if (!selected) return;
    void startRestore({
      snapshotId: selected.id,
      mode,
      ...(mode === 'folder' ? { targetPath: folderPath.trim() } : { confirmOverwrite }),
      ...(partialSelection ? { includePaths: includedPaths } : {}),
    });
  };

  const hasForeign = snapshots?.some((snapshot) => snapshot.foreign) === true;

  return (
    <div
      className="space-y-3 pt-3 border-t border-gray-200 dark:border-surface-line-subtle"
      data-testid="backup-restore-section"
    >
      <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 flex items-center gap-1.5">
        <FileClock className="w-3.5 h-3.5" />
        {t('backup.restore.title')}
      </h4>
      <p className="text-xs text-gray-500 dark:text-gray-400">{t('backup.restore.description')}</p>

      {!opened ? (
        <button type="button" className={buttonClass} data-testid="backup-restore-open" onClick={openList}>
          <RefreshCw className="w-3.5 h-3.5" />
          {t('backup.restore.openList')}
        </button>
      ) : (
        <>
          {/* ── snapshot list (read-only — there is deliberately no delete anywhere) ── */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={buttonClass}
              data-testid="backup-restore-refresh"
              disabled={isSnapshotsLoading}
              onClick={() => void loadSnapshots()}
            >
              {isSnapshotsLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>{t('backup.restore.refresh')}</span>
            </button>
          </div>

          {snapshotsError && (
            <div
              className="flex items-start gap-2 p-3 rounded-md bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-xs"
              data-testid="backup-snapshots-error"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 text-red-500 shrink-0" />
              <div className="space-y-1">
                <p className="text-red-700 dark:text-red-300">
                  {t(reasonOrFallback(snapshotsError.reason, 'backup.restore.listFailed'))}
                </p>
                {snapshotsError.errorMessage && (
                  <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                    {snapshotsError.errorMessage}
                  </p>
                )}
              </div>
            </div>
          )}

          {snapshots && snapshots.length === 0 && (
            <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-snapshots-empty">
              {t('backup.restore.empty')}
            </p>
          )}

          {snapshots && snapshots.length > 0 && (
            <ul className="space-y-1" data-testid="backup-snapshot-list">
              {snapshots.map((snapshot, index) => {
                const older = snapshots[index + 1];
                const isSelected = snapshot.id === selectedId;
                return (
                  <li
                    key={snapshot.id}
                    className={`rounded-md border p-2 text-xs ${
                      isSelected
                        ? 'border-blue-400 bg-blue-50 dark:bg-blue-900/20'
                        : 'border-gray-200 dark:border-surface-line-subtle'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="backup-restore-snapshot"
                          checked={isSelected}
                          disabled={snapshot.foreign || restoreActive}
                          onChange={() => selectSnapshot(snapshot)}
                        />
                        <span className="text-gray-800 dark:text-gray-100">
                          {snapshot.time ? formatDateTime(snapshot.time) : t('backup.restore.unknownTime')}
                        </span>
                      </label>
                      <span className="font-mono text-gray-500 dark:text-gray-400">
                        {snapshot.shortId ?? snapshot.id.slice(0, 8)}
                      </span>
                      {snapshot.sizeBytes !== undefined && (
                        <span className="text-gray-500 dark:text-gray-400">{formatBytes(snapshot.sizeBytes)}</span>
                      )}
                      {snapshot.fileCount !== undefined && (
                        <span className="text-gray-500 dark:text-gray-400">
                          {t('backup.restore.fileCount', { count: snapshot.fileCount })}
                        </span>
                      )}
                      {snapshot.foreign && (
                        <span
                          className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400"
                          data-testid="backup-snapshot-foreign"
                        >
                          <Lock className="w-3 h-3" />
                          {t('backup.restore.foreign')}
                        </span>
                      )}
                      {older && (
                        <button
                          type="button"
                          className={buttonClass}
                          disabled={isDiffLoading}
                          onClick={() => void loadDiff(older.id, snapshot.id)}
                        >
                          <GitCompare className="w-3 h-3" />
                          {t('backup.restore.diffPrevious')}
                        </button>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-gray-400 dark:text-gray-500 truncate">
                      {t('backup.restore.targets', { count: snapshot.paths.length })}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}

          {hasForeign && (
            <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-foreign-explanation">
              {t('backup.restore.foreignExplanation')}
            </p>
          )}

          {/* ── arbitrary two-point comparison ── */}
          {snapshots && snapshots.length > 1 && (
            <div className="flex flex-wrap items-end gap-2" data-testid="backup-diff-pick">
              <label className="block">
                <span className={labelClass}>{t('backup.restore.diffFrom')}</span>
                <select className={inputClass} value={compareFrom} onChange={(e) => setCompareFrom(e.target.value)}>
                  <option value="">—</option>
                  {snapshots.map((snapshot) => (
                    <option key={snapshot.id} value={snapshot.id}>
                      {snapshot.shortId ?? snapshot.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className={labelClass}>{t('backup.restore.diffTo')}</span>
                <select className={inputClass} value={compareTo} onChange={(e) => setCompareTo(e.target.value)}>
                  <option value="">—</option>
                  {snapshots.map((snapshot) => (
                    <option key={snapshot.id} value={snapshot.id}>
                      {snapshot.shortId ?? snapshot.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className={buttonClass}
                disabled={isDiffLoading || !compareFrom || !compareTo || compareFrom === compareTo}
                onClick={() => void loadDiff(compareFrom, compareTo)}
              >
                <GitCompare className="w-3.5 h-3.5" />
                {t('backup.restore.diffRun')}
              </button>
            </div>
          )}

          {/* ── diff panel ── */}
          {isDiffLoading && (
            <p className="text-xs text-gray-500 dark:text-gray-400">
              <Loader2 className="inline w-3 h-3 animate-spin mr-1" />
              {t('backup.restore.diffLoading')}
            </p>
          )}
          {diffError && (
            <p className="text-xs text-red-600 dark:text-red-400" data-testid="backup-diff-error">
              {t(reasonOrFallback(diffError.reason, 'backup.restore.diffFailed'))}
              {diffError.errorMessage && (
                <span className="block text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                  {diffError.errorMessage}
                </span>
              )}
            </p>
          )}
          {diff && (
            <div
              className="p-3 rounded-md border border-gray-200 dark:border-surface-line-subtle text-xs space-y-1.5"
              data-testid="backup-diff-panel"
            >
              <div className="flex items-center justify-between">
                <p className="text-gray-800 dark:text-gray-100">
                  {t('backup.restore.diffSummary', {
                    added: diff.added,
                    removed: diff.removed,
                    changed: diff.changed,
                  })}
                </p>
                <button type="button" className={buttonClass} onClick={clearDiff}>
                  {t('backup.restore.diffClose')}
                </button>
              </div>
              {diff.entries.length > 0 && (
                <ul className="max-h-40 overflow-y-auto font-mono text-[11px] text-gray-500 dark:text-gray-400 space-y-0.5">
                  {diff.entries.map((entry) => (
                    <li key={`${entry.kind}:${entry.path}`} className="truncate">
                      <span
                        className={
                          entry.kind === 'added'
                            ? 'text-green-600 dark:text-green-400'
                            : entry.kind === 'removed'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-amber-600 dark:text-amber-400'
                        }
                      >
                        {entry.kind === 'added' ? '+' : entry.kind === 'removed' ? '−' : 'M'}
                      </span>{' '}
                      {entry.path}
                    </li>
                  ))}
                </ul>
              )}
              {diff.entriesTruncated && (
                <p className="text-gray-400 dark:text-gray-500">{t('backup.restore.diffTruncated')}</p>
              )}
            </div>
          )}

          {/* ── restore wizard ── */}
          {selected && !selected.foreign && !restoreActive && (
            <div
              className="space-y-3 p-3 rounded-md border border-gray-200 dark:border-surface-line-subtle"
              data-testid="backup-restore-wizard"
            >
              <p className="text-xs text-gray-700 dark:text-gray-200">
                {t('backup.restore.wizardTitle', {
                  id: selected.shortId ?? selected.id.slice(0, 8),
                })}
              </p>

              {/* mode */}
              <div className="flex gap-2" role="radiogroup" aria-label={t('backup.restore.mode')}>
                {(['in-place', 'folder'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={mode === value}
                    onClick={() => setMode(value)}
                    className={`px-3 py-1 rounded-md text-xs border transition-colors ${
                      mode === value
                        ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-400 text-blue-700 dark:text-blue-300'
                        : 'border-gray-300 dark:border-surface-line-strong text-gray-600 dark:text-gray-300'
                    }`}
                  >
                    {t(value === 'in-place' ? 'backup.restore.modeInPlace' : 'backup.restore.modeFolder')}
                  </button>
                ))}
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {mode === 'in-place'
                  ? t('backup.restore.inPlaceHint')
                  : t('backup.restore.folderHint')}
              </p>

              {mode === 'folder' && (
                <label className="block sm:max-w-md">
                  <span className={labelClass}>{t('backup.restore.folderPath')}</span>
                  <input
                    className={inputClass}
                    data-testid="backup-restore-folder-path"
                    value={folderPath}
                    onChange={(e) => setFolderPath(e.target.value)}
                    placeholder={t('backup.restore.folderPlaceholder')}
                  />
                </label>
              )}

              {/* explicit per-target selection (AC4's include restore) */}
              <details className="text-xs">
                <summary className="cursor-pointer text-gray-500 dark:text-gray-400">
                  {t('backup.restore.selectTargets', {
                    selected: includedPaths.length,
                    total: selected.paths.length,
                  })}
                </summary>
                <ul className="mt-1 space-y-0.5 max-h-40 overflow-y-auto">
                  {selected.paths.map((p) => (
                    <li key={p}>
                      <label className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={!excludedPaths.has(p)}
                          onChange={() => toggleExcluded(p)}
                        />
                        <span className="font-mono break-all text-gray-600 dark:text-gray-300">{p}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </details>

              {mode === 'in-place' && (
                <label className="flex items-start gap-2 text-xs text-gray-800 dark:text-gray-100">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    data-testid="backup-restore-confirm-overwrite"
                    checked={confirmOverwrite}
                    onChange={(e) => setConfirmOverwrite(e.target.checked)}
                  />
                  <span>
                    {t('backup.restore.confirmOverwrite')}
                    <span className="block text-gray-500 dark:text-gray-400">
                      {t('backup.restore.mergeSemantics')}
                    </span>
                  </span>
                </label>
              )}

              <button
                type="button"
                className={buttonClass}
                data-testid="backup-restore-start"
                disabled={isBusy || !canStart}
                onClick={handleStart}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t('backup.restore.start')}
              </button>
            </div>
          )}

        </>
      )}

      {/* The restore round's own display stays outside the list (RU-13.5 v2 verify14 #19): a
          freshly opened screen or another tab has the round in the store already, and the
          cancel button, the "partly restored — run it again" note and the post-restore
          guidance must not wait for the owner to open the snapshot list first. */}
      {/* ── refusal panel ── */}
      {restoreRejection && (
        <div
          className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-xs"
          data-testid="backup-restore-rejected"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          <div className="space-y-1">
            <p className="text-amber-700 dark:text-amber-300">{t(REJECTION_KEY[restoreRejection])}</p>
            {restoreRejection === 'foreign-machine' && (
              <p className="text-gray-600 dark:text-gray-300">{t('backup.restore.foreignExplanation')}</p>
            )}
            {restoreRejection === 'active-sessions' && restoreActiveSessions && (
              <p className="text-gray-600 dark:text-gray-300">
                {t('backup.restore.activeSessionsDetail', { count: restoreActiveSessions.count })}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ── restore progress (rides backup:progress with operation='restore') ── */}
      {restoreActive && (
        <div className="space-y-1.5" data-testid="backup-restore-progress">
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-700 dark:text-gray-200">
              {t('backup.restore.running', { id: run.restoreDetail?.snapshotId ?? '' })}
            </span>
            <button
              type="button"
              className={buttonClass}
              data-testid="backup-restore-cancel"
              disabled={isBusy || run.status === 'cancelling'}
              onClick={() => void cancelRestore()}
            >
              <Ban className="w-3.5 h-3.5" />
              {run.status === 'cancelling' ? t('backup.run.cancelling') : t('backup.run.cancel')}
            </button>
          </div>
          <div className="h-1.5 rounded-full bg-gray-200 dark:bg-surface-line-subtle overflow-hidden">
            <div
              className="h-full bg-blue-500 transition-[width] duration-300"
              style={{ width: `${percent ?? 0}%` }}
            />
          </div>
          <div className="flex flex-wrap gap-x-3 text-xs text-gray-500 dark:text-gray-400">
            {percent !== null && <span>{percent}%</span>}
            {run.progress?.filesDone !== undefined && (
              <span>{t('backup.restore.filesRestored', { count: run.progress.filesDone })}</span>
            )}
            {run.progress?.errorCount ? (
              <span className="text-amber-600 dark:text-amber-400">
                {t('backup.restore.unwritable', { count: run.progress.errorCount })}
              </span>
            ) : null}
          </div>
        </div>
      )}

      {/* ── restore result ── */}
      {showRestoreOutcome && !restoreActive && run.status !== 'idle' && (
        <div
          className={`flex items-start gap-2 p-3 rounded-md border text-xs ${
            run.status === 'succeeded'
              ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
              : run.status === 'failed'
                ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800'
                : 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800'
          }`}
          data-testid="backup-restore-result"
        >
          {run.status === 'succeeded' ? (
            <Check className="w-4 h-4 mt-0.5 text-green-500 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          )}
          <div className="space-y-1">
            <p className="text-gray-800 dark:text-gray-100">
              {t(`backup.restore.status.${run.status}`)}
            </p>
            {run.result?.snapshotId && (
              <p className="text-gray-500 dark:text-gray-400 font-mono">{run.result.snapshotId}</p>
            )}
            {run.status === 'cancelled' && (
              // Measured (spike 49.4 §0.5): a cancelled restore leaves a MIXED state, and
              // re-running the same restore resumes past already-restored files.
              <p className="text-gray-500 dark:text-gray-400">{t('backup.restore.cancelledDetail')}</p>
            )}
            {run.failure && (
              <p className="text-red-700 dark:text-red-300">
                {t(RESTORE_REASON_KEY[run.failure.reason])}
              </p>
            )}
            {run.failure?.errorMessage && (
              <p className="text-gray-500 dark:text-gray-400 font-mono [overflow-wrap:anywhere]">
                {run.failure.errorMessage}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ── post-restore guidance (AC8) ── */}
      {showRestoreOutcome && run.restoreGuidance && (
        <div
          className="space-y-2 p-3 rounded-md border border-gray-200 dark:border-surface-line-subtle text-xs"
          data-testid="backup-restore-guidance"
        >
          <p className="font-semibold text-gray-800 dark:text-gray-100">
            {run.restoreDetail?.mode === 'folder'
              ? t('backup.restore.guidance.folderTitle')
              : t('backup.restore.guidance.title')}
          </p>
          <ul className="space-y-1.5">
            {run.restoreGuidance.items.map((item) => (
              <li key={item.kind} className="flex items-start gap-2">
                {item.state === 'empty' ? (
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 text-amber-500 shrink-0" />
                ) : (
                  <Check className="w-3.5 h-3.5 mt-0.5 text-green-500 shrink-0" />
                )}
                <span>
                  <span className="text-gray-800 dark:text-gray-100">
                    {t(`${GUIDANCE_KIND_KEY[item.kind]}.title`)}
                  </span>{' '}
                  <span className="text-gray-500 dark:text-gray-400">
                    {item.state === 'empty'
                      ? t(`${GUIDANCE_KIND_KEY[item.kind]}.empty`)
                      : t('backup.restore.guidance.kept')}
                  </span>
                  {item.detail && item.detail.length > 0 && (
                    <span className="block font-mono text-[11px] text-gray-400 dark:text-gray-500 break-all">
                      {item.detail.join(' · ')}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {!run.restoreGuidance.planReportAvailable && (
            <p className="text-gray-400 dark:text-gray-500">
              {t('backup.restore.guidance.noPlanReport')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
