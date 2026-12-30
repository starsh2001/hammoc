/**
 * ChatHeader Component
 * Header for chat page with project path and session info
 * [Source: Story 4.1 - Task 2, Story 4.7 - Task 3]
 *
 * Responsive:
 * - Mobile (< md): ContextUsage + ConnectionStatus + overflow menu (⋮)
 * - Desktop (≥ md): All icons inline
 */

import { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, RefreshCw, Plus, Settings, PanelRight, PanelLeft, GitBranch, Download, ChevronRight, CalendarClock, ListFilter, NotebookPen, History } from 'lucide-react';
import { useWebSocket } from '../hooks/useWebSocket';
import { ConnectionStatusIndicator } from './ConnectionStatusIndicator';
import { useChatStore } from '../stores/chatStore';
import { formatAgentRoleLabel } from '../utils/agentUtils';
import { LayoutToggleButton } from './LayoutToggleButton';
import { HeaderOverflowMenu } from './HeaderOverflowMenu';
import type { QuickPanelType, PanelSide } from '../stores/panelStore';
import { BrandLogo } from './BrandLogo';
import { HamiLine } from './representative/HamiAvatar';
import { useLayoutMode } from '../hooks/useLayoutMode';

interface ChatHeaderProps {
  /** Project slug/path to display */
  projectSlug?: string;
  /** Session title or ID to display */
  sessionTitle?: string;
  /** User-assigned session name (shown as a breadcrumb segment after the project name) */
  sessionName?: string;
  /**
   * Unborn codex session: the URL id is a preallocated placeholder that gets
   * discarded at birth (codex mints the real threadId on first send), unlike
   * claude where the preallocated id IS the final id. Show a pending label
   * instead of an id that looks permanent but isn't.
   */
  sessionIdPending?: boolean;
  /** Callback when back button is clicked */
  onBack?: () => void;
  /** Callback when refresh button is clicked */
  onRefresh?: () => void;
  /** Whether refresh is in progress */
  isRefreshing?: boolean;
  /** Callback when new session button is clicked */
  onNewSession?: () => void;
  /** Currently active quick panel type */
  activePanel?: QuickPanelType | null;
  /** Last active panel type (used to restore tab on reopen) */
  lastActivePanel?: QuickPanelType;
  /** Toggle quick panel by type */
  onTogglePanel?: (type: QuickPanelType) => void;
  /** Which side the panel is currently on */
  panelSide?: PanelSide;
  /** Changed file count for Git badge */
  gitChangedCount?: number;
  /** Whether terminal is accessible (false = disabled button due to non-local IP) */
  terminalAccessible?: boolean;
  /** Callback when session is renamed (null to remove name) */
  onRenameSession?: (name: string | null) => void;
  /** Active agent info (name, command, optional icon) */
  activeAgent?: { name: string; command: string; icon?: string } | null;
  /** Callback when agent indicator is clicked */
  onAgentIndicatorClick?: () => void;
  /** Whether current project is a BMad project */
  isBmadProject?: boolean;
  /** Whether the session has branches (show viewer button) */
  hasBranches?: boolean;
  /** Whether branch viewer mode is active */
  isBranchViewerMode?: boolean;
  /** Callback to enter branch viewer mode */
  onEnterBranchViewer?: () => void;
  /** Callback to exit branch viewer mode */
  onExitBranchViewer?: () => void;
  /** Whether streaming is active (disables branch viewer entry) */
  isStreaming?: boolean;
  /** Whether tool calls, thinking and task notices are hidden from the message list */
  intermediateStepsHidden?: boolean;
  /** Toggle hiding intermediate steps — absent = no toggle rendered */
  onToggleIntermediateSteps?: () => void;
  /** Callback to export the current session as Markdown */
  onExport?: () => void;
  /**
   * Open the schedule-create dialog targeting THIS session (BS-21). Absent =
   * no entry point rendered — the page withholds the callback for an unborn
   * session (no confirmed session id to promise yet), so the header needs no
   * birth-awareness of its own.
   */
  onSchedulePrompt?: () => void;
  /**
   * Open the representative's note (Story 60.1). The page passes it only in the
   * representative's residence — the header itself does not know which project that is.
   */
  onOpenNote?: () => void;
  /**
   * ISSUE-192: apply MCP / harness changes to the conversation's running engine — absent = no entry.
   * Both live in the ⋮ menu (the wide header gets one holding just these when it has no other).
   */
  onReloadMcp?: () => void;
  onRestartEngine?: () => void;
  /**
   * BS-45: the conversation is the representative's — show it as the assistant
   * (avatar, its name in place of the folder name, its tagline in place of the
   * session id) and offer only the sessions panel in the mobile menu.
   * BS-47: five inline buttons (the rest in a ⋮ menu) and the cyan line under it.
   */
  assistantName?: string;
}

