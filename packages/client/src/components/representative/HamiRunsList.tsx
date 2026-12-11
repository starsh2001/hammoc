/**
 * HamiRunsList — every project's runs at a glance, beside Hami's decisions and
 * unread (owner request 2026-10-21): the stops a person resumes first (errors
 * before pauses), then the run trees executing, then the runs that ended in the
 * last day. A row opens its run's detail, where it is resumed, paused or ended
 * — the list itself changes nothing, and having it on screen reads nothing (a
 * stop's unread item stays until it is read on the unread page). State lives
 * in useHamiRuns.
 *
 * Knows nothing of the page around it (title, back, width); `onNavigate` runs
 * after a row moves elsewhere (a covering frame closes).
 */

import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ScrollText } from 'lucide-react';
import type { ReactNode } from 'react';
import type { RunnerRunRow } from '@hammoc/shared';
import { useHamiRuns } from '../../hooks/useHamiRuns';
import { useProjectLabel } from '../../hooks/useProjectLabel';
import { LoadingSpinner } from '../LoadingSpinner';
import {
  RunnerAutoResumeNote,
  RunnerInterjectionNote,
  RunnerStateBadge,
  RunnerTime,
  RunnerWaitingForDiskNote,
  RunnerWaitingForTurnSlotNote,
  runnerStateTone,
  runnerStopReasonText,
} from '../scriptRunner/runnerUi';

type RunGroup = 'stopped' | 'running' | 'ended';

interface HamiRunsListProps {
  onNavigate?: () => void;
}

export function HamiRunsList({ onNavigate }: HamiRunsListProps) {
  const { t } = useTranslation('common');
  const { runs, loadFailed } = useHamiRuns();

  if (!runs) {
    return loadFailed ? (
      <p className="py-10 text-center text-sm text-red-600 dark:text-red-400" role="alert" data-testid="hami-runs-load-failed">
        {t('hami.runs.loadFailed')}
      </p>
    ) : (
      <div className="flex justify-center py-10"><LoadingSpinner size="md" /></div>
    );
  }

  const { stopped, running, ended, endedOmitted } = runs;
  if (stopped.length + running.length + ended.length === 0) {
    return (
      <p className="py-10 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="hami-runs-empty">
        {t('hami.runs.empty')}
      </p>
    );
  }

  const rows = (group: RunGroup, list: RunnerRunRow[]) =>
    list.map((row) => <RunRow key={`${row.projectSlug}/${row.instanceId}`} row={row} group={group} onNavigate={onNavigate} />);

  return (
    <div className="min-w-0 space-y-5" data-testid="hami-runs-list">
      {stopped.length > 0 && (
        <RunSection
          group="stopped"
          count={stopped.length}
          title={
            <span className="flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              {t('hami.runs.groupStopped')}
            </span>
          }
        >
          {rows('stopped', stopped)}
        </RunSection>
      )}
      {running.length > 0 && (
        <RunSection group="running" count={running.length} title={t('hami.runs.groupRunning')}>
          {rows('running', running)}
        </RunSection>
      )}
      {ended.length > 0 && (
        <RunSection group="ended" count={ended.length + endedOmitted} title={t('hami.runs.groupEnded')}>
          {rows('ended', ended)}
          {endedOmitted > 0 && (
            <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="hami-runs-ended-omitted">
              {t('hami.runs.endedOmitted', { count: endedOmitted })}
            </p>
          )}
        </RunSection>
      )}
    </div>
  );
}

