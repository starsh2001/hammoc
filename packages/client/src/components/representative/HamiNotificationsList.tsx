/**
 * HamiNotificationsList — Hami's notifications, one list like a phone's or a desktop's
 * notification shade (owner request 2026-12-23; it replaces Story 63.3's two lists,
 * "to decide" and "unread"): the cards waiting for a person's choice first, then the
 * news nobody has seen (errors and stops first, newest first — the server's order).
 *
 * Each row is one line of who and what. Tapping it goes to its conversation (a run's
 * news: its run) — the default; for news the tap is also its read. "Details" opens the
 * row in place without moving: a waiting card shows the assistant's message above it and
 * the card itself, answered right there (a person always answers — Epic 60 hard
 * constraint 2); news shows its last answer, and opening it is its read. Having the
 * list on screen reads nothing (Epic 63 hard constraint 3); an item read here stays,
 * dimmed, until the screen leaves.
 *
 * Knows nothing of the page around it (title, back, width); `onNavigate` runs after a
 * row or a button inside it moves elsewhere. `onHandOff` (Story 63.4) is where a
 * finished item is handed to Hami — the holder decides which input it fills.
 */

import { useCallback, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronDown, ExternalLink, Loader2, MessageSquarePlus } from 'lucide-react';
import type {
  PendingDecision,
  PendingInteractionDecision,
  ProjectInfo,
  RepresentativeNewsItem,
  RunnerInstanceState,
} from '@hammoc/shared';
import { useDecisions, type DecisionAnswerState } from '../../hooks/useDecisions';
import { isHeldRunNews, isUrgentNews, newsTargetPath, useHamiNews, type HamiNewsRow } from '../../hooks/useHamiNews';
import { useProjectLabel } from '../../hooks/useProjectLabel';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useProjectStore } from '../../stores/projectStore';
import { toInteractiveCard } from '../../utils/permissionRequestCard';
import { formatRelativeTime } from '../../utils/formatters';
import { projectFolderName, type ProjectMention } from '../../utils/projectMentions';
import { InteractiveResponseCard } from '../InteractiveResponseCard';
import { HumanConfirmationCardView, confirmationAnsweredInConversation } from '../HumanConfirmationCard';
import { LoadingSpinner } from '../LoadingSpinner';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { RunnerInterjectionNote, RunnerStopReasonLines, STATE_CLASS, STATE_ICON } from '../scriptRunner/runnerUi';

/** What [Hand to Hami] puts in an input: a line naming the item, and its project chip. */
export interface HamiHandOffSeed {
  text: string;
  mentions: ProjectMention[];
}

interface HamiNotificationsListProps {
  onNavigate?: () => void;
  /** Story 63.4: shows [Hand to Hami] on an opened news item; the holder fills its input with the seed. */
  onHandOff?: (seed: HamiHandOffSeed) => void;
}

function isRunNews(item: RepresentativeNewsItem): boolean {
  return item.kind === 'runEnded' || item.kind === 'runStopped';
}

/**
 * The hand-off seed (Story 63.4 AC 8): the item's project as a chip (`@name ` in the
 * text) and one line with its name and id — a conversation's session, a run's
 * instance. A Hami reply carries no chip (the residence is not a pickable project),
 * nor does a project the list does not have. Ends in a space to type on.
 */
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

/**
 * Cards answered only inside their conversation: a plan approval also switches that
 * conversation's permission mode (60.4 SM decision 2). A Codex async question is
 * answered here too — an answer typed in its conversation closes the card on the server.
 */
function answeredInConversation(item: PendingInteractionDecision): boolean {
  return item.toolName === 'ExitPlanMode';
}