export function ChatHeader({
  projectSlug,
  sessionTitle,
  sessionName,
  sessionIdPending = false,
  onBack,
  onRefresh,
  isRefreshing = false,
  onNewSession,
  activePanel,
  lastActivePanel = 'sessions',
  onTogglePanel,
  panelSide = 'right',
  gitChangedCount: _gitChangedCount,
  terminalAccessible = true,
  onRenameSession,
  activeAgent,
  onAgentIndicatorClick,
  isBmadProject,
  hasBranches,
  isBranchViewerMode,
  onEnterBranchViewer,
  onExitBranchViewer,
  isStreaming,
  intermediateStepsHidden = false,
  onToggleIntermediateSteps,
  onExport,
  onSchedulePrompt,
  onOpenNote,
  onReloadMcp,
  onRestartEngine,
  assistantName,
}: ChatHeaderProps) {
  const { t } = useTranslation('chat');
  const { t: tCommon } = useTranslation('common');
  const navigate = useNavigate();
  const { connectionStatus, reconnectAttempt, lastError, connect } = useWebSocket();
  const apiHealth = useChatStore((state) => state.apiHealth);
  // Engine identity (Story 41.4): covers both the unborn selection and the
  // born session's provider — the no-agent fallback label must follow it.
  const isCodex = useChatStore((state) => state.currentSessionProvider) === 'codex';
  const engineName = isCodex ? 'Codex' : 'Claude';
  // The API health probe watches the Claude API only (RU-13.6 verify7 new-C) — a Codex
  // conversation does not go through it, so its outage says nothing about this one.
  const apiHealthy = isCodex ? null : (apiHealth?.healthy ?? null);
  const isHami = !!assistantName;
  const { layoutMode, toggleLayoutMode } = useLayoutMode();
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editTitleValue, setEditTitleValue] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);

  // Focus input when entering edit mode
  useEffect(() => {
    if (isEditingTitle && titleInputRef.current) {
      titleInputRef.current.focus();
      titleInputRef.current.select();
    }
  }, [isEditingTitle]);

  const handleTitleClick = () => {
    if (!onRenameSession) return;
    setEditTitleValue(sessionName || '');
    setIsEditingTitle(true);
  };

  const handleTitleSubmit = () => {
    const trimmed = editTitleValue.trim();
    onRenameSession?.(trimmed || null);
    setIsEditingTitle(false);
  };

  const handleTitleCancel = () => {
    setIsEditingTitle(false);
  };

  const newSessionButton = onNewSession && (
    <button
      onClick={onNewSession}
      className="hidden @3xl:block! p-2 hover:bg-white/10 dark:hover:bg-gray-700 rounded-lg
                 text-white/80 dark:text-gray-200
                 focus:outline-none focus:ring-2 focus:ring-blue-500"
      aria-label={t('header.newSession')}
    >
      <Plus className="w-5 h-5" aria-hidden="true" />
    </button>
  );
  const branchButton = hasBranches && (
    <button
      onClick={() => (isBranchViewerMode ? onExitBranchViewer?.() : onEnterBranchViewer?.())}
      disabled={isStreaming}
      className={`hidden @3xl:block! p-2 rounded-lg transition-colors
                 focus:outline-none focus:ring-2 focus:ring-blue-500
                 ${isStreaming ? 'opacity-50 cursor-not-allowed' : ''}
                 ${isBranchViewerMode
                   ? 'bg-blue-500/20 text-blue-300'
                   : 'hover:bg-white/10 dark:hover:bg-gray-700 text-white/80 dark:text-gray-200'
                 }`}
      aria-label={isBranchViewerMode ? t('header.exitBranchViewer') : t('header.branchViewer')}
    >
      <GitBranch className="w-5 h-5" aria-hidden="true" />
    </button>
  );
  const stepsButton = onToggleIntermediateSteps && (
    <button
      onClick={onToggleIntermediateSteps}
      className={`hidden @3xl:block! p-2 rounded-lg transition-colors
                 focus:outline-none focus:ring-2 focus:ring-blue-500
                 ${intermediateStepsHidden
                   ? 'bg-blue-500/20 dark:bg-blue-900/50 text-blue-300 dark:text-blue-400'
                   : 'hover:bg-white/10 dark:hover:bg-gray-700 text-white/80 dark:text-gray-200'
                 }`}
      aria-label={t('header.hideIntermediateSteps')}
      aria-pressed={intermediateStepsHidden}
      title={t('header.hideIntermediateSteps')}
      data-testid="header-hide-steps-button"
    >
      <ListFilter className="w-5 h-5" aria-hidden="true" />
    </button>
  );
  const panelButton = onTogglePanel && (
    <button
      onClick={() => onTogglePanel(activePanel ?? lastActivePanel)}
      className={`hidden @3xl:block! p-2 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500
        transition-colors relative
        ${activePanel
          ? 'bg-blue-500/20 dark:bg-blue-900/50 text-blue-300 dark:text-blue-400'
          : 'hover:bg-white/10 dark:hover:bg-gray-700 text-white/80 dark:text-gray-200'
        }`}
      aria-label={isHami ? tCommon('hami.pastConversations') : t('header.panelToggle')}
      aria-pressed={!!activePanel}
      title={isHami ? tCommon('hami.pastConversations') : t('header.panelToggle')}
      data-testid="panel-toggle-button"
    >
      {isHami
        ? <History className="w-5 h-5" aria-hidden="true" />
        : panelSide === 'right'
        ? <PanelRight className="w-5 h-5" aria-hidden="true" />
        : <PanelLeft className="w-5 h-5" aria-hidden="true" />
      }
    </button>
  );
  const refreshButton = onRefresh && (
    <button
      onClick={onRefresh}
      disabled={isRefreshing}
      className="hidden @3xl:block! p-2 hover:bg-white/10 dark:hover:bg-gray-700 rounded-lg
                 text-white/80 dark:text-gray-200 disabled:opacity-50
                 focus:outline-none focus:ring-2 focus:ring-blue-500"
      aria-label={isRefreshing ? t('header.refreshing') : t('header.refresh')}
    >
      <RefreshCw
        className={`w-5 h-5 ${isRefreshing ? 'animate-spin' : ''}`}
        aria-hidden="true"
      />
    </button>
  );
  const exportButton = onExport && (
    <button
      onClick={onExport}
      className="hidden @3xl:block! p-2 hover:bg-white/10 dark:hover:bg-gray-700 rounded-lg
                 text-white/80 dark:text-gray-200
                 focus:outline-none focus:ring-2 focus:ring-blue-500"
      aria-label={t('header.export')}
      title={t('header.export')}
    >
      <Download className="w-5 h-5" aria-hidden="true" />
    </button>
  );
  const scheduleButton = onSchedulePrompt && (
    <button
      onClick={onSchedulePrompt}
      className="hidden @3xl:block! p-2 hover:bg-white/10 dark:hover:bg-gray-700 rounded-lg
                 text-white/80 dark:text-gray-200
                 focus:outline-none focus:ring-2 focus:ring-blue-500"
      aria-label={t('header.schedulePrompt')}
      title={t('header.schedulePrompt')}
      data-testid="header-schedule-button"
    >
      <CalendarClock className="w-5 h-5" aria-hidden="true" />
    </button>
  );
  const noteButton = onOpenNote && (
    <button
      onClick={onOpenNote}
      className="hidden @3xl:block! p-2 hover:bg-white/10 dark:hover:bg-gray-700 rounded-lg
                 text-white/80 dark:text-gray-200
                 focus:outline-none focus:ring-2 focus:ring-blue-500"
      aria-label={tCommon('hami.note', { name: assistantName })}
      title={tCommon('hami.note', { name: assistantName })}
      data-testid="header-representative-note-button"
    >
      <NotebookPen className="w-5 h-5" aria-hidden="true" />
    </button>
  );
  const settingsButton = (
  <button
    onClick={() => navigate('/settings')}
    aria-label={t('header.settings')}
    className="hidden @3xl:block! p-2 rounded-lg hover:bg-white/10 dark:hover:bg-gray-700
               text-white/80 dark:text-gray-200 transition-colors
               focus:outline-none focus:ring-2 focus:ring-blue-500"
  >
    <Settings className="w-5 h-5" aria-hidden="true" />
  </button>
  );

  // Wide vs narrow (`@3xl:` = 768px, the `md:` edge) is the header's own width, not the
  // viewport's: the header sits in the chat column, which a sidebar quick panel narrows
  // to as little as 480px. Read off the viewport, the wide row (logo text, the desktop
  // buttons, "+ name") overflowed that column onto the connection icon (RU-03.2.1 v2
  // verify25 #31).
  return (
    <header
      aria-label={t('header.ariaLabel')}
      data-testid="chat-header"
      className={`@container flex-shrink-0 sticky top-0 z-20 bg-surface-header dark:bg-surface-chrome
                 ${isHami ? '' : 'border-b border-slate-200 dark:border-slate-700/50'}`}
    >
      <div className="content-container flex items-center justify-between px-4 py-3 min-h-16">
        {/* Left side: Back button and project info */}
        <div className="flex items-stretch min-w-0 flex-1">
          {onBack && (
            <button
              onClick={onBack}
              className="self-center p-2 -ml-2 mr-2 hover:bg-white/10 dark:hover:bg-gray-700
                         rounded-lg text-white/80 dark:text-gray-200
                         focus:outline-none focus:ring-2 focus:ring-blue-500"
              aria-label={t('header.backButton')}
            >
              <ArrowLeft className="w-6 h-6" aria-hidden="true" />
            </button>
          )}

          <BrandLogo hami={isHami} fitContainer />
          <div className="w-px self-stretch bg-gray-200 dark:bg-gray-700 mx-3" />
          <div className="min-w-0 flex-1">
            <h1
              className="flex items-center gap-1 min-w-0 text-base font-semibold text-white dark:text-white"
              title={assistantName ? undefined : projectSlug}
            >
              {/* While editing in a narrow header, the project segment yields the full row to the input */}
              <span className={`truncate min-w-0 ${isEditingTitle ? 'hidden @3xl:block!' : ''}`}>
                {assistantName ?? (projectSlug ? projectSlug.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : t('header.defaultTitle'))}
              </span>
              {/* Session breadcrumb slot: project › name. The empty slot itself is the naming
                  entry point (muted ghost segment) and the editor opens inline in the slot —
                  the session-id subline is display-only. */}
              {isEditingTitle ? (
                <>
                  <ChevronRight className="hidden @3xl:block! w-4 h-4 flex-shrink-0 text-white/40 dark:text-gray-500" aria-hidden="true" />
                  <input
                    ref={titleInputRef}
                    type="text"
                    value={editTitleValue}
                    onChange={(e) => setEditTitleValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); handleTitleSubmit(); }
                      if (e.key === 'Escape') { e.preventDefault(); handleTitleCancel(); }
                    }}
                    onBlur={handleTitleSubmit}
                    placeholder={t('sessionTitle.placeholder')}
                    className="flex-1 min-w-0 text-sm font-normal bg-white dark:bg-gray-700 border border-blue-500 rounded px-1.5 py-0.5 text-gray-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </>
              ) : sessionName ? (
                <>
                  <ChevronRight className="w-4 h-4 flex-shrink-0 text-white/40 dark:text-gray-500" aria-hidden="true" />
                  <span
                    className={`truncate min-w-0 ${onRenameSession ? 'cursor-pointer hover:text-blue-200 dark:hover:text-blue-400' : ''}`}
                    onClick={onRenameSession ? handleTitleClick : undefined}
                    title={onRenameSession ? t('sessionTitle.hint') : undefined}
                    data-testid="header-session-name"
                  >
                    {sessionName}
                  </span>
                </>
              ) : (sessionTitle && !sessionIdPending && onRenameSession) ? (
                <>
                  <ChevronRight className="w-4 h-4 flex-shrink-0 text-white/40 dark:text-gray-500" aria-hidden="true" />
                  <button
                    type="button"
                    onClick={handleTitleClick}
                    aria-label={t('sessionTitle.addName')}
                    className="flex items-center gap-0.5 flex-shrink-0 text-xs font-normal text-white/40 dark:text-gray-500 hover:text-blue-200 dark:hover:text-blue-400 transition-colors"
                    data-testid="header-session-name-add"
                  >
                    <Plus className="w-3 h-3" aria-hidden="true" />
                    {/* Narrow header: icon-only so the ghost segment barely costs project-name width */}
                    <span className="hidden @3xl:inline!">{t('sessionTitle.addName')}</span>
                  </button>
                </>
              ) : null}
            </h1>
            {assistantName ? (
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-xs text-white/60 dark:text-gray-300 truncate" data-testid="header-assistant-tagline">
                  {tCommon('hami.tagline')} · {engineName}
                </span>
              </div>
            ) : sessionTitle && (
              <div className="flex items-baseline gap-1.5 min-w-0">
                {sessionIdPending ? (
                  <span
                    data-testid="session-id-pending"
                    className="text-xs italic text-white/40 dark:text-gray-500 truncate"
                  >
                    {t('header.sessionIdPending')}
                  </span>
                ) : (
                  <span className="text-xs text-white/60 dark:text-gray-300 truncate font-mono">
                    {sessionTitle}
                  </span>
                )}
                {isBmadProject && (
                  <>
                    <span className="text-xs text-gray-400 dark:text-gray-500 mx-1">|</span>
                    <span
                      role="button"
                      tabIndex={0}
                      onClick={(e) => { e.stopPropagation(); onAgentIndicatorClick?.(); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          e.stopPropagation();
                          onAgentIndicatorClick?.();
                        }
                      }}
                      aria-label={t('agentIndicator.ariaLabel', { agent: activeAgent ? formatAgentRoleLabel(activeAgent.command) || activeAgent.name : engineName })}
                      data-testid="agent-indicator"
                      className={`min-w-0 truncate text-xs cursor-pointer ${
                        activeAgent
                          ? 'text-purple-600 dark:text-purple-400 bg-purple-50 dark:bg-purple-900/30 rounded px-2 py-0.5'
                          : 'text-gray-500 dark:text-gray-300'
                      }`}
                    >
                      {activeAgent ? (
                        <>{activeAgent.icon && <span>{activeAgent.icon} </span>}<span>{formatAgentRoleLabel(activeAgent.command) || activeAgent.name}</span></>
                      ) : (
                        <span>{engineName}</span>
                      )}
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right side: Connection status and Actions */}
        <div className="flex items-center gap-1 ml-4">
          {/* Connection status indicator - always visible */}
          <ConnectionStatusIndicator
            status={connectionStatus}
            reconnectAttempt={reconnectAttempt}
            lastError={lastError}
            onReconnect={connect}
            compact
            apiHealthy={apiHealthy}
          />

          {/* Wide header only: inline action buttons. BS-47: a Hami conversation keeps five
              (new · note · past conversations · hide steps · settings) and moves the rest
              into the ⋮ menu. */}
          {isHami ? (
            <>
              {newSessionButton}
              {noteButton}
              {panelButton}
              {stepsButton}
              {settingsButton}
              <div className="hidden @3xl:block!" data-testid="header-desktop-overflow">
                <HeaderOverflowMenu
                  onRefresh={onRefresh}
                  isRefreshing={isRefreshing}
                  onExport={onExport}
                  onSchedulePrompt={onSchedulePrompt}
                  onToggleBranchViewer={hasBranches ? (isBranchViewerMode ? onExitBranchViewer : onEnterBranchViewer) : undefined}
                  isBranchViewerMode={isBranchViewerMode}
                  isBranchViewerDisabled={isStreaming}
                  onToggleLayout={toggleLayoutMode}
                  layoutWide={layoutMode === 'wide'}
                  onReloadMcp={onReloadMcp}
                  onRestartEngine={onRestartEngine}
                />
              </div>
            </>
          ) : (
            <>
              {newSessionButton}
              {branchButton}
              {stepsButton}
              {panelButton}
              {refreshButton}
              {exportButton}
              {scheduleButton}
              {noteButton}
              <div className="hidden @3xl:flex! items-center">
                <LayoutToggleButton />
              </div>
              {settingsButton}
              {(onReloadMcp || onRestartEngine) && (
                <div className="hidden @3xl:block!" data-testid="header-desktop-engine-menu">
                  <HeaderOverflowMenu onReloadMcp={onReloadMcp} onRestartEngine={onRestartEngine} />
                </div>
              )}
            </>
          )}

          {/* Narrow header only: overflow menu */}
          <div className="@3xl:hidden">
            <HeaderOverflowMenu
              onShowSessions={onTogglePanel ? () => onTogglePanel('sessions') : undefined}
              onShowFileExplorer={onTogglePanel && !isHami ? () => onTogglePanel('files') : undefined}
              onShowGit={onTogglePanel && !isHami ? () => onTogglePanel('git') : undefined}
              onShowTerminal={onTogglePanel && !isHami ? () => onTogglePanel('terminal') : undefined}
              terminalAccessible={terminalAccessible}
              onNewSession={onNewSession}
              onRefresh={onRefresh}
              isRefreshing={isRefreshing}
              onExport={onExport}
              onSchedulePrompt={onSchedulePrompt}
              onOpenNote={onOpenNote}
              assistantName={assistantName}
              onNavigateSettings={() => navigate('/settings')}
              onToggleBranchViewer={hasBranches ? (isBranchViewerMode ? onExitBranchViewer : onEnterBranchViewer) : undefined}
              isBranchViewerMode={isBranchViewerMode}
              isBranchViewerDisabled={isStreaming}
              onToggleIntermediateSteps={onToggleIntermediateSteps}
              intermediateStepsHidden={intermediateStepsHidden}
              onReloadMcp={onReloadMcp}
              onRestartEngine={onRestartEngine}
            />
          </div>
        </div>
      </div>
      {isHami && <HamiLine />}
    </header>
  );
}
