/**
 * ScheduleSettingsSection (Story 50.4, Epic 50) — Settings › Schedules.
 *
 * The reservation ledger's HUMAN entrance: the active list (with next fire time,
 * recurrence and ORIGIN badges — the more automatic the entrance, the louder the
 * badge), per-entry cancel, a creation dialog, and the 50.3 auto-resume opt-in
 * toggle (here rather than in notifications, because the toggle's product — an
 * auto-resume reservation — appears in THIS list: cause and effect on one screen).
 *
 * Deliberately storeless (SM Decision 3): the ledger has no socket events, so
 * fetch-on-mount + refetch-after-action + a manual refresh button IS the whole
 * sync model. Times render in each entry's recorded creation timezone (SM
 * Decision 9 — `nextFireAt` is absolute epoch; the entry's IANA name reproduces
 * the server-local reading with zero extra round trips), and the panel header
 * names the server's CURRENT timezone (AC4).
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Clock, Loader2, Plus, RefreshCw, X } from 'lucide-react';
import type { PromptScheduleEntry, PromptScheduleListResponse, PromptScheduleOrigin } from '@hammoc/shared';
import { resolveTransientAutoRetryLimit } from '@hammoc/shared';
import { promptSchedulesApi } from '../../services/api/promptSchedulesApi';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useProjectStore } from '../../stores/projectStore';
import { useProjectLabel } from '../../hooks/useProjectLabel';
import { ScheduleCreateDialog } from './ScheduleCreateDialog';

/** Origin badge palette — automatic origins get the visually loudest treatment (AC2). */
const ORIGIN_BADGE_CLASS: Record<PromptScheduleOrigin, string> = {
  user: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  mcp: 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300',
  'limit-auto-resume': 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
};

