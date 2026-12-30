/**
 * BackupCapacitySection (Story 49.6, Epic 49)
 *
 * Settings › Backup › capacity: measured repository size + growth trend, the optional
 * guidance threshold, and the DISPLAY-ONLY manual cleanup/unlock procedure.
 *
 * Two lines this screen holds:
 *  - **No delete action exists here** (hard constraint 1). The threshold card and the
 *    procedure block contain copyable text only — Hammoc never runs `forget`/`prune`/
 *    `unlock`, and there is no button that could.
 *  - **No cleanup is the default** (hard constraint 7). The no-cleanup notice renders
 *    unconditionally, and the threshold ships unset — the card exists only after the owner
 *    sets a number.
 *
 * No `id`/`htmlFor` (the twice-mounted SettingsPage lesson); socket work stays in the store.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, Check, Copy, HardDrive, Loader2, RefreshCw } from 'lucide-react';
import type { BackupCapacityRefreshFailure, BackupMaintenanceStepId } from '@hammoc/shared';
import { useBackupStore } from '../../stores/backupStore';
import { formatDateTime, formatNumber } from '../../utils/formatters';

/**
 * Refresh failure reason → `settings` key. The verify family covers the probe causes; only
 * `unknown` gets the action-neutral line, because the verify one names verification.
 */
const CAPACITY_REASON_KEY: Record<BackupCapacityRefreshFailure, string> = {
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
  'not-ready': 'backup.capacity.notReady',
};

/** Step id → `settings` key. The server ships structure + commands; the words live here. */
const STEP_KEY: Record<BackupMaintenanceStepId, string> = {
  'env-repository': 'backup.capacity.maintenance.step.envRepository',
  'env-password': 'backup.capacity.maintenance.step.envPassword',
  'env-s3-keys': 'backup.capacity.maintenance.step.envS3Keys',
  'env-nas': 'backup.capacity.maintenance.step.envNas',
  'env-gdrive': 'backup.capacity.maintenance.step.envGdrive',
  forget: 'backup.capacity.maintenance.step.forget',
  prune: 'backup.capacity.maintenance.step.prune',
  unlock: 'backup.capacity.maintenance.step.unlock',
  'delete-locks': 'backup.capacity.maintenance.step.deleteLocks',
  'no-lock-reads': 'backup.capacity.maintenance.step.noLockReads',
};

const GIB = 1024 * 1024 * 1024;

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

/**
 * The stored threshold in the input's own unit, GB (RU-13.5 v2 #22). From 1 GB one decimal is
 * enough; below it a fixed decimal count rounds small thresholds to "0" — a value that can
 * never be stored — so those keep three significant digits (1074 B → "0.000001"). One rule
 * alone does not fit both ends: significant digits would cut 1234 GB to "1,230".
 */
function formatThresholdGb(bytes: number): string {
  const gb = bytes / GIB;
  return gb >= 1
    ? formatNumber(gb, { maximumFractionDigits: 1 })
    : formatNumber(gb, { maximumSignificantDigits: 3 });
}

interface Props {
  buttonClass: string;
  inputClass: string;
  labelClass: string;
}

