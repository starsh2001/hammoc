/** An execution workspace: current work first, technical details on demand. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleAlert,
  Code2,
  GitBranch,
  ListOrdered,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Play,
  Square,
  Trash2,
} from 'lucide-react';
import type { RunnerInstanceDetail, RunnerResumeResponse } from '@hammoc/shared';
import { ConfirmModal } from '../components/ConfirmModal';
import {
  InstanceSourcePanel,
  ModifiedBadge,
  useInstanceSource,
} from '../components/scriptRunner/InstanceSourcePanel';
import { RunnerExecutionView } from '../components/scriptRunner/RunnerExecutionView';
import { RunnerTraceTree } from '../components/scriptRunner/RunnerTraceTree';
import { RunnerWorkTree } from '../components/scriptRunner/RunnerWorkTree';
import {
  RunnerAutoResumeNote,
  RunnerStateBadge,
  RunnerTime,
  RunnerWaitingForDiskNote,
  RunnerWaitingForTurnSlotNote,
  RunnerHeldMembersNote,
  interjectionCauseText,
  isEndedState,
  isTurnStoppedReason,
  runnerStateTone,
  RunnerStopReasonLines,
  toastRunnerError,
  toastSkippedHeld,
} from '../components/scriptRunner/runnerUi';
import { useScriptRunnerHub } from '../hooks/useScriptRunnerHub';
import { promptSchedulesApi } from '../services/api/promptSchedulesApi';
import { scriptRunnerApi } from '../services/api/scriptRunner';
import { useScriptRunnerStore } from '../stores/scriptRunnerStore';
import { visibleBounds } from '../utils/visibleBounds';
import { RunnerIsolationBanner } from './ProjectRunnerPage';

const buttonBase =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-surface-raised disabled:cursor-not-allowed disabled:opacity-50';
const panel =
  'min-w-0 rounded-xl border border-gray-300 bg-gray-50 dark:border-surface-line dark:bg-surface-raised';

function FoldSection({
  title,
  hint,
  icon: Icon,
  children,
  testId,
}: {
  title: string;
  hint?: string;
  icon: typeof Activity;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <details className={`${panel} group`} data-testid={testId}>
      <summary className="flex min-h-16 cursor-pointer list-none items-center gap-3 rounded-xl px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-details-marker]:hidden">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-500 dark:bg-surface-subtle dark:text-gray-400">
          <Icon className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-gray-900 dark:text-gray-100">
            {title}
          </span>
          {hint && (
            <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
              {hint}
            </span>
          )}
        </span>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-gray-400 transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
      </summary>
      <div className="border-t border-gray-300 p-4 dark:border-surface-line">{children}</div>
    </details>
  );
}

const MORE_MENU_GAP = 4; // mt-1 / mb-1
const MORE_MENU_MARGIN = 8;
type MoreMenuPlacement = { side: 'down' } | { side: 'up' } | { side: 'shifted'; top: number };

/**
 * The "more actions" fold on the lifecycle bar. The bar sits right under the
 * header card, so a long title (plus a log line) pushes it to the bottom of a
 * phone screen, where a menu that always opened below landed off screen
 * (RU-15.2 v2 verify22 신규-A). The app owns the open state (the summary's
 * click — keyboard activation included — toggles it instead of the browser),
 * so the menu is measured in the same frame it opens: the visible area and the
 * menu's real height pick the side — below if it fits, else above if it fits,
 * else pushed inside the visible area. It stays hidden until placed, and is
 * re-placed while open on scroll/resize: the bar is sticky, so a scroll can
 * move an upward menu out over the top edge.
 */
