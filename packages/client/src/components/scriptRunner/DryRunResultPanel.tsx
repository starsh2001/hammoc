/**
 * Dry-run result (Story 54.3, AC2) — how the previewed path ended plus its
 * execution tree (the same tree component as a live instance; dry-run
 * children nest). The assurance note is the 52.6 definition: one mock
 * path's preview, never a check of every branch.
 */

import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { RunnerDryRunResult } from '@hammoc/shared';
import { RunnerTraceTree } from './RunnerTraceTree';

interface Props {
  label: string;
  result: RunnerDryRunResult;
  onClose: () => void;
}

export function DryRunResultPanel({ label, result, onClose }: Props) {
  const { t } = useTranslation('common');
  const { outcome } = result;
  return (
    <section
      className="rounded-lg border border-violet-300 dark:border-violet-700/60 bg-violet-50/60 dark:bg-violet-900/10 p-3 space-y-3"
      aria-labelledby="runner-dry-run-title"
      data-testid="runner-dry-run-result"
    >
      <div className="flex items-center gap-2">
        <h2 id="runner-dry-run-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100 min-w-0 truncate">
          {t('runnerHub.dryRun.title', { name: label })}
        </h2>
        <span className="text-xs px-1.5 py-px rounded bg-white dark:bg-surface-raised border border-gray-300 dark:border-surface-line whitespace-nowrap">
          {t(`runnerHub.dryRun.outcome.${outcome.status}`)}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="ml-auto p-1 rounded text-gray-500 hover:bg-gray-100 dark:hover:bg-surface-subtle"
          aria-label={t('runnerHub.dryRun.close')}
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400">{t('runnerHub.dryRun.note')}</p>
      {outcome.status === 'completed' && (
        <div>
          <p className="text-xs font-medium text-gray-700 dark:text-gray-300">{t('runnerHub.dryRun.value')}</p>
          <pre className="mt-1 p-2 rounded bg-white dark:bg-surface-page text-xs whitespace-pre-wrap break-words max-h-48 overflow-auto">
            {JSON.stringify(outcome.value, null, 2) ?? 'undefined'}
          </pre>
        </div>
      )}
      {outcome.status === 'error-paused' && (
        <div>
          <p className="text-xs font-medium text-gray-700 dark:text-gray-300">{t('runnerHub.dryRun.reason')}</p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-300 whitespace-pre-wrap break-words">{outcome.reason}</p>
        </div>
      )}
      <RunnerTraceTree nodes={result.trace} mode="dry-run" />
    </section>
  );
}