export function BackupCapacitySection({ buttonClass, inputClass, labelClass }: Props) {
  const { t } = useTranslation('settings');
  const {
    settings,
    isBusy,
    capacityError,
    isCapacityRefreshing,
    refreshCapacity,
    setCapacityThreshold,
    maintenanceGuidance,
    maintenanceError,
    isMaintenanceLoading,
    loadMaintenanceGuidance,
  } = useBackupStore();

  const [thresholdDraft, setThresholdDraft] = useState('');
  const [procedureOpen, setProcedureOpen] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);

  const capacity = settings?.capacity;
  const last = capacity?.last;
  const warnBytes = settings?.capacityThresholds?.warnBytes;
  const thresholdExceeded =
    typeof warnBytes === 'number' && last !== undefined && last.totalBytes > warnBytes;

  const saveThreshold = () => {
    const gb = Number.parseFloat(thresholdDraft);
    if (!Number.isFinite(gb) || gb <= 0) return;
    void setCapacityThreshold(Math.round(gb * GIB));
    setThresholdDraft('');
  };

  // The procedure's commands name one repository (destination + machine id). Read them afresh
  // on every opening, and again if that repository changes while open — a copy kept from an
  // earlier read would point `forget`/`prune`/`unlock` at a repository no longer in use
  // (RU-13.5 v2 #5).
  const repositoryKey = JSON.stringify([settings?.machineId ?? null, settings?.destination ?? null]);
  useEffect(() => {
    if (procedureOpen) void loadMaintenanceGuidance();
  }, [procedureOpen, repositoryKey, loadMaintenanceGuidance]);

  const openProcedure = () => setProcedureOpen((open) => !open);

  // The check is shown only once the clipboard took the text: on plain-HTTP LAN access there
  // is no clipboard API at all, and a write can be refused (RU-13.5 v2 #6).
  const copyCommand = async (command: string) => {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(command);
    } catch {
      toast.error(t('backup.copyFailed'));
      return;
    }
    setCopiedCommand(command);
    window.setTimeout(() => setCopiedCommand((current) => (current === command ? null : current)), 2000);
  };

  return (
    <div
      className="space-y-3 pt-3 border-t border-gray-200 dark:border-surface-line-subtle"
      data-testid="backup-capacity-section"
    >
      <h4 className="flex items-center gap-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200">
        <HardDrive className="w-3.5 h-3.5" />
        {t('backup.capacity.title')}
      </h4>

      {/* ── measured size + trend ── */}
      <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-gray-500 dark:text-gray-400">{t('backup.capacity.current')}</dt>
          <dd className="text-gray-900 dark:text-white font-medium" data-testid="backup-capacity-current">
            {last ? formatBytes(last.totalBytes) : t('backup.capacity.noMeasurement')}
          </dd>
          {last && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">{t('backup.capacity.measuredAt')}</dt>
              <dd className="text-gray-900 dark:text-white" data-testid="backup-capacity-measured-at">
                {formatDateTime(last.measuredAt)}
                {typeof last.snapshotCount === 'number' && (
                  <span className="text-gray-500 dark:text-gray-400">
                    {' · '}
                    {t('backup.capacity.snapshots', { count: last.snapshotCount })}
                  </span>
                )}
              </dd>
            </>
          )}
          {capacity?.monthlyGrowthBytes !== undefined && (
            <>
              <dt className="text-gray-500 dark:text-gray-400">{t('backup.capacity.monthlyGrowth')}</dt>
              <dd className="text-gray-900 dark:text-white" data-testid="backup-capacity-growth">
                {t('backup.capacity.monthlyGrowthValue', {
                  size: formatBytes(Math.max(capacity.monthlyGrowthBytes, 0)),
                })}
              </dd>
            </>
          )}
        </dl>
        <button
          type="button"
          className={buttonClass}
          data-testid="backup-capacity-refresh"
          disabled={isCapacityRefreshing}
          onClick={() => void refreshCapacity()}
          aria-label={t('backup.capacity.refreshAriaLabel')}
        >
          {isCapacityRefreshing ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5" />
          )}
          <span>{t('backup.capacity.refresh')}</span>
        </button>
      </div>

      {capacityError && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="backup-capacity-error">
          {t(CAPACITY_REASON_KEY[capacityError.reason])}
          {capacityError.errorMessage && (
            <span className="block text-gray-500 dark:text-gray-400 font-mono">
              {capacityError.errorMessage}
            </span>
          )}
        </p>
      )}

      {/* Always visible (hard constraint 7): no cleanup IS the default at this workload. */}
      <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="backup-capacity-no-cleanup-note">
        {t('backup.capacity.noCleanupDefault')}
      </p>

      {/* ── threshold (default unset — no card) ── */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="block">
          <span className={labelClass}>{t('backup.capacity.threshold')}</span>
          <input
            type="number"
            min="0"
            step="any"
            className={inputClass}
            data-testid="backup-capacity-threshold-input"
            placeholder={
              typeof warnBytes === 'number'
                ? formatThresholdGb(warnBytes)
                : t('backup.capacity.thresholdPlaceholder')
            }
            value={thresholdDraft}
            disabled={isBusy}
            onChange={(e) => setThresholdDraft(e.target.value)}
          />
        </label>
        <button
          type="button"
          className={buttonClass}
          data-testid="backup-capacity-threshold-save"
          disabled={isBusy || thresholdDraft.trim() === ''}
          onClick={saveThreshold}
        >
          {t('backup.capacity.thresholdSave')}
        </button>
        {typeof warnBytes === 'number' && (
          <button
            type="button"
            className={buttonClass}
            data-testid="backup-capacity-threshold-clear"
            disabled={isBusy}
            onClick={() => void setCapacityThreshold(null)}
          >
            {t('backup.capacity.thresholdClear')}
          </button>
        )}
      </div>

      {/* ── guidance card (AC2) — words only, zero actions ── */}
      {thresholdExceeded && (
        <div
          className="flex items-start gap-2 p-3 rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800"
          data-testid="backup-capacity-card"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          <p className="text-xs text-amber-700 dark:text-amber-300">
            {t('backup.capacity.thresholdCard', {
              size: formatBytes(last.totalBytes),
              threshold: formatBytes(warnBytes),
            })}
          </p>
        </div>
      )}

      {/* ── manual procedure (AC3/AC4) — display-only strings ── */}
      <div className="space-y-2">
        <button
          type="button"
          className={buttonClass}
          data-testid="backup-capacity-maintenance-toggle"
          onClick={openProcedure}
        >
          {procedureOpen ? t('backup.capacity.maintenance.hide') : t('backup.capacity.maintenance.show')}
        </button>

        {procedureOpen && (
          <div
            className="space-y-3 p-3 rounded-md border border-gray-200 dark:border-surface-line-subtle"
            data-testid="backup-capacity-maintenance"
          >
            <p className="text-xs text-gray-700 dark:text-gray-200 font-medium">
              {t('backup.capacity.maintenance.title')}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t('backup.capacity.maintenance.description')}
            </p>

            {isMaintenanceLoading && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
            {maintenanceError && (
              <p className="text-xs text-red-600 dark:text-red-400" data-testid="backup-capacity-maintenance-error">
                {maintenanceError === 'not-ready'
                  ? t('backup.capacity.notReady')
                  : t('backup.capacity.maintenance.loadFailed')}
              </p>
            )}

            {maintenanceGuidance && (
              <ol className="space-y-2 list-decimal list-inside">
                {maintenanceGuidance.steps.map((step) => (
                  <li key={step.id} className="text-xs text-gray-700 dark:text-gray-200">
                    {t(STEP_KEY[step.id])}
                    {step.commands.length > 0 && (
                      <div className="mt-1 space-y-1">
                        {step.commands.map((command) => (
                          <div
                            key={command}
                            className="flex items-center gap-1.5 p-1.5 rounded bg-gray-100 dark:bg-surface-deep"
                          >
                            <code className="flex-1 font-mono text-[11px] [overflow-wrap:anywhere] text-gray-800 dark:text-gray-100">
                              {command}
                            </code>
                            <button
                              type="button"
                              className="p-1 text-gray-500 hover:text-gray-800 dark:hover:text-gray-100"
                              aria-label={t('backup.capacity.maintenance.copyAriaLabel')}
                              onClick={() => void copyCommand(command)}
                            >
                              {copiedCommand === command ? (
                                <Check className="w-3.5 h-3.5 text-green-500" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            )}

            <p className="text-xs text-gray-500 dark:text-gray-400">
              <a
                href="https://github.com/starsh2001/hammoc/blob/main/docs/MANUAL.md"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {t('backup.capacity.maintenance.manualLink')}
              </a>
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
