/**
 * ISSUE-134 — "the turn is over but something is still running".
 *
 * Sibling of PendingToolsIndicator, for the window that had no UI at all. The
 * pending-tools bar shows what the CURRENT turn is waiting on and disappears with
 * the turn; this one appears exactly then, listing the background tasks the turn
 * launched and never saw finish, with the server's liveness verdict attached.
 *
 * Each row opens to the two things a user actually needs at that moment: what the
 * task is writing right now (the tail of its output file) and a way to stop it.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ChevronDown, ChevronRight, HelpCircle, Loader2, Square, XCircle } from 'lucide-react';

import type { BackgroundTaskLiveness, SurvivingBackgroundTask } from '@hammoc/shared';

import { useMessageStore } from '../stores/messageStore';
import { useChatStore } from '../stores/chatStore';
import { BACKGROUND_TASKS_POLL_MS, useBackgroundTasks } from '../hooks/useBackgroundTasks';
import { backgroundTasksApi } from '../services/api/backgroundTasks';
import { getToolIcon, getToolDisplayName, formatDuration } from '../utils/toolUtils';

/** Per-verdict presentation. Tone follows confidence, not severity: only `gone`
 *  (definitive loss) and `silent` (possible hang) are alarming. */
const LIVENESS_STYLE: Record<BackgroundTaskLiveness, { icon: typeof Loader2; tone: string; spin?: boolean }> = {
  running: { icon: Loader2, tone: 'text-blue-500', spin: true },
  silent: { icon: AlertTriangle, tone: 'text-amber-500' },
  gone: { icon: XCircle, tone: 'text-red-500' },
  unknown: { icon: HelpCircle, tone: 'text-gray-400' },
};

interface KillNote {
  text: string;
  failed: boolean;
}

/** A stop answer, held by the BAR (not the row) so it can outlive the row. */
interface KillRecord {
  note: KillNote;
  at: number;
  toolName: string;
  description: string;
}

/**
 * How long a stop answer stays on screen after its row has left the list. A
 * successful stop is reflected by the server at once (RU-01.1.1 v2 #21), so the
 * re-read that follows it drops the row within milliseconds; the answer lingers
 * until about the next poll instead (RU-03.2.1 v2 #33).
 */
const KILL_NOTE_LINGER_MS = BACKGROUND_TASKS_POLL_MS;

