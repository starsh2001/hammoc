/**
 * Restore-failure rows (Story 54.3, AC1 — the 54.1 server surface): instances
 * whose record could not be read at the last restart and that still hold
 * sessions a person must release. A row offers that release (confirmed); once
 * released — or once its record folder is gone — the server drops the row
 * (RU-14.2 v2 #9). The '(session-locks)' row (unreadable lock table) shows
 * its reason only.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle } from 'lucide-react';
import type { RunnerRestoreFailureRow } from '@hammoc/shared';
import { ConfirmModal } from '../ConfirmModal';
import { scriptRunnerApi } from '../../services/api/scriptRunner';
import { toastRunnerError } from './runnerUi';

interface Props {
  projectSlug: string;
  failures: RunnerRestoreFailureRow[];
  onReleased: () => void;
}

export function RestoreFailurePanel({ projectSlug, failures, onReleased }: Props) {
  const { t } = useTranslation('common');
  const [target, setTarget] = useState<RunnerRestoreFailureRow | null>(null);
  if (failures.length === 0) return null;

  const release = async () => {
    const row = target;
    setTarget(null);
    if (!row) return;
    try {
      const { releasedSessionIds } = await scriptRunnerApi.releaseRestoreFailure(projectSlug, row.instanceId);
      toast.success(t('runnerHub.restoreFailures.released', { count: releasedSessionIds.length }));
      onReleased();
    } catch (err) {
      toastRunnerError(err, t);
    }
  };

  return (
    <section
      className="rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-900/20 p-3 space-y-2"
      data-testid="runner-restore-failures"
      aria-labelledby="runner-restore-failures-title"
    >
      <h2 id="runner-restore-failures-title" className="flex items-center gap-1.5 text-sm font-semibold text-amber-800 dark:text-amber-200">
        <AlertTriangle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
        {t('runnerHub.restoreFailures.title')}
      </h2>
      <p className="text-xs text-amber-800/80 dark:text-amber-200/80">{t('runnerHub.restoreFailures.description')}</p>
      <ul className="space-y-2">
        {failures.map((row) => {
          const isTableRow = row.instanceId === '(session-locks)';
          const count = row.sessionIds?.length ?? 0;
          return (
            <li key={row.instanceId} className="text-xs text-gray-800 dark:text-gray-200 space-y-1" data-testid="runner-restore-failure-row">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-mono [overflow-wrap:anywhere]">{isTableRow ? t('runnerHub.restoreFailures.tableRow') : row.instanceId}</span>
                {!isTableRow && <span className="text-gray-500 dark:text-gray-400">{t('runnerHub.restoreFailures.sessionCount', { count })}</span>}
                {!isTableRow && count > 0 && (
                  <button
                    type="button"
                    onClick={() => setTarget(row)}
                    className="ml-auto px-2 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium"
                  >
                    {t('runnerHub.restoreFailures.release')}
                  </button>
                )}
              </div>
              <p className="text-gray-600 dark:text-gray-300 break-words">{row.reason}</p>
            </li>
          );
        })}
      </ul>
      <ConfirmModal
        isOpen={target !== null}
        title={t('runnerHub.restoreFailures.confirmTitle')}
        message={t('runnerHub.restoreFailures.confirmMessage', { id: target?.instanceId ?? '', count: target?.sessionIds?.length ?? 0 })}
        confirmText={t('runnerHub.restoreFailures.release')}
        variant="danger"
        onConfirm={() => void release()}
        onCancel={() => setTarget(null)}
      />
    </section>
  );
}
