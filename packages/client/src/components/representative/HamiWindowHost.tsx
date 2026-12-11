/**
 * HamiWindowHost (Story 63.5) — the Hami window: Hami's tab where there is no quick
 * panel (project screens, the app settings…), one for the whole app (SM 결정 3). It is
 * the quick panel's frame as a panel of its own (`custom`): on a computer it covers
 * the side of the screen at the panel's width and side (resizable, switchable) without
 * pushing the page; on a phone it is the full-screen sheet, closed by its button, the
 * backdrop, an edge swipe or Back — never opened by a swipe (the board scrolls sideways).
 *
 * Not on the chat page (its quick panel has the Hami tab), Hami's own screens or the
 * project list; moving there closes it, as does moving elsewhere from a button inside it.
 */

import { useCallback, useEffect } from 'react';
import { matchPath, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { QuickPanel } from '../panel/QuickPanel';
import { usePanelStore } from '../../stores/panelStore';
import { useHamiTabStore } from '../../stores/hamiTabStore';
import { useIsMobile } from '../../hooks/useIsMobile';
import { CHAT_ROUTE, useIsHamiScreen } from '../../hooks/useIsHamiScreen';
import { useEdgeSwipe } from '../../hooks/useEdgeSwipe';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { HamiTabContent } from './HamiTabContent';
import { HamiGlyph } from './HamiAvatar';

const noop = () => {};

export function HamiWindowHost() {
  const { t } = useTranslation('common');
  const name = useRepresentativeName();
  const { pathname } = useLocation();
  const isMobile = useIsMobile();
  const open = usePanelStore((s) => s.hamiWindowOpen);
  const { panelWidth, setPanelWidth, panelSide, togglePanelSide, openHamiWindow, closeHamiWindow } = usePanelStore();
  const raised = useHamiTabStore((s) => s.raised);
  const onChatPage = matchPath(CHAT_ROUTE, pathname) !== null;
  const onHamiScreen = useIsHamiScreen(pathname);
  // The project list tells news by its card's chips — no window there either.
  const hidden = onChatPage || onHamiScreen || pathname === '/';

  useEffect(() => {
    if (hidden && open) closeHamiWindow();
  }, [hidden, open, closeHamiWindow]);
  // The lift is the window's only where the window is the Hami frame — on the chat page
  // it belongs to the quick panel's Hami tab (ChatPage drops it there).
  useEffect(() => {
    if (!hidden && !open && raised) useHamiTabStore.getState().clearRaised();
  }, [hidden, open, raised]);

  const closeWithSwipe = useCallback(() => closeHamiWindow(), [closeHamiWindow]);
  useEdgeSwipe({ isOpen: open, enabled: isMobile && open && !hidden, onOpen: noop, onClose: closeWithSwipe });

  if (hidden) return null;

  return (
    <QuickPanel
      activePanel={open ? 'hami' : null}
      onClose={closeHamiWindow}
      onReopen={openHamiWindow}
      onSwitchPanel={noop}
      projectSlug=""
      panelWidth={panelWidth}
      onWidthChange={setPanelWidth}
      isMobile={isMobile}
      panelSide={panelSide}
      onToggleSide={togglePanelSide}
      swipeFrom={null}
      aboveEditor={raised}
      belowDialogs
      custom={{
        label: t('hami.window.label', { name }),
        header: (
          <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-white dark:text-gray-100" data-testid="hami-window-title">
            <HamiGlyph className="h-4 w-4" />
            <span className="truncate">{name}</span>
          </span>
        ),
        body: <HamiTabContent overlay={isMobile} onNavigate={closeHamiWindow} />,
      }}
    />
  );
}
