/**
 * LaunchedWork — what a dashboard launch button already has going, shown where
 * the button is, and what the button does about it:
 *
 * - The button's own work going (a loop run that has not ended, a conversation
 *   started for the same action) → the button opens that work instead of
 *   starting it a second time. A run is ended on its runner screen first to
 *   start a new one.
 * - A conversation whose turn ended while its step is still offered in the same
 *   round is a warning — something stopped it short of the step. The button opens it to
 *   see why; "stop tracking" hands the button back to new work.
 * - Other work that may overlap (a loop going, for a next-step button) is only
 *   asked about before the start — and the start the person confirms is the
 *   one the card offers at that moment, not the one offered when it asked.
 * - Work not known yet (a list still loading, or whose first read failed) is
 *   null: the button does not start on it.
 *
 * The matching is utils/dashboardLaunches; the data is useDashboardLaunches,
 * read once by the overview page.
 */

import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlertTriangle, Loader2, MessageCircleQuestion } from 'lucide-react';
import type { RunnerInstanceRow, SessionOriginEntry } from '@hammoc/shared';

import { ConfirmModal } from '../ConfirmModal';
import { RunnerStateBadge, RunnerTime } from '../scriptRunner/runnerUi';

export type LaunchedWork = { kind: 'run'; row: RunnerInstanceRow } | { kind: 'session'; entry: SessionOriginEntry };

/** Null (unknown) stays null. */
export function launchedRuns(rows: readonly RunnerInstanceRow[] | null): LaunchedWork[] | null {
  return rows && rows.map((row) => ({ kind: 'run', row }));
}

/** Null (unknown) stays null. */
export function launchedSessions(entries: readonly SessionOriginEntry[] | null): LaunchedWork[] | null {
  return entries && entries.map((entry) => ({ kind: 'session', entry }));
}

function workKey(work: LaunchedWork): string {
  return work.kind === 'run' ? `run-${work.row.instanceId}` : `session-${work.entry.sessionId}`;
}

function workHref(projectSlug: string, work: LaunchedWork): string {
  return work.kind === 'run'
    ? `/project/${projectSlug}/runner/${work.row.instanceId}`
    : `/project/${projectSlug}/session/${encodeURIComponent(work.entry.sessionId)}`;
}

/** A conversation whose turn ended while its step is still offered. */
const isStalled = (work: LaunchedWork) => work.kind === 'session' && !work.entry.isStreaming;

/** One line: what is going, how it stands, and a link to it. */
function LaunchedWorkNote({
  projectSlug,
  work,
  onForget,
}: {
  projectSlug: string;
  work: LaunchedWork;
  onForget?: (sessionId: string) => void;
}) {
  const { t } = useTranslation('common');

  let body: React.ReactNode;
  if (work.kind === 'run') {
    body = (
      <>
        <RunnerStateBadge state={work.row.state} reason={work.row.stateReason} />
        <span className="min-w-0 truncate font-medium" title={work.row.displayName}>
          {work.row.displayName}
        </span>
      </>
    );
  } else {
    const { entry } = work;
    const Icon = entry.hasPendingQuestion ? MessageCircleQuestion : entry.isStreaming ? Loader2 : AlertTriangle;
    const text = entry.hasPendingQuestion
      ? t('overview.launched.sessionQuestion')
      : entry.isStreaming
        ? t('overview.launched.sessionRunning')
        : t('overview.launched.sessionStalled');
    body = (
      <>
        <Icon
          className={`h-3.5 w-3.5 shrink-0 ${entry.isStreaming && !entry.hasPendingQuestion ? 'motion-safe:animate-spin' : ''}`}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 break-words">{text}</span>
        <span className="shrink-0 text-gray-500 dark:text-gray-400">
          <RunnerTime iso={entry.startedAt} label={(time) => t('overview.launched.startedAt', { time })} />
        </span>
      </>
    );
  }

  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-amber-800 dark:text-amber-200"
      data-testid="launched-work-note"
      data-kind={work.kind}
      data-stalled={isStalled(work) ? 'true' : undefined}
    >
      {body}
      <span className="ml-auto flex shrink-0 items-center gap-3">
        {isStalled(work) && onForget && work.kind === 'session' && (
          <button
            type="button"
            onClick={() => onForget(work.entry.sessionId)}
            data-testid="launched-work-forget"
            className="font-medium text-gray-600 underline underline-offset-2 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white"
          >
            {t('overview.launched.forget')}
          </button>
        )}
        <Link
          to={workHref(projectSlug, work)}
          data-testid="launched-work-open"
          className="font-medium underline underline-offset-2 hover:text-amber-950 dark:hover:text-white"
        >
          {t('overview.launched.open')}
        </Link>
      </span>
    </div>
  );
}

