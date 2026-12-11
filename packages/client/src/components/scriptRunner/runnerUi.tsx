/**
 * Shared bits of the script-runner hub UI (Story 54.3): the state badge, the
 * ended-state test and the error toast (isolation refusals are identified by
 * code so the toast names the cause, AC8).
 */

import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AlarmClock, Check, Circle, CircleAlert, HardDrive, Hourglass, Loader2, MessageSquare, Pause, Square } from 'lucide-react';
import {
  diskVolumeLabel,
  type DiskSpaceWait,
  type RunnerAutoResume,
  type RunnerHeldMember,
  type RunnerInstanceRow,
  type RunnerInstanceState,
  type RunnerInterjectionCause,
} from '@hammoc/shared';
import { ApiError } from '../../services/api/client';
import { formatBytes, formatRelativeTime, formatDateTime } from '../../utils/formatters';

export const ISOLATION_UNAVAILABLE_CODE = 'SCRIPT_RUNNER_ISOLATION_UNAVAILABLE';
export const TURN_STOPPED_CODE = 'SCRIPT_RUNNER_TURN_STOPPED';

/** A stop its conversation made (the Stop button, a refused approval card,
 * `hammoc_session_stop`) — someone meant it, so surfaces show it as a hold,
 * not as an engine error (RU-15.2 v2 #14). */
export function isTurnStoppedReason(reason: string | undefined): boolean {
  return !!reason && reason.startsWith(`${TURN_STOPPED_CODE}:`);
}

/** The Hammoc-defined codes a run's stop reason can start with
 * (`<code>: <message>` — the server's `SCRIPT_RUNNER_ERRORS`) and the key of
 * the line that says each in the reader's language (RU-15.2 v2 #24).
 * TURN_STOPPED has its own wording; SESSION_LOCKED refuses a person's input
 * and never stops a run. */
const STOP_REASON_KEYS: Readonly<Record<string, string>> = {
  SCRIPT_RUNNER_ENGINE_ERROR: 'engineError',
  SCRIPT_RUNNER_ENGINE_DELIVERY_UNKNOWN: 'engineDeliveryUnknown',
  SCRIPT_RUNNER_SESSION_OWNED: 'sessionOwned',
  SCRIPT_RUNNER_SESSION_RELEASED: 'sessionReleased',
  SCRIPT_RUNNER_CONCURRENT_WRITER: 'concurrentWriter',
  SCRIPT_RUNNER_UNKNOWN_SESSION_NAME: 'unknownSessionName',
  SCRIPT_RUNNER_UNKNOWN_SESSION_ID: 'unknownSessionId',
  SCRIPT_RUNNER_PARALLEL_BRANCH_FAILURE: 'parallelBranchFailure',
  SCRIPT_RUNNER_BRANCH_ENDED: 'branchEnded',
  SCRIPT_RUNNER_NONSERIALIZABLE_ARGUMENT: 'nonserializableArgument',
  SCRIPT_RUNNER_UNKNOWN_SCRIPT_NAME: 'unknownScriptName',
  SCRIPT_RUNNER_CHILD_DEPTH_EXCEEDED: 'childDepthExceeded',
  SCRIPT_RUNNER_CHILD_CAPACITY_EXCEEDED: 'childCapacityExceeded',
  SCRIPT_RUNNER_CHILD_ABORTED: 'childAborted',
  SCRIPT_RUNNER_FORK_UNSUPPORTED: 'forkUnsupported',
  SCRIPT_RUNNER_PROJECT_ROOT_UNAVAILABLE: 'projectRootUnavailable',
  SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT: 'projectFileOutsideRoot',
  SCRIPT_RUNNER_PROJECT_FILE_TOO_LARGE: 'projectFileTooLarge',
  SCRIPT_RUNNER_PROJECT_FILE_BUDGET_EXCEEDED: 'projectFileBudgetExceeded',
  SCRIPT_RUNNER_PROJECT_FILE_READ_FAILED: 'projectFileReadFailed',
  SCRIPT_RUNNER_TOTAL_CALL_BUDGET_EXCEEDED: 'totalCallBudgetExceeded',
  SCRIPT_RUNNER_UNSUPPORTED_ENGINE_SESSION: 'unsupportedEngineSession',
  SCRIPT_RUNNER_JUDGMENT_INDETERMINATE: 'judgmentIndeterminate',
  SCRIPT_RUNNER_SESSION_STILL_ACTIVE: 'sessionStillActive',
  SCRIPT_RUNNER_ISOLATION_UNAVAILABLE: 'isolationUnavailable',
  SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE: 'codeGenerationUnavailable',
  SCRIPT_RUNNER_INVALID_STATE: 'invalidState',
  SCRIPT_RUNNER_CHECKPOINT_FORMAT: 'checkpointFormat',
  SCRIPT_RUNNER_CHECKPOINT_WRITE_FAILED: 'checkpointWriteFailed',
};

