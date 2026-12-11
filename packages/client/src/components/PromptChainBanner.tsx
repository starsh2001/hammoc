/**
 * PromptChainBanner - Shows pending prompts queued for sequential execution.
 *
 * Displayed as a thin sticky banner below ChatHeader when a prompt chain
 * is active (e.g., agent activation followed by a task command).
 * Uses violet color scheme to distinguish from queue runner (indigo).
 *
 * Collapsed: shows first prompt + "+N" count + expand chevron.
 * Expanded: shows all prompts with individual remove buttons on hover.
 *
 * Failed items (retries used up, or a failure after the turn used a tool) are
 * drawn too, after the waiting ones and marked as failed: the server keeps them
 * — on disk, in every chain:update — so a person can see what was not sent and
 * clear it. Filtering them out made the text vanish from every screen and left
 * no way to clear it, since the banner (and its cancel-all) disappeared with them
 * (RU-03.3 v2 #28). A failed item can also be sent again — the server keeps its
 * attachments with the failure, so it goes out whole.
 *
 * An item's attachments are shown as a paperclip count; an item of attachments
 * with no text is labelled by that count (RU-03.3 v2 #27).
 *
 * A chain a failure stopped (RU-01.2.1 v2 #53, owner answer Q48 ⓑ): the server holds the
 * waiting items until a person acts, so the collapsed row says it stopped and why (an item
 * or a turn sent directly failed), and carries "continue" and — when the failed item is
 * there to send — "send the failed item again" (the server puts it first).
 */

import { useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Link2, ChevronDown, ChevronUp, Loader2, GripVertical, AlertCircle, Paperclip, RotateCcw, Play, PauseCircle } from 'lucide-react';
import type { PromptChainItem, PromptChainHalt } from '@hammoc/shared';

export interface PromptChainBannerProps {
  /** Pending prompts to be sent after current streaming completes */
  pendingPrompts: PromptChainItem[];
  /** Cancel all pending prompts */
  onCancel: () => void;
  /** Remove a single prompt by id */
  onRemove?: (id: string) => void;
  /** Reorder pending prompts — receives the new ordered id array */
  onReorder?: (ids: string[]) => void;
  /** Send a failed item again (its text and attachments) — receives its id */
  onRetry?: (id: string) => void;
  /** A failure stopped the chain (server state — RU-01.2.1 v2 #53); null/absent = it runs */
  halt?: PromptChainHalt | null;
  /** Continue a stopped chain */
  onResume?: () => void;
}

/** Extract the first line for display in the collapsed banner */
function shortLabel(prompt: string): string {
  return prompt.split('\n')[0].trim() || prompt;
}

