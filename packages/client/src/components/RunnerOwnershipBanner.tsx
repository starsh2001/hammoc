/**
 * A conversation-level view of automatic work: the task, what this
 * conversation is doing, and the next useful action. Ownership and the
 * current turn are separate facts — ownership locks nothing a person types
 * (ISSUE-161: their turns and the run's take turns), and a person's own turn
 * is never presented as automatic execution. Controls use the live task
 * state and keep the server as the final authority.
 *
 * The strip's colour follows the status it shows (owner request 2026-10-21):
 * indigo while the work goes on, cyan while it waits for an answer here,
 * amber while it is held (a pause booked or landed, a full disk, a usage-limit
 * auto-resume, a reply its conversation stopped), red when an error stopped it, and gray once nothing goes on
 * here any more — this conversation's task is done, or the run has moved on
 * to another conversation.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ExternalLink,
  ListOrdered,
  Loader2,
  MessageSquare,
  Pause,
  Play,
} from 'lucide-react';
import type {
  RunnerInstanceDetail,
  RunnerInstanceRow,
  RunnerIsolationStatus,
} from '@hammoc/shared';
import { scriptRunnerApi } from '../services/api/scriptRunner';
import { ApiError } from '../services/api/client';
import { DETAIL_TIMEOUT_MS } from '../stores/scriptRunnerStore';
import { useChainStore } from '../stores/chainStore';
import {
  getSocket,
  joinProjectRoom,
  leaveProjectRoom,
} from '../services/socket';
import {
  diskWaitDrives,
  autoResumeCauseSuffix,
  formatAutoResumeTime,
  RunnerStateBadge,
  RunnerTime,
  isTurnStoppedReason,
  RunnerStopReasonLines,
  toastRunnerError,
  toastSkippedHeld,
  interjectionCauseText,
} from './scriptRunner/runnerUi';

interface RunnerOwnershipBannerProps {
  owner: { instanceId: string; displayName?: string };
  /** The current conversation's streaming signal, not the task's state. */
  driving: boolean;
  /** Whose turn that is, as the turn's own start signal said (true = the run's, false = a
   * person's); undefined when it did not say — this tab's own send, an older server. */
  runnerTurn?: boolean;
  projectSlug?: string;
  sessionId?: string;
}

type BannerStatusKey =
  | 'pausing'
  | 'resuming'
  | 'resumeQueued'
  | 'userResponding'
  | 'waitingForDisk'
  | 'waitingForTurnSlot'
  | 'finishedConversation'
  | 'waiting'
  | 'autoResume'
  | 'actionNeeded'
  | 'stoppedInConversation'
  | 'paused'
  | 'driving'
  | 'holding'
  | 'movedOn'
  | 'loading'
  | 'unavailable';

type BannerTone = 'active' | 'attention' | 'hold' | 'error' | 'idle';

const TONE_BY_STATUS: Record<BannerStatusKey, BannerTone> = {
  driving: 'active',
  userResponding: 'active',
  resuming: 'active',
  resumeQueued: 'active',
  holding: 'active',
  waiting: 'attention',
  pausing: 'hold',
  paused: 'hold',
  waitingForDisk: 'hold',
  waitingForTurnSlot: 'hold',
  autoResume: 'hold',
  actionNeeded: 'error',
  stoppedInConversation: 'hold',
  finishedConversation: 'idle',
  movedOn: 'idle',
  // The task state is not known yet (or cannot be read): neutral, never a
  // guessed "going on" (RU-15.2 v2 #23, owner answer Q39 ⓐ).
  loading: 'idle',
  unavailable: 'idle',
};

const TONES: Record<
  BannerTone,
  { surface: string; icon: string; text: string; control: string; label: string; summary: string; muted: string; button: string }
