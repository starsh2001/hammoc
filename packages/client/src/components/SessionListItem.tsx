/**
 * SessionListItem - Session list item component
 * [Source: Story 3.4 - Task 3]
 */

import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { MessageSquare, MoreVertical, Trash2, Pencil, X, Download, Tag, Pin, PinOff, Activity, Unplug, ListOrdered } from 'lucide-react';
import type { SessionListItem as SessionListItemType } from '@hammoc/shared';
import { formatRelativeTime } from '../utils/formatters';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { sessionDeleteBlock } from '../stores/sessionStore';
import { visibleBounds } from '../utils/visibleBounds';

// Space between the ⋮ button and its menu, the space kept free at the window's
// edges, and the menu's width (w-36).
const MENU_GAP = 4;
const MENU_MARGIN = 8;
const MENU_WIDTH = 144;

type MenuPlacement = {
  side: 'down' | 'up' | 'shifted';
  top: number;
  left: number;
  /** Only when the menu is taller than the window itself. */
  maxHeight?: number;
};

interface SessionListItemProps {
  session: SessionListItemType;
  onClick: (sessionId: string) => void;
  onDelete?: (sessionId: string) => void;
  onRename?: (sessionId: string, name: string | null) => void;
  onExport?: (sessionId: string) => void;
  onPin?: (sessionId: string, pinned: boolean) => void;
  /** Force other connected devices out of this session (shown while waiting) */
  onKickViewers?: (sessionId: string) => void;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (sessionId: string) => void;
  /** Agent info for this session */
  agentInfo?: { name: string; icon?: string } | null;
  /** Controlled inline edit mode */
  isEditing?: boolean;
  onEditStart?: (sessionId: string) => void;
  onEditEnd?: () => void;
  /** BS-34: rendered under a group card — a smaller card, and the runner badge
   * drops the instance name the group card already shows (icon only, marking
   * the sessions the instance holds right now). */
  nested?: boolean;
  /** Controlled ⋮ menu: the list holds which session's menu is open, so the
   * menu survives the card being re-created when it moves to another section
   * (RU-09.2.1 v2 #38). Left out, the card keeps the state itself. */
  menuOpen?: boolean;
  onMenuOpenChange?: (sessionId: string, open: boolean) => void;
}

type MenuItemKey = 'pin' | 'rename' | 'removeName' | 'export' | 'kick' | 'delete';

// A card that leaves with its menu open hands the menu on to the card drawn for
// the same session in the same commit (a section move re-creates it): where
// focus was, so the new card keeps it in the menu instead of on the ⋮ that is
// going away. Cleared once that commit is over.
let menuHandoff: { sessionId: string; focusInMenu: boolean; item: MenuItemKey | null } | null = null;