export function HamiNotificationsList({ onNavigate, onHandOff }: HamiNotificationsListProps) {
  const { t } = useTranslation(['common', 'chat']);
  const decisions = useDecisions();
  const news = useHamiNews();
  const [expandedDecisions, toggleDecision] = useExpandedSet();

  const rows = news.rows ?? [];
  const unreadShown = rows.some((r) => !r.read);
  const empty = decisions.items.length === 0 && decisions.omitted === 0 && news.rows !== undefined && rows.length === 0 && news.omitted === 0;

  return (
    <div className="min-w-0" data-testid="hami-notifications-list">
      {rows.length > 0 && (
        <div className="mb-3 flex items-center justify-end gap-3">
          {news.markAllFailed && (
            <span className="min-w-0 truncate text-xs text-red-600 dark:text-red-400" role="alert">{t('common:hami.unread.markAllFailed')}</span>
          )}
          <button
            type="button"
            onClick={news.markAllRead}
            disabled={!unreadShown || news.markingAll}
            data-testid="hami-unread-mark-all"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-sm text-sky-700 hover:bg-sky-500/10 disabled:cursor-not-allowed disabled:opacity-40 dark:text-sky-300"
          >
            {news.markingAll && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {t('common:hami.unread.markAllRead')}
          </button>
        </div>
      )}

      {empty ? (
        <p className="py-10 text-center text-sm text-gray-500 dark:text-gray-400" data-testid="hami-notifications-empty">
          {t('common:hami.notifications.empty')}
        </p>
      ) : (
        <div className="space-y-2">
          {decisions.items.map((item) => (
            <DecisionRow
              key={item.requestId}
              item={item}
              answer={decisions.answers[item.requestId]}
              expanded={expandedDecisions.has(item.requestId)}
              onToggle={() => toggleDecision(item.requestId)}
              onRespond={(approved, value) => decisions.respond(item, approved, value)}
              onNavigate={onNavigate}
            />
          ))}
          {rows.map((row) => (
            <NewsRow
              key={row.key}
              row={row}
              onToggle={news.toggle}
              onOpen={news.markRead}
              onNavigate={onNavigate}
              onHandOff={onHandOff}
            />
          ))}
        </div>
      )}

      {news.rows === undefined && (
        news.loadFailed ? (
          <p className="py-4 text-center text-sm text-red-600 dark:text-red-400" role="alert" data-testid="hami-unread-load-failed">
            {t('common:hami.unread.loadFailed')}
          </p>
        ) : (
          <div className="flex justify-center py-6"><LoadingSpinner size="md" /></div>
        )
      )}
      {decisions.omitted > 0 && (
        <p className="mt-4 text-xs text-gray-500 dark:text-gray-400" data-testid="decisions-omitted">
          {t('chat:decisions.omitted', { count: decisions.omitted })}
        </p>
      )}
      {news.omitted > 0 && (
        <p className="mt-4 text-xs text-gray-500 dark:text-gray-400" data-testid="hami-unread-omitted">
          {t('common:hami.unread.omitted', { count: news.omitted })}
        </p>
      )}
    </div>
  );
}

/** Which waiting cards show their details — screen-local, like the news rows'. */
function useExpandedSet(): [Set<string>, (id: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  return [set, toggle];
}

/** One notification row: a line of who and what that goes there, and its details beside it. */
function NotificationShell({ testId, read, tone, chip, project, time, extra, title, onOpen, expanded, onToggle, children, ...data }: {
  testId: string;
  read?: boolean;
  tone: 'plain' | 'urgent' | 'decision';
  chip: ReactNode;
  project: string;
  time: number;
  extra?: ReactNode;
  title: string;
  onOpen: () => void;
  expanded: boolean;
  onToggle: () => void;
  children?: ReactNode;
  'data-tone'?: string;
}) {
  const { t } = useTranslation('common');
  return (
    <div
      data-testid={testId}
      data-read={read ? 'true' : undefined}
      data-tone={data['data-tone']}
      className={`min-w-0 rounded-lg border transition-opacity ${
        tone === 'urgent'
          ? 'border-amber-200 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/5'
          : tone === 'decision'
            ? 'border-violet-200 bg-violet-50/50 dark:border-violet-500/30 dark:bg-violet-500/5'
            : 'border-gray-200 bg-white dark:border-surface-line dark:bg-surface-raised'
      } ${read ? 'opacity-60' : ''}`}
    >
      <div className="flex min-w-0 items-stretch">
        <button
          type="button"
          onClick={onOpen}
          data-testid="hami-notification-open"
          className="min-w-0 flex-1 rounded-l-lg px-3 py-2.5 text-left hover:bg-black/[0.03] dark:hover:bg-white/[0.03]"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
            {chip}
            <span className="min-w-0 max-w-full truncate font-medium text-gray-700 dark:text-gray-200" data-testid="hami-notification-project">{project}</span>
            <span className="shrink-0">{formatRelativeTime(new Date(time).toISOString())}</span>
            {extra}
          </span>
          <span className="mt-0.5 block truncate text-sm text-gray-900 dark:text-white" data-testid="hami-notification-title">{title}</span>
        </button>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={t('hami.notifications.details')}
          title={t('hami.notifications.details')}
          data-testid="hami-notification-details"
          className="flex shrink-0 items-center rounded-r-lg px-2.5 text-gray-400 hover:bg-black/[0.03] hover:text-gray-700 dark:hover:bg-white/[0.03] dark:hover:text-gray-200"
        >
          <ChevronDown className={`h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      </div>
      {children}
    </div>
  );
}

function DecisionRow({ item, answer, expanded, onToggle, onRespond, onNavigate }: {
  item: PendingDecision;
  answer?: DecisionAnswerState;
  expanded: boolean;
  onToggle: () => void;
  onRespond: (approved: boolean, value?: string | string[] | Record<string, string | string[]>) => void;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation(['common', 'chat']);
  const navigate = useNavigate();
  const projectLabel = useProjectLabel();
  const card = item.interactionType === 'confirmation' ? null : toInteractiveCard(item.request, { standalone: true });

  const go = () => {
    navigate(`/project/${item.projectSlug}/session/${encodeURIComponent(item.sessionId)}`);
    onNavigate?.();
  };

  return (
    <NotificationShell
      testId="decision-item"
      tone="decision"
      chip={(
        <span className="inline-flex shrink-0 items-center rounded bg-violet-100 px-1.5 py-0.5 font-medium text-violet-800 dark:bg-violet-500/15 dark:text-violet-200" data-testid="hami-notification-kind">
          {t('common:hami.bubble.kind.decision')}
        </span>
      )}
      project={projectLabel(item.projectSlug)}
      time={item.requestedAt}
      extra={item.runnerOwned ? (
        <span className="shrink-0 rounded bg-blue-100 px-1.5 py-0.5 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200" data-testid="decision-runner">
          {t('chat:decisions.runnerOwned')}
        </span>
      ) : undefined}
      title={item.firstPrompt || t('chat:decisions.untitled')}
      onOpen={go}
      expanded={expanded}
      onToggle={onToggle}
    >
      {expanded && (
        <div className="border-t border-violet-200/70 px-3 py-2.5 dark:border-violet-500/20" data-testid="decision-details">
          {/* The assistant's message right above the card in the chat — usually what it asks about. */}
          {item.interactionType !== 'confirmation' && item.precedingMessage && (
            <div className="mb-2" data-testid="decision-preceding-message">
              <div className="max-h-60 overflow-y-auto rounded-md bg-white/70 px-3 py-2 text-sm text-gray-800 dark:bg-surface-sunken dark:text-gray-200">
                <MarkdownRenderer content={item.precedingMessage} projectSlug={item.projectSlug} />
              </div>
              {item.precedingMessageTruncated && (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="decision-preceding-truncated">
                  {t('chat:decisions.precedingTruncated')}
                </p>
              )}
            </div>
          )}
          {item.interactionType === 'confirmation' ? (
            // Story 64.2 / 64.3: a card with edited code or a folded value is answered where it can be
            // read; a run-level card's two approvals name the level (`response`).
            <>
              <HumanConfirmationCardView
                card={item.card}
                inConversation={false}
                sending={answer?.status === 'sending' || answer?.status === 'responded'}
                onRespond={confirmationAnsweredInConversation(item.card) ? undefined : (approved, runLevel) => onRespond(approved, runLevel)}
                onNavigate={onNavigate}
              />
              {/* An answer that could not be sent says so, as the other cards do (RU-03.2.2 v2 #10). */}
              {answer?.status === 'error' && answer.errorMessage && (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="decision-confirmation-error">
                  {answer.errorMessage}
                </p>
              )}
            </>
          ) : answeredInConversation(item) || !card ? (
            <p className="text-sm text-gray-600 dark:text-gray-300" data-testid="decision-answer-in-conversation">
              {t('chat:decisions.answerInConversation')}
            </p>
          ) : (
            <InteractiveResponseCard
              type={card.interactionType}
              toolName={card.toolCall?.name}
              toolInput={card.toolCall?.input}
              choices={card.choices}
              questions={card.questions}
              multiSelect={card.multiSelect}
              runLevelChoice={card.runLevelChoice}
              inConversation={false}
              projectSlug={item.projectSlug}
              status={answer?.status ?? 'waiting'}
              response={answer?.response}
              approved={answer?.approved}
              errorMessage={answer?.errorMessage}
              onRespond={onRespond}
            />
          )}
        </div>
      )}
    </NotificationShell>
  );
}

function NewsRow({ row, onToggle, onOpen, onNavigate, onHandOff }: {
  row: HamiNewsRow;
  onToggle: (row: HamiNewsRow) => void;
  onOpen: (row: HamiNewsRow) => void;
  onNavigate?: () => void;
  onHandOff?: (seed: HamiHandOffSeed) => void;
}) {
  const { t } = useTranslation(['common', 'chat']);
  const navigate = useNavigate();
  const projectLabel = useProjectLabel();
  const assistantName = useRepresentativeName();
  const { item, read, expanded, preview, readFailed } = row;
  const urgent = isUrgentNews(item);
  const project = item.kind === 'hamiReply' ? assistantName : projectLabel(item.projectSlug, item.projectName);
  // A stopped run's chip takes the runner badge's tone: a stop someone meant is a
  // hold (paused), only an error stop is red (RU-03.2.2 v2 #21).
  const runTone = item.kind === 'runStopped' ? (isHeldRunNews(item) ? 'paused' : 'error-paused') : undefined;
  const RunToneIcon = runTone ? STATE_ICON[runTone] : undefined;
  const path = newsTargetPath(item);

  // The tap: go there, and the item is read — the person went to see it.
  const open = () => {
    if (!path) return onToggle(row);
    onOpen(row);
    navigate(path);
    onNavigate?.();
  };

  const go = () => {
    if (!path) return;
    navigate(path);
    onNavigate?.();
  };

  // Not a read: opening the details already sent it (Epic 63 hard constraint 3). Not a
  // move either (Story 63.5): the holder fills its input.
  const handOff = () => {
    if (!onHandOff) return;
    onHandOff(buildHandOffSeed(item, useProjectStore.getState().projects, t));
  };

  return (
    <NotificationShell
      testId="hami-unread-item"
      read={read}
      tone={urgent ? 'urgent' : 'plain'}
      data-tone={runTone}
      chip={(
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
      )}
      project={project}
      time={item.at}
      extra={read ? (
        <span className="shrink-0 rounded bg-gray-200 px-1.5 py-0.5 text-gray-600 dark:bg-white/10 dark:text-gray-300" data-testid="hami-unread-read">
          {t('common:hami.unread.read')}
        </span>
      ) : undefined}
      title={item.title || t('chat:decisions.untitled')}
      onOpen={open}
      expanded={expanded}
      onToggle={() => onToggle(row)}
    >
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
                <div className="max-h-80 overflow-y-auto text-sm text-gray-800 dark:text-gray-200" data-testid="hami-unread-preview-text">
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
          {(path || onHandOff) && (
            <div className="mt-2 flex min-w-0 flex-wrap gap-2">
              {path && (
                <button
                  type="button"
                  onClick={go}
                  data-testid={item.sessionId ? 'hami-unread-open-conversation' : 'hami-unread-open-run'}
                  className="inline-flex min-w-0 items-center gap-1 rounded-md bg-sky-500/15 px-2.5 py-1 text-xs text-sky-800 hover:bg-sky-500/25 dark:text-sky-200"
                >
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t(item.sessionId ? 'common:hami.unread.openConversation' : 'common:hami.unread.openRun')}</span>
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
    </NotificationShell>
  );
}