> = {
  active: {
    surface: 'bg-indigo-100 dark:bg-indigo-900/40 border-indigo-300 dark:border-indigo-700',
    icon: 'text-indigo-600 dark:text-indigo-400',
    text: 'text-indigo-800 dark:text-indigo-200',
    control: 'text-indigo-700 dark:text-indigo-300 hover:bg-indigo-200/60 dark:hover:bg-indigo-800/50',
    label: 'text-indigo-600 dark:text-indigo-300/80',
    summary: 'border-indigo-200 text-indigo-900 dark:border-indigo-800/60 dark:text-indigo-100',
    muted: 'text-indigo-800/80 dark:text-indigo-200/80',
    button:
      'border-indigo-300 text-indigo-800 focus-visible:ring-indigo-500 dark:border-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-200 dark:hover:bg-indigo-900/60',
  },
  attention: {
    surface: 'bg-cyan-100 dark:bg-cyan-900/40 border-cyan-300 dark:border-cyan-700',
    icon: 'text-cyan-600 dark:text-cyan-400',
    text: 'text-cyan-800 dark:text-cyan-200',
    control: 'text-cyan-700 dark:text-cyan-300 hover:bg-cyan-200/60 dark:hover:bg-cyan-800/50',
    label: 'text-cyan-600 dark:text-cyan-300/80',
    summary: 'border-cyan-200 text-cyan-900 dark:border-cyan-800/60 dark:text-cyan-100',
    muted: 'text-cyan-800/80 dark:text-cyan-200/80',
    button:
      'border-cyan-300 text-cyan-800 focus-visible:ring-cyan-500 dark:border-cyan-700 dark:bg-cyan-950/40 dark:text-cyan-200 dark:hover:bg-cyan-900/60',
  },
  hold: {
    surface: 'bg-amber-100 dark:bg-amber-900/40 border-amber-300 dark:border-amber-700',
    icon: 'text-amber-600 dark:text-amber-400',
    text: 'text-amber-800 dark:text-amber-200',
    control: 'text-amber-700 dark:text-amber-300 hover:bg-amber-200/60 dark:hover:bg-amber-800/50',
    label: 'text-amber-700 dark:text-amber-300/80',
    summary: 'border-amber-200 text-amber-900 dark:border-amber-800/60 dark:text-amber-100',
    muted: 'text-amber-800/80 dark:text-amber-200/80',
    button:
      'border-amber-300 text-amber-800 focus-visible:ring-amber-500 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-900/60',
  },
  error: {
    surface: 'bg-red-100 dark:bg-red-900/40 border-red-300 dark:border-red-700',
    icon: 'text-red-600 dark:text-red-400',
    text: 'text-red-800 dark:text-red-200',
    control: 'text-red-700 dark:text-red-300 hover:bg-red-200/60 dark:hover:bg-red-800/50',
    label: 'text-red-600 dark:text-red-300/80',
    summary: 'border-red-200 text-red-900 dark:border-red-800/60 dark:text-red-100',
    muted: 'text-red-800/80 dark:text-red-200/80',
    button:
      'border-red-300 text-red-800 focus-visible:ring-red-500 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200 dark:hover:bg-red-900/60',
  },
  idle: {
    surface: 'bg-gray-100 dark:bg-surface-raised border-gray-300 dark:border-surface-line',
    icon: 'text-gray-500 dark:text-gray-400',
    text: 'text-gray-700 dark:text-gray-200',
    control: 'text-gray-600 dark:text-gray-300 hover:bg-gray-200/70 dark:hover:bg-surface-subtle',
    label: 'text-gray-500 dark:text-gray-400',
    summary: 'border-gray-200 text-gray-800 dark:border-surface-line dark:text-gray-100',
    muted: 'text-gray-600 dark:text-gray-300',
    button:
      'border-gray-300 text-gray-700 focus-visible:ring-gray-400 dark:border-surface-line dark:bg-surface-sunken dark:text-gray-200 dark:hover:bg-surface-subtle',
  },
};