/** A run's stop reason as the user reads it (RU-15.2 v2 #24): `summary` says
 * it in their language when Hammoc defined the reason; `raw` is the server's
 * text as written — the code a script branches on and the engine's own
 * message — kept beside it, never replaced. A turn stopped from its
 * conversation is the summary alone (RU-15.2 v2 #14); a reason with no known
 * code (a script's own `throw`, a server-side sentence) is the raw text alone. */
export function runnerStopReason(
  reason: string,
  t: (key: string, opts?: Record<string, unknown>) => string
): { summary?: string; raw?: string } {
  if (isTurnStoppedReason(reason)) return { summary: t('runnerHub.detail.turnStoppedReason') };
  const code = /^([A-Z][A-Z0-9_]*):/.exec(reason)?.[1];
  const key = code !== undefined ? STOP_REASON_KEYS[code] : undefined;
  return key !== undefined ? { summary: t(`runnerHub.stopReason.${key}`), raw: reason } : { raw: reason };
}

/** The stop reason on one line (a list row, a tooltip): the reader's-language
 * line first, then the server's text. */
export function runnerStopReasonText(
  reason: string,
  t: (key: string, opts?: Record<string, unknown>) => string
): string {
  const { summary, raw } = runnerStopReason(reason, t);
  return summary !== undefined && raw !== undefined ? `${summary} — ${raw}` : (summary ?? raw ?? '');
}

/** The stop reason where there is room (the conversation banner, the run's
 * detail): the reader's-language line, the server's text beneath it. */
export function RunnerStopReasonLines({ reason }: { reason: string }) {
  const { t } = useTranslation('common');
  const { summary, raw } = runnerStopReason(reason, t);
  return (
    <>
      {summary !== undefined && (
        <span className="block" data-testid="runner-stop-reason-summary">
          {summary}
        </span>
      )}
      {raw !== undefined && (
        <span
          className={summary !== undefined ? 'mt-0.5 block text-xs opacity-80' : 'block'}
          data-testid="runner-stop-reason-raw"
        >
          {raw}
        </span>
      )}
    </>
  );
}

export const isEndedState = (state: RunnerInstanceState) =>
  state === 'completed' || state === 'aborted';

export const STATE_CLASS: Record<RunnerInstanceState, string> = {
  created: 'bg-gray-100 text-gray-700 dark:bg-gray-700/50 dark:text-gray-200',
  running: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  paused: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  'error-paused': 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
  'awaiting-children': 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300',
  completed: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300',
  aborted: 'bg-slate-200 text-slate-600 dark:bg-slate-700/60 dark:text-slate-300',
};

export const STATE_ICON = {
  created: Circle,
  running: Loader2,
  paused: Pause,
  'error-paused': CircleAlert,
  'awaiting-children': Loader2,
  completed: Check,
  aborted: Square,
};

/** The state a run is coloured as: an error stop its conversation made is a
 * hold someone meant, so it takes the paused tone (RU-15.2 v2 #15). */
export function runnerStateTone(
  state: RunnerInstanceState,
  reason: string | undefined
): RunnerInstanceState {
  return state === 'error-paused' && isTurnStoppedReason(reason) ? 'paused' : state;
}

/** `reason` is the instance's `stateReason` — it picks an error stop's colour
 * and icon; the label and `data-state` stay the state's own. */
export function RunnerStateBadge({ state, reason }: { state: RunnerInstanceState; reason?: string }) {
  const { t } = useTranslation('common');
  const tone = runnerStateTone(state, reason);
  const Icon = STATE_ICON[tone];
  const live = state === 'running' || state === 'awaiting-children';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium whitespace-nowrap ${STATE_CLASS[tone]}`}
      data-testid="runner-state-badge"
      data-state={state}
      data-tone={tone}
    >
      <Icon className={`h-3 w-3 ${live ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
      {t(`runnerHub.state.${state}`)}
    </span>
  );
}

