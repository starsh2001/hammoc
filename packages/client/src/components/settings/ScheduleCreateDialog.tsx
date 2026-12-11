/**
 * ScheduleCreateDialog (Story 50.4, Epic 50) — the human entrance's creation form.
 *
 * Sends the raw inputs and lets the SERVER judge everything: recurrence bounds,
 * past-fire rejection, the active cap and the permission clamp all live in the
 * ledger service, and a refusal comes back as a discriminated `kind` this dialog
 * maps to copy (no silent failure, no client-side re-judgment). `runner-resume`
 * is not offered — that target is the limit trigger's private entrance (the same
 * seal 50.2 applied to the MCP surface; the retired `queue-resume` carried it too).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { PermissionMode, PromptScheduleRecurrence, SessionListItem } from '@hammoc/shared';
import { promptSchedulesApi } from '../../services/api/promptSchedulesApi';
import { sessionsApi } from '../../services/api/sessions';
import { useProjectStore } from '../../stores/projectStore';
import { ApiError } from '../../services/api/client';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';

interface ScheduleCreateDialogProps {
  onClose: () => void;
  /** Called after a successful create — the panel refetches its list, the chat page toasts. */
  onCreated: () => void;
  /**
   * Optional starting point (BS-21) — the session-screen entrance opens the
   * dialog with the current project preselected and the current session as the
   * target. Absent = the settings-panel behavior, byte for byte.
   */
  initial?: { projectSlug?: string; sessionId?: string };
}

type RecurrenceKind = PromptScheduleRecurrence['kind'];

/** '' = inherit (requestedMode omitted — the server clamps to the current authority). */
type ModeChoice = '' | PermissionMode;

type ServerTimezoneState = { status: 'loading' } | { status: 'ready'; zone: string } | { status: 'failed' };

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;

/**
 * The interval this form accepts. The floor is the form's own (whole hours — the
 * server's floor is 5 minutes); the ceiling is the server's `MAX_INTERVAL_HOURS`
 * (utils/promptScheduleRecurrence), checked here so an out-of-range interval is
 * refused in the person's language instead of reaching the server, whose refusal
 * reason is an English sentence (RU-13.3 v2 verify28 신규-A).
 */
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 1e9;

function intervalInRange(hours: number): boolean {
  return Number.isFinite(hours) && hours >= MIN_INTERVAL_HOURS && hours <= MAX_INTERVAL_HOURS;
}

/**
 * Convert the datetime-local input's wall-clock fields into an epoch read in
 * `timeZone` (the SERVER's zone). The panel states that fire times are
 * server-timezone based and the server computes daily/weekly that way, but
 * `new Date(onceAt)` interpreted 'once' in the BROWSER's zone — the same
 * "09:00" meant two different instants depending on the recurrence kind when
 * the phone and the server sat in different zones. Two-pass offset fix-up
 * (format a UTC guess in the target zone, correct by the difference, repeat
 * once for a DST boundary) — the server uses the same technique. Returns null
 * when Intl cannot handle the zone; the caller refuses rather than read the
 * fields in the browser's zone (RU-13.3 v2 #36).
 */
function wallClockInZoneToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    const readAsUtc = (epoch: number): number => {
      const parts: Record<string, string> = {};
      for (const p of fmt.formatToParts(epoch)) parts[p.type] = p.value;
      return Date.UTC(
        Number(parts.year), Number(parts.month) - 1, Number(parts.day),
        Number(parts.hour) % 24, Number(parts.minute), Number(parts.second),
      );
    };
    const target = Date.UTC(year, month - 1, day, hour, minute, 0);
    let epoch = target - (readAsUtc(target) - target);
    epoch -= readAsUtc(epoch) - target;
    return Number.isFinite(epoch) ? epoch : null;
  } catch {
    return null;
  }
}

