/**
 * BackupLossAlertBanner (Story 49.5 AC3/AC5) — surfaces an unacknowledged mass-loss alert.
 *
 * RU-13.4 v2 #12: also shows an amber notice when the check itself could not run.
 *
 * Mounted in two places: the home project list (the first thing the owner sees) and the
 * settings backup section. State comes from the backup store's status read — there is NO
 * socket event for this (SM Decision 5): immediacy is the notification channels' job
 * (web push / Telegram), and the banner refreshes whenever a status read happens.
 *
 * `autoLoad` exists for the home mount, which has no other reason to read backup status;
 * the settings mount leaves it off because the section already loads on open (one extra
 * local-file read would be harmless, but one is the number the story budgeted).
 *
 * No `id`/`htmlFor` — SettingsPage mounts its sections twice (desktop + mobile), the
 * documented trap. Individual file paths never appear here: the detailed listing is the
 * diff screen re-querying the same interval.
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { useBackupStore } from '../stores/backupStore';

interface Props {
  /** Trigger one status read on mount (the home mount's carrier — see the module note). */
  autoLoad?: boolean;
}

export function BackupLossAlertBanner({ autoLoad = false }: Props) {
  const { t, i18n } = useTranslation('common');
  const { settings, isBusy, load, acknowledgeLossAlert, dismissLossDetectionFailure } = useBackupStore();

  useEffect(() => {
    if (autoLoad) void load();
  }, [autoLoad, load]);

  const formatTime = (time?: number): string | null =>
    typeof time === 'number' ? new Date(time).toLocaleString(i18n.language) : null;

  // RU-13.4 v2 #12: the check itself could not run after a backup — that stretch was never
  // judged, which the owner must know even though nothing was found. A later check that judges
  // does not judge that stretch, so the notice stays until the owner dismisses it.
  const detectionFailure = settings?.lossDetectionFailure;
  const failureBanner = detectionFailure ? (
    <div
      role="status"
      aria-label={t('backupLossAlert.detectionFailed.title')}
      data-testid="backup-loss-detection-failed-banner"
      className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 mb-4"
    >
      <div className="flex items-start gap-3 flex-1 min-w-0">
        <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-amber-800 dark:text-amber-200">
            {t('backupLossAlert.detectionFailed.title')}
          </p>
          <p className="text-sm text-amber-700 dark:text-amber-300">
            {t('backupLossAlert.detectionFailed.message', { since: formatTime(detectionFailure.since) })}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        <Link
          to="/settings/backup"
          className="px-3 py-1.5 rounded-lg text-sm border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-colors"
        >
          {t('backupLossAlert.detectionFailed.backupLink')}
        </Link>
        <button
          onClick={() => void dismissLossDetectionFailure(detectionFailure.since)}
          disabled={isBusy}
          aria-label={t('backupLossAlert.detectionFailed.dismissAria')}
          className="px-3 py-1.5 rounded-lg text-sm border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 disabled:opacity-50 transition-colors"
        >
          {t('backupLossAlert.detectionFailed.dismiss')}
        </button>
      </div>
    </div>
  ) : null;

  const alert = settings?.lossAlert;
  if (!alert || alert.acknowledged) return failureBanner;

  const from = formatTime(alert.fromTime);
  const to = formatTime(alert.toTime);

  return (
    <>
      <div
        role="alert"
        aria-label={t('backupLossAlert.title')}
        data-testid="backup-loss-alert-banner"
        className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-4 py-3 mb-4"
      >
        <div className="flex items-start gap-3 flex-1 min-w-0">
          <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400 flex-shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-red-800 dark:text-red-200">
              {t('backupLossAlert.title')}
            </p>
            <p className="text-sm text-red-700 dark:text-red-300">
              {t('backupLossAlert.message', { count: alert.removed })}
              {from && to && (
                <span className="block text-xs text-red-600/80 dark:text-red-400/80">
                  {t('backupLossAlert.range', { from, to })}
                </span>
              )}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <Link
            to="/settings/backup"
            className="px-3 py-1.5 rounded-lg text-sm font-medium bg-red-600 hover:bg-red-700 text-white transition-colors"
          >
            {t('backupLossAlert.restoreLink')}
          </Link>
          <button
            onClick={() => void acknowledgeLossAlert(alert.fromId, alert.toId)}
            disabled={isBusy}
            aria-label={t('backupLossAlert.acknowledgeAria')}
            className="px-3 py-1.5 rounded-lg text-sm border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40 disabled:opacity-50 transition-colors"
          >
            {t('backupLossAlert.acknowledge')}
          </button>
        </div>
      </div>
      {failureBanner}
    </>
  );
}