export function PromptChainBanner({ pendingPrompts, onCancel, onRemove, onReorder, onRetry, halt, onResume }: PromptChainBannerProps) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  const dragItemId = useRef<string | null>(null);
  const dragOverItemId = useRef<string | null>(null);

  const itemLabel = (item: PromptChainItem): string =>
    item.content.trim() ? shortLabel(item.content) : t('chain.attachmentsOnly', { count: item.attachmentCount ?? 0 });
  const attachmentBadge = (item: PromptChainItem) =>
    item.attachmentCount && item.content.trim() ? (
      <span
        data-testid="chain-item-attachments"
        className="flex-shrink-0 inline-flex items-center gap-0.5 text-violet-500/70 dark:text-violet-400/60"
        aria-label={t('chain.attachmentCount', { count: item.attachmentCount })}
      >
        <Paperclip size={10} aria-hidden="true" />
        {item.attachmentCount}
      </span>
    ) : null;
  const retryButton = (item: PromptChainItem) =>
    onRetry ? (
      <button
        onClick={() => onRetry(item.id)}
        className="p-0.5 rounded transition-colors flex-shrink-0 cursor-pointer
                   text-red-500 dark:text-red-400 hover:text-red-600 dark:hover:text-red-300
                   hover:bg-violet-100 dark:hover:bg-violet-900/40"
        aria-label={t('chain.retry', { prompt: itemLabel(item) })}
        title={t('chain.retryTitle')}
      >
        <RotateCcw size={12} aria-hidden="true" />
      </button>
    ) : null;

  // Waiting / sending items first, then the failed ones (`sent` is never drawn).
  const activeItems = pendingPrompts.filter((item) => item.status === 'pending' || item.status === 'sending');
  const failedItems = pendingPrompts.filter((item) => item.status === 'failed');
  const listedItems = [...activeItems, ...failedItems];
  if (listedItems.length === 0) return null;

  const nextItem = listedItems[0];
  const nextFailed = nextItem.status === 'failed';
  // Stopped only while items wait behind the failure (the server's own rule).
  const halted = !!halt && activeItems.some((item) => item.status === 'pending');
  const haltedText = halt?.cause === 'turn' ? t('chain.haltedTurn') : t('chain.haltedItem');
  const haltRetryItem = halted && halt?.failedItemId ? failedItems.find((item) => item.id === halt.failedItemId) : undefined;
  const hasMultiple = listedItems.length > 1;
  // A stopped chain's row names the stop, not the next item — the list shows the items.
  const canExpand = hasMultiple || halted;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={halted ? haltedText : nextFailed ? t('chain.failedAria', { count: failedItems.length }) : t('chain.waitingAria', { prompt: nextItem.content.trim() ? nextItem.content : itemLabel(nextItem) })}
      data-testid="prompt-chain-banner"
      className="content-container banner-full-mobile sticky top-0 z-[9] transition-all duration-300
                 bg-violet-50 dark:bg-violet-950/30 border-b border-violet-200 dark:border-violet-800/50
                 w-full overflow-hidden"
    >
      {/* Collapsed header row */}
      <div className="px-4 py-2 flex items-center gap-2 min-w-0">
        {/* Icon — spinner when sending */}
        {halted ? (
          <PauseCircle
            size={14}
            className="text-red-500 dark:text-red-400 flex-shrink-0"
            aria-hidden="true"
          />
        ) : nextFailed ? (
          <AlertCircle
            size={14}
            className="text-red-500 dark:text-red-400 flex-shrink-0"
            aria-hidden="true"
          />
        ) : nextItem.status === 'sending' ? (
          <Loader2
            size={14}
            className="text-violet-500 dark:text-violet-400 flex-shrink-0 animate-spin"
            aria-hidden="true"
          />
        ) : (
          <Link2
            size={14}
            className="text-violet-500 dark:text-violet-400 flex-shrink-0"
            aria-hidden="true"
          />
        )}

        {/* Label */}
        {halted ? (
          <span data-testid="chain-halted" className="text-xs font-medium text-red-600 dark:text-red-400 min-w-0 flex-1 truncate">
            {haltedText}
          </span>
        ) : (
        <span className="text-xs font-medium text-violet-700 dark:text-violet-300 flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
          {nextFailed ? (
            <span className="flex-shrink-0 text-red-600 dark:text-red-400">{t('chain.failed')}</span>
          ) : (
            <span className="flex-shrink-0">{t('chain.next')}</span>
          )}
          <span className="truncate text-violet-600/70 dark:text-violet-400/70 font-mono">
            {itemLabel(nextItem)}
          </span>
          {attachmentBadge(nextItem)}
          {hasMultiple && !expanded && (
            <span className="flex-shrink-0 text-violet-500/60 dark:text-violet-400/50">
              +{listedItems.length - 1}
            </span>
          )}
          {/* Failures behind a waiting item stay visible while collapsed. */}
          {!nextFailed && failedItems.length > 0 && !expanded && (
            <span data-testid="chain-failed-count" className="flex-shrink-0 text-red-600 dark:text-red-400">
              {t('chain.failedCount', { count: failedItems.length })}
            </span>
          )}
        </span>
        )}

        {/* A stopped chain: continue it, or send the failed item again (it goes first) */}
        {halted && onResume && (
          <button
            data-testid="chain-resume"
            onClick={onResume}
            className="px-1.5 py-0.5 inline-flex items-center gap-1 rounded transition-colors flex-shrink-0 cursor-pointer
                       text-xs font-medium text-violet-700 dark:text-violet-300
                       hover:bg-violet-100 dark:hover:bg-violet-900/40"
            aria-label={t('chain.resumeAria')}
            title={t('chain.resumeAria')}
          >
            <Play size={12} aria-hidden="true" />
            {t('chain.resume')}
          </button>
        )}
        {haltRetryItem && onRetry && (
          <button
            data-testid="chain-halt-retry"
            onClick={() => onRetry(haltRetryItem.id)}
            className="p-0.5 rounded transition-colors flex-shrink-0 cursor-pointer
                       text-red-500 dark:text-red-400 hover:text-red-600 dark:hover:text-red-300
                       hover:bg-violet-100 dark:hover:bg-violet-900/40"
            aria-label={t('chain.retryFailed')}
            title={t('chain.retryFailed')}
          >
            <RotateCcw size={12} aria-hidden="true" />
          </button>
        )}

        {/* Send the failed item again — the collapsed row is its only row when it is alone */}
        {nextFailed && !expanded && retryButton(nextItem)}

        {/* Expand/Collapse toggle — only when 2+ prompts (or a stopped chain's row hides them) */}
        {canExpand && (
          <button
            onClick={() => setExpanded((prev) => !prev)}
            className="p-1 rounded hover:bg-violet-100 dark:hover:bg-violet-900/40 transition-colors
                       text-violet-400 dark:text-violet-500 hover:text-violet-600 dark:hover:text-violet-300
                       cursor-pointer flex-shrink-0"
            aria-label={expanded ? t('chain.collapseList') : t('chain.expandList')}
            title={expanded ? t('chain.collapseList') : t('chain.expandList')}
          >
            {expanded
              ? <ChevronUp size={14} aria-hidden="true" />
              : <ChevronDown size={14} aria-hidden="true" />}
          </button>
        )}

        {/* Cancel all button */}
        <button
          onClick={onCancel}
          className="p-1 rounded hover:bg-violet-100 dark:hover:bg-violet-900/40 transition-colors
                     text-violet-400 dark:text-violet-500 hover:text-violet-600 dark:hover:text-violet-300
                     cursor-pointer flex-shrink-0"
          aria-label={t('chain.cancelAll')}
          title={t('chain.cancelAllTitle')}
        >
          <X size={14} />
        </button>
      </div>

      {/* Expanded list — capped height with its own scroll: the cap is user-
          configurable (up to 500 items), so the sticky banner must never be
          able to swallow the chat viewport. */}
      {expanded && canExpand && (
        <ul className="px-4 pb-2 flex flex-col gap-1 min-w-0 max-h-[40vh] overflow-y-auto overscroll-contain">
          {listedItems.map((item, index) => {
            const isFailed = item.status === 'failed';
            const isDraggable = Boolean(onReorder) && item.status === 'pending';
            return (
              <li
                key={item.id}
                data-testid="chain-item"
                data-status={item.status}
                draggable={isDraggable}
                onDragStart={isDraggable ? () => { dragItemId.current = item.id; } : undefined}
                onDragEnter={isDraggable ? () => { dragOverItemId.current = item.id; } : undefined}
                onDragOver={isDraggable ? (e) => e.preventDefault() : undefined}
                onDrop={isDraggable ? () => {
                  if (!dragItemId.current || !dragOverItemId.current || dragItemId.current === dragOverItemId.current) return;
                  const pendingIds = activeItems.filter(i => i.status === 'pending').map(i => i.id);
                  const fromIdx = pendingIds.indexOf(dragItemId.current);
                  const toIdx = pendingIds.indexOf(dragOverItemId.current);
                  if (fromIdx === -1 || toIdx === -1) return;
                  const reordered = [...pendingIds];
                  reordered.splice(fromIdx, 1);
                  reordered.splice(toIdx, 0, dragItemId.current);
                  dragItemId.current = null;
                  dragOverItemId.current = null;
                  onReorder?.(reordered);
                } : undefined}
                onDragEnd={() => { dragItemId.current = null; dragOverItemId.current = null; }}
                className="group flex items-center gap-2 px-2 py-1 rounded min-w-0
                           hover:bg-violet-100/60 dark:hover:bg-violet-900/30 transition-colors"
              >
                {/* Drag handle — only for pending items when reorder is available */}
                {isDraggable && (
                  <span className="flex-shrink-0 cursor-grab active:cursor-grabbing touch-none opacity-0 group-hover:opacity-100 transition-opacity">
                    <GripVertical
                      size={12}
                      className="text-violet-300 dark:text-violet-600"
                      aria-hidden="true"
                    />
                  </span>
                )}

                {/* Status indicator */}
                {isFailed ? (
                  <AlertCircle
                    size={12}
                    className="text-red-500 dark:text-red-400 flex-shrink-0 w-4"
                    aria-hidden="true"
                  />
                ) : item.status === 'sending' ? (
                  <Loader2
                    size={10}
                    className="text-violet-500 dark:text-violet-400 flex-shrink-0 animate-spin w-4 text-center"
                    aria-hidden="true"
                  />
                ) : (
                  <span className="text-[10px] font-bold text-violet-400 dark:text-violet-500 w-4 text-right flex-shrink-0">
                    {index + 1}
                  </span>
                )}

                {/* Prompt text */}
                <span className="text-xs text-violet-700 dark:text-violet-300 font-mono truncate min-w-0 flex-1">
                  {itemLabel(item)}
                </span>
                {attachmentBadge(item)}

                {isFailed && (
                  <span className="text-[10px] text-red-600 dark:text-red-400 flex-shrink-0">
                    {t('chain.failed')}
                    {item.retryCount ? ` · ${t('chain.retryCount', { count: item.retryCount })}` : ''}
                  </span>
                )}
                {isFailed && retryButton(item)}

                {/* Individual remove — visible on hover */}
                {onRemove && (
                  <button
                    onClick={() => onRemove(item.id)}
                    className="p-0.5 rounded opacity-0 group-hover:opacity-100 transition-opacity
                               text-violet-400 dark:text-violet-500 hover:text-red-500 dark:hover:text-red-400
                               hover:bg-violet-100 dark:hover:bg-violet-900/40 cursor-pointer flex-shrink-0"
                    aria-label={t('chain.removePrompt', { index: index + 1 })}
                    title={t('chain.removeTitle')}
                  >
                    <X size={12} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
