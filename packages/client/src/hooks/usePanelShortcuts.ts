/**
 * usePanelShortcuts - Global keyboard shortcuts for quick panel toggle
 * Alt+1: Sessions, Alt+2: Files, Alt+3: Git, Alt+4: Terminal
 * [Source: Story 19.4 - Task 4]
 *
 * Must be called once at page level (ChatPage).
 * Only active when no input/textarea is focused.
 * Alt+4 follows the same rule as the terminal tab button and header menu: it does
 * nothing while the terminal is not accessible (Story 17.5; unknown access = open).
 */

import { useEffect, useRef } from 'react';
import { usePanelStore } from '../stores/panelStore';
import type { QuickPanelType } from '../stores/panelStore';
import { useTerminalStore } from '../stores/terminalStore';

/**
 * @param asShownPanel the panel a requested type is actually shown as on this page — the Hami
 *   screen shows every type as its one panel, so Alt+2–4 must toggle THAT panel (open → close),
 *   not ask for a type that is turned back into it and so never closes.
 */
export function usePanelShortcuts(asShownPanel: (panel: QuickPanelType) => QuickPanelType = (panel) => panel) {
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const asShownRef = useRef(asShownPanel);
  asShownRef.current = asShownPanel;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Skip if modifier other than Alt is held
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (!e.altKey) return;

      // Skip if user is typing in an input field
      const target = e.target;
      if (target instanceof HTMLElement) {
        const isInputFocused = target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.isContentEditable
          || target.closest('[role="textbox"]');
        if (isInputFocused) return;
      }

      const panelMap: Record<string, QuickPanelType> = {
        '1': 'sessions',
        '2': 'files',
        '3': 'git',
        '4': 'terminal',
      };

      const panelType = panelMap[e.key];
      if (panelType) {
        e.preventDefault();
        if (panelType === 'terminal'
          && useTerminalStore.getState().terminalAccess?.allowed === false) return;
        togglePanel(asShownRef.current(panelType));
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [togglePanel]);
}