/**
 * Notes under a button (or under a card's buttons). `opens` = this is the
 * button's own work, so the button opens it; `overlap` = a loop going that the
 * buttons above may overlap. Either is said once under the notes, so every box
 * reads the same way. Nothing when nothing is going.
 */
export function LaunchedWorkNotes({
  projectSlug,
  work,
  opens = false,
  overlap = false,
  onForget,
}: {
  projectSlug: string;
  work: readonly LaunchedWork[] | null;
  opens?: boolean;
  overlap?: boolean;
  onForget?: (sessionId: string) => void;
}) {
  const { t } = useTranslation('common');
  if (!work || work.length === 0) return null;
  const hint = opens
    ? work[0].kind === 'run'
      ? t('overview.launched.opensRun')
      : t('overview.launched.opensSession')
    : overlap
      ? t('overview.launched.loopActive')
      : null;
  return (
    <div className="mt-1 space-y-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-500/40 dark:bg-amber-500/10">
      {work.map((w) => (
        <LaunchedWorkNote key={workKey(w)} projectSlug={projectSlug} work={w} onForget={onForget} />
      ))}
      {hint && (
        <p className="text-[11px] text-gray-600 dark:text-gray-300" data-testid="launched-work-hint">
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * `launch(own, overlap, start, key?)`: with the button's own work going, open
 * the first of it (running first) instead of starting; with only overlapping
 * work going, ask first; otherwise start. Either list unknown (null) → nothing
 * starts, and the person is told to try again once it has loaded.
 *
 * `startFor(key)` (read at confirm time) gives the start the card offers for
 * `key` NOW, or null when it offers none any more (the step moved on, a failed
 * refresh blocked execution) — so confirming never sends what the card showed
 * when the dialog opened. Render `dialog` once in the card.
 */
export function useLaunchGuard(projectSlug: string, startFor?: (key: string) => (() => void) | null) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const [pending, setPending] = useState<{ work: readonly LaunchedWork[]; start: () => void; key?: string } | null>(null);
  const startForRef = useRef(startFor);
  startForRef.current = startFor;

  const launch = (
    own: readonly LaunchedWork[] | null,
    overlap: readonly LaunchedWork[] | null,
    start: () => void,
    key?: string
  ) => {
    if (own === null || overlap === null) toast.info(t('overview.launched.notLoaded'));
    else if (own.length > 0) navigate(workHref(projectSlug, own[0]));
    else if (overlap.length > 0) setPending({ work: overlap, start, key });
    else start();
  };

  const dialog = (
    <ConfirmModal
      isOpen={pending !== null}
      title={t('overview.launched.overlapTitle')}
      message={t('overview.launched.overlapMessage')}
      confirmText={t('overview.launched.overlapStart')}
      onConfirm={() => {
        const asked = pending;
        setPending(null);
        if (!asked) return;
        const resolve = startForRef.current;
        const start = asked.key !== undefined && resolve ? resolve(asked.key) : asked.start;
        if (start) start();
        else toast.info(t('overview.launched.overlapChanged'));
      }}
      onCancel={() => setPending(null)}
    >
      <div
        className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-500/40 dark:bg-amber-500/10"
        data-testid="launched-work-confirm-list"
      >
        {(pending?.work ?? []).map((w) => (
          <LaunchedWorkNote key={workKey(w)} projectSlug={projectSlug} work={w} />
        ))}
      </div>
    </ConfirmModal>
  );

  return { launch, dialog };
}
