/**
 * HeaderOverflowMenu - Mobile overflow menu for header actions
 *
 * Displays a ⋮ (more) button that opens a dropdown with header actions
 * that are hidden on mobile to save space.
 * Only visible on screens < md (768px) — except in a Hami conversation, whose
 * desktop header keeps five buttons and puts the rest here (BS-47).
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { useTranslation } from 'react-i18next';
import { MoreVertical, History, Plus, FolderOpen, GitBranch, Terminal, RefreshCw, Settings, Download, CalendarClock, ListFilter, Check, NotebookPen, Maximize2, Minimize2, Plug, Power } from 'lucide-react';

interface HeaderOverflowMenuProps {
  onShowSessions?: () => void;
  onShowFileExplorer?: () => void;
  onShowGit?: () => void;
  onShowTerminal?: () => void;
  terminalAccessible?: boolean;
  onNewSession?: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  onExport?: () => void;
  /** Schedule-for-this-session entry (BS-21) — absent = item not rendered. */
  onSchedulePrompt?: () => void;
  /** Representative note entry (Story 60.1) — absent = item not rendered. */
  onOpenNote?: () => void;
  /** BS-45: the representative's name, for the note item's label. */
  assistantName?: string;
  onNavigateSettings?: () => void;
  onToggleBranchViewer?: () => void;
  isBranchViewerMode?: boolean;
  isBranchViewerDisabled?: boolean;
  /** Hide-intermediate-steps toggle — absent = item not rendered. */
  onToggleIntermediateSteps?: () => void;
  intermediateStepsHidden?: boolean;
  /** Narrow/Wide layout entry (BS-47) — absent = item not rendered. */
  onToggleLayout?: () => void;
  layoutWide?: boolean;
  /** ISSUE-192: attach newly configured MCP servers to the running engine — absent = item not rendered. */
  onReloadMcp?: () => void;
  /** ISSUE-192: restart the conversation's engine — absent = item not rendered. */
  onRestartEngine?: () => void;
}

