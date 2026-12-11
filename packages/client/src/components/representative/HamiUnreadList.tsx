/**
 * HamiUnreadList — the Hami news a person has not seen yet (Story 63.3): errors
 * and stops first under a warning head, the rest under "new". Opening an item
 * shows its last answer in place and is its read (Epic 63 hard constraint 3 —
 * having the list on screen reads nothing); an item read here stays, dimmed,
 * until the screen leaves. State lives in useHamiNews.
 *
 * Knows nothing of the page around it (title, back, width); `onNavigate` runs
 * after a button inside it moves elsewhere. `onHandOff` (Story 63.4) is where a
 * finished item is handed to Hami — the holder decides which input it fills (and
 * whether to move; Story 63.5: handing off is not a move, `onNavigate` stays unsent).
 */

import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AlertTriangle, ChevronDown, ChevronRight, ExternalLink, Loader2, MessageSquarePlus } from 'lucide-react';
import type { ProjectInfo, RepresentativeNewsItem, RunnerInstanceState } from '@hammoc/shared';
import { isHeldRunNews, isUrgentNews, useHamiNews, type HamiNewsRow } from '../../hooks/useHamiNews';
import { useProjectLabel } from '../../hooks/useProjectLabel';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { formatRelativeTime } from '../../utils/formatters';
import { projectFolderName, type ProjectMention } from '../../utils/projectMentions';
import { useProjectStore } from '../../stores/projectStore';
import { LoadingSpinner } from '../LoadingSpinner';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { RunnerInterjectionNote, RunnerStopReasonLines, STATE_CLASS, STATE_ICON } from '../scriptRunner/runnerUi';

/** What [Hand to Hami] puts in an input: a line naming the item, and its project chip. */
export interface HamiHandOffSeed {
  text: string;
  mentions: ProjectMention[];
}

interface HamiUnreadListProps {
  onNavigate?: () => void;
  /** Story 63.4: shows [Hand to Hami] on an opened item; the holder fills its input with the seed. */
  onHandOff?: (seed: HamiHandOffSeed) => void;
}

/**
 * The hand-off seed (Story 63.4 AC 8): the item's project as a chip (`@name ` in the
 * text) and one line with its name and id — a conversation's session, a run's
 * instance. A Hami reply carries no chip (the residence is not a pickable project),
 * nor does a project the list does not have. Ends in a space to type on.
 */
function isRunNews(item: RepresentativeNewsItem): boolean {
  return item.kind === 'runEnded' || item.kind === 'runStopped';
}

export function buildHandOffSeed(item: RepresentativeNewsItem, projects: ProjectInfo[], t: TFunction): HamiHandOffSeed {
  const isRun = isRunNews(item);
  const lineKey = item.kind === 'hamiReply' ? 'hamiReply' : isRun ? 'run' : 'conversation';
  // The seed becomes a message to Hami, not screen text: no line-break joiners in it
  // (the Korean bracket-particle post-processor — RU-13.2 v2 verify22 #29).
  const line = t(`common:hami.unread.handOffLine.${lineKey}`, {
    title: item.title || t('chat:decisions.untitled', { applyPostProcessor: false }),
    id: (isRun ? item.instanceId : item.sessionId) ?? '',
    applyPostProcessor: false,
  });
  const project = item.kind === 'hamiReply'
    ? undefined
    : projects.find((p) => p.projectSlug === item.projectSlug && !p.isRepresentativeResidence);
  if (!project) return { text: `${line} `, mentions: [] };
  const name = projectFolderName(project.originalPath);
  return { text: `@${name} ${line} `, mentions: [{ slug: project.projectSlug, name }] };
}

/** The kind label's key — by kind, outcome and run state. */
export function newsKindKey(item: RepresentativeNewsItem): string {
  if (item.kind === 'runStopped') return 'runStopped';
  if (item.kind === 'runEnded') return item.state === 'aborted' ? 'runAborted' : 'runEnded';
  if (item.outcome === 'error' || item.outcome === 'timeout' || item.outcome === 'aborted') return item.outcome;
  return item.kind;
}