/** Toast a failed hub request. The server message is already localized; an
 * isolation refusal gets the hub's own headline so it reads like the banner. */
export function toastRunnerError(
  err: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string
): void {
  if (err instanceof ApiError) {
    if (err.code === ISOLATION_UNAVAILABLE_CODE) {
      toast.error(t('runnerHub.isolation.title'), { description: err.message });
      return;
    }
    toast.error(err.message);
    return;
  }
  toast.error(t('runnerHub.toast.actionFailed'));
}

export function formatRunnerTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : formatDateTime(date);
}

/** "3분 전" on screen, the full date and time on hover / long-press.
 * `label` wraps the relative time in a sentence ("3분 전 시작") so each
 * language keeps its own word order. */
/** A usage-limit auto-resume time (Story 55.4): just the time when it is
 * today, the date too otherwise. */
export function formatAutoResumeTime(fireAt: number, language: string): string {
  const at = new Date(fireAt);
  const today = at.toDateString() === new Date().toDateString();
  try {
    return new Intl.DateTimeFormat(
      language,
      today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' }
    ).format(at);
  } catch {
    return at.toLocaleString(language);
  }
}

/** The text suffix that names what an auto-resume reservation waits out
 * (RU-15.2 v2 #29): a usage limit says so (the unsuffixed key), a transient
 * server error says it retries, and a reservation booked before the cause
 * was recorded names neither — an unknown cause is not a usage limit. */
export function autoResumeCauseSuffix(cause: RunnerAutoResume['cause']): '' | 'Transient' | 'Unknown' {
  return cause === 'usage-limit' ? '' : cause === 'transient' ? 'Transient' : 'Unknown';
}

/** "Auto-resumes at …" — a stopped run's auto-resume reservation. */
export function RunnerAutoResumeNote({ autoResume }: { autoResume: RunnerAutoResume }) {
  const { t, i18n } = useTranslation('common');
  const { fireAt } = autoResume;
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs text-amber-700 dark:text-amber-300"
      title={t(`runnerHub.detail.autoResumeHint${autoResumeCauseSuffix(autoResume.cause)}`)}
      data-testid="runner-auto-resume-note"
    >
      <AlarmClock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        {t('runnerHub.detail.autoResumeAt', { time: formatAutoResumeTime(fireAt, i18n.language) })}
      </span>
    </span>
  );
}

/** Story 59.2 (AC13): a resume left these members stopped — an
 * interjection holds them and only a person's resume in that conversation
 * lifts it. One toast naming them; nothing when the list is empty. */
export function toastSkippedHeld(
  skippedHeld: readonly RunnerHeldMember[] | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string
): void {
  if (!skippedHeld || skippedHeld.length === 0) return;
  const names = skippedHeld.map((m) => m.displayName).join(', ');
  // Story 59.3 (INTJ-105 ⑶): several members read as several.
  toast.info(
    skippedHeld.length === 1
      ? t('runnerHub.detail.skippedHeld', { name: names })
      : t('runnerHub.detail.skippedHeldMany', { names })
  );
}

/** Longest user string (a conversation title, a prompt head) a cause quotes. */
const CAUSE_TEXT_MAX = 40;

function clipCauseText(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > CAUSE_TEXT_MAX ? `${line.slice(0, CAUSE_TEXT_MAX)}…` : line;
}

/** {cause} of a stop an interjection holds (Story 59.3, AC5): who sent the
 * message and where. `hereSessionId` is the conversation being read — a
 * person's message there is "a message sent to this conversation". Unknown
 * (a record from before 59.3) reads as the generic wording. */
export function interjectionCauseText(
  cause: RunnerInterjectionCause | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string,
  hereSessionId?: string
): string {
  switch (cause?.by) {
    case 'person':
      if (hereSessionId !== undefined && cause.sessionId === hereSessionId) {
        return t('runnerHub.interjection.cause.personHere');
      }
      return cause.sessionTitle
        ? t('runnerHub.interjection.cause.person', { title: clipCauseText(cause.sessionTitle) })
        : t('runnerHub.interjection.cause.personUntitled');
    case 'agent':
      return cause.callerTitle
        ? t('runnerHub.interjection.cause.agent', { title: clipCauseText(cause.callerTitle) })
        : t('runnerHub.interjection.cause.agentUntitled');
    case 'schedule':
      return cause.promptHead
        ? t('runnerHub.interjection.cause.schedule', { head: clipCauseText(cause.promptHead) })
        : t('runnerHub.interjection.cause.scheduleUntitled');
    default:
      return t('runnerHub.interjection.cause.unknown');
  }
}