function KillNoteLine({ note }: { note: KillNote }) {
  return (
    <p
      className={`px-8 pb-1 text-xs ${note.failed ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}
      data-testid="background-task-kill-note"
    >
      {note.text}
    </p>
  );
}

function TaskRow({
  task,
  projectSlug,
  sessionId,
  killNote,
  onKillNote,
  onKilled,
}: {
  task: SurvivingBackgroundTask;
  projectSlug: string;
  sessionId: string;
  killNote: KillNote | null;
  onKillNote: (task: SurvivingBackgroundTask, note: KillNote | null) => void;
  onKilled: () => void;
}) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  const [tail, setTail] = useState<string | null>(null);
  const [tailUnavailable, setTailUnavailable] = useState(false);
  const [killing, setKilling] = useState(false);

  const style = LIVENESS_STYLE[task.liveness];
  const Icon = style.icon;
  const ToolIcon = getToolIcon(task.toolName);

  const loadTail = useCallback(async () => {
    try {
      const res = await backgroundTasksApi.output(projectSlug, sessionId, task.toolUseId);
      setTailUnavailable(!res.available);
      setTail(res.tail);
    } catch {
      setTailUnavailable(true);
    }
  }, [projectSlug, sessionId, task.toolUseId]);

  useEffect(() => {
    if (expanded) void loadTail();
  }, [expanded, loadTail]);

  const handleKill = async () => {
    setKilling(true);
    onKillNote(task, null);
    try {
      const res = await backgroundTasksApi.kill(projectSlug, sessionId, task.toolUseId);
      // "Nothing matched" is an ANSWER, not an error — an in-engine agent owns no
      // process — so it is reported in the same place as a successful kill.
      onKillNote(task, {
        text: res.matched ? t('backgroundTasks.killed', { count: res.killedPids.length }) : t('backgroundTasks.killNoProcess'),
        failed: false,
      });
      onKilled();
    } catch {
      onKillNote(task, { text: t('backgroundTasks.killFailed'), failed: true });
    } finally {
      setKilling(false);
    }
  };

  const elapsed = task.launchedAt ? formatDuration(Date.now() - task.launchedAt) : null;
  const silentMinutes = task.silentForMs !== null ? Math.floor(task.silentForMs / 60_000) : null;

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2 px-2 py-1 text-sm text-gray-600 dark:text-gray-300">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 flex-1 min-w-0 text-left rounded hover:bg-gray-200/60 dark:hover:bg-surface-subtle/60 transition-colors"
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown className="w-3.5 h-3.5 flex-shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 flex-shrink-0" />}
          <Icon className={`w-3.5 h-3.5 flex-shrink-0 ${style.tone} ${style.spin ? 'animate-spin' : ''}`} />
          <ToolIcon className="w-3.5 h-3.5 flex-shrink-0 opacity-60" />
          <span className="font-medium flex-shrink-0">{getToolDisplayName(task.toolName)}</span>
          <span className="truncate opacity-70">{task.description}</span>
          <span className="ml-auto flex-shrink-0 text-xs tabular-nums whitespace-nowrap opacity-70">
            {task.liveness === 'silent' && silentMinutes !== null
              ? t('backgroundTasks.silentFor', { minutes: silentMinutes })
              : t(`backgroundTasks.liveness.${task.liveness}`)}
            {elapsed ? ` · ${elapsed}` : ''}
          </span>
        </button>
        <button
          type="button"
          onClick={handleKill}
          disabled={killing || task.liveness === 'gone'}
          className="flex-shrink-0 inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-surface-line
                     px-1.5 py-0.5 text-xs font-medium hover:bg-red-50 hover:text-red-700 hover:border-red-300
                     dark:hover:bg-red-500/10 dark:hover:text-red-300 disabled:opacity-40 disabled:cursor-not-allowed
                     focus:outline-none focus:ring-2 focus:ring-red-500"
          title={t('backgroundTasks.kill')}
        >
          <Square className="w-2.5 h-2.5" />
          {t('backgroundTasks.kill')}
        </button>
      </div>
      {/* The stop button lives on the collapsed line, so its answer must too — inside
          the expanded body a collapsed row's "nothing matched" / failure was invisible. */}
      {killNote && <KillNoteLine note={killNote} />}
      {expanded && (
        <div className="px-8 pb-2 text-xs">
          {tailUnavailable ? (
            <p className="text-gray-500 dark:text-gray-400">{t('backgroundTasks.noOutput')}</p>
          ) : (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-gray-100 dark:bg-surface-tray p-2 text-gray-700 dark:text-gray-300">
              {tail ?? t('backgroundTasks.loadingOutput')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function BackgroundTasksBar() {
  const { t } = useTranslation('chat');
  const projectSlug = useMessageStore((s) => s.currentProjectSlug);
  const sessionId = useMessageStore((s) => s.currentSessionId);
  const isStreaming = useChatStore((s) => s.isStreaming);
  // Only while the turn is closed: during a turn the live pending-tools bar owns
  // this screen real estate and the same facts.
  const { state, refresh } = useBackgroundTasks(projectSlug, sessionId, !isStreaming);

  // Stop answers live here, keyed by task and tagged with the conversation they
  // belong to. In the row they died with it: a successful stop drops the task
  // from the very next re-read, so "N processes stopped" vanished within tens of
  // milliseconds — together with the whole bar when it was the last row
  // (RU-03.2.1 v2 #33). Another conversation's answers are never shown.
  const sessionKey = projectSlug && sessionId ? `${projectSlug}/${sessionId}` : null;
  const [killNotes, setKillNotes] = useState<{ key: string | null; byTask: Record<string, KillRecord> }>({ key: null, byTask: {} });
  const notesByTask = killNotes.key === sessionKey ? killNotes.byTask : {};

  const recordKillNote = useCallback((task: SurvivingBackgroundTask, note: KillNote | null) => {
    setKillNotes((prev) => {
      const byTask = { ...(prev.key === sessionKey ? prev.byTask : {}) };
      if (note) {
        byTask[task.toolUseId] = { note, at: Date.now(), toolName: task.toolName, description: task.description };
      } else {
        delete byTask[task.toolUseId];
      }
      return { key: sessionKey, byTask };
    });
  }, [sessionKey]);

  const tasks = state?.tasks ?? [];
  const listedIds = new Set(tasks.map((task) => task.toolUseId));
  // Answers whose row has left the list, still inside their linger window.
  const orphans = Object.entries(notesByTask).filter(
    ([id, rec]) => !listedIds.has(id) && Date.now() - rec.at < KILL_NOTE_LINGER_MS,
  );
  const orphanIds = orphans.map(([id]) => id).join('|');

  // Drop each orphaned answer when its window closes (which also hides the bar
  // when nothing else is left). Answers of rows still listed stay with the row.
  useEffect(() => {
    if (!orphanIds) return;
    const ids = orphanIds.split('|');
    const due = Math.min(...ids.map((id) => notesByTask[id]?.at ?? 0)) + KILL_NOTE_LINGER_MS;
    const timer = setTimeout(() => {
      setKillNotes((prev) => {
        const byTask = { ...prev.byTask };
        for (const id of ids) {
          if (byTask[id] && Date.now() - byTask[id].at >= KILL_NOTE_LINGER_MS) delete byTask[id];
        }
        return { ...prev, byTask };
      });
    }, Math.max(0, due - Date.now()));
    return () => clearTimeout(timer);
  }, [orphanIds, notesByTask]);

  if (!projectSlug || !sessionId || isStreaming) return null;
  if (tasks.length === 0 && orphans.length === 0) return null;

  // The title may not claim more than the rows' verdicts do: only `running` and
  // `silent` describe work that is still alive. `gone` is a definitive death and
  // `unknown` deliberately refuses to say "running" — what every row shares is only
  // that its completion notice never arrived.
  const total = tasks.length;
  const running = tasks.filter((task) => task.liveness === 'running' || task.liveness === 'silent').length;
  const title =
    running === total
      ? t('backgroundTasks.title', { count: total })
      : running === 0
        ? t('backgroundTasks.titleUnconfirmed', { count: total })
        : t('backgroundTasks.titleMixed', { count: total, running });

  return (
    <div
      className="flex-shrink-0 border-t border-amber-300 dark:border-amber-500/40 bg-amber-50/80 dark:bg-amber-500/10 backdrop-blur-sm"
      role="status"
      aria-live="polite"
      data-testid="background-tasks-bar"
    >
      <div className="content-container px-4 py-1.5 flex flex-col gap-0.5">
        {total > 0 && (
          <p className="px-2 text-xs font-medium text-amber-700 dark:text-amber-300">
            {title}
            {state && !state.engineAlive && <span>{` — ${t('backgroundTasks.engineGone')}`}</span>}
          </p>
        )}
        {tasks.map((task) => (
          <TaskRow
            key={task.toolUseId}
            task={task}
            projectSlug={projectSlug}
            sessionId={sessionId}
            killNote={notesByTask[task.toolUseId]?.note ?? null}
            onKillNote={recordKillNote}
            onKilled={refresh}
          />
        ))}
        {/* A stopped task has left the list; its answer stays below the rows,
            under the task's name so it is clear what was stopped. */}
        {orphans.map(([id, rec]) => (
          <div key={id} className="flex flex-col" data-testid="background-task-stopped">
            <p className="flex items-center gap-2 px-2 py-1 text-sm text-gray-500 dark:text-gray-400">
              <span className="font-medium flex-shrink-0">{getToolDisplayName(rec.toolName)}</span>
              <span className="truncate opacity-70">{rec.description}</span>
            </p>
            <KillNoteLine note={rec.note} />
          </div>
        ))}
      </div>
    </div>
  );
}