export function HamiUnreadList({ onNavigate, onHandOff }: HamiUnreadListProps) {
  const { t } = useTranslation('common');
  const { rows, omitted, loadFailed, toggle, markAllRead, markingAll, markAllFailed } = useHamiNews();

  if (!rows) {
    return loadFailed ? (
      <p className="py-10 text-center text-sm text-red-600 dark:text-red-400" role="alert" data-testid="hami-unread-load-failed">
        {t('hami.unread.loadFailed')}
      </p>
    ) : (
      <div className="flex justify-center py-10"><LoadingSpinner size="md" /></div>
    );
  }

  const urgent = rows.filter((r) => isUrgentNews(r.item));
  const rest = rows.filter((r) => !isUrgentNews(r.item));
  const unreadShown = rows.some((r) => !r.read);

  return (
    <div className="min-w-0" data-testid="hami-unread-list">
      <div className="mb-3 flex items-center justify-end gap-3">
        {markAllFailed && (
          <span className="min-w-0 truncate text-xs text-red-600 dark:text-red-400" role="alert">{t('hami.unread.markAllFailed')}</span>
        )}
        <button
          type="button"
          onClick={markAllRead}
          disabled={!unreadShown || markingAll}
          data-testid="hami-unread-mark-all"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm text-sky-700 hover:bg-sky-500/10 disabled:cursor-not-allowed disabled:opacity-40 dark:text-sky-300"
        >
          {markingAll && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
          {t('hami.unread.markAllRead')}
        </button>
      </div>

      {rows.length === 0 ? (
        <p className="py-10 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="hami-unread-empty">
          {t('hami.unread.empty')}
        </p>
      ) : (
        <>
          {urgent.length > 0 && (
            <section className="mb-5" data-testid="hami-unread-urgent">
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-amber-700 dark:text-amber-400">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                {t('hami.unread.groupUrgent')}
              </h3>
              <div className="space-y-2">
                {urgent.map((row) => <NewsRow key={row.key} row={row} urgent onToggle={toggle} onNavigate={onNavigate} onHandOff={onHandOff} />)}
              </div>
            </section>
          )}
          {rest.length > 0 && (
            <section data-testid="hami-unread-new">
              <h3 className="mb-2 text-sm font-semibold text-gray-700 dark:text-gray-200">{t('hami.unread.groupNew')}</h3>
              <div className="space-y-2">
                {rest.map((row) => <NewsRow key={row.key} row={row} onToggle={toggle} onNavigate={onNavigate} onHandOff={onHandOff} />)}
              </div>
            </section>
          )}
        </>
      )}
      {omitted > 0 && (
        <p className="mt-4 text-xs text-gray-500 dark:text-gray-400" data-testid="hami-unread-omitted">
          {t('hami.unread.omitted', { count: omitted })}
        </p>
      )}
    </div>
  );
}

function NewsRow({ row, urgent = false, onToggle, onNavigate, onHandOff }: {
  row: HamiNewsRow;
  urgent?: boolean;
  onToggle: (row: HamiNewsRow) => void;
  onNavigate?: () => void;
  onHandOff?: (seed: HamiHandOffSeed) => void;
}) {
  const { t } = useTranslation(['common', 'chat']);
  const navigate = useNavigate();
  const projectLabel = useProjectLabel();
  const assistantName = useRepresentativeName();
  const { item, read, expanded, preview, readFailed } = row;
  const project = item.kind === 'hamiReply' ? assistantName : projectLabel(item.projectSlug, item.projectName);
  // A stopped run's chip takes the runner badge's tone: a stop someone meant is a
  // hold (paused), only an error stop is red (RU-03.2.2 v2 #21).
  const runTone = item.kind === 'runStopped' ? (isHeldRunNews(item) ? 'paused' : 'error-paused') : undefined;
  const RunToneIcon = runTone ? STATE_ICON[runTone] : undefined;
  const target = item.sessionId
    ? { path: `/project/${item.projectSlug}/session/${encodeURIComponent(item.sessionId)}`, label: t('common:hami.unread.openConversation') }
    : item.instanceId
      ? { path: `/project/${item.projectSlug}/runner/${encodeURIComponent(item.instanceId)}`, label: t('common:hami.unread.openRun') }
      : undefined;

  const go = () => {
    if (!target) return;
    navigate(target.path);
    onNavigate?.();
  };

  // Not a read: opening the item already sent it (Epic 63 hard constraint 3). Not a
  // move either (Story 63.5): the holder fills its input — the sidebar tab's is right
  // here, and a holder that moves (the unread page) moves by itself.
  const handOff = () => {
    if (!onHandOff) return;
    onHandOff(buildHandOffSeed(item, useProjectStore.getState().projects, t));
  };

  return (
    <div
      data-testid="hami-unread-item"
      data-read={read ? 'true' : undefined}
      data-tone={runTone}
      className={`min-w-0 rounded-lg border transition-opacity ${
        urgent
          ? 'border-amber-200 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/5'
          : 'border-gray-200 bg-white dark:border-surface-line dark:bg-surface-raised'
      } ${read ? 'opacity-60' : ''}`}
    >
      <button
        type="button"
        onClick={() => onToggle(row)}
        aria-expanded={expanded}
        className="flex w-full min-w-0 items-start gap-2 px-3 py-2.5 text-left"
      >
        {expanded
          ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />
          : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />}
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium ${
                runTone
                  ? STATE_CLASS[runTone]
                  : urgent ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300' : 'bg-gray-100 text-gray-700 dark:bg-surface-sunken dark:text-gray-300'
              }`}
              data-testid="hami-unread-kind"
            >
              {RunToneIcon && <RunToneIcon className="h-3 w-3" aria-hidden="true" />}
              {t(`common:hami.unread.kind.${newsKindKey(item)}`, { name: assistantName })}
            </span>
            <span className="min-w-0 max-w-full truncate font-medium text-gray-700 dark:text-gray-200" data-testid="hami-unread-project">{project}</span>
            <span className="shrink-0">{formatRelativeTime(new Date(item.at).toISOString())}</span>
            {read && (
              <span className="shrink-0 rounded bg-gray-200 px-1.5 py-0.5 text-gray-600 dark:bg-white/10 dark:text-gray-300" data-testid="hami-unread-read">
                {t('common:hami.unread.read')}
              </span>
            )}
          </span>
          <span className="mt-0.5 block truncate text-sm text-gray-900 dark:text-white">{item.title || t('chat:decisions.untitled')}</span>
        </span>
      </button>

      {readFailed && (
        <p className="px-3 pb-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="hami-unread-read-failed">
          {t('common:hami.unread.readFailed')}
        </p>
      )}

      {expanded && (
        <div className="border-t border-gray-200 px-3 py-2.5 dark:border-surface-line" data-testid="hami-unread-preview">
          {!preview || preview.status === 'loading' ? (
            <Loader2 className="h-4 w-4 animate-spin text-gray-400" aria-label={t('common:loadingStatus')} />
          ) : preview.status === 'error' ? (
            <p className="text-xs text-red-600 dark:text-red-400" role="alert" data-testid="hami-unread-preview-failed">
              {t('common:hami.unread.previewFailed')}
            </p>
          ) : (
            <>
              {preview.preview.text && (
                <div className="max-h-60 overflow-y-auto text-sm text-gray-800 dark:text-gray-200" data-testid="hami-unread-preview-text">
                  {/* A stopped run's preview is its stop reason: said like every
                      other surface of that run says it (RU-03.2.2 v2 #19). */}
                  {item.kind === 'runStopped'
                    ? <RunnerStopReasonLines reason={preview.preview.text} />
                    : <MarkdownRenderer content={preview.preview.text} projectSlug={item.projectSlug} />}
                </div>
              )}
              {/* An interjection's stop says who sent the message and where, as the
                  runner row says it — with or without a reason above (RU-05.2 v2 #22). */}
              {item.kind === 'runStopped' && preview.preview.interjectionHeld && (
                <p className="mt-1" data-testid="hami-unread-preview-interjection">
                  <RunnerInterjectionNote row={{ state: (item.state ?? 'paused') as RunnerInstanceState, interjection: preview.preview.interjection }} />
                </p>
              )}
              {preview.preview.truncated && (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="hami-unread-preview-truncated">
                  {t('common:hami.unread.previewTruncated')}
                </p>
              )}
              {preview.preview.lastLog && (
                <p className="mt-1 truncate font-mono text-xs text-gray-500 dark:text-gray-400" data-testid="hami-unread-preview-log">
                  {preview.preview.lastLog}
                </p>
              )}
            </>
          )}
          {(target || onHandOff) && (
            <div className="mt-2 flex min-w-0 flex-wrap gap-2">
              {target && (
                <button
                  type="button"
                  onClick={go}
                  data-testid={item.sessionId ? 'hami-unread-open-conversation' : 'hami-unread-open-run'}
                  className="inline-flex min-w-0 items-center gap-1 rounded-md bg-sky-500/15 px-2.5 py-1 text-xs text-sky-800 hover:bg-sky-500/25 dark:text-sky-200"
                >
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{target.label}</span>
                </button>
              )}
              {onHandOff && (
                <button
                  type="button"
                  onClick={handOff}
                  data-testid="hami-unread-hand-off"
                  className="inline-flex min-w-0 items-center gap-1 rounded-md bg-sky-500/15 px-2.5 py-1 text-xs text-sky-800 hover:bg-sky-500/25 dark:text-sky-200"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t(isRunNews(item) ? 'common:hami.unread.handOffRun' : 'common:hami.unread.handOff', { name: assistantName })}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
