/**
 * MessageBubble - Component for displaying user/assistant messages
 * [Source: Story 3.5 - Task 6, Story 4.3 - Task 1, Story 4.4 - Task 4, Story 25.1 - Task 3]
 */

import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { HistoryMessage } from '@hammoc/shared';
import { formatRelativeTime } from '../utils/formatters';
import { Bot, FileText } from 'lucide-react';
import { MarkdownRenderer } from './MarkdownRenderer';
import { MessageActionBar } from './MessageActionBar';
import { MessageEditForm } from './MessageEditForm';
import { BranchPagination } from './BranchPagination';
import { getBaseUuid } from '../utils/messageTree';
import { useChatStore } from '../stores/chatStore';
import { useImageViewerStore } from '../stores/imageViewerStore';
import { ProvisionalBadge } from './ProvisionalBadge';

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
  /** Summary result to auto-open edit form */
  summaryResult?: { messageUuid: string; summary: string } | null;
  /** Clear summary result after consuming it */
  onClearSummaryResult?: () => void;
  /** Callback when user clicks fork button (assistant messages only) */
  onFork?: (assistantMessageId: string) => void;
  /** When true, edit/rewind/summarize buttons are disabled (but still visible) */
  actionsLocked?: boolean;
  /** Story 37.11/37.12: a CLI screen-scrape live estimate (streaming text card) — shows a "preview"
   *  chip beside the "Claude" header. Undefined/false for history + user messages (no chip). */
  provisional?: boolean;
}

export function MessageBubble({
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
  summaryResult,
  onClearSummaryResult,
  onFork,
  actionsLocked = false,
  provisional = false,
}: MessageBubbleProps) {
  const { t } = useTranslation('chat');
  const isOptimistic = (message as HistoryMessage & { _optimistic?: boolean })._optimistic === true;
  const [isHovered, setIsHovered] = useState(false);
  const [isEditing, setIsEditingLocal] = useState(false);
  const [summaryText, setSummaryText] = useState<string | null>(null);
  const [isSummaryEdit, setIsSummaryEdit] = useState(false);
  const setEditingMessageUuid = useChatStore((s) => s.setEditingMessageUuid);

  const setIsEditing = useCallback((editing: boolean) => {
    setIsEditingLocal(editing);
    setEditingMessageUuid(editing ? message.id : null);
  }, [message.id, setEditingMessageUuid]);

  // Auto-open edit form when summary result arrives for this message
  useEffect(() => {
    if (summaryResult && summaryResult.messageUuid === getBaseUuid(message.id)) {
      setSummaryText(summaryResult.summary);
      setIsEditing(true);
      setIsSummaryEdit(true);
      onClearSummaryResult?.();
    }
  }, [summaryResult, message.id, onClearSummaryResult]);

  const [failedImages, setFailedImages] = useState<Set<number>>(() => new Set());
  useEffect(() => { setFailedImages(new Set()); }, [message.id]);
  const isUser = message.type === 'user';
  const isBackgroundFlow = message.isBackgroundFlow === true;
  const formattedTime = formatRelativeTime(message.timestamp);

  return (
    <div
      className={`flex ${isEditing ? 'justify-stretch' : isUser ? 'justify-end' : 'justify-start'}`}
      role="listitem"
      aria-label={t('messageBubble.ariaLabel', { role: t(isUser ? 'messageBubble.userRole' : 'messageBubble.assistantRole'), time: formattedTime })}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div
        className={`relative group ${isEditing ? 'w-full' : 'max-w-[90%] md:max-w-[80%]'} ${
          isUser
            ? 'bg-blue-100 dark:bg-blue-600 text-gray-900 dark:text-white rounded-l-lg rounded-tr-lg'
            : isBackgroundFlow
              ? 'bg-teal-50/70 dark:bg-[#22333a] text-gray-900 dark:text-white rounded-r-lg rounded-tl-lg border border-teal-300/70 dark:border-teal-900/70'
              : 'bg-gray-50 dark:bg-[#263240] text-gray-900 dark:text-white rounded-r-lg rounded-tl-lg border border-gray-300 dark:border-[#3a4d5e]'
        } p-3 shadow-sm${isEditing ? ' ring-2 ring-blue-400 dark:ring-blue-500' : ''}`}
      >
        {/* Icon for assistant */}
        {!isUser && (
          <div className="flex items-center gap-2 mb-2 text-sm text-gray-500 dark:text-gray-300">
            <Bot className="w-4 h-4" aria-hidden="true" />
            <span>{t('messageBubble.assistantName')}</span>
            {provisional && <ProvisionalBadge />}
            {isBackgroundFlow && (
              <span
                className="ml-1 rounded border border-teal-300 dark:border-teal-800 bg-teal-50 dark:bg-teal-900/30 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300"
                title="Reply to an SDK-injected <task-notification> message (e.g. Bash run_in_background result)"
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
            {message.images.map((img, idx) =>
              img.mimeType === 'application/pdf' ? (
                <div
                  key={`${message.id}-img-${idx}`}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-200 dark:bg-gray-600 rounded text-xs text-gray-700 dark:text-gray-200"
                  data-testid="pdf-attachment-bubble"
                  aria-label={t('messageBubble.pdf', { index: idx + 1 })}
                >
                  <FileText size={14} aria-hidden="true" />
                  <span className="break-all">{img.name || t('messageBubble.pdf', { index: idx + 1 })}</span>
                </div>
              ) : img.url && !failedImages.has(idx) ? (
                <img
                  key={`${message.id}-img-${idx}`}
                  src={img.thumbnailUrl ?? img.url}
                  alt={img.name || t('messageBubble.image', { index: idx + 1 })}
                  className="max-w-[200px] max-h-[150px] rounded object-cover cursor-pointer hover:opacity-90"
                  onClick={() => useImageViewerStore.getState().openImageViewerUrls(message.images!, idx)}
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
              )
            )}
          </div>
        )}

        {/* Message content - plain text for user, markdown for assistant */}
        {isUser && isEditing ? (
          <MessageEditForm
            initialText={summaryText ?? message.content}
            isSummaryEdit={isSummaryEdit}
            onSubmit={(newText) => {
              onEditSubmit?.({
                messageUuid: getBaseUuid(message.id),
                parentId: message.parentId,
                newText,
              });
              setIsEditing(false);
              setSummaryText(null);
              setIsSummaryEdit(false);
            }}
            onCancel={() => {
              setIsEditing(false);
              setSummaryText(null);
              setIsSummaryEdit(false);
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
        </div>
      </div>
    </div>
  );
}