function taskPath(detail: RunnerInstanceDetail | null, taskId?: string): RunnerInstanceRow[] {
  if (!detail || !taskId) return [];
  const tasks = new Map(
    [...(detail.ancestors ?? []), detail.instance, ...(detail.descendants ?? detail.children)].map(
      (task) => [task.instanceId, task]
    )
  );
  const path: RunnerInstanceRow[] = [];
  const seen = new Set<string>();
  let task = tasks.get(taskId);
  while (task && !seen.has(task.instanceId)) {
    seen.add(task.instanceId);
    path.unshift(task);
    task = task.parentInstanceId ? tasks.get(task.parentInstanceId) : undefined;
  }
  return path;
}

export function RunnerOwnershipBanner({
  owner,
  driving,
  runnerTurn,
  projectSlug,
  sessionId,
}: RunnerOwnershipBannerProps) {
  const { t, i18n } = useTranslation('chat');
  const { t: tCommon } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<'pause' | 'resume' | 'cancelPause' | null>(null);
  const summaryId = useId();
  const { detail, failed, failure, isolation, refresh } = useBannerDetail(
    projectSlug,
    owner.instanceId,
    sessionId
  );
  const actionScope = `${projectSlug ?? ''}/${owner.instanceId}/${sessionId ?? ''}`;
  const scopeRef = useRef(actionScope);
  scopeRef.current = actionScope;

  useEffect(() => {
    scopeRef.current = actionScope;
    setPending(null);
    setOpen(false);
    return () => {
      scopeRef.current = '';
    };
  }, [actionScope]);

  const session = detail?.sessions?.find((candidate) => candidate.sessionId === sessionId);
  // Whose turn is running: the turn's start signal says it the moment the turn
  // opens. The task summary is read later and may predate the turn — its "not
  // the run's turn" then means "no turn yet", not a person's (RU-15.2 v2
  // verify24 신규-A) — so it only decides when the signal did not say. Before
  // either is known, a running turn reads as the run's.
  const automaticTurn = driving && (runnerTurn ?? (session ? session.runnerTurn : true));
  const userTurn = driving && !automaticTurn;
  const path = taskPath(detail, session?.ownerInstanceId ?? owner.instanceId);
  const focusedTask = path.at(-1);
  const rootTask = detail?.instance;
  // Story 59.2 (AC12): status and controls follow the member that drives
  // this conversation — a message here stops that member, and only its own
  // resume lifts it. The root when the member is not found or its body has
  // ended (nothing of it left to pause or resume); whole-tree control lives
  // in the run's detail page.
  const driverTask =
    focusedTask && focusedTask.state !== 'completed' && focusedTask.state !== 'aborted'
      ? focusedTask
      : rootTask;
  const name = rootTask?.displayName ?? owner.displayName ?? owner.instanceId;
  const resumable = (task?: RunnerInstanceRow) =>
    task?.state === 'paused' || task?.state === 'error-paused';
  // A waiting member has finished its own body but can resume its stopped
  // descendants.
  const stoppedBelow = (detail?.descendants ?? detail?.children ?? []).some(
    (task) =>
      task.instanceId !== driverTask?.instanceId &&
      resumable(task) &&
      taskPath(detail, task.instanceId).some((step) => step.instanceId === driverTask?.instanceId)
  );
  const resumeTarget =
    resumable(driverTask) || (driverTask?.state === 'awaiting-children' && stoppedBelow)
      ? driverTask
      : undefined;
  // Ownership can outlive the actual member's body (a finished member whose
  // root still runs).
  const actualOwner =
    session?.ownerInstanceId === focusedTask?.instanceId ? focusedTask : undefined;
  const canPause =
    !!projectSlug && !!driverTask && ['running', 'awaiting-children'].includes(driverTask.state);
  const canResume = !!projectSlug && !!resumeTarget;
  // The banner pauses the driving member, so its pending pause is the one
  // this banner can call off.
  const pausePending = !!projectSlug && driverTask?.pausePending === true;
  // A called-off pause still lands at the turn end, then the run resumes.
  const resumeQueued = !pausePending && driverTask?.resumeQueued === true;
  // The stop an interjection held has landed, but the message that made it
  // still waits in this conversation's queue — it goes out a moment after the
  // step's turn (RU-15.2 v2 #25). Until it does, the stop reads as still on
  // its way, not as "paused, resume when fixed": a resume now would carry on
  // before the message is answered. Matched by id, so the run's own queued
  // input never holds the banner here.
  const chainItems = useChainStore((state) => (state.sessionId === sessionId ? state.chainItems : undefined));
  const heldCauseIds = driverTask?.interjectionHeld ? driverTask.interjection?.causeIds : undefined;
  const interjectionQueued =
    driverTask?.state === 'paused' &&
    !!heldCauseIds &&
    !!chainItems?.some(
      (item) => (item.status === 'pending' || item.status === 'sending') && heldCauseIds.includes(item.id)
    );
  // Something stopped comes first: continuing it is the next useful action.
  const primaryAction = interjectionQueued
    ? undefined
    : pausePending
      ? 'cancelPause'
      : canResume
        ? 'resume'
        : canPause
          ? 'pause'
          : undefined;
  const waiting = session?.isWaiting || session?.hasPendingQuestion;
  // The tree waits below are read across every member, while the banner
  // follows the member driving this conversation: when that member itself
  // stopped (paused, error-paused, an auto-resume booked), its stop is what
  // a person must see and act on — another member's wait never covers it
  // (RU-14.1 v2 verify9 new-B).
  const driverStopped =
    driverTask?.state === 'paused' || driverTask?.state === 'error-paused' || !!driverTask?.autoResume;
  const treeWaitShown = !automaticTurn && !driverStopped;
  // The run holds its next turn until a disk it writes to has space again.
  const diskWaits = [rootTask, ...(detail?.descendants ?? detail?.children ?? [])].flatMap(
    (task) => task?.waitingForDisk ?? []
  );
  const waitingForDisk = treeWaitShown && diskWaits.length > 0;
  // Its next turn waits in line for a server-wide turn slot (RU-14.1 v2 #13).
  const slotWait = treeWaitShown
    ? [rootTask, ...(detail?.descendants ?? detail?.children ?? [])].find((task) => task?.waitingForTurnSlot)
        ?.waitingForTurnSlot
    : undefined;
  const errorPaused = driverTask?.state === 'error-paused';
  // A stop its conversation made (Stop, a refused approval card) is a hold
  // someone meant, not an error (RU-15.2 v2 #14).
  const turnStopped = errorPaused && isTurnStoppedReason(driverTask?.stateReason);
  const paused = driverTask?.state === 'paused';
  // A usage-limit stop with an auto-resume booked (Story 55.4) says when —
  // the driving member's own stop (Story 59.3, INTJ-105 ⑷). An interjection
  // hold refuses that auto-resume, so a held stop says why instead.
  const autoResume = driverTask?.interjectionHeld ? undefined : driverTask?.autoResume;
  // The run took up another conversation after this one (a loop's earlier
  // iterations): it goes on there, and nothing does here until it returns.
  const movedOn = !!sessionId && !!detail?.lastSessionId && detail.lastSessionId !== sessionId;
  const statusKey: BannerStatusKey = pending
    ? pending === 'pause'
      ? 'pausing'
      : 'resuming'
    : pausePending
      ? 'pausing'
      : resumeQueued
        ? 'resumeQueued'
        : userTurn
          ? 'userResponding'
          : interjectionQueued
            ? 'pausing'
            : waitingForDisk
              ? 'waitingForDisk'
              : slotWait
                ? 'waitingForTurnSlot'
                : actualOwner?.state === 'completed' || actualOwner?.state === 'aborted'
                ? 'finishedConversation'
                : waiting
                  ? 'waiting'
                  : autoResume
                    ? 'autoResume'
                    : turnStopped
                      ? 'stoppedInConversation'
                      : errorPaused
                        ? 'actionNeeded'
                        : paused
                          ? 'paused'
                          : automaticTurn
                            ? 'driving'
                            : !detail
                              ? // Every branch above that reads the task is false
                                // only because nothing has been read yet — the
                                // fall-through "holding" would assert a state the
                                // banner does not know (RU-15.2 v2 #23). A 404 is
                                // not re-read, so it says the read failed.
                                failure === 'missing'
                                ? 'unavailable'
                                : 'loading'
                              : movedOn
                                ? 'movedOn'
                                : 'holding';
  const tone = TONES[TONE_BY_STATUS[statusKey]];
  const control = `-my-2 h-8 inline-flex items-center gap-1 px-2 rounded ${tone.control}`;
  const fieldLabel = `whitespace-nowrap ${tone.label}`;
  // The arguments follow the status picked above, so the text can never fill
  // one state's placeholders with another state's values (verify9 new-B).
  const statusArgs =
    statusKey === 'autoResume' && autoResume
      ? { time: formatAutoResumeTime(autoResume.fireAt, i18n.language) }
      : statusKey === 'waitingForDisk'
        ? { drives: diskWaitDrives(diskWaits) }
        : statusKey === 'waitingForTurnSlot' && slotWait
          ? { cap: slotWait.cap }
          : undefined;
  // A person's turn has one long text: only this conversation waits for it.
  // An auto-resume's long text names what stopped the run — a usage limit,
  // a transient server error, or neither when the reservation predates the
  // recorded cause (RU-15.2 v2 #29); the short label names no cause.
  const statusTextKey =
    statusKey === 'userResponding'
      ? 'userRespondingConversationOnly'
      : statusKey === 'autoResume'
        ? `autoResume${autoResumeCauseSuffix(autoResume?.cause)}`
        : statusKey;
  // Story 59.3 (AC4): a stop an interjection holds says why — the short
  // label stays as it is.
  const held = driverTask?.interjectionHeld === true;
  const heldCause = held ? interjectionCauseText(driverTask?.interjection, tCommon, sessionId) : undefined;
  const heldStatus =
    !held || pending
      ? undefined
      : statusKey === 'pausing'
        ? t(
            driverTask?.interjection?.via === 'direct'
              ? 'runnerLock.interjection.pendingDirect'
              : 'runnerLock.interjection.pendingQueued'
          )
        : statusKey === 'paused'
          ? t('runnerLock.interjection.paused', { cause: heldCause })
          : undefined;
  const heldErrorLine = held && errorPaused ? t('runnerLock.interjection.errorPaused', { cause: heldCause }) : undefined;
  // Members below the driving one an interjection holds: it stands waiting
  // for a person to resume each in its own conversation.
  const heldBelow = (detail?.descendants ?? detail?.children ?? [])
    .filter(
      (task) =>
        task.interjectionHeld &&
        task.instanceId !== driverTask?.instanceId &&
        task.state !== 'completed' &&
        task.state !== 'aborted' &&
        taskPath(detail, task.instanceId).some((step) => step.instanceId === driverTask?.instanceId)
    )
    .map((task) => task.displayName);
  const status = heldStatus ?? t(`runnerLock.${statusTextKey}`, statusArgs);
  const compactStatus = t(`runnerLock.bannerStatus.${statusKey}`, statusArgs);
  const lastLog = focusedTask?.lastLog ?? rootTask?.lastLog;
  const stopReason = errorPaused ? driverTask?.stateReason : undefined;
  const Icon = userTurn ? MessageSquare : ListOrdered;

  const runAction = async (action: 'pause' | 'resume' | 'cancelPause') => {
    if (!projectSlug || pending || failed) return;
    const scope = actionScope;
    setPending(action);
    try {
      if (action === 'pause' && canPause && driverTask) {
        await scriptRunnerApi.pause(projectSlug, driverTask.instanceId);
      } else if (action === 'cancelPause' && pausePending && driverTask) {
        const result = await scriptRunnerApi.resume(projectSlug, driverTask.instanceId);
        if (scopeRef.current === scope) toastSkippedHeld(result.skippedHeld, tCommon);
      } else if (action === 'resume' && resumeTarget && isolation?.available !== false) {
        const result = await scriptRunnerApi.resume(projectSlug, resumeTarget.instanceId);
        if (scopeRef.current === scope) toastSkippedHeld(result.skippedHeld, tCommon);
      }
    } catch (err) {
      if (scopeRef.current === scope) toastRunnerError(err, tCommon);
    } finally {
      if (scopeRef.current === scope) {
        setPending(null);
        refresh();
      }
    }
  };

  return (
    <div
      role="banner"
      aria-live="polite"
      aria-label={t('runnerLock.label')}
      data-testid={automaticTurn ? 'runner-ownership-banner' : 'runner-ownership-lockbar'}
      data-tone={TONE_BY_STATUS[statusKey]}
      className={`w-full content-container banner-full-mobile sticky top-0 z-10 ${automaticTurn ? 'shadow-sm' : ''}
                 border-b ${tone.surface}`}
    >
      <div className="px-4 py-2 flex items-center gap-2 min-w-0">
        <Icon
          size={14}
          className={`${tone.icon} flex-shrink-0`}
          aria-hidden="true"
        />
        <div className={`flex items-center gap-1.5 min-w-0 text-xs font-medium ${tone.text}`}>
          <span className="truncate min-w-0" title={name}>
            {t('runnerLock.scriptName', { name })}
          </span>
          <span className="flex-shrink-0 whitespace-nowrap" title={status}>
            {'\u00b7 '}
            {compactStatus}
          </span>
        </div>
        {projectSlug && (
          <span className="ml-auto flex items-center gap-1 flex-shrink-0">
            <Link
              to={`/project/${projectSlug}/runner/${owner.instanceId}`}
              className={`${control} text-xs font-medium`}
              data-testid="runner-banner-open"
            >
              <ExternalLink size={12} aria-hidden="true" />
              {t('runnerLock.open')}
            </Link>
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              aria-controls={open ? summaryId : undefined}
              aria-label={t(open ? 'runnerLock.hideSummary' : 'runnerLock.showSummary')}
              className={control}
              data-testid="runner-banner-toggle"
            >
              <ChevronDown
                size={14}
                className={`transition-transform ${open ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>
          </span>
        )}
      </div>
      {/* With the summary open and no task read, the summary says the same
          sentence — one place says it (RU-15.2 v2 verify24 신규-B). */}
      {projectSlug && failed && (detail || !open) && (
        <p
          className={`px-4 pb-2 text-xs ${tone.muted}`}
          role="status"
          data-testid="runner-banner-stale"
        >
          {t(detail ? 'runnerLock.summaryStale' : 'runnerLock.summaryUnavailable')}
        </p>
      )}
      {projectSlug && open && (
        <div
          id={summaryId}
          className={`mx-4 border-t pb-3 pt-2 text-xs ${tone.summary}`}
          data-testid="runner-banner-summary"
        >
          {!detail ? (
            <p>{t(failed ? 'runnerLock.summaryUnavailable' : 'runnerLock.summaryLoading')}</p>
          ) : (
            <>
              <dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-4 gap-y-1.5">
                <dt className={fieldLabel}>{t('runnerLock.statusLabel')}</dt>
                <dd className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <RunnerStateBadge
                      state={(driverTask ?? detail.instance).state}
                      reason={(driverTask ?? detail.instance).stateReason}
                    />
                    <span className={tone.label}>
                      <RunnerTime
                        iso={detail.instance.createdAt}
                        label={(time) => t('runnerLock.startedAt', { time })}
                      />
                    </span>
                  </div>
                  <p className="break-words">{status}</p>
                  {heldErrorLine && (
                    <p className="break-words" data-testid="runner-banner-interjection-error">
                      {heldErrorLine}
                    </p>
                  )}
                  {heldBelow.length > 0 && (
                    <p className="break-words" data-testid="runner-banner-held-below">
                      {t('runnerLock.interjection.heldBelow', { names: heldBelow.join(', ') })}
                    </p>
                  )}
                </dd>
                {session?.title && (
                  <>
                    <dt className={fieldLabel}>{t('runnerLock.currentConversation')}</dt>
                    <dd className="min-w-0 break-words">{session.title}</dd>
                  </>
                )}
                {path.length > 1 && (
                  <>
                    <dt className={fieldLabel}>{t('runnerLock.workPath')}</dt>
                    <dd className="min-w-0 break-words">
                      {path.map((task) => task.displayName).join(' › ')}
                    </dd>
                  </>
                )}
                <dt className={fieldLabel}>{t('runnerLock.progressLabel')}</dt>
                <dd className="min-w-0 break-words">
                  {lastLog ?? (
                    <span className={tone.label}>
                      {t('runnerLock.noCurrentWork')}
                    </span>
                  )}
                </dd>
                {stopReason && (
                  <>
                    <dt className={turnStopped ? fieldLabel : 'whitespace-nowrap text-red-700 dark:text-red-300/80'}>
                      {t('runnerLock.reasonLabel')}
                    </dt>
                    <dd className={`min-w-0 break-words ${turnStopped ? '' : 'text-red-700 dark:text-red-300'}`}>
                      <RunnerStopReasonLines reason={stopReason} />
                    </dd>
                  </>
                )}
              </dl>
              {primaryAction && (
                <div className="pt-2.5">
                  <button
                    type="button"
                    onClick={() => void runAction(primaryAction)}
                    disabled={
                      !!pending ||
                      failed ||
                      (primaryAction === 'resume' && isolation?.available === false)
                    }
                    title={
                      primaryAction === 'resume' && isolation?.available === false
                        ? isolation.reason
                        : undefined
                    }
                    className={`inline-flex min-h-11 items-center gap-1.5 rounded-md border bg-white/70 px-3 text-xs font-medium hover:bg-white focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 ${tone.button}`}
                    data-testid="runner-banner-primary"
                  >
                    {pending ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : primaryAction === 'pause' ? (
                      <Pause size={14} aria-hidden="true" />
                    ) : (
                      <Play size={14} aria-hidden="true" />
                    )}
                    <span>
                      {t(
                        {
                          pause: 'runnerLock.pause',
                          resume: 'runnerLock.resume',
                          cancelPause: 'runnerLock.cancelPause',
                        }[primaryAction]
                      )}
                    </span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Always load task state, even with the overview closed. A failed refresh
 * keeps readable context but disables controls until a fresh read succeeds. */
function useBannerDetail(projectSlug?: string, instanceId?: string, sessionId?: string) {
  const [detail, setDetail] = useState<RunnerInstanceDetail | null>(null);
  const [loadedScope, setLoadedScope] = useState('');
  /** 'transient' retries on a timer; 'missing' (404) does not — the instance
   * does not exist (a debug-hook owner, an unreadable record), so polling
   * would 404 forever. Socket events still re-fire load on real changes. */
  const [failure, setFailure] = useState<false | 'transient' | 'missing'>(false);
  const failed = failure !== false;
  const [isolation, setIsolation] = useState<RunnerIsolationStatus>();
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);
  const scope = `${projectSlug ?? ''}/${instanceId ?? ''}/${sessionId ?? ''}`;

  useEffect(() => {
    setDetail(null);
    setFailure(false);
    setIsolation(undefined);
    if (!projectSlug || !instanceId) return;
    let alive = true;
    // One read in flight per kind; a request asked meanwhile is asked once
    // more after it answers (RU-15.2 v2 #1). Progress arrives for this task,
    // each descendant AND each ancestor, and stacking those reads with "only
    // the newest answer lands" dropped every answer while events came faster
    // than responses — the banner froze through a parallel burst.
    const coalesced = (read: () => Promise<unknown>) => {
      let busy = false;
      let again = false;
      const run = () => {
        if (busy) {
          again = true;
          return;
        }
        busy = true;
        again = false;
        void read().finally(() => {
          busy = false;
          if (alive && again) run();
        });
      };
      return run;
    };
    const load = coalesced(() => {
      const abort = new AbortController();
      const deadline = setTimeout(() => abort.abort(), DETAIL_TIMEOUT_MS);
      return scriptRunnerApi
        .getInstance(projectSlug, instanceId, { signal: abort.signal })
        .then(
          (value) => {
            if (alive) {
              setDetail(value);
              setLoadedScope(scope);
              setFailure(false);
            }
          },
          (err) => {
            if (alive) setFailure(err instanceof ApiError && err.status === 404 ? 'missing' : 'transient');
          }
        )
        .finally(() => clearTimeout(deadline));
    });
    const loadIsolation = coalesced(() =>
      scriptRunnerApi.listInstances(projectSlug).then(
        (value) => {
          if (alive) setIsolation(value.isolation);
        },
        () => {
          /* A resume request still receives the server's availability judgment. */
        }
      )
    );
    refreshRef.current = load;
    load();
    loadIsolation();
    const socket = getSocket();
    joinProjectRoom(projectSlug);
    const onProgress = (data: { projectSlug: string; instanceId: string }) => {
      const current = detailRef.current;
      if (
        data.projectSlug === projectSlug &&
        (data.instanceId === instanceId ||
          [
            ...(current?.descendants ?? current?.children ?? []),
            ...(current?.ancestors ?? []),
          ].some((task) => task.instanceId === data.instanceId))
      )
        load();
    };
    const onChange = (data: { projectSlug: string }) => {
      if (data.projectSlug === projectSlug) {
        load();
        loadIsolation();
      }
    };
    const onSessionChange = (data: { projectSlug?: string | null; sessionId: string }) => {
      if (data.projectSlug && data.projectSlug !== projectSlug) return;
      if (
        data.sessionId === sessionId ||
        detailRef.current?.sessions?.some((session) => session.sessionId === data.sessionId)
      )
        load();
    };
    // The socket re-joins its held project rooms itself on every connect, before this runs.
    const onReconnect = () => {
      load();
      loadIsolation();
    };
    socket.on('runner:instance-progress', onProgress);
    socket.on('runner:instances-change', onChange);
    socket.on('session:stream-change', onSessionChange);
    socket.on('session:waiting-change', onSessionChange);
    socket.on('session:question-change', onSessionChange);
    socket.on('session:ownership-change', onSessionChange);
    socket.on('connect', onReconnect);
    return () => {
      alive = false;
      refreshRef.current = () => {};
      socket.off('runner:instance-progress', onProgress);
      socket.off('runner:instances-change', onChange);
      socket.off('session:stream-change', onSessionChange);
      socket.off('session:waiting-change', onSessionChange);
      socket.off('session:question-change', onSessionChange);
      socket.off('session:ownership-change', onSessionChange);
      socket.off('connect', onReconnect);
      leaveProjectRoom(projectSlug);
    };
  }, [projectSlug, instanceId, sessionId]);

  useEffect(() => {
    if (failure !== 'transient') return;
    const timer = setInterval(refresh, 3_000);
    return () => clearInterval(timer);
  }, [failure, refresh]);

  return { detail: loadedScope === scope ? detail : null, failed, failure, isolation, refresh };
}