function RunnerMoreActions({ label, children }: { label: string; children: React.ReactNode }) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<MoreMenuPlacement | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    const place = () => {
      const details = detailsRef.current;
      const summary = summaryRef.current;
      const menu = menuRef.current;
      if (!details || !summary || !menu) return;
      const button = summary.getBoundingClientRect();
      const bounds = visibleBounds(summary);
      const height = menu.offsetHeight;
      let next: MoreMenuPlacement;
      if (button.bottom + MORE_MENU_GAP + height <= bounds.bottom - MORE_MENU_MARGIN) {
        next = { side: 'down' };
      } else if (button.top - MORE_MENU_GAP - height >= bounds.top + MORE_MENU_MARGIN) {
        next = { side: 'up' };
      } else {
        // Bottom edge inside the visible area; a menu taller than the whole
        // area keeps its top edge in view instead.
        const viewportTop = Math.max(bounds.top, bounds.bottom - MORE_MENU_MARGIN - height);
        next = { side: 'shifted', top: viewportTop - details.getBoundingClientRect().top };
      }
      // Scroll fires often: keep the same object when nothing moved.
      setPlacement((prev) =>
        prev &&
        prev.side === next.side &&
        (prev.side !== 'shifted' || next.side !== 'shifted' || prev.top === next.top)
          ? prev
          : next
      );
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  return (
    <details
      ref={detailsRef}
      className="relative ml-auto"
      data-testid="runner-more-actions"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary
        ref={summaryRef}
        onClick={(e) => {
          e.preventDefault();
          setOpen((was) => !was);
        }}
        className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-3 text-sm text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-surface-subtle [&::-webkit-details-marker]:hidden"
        aria-label={label}
      >
        <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
        <span className="hidden sm:inline!">{label}</span>
      </summary>
      <div
        ref={menuRef}
        className={`absolute right-0 ${placement?.side === 'up' ? 'bottom-full mb-1' : placement?.side === 'shifted' ? '' : 'top-full mt-1'} z-30 w-52 rounded-lg border border-gray-300 bg-white p-1 shadow-lg dark:border-surface-line dark:bg-surface-raised`}
        style={
          !placement
            ? open
              ? { visibility: 'hidden' }
              : undefined
            : placement.side === 'shifted'
              ? { top: placement.top }
              : undefined
        }
        data-testid="runner-more-actions-menu"
        data-placement={placement?.side}
      >
        {children}
      </div>
    </details>
  );
}

