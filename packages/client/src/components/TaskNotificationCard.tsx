/**
 * TaskNotificationCard - Renders background task notifications in history view
 * Matches the streaming task_notification segment style from MessageArea.
 * Clicking scrolls to the associated Agent tool card when toolUseId is present.
 *
 * Short one-line summaries render as the original inline pill. A long summary
 * (an agent's final report) collapses into a disclosure box instead: header
 * with a one-line preview, markdown-rendered body on expand, and the
 * scroll-to-card action moved to a dedicated button so it doesn't fight the
 * toggle.
 *
 * Both forms sit left-aligned in the transcript, and the disclosure box copies
 * ToolCard's width cap so it lines up with the tool cards around it.
 */

import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, AlertCircle, Bell, ChevronDown, ChevronRight, ArrowUpRight } from 'lucide-react';
import { MarkdownRenderer } from './MarkdownRenderer';
import { useMessageStore } from '../stores/messageStore';
import { useScrollContext } from '../contexts/ScrollContext';

/** Beyond this length (or any newline) a summary is a report, not a status line. */
const INLINE_SUMMARY_MAX = 200;

interface TaskNotificationCardProps {
  /**
   * Story 47.4: any status the engine sends. Known values keep their colors;
   * an unknown one (e.g. `killed`) lands in the neutral bucket below and is
   * interpolated into the label as-is, so no new translation key is needed.
   */
  status: string;
  summary?: string;
  toolUseId?: string;
}

function TaskNotificationCardImpl({ status, summary, toolUseId }: TaskNotificationCardProps) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>();
  const highlightedEl = useRef<HTMLElement | null>(null);
  const scrollCtx = useScrollContext();

  const clearHighlight = useCallback(() => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    if (highlightedEl.current) {
      highlightedEl.current.classList.remove('ring-2', 'ring-blue-400');
      highlightedEl.current = null;
    }
  }, []);

  useEffect(() => {
    return clearHighlight;
  }, [clearHighlight]);

  const isSuccess = status === 'completed';
  const isFailed = status === 'failed';
  const isClickable = !!toolUseId;

  /**
   * Scroll to and flash the tool card; false when it is not in the loaded list.
   * Story 57.4: through the message list's scroll API, which also reaches a card the
   * virtualized list has not mounted — the highlight goes on the element it resolves.
   */
  const jumpToCard = useCallback(async (): Promise<boolean> => {
    if (!toolUseId) return false;
    const targetId = `tool-${toolUseId}`;
    let el: HTMLElement | null;
    if (scrollCtx) {
      el = await scrollCtx.scrollToElement(targetId, { block: 'center', smooth: true });
    } else {
      el = document.getElementById(targetId);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (!el) return false;
    // Clear previous highlight before applying new one
    clearHighlight();
    // Target the inner card element via data attribute rather than the full-width wrapper
    const card = el.querySelector('[data-tool-card]') as HTMLElement | null;
    const target = card || el;
    target.classList.add('ring-2', 'ring-blue-400');
    highlightedEl.current = target;
    highlightTimer.current = setTimeout(clearHighlight, 1500);
    return true;
  }, [toolUseId, clearHighlight, scrollCtx]);

  const handleClick = useCallback(async () => {
    if (!toolUseId || await jumpToCard()) return;
    // Story 57.3: the card may sit before the loaded history window — fetch the
    // earlier page stretched back to it, then jump once it has rendered. Still
    // missing after that = it does not exist; stay silent as before.
    // Story 57.4: "not found" means not in the LOADED list (the scroll API's answer),
    // not "not in the document" — a virtualized-out card inside the window is reached
    // by the jump above and must not trigger an earlier-page request.
    const store = useMessageStore.getState();
    if (store.windowStart <= 0) return;
    const applied = await store.requestEarlierMessages(toolUseId);
    if (applied) requestAnimationFrame(() => { void jumpToCard(); });
  }, [toolUseId, jumpToCard]);

  const toneClasses = isSuccess
    ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 border-green-200 dark:border-green-800'
    : isFailed
      ? 'bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-400 border-red-200 dark:border-red-800'
      : 'bg-yellow-50 dark:bg-yellow-900/20 text-yellow-700 dark:text-yellow-400 border-yellow-200 dark:border-yellow-800';

  const icon = isSuccess ? (
    <CheckCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
  ) : isFailed ? (
    <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
  ) : (
    <Bell className="w-4 h-4 shrink-0" aria-hidden="true" />
  );

  const isReport = !!summary && (summary.includes('\n') || summary.length > INLINE_SUMMARY_MAX);

  if (isReport) {
    // Strip leading markdown markers so the collapsed preview reads as prose.
    const previewLine = summary
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0)
      ?.replace(/^[#>*\-\s]+/, '') ?? '';

    return (
      <div className="flex justify-start">
        <div className={`w-full max-w-[92%] md:max-w-[88%] rounded-lg text-sm border ${toneClasses}`}>
          <div className="flex items-center gap-1 pl-4 pr-2 py-2">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              aria-controls={expanded ? contentId : undefined}
              className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer hover:opacity-80 transition-opacity"
            >
              {icon}
              <span className="whitespace-nowrap font-medium">{t('message.taskStatus', { status })}</span>
              {expanded ? (
                <span className="min-w-0 flex-1" />
              ) : (
                <span className="min-w-0 flex-1 truncate opacity-75">{previewLine}</span>
              )}
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              )}
            </button>
            {isClickable && (
              <button
                type="button"
                onClick={handleClick}
                aria-label={t('message.taskGoToCard')}
                title={t('message.taskGoToCard')}
                className="shrink-0 rounded p-1 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
              >
                <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>
          {expanded && (
            <div
              id={contentId}
              className="mx-3 mb-3 max-h-96 overflow-y-auto rounded border border-gray-200 dark:border-surface-line-strong bg-white dark:bg-surface-page p-3 text-gray-700 dark:text-gray-300"
            >
              <MarkdownRenderer content={summary} />
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-start">
      <div
        role={isClickable ? 'button' : undefined}
        tabIndex={isClickable ? 0 : undefined}
        onClick={isClickable ? handleClick : undefined}
        onKeyDown={isClickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick(); } } : undefined}
        className={`flex min-w-0 items-center gap-2 px-4 py-2 rounded-lg text-sm border ${toneClasses}${
          isClickable ? ' cursor-pointer hover:opacity-80 transition-opacity' : ''
        }`}
      >
        {icon}
        <span className="min-w-0">{summary ? t('message.taskStatusWithSummary', { status, summary }) : t('message.taskStatus', { status })}</span>
      </div>
    </div>
  );
}

/** Story 57.4: memoized — a history row re-renders only when its own props change. */
export const TaskNotificationCard = memo(TaskNotificationCardImpl);