export function HeaderOverflowMenu({
  onShowSessions,
  onShowFileExplorer,
  onShowGit,
  onShowTerminal,
  terminalAccessible = true,
  onNewSession,
  onRefresh,
  isRefreshing = false,
  onExport,
  onSchedulePrompt,
  onOpenNote,
  assistantName,
  onNavigateSettings,
  onToggleBranchViewer,
  isBranchViewerMode,
  isBranchViewerDisabled,
  onToggleIntermediateSteps,
  intermediateStepsHidden = false,
  onToggleLayout,
  layoutWide = false,
  onReloadMcp,
  onRestartEngine,
}: HeaderOverflowMenuProps) {
  const { t: tSettings } = useTranslation('settings');
  const { t } = useTranslation('common');
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  // Close on outside click
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  // Close on Escape
  const closeMenu = useCallback(() => setIsOpen(false), []);
  useOverlayEscape(isOpen, closeMenu);

  const handleToggle = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  const handleShowSessions = useCallback(() => {
    onShowSessions?.();
    setIsOpen(false);
  }, [onShowSessions]);

  const handleShowFileExplorer = useCallback(() => {
    onShowFileExplorer?.();
    setIsOpen(false);
  }, [onShowFileExplorer]);

  const handleShowGit = useCallback(() => {
    onShowGit?.();
    setIsOpen(false);
  }, [onShowGit]);

  const handleShowTerminal = useCallback(() => {
    onShowTerminal?.();
    setIsOpen(false);
  }, [onShowTerminal]);

  const handleNewSession = useCallback(() => {
    onNewSession?.();
    setIsOpen(false);
  }, [onNewSession]);

  const handleRefresh = useCallback(() => {
    onRefresh?.();
    setIsOpen(false);
  }, [onRefresh]);

  const handleNavigateSettings = useCallback(() => {
    onNavigateSettings?.();
    setIsOpen(false);
  }, [onNavigateSettings]);

  const handleExport = useCallback(() => {
    onExport?.();
    setIsOpen(false);
  }, [onExport]);

  const handleSchedulePrompt = useCallback(() => {
    onSchedulePrompt?.();
    setIsOpen(false);
  }, [onSchedulePrompt]);

  const handleOpenNote = useCallback(() => {
    onOpenNote?.();
    setIsOpen(false);
  }, [onOpenNote]);

  const handleToggleBranchViewer = useCallback(() => {
    onToggleBranchViewer?.();
    setIsOpen(false);
  }, [onToggleBranchViewer]);

  const handleToggleIntermediateSteps = useCallback(() => {
    onToggleIntermediateSteps?.();
    setIsOpen(false);
  }, [onToggleIntermediateSteps]);

  const handleToggleLayout = useCallback(() => {
    onToggleLayout?.();
    setIsOpen(false);
  }, [onToggleLayout]);

  const handleReloadMcp = useCallback(() => {
    onReloadMcp?.();
    setIsOpen(false);
  }, [onReloadMcp]);

  const handleRestartEngine = useCallback(() => {
    onRestartEngine?.();
    setIsOpen(false);
  }, [onRestartEngine]);

  const itemClass =
    'w-full flex items-center gap-3 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors';

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={handleToggle}
        className="p-2 hover:bg-white/10 dark:hover:bg-surface-subtle rounded-lg
                   text-white/80 dark:text-gray-200
                   focus:outline-none focus:ring-2 focus:ring-blue-500"
        aria-label={t('headerMenu.moreMenu')}
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        <MoreVertical className="w-5 h-5" aria-hidden="true" />
      </button>

      {isOpen && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1 w-48 bg-white dark:bg-surface-raised
                     border border-gray-300 dark:border-surface-line rounded-lg shadow-lg z-50
                     py-1 overflow-hidden"
        >
          {/* New session */}
          {onNewSession && (
            <button
              type="button"
              role="menuitem"
              onClick={handleNewSession}
              className={itemClass}
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.newSession')}
            </button>
          )}

          {/* Branch viewer */}
          {onToggleBranchViewer && (
            <button
              type="button"
              role="menuitem"
              onClick={isBranchViewerDisabled ? undefined : handleToggleBranchViewer}
              disabled={isBranchViewerDisabled}
              aria-disabled={isBranchViewerDisabled}
              className={`${itemClass} ${isBranchViewerDisabled ? 'opacity-50 cursor-not-allowed' : ''} ${isBranchViewerMode ? 'bg-blue-50 dark:bg-blue-900/20' : ''}`}
            >
              <GitBranch className="w-4 h-4" aria-hidden="true" />
              {isBranchViewerMode ? t('headerMenu.exitBranchViewer') : t('headerMenu.branchViewer')}
            </button>
          )}

          {/* Hide intermediate steps */}
          {onToggleIntermediateSteps && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={intermediateStepsHidden}
              onClick={handleToggleIntermediateSteps}
              className={`${itemClass} ${intermediateStepsHidden ? 'bg-blue-50 dark:bg-blue-900/20' : ''}`}
              data-testid="header-menu-hide-steps"
            >
              <ListFilter className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.hideIntermediateSteps')}
              {intermediateStepsHidden && <Check className="w-4 h-4 ml-auto" aria-hidden="true" />}
            </button>
          )}

          {/* Session list */}
          {onShowSessions && (
            <button
              type="button"
              role="menuitem"
              onClick={handleShowSessions}
              className={itemClass}
            >
              <History className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.sessionList')}
            </button>
          )}

          {/* File list */}
          {onShowFileExplorer && (
            <button
              type="button"
              role="menuitem"
              onClick={handleShowFileExplorer}
              className={itemClass}
            >
              <FolderOpen className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.fileList')}
            </button>
          )}

          {/* Git */}
          {onShowGit && (
            <button
              type="button"
              role="menuitem"
              onClick={handleShowGit}
              className={itemClass}
            >
              <GitBranch className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.git')}
            </button>
          )}

          {/* Terminal */}
          {onShowTerminal && (
            <button
              type="button"
              role="menuitem"
              onClick={terminalAccessible ? handleShowTerminal : undefined}
              disabled={!terminalAccessible}
              aria-disabled={!terminalAccessible}
              className={`${itemClass} ${!terminalAccessible ? 'opacity-50 cursor-not-allowed' : ''}`}
            >
              <Terminal className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.terminal')}
            </button>
          )}

          {/* Refresh */}
          {onRefresh && (
            <button
              type="button"
              role="menuitem"
              onClick={handleRefresh}
              disabled={isRefreshing}
              className={`${itemClass} ${isRefreshing ? 'opacity-50 cursor-not-allowed' : ''}`}
            >
              <RefreshCw
                className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {isRefreshing ? t('headerMenu.refreshing') : t('headerMenu.refresh')}
            </button>
          )}

          {/* Export session */}
          {onExport && (
            <button
              type="button"
              role="menuitem"
              onClick={handleExport}
              className={itemClass}
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.export')}
            </button>
          )}

          {/* Schedule for this session (BS-21) */}
          {onSchedulePrompt && (
            <button
              type="button"
              role="menuitem"
              onClick={handleSchedulePrompt}
              className={itemClass}
              data-testid="header-menu-schedule"
            >
              <CalendarClock className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.schedulePrompt')}
            </button>
          )}

          {onToggleLayout && (
            <button
              type="button"
              role="menuitem"
              onClick={handleToggleLayout}
              className={itemClass}
              data-testid="header-menu-layout"
            >
              {layoutWide
                ? <Minimize2 className="w-4 h-4" aria-hidden="true" />
                : <Maximize2 className="w-4 h-4" aria-hidden="true" />}
              {layoutWide ? tSettings('layout.narrowTitle') : tSettings('layout.wideTitle')}
            </button>
          )}

          {onOpenNote && (
            <button
              type="button"
              role="menuitem"
              onClick={handleOpenNote}
              className={itemClass}
              data-testid="header-menu-representative-note"
            >
              <NotebookPen className="w-4 h-4" aria-hidden="true" />
              {t('hami.note', { name: assistantName })}
            </button>
          )}

          {/* ISSUE-192: apply MCP / harness changes to the running engine */}
          {onReloadMcp && (
            <button
              type="button"
              role="menuitem"
              onClick={handleReloadMcp}
              className={itemClass}
              data-testid="header-menu-reload-mcp"
            >
              <Plug className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.reloadMcp')}
            </button>
          )}
          {onRestartEngine && (
            <button
              type="button"
              role="menuitem"
              onClick={handleRestartEngine}
              className={itemClass}
              data-testid="header-menu-restart-engine"
            >
              <Power className="w-4 h-4" aria-hidden="true" />
              {t('headerMenu.restartEngine')}
            </button>
          )}

          {/* Settings */}
          {onNavigateSettings && (
            <>
              <div className="border-t border-gray-300 dark:border-surface-line my-1" />
              <button
                type="button"
                role="menuitem"
                onClick={handleNavigateSettings}
                className={itemClass}
              >
                <Settings className="w-4 h-4" aria-hidden="true" />
                {t('project.settings')}
              </button>
            </>
          )}

        </div>
      )}
    </div>
  );
}
