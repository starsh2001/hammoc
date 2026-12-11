/**
 * App-wide disk-space banner (2026-10-11) — a volume Hammoc works on is below
 * the warning threshold (Settings › Global › Disk space). Amber while low;
 * red once any volume is below the critical threshold, where script runs
 * hold their next turn until space comes back. Each row names the threshold its
 * volume is judged against — on a volume too small for the configured one, the
 * server's lowered share of its size, said so. Mounted under the header of
 * the home, project-tab and chat screens. One row per volume with a close
 * button for that warning; the feed is diskSpaceStore.
 */

import { useMemo } from 'react';
import { HardDrive, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { diskVolumeLabel } from '@hammoc/shared';
import { diskWarningKey, useDiskSpaceStore } from '../stores/diskSpaceStore';
import { formatBytes } from '../utils/formatters';

const TONE = {
  low: {
    box: 'bg-amber-100 dark:bg-amber-900/40 text-amber-900 dark:text-amber-100 border-amber-300 dark:border-amber-700',
    action: 'hover:bg-amber-200 dark:hover:bg-amber-800/60',
  },
  critical: {
    box: 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border-red-300 dark:border-red-700',
    action: 'hover:bg-red-200 dark:hover:bg-red-800/60',
  },
} as const;

export function DiskSpaceBanner() {
  const { t } = useTranslation('common');
  const status = useDiskSpaceStore((s) => s.status);
  const dismissed = useDiskSpaceStore((s) => s.dismissed);
  const dismiss = useDiskSpaceStore((s) => s.dismiss);

  const visible = useMemo(() => {
    const closed = new Set(dismissed);
    return (status?.volumes ?? []).filter((volume) => !closed.has(diskWarningKey(volume)));
  }, [status, dismissed]);

  if (!status || visible.length === 0) return null;
  const level = visible.some((volume) => volume.level === 'critical') ? 'critical' : 'low';
  const tone = TONE[level];

  return (
    <div
      role="alert"
      data-testid="disk-space-banner"
      data-level={level}
      className={`content-container banner-full-mobile w-full border-b ${tone.box}`}
    >
      {visible.map((volume) => (
        <div key={diskWarningKey(volume)} data-testid="disk-space-warning" className="flex items-center gap-2 px-4 py-2 text-sm">
          <HardDrive className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="font-medium break-words">
              {t(`diskSpace.${volume.level}.title`, {
                drive: diskVolumeLabel(volume.mount),
                free: formatBytes(volume.freeBytes),
              })}
            </p>
            <p className="text-xs break-words" data-testid="disk-space-warning-detail">
              {t(`diskSpace.${volume.level}.detail`, { threshold: formatBytes(volume.thresholdBytes) })}
              {volume.thresholdBytes < (volume.level === 'critical' ? status.criticalBytes : status.warnBytes) && (
                <>
                  {' '}
                  <span data-testid="disk-space-warning-scaled">
                    {t('diskSpace.scaledThreshold', {
                      configured: formatBytes(volume.level === 'critical' ? status.criticalBytes : status.warnBytes),
                      total: formatBytes(volume.totalBytes),
                    })}
                  </span>
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => dismiss([volume])}
            data-testid="disk-space-dismiss"
            aria-label={t('diskSpace.dismiss')}
            title={t('diskSpace.dismiss')}
            className={`flex-shrink-0 rounded p-1 ${tone.action}`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
