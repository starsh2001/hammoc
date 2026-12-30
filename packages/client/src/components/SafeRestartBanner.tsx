/**
 * Story BS-53: the safe-restart banner — a restart (development rebuild or update) is being
 * prepared without cutting running work. It says what the plan waits for (the conversations
 * still running, the runs still mid-step, the queued items held until after the restart) and
 * offers the ways out: stop one conversation, restart now, or call it off. While it builds or
 * restarts it says so; a plan that stopped before the restart says why until closed.
 *
 * Mounted under the header of the home, project-tab and chat screens and in the settings
 * section that starts a plan; the feed is safeRestartStore.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, X, ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { SafeRestartConversation } from '@hammoc/shared';
import { useSafeRestartStore } from '../stores/safeRestartStore';
import { safeRestartApi } from '../services/api/safeRestart';
import { formatTime } from '../utils/formatters';

const BOX = {
  active: 'bg-blue-50 dark:bg-blue-900/30 text-blue-900 dark:text-blue-100 border-blue-200 dark:border-blue-800',
  failed: 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border-red-300 dark:border-red-700',
} as const;

const BUTTON = 'rounded px-2 py-1 text-xs font-medium border border-current/30 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50';

export function SafeRestartBanner() {
  const { t } = useTranslation('common');
  const status = useSafeRestartStore((s) => s.status);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!status || status.phase === 'idle') return null;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (status.phase === 'failed') {
    return (
      <div role="alert" data-testid="safe-restart-banner" data-phase="failed" className={`content-container banner-full-mobile w-full border-b ${BOX.failed}`}>
        <div className="flex items-center gap-2 px-4 py-2 text-sm">
          <RefreshCw className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1 break-words">{t('safeRestart.failed', { error: status.error ?? '' })}</p>
          <button
            type="button"
            data-testid="safe-restart-dismiss"
            onClick={() => void act(() => safeRestartApi.cancel())}
            aria-label={t('safeRestart.dismiss')}
            title={t('safeRestart.dismiss')}
            className="flex-shrink-0 rounded p-1 hover:bg-red-200 dark:hover:bg-red-800/60"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  const what = status.kind === 'update'
    ? t('safeRestart.whatUpdate', { version: status.targetVersion ?? '' })
    : t('safeRestart.whatRebuild');
  const waiting = status.phase === 'waiting';
  const title = status.phase === 'preparing' ? t('safeRestart.preparing', { what })
    : status.phase === 'building' ? t('safeRestart.building')
      : status.phase === 'restarting' ? t('safeRestart.restarting')
        : t(status.mode === 'now' ? 'safeRestart.waitingNow' : 'safeRestart.waitingIdle', { what });
  const hasList = waiting && (status.conversations.length > 0 || status.runners.length > 0);
  // ISSUE-197: background work (backup, move…) the plan waits for — never cut at the deadline.
  const jobs = status.jobs ?? [];
  const jobList = jobs.map((kind) => t(`safeRestart.job.${kind}`)).join(', ');

  return (
    <div role="status" data-testid="safe-restart-banner" data-phase={status.phase} className={`content-container banner-full-mobile w-full border-b ${BOX.active}`}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
        <RefreshCw className={`w-4 h-4 flex-shrink-0 ${waiting ? '' : 'animate-spin'}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="font-medium break-words">{title}</p>
          {waiting && status.deadline !== undefined && (
            <p className="text-xs break-words" data-testid="safe-restart-deadline">
              {t('safeRestart.deadline', { time: formatTime(status.deadline, { hour: '2-digit', minute: '2-digit' }) })}
            </p>
          )}
          {waiting && jobs.length > 0 && (
            <p className="text-xs break-words" data-testid="safe-restart-jobs">
              {t('safeRestart.jobsWaiting', { list: jobList })}
            </p>
          )}
          {waiting && (
            <button
              type="button"
              data-testid="safe-restart-toggle"
              onClick={() => setOpen((v) => !v)}
              disabled={!hasList}
              className="inline-flex items-center gap-1 text-xs break-words disabled:cursor-default"
            >
              {hasList && (open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />)}
              {t('safeRestart.counts', {
                conversations: status.conversations.length,
                runners: status.runners.length,
                queued: status.heldQueueItems,
              })}
            </button>
          )}
        </div>
        {(waiting || status.phase === 'preparing') && (
          <div className="flex flex-shrink-0 gap-1.5">
            {waiting && (
              <button
                type="button"
                data-testid="safe-restart-now"
                disabled={busy}
                onClick={() => {
                  const cutsJobs = jobs.length > 0 ? `\n\n${t('safeRestart.restartNowCutsJobs', { list: jobList })}` : '';
                  if (!window.confirm(t('safeRestart.restartNowConfirm') + cutsJobs)) return;
                  void act(() => safeRestartApi.restartNow());
                }}
                className={BUTTON}
              >
                {t('safeRestart.restartNow')}
              </button>
            )}
            <button type="button" data-testid="safe-restart-cancel" disabled={busy} onClick={() => void act(() => safeRestartApi.cancel())} className={BUTTON}>
              {t('safeRestart.cancel')}
            </button>
          </div>
        )}
      </div>
      {open && hasList && (
        <ul className="px-4 pb-2 space-y-1 text-xs" data-testid="safe-restart-list">
          {status.conversations.map((c) => (
            <li key={c.sessionId} className="flex items-center gap-2" data-testid="safe-restart-conversation">
              <Link
                to={`/project/${c.projectSlug}/session/${encodeURIComponent(c.sessionId)}`}
                className="min-w-0 flex-1 truncate underline-offset-2 hover:underline"
              >
                {c.label || c.sessionId}
              </Link>
              <span className="flex-shrink-0 opacity-80">{t(`safeRestart.state.${stateKey(c)}`)}</span>
              {c.state !== 'runner' && (
                <button
                  type="button"
                  data-testid="safe-restart-stop-turn"
                  disabled={busy}
                  onClick={() => void act(() => safeRestartApi.stopTurn(c.sessionId))}
                  className={BUTTON}
                >
                  {t('safeRestart.stopTurn')}
                </button>
              )}
            </li>
          ))}
          {status.runners.map((r) => (
            <li key={`${r.projectSlug}/${r.instanceId}`} className="flex items-center gap-2" data-testid="safe-restart-runner">
              <span className="min-w-0 flex-1 truncate">{r.displayName}</span>
              <span className="flex-shrink-0 opacity-80">{t(`safeRestart.runnerState.${r.state}`)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function stateKey(c: SafeRestartConversation): string {
  return c.state === 'asked-to-stop' ? 'askedToStop' : c.state === 'awaiting-answer' ? 'awaitingAnswer' : c.state;
}
