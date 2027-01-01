/**
 * RunnerStopsNotice — the overview's notice for this project's runs that stand
 * stopped, waiting for a person (owner request 2026-10-21): paused ones and ones
 * an error stopped. One row per stop a resume lifts — a stopped member under a
 * stopped ancestor belongs to that ancestor, whose resume covers it (unless an
 * interjection holds it or a member between them — the resume skips those) — errors
 * first and the newest stop first in each, with a link to the run's detail where
 * it is resumed or ended.
 *
 * It leaves by itself once nothing is stopped; there is no dismiss. Every
 * project's stops at once are Hami's runs page — the app-wide error-stop banner
 * that used to follow every screen is retired (owner request 2026-10-21).
 *
 * Fed by the project's instance list — the runner tab's own read — refetched on
 * `runner:instances-change` and on reconnect; the overview page reads it once and
 * shares it with its launch buttons (Story 66.1). Silent until the first read lands;
 * a failed refetch keeps the last list (a failed read must not hide a real stop).
 */

import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PauseCircle, ScrollText, ShieldAlert } from 'lucide-react';
import type { RunnerInstanceRow } from '@hammoc/shared';
import {
  formatAutoResumeTime,
  RunnerInterjectionNote,
  RunnerStateBadge,
  RunnerTime,
  isTurnStoppedReason,
  runnerStopReasonText,
} from '../scriptRunner/runnerUi';

/** More stops than this fold into a "N more" link to the runner tab. */
const MAX_ROWS = 3;

const isStopped = (row: RunnerInstanceRow) => row.state === 'paused' || row.state === 'error-paused';

/** An error stop — a stop its conversation made (Stop, a refused approval
 * card) is a hold someone meant, not an error (RU-15.2 v2 #14). */
const isErrorStop = (row: RunnerInstanceRow) =>
  row.state === 'error-paused' && !isTurnStoppedReason(row.stateReason);

/**
 * The stops a person resumes, errors first and the newest stop first in each
 * (pure): every paused / error-paused instance with no stopped ancestor.
 */
export function stoppedRuns(rows: readonly RunnerInstanceRow[]): RunnerInstanceRow[] {
  const byId = new Map(rows.map((row) => [row.instanceId, row]));
  // Covered = a stopped ancestor's resume reaches it. A resume skips an
  // interjection-held member and everything below it (only that member's own
  // resume lifts the hold — RU-15.2 v2 #6), so a hold on the way up cuts the
  // cover: the held row, or the stop under it, is a stop of its own.
  const underStopped = (row: RunnerInstanceRow) => {
    if (row.interjectionHeld) return false;
    const seen = new Set<string>();
    for (let parentId = row.parentInstanceId; parentId && !seen.has(parentId); ) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) return false;
      if (isStopped(parent)) return true;
      if (parent.interjectionHeld) return false;
      parentId = parent.parentInstanceId;
    }
    return false;
  };
  const stoppedTime = (row: RunnerInstanceRow) => (row.stoppedAt ? Date.parse(row.stoppedAt) || 0 : 0);
  return rows
    .filter((row) => isStopped(row) && !underStopped(row))
    .sort(
      (a, b) =>
        Number(isErrorStop(b)) - Number(isErrorStop(a)) || stoppedTime(b) - stoppedTime(a)
    );
}

interface RunnerStopsNoticeProps {
  projectSlug: string;
  /** The project's instance list (useProjectRunnerRows) — null until read. */
  rows: RunnerInstanceRow[] | null;
}