export function SessionListItem({ session, onClick, onDelete, onRename, onExport, onPin, onKickViewers, selectionMode, selected, onToggleSelect, agentInfo, isEditing, onEditStart, onEditEnd, nested, menuOpen: menuOpenProp, onMenuOpenChange }: SessionListItemProps) {
  const { t } = useTranslation('chat');
  // Engine identity is fixed at session birth; absent provider = legacy claude session.
  const isCodexSession = session.provider === 'codex';
  const engineName = isCodexSession ? 'Codex' : 'Claude';
  // Primary row title: the user-assigned name outranks the auto first-prompt snippet.
  const displayTitle = session.name || session.firstPrompt || t('sessionListItem.emptySession');
  const [localMenuOpen, setLocalMenuOpen] = useState(false);
  const menuControlled = menuOpenProp !== undefined;
  const menuOpen = menuControlled ? menuOpenProp : localMenuOpen;
  const sessionId = session.sessionId;
  const setMenuOpen = useCallback((open: boolean) => {
    if (menuControlled) onMenuOpenChange?.(sessionId, open);
    else setLocalMenuOpen(open);
  }, [menuControlled, onMenuOpenChange, sessionId]);
  // The open state of the latest render — read when the card goes away, to
  // tell a card leaving with its menu still open from a menu being closed.
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuListRef = useRef<HTMLDivElement>(null);
  // Where the open menu sits — measured once it is rendered (hidden until then).
  const [menuPlacement, setMenuPlacement] = useState<MenuPlacement | null>(null);
  // Kebab menu - hidden in selection mode
  const hasMenu = Boolean(onDelete || onRename || onExport || onPin) && !selectionMode;
  // RU-09.1.2 v2 #46: a row waiting for an answer offers its delete ("stop and delete?").
  const deleteBlock = sessionDeleteBlock(session);
  const deleteTitle = deleteBlock === 'runnerHeld'
    ? t('sessionListItem.deleteDisabledRunnerHeld')
    : deleteBlock === 'generating'
      ? t('sessionListItem.deleteDisabledStreaming')
      : session.isStreaming && session.isAwaitingAnswer
        ? t('sessionListItem.deleteAwaitingHint')
        : undefined;
  const [editValue, setEditValue] = useState(session.name || '');
  const editInputRef = useRef<HTMLInputElement>(null);
  const activatorRef = useRef<HTMLDivElement>(null);

  const handleClick = () => {
    if (selectionMode) {
      onToggleSelect?.(session.sessionId);
      return;
    }
    if (!menuOpen) {
      onClick(session.sessionId);
    }
  };

  const handleMenuToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(!menuOpen);
  };

  const handleDeleteClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onDelete?.(session.sessionId);
  };

  const handleRenameClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    setEditValue(session.name || '');
    onEditStart?.(session.sessionId);
  };

  const handleRemoveNameClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onRename?.(session.sessionId, null);
  };

  const handleExportClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onExport?.(session.sessionId);
  };

  const handlePinClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onPin?.(session.sessionId, !session.pinned);
  };

  const handleKickViewersClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onKickViewers?.(session.sessionId);
  };

  const handleEditSubmit = () => {
    const trimmed = editValue.trim();
    onRename?.(session.sessionId, trimmed || null);
    onEditEnd?.();
  };

  const handleEditCancel = () => {
    onEditEnd?.();
  };

  // Focus input when entering edit mode
  useEffect(() => {
    if (isEditing && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [isEditing]);

  // Close menu on outside click — the menu itself lives on the body layer, so
  // it counts as inside along with the ⋮ wrapper.
  const handleOutsideClick = useCallback((e: MouseEvent) => {
    const target = e.target as Node;
    if (menuRef.current?.contains(target) || menuListRef.current?.contains(target)) return;
    setMenuOpen(false);
  }, [setMenuOpen]);

  useEffect(() => {
    if (menuOpen) {
      document.addEventListener('mousedown', handleOutsideClick);
      return () => document.removeEventListener('mousedown', handleOutsideClick);
    }
  }, [menuOpen, handleOutsideClick]);

  // Escape closes the menu through the shared overlay stack (role="menu").
  const closeMenu = useCallback(() => setMenuOpen(false), [setMenuOpen]);
  useOverlayEscape(menuOpen && hasMenu, closeMenu);

  // The menu is drawn on a window-fixed layer on the body, not inside the card:
  // an absolute menu could not paint past the list's scroll box, so on a short
  // screen it was height-capped there and hid "Delete" behind an inner scroll
  // (RU-09.2.1 v2 #29). Measured against the window: open below the button when
  // it fits, else above when it fits, else pushed into the window over the
  // button. Only a menu taller than the window itself scrolls inside.
  //
  // A fixed menu does not move with its ⋮, and the list moves cards without the
  // user (a turn starts or ends and the card changes section, another card
  // jumps to the top, a badge changes a card's height). So the menu is placed
  // again whenever the button or the menu's own height has changed since it
  // was last placed — it stays beside its own card, never beside whichever
  // card moved into its old spot (verify22 신규-B) — and closes only once the
  // button has left the part of the list that can be seen (RU-09.2.1 v2 #38).
  const lastPlacedRef = useRef<{ top: number; left: number; height: number } | null>(null);
  const placeMenu = useCallback(() => {
    const button = menuButtonRef.current;
    const list = menuListRef.current;
    if (!button || !list) return;
    const rect = button.getBoundingClientRect();
    const height = list.scrollHeight;
    const last = lastPlacedRef.current;
    if (last && last.top === rect.top && last.left === rect.left && last.height === height) return;
    // The visible part is the list box below the sticky toolbar, not the window:
    // a button gone under the toolbar would otherwise keep a menu over it.
    const bounds = visibleBounds(button);
    const center = (rect.top + rect.bottom) / 2;
    if (center < bounds.top || center > bounds.bottom) {
      setMenuOpen(false);
      return;
    }
    lastPlacedRef.current = { top: rect.top, left: rect.left, height };
    const viewport = window.innerHeight;
    const left = Math.max(MENU_MARGIN, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_MARGIN - MENU_WIDTH));
    if (rect.bottom + MENU_GAP + height <= viewport - MENU_MARGIN) {
      setMenuPlacement({ side: 'down', top: rect.bottom + MENU_GAP, left });
    } else if (rect.top - MENU_GAP - height >= MENU_MARGIN) {
      setMenuPlacement({ side: 'up', top: rect.top - MENU_GAP - height, left });
    } else if (height <= viewport - 2 * MENU_MARGIN) {
      setMenuPlacement({ side: 'shifted', top: viewport - MENU_MARGIN - height, left });
    } else {
      setMenuPlacement({ side: 'shifted', top: MENU_MARGIN, left, maxHeight: Math.max(0, viewport - 2 * MENU_MARGIN) });
    }
  }, [setMenuOpen]);

  // Every render: a re-sorted list is placed before it is painted, and a card
  // re-created open (a section move) places its menu before showing it.
  useLayoutEffect(() => {
    if (!menuOpen) {
      lastPlacedRef.current = null;
      if (menuPlacement !== null) setMenuPlacement(null);
      return;
    }
    placeMenu();
  });

  useEffect(() => {
    if (!menuOpen) return;
    // The user scrolling (wheel, touch drag) or resizing the window closes it —
    // a scrollbar drag is already an outside press. A scroll with no user input
    // behind it is the browser keeping the reading spot while cards above move
    // (scroll anchoring): that only moves the button, so the menu follows it.
    const outsideMenu = (e: Event) => !menuListRef.current?.contains(e.target as Node);
    const handleUserScroll = (e: Event) => {
      if (outsideMenu(e)) setMenuOpen(false);
    };
    const handleScroll = (e: Event) => {
      if (outsideMenu(e)) placeMenu();
    };
    const handleResize = () => setMenuOpen(false);
    const passive = { capture: true, passive: true } as const;
    document.addEventListener('wheel', handleUserScroll, passive);
    document.addEventListener('touchmove', handleUserScroll, passive);
    document.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    // Re-flows that re-render nothing in this card (another card's badge) move
    // the button too — watch it every frame while the menu is open.
    let frame = 0;
    const watchButton = () => {
      placeMenu();
      frame = requestAnimationFrame(watchButton);
    };
    frame = requestAnimationFrame(watchButton);
    return () => {
      document.removeEventListener('wheel', handleUserScroll, passive);
      document.removeEventListener('touchmove', handleUserScroll, passive);
      document.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
      cancelAnimationFrame(frame);
    };
  }, [menuOpen, placeMenu, setMenuOpen]);

  // On the body layer the menu is the last thing in the Tab order, no longer
  // right after ⋮ (verify22 신규-A). So focus moves into it once it is shown
  // (it is hidden until placed, and a hidden element cannot take focus) and
  // returns to ⋮ when it closes — unless the user already put focus elsewhere.
  // A card leaving with its menu still open (a section move) hands focus on to
  // the card re-created for the session instead (#38).
  const menuShown = menuOpen && menuPlacement !== null;
  useLayoutEffect(() => {
    if (!menuShown) return;
    const list = menuListRef.current;
    const handoff = menuHandoff?.sessionId === sessionId ? menuHandoff : null;
    menuHandoff = null;
    if (!handoff || handoff.focusInMenu) {
      const enabled = '[role="menuitem"]:not(:disabled)';
      const kept = handoff?.item ? list?.querySelector<HTMLElement>(`${enabled}[data-menu-item="${handoff.item}"]`) : null;
      (kept ?? list?.querySelector<HTMLElement>(enabled))?.focus({ preventScroll: true });
    }
    return () => {
      const active = document.activeElement;
      const focusInMenu = !!active && !!list?.contains(active);
      if (menuOpenRef.current) {
        // Unmounting with the menu open: the menu carries on in the card drawn
        // for this session in this commit, if any.
        menuHandoff = {
          sessionId,
          focusInMenu,
          item: focusInMenu ? ((active as HTMLElement).dataset.menuItem as MenuItemKey | undefined) ?? null : null,
        };
        queueMicrotask(() => { menuHandoff = null; });
        return;
      }
      if (!active || active === document.body || focusInMenu) {
        menuButtonRef.current?.focus({ preventScroll: true });
      }
    };
  }, [menuShown, sessionId]);

  // Menu keys: arrows/Home/End move between the enabled items; Tab leaves the
  // menu — it closes and the Tab carries on from ⋮, as if the menu were still
  // right after it.
  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (e.key === 'Tab') {
      menuButtonRef.current?.focus({ preventScroll: true });
      setMenuOpen(false);
      return;
    }
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (e.key === 'ArrowDown') next = current < 0 || current === items.length - 1 ? 0 : current + 1;
    else if (e.key === 'ArrowUp') next = current <= 0 ? items.length - 1 : current - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else return;
    e.preventDefault();
    items[next].focus({ preventScroll: true });
  };

  const handleCheckboxChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    e.stopPropagation();
    onToggleSelect?.(session.sessionId);
  };

  return (
    /* The card box only takes the pointer: a click anywhere on it opens the
       session (or toggles selection). It has no role — a button-role element
       must not own the checkbox, rename input and ⋮ below, or assistive tech
       flattens them into the row (RU-09.2.1 v2 #31). The keyboard / assistive
       activator is a sibling of those controls that covers the card. */
    <div
      onClick={() => {
        // A pointer click lands on the card content, not on the activator —
        // keep focus on the row as the old card root did.
        activatorRef.current?.focus({ preventScroll: true });
        handleClick();
      }}
      className={`relative w-full text-left ${nested ? 'px-3 py-2.5' : 'p-4'} bg-gray-50 dark:bg-surface-raised rounded-lg border transition-colors cursor-pointer ${
        selected
          ? 'border-blue-500 dark:border-blue-400 bg-blue-50 dark:bg-blue-900/20'
          : 'border-gray-300 dark:border-surface-line hover:border-blue-500 dark:hover:border-blue-400'
      }`}
      data-testid="session-card"
    >
      {/* Activator: covers the card's border box (same corners, the focus ring
          the card used to draw). Its clicks bubble to the card's handler; the
          content below sits above it, so the inner controls stay its siblings. */}
      <div
        ref={activatorRef}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleClick();
          }
        }}
        className="absolute -inset-px rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-surface-page"
        aria-label={`${t('sessionListItem.ariaLabel', { prompt: displayTitle })}. ${session.unread ? `${t('sessionListItem.unread')}. ` : ''}${t('sessionListItem.messageCount', { count: session.messageCount })}. ${formatRelativeTime(session.modified)}`}
      />
      <div className="relative flex items-start gap-3">
        {/* Selection checkbox */}
        {selectionMode && (
          <div className="flex-shrink-0 pt-0.5">
            <input
              type="checkbox"
              checked={selected || false}
              onChange={handleCheckboxChange}
              onClick={(e) => e.stopPropagation()}
              className="w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-blue-600 focus:ring-blue-500 dark:bg-surface-subtle"
              aria-label={t('sessionListItem.checkbox', { prompt: displayTitle })}
            />
          </div>
        )}

        {/* Content */}
        <div className="flex-1 min-w-0">
          {/* Session name badge + Session ID. With a kebab, the row leaves the
              button's corner free (24px button 8px from the card edge, past
              the 16px / nested 12px padding) so the ID truncates before it. */}
          {/* The visible text is the activator label's copy — hidden from the
              accessibility tree as the old button role's children were, so a
              screen reader reads the row once. The checkbox and the rename
              input stay exposed. */}
          <div aria-hidden="true" className={`flex items-baseline gap-1.5 mb-0.5 min-w-0 ${hasMenu ? (nested ? 'pr-6' : 'pr-5') : ''}`}>
            {agentInfo && (
              <span
                className="flex-shrink-0 inline-block text-[11px] leading-tight font-medium px-1.5 py-px rounded bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300"
                data-testid="session-agent-badge"
              >
                {agentInfo.icon && <span>{agentInfo.icon} </span>}<span>{agentInfo.name}</span>
              </span>
            )}
            {/* Engine badge (Epic 41, Story 41.4) — read-only identity display.
                Symmetric: dual-engine parity means both engines are marked, not just the exception.
                None while the engine is undecided (RU-09.1.2 v2 verify21 신규-B — opened, not sent yet). */}
            {!session.providerUnknown && <span
              className={`flex-shrink-0 inline-block text-[11px] leading-tight font-medium px-1.5 py-px rounded ${
                isCodexSession
                  ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                  : 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
              }`}
              data-testid="session-engine-badge"
              aria-label={t('sessionListItem.engineBadge', { engine: engineName })}
            >
              {engineName}
            </span>}
            <span className="text-xs text-gray-500 dark:text-gray-400 truncate font-mono">
              {session.sessionId}
            </span>
          </div>

          {/* Inline edit mode for renaming */}
          {isEditing ? (
            <input
              ref={editInputRef}
              type="text"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); handleEditSubmit(); }
                if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); handleEditCancel(); }
              }}
              onBlur={handleEditSubmit}
              onClick={(e) => e.stopPropagation()}
              placeholder={t('sessionListItem.nameInput')}
              className="w-full text-sm font-medium bg-white dark:bg-surface-subtle border border-blue-500 rounded px-2 py-1 mb-2 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          ) : (
            /* Primary title: the user-assigned name (tag-marked) outranks the firstPrompt snippet */
            <p
              aria-hidden="true"
              className={`flex items-center gap-1.5 min-w-0 text-gray-900 dark:text-white font-medium mb-1 ${nested ? 'text-sm' : ''}`}
              title={session.name ? (session.firstPrompt || undefined) : undefined}
            >
              {session.unread && (
                <span
                  className="w-2 h-2 rounded-full bg-blue-500 dark:bg-blue-400 flex-shrink-0"
                  title={t('sessionListItem.unread')}
                  aria-hidden="true"
                  data-testid="session-unread-dot"
                />
              )}
              {session.pinned && (
                <Pin
                  className="w-3.5 h-3.5 flex-shrink-0 text-amber-500 dark:text-amber-400"
                  aria-label={t('sessionListItem.pinnedBadge')}
                  data-testid="session-pinned-icon"
                />
              )}
              {session.name && (
                <Tag
                  className="w-3.5 h-3.5 flex-shrink-0 text-blue-500 dark:text-blue-400"
                  aria-hidden="true"
                  data-testid="session-name-tag"
                />
              )}
              <span className="truncate min-w-0">{displayTitle}</span>
            </p>
          )}

          {/* Meta Info */}
          <div aria-hidden="true" className="flex items-center justify-between gap-2 text-sm text-gray-500 dark:text-gray-300">
            {/* Items wrap as whole units when the row is too narrow (mobile) —
                individual labels never break mid-word. */}
            <div className="flex flex-wrap items-center gap-x-1 gap-y-1 min-w-0 whitespace-nowrap">
              <span className="relative flex flex-shrink-0 h-2 w-2 mr-1" title={session.hasPendingQuestion ? t('sessionListItem.pendingQuestion') : session.isStreaming ? t('sessionListItem.streaming') : session.isWaiting ? t('sessionListItem.waitingStatus') : t('sessionListItem.waiting')}>
                {session.isStreaming && (
                  <span className={`absolute inline-flex h-full w-full rounded-full opacity-75 ${session.hasPendingQuestion ? 'animate-pulse bg-cyan-400' : 'animate-ping bg-green-400'}`} />
                )}
                {session.isWaiting && !session.isStreaming && (
                  <span className="animate-pulse absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                )}
                <span className={`relative inline-flex rounded-full h-2 w-2 ${session.isStreaming ? (session.hasPendingQuestion ? 'bg-cyan-500' : 'bg-green-500') : session.isWaiting ? 'bg-amber-400' : 'bg-gray-300 dark:bg-gray-600'}`} />
              </span>
              {session.isStreaming && session.hasPendingQuestion && (
                <span
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium px-1.5 py-px rounded bg-cyan-100 dark:bg-cyan-900/40 text-cyan-600 dark:text-cyan-300"
                  data-testid="session-pending-question-badge"
                >
                  {t('sessionListItem.pendingQuestion')}
                </span>
              )}
              {session.isWaiting && !session.isStreaming && (
                <span
                  className="inline-flex items-center text-[11px] font-medium px-1.5 py-px rounded bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-300"
                  data-testid="session-waiting-badge"
                >
                  {t('sessionListItem.waitingStatus')}
                </span>
              )}
              {/* Story 53.3: runner-instance chip — NAME ONLY. Running/holding is
                  read as chip × the status dot combination (AC1 forbids a derived
                  badge). An inert label: a click falls through to the row and opens
                  the session (the 54.3 jump to the instance detail was dropped —
                  the small badge drew mis-taps meant for the row). */}
              {session.runnerOwner && (() => {
                const name = session.runnerOwner.displayName ?? session.runnerOwner.instanceId;
                return (
                  <span
                    className="inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-px rounded bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-300 max-w-[120px]"
                    title={t('sessionListItem.runnerChipTitle', { name })}
                    aria-label={t('sessionListItem.runnerChipTitle', { name })}
                    data-testid="session-runner-chip"
                  >
                    <ListOrdered className="w-2.5 h-2.5 flex-shrink-0" aria-hidden="true" />
                    {!nested && <span className="truncate min-w-0">{name}</span>}
                  </span>
                );
              })()}
              {/* ISSUE-134: background work still running in a session the user is
                  not looking at — the one signal that survives the turn's end. */}
              {(session.backgroundTaskCount ?? 0) > 0 && (
                <span
                  className="inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-px rounded bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-300"
                  title={t('sessionListItem.backgroundTasks', { count: session.backgroundTaskCount })}
                  data-testid="session-background-tasks-badge"
                >
                  <Activity className="w-2.5 h-2.5" />
                  {session.backgroundTaskCount}
                </span>
              )}
              <span className="inline-flex items-center gap-1">
                <MessageSquare className="w-4 h-4" aria-hidden="true" />
                <span>{t('sessionListItem.messageCount', { count: session.messageCount })}</span>
              </span>
            </div>
            <span className={`flex-shrink-0 whitespace-nowrap ${session.unread ? 'text-blue-600 dark:text-blue-400 font-medium' : ''}`}>
              {formatRelativeTime(session.modified)}
            </span>
          </div>
        </div>
      </div>

      {hasMenu && (
        <div ref={menuRef} className="absolute top-2 right-2 z-10">
          <button
            ref={menuButtonRef}
            type="button"
            onClick={handleMenuToggle}
            aria-label={t('sessionListItem.menu')}
            aria-expanded={menuOpen}
            className="p-1 rounded-md text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
          >
            <MoreVertical className="w-4 h-4" aria-hidden="true" />
          </button>

          {/* A portal keeps the React tree (clicks still reach the card, whose
              item handlers stop them) while the DOM sits on the body layer —
              above the list box, the sticky toolbar and the later cards' ⋮. */}
          {menuOpen && createPortal(
            <div
              ref={menuListRef}
              className="fixed z-50 w-36 overflow-y-auto bg-white dark:bg-surface-raised rounded-md shadow-lg border border-gray-300 dark:border-surface-line py-1"
              style={
                menuPlacement
                  ? { top: menuPlacement.top, left: menuPlacement.left, maxHeight: menuPlacement.maxHeight }
                  : { top: 0, left: 0, visibility: 'hidden' }
              }
              data-placement={menuPlacement?.side}
              role="menu"
              onKeyDown={handleMenuKeyDown}
            >
              {onPin && (
                <button
                  type="button"
                  onClick={handlePinClick}
                  data-menu-item="pin"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
                >
                  {session.pinned ? <PinOff className="w-4 h-4" aria-hidden="true" /> : <Pin className="w-4 h-4" aria-hidden="true" />}
                  <span>{session.pinned ? t('sessionListItem.unpin') : t('sessionListItem.pin')}</span>
                </button>
              )}
              {onRename && (
                <button
                  type="button"
                  onClick={handleRenameClick}
                  data-menu-item="rename"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
                >
                  <Pencil className="w-4 h-4" aria-hidden="true" />
                  {t('sessionListItem.rename')}
                </button>
              )}
              {onRename && session.name && (
                <button
                  type="button"
                  onClick={handleRemoveNameClick}
                  data-menu-item="removeName"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                  {t('sessionListItem.removeName')}
                </button>
              )}
              {onExport && (
                <button
                  type="button"
                  onClick={handleExportClick}
                  data-menu-item="export"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
                >
                  <Download className="w-4 h-4" aria-hidden="true" />
                  {t('sessionListItem.export')}
                </button>
              )}
              {onKickViewers && session.isWaiting && !session.isStreaming && (
                <button
                  type="button"
                  onClick={handleKickViewersClick}
                  data-menu-item="kick"
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
                  data-testid="session-kick-viewers"
                >
                  <Unplug className="w-4 h-4" aria-hidden="true" />
                  {t('sessionListItem.kickViewers')}
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  onClick={handleDeleteClick}
                  data-menu-item="delete"
                  disabled={deleteBlock !== undefined}
                  role="menuitem"
                  className={`w-full flex items-center gap-2 px-3 py-2 text-sm transition-colors ${
                    deleteBlock
                      ? 'text-gray-400 dark:text-gray-500 cursor-not-allowed'
                      : 'text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20'
                  }`}
                  title={deleteTitle}
                >
                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                  {t('sessionListItem.delete')}
                </button>
              )}
            </div>,
            document.body,
          )}
        </div>
      )}
    </div>
  );
}