export function ScheduleSettingsSection() {
  const { t, i18n } = useTranslation('settings');
  const preferences = usePreferencesStore((s) => s.preferences);
  const updatePreference = usePreferencesStore((s) => s.updatePreference);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const projects = useProjectStore((s) => s.projects);
  // RU-13.3 #37: people see a project by the shared naming rule (Story 63.3) — the
  // residence by the assistant's name, a listed project by its folder name, an
  // unlisted one by its slug — never the raw ledger slug when a name is known.
  const projectLabel = useProjectLabel();

  const [data, setData] = useState<PromptScheduleListResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const load = useCallback(async () => {
    setIsLoading(true);
    try {
      setData(await promptSchedulesApi.list());
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The creation dialog's project select feeds off the store; make sure it is
  // populated even when settings is the session's first screen.
  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  const handleCancel = async (entry: PromptScheduleEntry) => {
    if (!window.confirm(t('schedules.cancelConfirm'))) return;
    setCancellingId(entry.id);
    try {
      await promptSchedulesApi.cancel(entry.id);
      toast.success(t('schedules.cancelled'));
    } catch {
      // 404/409 both mean the list is stale (fired, expired or already cancelled) —
      // the refetch below shows the truth either way.
      toast.error(t('schedules.cancelFailed'));
    } finally {
      setCancellingId(null);
      void load();
    }
  };

  /** Next fire time in the entry's recorded timezone (SM Decision 9). */
  const formatFireAt = (entry: PromptScheduleEntry): string => {
    try {
      return new Intl.DateTimeFormat(i18n.language, {
        timeZone: entry.timezone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(entry.nextFireAt);
    } catch {
      // An unknown IANA name (edge: ledger moved between OSes) — absolute time still renders.
      return new Date(entry.nextFireAt).toLocaleString(i18n.language);
    }
  };

  const two = (n: number) => String(n).padStart(2, '0');

  /** Human wording for the four recurrence shapes. */
  const formatRecurrence = (entry: PromptScheduleEntry): string => {
    const r = entry.recurrence;
    switch (r.kind) {
      case 'once':
        return t('schedules.recurrence.once');
      case 'daily':
        return t('schedules.recurrence.dailyAt', { time: `${two(r.hour)}:${two(r.minute)}` });
      case 'weekly':
        return t('schedules.recurrence.weeklyAt', {
          day: t(`schedules.weekdays.${r.day}`),
          time: `${two(r.hour)}:${two(r.minute)}`,
        });
      case 'interval':
        return t('schedules.recurrence.everyHours', { count: r.hours });
    }
  };

  const targetLabel = (entry: PromptScheduleEntry): string => {
    switch (entry.target.kind) {
      case 'session':
        return t('schedules.target.session', { project: projectLabel(entry.target.projectSlug) });
      case 'new-session':
        return t('schedules.target.newSession', { project: projectLabel(entry.target.projectSlug) });
      case 'runner-resume':
        // Story 55.4: the resume target's identity is the INSTANCE — show its id.
        return t('schedules.target.runnerResume', {
          project: projectLabel(entry.target.projectSlug),
          instance: entry.target.instanceId,
        });
    }
  };

  /** Full path of a listed project — two projects can share a folder name. */
  const targetPath = (entry: PromptScheduleEntry): string | undefined =>
    projects.find((p) => p.projectSlug === entry.target.projectSlug)?.originalPath;

  const autoResumeEnabled = preferences.limitAutoResumeEnabled === true;
  // Transient-error auto-retry: its own consent switch (a 529 is a server outage,
  // not the user's usage limit). Cap: 0/absent = unlimited (rendered empty).
  const transientRetryEnabled = preferences.transientAutoRetryEnabled === true;
  // The cap in effect (the resolver the server reads): a stored -3 is unlimited, 2.5 is 2.
  const retryLimit = resolveTransientAutoRetryLimit(preferences.transientAutoRetryLimit) ?? 0;

  return (
    <div className="space-y-6" data-testid="schedule-settings-section">
      {/* ── Active reservations ── */}
      <div>
        <div className="flex flex-wrap items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
            <Clock className="w-4 h-4" aria-hidden="true" />
            {t('schedules.listTitle')}
          </h3>
          {data && (
            <span className="text-xs text-gray-500 dark:text-gray-300" data-testid="schedule-count">
              {t('schedules.activeCount', { count: data.entries.length, max: data.maxActiveEntries })}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => void load()}
              aria-label={t('schedules.refresh')}
              data-testid="schedule-refresh"
              className="p-2 rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-hover"
            >
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setDialogOpen(true)}
              data-testid="schedule-new-button"
              className="px-3 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('schedules.newReservation')}
            </button>
          </div>
        </div>

        {/* Timezone label (AC4): fire times are SERVER-local — the mobile-reader's
            different-timezone misreading is blocked by saying so on the panel itself. */}
        {data && (
          <p className="text-xs text-gray-500 dark:text-gray-300 mb-3" data-testid="schedule-timezone-label">
            {t('schedules.timezoneLabel', { timezone: data.serverTimezone })}
          </p>
        )}

        {isLoading && !data && (
          <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-300 py-4">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            {t('schedules.loading')}
          </div>
        )}
        {loadError && (
          <p className="text-sm text-red-600 dark:text-red-400 py-2">{t('schedules.loadError')}</p>
        )}
        {data && data.entries.length === 0 && !loadError && (
          <p className="text-sm text-gray-500 dark:text-gray-300 py-2" data-testid="schedule-empty">
            {t('schedules.empty')}
          </p>
        )}

        <ul className="space-y-2">
          {data?.entries.map((entry) => (
            <li
              key={entry.id}
              data-testid="schedule-entry"
              className="rounded-lg border border-gray-300 dark:border-surface-line bg-white dark:bg-surface-raised p-3
                         flex flex-col sm:flex-row sm:items-center gap-2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid="schedule-entry-origin"
                    className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${ORIGIN_BADGE_CLASS[entry.origin]}`}
                  >
                    {t(`schedules.origin.${entry.origin}`)}
                  </span>
                  <span
                    data-testid="schedule-entry-target"
                    title={targetPath(entry)}
                    className="min-w-0 wrap-anywhere text-xs text-gray-500 dark:text-gray-300"
                  >
                    {targetLabel(entry)}
                  </span>
                </div>
                <p className="mt-1 text-sm text-gray-900 dark:text-white line-clamp-2 break-words">
                  {entry.target.kind === 'runner-resume' && !entry.prompt
                    ? t('schedules.runnerResumePrompt')
                    : entry.prompt}
                </p>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-gray-500 dark:text-gray-300">
                  <span data-testid="schedule-entry-next-fire">
                    {t('schedules.nextFire', { time: formatFireAt(entry) })}
                  </span>
                  <span>{formatRecurrence(entry)}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCancel(entry)}
                disabled={cancellingId === entry.id}
                data-testid="schedule-entry-cancel"
                className="self-start sm:self-center px-2.5 py-1.5 text-xs rounded-lg border border-gray-300 dark:border-surface-line-strong
                           text-gray-700 dark:text-gray-200 hover:bg-red-50 hover:text-red-700 hover:border-red-300
                           dark:hover:bg-red-900/20 dark:hover:text-red-300 flex items-center gap-1 disabled:opacity-50"
              >
                {cancellingId === entry.id ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{t('schedules.cancel')}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <hr className="border-gray-300 dark:border-surface-line-strong" />

      {/* ── Auto-resume opt-in (the 50.3 toggle, transferred here by Decision 10) ── */}
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          id="limitAutoResumeEnabled"
          data-testid="schedule-auto-resume-toggle"
          checked={autoResumeEnabled}
          onChange={() => {
            updatePreference('limitAutoResumeEnabled', !autoResumeEnabled);
            toast.success(t('toast.settingSaved'));
          }}
          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
        />
        <div>
          <label htmlFor="limitAutoResumeEnabled" className="text-sm font-medium text-gray-900 dark:text-white">
            {t('schedules.autoResume.label')}
          </label>
          {/* The 50.3 type-comment property, verbatim: ON = budget consumption resumes
              right after the limit reset WITHOUT user action; default is OFF. */}
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-300">
            {t('schedules.autoResume.description')}
          </p>
        </div>
      </div>

      {/* ── Transient-error auto-retry — a SEPARATE consent switch from the limit
          toggle above: a 529 is a server-side outage, not the user's usage limit,
          so opting into one must not opt into the other. */}
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          id="transientAutoRetryEnabled"
          data-testid="schedule-transient-retry-toggle"
          checked={transientRetryEnabled}
          onChange={() => {
            updatePreference('transientAutoRetryEnabled', !transientRetryEnabled);
            toast.success(t('toast.settingSaved'));
          }}
          className="mt-1 w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500"
        />
        <div>
          <label htmlFor="transientAutoRetryEnabled" className="text-sm font-medium text-gray-900 dark:text-white">
            {t('schedules.transientRetry.label')}
          </label>
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-300">
            {t('schedules.transientRetry.description')}
          </p>
        </div>
      </div>

      {/* Retry cap — only meaningful while the transient toggle is ON. Empty/0 =
          unlimited (the default): 529-family deaths retry every 5 minutes until a
          turn completes; a value ≥1 caps the CONSECUTIVE retries per target. */}
      {transientRetryEnabled && (
        <div className="ml-7">
          <label
            htmlFor="transientAutoRetryLimit"
            className="text-sm font-medium text-gray-900 dark:text-white"
          >
            {t('schedules.transientRetry.retryLimitLabel')}
          </label>
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-300">
            {t('schedules.transientRetry.retryLimitDescription')}
          </p>
          <input
            type="number"
            id="transientAutoRetryLimit"
            data-testid="schedule-transient-retry-limit"
            min={0}
            step={1}
            value={retryLimit === 0 ? '' : retryLimit}
            placeholder={t('schedules.transientRetry.retryLimitUnlimited')}
            onChange={(e) => {
              const parsed = parseInt(e.target.value, 10);
              updatePreference(
                'transientAutoRetryLimit',
                Number.isFinite(parsed) && parsed >= 1 ? parsed : 0,
              );
            }}
            className="mt-1.5 w-40 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-surface-line-strong
                       bg-white dark:bg-surface-raised text-gray-900 dark:text-white
                       focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
      )}

      {/* Structural limitation (epic Risk: must be stated on the settings screen). */}
      <p className="text-xs text-gray-500 dark:text-gray-300" data-testid="schedule-offline-note">
        {t('schedules.offlineNote')}
      </p>

      {dialogOpen && (
        <ScheduleCreateDialog onClose={() => setDialogOpen(false)} onCreated={() => void load()} />
      )}
    </div>
  );
}
