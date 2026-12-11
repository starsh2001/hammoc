/**
 * HamiSummaryChips — the representative's 60.5 summary as chips (BS-45): to decide
 * (in the question-waiting cyan), in progress, unread news (Story 63.2). Zero
 * counts are left out; nothing at all renders nothing.
 */

import { useTranslation } from 'react-i18next';
import { ClipboardCheck, Inbox } from 'lucide-react';
import type { RepresentativeSummary } from '@hammoc/shared';

interface HamiSummaryChipsProps {
  summary: RepresentativeSummary | undefined;
  className?: string;
}

export function HamiSummaryChips({ summary, className = '' }: HamiSummaryChipsProps) {
  const { t } = useTranslation('common');
  const decisions = summary?.decisions ?? 0;
  const inProgress = summary?.inProgress ?? 0;
  const unread = summary?.unread ?? 0;
  if (decisions + inProgress + unread === 0) return null;

  const plain = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-gray-100 text-gray-700 dark:bg-surface-sunken dark:text-gray-300';
  return (
    <div className={`flex flex-wrap items-center gap-2 text-sm ${className}`} data-testid="hami-summary-chips">
      {decisions > 0 && (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-medium bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-200">
          <ClipboardCheck className="w-3.5 h-3.5" aria-hidden="true" />
          {t('dashboard.representativeDecisions', { count: decisions })}
        </span>
      )}
      {inProgress > 0 && (
        <span className={plain}>
          <span className="w-1.5 h-1.5 rounded-full bg-green-500 dark:bg-green-400" aria-hidden="true" />
          {t('dashboard.representativeInProgress', { count: inProgress })}
        </span>
      )}
      {unread > 0 && (
        <span className={plain}>
          <Inbox className="w-3.5 h-3.5" aria-hidden="true" />
          {t('dashboard.representativeUnread', { count: unread })}
        </span>
      )}
    </div>
  );
}