export function ProjectRunnerInstancePage() {
  const { t } = useTranslation('common');
  const { projectSlug, instanceId } = useParams<{ projectSlug: string; instanceId: string }>();
  const { refresh } = useScriptRunnerHub(projectSlug, instanceId);
  const detail = useScriptRunnerStore((s) =>
    s.projectSlug === projectSlug && s.detailId === instanceId ? s.detail : null
  );
  const detailError = useScriptRunnerStore((s) =>
    s.projectSlug === projectSlug && s.detailId === instanceId ? s.detailError : null
  );
  const stale = useScriptRunnerStore(
    (s) =>
      s.projectSlug === projectSlug && s.detailId === instanceId && s.detailRefreshError !== null
  );
  const isolation = useScriptRunnerStore((s) =>
    s.projectSlug === projectSlug ? s.list?.isolation : undefined
  );
  if (!projectSlug || !instanceId) return null;
  const back = (
    <Link
      to={`/project/${projectSlug}/runner`}
      className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-gray-500 transition-colors hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-300"
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      {t('runnerHub.detail.back')}
    </Link>
  );
  if (detailError) {
    const missing = detailError.status === 404;
    return (
      <div
        className="content-container space-y-4 px-4 py-4"
        data-testid="runner-instance-not-found"
      >
        {back}
        <div className={`${panel} space-y-3 p-4 sm:p-5`}>
          <CircleAlert className="h-8 w-8 text-gray-400" aria-hidden="true" />
          <p className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            {missing ? t('runnerHub.detail.notFound') : detailError.message}
          </p>
          {missing ? (
            <p className="break-words text-sm text-gray-500 dark:text-gray-400">
              {t('runnerHub.detail.notFoundHint', { id: instanceId })}
            </p>
          ) : (
            // Not "gone" — the hub hook retries on a timer (RU-15.2 v2 #12);
            // the button is there for whoever will not wait.
            <div className="flex flex-wrap items-center gap-3" data-testid="runner-detail-load-retry">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                {t('runnerHub.detail.loadRetrying')}
              </p>
              <button
                type="button"
                onClick={refresh}
                className="inline-flex min-h-11 items-center rounded-lg border border-gray-300 px-3 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-100 dark:border-surface-line dark:text-gray-200 dark:hover:bg-surface-subtle"
              >
                {t('button.retry')}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }
  if (!detail)
    return (
      <div className="content-container space-y-4 px-4 py-4">
        {back}
        <div
          className={`${panel} flex items-center gap-3 p-4 text-sm text-gray-500 dark:text-gray-400`}
        >
          <Loader2 className="h-5 w-5 motion-safe:animate-spin" aria-hidden="true" />
          {t('runnerHub.loading')}
        </div>
      </div>
    );
  return (
    <InstanceDetail
      key={`${projectSlug}:${instanceId}`}
      projectSlug={projectSlug}
      detail={detail}
      stale={stale}
      executionBlocked={isolation?.available === false}
      isolationReason={isolation?.reason}
      back={back}
      onChanged={refresh}
    />
  );
}

interface DetailProps {
  projectSlug: string;
  detail: RunnerInstanceDetail;
  stale: boolean;
  executionBlocked: boolean;
  isolationReason?: string;
  back: React.ReactNode;
  onChanged: () => void;
}

function InstanceDetail({
  projectSlug,
  detail,
  stale,
  executionBlocked,
  isolationReason,
  back,
  onChanged,
}: DetailProps) {
  const { t } = useTranslation('common');
  const { instance } = detail;
  const id = instance.instanceId;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [releaseTarget, setReleaseTarget] = useState<string | null>(null);
  const navigate = useNavigate();
  const source = useInstanceSource(projectSlug, id, instance.state, instance.stoppedAt);
  const ended = isEndedState(instance.state);
  const pausePending = instance.pausePending === true;
  const canPause =
    (instance.state === 'running' || instance.state === 'awaiting-children') && !pausePending;
  const resumable = instance.state === 'paused' || instance.state === 'error-paused';
  const pausedDescendants =
    instance.state === 'awaiting-children' &&
    [...detail.children, ...(detail.descendants ?? [])].some(
      (child) => child.state === 'paused' || child.state === 'error-paused'
    );
  const canResume = resumable || pausedDescendants;
  // Story 59.2 (AC13): members under this run an interjection holds — the
  // run stands waiting for a person to resume each in its own conversation.
  const heldMembers = (detail.descendants ?? detail.children)
    .filter((task) => task.interjectionHeld && task.instanceId !== instance.instanceId)
    .map((task) => task.displayName);
  // The run holds its next turn until a disk it writes to has space again.
  const waitingForDisk = [instance, ...(detail.descendants ?? detail.children)].flatMap(
    (task) => task.waitingForDisk ?? []
  );
  // A member's next turn waits in line for a server-wide turn slot (RU-14.1 v2 #13).
  const slotWait = [instance, ...(detail.descendants ?? detail.children)].find(
    (task) => task.waitingForTurnSlot
  )?.waitingForTurnSlot;
  // A stop its conversation made is a hold someone meant, not an error (RU-15.2 v2 #14).
  const turnStopped = isTurnStoppedReason(instance.stateReason);
  const deletable = ended && !instance.rootInstanceId;
  const childStates = new Map(detail.children.map((c) => [c.instanceId, c]));
  const childNames = new Map(detail.children.map((c) => [c.instanceId, c.displayName]));
  const sessionNames = new Map((detail.sessions ?? []).map((s) => [s.sessionId, s.title]));
  const activeSessions = detail.sessions?.filter(
    (s) => s.owned && s.isStreaming && s.runnerTurn
  ).length;
  // The conversation to jump into: one waiting on a person first, then one
  // with a turn running; otherwise — between two turns, or once the run has
  // stopped or ended — the one the run last took up.
  const sessionList = detail.sessions ?? [];
  const liveSessions = ended
    ? []
    : [
        ...sessionList.filter((s) => s.hasPendingQuestion || s.isWaiting),
        ...sessionList.filter((s) => s.isStreaming && !s.hasPendingQuestion && !s.isWaiting),
      ];
  const jumpSessionId = liveSessions[0]?.sessionId ?? detail.lastSessionId;
  const sessionTitle = (sessionId: string) =>
    sessionNames.get(sessionId)?.trim() ||
    t('runnerHub.work.untitledSession', {
      number: Math.max(0, sessionList.findIndex((s) => s.sessionId === sessionId)) + 1,
    });
  const ancestors = detail.ancestors ?? [];
  const releaseName =
    detail.sessions?.find((s) => s.sessionId === releaseTarget)?.title ||
    t('runnerHub.work.untitledSession', {
      number:
        Math.max(0, detail.sessions?.findIndex((s) => s.sessionId === releaseTarget) ?? 0) + 1,
    });
  const hintKey = pausedDescendants
    ? 'awaitingPausedHint'
    : {
        created: 'createdHint',
        running: 'runningHint',
        paused: 'pausedHint',
        'error-paused': 'errorHint',
        'awaiting-children': 'awaitingHint',
        completed: 'completedHint',
        aborted: 'abortedHint',
      }[instance.state];
  // Story 59.3 (AC6): its own interjection hold takes the status line — why
  // it stops or stopped, and the conversation the message reached.
  const held = !ended && instance.interjectionHeld === true;
  const heldHint = held
    ? t(
        instance.state === 'running' || instance.state === 'awaiting-children'
          ? 'runnerHub.interjection.detailPending'
          : 'runnerHub.interjection.detailPaused',
        { cause: interjectionCauseText(instance.interjection, t) }
      )
    : undefined;
  const heldSessionId = held ? instance.interjection?.sessionId : undefined;
  // The head card's big icon — shape and tile colour come from one tone, the
  // badge's: an error stop is red, a hold someone meant (paused, stopped from
  // its conversation) amber (RU-15.2 v2 #16, #20).
  const headTone: 'ended' | 'paused' | 'error' | 'live' = ended
    ? 'ended'
    : resumable
      ? runnerStateTone(instance.state, instance.stateReason) === 'paused'
        ? 'paused'
        : 'error'
      : 'live';
  const StatusIcon =
    headTone === 'ended'
      ? instance.state === 'completed'
        ? Check
        : Square
      : headTone === 'paused'
        ? Pause
        : headTone === 'error'
          ? CircleAlert
          : ListOrdered;
  const statusTileClass = {
    ended: 'bg-gray-100 text-gray-500 dark:bg-surface-subtle dark:text-gray-400',
    paused: 'bg-amber-50 text-amber-600 dark:bg-amber-900/20 dark:text-amber-300',
    error: 'bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-300',
    live: 'bg-blue-100 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300',
  }[headTone];

  const act = async (fn: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try {
      await fn();
      if (mounted.current) toast.success(success);
    } catch (err) {
      if (mounted.current) toastRunnerError(err, t);
    } finally {
      if (mounted.current) {
        setBusy(false);
        setPausing(false);
        onChanged();
      }
    }
  };
  // Story 59.2 (AC13): the resume left members an interjection holds stopped.
  const announceSkipped = (result: RunnerResumeResponse) => {
    if (mounted.current) toastSkippedHeld(result.skippedHeld, t);
  };
  const pause = () => {
    setPausing(true);
    void act(() => scriptRunnerApi.pause(projectSlug, id), t('runnerHub.detail.pauseRequested'));
  };
  const remove = async () => {
    setConfirmDelete(false);
    setBusy(true);
    try {
      await scriptRunnerApi.deleteInstance(projectSlug, id);
      if (!mounted.current) return;
      toast.success(t('runnerHub.detail.deleted'));
      navigate(`/project/${projectSlug}/runner`);
    } catch (err) {
      if (!mounted.current) return;
      toastRunnerError(err, t);
      setBusy(false);
      onChanged();
    }
  };

  return (
    <div
      className="content-container space-y-4 px-4 pb-6 pt-3 sm:pt-4"
      data-testid="runner-instance-detail"
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        {back}
        <span className="inline-flex items-center gap-1.5 text-xs text-gray-400">
          <ListOrdered className="h-3.5 w-3.5" aria-hidden="true" />
          {t('runnerHub.detail.eyebrow')}
        </span>
      </div>
      {executionBlocked && <RunnerIsolationBanner reason={isolationReason} />}
      {stale && (
        <p
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
          data-testid="runner-detail-stale"
        >
          {t('runnerHub.detail.refreshFailed')}
        </p>
      )}

      <header className={`${panel} overflow-hidden`}>
        <div className="space-y-4 p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${statusTileClass}`}
              data-testid="runner-detail-status-icon"
              data-tone={headTone}
            >
              <StatusIcon className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <RunnerStateBadge state={instance.state} reason={instance.stateReason} />
                {source.value.status === 'ready' && source.value.source.modified && (
                  <ModifiedBadge />
                )}
              </div>
              <h1 className="break-words text-xl font-semibold tracking-tight text-gray-950 dark:text-gray-50 sm:text-2xl">
                {instance.displayName}
              </h1>
              <p
                className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400"
                {...(heldHint ? { 'data-testid': 'runner-interjection-hint' } : {})}
              >
                {heldHint ?? t(`runnerHub.detail.${hintKey}`)}
              </p>
              {heldSessionId && (
                <Link
                  to={`/project/${projectSlug}/session/${heldSessionId}`}
                  className="mt-1 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
                  data-testid="runner-interjection-conversation"
                >
                  <MessageSquare className="h-4 w-4" aria-hidden="true" />
                  {t('runnerHub.interjection.openConversation')}
                </Link>
              )}
            </div>
          </div>
          {instance.lastLog && (
            <div
              className="flex min-w-0 items-start gap-3 rounded-lg bg-gray-100/60 px-3 py-3 dark:bg-surface-subtle"
              data-testid="runner-last-log"
            >
              <Activity
                className="mt-0.5 h-4 w-4 shrink-0 text-blue-500 dark:text-blue-300"
                aria-hidden="true"
              />
              <p className="min-w-0 whitespace-pre-wrap break-words text-sm font-medium leading-relaxed text-gray-700 dark:text-gray-200">
                {instance.lastLog}
              </p>
            </div>
          )}
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-gray-500 dark:text-gray-400"
            data-testid="runner-detail-meta"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Code2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="[overflow-wrap:anywhere]">
                {instance.scriptName ?? t('runnerHub.detail.adHoc')}
              </span>
            </span>
            <span aria-hidden="true">·</span>
            <RunnerTime
              iso={instance.createdAt}
              label={(time) => t('runnerHub.detail.startedAt', { time })}
            />
            {ancestors.length > 0 ? (
              <nav
                aria-label={t('runnerHub.detail.contextHint')}
                className="flex min-w-0 flex-wrap items-center gap-1"
              >
                {ancestors.map((ancestor) => (
                  <span
                    key={ancestor.instanceId}
                    className="inline-flex min-w-0 items-center gap-1"
                  >
                    <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <Link
                      to={`/project/${projectSlug}/runner/${ancestor.instanceId}`}
                      className="min-w-0 break-words text-blue-600 hover:underline dark:text-blue-300"
                    >
                      {ancestor.displayName}
                    </Link>
                  </span>
                ))}
              </nav>
            ) : (
              <>
                {instance.parentInstanceId && (
                  <Link
                    to={`/project/${projectSlug}/runner/${instance.parentInstanceId}`}
                    className="inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-300"
                  >
                    {t('runnerHub.detail.openParent')}
                    <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                  </Link>
                )}
                {instance.rootInstanceId &&
                  instance.rootInstanceId !== instance.parentInstanceId && (
                    <Link
                      to={`/project/${projectSlug}/runner/${instance.rootInstanceId}`}
                      className="text-blue-600 hover:underline dark:text-blue-300"
                    >
                      {t('runnerHub.detail.openRoot')}
                    </Link>
                  )}
              </>
            )}
          </div>
          {jumpSessionId && (
            <Link
              to={`/project/${projectSlug}/session/${jumpSessionId}`}
              className="flex min-h-11 min-w-0 items-center gap-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm transition-colors hover:bg-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-blue-500/30 dark:bg-blue-500/10 dark:hover:bg-blue-500/15"
              data-testid="runner-live-session"
              data-session-id={jumpSessionId}
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${liveSessions.length > 0 ? 'bg-green-500 motion-safe:animate-pulse' : 'bg-gray-400'}`}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs text-blue-700 dark:text-blue-300">
                  {t(
                    liveSessions.length > 0
                      ? 'runnerHub.detail.liveSession'
                      : 'runnerHub.detail.recentSession'
                  )}
                  {liveSessions.length > 1 &&
                    ` · ${t('runnerHub.detail.moreLiveSessions', { count: liveSessions.length - 1 })}`}
                </span>
                <span className="block truncate font-medium text-gray-900 dark:text-gray-100">
                  {sessionTitle(jumpSessionId)}
                </span>
              </span>
              <ArrowUpRight
                className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-300"
                aria-hidden="true"
              />
            </Link>
          )}
          {(detail.ownedSessionIds.length > 0 || detail.children.length > 0) && (
            <div className="flex flex-wrap gap-x-4 gap-y-2 border-t border-gray-300 pt-3 text-xs text-gray-500 dark:border-surface-line dark:text-gray-400">
              {activeSessions !== undefined && activeSessions > 0 && (
                <span className="inline-flex items-center gap-1.5 font-medium text-green-600 dark:text-green-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-green-500" />
                  {t('runnerHub.detail.liveSessions', { count: activeSessions })}
                </span>
              )}
              {detail.ownedSessionIds.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('runnerHub.detail.linkedSessions', { count: detail.ownedSessionIds.length })}
                </span>
              )}
              {detail.children.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('runnerHub.detail.childCount', {
                    count: detail.descendants?.length ?? detail.children.length,
                  })}
                </span>
              )}
            </div>
          )}
        </div>
      </header>

      {(!ended || deletable) && (
        <div
          className={`${panel} sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 p-3 shadow-sm`}
          data-testid="runner-lifecycle"
        >
          <div className="flex flex-wrap items-center gap-2">
            {canPause && (
              <button
                type="button"
                className={`${buttonBase} bg-blue-600 text-white hover:bg-blue-700`}
                disabled={busy}
                onClick={() => pause()}
                title={t('runnerHub.detail.pauseHint')}
              >
                {pausing ? (
                  <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <Pause className="h-4 w-4" aria-hidden="true" />
                )}
                {pausing ? t('runnerHub.detail.pausing') : t('runnerHub.detail.pause')}
              </button>
            )}
            {pausePending && (
              <>
                <span
                  role="status"
                  className="inline-flex min-h-11 items-center gap-2 px-1 text-sm text-gray-600 dark:text-gray-300"
                  data-testid="runner-pause-pending"
                >
                  <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
                  {t('runnerHub.detail.pausing')}
                </span>
                {/* A waiting root with stopped members resumes both through
                    the one resume button below. */}
                {!canResume && <button
                  type="button"
                  className={`${buttonBase} border border-gray-300 text-gray-700 hover:bg-gray-100 dark:border-surface-line dark:text-gray-200 dark:hover:bg-surface-subtle`}
                  disabled={busy}
                  onClick={() =>
                    void act(
                      () => scriptRunnerApi.resume(projectSlug, id).then(announceSkipped),
                      t('runnerHub.detail.pauseCancelled')
                    )
                  }
                  title={t('runnerHub.detail.cancelPauseHint')}
                  data-testid="runner-cancel-pause"
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                  {t('runnerHub.detail.cancelPause')}
                </button>}
              </>
            )}
            {instance.resumeQueued && !pausePending && (
              <span
                role="status"
                className="inline-flex min-h-11 items-center gap-2 px-1 text-sm text-gray-600 dark:text-gray-300"
                data-testid="runner-resume-queued"
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                {t('runnerHub.detail.resumeQueued')}
              </span>
            )}
            {heldMembers.length > 0 && (
              <span role="status" className="inline-flex min-h-11 items-center px-1" data-testid="runner-held-members">
                <RunnerHeldMembersNote names={heldMembers} />
              </span>
            )}
            {waitingForDisk.length > 0 && !pausePending && (
              <span role="status" className="inline-flex min-h-11 items-center px-1" data-testid="runner-waiting-for-disk">
                <RunnerWaitingForDiskNote volumes={waitingForDisk} />
              </span>
            )}
            {slotWait && !pausePending && (
              <span role="status" className="inline-flex min-h-11 items-center px-1" data-testid="runner-waiting-for-turn-slot">
                <RunnerWaitingForTurnSlotNote cap={slotWait.cap} />
              </span>
            )}
            {instance.autoResume && (
              <span
                className="inline-flex min-h-11 flex-wrap items-center gap-x-2 px-1"
                data-testid="runner-auto-resume"
              >
                <RunnerAutoResumeNote autoResume={instance.autoResume} />
                <button
                  type="button"
                  className="min-h-11 rounded-lg px-2 text-xs font-medium text-amber-800 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-200"
                  disabled={busy}
                  onClick={() => {
                    const scheduleId = instance.autoResume!.scheduleId;
                    void act(
                      () => promptSchedulesApi.cancel(scheduleId),
                      t('runnerHub.detail.autoResumeCancelled')
                    );
                  }}
                  data-testid="runner-cancel-auto-resume"
                >
                  {t('runnerHub.detail.cancelAutoResume')}
                </button>
              </span>
            )}
            {canResume && (
              <button
                type="button"
                className={`${buttonBase} bg-blue-600 text-white hover:bg-blue-700`}
                disabled={busy || executionBlocked}
                onClick={() =>
                  void act(
                    () => scriptRunnerApi.resume(projectSlug, id).then(announceSkipped),
                    t('runnerHub.detail.resumed')
                  )
                }
                title={t('runnerHub.detail.resumeHint')}
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                {t('runnerHub.detail.resume')}
              </button>
            )}
            {pausing && !pausePending && (
              <span role="status" className="sr-only">
                {t('runnerHub.detail.pausing')}
              </span>
            )}
          </div>
          <RunnerMoreActions key={instance.state} label={t('runnerHub.detail.moreActions')}>
            {!ended && (
              <button
                type="button"
                className={`${buttonBase} w-full justify-start text-red-600 hover:bg-red-50 dark:text-red-300 dark:hover:bg-red-900/20`}
                disabled={busy}
                onClick={() => setConfirmAbort(true)}
              >
                <Square className="h-4 w-4" aria-hidden="true" />
                {t('runnerHub.detail.abort')}
              </button>
            )}
            {deletable && (
              <button
                type="button"
                className={`${buttonBase} w-full justify-start text-red-600 hover:bg-red-50 dark:text-red-300 dark:hover:bg-red-900/20`}
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
                data-testid="runner-delete"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {t('runnerHub.detail.delete')}
              </button>
            )}
          </RunnerMoreActions>
        </div>
      )}

      {instance.state === 'error-paused' ? (
        <div
          className={`flex items-start gap-3 rounded-lg border p-4 ${
            turnStopped
              ? 'border-amber-200 bg-amber-50 dark:border-amber-800/60 dark:bg-amber-900/15'
              : 'border-red-200 bg-red-50 dark:border-red-800/60 dark:bg-red-900/15'
          }`}
          data-testid="runner-error-reason"
          data-tone={turnStopped ? 'hold' : 'error'}
        >
          {turnStopped ? (
            <Pause className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" aria-hidden="true" />
          ) : (
            <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-500" aria-hidden="true" />
          )}
          <div className="min-w-0 space-y-2">
            <p className={`text-sm font-semibold ${turnStopped ? 'text-amber-900 dark:text-amber-200' : 'text-red-900 dark:text-red-200'}`}>
              {t(turnStopped ? 'runnerHub.detail.stoppedReason' : 'runnerHub.detail.errorReason')}
            </p>
            <p
              className={`whitespace-pre-wrap break-words text-sm leading-relaxed ${
                turnStopped ? 'text-amber-800 dark:text-amber-300' : 'text-red-800 dark:text-red-300'
              }`}
            >
              {instance.stateReason && <RunnerStopReasonLines reason={instance.stateReason} />}
            </p>
            <p
              className={`text-xs leading-relaxed ${
                turnStopped ? 'text-amber-700 dark:text-amber-300/80' : 'text-red-700 dark:text-red-300/80'
              }`}
            >
              {t('runnerHub.detail.resumeGuide')}
            </p>
          </div>
        </div>
      ) : (
        instance.stateReason && (
          <p className="break-words text-sm text-gray-500 dark:text-gray-400">
            {t('runnerHub.detail.stateReason')}: {instance.stateReason}
          </p>
        )
      )}

      <RunnerWorkTree
        detail={detail}
        projectSlug={projectSlug}
        busy={busy}
        executionBlocked={executionBlocked}
        onReleaseSession={setReleaseTarget}
      />

      {instance.state === 'completed' && (
        <section className={`${panel} p-4 sm:p-5`} data-testid="runner-final-value">
          <div className="mb-3 flex items-center gap-2">
            <Check className="h-4 w-4 text-emerald-500" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              {t('runnerHub.detail.finalValue')}
            </h2>
          </div>
          {detail.hasFinalValue && detail.finalValue !== null && detail.finalValue !== undefined ? (
            typeof detail.finalValue === 'string' ? (
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-gray-700 dark:text-gray-200">
                {detail.finalValue}
              </p>
            ) : (
              <details>
                <summary className="cursor-pointer text-sm text-blue-600 dark:text-blue-300">
                  {t('runnerHub.detail.rawResult')}
                </summary>
                <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-gray-100 p-3 text-xs text-gray-700 dark:bg-surface-subtle dark:text-gray-200">
                  {JSON.stringify(detail.finalValue, null, 2)}
                </pre>
              </details>
            )
          ) : (
            <p className="text-sm leading-relaxed text-gray-500 dark:text-gray-400">
              {t('runnerHub.detail.noResult')}
            </p>
          )}
        </section>
      )}

      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
        <FoldSection
          title={t('runnerHub.detail.tree')}
          hint={t('runnerHub.detail.activityHint')}
          icon={Activity}
          testId="runner-trace"
        >
          {detail.traceAvailable ? (
            <div className="max-h-[32rem] overflow-y-auto">
              <RunnerTraceTree
                nodes={detail.trace}
                mode="live"
                projectSlug={projectSlug}
                childStates={childStates}
                childNames={childNames}
                sessionNames={sessionNames}
              />
            </div>
          ) : (
            <p
              className="text-sm text-gray-500 dark:text-gray-400"
              data-testid="runner-trace-unavailable"
            >
              {t('runnerHub.detail.traceUnavailable')}
            </p>
          )}
        </FoldSection>
        <FoldSection
          title={t('runnerHub.detail.source')}
          hint={t('runnerHub.detail.technicalHint')}
          icon={Code2}
          testId="runner-source"
        >
          <div className="space-y-4">
            {source.value.status === 'ready' && (
              <div data-testid="runner-exec">
                <RunnerExecutionView
                  source={source.value.source.currentSource}
                  sites={ended ? [] : (detail.executionSites ?? [])}
                  state={instance.state}
                  reason={instance.stateReason}
                />
              </div>
            )}
            <InstanceSourcePanel
              projectSlug={projectSlug}
              instance={instance}
              invocationArgs={detail.invocationArgs}
              source={source.value}
              sourceShown={source.value.status === 'ready'}
              canEditResume={resumable && !executionBlocked}
              onResumed={() => {
                source.reload();
                onChanged();
              }}
            />
            {detail.invocationArgs !== undefined && detail.invocationArgs !== null && (
              <details
                className="group/args border-t border-gray-100 pt-3 dark:border-surface-line"
                data-testid="runner-args"
              >
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium text-gray-600 dark:text-gray-300 [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    className="h-4 w-4 transition-transform group-open/args:rotate-90"
                    aria-hidden="true"
                  />
                  {t('runnerHub.detail.args')}
                </summary>
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-gray-100 p-3 text-xs text-gray-700 dark:bg-surface-subtle dark:text-gray-200">
                  {JSON.stringify(detail.invocationArgs, null, 2)}
                </pre>
              </details>
            )}
          </div>
        </FoldSection>
      </div>

      <ConfirmModal
        isOpen={confirmAbort}
        title={t('runnerHub.detail.abortConfirmTitle')}
        message={t('runnerHub.detail.abortConfirmMessage', { name: instance.displayName })}
        confirmText={t('runnerHub.detail.abort')}
        variant="danger"
        onConfirm={() => {
          setConfirmAbort(false);
          void act(() => scriptRunnerApi.abort(projectSlug, id), t('runnerHub.detail.aborted'));
        }}
        onCancel={() => setConfirmAbort(false)}
      />
      <ConfirmModal
        isOpen={confirmDelete}
        title={t('runnerHub.detail.deleteConfirmTitle')}
        message={t('runnerHub.detail.deleteConfirmMessage', { name: instance.displayName })}
        confirmText={t('runnerHub.detail.delete')}
        variant="danger"
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      />
      <ConfirmModal
        isOpen={releaseTarget !== null}
        title={t('runnerHub.detail.releaseConfirmTitle')}
        message={t('runnerHub.detail.releaseConfirmMessage', { id: releaseName })}
        confirmText={t('runnerHub.detail.release')}
        variant="danger"
        onConfirm={() => {
          const target = releaseTarget;
          setReleaseTarget(null);
          if (target)
            void act(
              () => scriptRunnerApi.releaseSession(projectSlug, id, target),
              t('runnerHub.detail.released')
            );
        }}
        onCancel={() => setReleaseTarget(null)}
      />
    </div>
  );
}
