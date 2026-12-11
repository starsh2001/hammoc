/** A live work map: real task ownership and conversation ancestry, never trace paths. */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  GitBranch,
  Layers3,
  MessageSquare,
  Unplug,
} from 'lucide-react';
import type { RunnerInstanceDetail, RunnerInstanceRow, RunnerSessionSummary } from '@hammoc/shared';
import { isEndedState, RunnerAutoResumeNote, RunnerStateBadge } from './runnerUi';

interface Props {
  detail: RunnerInstanceDetail;
  projectSlug: string;
  busy: boolean;
  executionBlocked?: boolean;
  onReleaseSession: (sessionId: string) => void;
}

interface WorkSession {
  sessionId: string;
  title: string;
  ownerInstanceId?: string;
  ownerDisplayName?: string;
  parentSessionId?: string;
  owned: boolean;
  summary?: RunnerSessionSummary;
}

type Activity = 'question' | 'waiting' | 'streaming' | 'owned' | 'idle' | 'unknown';

const activityStyle: Record<Activity, { dot: string; text: string; panel: string }> = {
  question: {
    dot: 'bg-cyan-500 motion-safe:animate-pulse',
    text: 'text-cyan-700 dark:text-cyan-300',
    panel: 'bg-cyan-50 dark:bg-cyan-900/20',
  },
  waiting: {
    dot: 'bg-amber-400 motion-safe:animate-pulse',
    text: 'text-amber-700 dark:text-amber-300',
    panel: 'bg-amber-50 dark:bg-amber-900/20',
  },
  streaming: {
    dot: 'bg-green-500 motion-safe:animate-pulse',
    text: 'text-green-700 dark:text-green-300',
    panel: 'bg-green-50 dark:bg-green-900/20',
  },
  owned: {
    dot: 'bg-indigo-400',
    text: 'text-indigo-700 dark:text-indigo-300',
    panel: 'bg-indigo-50 dark:bg-indigo-500/10',
  },
  idle: {
    dot: 'bg-gray-400',
    text: 'text-gray-600 dark:text-gray-300',
    panel: 'bg-gray-100 dark:bg-surface-subtle',
  },
  unknown: {
    dot: 'bg-gray-400',
    text: 'text-gray-600 dark:text-gray-300',
    panel: 'bg-gray-100 dark:bg-surface-subtle',
  },
};

function activityOf(session: WorkSession): Activity {
  const summary = session.summary;
  if (!summary) return 'unknown';
  if (summary.hasPendingQuestion) return 'question';
  if (summary.isWaiting) return 'waiting';
  if (summary.isStreaming) return 'streaming';
  return summary.owned ? 'owned' : 'idle';
}

