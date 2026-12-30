/**
 * BoardCard - Board item card with type badge and progress bar
 * [Source: Story 21.2 - Task 6, Story 21.3 - Task 2]
 */

import { useTranslation } from 'react-i18next';
import type { BoardItem } from '@hammoc/shared';
import { CardContextMenu } from './CardContextMenu';
import { WEAVEDOC_KIND_BADGE, resolveBadge } from './constants';
import type { IssueLinkStatus } from '../../utils/grovespecIssueLink';

/** Linked-node chips shown on a card before collapsing into "+N". */
const MAX_LINK_CHIPS = 3;

export interface CardActionCallbacks {
  onQuickFix?: (item: BoardItem) => void;
  onPromote?: (item: BoardItem, targetType: 'story' | 'epic') => void;
  onEdit?: (item: BoardItem) => void;
  onClose?: (item: BoardItem) => void;
  onReopen?: (item: BoardItem) => void;
  onDelete?: (item: BoardItem) => void;
  onWorkflowAction?: (item: BoardItem) => void;
  onValidateAndFixAction?: (item: BoardItem) => void;
  onValidateOnlyAction?: (item: BoardItem) => void;
  onViewEpicStories?: (item: BoardItem) => void;
  onCreateNextStory?: (item: BoardItem) => void;
  onRequestQAReview?: (item: BoardItem) => void;
  onIssueStatusChange?: (item: BoardItem, status: string) => void;
  onCommitAndComplete?: (item: BoardItem) => void;
  /** GroveSpec projects only — open the link-and-route session (Story BS-42). */
  onGrovespecIssue?: (item: BoardItem) => void;
  /** Linked GroveSpec node state for an issue; undefined when it has no links. */
  getGrovespecLinks?: (item: BoardItem) => IssueLinkStatus | undefined;
  /** A WeaveDoc card's menu — open the ledger file the item lives in (Story BS-57). */
  onOpenWeavedocLedger?: (item: BoardItem) => void;
  onCardClick?: (item: BoardItem) => void;
}

interface BoardCardProps extends CardActionCallbacks {
  item: BoardItem;
}

const TYPE_BADGE: Record<string, { label: string; className: string }> = {
  issue: {
    label: '[I]',
    className: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400',
  },
  story: {
    label: '[S]',
    className: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400',
  },
  epic: {
    label: '[E]',
    className: 'bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-400',
  },
  // GroveSpec 1.0 work packages and their works (Story BS-55) — the epic and story colors.
  package: {
    label: '[P]',
    className: 'bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-400',
  },
  work: {
    label: '[W]',
    className: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400',
  },
};


const SEVERITY_BADGE: Record<string, string> = {
  critical: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-400',
  medium: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400',
  low: 'bg-gray-100 text-gray-800 dark:bg-surface-subtle dark:text-gray-200',
};