export function ScheduleCreateDialog({ onClose, onCreated, initial }: ScheduleCreateDialogProps) {
  const { t, i18n } = useTranslation('settings');
  const storeProjects = useProjectStore((s) => s.projects);
  // Story 60.1: the representative's residence is not offered as a pick. It stays only
  // when the dialog was opened for it (from its own chat), so the select never holds a
  // value its options lack.
  const projects = useMemo(
    () => storeProjects.filter((p) => !p.isRepresentativeResidence || p.projectSlug === initial?.projectSlug),
    [storeProjects, initial?.projectSlug],
  );
  const fetchProjects = useProjectStore((s) => s.fetchProjects);

  const [prompt, setPrompt] = useState('');
  const [projectSlug, setProjectSlug] = useState(initial?.projectSlug ?? projects[0]?.projectSlug ?? '');
  const [targetKind, setTargetKind] = useState<'new-session' | 'session'>(initial?.sessionId ? 'session' : 'new-session');
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [sessionId, setSessionId] = useState(initial?.sessionId ?? '');
  const [recurrenceKind, setRecurrenceKind] = useState<RecurrenceKind>('once');
  const [onceAt, setOnceAt] = useState('');
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState<number>(1);
  const [intervalHours, setIntervalHours] = useState('4');
  const [mode, setMode] = useState<ModeChoice>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // On the shared Escape stack for as long as the dialog is up: Escape is its cancel, and the
  // key is marked handled even while a create is in flight (when it closes nothing, like the
  // backdrop and the cancel button) — so it never falls through to the chat's stop-the-turn
  // shortcut or to a layer underneath (quick panel, Hami).
  useOverlayEscape(true, () => {
    if (!submitting) onClose();
  });
  // Server timezone (RU-13.3 v2 #36). Every time this dialog takes is read in
  // the SERVER's zone — 'once' here (wallClockInZoneToEpoch), daily/weekly on
  // the server — so the dialog itself states that zone next to the time inputs
  // instead of relying on the settings panel's header, which the dialog covers
  // and which the chat-header entrance (BS-21) never shows. There is no
  // browser-zone fallback: until the zone is known a 'once' create waits for it,
  // and a failed lookup is shown with a retry rather than swallowed.
  const [serverTimezone, setServerTimezone] = useState<ServerTimezoneState>({ status: 'loading' });
  const timezoneRequestRef = useRef<Promise<string | null> | null>(null);
  const loadServerTimezone = useCallback((): Promise<string | null> => {
    // One lookup at a time — a create that waits for the zone shares the
    // in-flight request; after a failure the next call asks again (retry).
    if (timezoneRequestRef.current) return timezoneRequestRef.current;
    setServerTimezone({ status: 'loading' });
    const request = promptSchedulesApi
      .list()
      .then((res) => {
        const zone = res.serverTimezone;
        if (!zone) return null;
        // A zone this browser's Intl cannot read is as unusable as no answer.
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return zone;
      })
      .catch(() => null)
      .then((zone) => {
        timezoneRequestRef.current = null;
        setServerTimezone(zone ? { status: 'ready', zone } : { status: 'failed' });
        return zone;
      });
    timezoneRequestRef.current = request;
    return request;
  }, []);
  useEffect(() => {
    void loadServerTimezone();
  }, [loadServerTimezone]);

  // The global settings route lives outside the project layouts, so nothing on
  // the way here fills the project store — on direct entry (/settings deep link
  // or refresh) it is empty and the dialog would offer no project and therefore
  // no sessions. Fetch it ourselves when empty, same idiom as ChatPage.
  useEffect(() => {
    if (projects.length === 0) void fetchProjects();
  }, [projects.length, fetchProjects]);

  // The initial slug was captured at mount; when the fetch above delivers the
  // list afterwards, adopt the first project so the form isn't stuck on ''.
  useEffect(() => {
    if (!projectSlug && projects.length > 0) setProjectSlug(projects[0].projectSlug);
  }, [projects, projectSlug]);

  // Existing-session targeting needs the project's session list; loaded lazily
  // and only for that branch (the sessions API is already paginated/light).
  useEffect(() => {
    if (targetKind !== 'session' || !projectSlug) return;
    let stale = false;
    sessionsApi
      .list(projectSlug, { limit: 50 })
      .then((res) => {
        if (stale) return;
        setSessions(res.sessions);
        setSessionId((prev) => {
          if (res.sessions.some((s) => s.sessionId === prev)) return prev;
          // The caller-designated session must survive list arrival (BS-21):
          // the list is a limit:50 page, so an older session is structurally
          // absent from the response — falling back to the first item here
          // would silently retarget the user's schedule to another session.
          // The select synthesizes an option for it below.
          if (prev && prev === initial?.sessionId && projectSlug === initial?.projectSlug) return prev;
          return res.sessions[0]?.sessionId ?? '';
        });
      })
      .catch(() => {
        if (!stale) setSessions([]);
      });
    return () => {
      stale = true;
    };
  }, [targetKind, projectSlug, initial?.sessionId, initial?.projectSlug]);

  const buildRecurrence = (zone: string | null): PromptScheduleRecurrence | null => {
    if (recurrenceKind === 'once') {
      // Interpret the wall-clock fields in the SERVER's timezone (the rule the
      // dialog states and daily/weekly already follow) — never the browser's.
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(onceAt);
      if (!m || !zone) return null;
      const at = wallClockInZoneToEpoch(
        Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), zone,
      );
      return at === null ? null : { kind: 'once', at };
    }
    const [hourStr, minuteStr] = time.split(':');
    const hour = Number(hourStr);
    const minute = Number(minuteStr);
    if (recurrenceKind === 'daily') return { kind: 'daily', hour, minute };
    if (recurrenceKind === 'weekly') {
      return { kind: 'weekly', day: weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6, hour, minute };
    }
    // Enforce what the input's `min={1}` only suggests (no <form>, so the
    // browser never validates it): a sub-hour fraction or an empty field
    // (Number('') === 0) must not reach the server as a runaway interval.
    const hours = Number(intervalHours);
    if (!intervalInRange(hours)) return null;
    return { kind: 'interval', hours };
  };

  /** The permission choices' own chip labels, so a refusal names modes the way this form does. */
  const modeLabel = (mode: unknown): string | undefined => {
    switch (mode) {
      case 'plan': return t('schedules.dialog.modePlan');
      case 'default': return t('schedules.dialog.modeAsk');
      case 'acceptEdits': return t('schedules.dialog.modeEdits');
      case 'auto': return t('schedules.dialog.modeAuto');
      case 'bypassPermissions': return t('schedules.dialog.modeBypass');
      default: return undefined;
    }
  };

  /**
   * A clamp refusal translated by its branch `code` (RU-13.3 v2 verify28 신규-A) —
   * the server's `reason` is an English sentence addressed to the model, not copy for
   * a person. A response without a code (older server) or naming a mode this form has
   * no chip for falls back to the generic template with that reason.
   */
  const clampMessage = (details: { code?: string; currentMode?: string; requestedMode?: string; reason?: string }): string => {
    const plan = t('schedules.dialog.modePlan');
    const ask = t('schedules.dialog.modeAsk');
    if (details.code === 'plan-held') return t('schedules.dialog.refusedClampPlanHeld', { plan });
    if (details.code === 'dont-ask') return t('schedules.dialog.refusedClampDontAsk', { plan, ask });
    if (details.code === 'broader') {
      const requested = modeLabel(details.requestedMode);
      const current = modeLabel(details.currentMode);
      if (requested && current) return t('schedules.dialog.refusedClampBroader', { requested, current });
    }
    return t('schedules.dialog.refusedClamp', { reason: details.reason });
  };

  /** Ledger refusal `kind` → copy. The server judged; this only translates. */
  const refusalMessage = (err: ApiError): string => {
    const details = err.details as
      | {
          kind?: string;
          reason?: string;
          limit?: number;
          activeCount?: number;
          code?: string;
          currentMode?: string;
          requestedMode?: string;
        }
      | undefined;
    switch (details?.kind) {
      case 'cap':
        return t('schedules.dialog.refusedCap', { limit: details.limit, activeCount: details.activeCount });
      case 'clamp-rejected':
        return clampMessage(details);
      case 'past-fire-time':
        return t('schedules.dialog.refusedPast');
      case 'invalid-recurrence':
        return t('schedules.dialog.refusedInvalidRecurrence', { reason: details.reason });
      default:
        return err.message;
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    if (!prompt.trim() || !projectSlug || (targetKind === 'session' && !sessionId) || (recurrenceKind === 'once' && !onceAt)) {
      setError(t('schedules.dialog.incomplete'));
      return;
    }
    // A filled-in interval outside the accepted range gets the range itself as the
    // message (an empty field stays "incomplete" below).
    if (recurrenceKind === 'interval' && intervalHours.trim() !== '' && !intervalInRange(Number(intervalHours))) {
      setError(
        t('schedules.dialog.intervalOutOfRange', {
          min: MIN_INTERVAL_HOURS.toLocaleString(i18n.language),
          max: MAX_INTERVAL_HOURS.toLocaleString(i18n.language),
        }),
      );
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      let zone = serverTimezone.status === 'ready' ? serverTimezone.zone : null;
      if (recurrenceKind === 'once' && !zone) {
        // The zone has not arrived yet (or the lookup failed): wait for it —
        // or ask again — instead of reading the time in the browser's zone.
        zone = await loadServerTimezone();
        if (!zone) {
          setError(t('schedules.dialog.timezoneFailed'));
          return;
        }
      }
      const recurrence = buildRecurrence(zone);
      if (!recurrence) {
        setError(t('schedules.dialog.incomplete'));
        return;
      }
      await promptSchedulesApi.create({
        prompt: prompt.trim(),
        target:
          targetKind === 'session'
            ? { kind: 'session', sessionId, projectSlug }
            : { kind: 'new-session', projectSlug },
        recurrence,
        ...(mode ? { requestedMode: mode } : {}),
      });
      onCreated();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? refusalMessage(err) : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const inputClass =
    'w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-page ' +
    'text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500';
  const labelClass = 'block text-sm font-medium text-gray-900 dark:text-white mb-1';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-create-title"
      data-testid="schedule-create-dialog"
    >
      <div
        className="w-full bg-white dark:bg-surface-raised shadow-xl rounded-t-2xl max-h-[90vh] overflow-y-auto
                   sm:rounded-lg sm:max-w-lg sm:mx-4 animate-slide-up sm:animate-none p-5 space-y-4"
      >
        <h3 id="schedule-create-title" className="text-base font-semibold text-gray-900 dark:text-white">
          {t('schedules.dialog.title')}
        </h3>

        {/* Prompt */}
        <div>
          <label htmlFor="schedule-prompt" className={labelClass}>
            {t('schedules.dialog.prompt')}
          </label>
          <textarea
            id="schedule-prompt"
            data-testid="schedule-prompt-input"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={3}
            placeholder={t('schedules.dialog.promptPlaceholder')}
            className={`${inputClass} resize-y`}
          />
        </div>

        {/* Project */}
        <div>
          <label htmlFor="schedule-project" className={labelClass}>
            {t('schedules.dialog.project')}
          </label>
          <select
            id="schedule-project"
            data-testid="schedule-project-select"
            value={projectSlug}
            onChange={(e) => {
              // A session belongs to its project: the previous project's pick and list
              // go with it, so a submit before the new list arrives (or after it fails)
              // cannot pair that session with this project (RU-13.3 v2 #11).
              const next = e.target.value;
              setProjectSlug(next);
              setSessions([]);
              setSessionId(next === initial?.projectSlug ? (initial?.sessionId ?? '') : '');
            }}
            className={inputClass}
          >
            {projects.map((p) => (
              <option key={p.projectSlug} value={p.projectSlug}>
                {p.originalPath.split(/[/\\]/).filter(Boolean).pop() || p.projectSlug}
              </option>
            ))}
          </select>
        </div>

        {/* Target: new session vs existing session (runner-resume deliberately absent) */}
        <fieldset>
          <legend className={labelClass}>{t('schedules.dialog.target')}</legend>
          <div className="flex flex-col sm:flex-row gap-2 sm:gap-4">
            {(['new-session', 'session'] as const).map((kind) => (
              <label key={kind} className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                <input
                  type="radio"
                  name="schedule-target"
                  value={kind}
                  checked={targetKind === kind}
                  onChange={() => setTargetKind(kind)}
                  className="w-4 h-4 text-blue-600 focus:ring-blue-500"
                />
                {kind === 'new-session' ? t('schedules.dialog.targetNewSession') : t('schedules.dialog.targetSession')}
              </label>
            ))}
          </div>
          {targetKind === 'session' && (
            <select
              aria-label={t('schedules.dialog.targetSessionSelect')}
              data-testid="schedule-session-select"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              className={`${inputClass} mt-2`}
            >
              {sessions.length === 0 && !sessionId && <option value="">{t('schedules.dialog.noSessions')}</option>}
              {/* Caller-designated session missing from the limit:50 page — keep it
                  selectable instead of letting the list silently drop it (BS-21). */}
              {sessionId && !sessions.some((s) => s.sessionId === sessionId) && (
                <option value={sessionId}>{sessionId}</option>
              )}
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.name || s.firstPrompt || s.sessionId}
                </option>
              ))}
            </select>
          )}
        </fieldset>

        {/* Recurrence */}
        <div>
          <label htmlFor="schedule-recurrence" className={labelClass}>
            {t('schedules.dialog.recurrence')}
          </label>
          <select
            id="schedule-recurrence"
            data-testid="schedule-recurrence-select"
            value={recurrenceKind}
            onChange={(e) => setRecurrenceKind(e.target.value as RecurrenceKind)}
            className={inputClass}
          >
            <option value="once">{t('schedules.recurrence.once')}</option>
            <option value="daily">{t('schedules.recurrence.daily')}</option>
            <option value="weekly">{t('schedules.recurrence.weekly')}</option>
            <option value="interval">{t('schedules.recurrence.interval')}</option>
          </select>

          <div className="mt-2 flex flex-col sm:flex-row gap-2">
            {recurrenceKind === 'once' && (
              <input
                type="datetime-local"
                aria-label={t('schedules.dialog.onceAt')}
                data-testid="schedule-once-at"
                value={onceAt}
                onChange={(e) => setOnceAt(e.target.value)}
                className={inputClass}
              />
            )}
            {(recurrenceKind === 'daily' || recurrenceKind === 'weekly') && (
              <>
                {recurrenceKind === 'weekly' && (
                  <select
                    aria-label={t('schedules.dialog.weekday')}
                    data-testid="schedule-weekday"
                    value={weekday}
                    onChange={(e) => setWeekday(Number(e.target.value))}
                    className={inputClass}
                  >
                    {WEEKDAYS.map((d) => (
                      <option key={d} value={d}>
                        {t(`schedules.weekdays.${d}`)}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="time"
                  aria-label={t('schedules.dialog.time')}
                  data-testid="schedule-time"
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                  className={inputClass}
                />
              </>
            )}
            {recurrenceKind === 'interval' && (
              <input
                type="number"
                min={MIN_INTERVAL_HOURS}
                max={MAX_INTERVAL_HOURS}
                aria-label={t('schedules.dialog.intervalHours')}
                data-testid="schedule-interval-hours"
                value={intervalHours}
                onChange={(e) => setIntervalHours(e.target.value)}
                className={inputClass}
              />
            )}
          </div>
          {/* The zone every time above is read in (RU-13.3 v2 #36) — 'interval'
              takes no time of day, so it needs no zone. */}
          {recurrenceKind !== 'interval' && (
            <div className="mt-2 text-xs" data-testid="schedule-dialog-timezone" aria-live="polite">
              {serverTimezone.status === 'ready' && (
                <p className="text-gray-500 dark:text-gray-300">
                  {t('schedules.timezoneLabel', { timezone: serverTimezone.zone })}
                </p>
              )}
              {serverTimezone.status === 'loading' && (
                <p className="flex items-center gap-1.5 text-gray-500 dark:text-gray-300">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  {t('schedules.dialog.timezoneLoading')}
                </p>
              )}
              {serverTimezone.status === 'failed' && (
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-red-600 dark:text-red-400">{t('schedules.dialog.timezoneFailed')}</p>
                  <button
                    type="button"
                    onClick={() => void loadServerTimezone()}
                    data-testid="schedule-dialog-timezone-retry"
                    className="px-2 py-1 rounded-lg text-blue-600 dark:text-blue-400 hover:bg-gray-100 dark:hover:bg-surface-hover"
                  >
                    {t('schedules.dialog.timezoneRetry')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Permission mode — default is inherit (requestedMode omitted). The server
            clamps a broader request and the refusal copy renders below. */}
        <div>
          <label htmlFor="schedule-mode" className={labelClass}>
            {t('schedules.dialog.mode')}
          </label>
          <select
            id="schedule-mode"
            data-testid="schedule-mode-select"
            value={mode}
            onChange={(e) => setMode(e.target.value as ModeChoice)}
            className={inputClass}
          >
            <option value="">{t('schedules.dialog.modeInherit')}</option>
            <option value="plan">{t('schedules.dialog.modePlan')}</option>
            <option value="default">{t('schedules.dialog.modeAsk')}</option>
            {/* Named like the permission chip (RU-03.2.3 v2 verify16 신규-A): "Edits" = acceptEdits,
                "Auto" = the classifier `auto`. */}
            <option value="acceptEdits">{t('schedules.dialog.modeEdits')}</option>
            <option value="auto">{t('schedules.dialog.modeAuto')}</option>
            <option value="bypassPermissions">{t('schedules.dialog.modeBypass')}</option>
          </select>
        </div>

        {error && (
          <p className="text-sm text-red-600 dark:text-red-400" data-testid="schedule-create-error" role="alert">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="px-4 py-2 text-sm rounded-lg text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-hover"
          >
            {t('schedules.dialog.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting}
            data-testid="schedule-create-submit"
            className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50
                       flex items-center gap-2"
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            <span>{t('schedules.dialog.create')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