export function RunnerWorkTree({
  detail,
  projectSlug,
  busy,
  onReleaseSession,
}: Props) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const taskMap = useMemo(() => {
    const rows = new Map<string, RunnerInstanceRow>();
    rows.set(detail.instance.instanceId, detail.instance);
    for (const child of detail.children) {
      // `children` is the API's direct-child list, even on older persisted records.
      rows.set(child.instanceId, {
        ...child,
        parentInstanceId: child.parentInstanceId ?? detail.instance.instanceId,
      });
    }
    for (const descendant of detail.descendants ?? []) {
      rows.set(descendant.instanceId, {
        ...descendant,
        parentInstanceId:
          descendant.parentInstanceId ?? rows.get(descendant.instanceId)?.parentInstanceId,
      });
    }
    return rows;
  }, [detail.instance, detail.children, detail.descendants]);

  const sessions = useMemo(() => {
    const result = new Map<string, WorkSession>();
    for (const summary of detail.sessions ?? []) {
      result.set(summary.sessionId, {
        ...summary,
        title: summary.title.trim(),
        summary,
      });
    }
    for (const node of detail.trace) {
      if (node.kind !== 'session' && node.kind !== 'session-saved') continue;
      if (!result.has(node.sessionId)) {
        result.set(node.sessionId, {
          sessionId: node.sessionId,
          title: '',
          ownerInstanceId: detail.instance.instanceId,
          owned: detail.ownedSessionIds.includes(node.sessionId),
        });
      }
    }
    for (const sessionId of detail.ownedSessionIds) {
      if (!result.has(sessionId)) result.set(sessionId, { sessionId, title: '', owned: true });
    }
    return [...result.values()].map((session, index) => ({
      ...session,
      title: session.title || t('runnerHub.work.untitledSession', { number: index + 1 }),
    }));
  }, [detail.sessions, detail.trace, detail.ownedSessionIds, detail.instance.instanceId, t]);

  const sessionMap = new Map(sessions.map((session) => [session.sessionId, session]));
  const orphanTasks = [...taskMap.values()].filter(
    (task) =>
      task.instanceId !== detail.instance.instanceId && !taskMap.has(task.parentInstanceId ?? '')
  );
  const unassigned = sessions.filter((session) => !taskMap.has(session.ownerInstanceId ?? ''));
  // A task started from one of the run's conversations hangs under that
  // conversation — where it was born — rather than in its parent's task list.
  // Not when that conversation is itself drawn inside the task, through any
  // mix of task lists and birth conversations (the task, a descendant, or a
  // sibling born in a conversation the task holds took it over — RU-15.2 v2
  // #4): each would then be drawn only inside the other, and all vanished.
  // Moves are accepted one task at a time, in map order, only while the
  // drawing stays a tree, so every task and conversation keeps a place.
  const underConversation = new Set<string>();
  /** The task `instanceId` is drawn inside, as placed so far. */
  const drawnIn = (instanceId: string) => {
    const task = taskMap.get(instanceId);
    return underConversation.has(instanceId)
      ? sessionMap.get(task?.originSessionId ?? '')?.ownerInstanceId
      : task?.parentInstanceId;
  };
  /** `instanceId` is `ancestorId` or is drawn somewhere inside it. */
  const drawnWithin = (instanceId: string | undefined, ancestorId: string) => {
    const seen = new Set<string>();
    for (let id = instanceId; id !== undefined && taskMap.has(id) && !seen.has(id); id = drawnIn(id)) {
      if (id === ancestorId) return true;
      seen.add(id);
    }
    return false;
  };
  for (const task of taskMap.values()) {
    if (task.instanceId === detail.instance.instanceId || task.originSessionId === undefined) continue;
    const origin = sessionMap.get(task.originSessionId);
    if (origin !== undefined && !drawnWithin(origin.ownerInstanceId, task.instanceId)) {
      underConversation.add(task.instanceId);
    }
  }
  const shownUnderConversation = (task: RunnerInstanceRow) => underConversation.has(task.instanceId);

  const sessionList = (items: WorkSession[], taskPath = new Set<string>()): React.ReactNode => {
    if (items.length === 0) return null;
    const itemIds = new Set(items.map((session) => session.sessionId));
    const roots = items.filter(
      (session) => !session.parentSessionId || !itemIds.has(session.parentSessionId)
    );
    // Corrupt ancestry must not make a conversation disappear or recurse forever.
    const reachable = new Set<string>();
    const collect = (sessionId: string) => {
      if (reachable.has(sessionId)) return;
      reachable.add(sessionId);
      for (const child of items) if (child.parentSessionId === sessionId) collect(child.sessionId);
    };
    roots.forEach((session) => collect(session.sessionId));
    for (const session of items) {
      if (!reachable.has(session.sessionId)) {
        roots.push(session);
        collect(session.sessionId);
      }
    }
    const renderSession = (session: WorkSession, parents: Set<string>): React.ReactNode => {
      if (parents.has(session.sessionId)) return null;
      const next = new Set(parents).add(session.sessionId);
      const children = items.filter(
        (child) => child.parentSessionId === session.sessionId && !next.has(child.sessionId)
      );
      const startedHere = [...taskMap.values()].filter(
        (task) => task.originSessionId === session.sessionId && shownUnderConversation(task) && !taskPath.has(task.instanceId)
      );
      const activity = activityOf(session);
      const source = session.parentSessionId ? sessionMap.get(session.parentSessionId) : undefined;
      return (
        <li key={session.sessionId} className="min-w-0">
          <div
            className="min-w-0 rounded-lg border border-transparent bg-white/60 transition-colors hover:bg-gray-100 dark:bg-surface-raised/40 dark:hover:bg-surface-subtle"
            data-testid="runner-work-session"
            data-session-id={session.sessionId}
            data-activity={activity}
          >
            <div className="flex min-w-0 items-start">
              {/* The card IS the way into the conversation — no select step. */}
              <Link
                to={`/project/${projectSlug}/session/${session.sessionId}`}
                className="flex min-h-14 min-w-0 flex-1 items-start gap-3 rounded-lg p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                data-testid="runner-work-session-link"
              >
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-500 dark:bg-surface-subtle dark:text-gray-400">
                  <MessageSquare className="h-4 w-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium text-gray-900 dark:text-gray-100">
                    {session.title}
                  </span>
                  <span
                    className={`mt-1.5 flex items-center gap-1.5 text-xs ${activityStyle[activity].text}`}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${activityStyle[activity].dot}`}
                      aria-hidden="true"
                    />
                    {t(`runnerHub.work.status.${activity}`)}
                  </span>
                </span>
                <ArrowUpRight
                  className="mt-1 h-4 w-4 shrink-0 text-gray-400 dark:text-gray-500"
                  aria-hidden="true"
                />
              </Link>
              {session.owned && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onReleaseSession(session.sessionId)}
                  aria-label={`${session.title} · ${t('runnerHub.work.release')}`}
                  title={t('runnerHub.work.releaseHint')}
                  className="m-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-200 hover:text-gray-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-500 dark:hover:bg-surface-hover dark:hover:text-gray-300"
                  data-testid="runner-work-release"
                >
                  <Unplug className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
            {session.parentSessionId && (
              <div className="flex min-w-0 items-start gap-1.5 px-3 pb-3 pl-14 text-xs text-gray-500 dark:text-gray-400">
                <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">
                  {t('runnerHub.work.source')}
                  {' · '}
                  <Link
                    to={`/project/${projectSlug}/session/${session.parentSessionId}`}
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {source?.title ?? t('runnerHub.work.sourceConversation')}
                  </Link>
                </span>
              </div>
            )}
          </div>
          {children.length > 0 && (
            <ul className="ml-2 mt-1.5 space-y-1.5 border-l border-blue-200 pl-2 dark:border-blue-500/25 sm:ml-3 sm:pl-3">
              {children.map((child) => renderSession(child, next))}
            </ul>
          )}
          {startedHere.length > 0 && (
            <div
              className="ml-2 mt-1.5 border-l border-dashed border-gray-300 pl-2 dark:border-surface-line sm:ml-3 sm:pl-3"
              data-testid="runner-work-started-here"
              data-session-id={session.sessionId}
            >
              <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-gray-500 dark:text-gray-400">
                <CornerDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {t('runnerHub.work.startedHere')}
              </p>
              <ul className="space-y-3">{startedHere.map((task) => renderTask(task, taskPath))}</ul>
            </div>
          )}
        </li>
      );
    };
    return (
      <ul className="space-y-1.5">{roots.map((session) => renderSession(session, new Set()))}</ul>
    );
  };

  const renderTask = (task: RunnerInstanceRow, ancestors: Set<string>): React.ReactNode => {
    if (ancestors.has(task.instanceId)) return null;
    const next = new Set(ancestors).add(task.instanceId);
    const children = [...taskMap.values()].filter(
      (child) =>
        child.parentInstanceId === task.instanceId &&
        !next.has(child.instanceId) &&
        !shownUnderConversation(child)
    );
    const owned = sessions.filter((session) => session.ownerInstanceId === task.instanceId);
    // Started from a conversation this map does not show (its own page): link it.
    const origin =
      task.originSessionId !== undefined && !shownUnderConversation(task) ? task.originSessionId : undefined;
    const open = expanded[task.instanceId] ?? !isEndedState(task.state);
    const current = task.instanceId === detail.instance.instanceId;
    const hasContents = children.length > 0 || owned.length > 0;
    return (
      <li
        key={task.instanceId}
        className="min-w-0"
        data-testid="runner-work-task"
        data-instance-id={task.instanceId}
      >
        <div
          className={`rounded-lg border ${current ? 'border-gray-300 bg-gray-50 shadow-sm dark:border-surface-line dark:bg-surface-raised' : 'border-gray-300 bg-gray-50/70 dark:border-surface-line dark:bg-surface-raised/70'}`}
        >
          <div className="flex items-start gap-1 p-2 sm:p-3">
            <button
              type="button"
              aria-expanded={open}
              aria-label={t(`runnerHub.work.${open ? 'collapse' : 'expand'}`, {
                name: task.displayName,
              })}
              disabled={!hasContents}
              onClick={() => setExpanded((value) => ({ ...value, [task.instanceId]: !open }))}
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-gray-500 transition-colors hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-400 dark:hover:bg-surface-hover disabled:opacity-30"
              data-testid="runner-work-toggle"
              data-instance-id={task.instanceId}
            >
              {open ? (
                <ChevronDown className="h-4 w-4" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
            <div className="min-w-0 flex-1 py-1.5">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                  {current
                    ? t(
                        task.parentInstanceId
                          ? 'runnerHub.work.currentTask'
                          : 'runnerHub.work.wholeRun'
                      )
                    : t('runnerHub.work.childTask')}
                </span>
                <RunnerStateBadge state={task.state} reason={task.stateReason} />
                {/* The page's own run shows it in the control bar. */}
                {!current && task.autoResume && <RunnerAutoResumeNote autoResume={task.autoResume} />}
              </div>
              <div className="flex items-center gap-2">
                <h3 className="min-w-0 flex-1 break-words text-sm font-semibold text-gray-900 dark:text-gray-100">
                  {task.displayName}
                </h3>
                {!current && (
                  <Link
                    to={`/project/${projectSlug}/runner/${task.instanceId}`}
                    aria-label={`${task.displayName} · ${t('runnerHub.work.taskDetail')}`}
                    className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-blue-600 hover:bg-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-blue-400 dark:hover:bg-blue-500/10 sm:min-h-8 sm:min-w-8"
                  >
                    <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                )}
              </div>
              {origin && (
                <p
                  className="mt-1.5 flex min-w-0 items-start gap-1.5 text-xs text-gray-500 dark:text-gray-400"
                  data-testid="runner-work-started-from"
                >
                  <CornerDownRight className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">
                    {t('runnerHub.work.startedFrom')}
                    {' · '}
                    <Link
                      to={`/project/${projectSlug}/session/${origin}`}
                      className="text-blue-600 hover:underline dark:text-blue-400"
                    >
                      {t('runnerHub.work.openSession')}
                    </Link>
                  </span>
                </p>
              )}
              {task.lastLog && (
                <p className="mt-1.5 break-words text-xs leading-relaxed text-gray-600 dark:text-gray-300">
                  {task.lastLog}
                </p>
              )}
              {hasContents && (
                <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-gray-500 dark:text-gray-400">
                  {owned.length > 0 && (
                    <span>{t('runnerHub.work.conversations', { count: owned.length })}</span>
                  )}
                  {children.length > 0 && (
                    <span>{t('runnerHub.work.tasks', { count: children.length })}</span>
                  )}
                </p>
              )}
            </div>
          </div>
          {open && owned.length > 0 && (
            <div className="px-3 pb-3 sm:px-4 sm:pb-4">{sessionList(owned, next)}</div>
          )}
          {current && !hasContents && (
            <p className="px-4 pb-4 text-sm text-gray-500 dark:text-gray-400">
              {t('runnerHub.work.noSessions')}
            </p>
          )}
        </div>
        {open && children.length > 0 && (
          <ul className="ml-1.5 mt-3 space-y-3 border-l-2 border-gray-300 pl-2 dark:border-surface-line sm:ml-3 sm:pl-3">
            {children.map((child) => renderTask(child, next))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <section
      className="rounded-xl border border-gray-300 bg-gray-100/40 dark:border-surface-line dark:bg-surface-subtle/30"
      data-testid="runner-work-tree"
    >
      <div className="border-b border-gray-300 px-4 py-4 dark:border-surface-line">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">
            <Layers3 className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {t('runnerHub.work.title')}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
              {t('runnerHub.work.hint')}
            </p>
          </div>
        </div>
      </div>
      <div className="p-3 sm:p-4">
        <div className="min-w-0 space-y-4">
          <ul className="space-y-3">{renderTask(detail.instance, new Set())}</ul>
          {orphanTasks.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-medium text-gray-500 dark:text-gray-400">
                {t('runnerHub.work.relatedTasks')}
              </h3>
              <ul className="space-y-3">
                {orphanTasks.map((task) => renderTask(task, new Set()))}
              </ul>
            </div>
          )}
          {unassigned.length > 0 && (
            <div
              className="rounded-lg border border-dashed border-gray-300 p-3 dark:border-surface-line"
              data-testid="runner-work-unassigned"
            >
              <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200">
                {t('runnerHub.work.unassigned')}
              </h3>
              <p className="mb-3 mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t('runnerHub.work.unassignedHint')}
              </p>
              {sessionList(unassigned)}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
