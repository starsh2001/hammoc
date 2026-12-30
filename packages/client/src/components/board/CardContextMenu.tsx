/**
 * CardContextMenu - Context menu for board card actions
 * [Source: Story 21.3 - Task 1]
 */

import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { createPortal } from 'react-dom';
import { MoreVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BoardCardActionId, BoardItem } from '@hammoc/shared';
import { boardCardActionsFor } from '@hammoc/shared';
import { resolveBadge, workflowCardAction } from './constants';
import type { IssueLinkStatus } from '../../utils/grovespecIssueLink';

/**
 * The menu carries no engine of its own: every session-starting action runs on
 * the engine picked in the board's run-engine selector (Story BS-36), and with
 * the selector on Default the server resolves its default-engine chain.
 */
export interface CardContextMenuProps {
  item: BoardItem;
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
  /** GroveSpec projects only (Story BS-42). */
  onGrovespecIssue?: (item: BoardItem) => void;
  /** A WeaveDoc card: open its processing dialog · its ledger file (Story BS-57). */
  onOpenWeavedocItem?: (item: BoardItem) => void;
  onOpenWeavedocLedger?: (item: BoardItem) => void;
  /** Linked GroveSpec node state — `complete` unlocks the manual "Complete Issue". */
  linkStatus?: IssueLinkStatus;
  onMenuClose?: () => void;
}

/** Space between the button and the menu, and the menu's minimum distance to the viewport edge. */
const MENU_GAP = 4;
const MENU_MARGIN = 8;

interface MenuItem {
  label: string;
  action: () => void;
  disabled?: boolean;
  title?: string;
}

// Screen labels of the shared card actions (Story 61.3) — issue and story menus name some
// actions differently.
const ISSUE_ACTION_LABELS: Partial<Record<BoardCardActionId, string>> = {
  'quick-fix': 'issue.quickFix',
  'grovespec-work': 'issue.grovespecWork',
  'promote-to-story': 'issue.promoteToStory',
  'promote-to-epic': 'issue.promoteToEpic',
  'resume-dev': 'issue.resumeDev',
  'commit-and-done': 'issue.commitAndMarkDone',
};
const STORY_ACTION_LABELS: Partial<Record<BoardCardActionId, string>> = {
  'validate-and-fix': 'workflow.validateAndFixStory',
  'validate-only': 'workflow.validateStoryOnly',
  'start-dev': 'workflow.startDevelopment',
  'resume-dev': 'workflow.resumeDevelopment',
  'commit-and-done': 'workflow.commitAndCompleteStory',
  'mark-done': 'workflow.completeStory',
  'apply-qa-fixes': 'workflow.applyQAFix',
  'qa-review': 'workflow.reviewStory',
};
const EPIC_ACTION_LABELS: Partial<Record<BoardCardActionId, string>> = {
  'create-next-story': 'epic.createNextStory',
};
const DISABLED_TITLES: Partial<Record<BoardCardActionId, string>> = {
  'promote-to-story': 'issue.alreadyPromotedToStory',
  'promote-to-epic': 'issue.alreadyPromotedToEpic',
};