function RunSection({ group, count, title, children }: { group: RunGroup; count: number; title: ReactNode; children: ReactNode }) {
  return (
    <section data-testid={`hami-runs-${group}`}>
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
        {title}
        <span className="rounded-full bg-gray-100 px-2 text-xs font-medium tabular-nums text-gray-600 dark:bg-surface-sunken dark:text-gray-300">
          {count}
        </span>
      </h3>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

const TIME_KEY: Record<RunGroup, string> = {
  stopped: 'hami.runs.stoppedAt',
  running: 'hami.runs.startedAt',
  ended: 'hami.runs.endedAt',
};

function RunRow({ row, group, onNavigate }: { row: RunnerRunRow; group: RunGroup; onNavigate?: () => void }) {
  const { t } = useTranslation(['common', 'chat']);
  const navigate = useNavigate();
  const projectLabel = useProjectLabel();
  const time = group === 'stopped' ? row.stoppedAt : group === 'ended' ? row.endedAt : row.createdAt;
  const reason =
    row.state === 'error-paused' && !row.autoResume && row.stateReason ? runnerStopReasonText(row.stateReason, t) : undefined;
  // A stop its conversation made is a hold someone meant, not an error (RU-15.2 v2).
  const tone = runnerStateTone(row.state, row.stateReason);
  const surface =
    tone === 'error-paused'
      ? 'border-red-200 bg-red-50/60 dark:border-red-500/30 dark:bg-red-500/5'
      : tone === 'paused'
        ? 'border-amber-200 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/5'
        : 'border-gray-200 bg-white dark:border-surface-line dark:bg-surface-raised';

  const go = () => {
    navigate(`/project/${row.projectSlug}/runner/${encodeURIComponent(row.instanceId)}`);
    onNavigate?.();
  };

  return (
    <button
      type="button"
      onClick={go}
      aria-label={t('common:hami.runs.open', { name: row.displayName })}
      data-testid="hami-runs-row"
      data-instance-id={row.instanceId}
      className={`block w-full min-w-0 rounded-lg border px-3 py-2.5 text-left transition-colors hover:border-sky-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:hover:border-sky-400/60 ${surface} ${
        group === 'ended' ? 'opacity-80' : ''
      }`}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
        <RunnerStateBadge state={row.state} reason={row.stateReason} />
        <span className="min-w-0 max-w-full truncate font-medium text-gray-700 dark:text-gray-200" data-testid="hami-runs-project">
          {projectLabel(row.projectSlug, row.projectName)}
        </span>
        {time && (
          <span className="shrink-0">
            <RunnerTime iso={time} label={(value) => t(`common:${TIME_KEY[group]}`, { time: value })} />
          </span>
        )}
      </span>
      <span className="mt-0.5 block truncate text-sm text-gray-900 dark:text-white">{row.displayName}</span>
      {row.rootDisplayName && (
        <span className="block truncate text-xs text-gray-500 dark:text-gray-400">
          {t('common:hami.runs.memberOf', { name: row.rootDisplayName })}
        </span>
      )}
      {reason && (
        <span
          className={`mt-1 block truncate text-xs ${tone === 'error-paused' ? 'text-red-700 dark:text-red-300' : 'text-amber-700 dark:text-amber-300'}`}
          title={reason}
          data-testid="hami-runs-reason"
        >
          {reason}
        </span>
      )}
      {row.state === 'error-paused' && row.autoResume && (
        <span className="mt-1 block">
          <RunnerAutoResumeNote autoResume={row.autoResume} />
        </span>
      )}
      {row.interjectionHeld && (
        <span className="mt-1 block">
          <RunnerInterjectionNote row={row} />
        </span>
      )}
      {row.pausePending && !row.interjectionHeld && (
        <span className="mt-1 block text-xs text-amber-700 dark:text-amber-300" data-testid="hami-runs-pausing">
          {t('chat:runnerLock.pausing')}
        </span>
      )}
      {row.stoppedMembers !== undefined && row.stoppedMembers > 0 && (
        <span className="mt-1 block text-xs text-amber-700 dark:text-amber-300" data-testid="hami-runs-stopped-members">
          {t('common:hami.runs.stoppedMembers', { count: row.stoppedMembers })}
        </span>
      )}
      {row.waitingForDisk && row.waitingForDisk.length > 0 && (
        <span className="mt-1 block">
          <RunnerWaitingForDiskNote volumes={row.waitingForDisk} />
        </span>
      )}
      {row.waitingForTurnSlot && (
        <span className="mt-1 block">
          <RunnerWaitingForTurnSlotNote cap={row.waitingForTurnSlot.cap} />
        </span>
      )}
      {row.lastLog && (
        <span className="mt-1 flex min-w-0 items-center gap-1 text-xs text-gray-600 dark:text-gray-300" title={row.lastLog}>
          <ScrollText className="h-3 w-3 shrink-0 text-gray-400" aria-hidden="true" />
          <span className="min-w-0 truncate">{row.lastLog}</span>
        </span>
      )}
    </button>
  );
}
