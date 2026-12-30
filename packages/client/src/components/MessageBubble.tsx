/**
 * MessageBubble - Component for displaying user/assistant messages
 * [Source: Story 3.5 - Task 6, Story 4.3 - Task 1, Story 4.4 - Task 4, Story 25.1 - Task 3]
 */

import { memo, useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { HistoryMessage } from '@hammoc/shared';
import { formatRelativeTime } from '../utils/formatters';
import { Bot, ChevronRight, FileText, ListChecks } from 'lucide-react';
import { MarkdownRenderer } from './MarkdownRenderer';
import { MessageActionBar } from './MessageActionBar';
import { MessageEditForm } from './MessageEditForm';
import { BranchPagination } from './BranchPagination';
import { getBaseUuid } from '../utils/messageTree';
import { useChatStore } from '../stores/chatStore';
import { useImageViewerStore } from '../stores/imageViewerStore';
import { ProvisionalBadge } from './ProvisionalBadge';
import { useAssistantName } from '../hooks/useAssistantName';

export interface EditSubmitParams {
  messageUuid: string;
  parentId?: string;
  newText: string;
}

interface MessageBubbleProps {
  /** Message data */
  message: HistoryMessage;
  /** Whether message is currently streaming - prepared for Story 4.5 */
  isStreaming?: boolean;
  /** Callback when message is copied */
  onCopy?: (content: string) => void;
  /** Timestamp display mode - 'always' (default) or 'hover' */
  timestampMode?: 'always' | 'hover';
  /** Branch info for this message (only shown on user messages) */
  branchInfo?: { total: number; current: number };
  /** Callback for branch navigation */
  onNavigateBranch?: (messageId: string, direction: 'prev' | 'next') => void;
  /** Whether branch navigation buttons should be disabled */
  isBranchNavigationDisabled?: boolean;
  /** Callback when user submits an edited message */
  onEditSubmit?: (params: EditSubmitParams) => void;
  /** Callback when user clicks rewind code button */
  onRewind?: (messageUuid: string) => void;
  /** Whether a rewind operation is in progress */
  isRewinding?: boolean;
  /** Callback when user clicks summarize button */
  onSummarize?: (messageUuid: string) => void;
  /** Whether a summarize operation is in progress */
  isSummarizing?: boolean;
  /** Callback when user clicks fork button (assistant messages only) */
  onFork?: (assistantMessageId: string) => void;
  /** When true, edit/rewind/summarize buttons are disabled (but still visible) */
  actionsLocked?: boolean;
  /** Story 37.11/37.12: a CLI screen-scrape live estimate (streaming text card) — shows a "preview"
   *  chip beside the "Claude" header. Undefined/false for history + user messages (no chip). */
  provisional?: boolean;
}

/**
 * The server-generated runner watch report (hammoc_runner_wait) arrives as a
 * queued user turn — the AI's input, not something the person typed. Its first
 * line is fixed by the server's report composer; recognize it by that syntax
 * (the same way SDK-injected task notifications are recognized) so the bubble
 * can fold it to one line.
 */
const RUNNER_WATCH_REPORT_RE = /^\[Runner watch report — (COMPLETE|PARTIAL)\](?: All (\d+) watched| (\d+) of (\d+) watched)?/;

export function parseRunnerWatchReport(content: string): { complete: boolean; settled?: number; total?: number } | null {
  const m = RUNNER_WATCH_REPORT_RE.exec(content);
  if (!m) return null;
  const complete = m[1] === 'COMPLETE';
  const total = m[2] ?? m[4];
  const settled = complete ? total : m[3];
  return {
    complete,
    ...(settled !== undefined && total !== undefined ? { settled: Number(settled), total: Number(total) } : {}),
  };
}

function MessageBubbleImpl({
  message,
  isStreaming = false,
  onCopy,
  timestampMode = 'always',
  branchInfo,
  onNavigateBranch,
  isBranchNavigationDisabled,
  onEditSubmit,
  onRewind,
  isRewinding = false,
  onSummarize,
  isSummarizing = false,
  onFork,
  actionsLocked = false,
  provisional = false,
}: MessageBubbleProps) {
  const { t } = useTranslation('chat');
  const assistantName = useAssistantName();
  const isOptimistic = (message as HistoryMessage & { _optimistic?: boolean })._optimistic === true;
  const [isHovered, setIsHovered] = useState(false);
  // Story 57.4: the edit state lives in the chat store — this bubble can unmount
  // (scrolled out of the virtualized list) and come back with its draft intact,
  // and a summary result opens the form even when the bubble is not mounted.
  const isEditing = useChatStore((s) => s.editingMessageUuid === message.id);
  const editingDraft = useChatStore((s) => (s.editingMessageUuid === message.id ? s.editingDraft : null));
  const isSummaryEdit = useChatStore((s) => s.editingMessageUuid === message.id && s.editingIsSummary);
  const editingNeedsFocus = useChatStore((s) => s.editingMessageUuid === message.id && s.editingNeedsFocus);
  const setEditingMessageUuid = useChatStore((s) => s.setEditingMessageUuid);
  const setEditingDraft = useChatStore((s) => s.setEditingDraft);
  const consumeEditingFocus = useChatStore((s) => s.consumeEditingFocus);

  const setIsEditing = useCallback((editing: boolean) => {
    setEditingMessageUuid(editing ? message.id : null);
  }, [message.id, setEditingMessageUuid]);

  const [failedImages, setFailedImages] = useState<Set<number>>(() => new Set());
  useEffect(() => { setFailedImages(new Set()); }, [message.id]);
  const isUser = message.type === 'user';
  const isBackgroundFlow = message.isBackgroundFlow === true;
  const formattedTime = formatRelativeTime(message.timestamp);
  const runnerReport = isUser ? parseRunnerWatchReport(message.content) : null;
  const [reportExpanded, setReportExpanded] = useState(false);

  const actionBar = (
    <MessageActionBar
      role={isUser ? 'user' : 'assistant'}
      content={message.content}
      disabled={isStreaming}
      onCopy={onCopy}
      onEdit={onEditSubmit ? () => setIsEditing(true) : undefined}
      isOptimistic={isOptimistic}
      onRewind={!isOptimistic && onRewind ? () => onRewind(getBaseUuid(message.id)) : undefined}
      isRewinding={isRewinding}
      onSummarize={
        !isOptimistic && onSummarize
          ? () => onSummarize(getBaseUuid(message.id))
          : undefined
      }
      isSummarizing={isSummarizing}
      onFork={
        !isUser && !isOptimistic && onFork
          ? () => onFork(message.id)
          : undefined
      }
      actionsLocked={actionsLocked}
    />
  );

  // A runner watch report folds to one line by default; the full report and the
  // usual message actions appear when it is opened.
  if (runnerReport && !isEditing) {
    const label = t('messageBubble.runnerWatchReport');
    const status = runnerReport.total === undefined
      ? undefined
      : t(runnerReport.complete ? 'messageBubble.runnerWatchReportComplete' : 'messageBubble.runnerWatchReportPartial', {
          settled: runnerReport.settled,
          total: runnerReport.total,
        });
    return (
      <div
        className="flex justify-end"
        role="listitem"
        aria-label={t('messageBubble.ariaLabel', { role: label, time: formattedTime })}
        data-testid="runner-watch-report"
      >
        <div className="max-w-[90%] md:max-w-[80%] min-w-0 rounded-lg border border-dashed border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-raised text-gray-600 dark:text-gray-300">
          <button
            type="button"
            onClick={() => setReportExpanded((v) => !v)}
            aria-expanded={reportExpanded}
            title={t('messageBubble.runnerWatchReportTitle')}
            className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-sm"
          >
            <ListChecks className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {label}
              {status && <span className={runnerReport.complete ? '' : 'text-amber-700 dark:text-amber-300'}>{` · ${status}`}</span>}
            </span>
            <span className="ml-auto shrink-0 pl-2 text-xs text-gray-500 dark:text-gray-400">{formattedTime}</span>
            <ChevronRight
              className={`w-4 h-4 shrink-0 transition-transform ${reportExpanded ? 'rotate-90' : ''}`}
              aria-hidden="true"
            />
          </button>
          {reportExpanded && (
            <div className="border-t border-dashed border-gray-300 dark:border-surface-line px-3 pb-2 pt-2">
              <p className="whitespace-pre-wrap break-words text-xs text-gray-700 dark:text-gray-200">{message.content}</p>
              <div className="flex justify-end mt-2">{actionBar}</div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`flex ${isEditing ? 'justify-stretch' : isUser ? 'justify-end' : 'justify-start'}`}
      role="listitem"
      aria-label={t('messageBubble.ariaLabel', { role: isUser ? t('messageBubble.userRole') : assistantName, time: formattedTime })}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div
        className={`relative group ${isEditing ? 'w-full' : 'max-w-[90%] md:max-w-[80%]'} ${
          isUser
            ? 'bg-blue-100 dark:bg-blue-600 text-gray-900 dark:text-white rounded-l-lg rounded-tr-lg'
            : isBackgroundFlow
              ? 'bg-teal-50/70 dark:bg-surface-teal text-gray-900 dark:text-white rounded-r-lg rounded-tl-lg border border-teal-300/70 dark:border-teal-900/70'
              : 'bg-gray-50 dark:bg-surface-raised text-gray-900 dark:text-white rounded-r-lg rounded-tl-lg border border-gray-300 dark:border-surface-line'
        } p-3 shadow-sm${isEditing ? ' ring-2 ring-blue-400 dark:ring-blue-500' : ''}`}
      >
        {/* Icon for assistant */}
        {!isUser && (
          <div className="flex items-center gap-2 mb-2 text-sm text-gray-500 dark:text-gray-300">
            <Bot className="w-4 h-4" aria-hidden="true" />
            <span>{assistantName}</span>
            {provisional && <ProvisionalBadge />}
            {isBackgroundFlow && (
              <span
                className="ml-1 rounded border border-teal-300 dark:border-teal-800 bg-teal-50 dark:bg-teal-900/30 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300"
                title={t('messageBubble.taskNotificationTitle')}
              >
                task-notification
              </span>
            )}
          </div>
        )}

        {/* Attached images (user messages only) — Story 27.2: URL-based rendering
            PDF attachments (Story BS-11): checked BEFORE the url condition — PDFs
            carry an empty url and must not fall into the image / fallback paths. */}
        {isUser && message.images && message.images.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-2">
            {message.images.map((img, idx) => {
              const chip = img.mimeType === 'application/pdf' || img.mimeType.startsWith('text/') ? (
                <div
                  key={`${message.id}-img-${idx}`}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-200 dark:bg-gray-600 rounded text-xs text-gray-700 dark:text-gray-200"
                  data-testid={img.mimeType === 'application/pdf' ? 'pdf-attachment-bubble' : 'text-attachment-bubble'}
                  aria-label={t(img.mimeType === 'application/pdf' ? 'messageBubble.pdf' : 'messageBubble.textFile', { index: idx + 1 })}
                >
                  <FileText size={14} aria-hidden="true" />
                  <span className="[overflow-wrap:anywhere]">{img.name || t(img.mimeType === 'application/pdf' ? 'messageBubble.pdf' : 'messageBubble.textFile', { index: idx + 1 })}</span>
                </div>
              ) : img.url && !failedImages.has(idx) ? (
                <img
                  key={`${message.id}-img-${idx}`}
                  src={img.thumbnailUrl ?? img.url}
                  alt={img.name || t('messageBubble.image', { index: idx + 1 })}
                  className="max-w-[200px] max-h-[150px] rounded object-cover cursor-pointer hover:opacity-90"
                  onClick={() => {
                    // The viewer steps through the pictures only — a PDF or text attachment
                    // beside them is a badge, not a page to show (RU-03.2.3 v2 #11).
                    const pictures = message.images!.filter((a) => a.mimeType !== 'application/pdf' && !a.mimeType.startsWith('text/'));
                    useImageViewerStore.getState().openImageViewerUrls(pictures, pictures.indexOf(img));
                  }}
                  onError={() => {
                    setFailedImages((prev) => new Set(prev).add(idx));
                  }}
                />
              ) : (
                <div
                  key={`${message.id}-img-${idx}`}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-200 dark:bg-gray-600 rounded text-xs text-gray-500 dark:text-gray-300"
                >
                  <span>{'\u{1F4CE}'}</span>
                  <span>{failedImages.has(idx) ? t('messageBubble.imageLoadFailed', 'image load failed') : t('messageBubble.imageAttached')}</span>
                </div>
              );
              // The engine dropped this attachment unread — the model answered
              // without it, so the chip says so (RU-08 v2 #28).
              return img.unreadableByEngine ? (
                <div key={`${message.id}-img-${idx}`} className="flex flex-col items-start gap-1" data-testid="image-unreadable-by-engine">
                  {chip}
                  <span className="text-[11px] text-amber-700 dark:text-amber-300">{t('messageBubble.imageUnreadableByCodex')}</span>
                </div>
              ) : chip;
            })}
          </div>
        )}

        {/* Message content - plain text for user, markdown for assistant */}
        {isUser && isEditing ? (
          <MessageEditForm
            initialText={editingDraft ?? message.content}
            isSummaryEdit={isSummaryEdit}
            autoFocus={editingNeedsFocus}
            onFocused={consumeEditingFocus}
            onTextChange={setEditingDraft}
            submitDisabled={isStreaming}
            onSubmit={(newText) => {
              onEditSubmit?.({
                messageUuid: getBaseUuid(message.id),
                parentId: message.parentId,
                newText,
              });
              setIsEditing(false);
            }}
            onCancel={() => {
              setIsEditing(false);
            }}
          />
        ) : isUser ? (
          <p className="whitespace-pre-wrap break-words">{message.content}</p>
        ) : (
          message.content && <MarkdownRenderer content={message.content} isStreaming={isStreaming} />
        )}

        {/* Timestamp */}
        <div
          className={`mt-1 text-xs transition-opacity duration-200 ${
            isUser ? 'text-gray-600 dark:text-blue-200' : 'text-gray-500 dark:text-gray-400'
          } ${timestampMode === 'hover' ? (isHovered ? 'opacity-100' : 'opacity-0') : 'opacity-100'}`}
        >
          {formattedTime}
        </div>

        {/* Bottom bar: branch pagination (left) + action bar (right) */}
        <div className="flex items-center justify-between mt-2.5">
          <div>
            {isUser && branchInfo && onNavigateBranch && (
              <BranchPagination
                messageId={message.id}
                total={branchInfo.total}
                current={branchInfo.current}
                onNavigate={onNavigateBranch}
                disabled={isBranchNavigationDisabled}
              />
            )}
          </div>
          {actionBar}
        </div>
      </div>
    </div>
  );
}

/** Story 57.4: memoized — a history row re-renders only when its own props change. */
export const MessageBubble = memo(MessageBubbleImpl);