export function CardContextMenu({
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
  onOpenWeavedocItem,
  onOpenWeavedocLedger,
  linkStatus,
  onMenuClose,
}: CardContextMenuProps) {
  const { t } = useTranslation('board');
  const [isOpen, setIsOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(-1);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const menuItems: MenuItem[] = [];
  const badge = resolveBadge(item);

  // The session-starting items come from the shared card actions (Story 61.3) — same order,
  // same conditions as the board tools. The board page passes onPromote only on BMad boards and
  // onGrovespecIssue only on GroveSpec boards, so those callbacks carry the methodology here.
  const methodology = onPromote ? 'bmad' : onGrovespecIssue ? 'grovespec' : undefined;
  const cardActions = boardCardActionsFor(item, { methodology });
  const workflowActionId = workflowCardAction(cardActions);
  const callbackFor = (id: BoardCardActionId): (() => void) | undefined => {
    const isWorkflow = id === workflowActionId;
    switch (id) {
      case 'quick-fix':
        return onQuickFix && (() => onQuickFix(item));
      case 'grovespec-work':
        return onGrovespecIssue && (() => onGrovespecIssue(item));
      case 'promote-to-story':
        return onPromote && (() => onPromote(item, 'story'));
      case 'promote-to-epic':
        return onPromote && (() => onPromote(item, 'epic'));
      case 'commit-and-done':
        return onCommitAndComplete && (() => onCommitAndComplete(item));
      case 'validate-and-fix':
        return onValidateAndFixAction && (() => onValidateAndFixAction(item));
      case 'validate-only': {
        const validateOnly = onValidateOnlyAction ?? (isWorkflow ? onWorkflowAction : undefined);
        return validateOnly && (() => validateOnly(item));
      }
      case 'create-next-story':
        return onCreateNextStory && (() => onCreateNextStory(item));
      default:
        if (isWorkflow) return onWorkflowAction && (() => onWorkflowAction(item));
        // A QA review that is not the card's workflow step is a re-request.
        if (id === 'qa-review') return onRequestQAReview && (() => onRequestQAReview(item));
        return undefined;
    }
  };
  const labels =
    item.type === 'issue' ? ISSUE_ACTION_LABELS : item.type === 'story' ? STORY_ACTION_LABELS : EPIC_ACTION_LABELS;
  const pushCardActions = () => {
    for (const a of cardActions) {
      const run = callbackFor(a.id);
      if (!run) continue;
      const label =
        a.id === 'qa-review' && (badge.id === 'qa-passed' || badge.id === 'qa-waived')
          ? 'workflow.requestQAReview'
          : labels[a.id];
      if (!label) continue;
      const blockedTitle = DISABLED_TITLES[a.id];
      menuItems.push({
        label: t(label),
        action: run,
        ...(a.enabled ? {} : { disabled: true, title: blockedTitle ? t(blockedTitle) : a.reason }),
      });
    }
  };

  if (item.type === 'issue') {
    if (badge.id === 'open') {
      pushCardActions();
      if (onEdit) {
        menuItems.push({ label: t('common:button.edit'), action: () => onEdit(item) });
      }
      if (onClose) {
        menuItems.push({ label: t('common:button.close'), action: () => onClose(item) });
      }
    } else if (badge.id === 'in-progress') {
      pushCardActions();
      // Linked nodes all done with no open recheck → the user may close the issue.
      // Never automatic (Story BS-42 AC 12).
      if (linkStatus?.complete && onIssueStatusChange) {
        menuItems.push({ label: t('issue.markDone'), action: () => onIssueStatusChange(item, 'Done') });
      }
    } else if (badge.id === 'ready-for-done' && onIssueStatusChange) {
      // Ready for Done → commit & done, then plain done
      pushCardActions();
      menuItems.push({ label: t('issue.markDone'), action: () => onIssueStatusChange(item, 'Done') });
    } else if ((badge.id === 'closed' || badge.id === 'done' || badge.id === 'promoted') && onReopen) {
      menuItems.push({ label: t('issue.reopen'), action: () => onReopen(item) });
    }
    if (onDelete) {
      menuItems.push({
        label: t('common:button.delete'),
        action: () => onDelete(item),
      });
    }
  } else if (item.type === 'story') {
    pushCardActions();
  } else if (item.type === 'epic') {
    if (onViewEpicStories) {
      menuItems.push({ label: t('epic.viewSubStories'), action: () => onViewEpicStories(item) });
    }
    pushCardActions();
  } else if (item.type === 'weavedoc') {
    // No card action: a ruling needs its argument, which the processing dialog takes (Story BS-57).
    if (onOpenWeavedocItem) menuItems.push({ label: t('weavedoc.openDialog'), action: () => onOpenWeavedocItem(item) });
    if (onOpenWeavedocLedger) menuItems.push({ label: t('weavedoc.openLedger'), action: () => onOpenWeavedocLedger(item) });
  }

  const closeMenu = useCallback(() => {
    setIsOpen(false);
    setFocusIndex(-1);
    onMenuClose?.();
  }, [onMenuClose]);

  // Place the menu once it is rendered (hidden) and measurable: below the
  // button when it fits, else above when there is more room there; on the
  // side it lands it is height-capped to the viewport and scrolls inside, so
  // every item stays reachable even for a card at the bottom of the screen.
  useLayoutEffect(() => {
    if (!isOpen) {
      setMenuPos(null);
      return;
    }
    if (!buttonRef.current || !menuRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const menuWidth = 192; // w-48 = 12rem = 192px
    let left = rect.right - menuWidth;
    if (left < 0) left = rect.left;
    const height = menuRef.current.scrollHeight;
    const roomBelow = Math.max(0, window.innerHeight - rect.bottom - MENU_GAP - MENU_MARGIN);
    const roomAbove = Math.max(0, rect.top - MENU_GAP - MENU_MARGIN);
    if (height <= roomBelow || roomBelow >= roomAbove) {
      setMenuPos({ top: rect.bottom + MENU_GAP, left, maxHeight: roomBelow });
    } else {
      setMenuPos({ top: rect.top - MENU_GAP - Math.min(height, roomAbove), left, maxHeight: roomAbove });
    }
  }, [isOpen]);

  // Outside click to close
  useEffect(() => {
    if (!isOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current && !containerRef.current.contains(target) &&
        menuRef.current && !menuRef.current.contains(target)
      ) {
        closeMenu();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [isOpen, closeMenu]);

  useOverlayEscape(isOpen, closeMenu);

  // Keyboard navigation
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const enabledItems = menuItems.filter((mi) => !mi.disabled);
      const enabledIndices = menuItems
        .map((mi, i) => (!mi.disabled ? i : -1))
        .filter((i) => i !== -1);

      switch (e.key) {
        case 'ArrowDown': {
          e.preventDefault();
          if (enabledItems.length === 0) break;
          const currentEnabledIdx = enabledIndices.indexOf(focusIndex);
          const nextIdx =
            currentEnabledIdx < 0 || currentEnabledIdx >= enabledIndices.length - 1
              ? enabledIndices[0]
              : enabledIndices[currentEnabledIdx + 1];
          setFocusIndex(nextIdx);
          break;
        }
        case 'ArrowUp': {
          e.preventDefault();
          if (enabledItems.length === 0) break;
          const currentEnabledIdx = enabledIndices.indexOf(focusIndex);
          const prevIdx =
            currentEnabledIdx <= 0
              ? enabledIndices[enabledIndices.length - 1]
              : enabledIndices[currentEnabledIdx - 1];
          setFocusIndex(prevIdx);
          break;
        }
        case 'Enter': {
          e.preventDefault();
          if (focusIndex >= 0 && focusIndex < menuItems.length && !menuItems[focusIndex].disabled) {
            menuItems[focusIndex].action();
            closeMenu();
          }
          break;
        }
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, focusIndex, closeMenu]);

  // No actions available — hide menu button
  if (menuItems.length === 0) return null;

  return (
    <div ref={containerRef}>
      <button
        ref={buttonRef}
        onClick={(e) => {
          e.stopPropagation();
          setIsOpen((prev) => !prev);
          setFocusIndex(-1);
        }}
        className="p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded transition-colors"
        aria-label={t('card.menu')}
        aria-haspopup="true"
        aria-expanded={isOpen}
      >
        <MoreVertical className="w-4 h-4" />
      </button>

      {isOpen && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={
            menuPos
              ? { position: 'fixed', top: menuPos.top, left: menuPos.left, maxHeight: menuPos.maxHeight, overflowY: 'auto' }
              : { position: 'fixed', top: 0, left: 0, visibility: 'hidden' }
          }
          className="w-48 bg-white dark:bg-surface-raised border border-gray-300 dark:border-surface-line rounded-lg shadow-lg z-50 py-1"
        >
          {menuItems.map((mi, idx) => (
            <button
              key={mi.label}
              role="menuitem"
              disabled={mi.disabled}
              title={mi.title}
              className={`w-full text-left px-4 py-2 text-sm transition-colors ${
                mi.disabled
                  ? 'text-gray-500 dark:text-gray-400 cursor-not-allowed'
                  : idx === focusIndex
                    ? 'bg-gray-100 dark:bg-surface-subtle text-gray-900 dark:text-white'
                    : 'text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle'
              }`}
              onClick={(e) => {
                e.stopPropagation();
                if (!mi.disabled) {
                  mi.action();
                  closeMenu();
                }
              }}
              onMouseEnter={() => setFocusIndex(idx)}
            >
              {mi.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
