/**
 * HamiFloatingButton — "Hami from anywhere" (BS-47): a tile at the bottom right of
 * a project's conversation and project screens, with Alt+H as its shortcut.
 * Story 63.5: its badge counts everything waiting on the person (decisions + unread);
 * Alt+H opens Hami's tab whatever the badge says — the quick panel's Hami tab on the
 * chat page, the Hami window on project screens (the page passes the `surface`) — and
 * closes it when open. New news pops a bubble beside it.
 * Pressing the button (a click or a touch — owner request 2026-10-22; the hover hint
 * it replaces never showed on a phone) pops a menu bubble beside it instead: to
 * decide · unread · runs with their counts, and "talk to Hami", each opening the tab
 * there (to decide and unread are one "notifications" row since 2026-12-23). While
 * the tab is open, the press closes it. A bubble's tap goes to its conversation (one
 * piece of news) or opens the notifications (several).
 *
 * Looks: calm (dark tile, cyan bell, thin border) · something waiting (the cyan
 * avatar tile with a white count badge) — never translucent. While one of Hami's
 * conversations has a turn in progress a light runs round the tile (2026-12-24). Hami's
 * own unread replies (the summary's hamiReplies) add a small blue dot at the tile's
 * bottom-right corner, apart from the badge's count (Story 66.5). The page places it
 * and fades the button group while its content scrolls (useScrollActivity).
 *
 * Where it shows is the page's call (not on the Hami screen, the project list, the
 * file editor tab or the terminal); useHamiFabAllowed adds the app-wide rules —
 * the assistant is on and the file editor is closed — and the button itself steps
 * aside while a phone's keyboard is up.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, ListOrdered, MessageSquare, type LucideIcon } from 'lucide-react';
import { resolveAssistantEnabled } from '@hammoc/shared';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useFileStore } from '../../stores/fileStore';
import { useDashboardStore } from '../../stores/dashboardStore';
import { useHamiWorking, useRepresentativeSummary } from '../../hooks/useRepresentativeSummary';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useHamiAlertStore } from '../../stores/hamiAlertStore';
import { isHamiOpen, openHami, toggleHami, type HamiBranch, type HamiCounts, type HamiSurface } from '../../stores/hamiTabStore';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { HamiBubble, useOpenHamiAlert } from './HamiBubble';
import { HamiAvatar, HamiWorkingRing } from './HamiAvatar';
import { hamiRunsCount } from './HamiNewsChips';

/**
 * Room the scroll content leaves at its end so the last card or row ends above the
 * button group: bottom-4 (16px) + the 44px tile + a 12px gap. One value for every
 * width — the phone tile is smaller.
 */
export const FLOATING_STACK_SPACE_CLASS = 'pb-[72px]';

/** The app-wide rules: the assistant is on (once preferences are known) and no file is open in the editor. */
export function useHamiFabAllowed(): boolean {
  const loaded = usePreferencesStore((s) => s.loaded);
  const enabled = usePreferencesStore((s) => resolveAssistantEnabled(s.preferences));
  const editorOpen = useFileStore((s) => s.openFile !== null);
  return loaded && enabled && !editorOpen;
}

/** True while content scrolls, false again shortly after it stops — the button group fades meanwhile. */
export function useScrollActivity(): { scrolling: boolean; onScroll: () => void } {
  const [scrolling, setScrolling] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onScroll = useCallback(() => {
    setScrolling(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setScrolling(false), 500);
  }, []);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return { scrolling, onScroll };
}

function isTextEntry(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
  if (el.tagName !== 'INPUT') return false;
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes((el as HTMLInputElement).type);
}

/** A touch device with a text field focused — its on-screen keyboard is up (Story 63.5: the news watcher reads it too). */
export function useSoftKeyboardUp(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: coarse)').matches) return;
    const update = () => setUp(isTextEntry(document.activeElement));
    // focusout fires before the next element takes focus — read it a tick later.
    const onFocusOut = () => setTimeout(update, 0);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', onFocusOut);
    update();
    return () => {
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);
  return up;
}

interface HamiFloatingButtonProps {
  /** Story 63.5: the frame that holds Hami's tab on this page. */
  surface: HamiSurface;
}

const MENU_ROWS: Array<{ branch: HamiBranch; title: string; Icon: LucideIcon }> = [
  { branch: 'notifications', title: 'hami.notifications.title', Icon: Bell },
  { branch: 'runs', title: 'hami.runs.title', Icon: ListOrdered },
];

