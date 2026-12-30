/**
 * HamiSummaryChips — the representative's 60.5 summary as chips (BS-45): notifications
 * (the cards waiting for a choice and the unread news as one — 2026-12-23; a waiting
 * card tints it the question-waiting cyan) and in progress. Zero counts are left out;
 * nothing at all renders nothing.
 */

import { useTranslation } from 'react-i18next';
import { Bell } from 'lucide-react';
import type { RepresentativeSummary } from '@hammoc/shared';

interface HamiSummaryChipsProps {
  summary: RepresentativeSummary | undefined;
  className?: string;
}

export function HamiSummaryChips({ summary, className = '' }: HamiSummaryChipsProps) {
  const { t } = useTranslation('common');
  const decisions = summary?.decisions ?? 0;
  const notifications = decisions + (summary?.unread ?? 0);
  const inProgress = summary?.inProgress ?? 0;
  if (notifications + inProgress === 0) return null;

  const plain = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-gray-100 text-gray-700 dark:bg-surface-sunken dark:text-gray-300';
  return (
    <div className={`flex flex-wrap items-center gap-2 text-sm ${className}`} data-testid="hami-summary-chips">
      {notifications > 0 && (
        <span
          className={decisions > 0
            ? 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-medium bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-200'
            : plain}
        >
          <Bell className="w-3.5 h-3.5" aria-hidden="true" />
          {t('dashboard.representativeNotifications', { count: notifications })}
        </span>
      )}
      {inProgress > 0 && (
        <span className={plain}>
          <span className="w-1.5 h-1.5 rounded-full bg-green-500 dark:bg-green-400" aria-hidden="true" />
          {t('dashboard.representativeInProgress', { count: inProgress })}
        </span>
      )}
    </div>
  );
}
