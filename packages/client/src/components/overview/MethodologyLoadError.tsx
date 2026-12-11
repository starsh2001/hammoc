/**
 * MethodologyLoadError - shared status-fetch failure surface for the three
 * methodology overlays (BMad / GroveSpec / WeaveDoc). [Source: ISSUE-124]
 *
 * The failure face depends on what the screen already holds:
 *  - No cached status → the red full error card (there is nothing below to trust).
 *  - Cached status visible → a compact disclosure that the cards below are the
 *    last successful read, so stale content never wears a fresh face.
 *
 * One component instead of three page-local copies — the per-overlay drift the
 * issue traced came from the duplication itself, not from the shared hook.
 */

import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { OverviewNotice } from './OverviewNotice';

interface MethodologyLoadErrorProps {
  /** Overlay-branded headline for the hard-failure card (e.g. "BMad 현황 로드 실패"). */
  title: string;
  error: string;
  retry: () => void;
  /** Whether cached status is rendered below — picks stale notice over error card. */
  hasData: boolean;
}

export function MethodologyLoadError({ title, error, retry, hasData }: MethodologyLoadErrorProps) {
  const { t } = useTranslation('common');

  if (hasData) {
    return (
      <div
        role="alert"
        data-testid="methodology-stale-notice"
        className="flex items-start gap-2"
      >
        <OverviewNotice title={t('overview.staleRefreshNotice')} className="flex-1 min-w-0">
          <p>{error}</p>
        </OverviewNotice>
        <button
          onClick={retry}
          className="min-h-10 text-xs px-3 py-2 text-gray-700 dark:text-gray-300 rounded-lg border border-gray-200 dark:border-surface-line hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors flex-shrink-0"
        >
          {t('button.retry')}
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-testid="methodology-load-error"
      className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4"
    >
      <div className="flex items-center gap-2 mb-2">
        <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400" />
        <span className="text-sm font-medium text-red-800 dark:text-red-200">{title}</span>
      </div>
      <p className="text-xs text-red-700 dark:text-red-300 mb-2">{error}</p>
      <button
        onClick={retry}
        className="text-xs px-3 py-1 bg-red-100 dark:bg-red-800/30 text-red-700 dark:text-red-300 rounded hover:bg-red-200 dark:hover:bg-red-800/50 transition-colors"
      >
        {t('button.retry')}
      </button>
    </div>
  );
}