export function RunnerStopsNotice({ projectSlug, rows }: RunnerStopsNoticeProps) {
  const { t } = useTranslation('common');
  const stops = useMemo(() => (rows ? stoppedRuns(rows) : []), [rows]);

  if (stops.length === 0) return null;
  const anyError = stops.some(isErrorStop);
  const names = new Map((rows ?? []).map((row) => [row.instanceId, row.displayName]));
  const shown = stops.slice(0, MAX_ROWS);
  const more = stops.length - shown.length;
  const Icon = anyError ? ShieldAlert : PauseCircle;

  return (
    <div className="px-6 pt-6" data-testid="runner-stops-notice" data-tone={anyError ? 'error' : 'hold'}>
      <div
        role="status"
        className={`rounded-xl border p-4 ${
          anyError
            ? 'border-red-300 bg-red-50 dark:border-red-500/40 dark:bg-red-500/10'
            : 'border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-500/10'
        }`}
      >
        <p
          className={`flex items-center gap-2 text-xs font-medium ${
            anyError ? 'text-red-800 dark:text-red-200' : 'text-amber-800 dark:text-amber-200'
          }`}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{t('overview.runnerStops.title', { count: stops.length })}</span>
        </p>
        <ul className="mt-3 space-y-2.5">
          {shown.map((row) => (
            <StopRow
              key={row.instanceId}
              projectSlug={projectSlug}
              row={row}
              rootName={row.rootInstanceId ? names.get(row.rootInstanceId) : undefined}
            />
          ))}
        </ul>
        {more > 0 && (
          <Link
            to={`/project/${projectSlug}/runner`}
            data-testid="runner-stops-more"
            className="mt-3 inline-block text-xs font-medium text-gray-700 underline underline-offset-2 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white"
          >
            {t('overview.runnerStops.more', { count: more })}
          </Link>
        )}
      </div>
    </div>
  );
}

function StopRow({ projectSlug, row, rootName }: { projectSlug: string; row: RunnerInstanceRow; rootName?: string }) {
  const { t, i18n } = useTranslation('common');
  const reason = row.stateReason ? runnerStopReasonText(row.stateReason, t) : undefined;
  return (
    <li className="flex min-w-0 items-start gap-3" data-testid="runner-stops-row" data-instance-id={row.instanceId}>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <RunnerStateBadge state={row.state} reason={row.stateReason} />
          <span className="min-w-0 truncate text-sm font-medium text-gray-900 dark:text-gray-100" title={row.displayName}>
            {row.displayName}
          </span>
          {rootName && (
            <span className="min-w-0 truncate text-xs text-gray-500 dark:text-gray-400">
              {t('overview.runnerStops.memberOf', { name: rootName })}
            </span>
          )}
          {row.stoppedAt && (
            <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">
              <RunnerTime iso={row.stoppedAt} label={(time) => t('overview.runnerStops.stoppedAt', { time })} />
            </span>
          )}
        </div>
        {row.state === 'error-paused' && row.autoResume ? (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            {t('runnerHub.detail.autoResumeAt', { time: formatAutoResumeTime(row.autoResume.fireAt, i18n.language) })}
          </p>
        ) : row.state === 'error-paused' && reason ? (
          <p
            className={`truncate text-xs ${isErrorStop(row) ? 'text-red-700 dark:text-red-300' : 'text-amber-700 dark:text-amber-300'}`}
            title={reason}
            data-testid="runner-stops-reason"
          >
            {reason}
          </p>
        ) : null}
        {row.interjectionHeld && (
          <p>
            <RunnerInterjectionNote row={row} />
          </p>
        )}
        {row.lastLog && (
          <p className="flex min-w-0 items-center gap-1 text-xs text-gray-600 dark:text-gray-300" title={row.lastLog}>
            <ScrollText className="h-3 w-3 shrink-0 text-gray-400" aria-hidden="true" />
            <span className="min-w-0 truncate">{row.lastLog}</span>
          </p>
        )}
      </div>
      <Link
        to={`/project/${projectSlug}/runner/${row.instanceId}`}
        data-testid="runner-stops-open"
        className="shrink-0 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 dark:border-surface-line dark:bg-surface-raised dark:text-gray-200 dark:hover:bg-surface-subtle"
      >
        {t('overview.runnerStops.open')}
      </Link>
    </li>
  );
}
