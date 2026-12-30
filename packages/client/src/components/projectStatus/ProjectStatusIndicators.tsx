import { ListOrdered, Loader2, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { DashboardProjectStatus } from '@hammoc/shared';

interface ProjectStatusIndicatorsProps {
  status: DashboardProjectStatus | undefined;
  /** The held status may be stale while it is re-read — show only a loading line, never it. */
  loading?: boolean;
}

/** The runner axis — one chip per instance state, in the runner hub's state colors
 * (running blue, paused amber, error-paused red). */
const RUNNER_BADGES = [
  {
    field: 'runnerRunningCount',
    labelKey: 'dashboard.runnerRunningCount',
    testId: 'project-runner-count',
    className: 'bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-300',
  },
  {
    field: 'runnerPausedCount',
    labelKey: 'dashboard.runnerPausedCount',
    testId: 'project-runner-paused-count',
    className: 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300',
  },
  {
    field: 'runnerErrorPausedCount',
    labelKey: 'dashboard.runnerErrorPausedCount',
    testId: 'project-runner-error-count',
    className: 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300',
  },
] as const;

function buildAriaLabel(status: DashboardProjectStatus, t: TFunction): string {
  const parts: string[] = [];

  if (status.totalSessionCount > 0) {
    parts.push(t('dashboard.activeSessionsFormat', { active: status.activeSessionCount, total: status.totalSessionCount }));
  }

  if (status.unreadSessionCount) {
    parts.push(t('dashboard.unreadSessionCount', { count: status.unreadSessionCount }));
  }

  if (status.pendingQuestionCount) {
    parts.push(t('dashboard.pendingQuestionCount', { count: status.pendingQuestionCount }));
  }

  for (const badge of RUNNER_BADGES) {
    const count = status[badge.field];
    if (count) parts.push(t(badge.labelKey, { count }));
  }

  if (status.terminalCount > 0) {
    parts.push(t('dashboard.terminalsFormat', { count: status.terminalCount }));
  }

  return t('dashboard.projectStatus', { details: parts.join(', ') });
}

export function ProjectStatusIndicators({ status, loading = false }: ProjectStatusIndicatorsProps) {
  const { t } = useTranslation('common');

  if (loading) {
    return (
      <div
        className="flex items-center gap-1 text-xs text-gray-400 dark:text-gray-400 mt-1 whitespace-nowrap"
        role="status"
        data-testid="project-status-loading"
      >
        <Loader2 className="w-3 h-3 flex-shrink-0 animate-spin" aria-hidden="true" />
        <span>{t('dashboard.statusLoading')}</span>
      </div>
    );
  }

  if (!status) return null;

  const allZeroAndIdle =
    status.activeSessionCount === 0 &&
    status.totalSessionCount === 0 &&
    status.terminalCount === 0 &&
    !status.pendingQuestionCount &&
    !status.unreadSessionCount &&
    RUNNER_BADGES.every((badge) => !status[badge.field]);

  if (allZeroAndIdle) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 dark:text-gray-300 mt-1"
      aria-label={buildAriaLabel(status, t)}
    >
      {/* Items wrap to the next line as whole units when the card is narrow —
          a count never splits from its label (shrink-0 + whitespace-nowrap). */}
      {/* Active sessions — same live lamp as a streaming session card */}
      {status.totalSessionCount > 0 && (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          {status.activeSessionCount > 0 && (
            <span className="relative flex flex-shrink-0 h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500" />
            </span>
          )}
          <span>{t('dashboard.activeCount', { count: status.activeSessionCount })}</span>
        </div>
      )}

      {/* Unread session count — same blue-dot language as the session cards */}
      {status.unreadSessionCount != null && status.unreadSessionCount > 0 && (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap text-blue-600 dark:text-blue-400" data-testid="project-unread-count">
          <span className="w-2 h-2 bg-blue-500 rounded-full" />
          <span>{t('dashboard.unreadSessionCount', { count: status.unreadSessionCount })}</span>
        </div>
      )}

      {/* Pending question count — same lamp as a session waiting on a question */}
      {status.pendingQuestionCount != null && status.pendingQuestionCount > 0 && (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap text-cyan-600 dark:text-cyan-300">
          <span className="relative flex flex-shrink-0 h-2 w-2">
            <span className="animate-pulse absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-cyan-500" />
          </span>
          <span>{t('dashboard.pendingQuestionCount', { count: status.pendingQuestionCount })}</span>
        </div>
      )}

      {/* Script-runner axis (Story 53.2, ISSUE-143): runner instances by state —
          running, paused, error-paused. Icon + count only; the verbose wording
          stays in the aria label / tooltip. */}
      {RUNNER_BADGES.map((badge) => {
        const count = status[badge.field];
        if (!count) return null;
        return (
          <span
            key={badge.field}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium px-1.5 py-px rounded ${badge.className}`}
            title={t(badge.labelKey, { count })}
            data-testid={badge.testId}
          >
            <ListOrdered className="w-2.5 h-2.5 flex-shrink-0" aria-hidden="true" />
            <span>{count}</span>
          </span>
        );
      })}

      {/* Terminal count */}
      {status.terminalCount > 0 && (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Terminal className="w-3 h-3" aria-hidden="true" />
          <span>{status.terminalCount}</span>
        </div>
      )}
    </div>
  );
}