export function HamiFloatingButton({ surface }: HamiFloatingButtonProps) {
  const { t } = useTranslation('common');
  const name = useRepresentativeName();
  const summary = useRepresentativeSummary();
  const keyboardUp = useSoftKeyboardUp();
  const decisions = summary?.decisions ?? 0;
  const unread = summary?.unread ?? 0;
  const total = decisions + unread;
  // Hami's own share of the unread — absent from older servers (Story 66.5).
  const replies = summary?.hamiReplies ?? 0;
  const working = useHamiWorking(summary);
  const bubble =useHamiAlertStore((s) => (s.current?.target === 'bubble' ? s.current : null));
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useClickOutside(rootRef, () => setMenuOpen(false));

  // The count's live updates arrive on the dashboard room.
  useEffect(() => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    return unsubscribe;
  }, []);

  // News on this screen pops a bubble here, not a small alert.
  useEffect(() => useHamiAlertStore.getState().registerButton(), []);

  const openAlert = useOpenHamiAlert();
  const countsRef = useRef<HamiCounts>({ decisions, unread });
  countsRef.current = { decisions, unread };
  const toggle = useCallback(() => {
    setMenuOpen(false);
    toggleHami(surface, countsRef.current);
  }, [surface]);

  const pressButton = () => {
    if (isHamiOpen(surface)) return toggle();
    useHamiAlertStore.getState().dismiss();
    setMenuOpen((open) => !open);
  };

  const pick = (choice: HamiBranch | 'input') => {
    setMenuOpen(false);
    openHami(surface, countsRef.current, { pick: choice });
  };

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useOverlayEscape(menuOpen, closeMenu);

  // Alt+H — the physical key (Option+H types "˙" on macOS), and not while typing
  // (the Alt+1–4 panel shortcuts' rule).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== 'KeyH') return;
      const target = e.target;
      if (target instanceof HTMLElement
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable || target.closest('[role="textbox"]'))) {
        return;
      }
      e.preventDefault();
      toggle();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [toggle]);

  if (keyboardUp) return null;

  const counts = total > 0 ? t('hami.fab.counts', { count: total }) : '';
  const repliesLabel = replies > 0 ? t('hami.repliesBadge', { name, count: replies }) : '';
  const label = [t('hami.fab.label', { name }), working ? t('hami.working', { name }) : '', counts, repliesLabel].filter(Boolean).join(' · ');

  const menuCounts: Record<HamiBranch, number> = { notifications: total, runs: hamiRunsCount(summary) };
  const menuRow = 'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-sky-500/10 focus:outline-none focus-visible:bg-sky-500/10';

  return (
    <div ref={rootRef} className="relative pointer-events-auto">
      {bubble && !menuOpen && (
        <HamiBubble
          alerts={bubble.alerts}
          onOpen={() => { setMenuOpen(false); openAlert(bubble.alerts, surface, countsRef.current); }}
          onClose={() => useHamiAlertStore.getState().dismiss()}
        />
      )}
      {menuOpen && (
        <div
          role="menu"
          aria-label={t('hami.fab.label', { name })}
          data-testid="hami-fab-menu"
          className="absolute right-full bottom-0 mr-2 w-max min-w-[11rem] max-w-[min(16rem,calc(100vw-5.5rem))] rounded-xl border p-1.5 shadow-xl
                     bg-white border-sky-300/70 text-gray-800 dark:bg-surface-raised dark:border-sky-400/40 dark:text-gray-100"
        >
          <div className="flex items-baseline justify-between gap-3 px-2 pb-1 pt-0.5">
            <span className="truncate text-[11px] font-semibold text-sky-700 dark:text-sky-300">{name}</span>
            {/* The shortcut, for keyboards only */}
            <span className="hidden shrink-0 text-[11px] text-gray-400 dark:text-gray-500 pointer-fine:inline">Alt+H</span>
          </div>
          {MENU_ROWS.map(({ branch, title, Icon }) => (
            <button
              key={branch}
              type="button"
              role="menuitem"
              onClick={() => pick(branch)}
              data-testid={`hami-fab-menu-${branch}`}
              className={menuRow}
            >
              <Icon className="h-4 w-4 shrink-0 text-gray-500 dark:text-gray-400" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{t(title)}</span>
              <span className={`shrink-0 tabular-nums ${menuCounts[branch] > 0 ? 'font-semibold text-sky-700 dark:text-sky-300' : 'text-gray-400 dark:text-gray-500'}`}>
                {menuCounts[branch]}
              </span>
            </button>
          ))}
          <div className="my-1 border-t border-gray-200 dark:border-surface-line" />
          <button type="button" role="menuitem" onClick={() => pick('input')} data-testid="hami-fab-menu-talk" className={menuRow}>
            <MessageSquare className="h-4 w-4 shrink-0 text-gray-500 dark:text-gray-400" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t('hami.fab.talk', { name })}</span>
          </button>
        </div>
      )}
      <button
        type="button"
        onClick={pressButton}
        aria-label={label}
        aria-keyshortcuts="Alt+H"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-testid="hami-fab"
        data-alert={total > 0 ? 'true' : undefined}
        className={`relative flex items-center justify-center w-10 h-10 md:w-11 md:h-11 rounded-2xl transition-[box-shadow,filter] hover:brightness-110
                    focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 ${
          total > 0 ? 'shadow-lg shadow-sky-400/50 ring-2 ring-sky-300/80' : 'shadow-md'
        }`}
      >
        <HamiWorkingRing working={working} className="h-full w-full">
          <HamiAvatar className="w-full! h-full! rounded-2xl!" />
        </HamiWorkingRing>
        {total > 0 && (
          <span
            className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-white text-gray-900 text-[10px] font-bold flex items-center justify-center border-2 border-white dark:border-surface-page"
            data-testid="hami-fab-badge"
            aria-hidden="true"
          >
            {total > 99 ? '99+' : total}
          </span>
        )}
        {/* The session list's unread dot, ringed off the avatar like the badge — the label says it. */}
        {replies > 0 && (
          <span
            className="absolute -bottom-1 -right-1 w-3 h-3 rounded-full bg-blue-500 dark:bg-blue-400 border-2 border-white dark:border-surface-page"
            data-testid="hami-fab-replies"
            aria-hidden="true"
          />
        )}
      </button>
    </div>
  );
}