export function BoardCard({
  item,
  onQuickFix,
  onPromote,
  onEdit,
  onClose,
  onReopen,
  onDelete,
  onWorkflowAction,
  onValidateAndFixAction,
  onValidateOnlyAction,
  onViewEpicStories,
  onCreateNextStory,
  onRequestQAReview,
  onIssueStatusChange,
  onCommitAndComplete,
  onGrovespecIssue,
  getGrovespecLinks,
  onOpenWeavedocLedger,
  onCardClick,
}: BoardCardProps) {
  const { t } = useTranslation('board');
  const weavedoc = item.type === 'weavedoc' ? item.weavedoc : undefined;
  const typeBadge = weavedoc ? WEAVEDOC_KIND_BADGE[weavedoc.kind] : TYPE_BADGE[item.type];
  const badge = resolveBadge(item);
  const linkStatus = item.type === 'issue' ? getGrovespecLinks?.(item) : undefined;
  const linkIds = item.linkedGrovespecNodes ?? [];
  const isClickable =
    item.type === 'issue' ||
    item.type === 'epic' ||
    item.type === 'package' ||
    item.type === 'weavedoc' ||
    ((item.type === 'story' || item.type === 'work') && !!item.filePath);

  return (
    <div
      className={`p-3 min-w-0 bg-white dark:bg-surface-raised border border-gray-300 dark:border-surface-line rounded-lg shadow-sm relative ${
        isClickable
          ? 'cursor-pointer hover:border-blue-400 dark:hover:border-blue-500 hover:shadow-md transition-all'
          : 'cursor-default'
      }`}
      onClick={isClickable ? () => onCardClick?.(item) : undefined}
    >
      {/* Header: type badge + title + context menu */}
      <div className="flex items-start gap-2">
        {typeBadge && (
          <span
            className={`text-xs font-mono font-semibold px-1.5 py-0.5 rounded flex-shrink-0 ${typeBadge.className}`}
          >
            {typeBadge.label}
          </span>
        )}
        <span className="text-sm font-medium text-gray-900 dark:text-white leading-tight flex-1 min-w-0">
          {(item.type === 'story' || item.type === 'epic') && (
            <span className="text-gray-500 dark:text-gray-300 mr-1.5 font-mono">
              {item.type === 'epic'
                ? `Epic ${item.epicNumber ?? item.id.replace(/^epic-/, '')}`
                : item.id.replace(/^story-/, '')}
            </span>
          )}
          {(item.type === 'package' || item.type === 'work') && (
            <span className="text-gray-500 dark:text-gray-300 mr-1.5 font-mono">{item.id}</span>
          )}
          {weavedoc?.conflict && (
            <span className="text-gray-500 dark:text-gray-300 mr-1.5 font-mono">{weavedoc.conflict.id}</span>
          )}
          {item.type === 'issue' && /^ISSUE-\d+$/.test(item.id) && (
            <span className="text-gray-500 dark:text-gray-300 mr-1.5 font-mono">
              #{item.id.replace(/^ISSUE-/, '')}
            </span>
          )}
          {item.type === 'epic' && /^Epic\s+\d+$/.test(item.title)
            ? null
            : <span>{item.title}</span>}
        </span>
        <CardContextMenu
          item={item}
          onQuickFix={onQuickFix}
          onPromote={onPromote}
          onEdit={onEdit}
          onClose={onClose}
          onReopen={onReopen}
          onDelete={onDelete}
          onWorkflowAction={onWorkflowAction}
          onValidateAndFixAction={onValidateAndFixAction}
          onValidateOnlyAction={onValidateOnlyAction}
          onViewEpicStories={onViewEpicStories}
          onCreateNextStory={onCreateNextStory}
          onRequestQAReview={onRequestQAReview}
          onIssueStatusChange={onIssueStatusChange}
          onCommitAndComplete={onCommitAndComplete}
          onGrovespecIssue={onGrovespecIssue}
          onOpenWeavedocItem={onCardClick}
          onOpenWeavedocLedger={onOpenWeavedocLedger}
          linkStatus={linkStatus}
        />
      </div>

      {/* Issue: description preview + severity */}
      {item.type === 'issue' && (
        <div className="mt-2 space-y-1.5">
          {item.description && (
            <p className="text-xs text-gray-500 dark:text-gray-300 truncate">
              {item.description}
            </p>
          )}
          <div className="flex items-center gap-1.5">
            {item.severity && (
              <span
                className={`text-xs px-1.5 py-0.5 rounded ${SEVERITY_BADGE[item.severity]}`}
              >
                {item.severity}
              </span>
            )}
            {item.issueType && (
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {item.issueType}
              </span>
            )}
          </div>
          {linkIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-1" data-testid="grovespec-link-chips">
              {linkIds.slice(0, MAX_LINK_CHIPS).map((id) => (
                <span
                  key={id}
                  className="max-w-full truncate text-xs font-mono px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300"
                >
                  {id}
                </span>
              ))}
              {linkIds.length > MAX_LINK_CHIPS && (
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {t('issue.grovespecLinks.more', { count: linkIds.length - MAX_LINK_CHIPS })}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* WeaveDoc: who may rule on a queue entry · a gap's kind, a weak signal marked (Story BS-57) */}
      {weavedoc && (weavedoc.ownership || weavedoc.gapKind || weavedoc.gapConf === 'low') && (
        <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-300" data-testid="weavedoc-card-detail">
          {[
            weavedoc.ownership && t(`weavedoc.ownership.${weavedoc.ownership}`),
            weavedoc.gapKind,
            weavedoc.gapConf === 'low' && t('weavedoc.weakSignal'),
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}

      {/* Story: epic number */}
      {item.type === 'story' && item.epicNumber != null && (
        <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-300">
          Epic #{item.epicNumber}
        </p>
      )}

      {/* Epic: story progress bar · package: its works done */}
      {(item.type === 'epic' || item.type === 'package') && item.storyProgress && (
        <div className="mt-2">
          <div className="flex items-center gap-2">
            <div className="flex-1 h-1.5 bg-gray-200 dark:bg-surface-subtle rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-500 rounded-full transition-all"
                style={{
                  width: item.storyProgress.total > 0
                    ? `${(item.storyProgress.done / item.storyProgress.total) * 100}%`
                    : '0%',
                }}
              />
            </div>
            <span className="text-xs text-gray-500 dark:text-gray-300 whitespace-nowrap">
              {item.storyProgress.done}/{item.storyProgress.total}
            </span>
          </div>
        </div>
      )}

      {/* Resolved badge */}
      <div className="mt-2 flex items-center gap-1.5">
        <span
          className={`max-w-full truncate text-xs px-1.5 py-0.5 rounded-full ${badge.colorClass}`}
          title={item.status}
        >
          {badge.label}
        </span>
        {badge.id === 'in-progress' && linkStatus?.complete && (
          <span className="max-w-full truncate text-xs px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
            {t('issue.grovespecLinks.complete')}
          </span>
        )}
      </div>
    </div>
  );
}