/** A held row's cause line (Story 59.3, AC6): stopping at this step's end
 * while it still runs, stopped otherwise. Any surface of a held run says it
 * with this line — the Hami unread preview too (RU-05.2 v2 #22). */
export function RunnerInterjectionNote({ row }: { row: Pick<RunnerInstanceRow, 'state' | 'interjection'> }) {
  const { t } = useTranslation('common');
  const cause = interjectionCauseText(row.interjection, t);
  const key = row.state === 'running' || row.state === 'awaiting-children' ? 'notePending' : 'notePaused';
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs text-amber-700 dark:text-amber-300"
      data-testid="runner-interjection-note"
    >
      <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{t(`runnerHub.interjection.${key}`, { cause })}</span>
    </span>
  );
}

/** The run stands waiting for members an interjection holds — a person
 * resumes each in its own conversation (Story 59.2, AC13). */
export function RunnerHeldMembersNote({ names }: { names: readonly string[] }) {
  const { t } = useTranslation('common');
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs text-indigo-700 dark:text-indigo-300"
      data-testid="runner-held-members-note"
    >
      <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{t('runnerHub.detail.heldMembers', { names: names.join(', ') })}</span>
    </span>
  );
}

/** The drives a disk-space wait names — "C:", or "C:, D:". */
export function diskWaitDrives(volumes: DiskSpaceWait[]): string {
  return [...new Set(volumes.map((volume) => diskVolumeLabel(volume.mount)))].join(', ');
}

/** "Waiting for disk space" — the run holds its next turn while a volume it
 * writes to is below the critical disk-space threshold
 * (`RunnerInstanceRow.waitingForDisk`); it goes on by itself once space is back.
 * Each volume carries its own applied threshold (a small volume's is scaled to
 * its size — RU-13.3 v2 #17), so the hint names one threshold only when every
 * waiting volume shares it, and otherwise pairs each drive with its own. */
export function RunnerWaitingForDiskNote({ volumes }: { volumes: DiskSpaceWait[] }) {
  const { t } = useTranslation('common');
  const drives = diskWaitDrives(volumes);
  const thresholds = [...new Set(volumes.map((volume) => volume.criticalBytes))];
  const hint =
    thresholds.length > 1
      ? t('runnerHub.detail.waitingForDiskHintEach', {
          volumes: [
            ...new Set(volumes.map((volume) => `${diskVolumeLabel(volume.mount)} < ${formatBytes(volume.criticalBytes)}`)),
          ].join(', '),
        })
      : t('runnerHub.detail.waitingForDiskHint', { drives, threshold: formatBytes(thresholds[0] ?? 0) });
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs text-red-700 dark:text-red-300"
      title={hint}
      data-testid="runner-waiting-for-disk-note"
    >
      <HardDrive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 wrap-anywhere">{t('runnerHub.detail.waitingForDisk', { drives })}</span>
    </span>
  );
}

/** "Waiting for a turn slot" — every one of the server's concurrent runner
 * turns (`cap`) is in use — by other runs or this run's own parallel turns —
 * so the run's next turn waits in line
 * (`RunnerInstanceRow.waitingForTurnSlot`, RU-14.1 v2 #13); it goes on by
 * itself once one frees. */
export function RunnerWaitingForTurnSlotNote({ cap }: { cap: number }) {
  const { t } = useTranslation('common');
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs text-amber-700 dark:text-amber-300"
      title={t('runnerHub.detail.waitingForTurnSlotHint', { cap })}
      data-testid="runner-waiting-for-turn-slot-note"
    >
      <Hourglass className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 wrap-anywhere">{t('runnerHub.detail.waitingForTurnSlot', { cap })}</span>
    </span>
  );
}

export function RunnerTime({ iso, label }: { iso: string; label?: (time: string) => string }) {
  const valid = !Number.isNaN(new Date(iso).getTime());
  const time = valid ? formatRelativeTime(iso) : iso;
  return (
    <time dateTime={iso} title={formatRunnerTime(iso)}>
      {label ? label(time) : time}
    </time>
  );
}
