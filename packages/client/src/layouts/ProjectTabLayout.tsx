/**
 * ProjectTabLayout - Shared layout for project-level views
 * Provides header with project info + tab navigation
 * Tabs: Overview, Board, Sessions, Runner, Files, Git, Terminal
 *
 * BS-45: the representative's residence gets the Hami header instead — no tab
 * bar, no folder name — and only its conversation list (other sub-pages redirect).
 * Story 63.3: the residence also has its two news pages (decisions · unread),
 * and the Hami news bar right under its header; another project opening either
 * address goes to its overview.
 * BS-47: every other project's screens carry the floating Hami button at the
 * bottom right of the content column (not on the files and terminal tabs), and
 * the content ends with room for it. With the assistant off, the residence's
 * screens go back to the project list.
 * RU-09.2.1 v2 #14: the residence also opens a runner instance's detail page
 * (`/runner/:instanceId`) — not the runner hub.
 */

import { useCallback, useEffect, useMemo, useState, useRef, Suspense } from 'react';
import { Navigate, Outlet, useParams, useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ListOrdered, LayoutDashboard, FolderOpen, MessageSquare, GitBranch, Terminal, Kanban, Settings, FolderCog, MoreVertical, RefreshCw } from 'lucide-react';
import { useProjectStore } from '../stores/projectStore';
import { useTerminalStore } from '../stores/terminalStore';
import { BrandLogo } from '../components/BrandLogo';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { LayoutToggleButton } from '../components/LayoutToggleButton';
import { ConnectionStatusIndicator } from '../components/ConnectionStatusIndicator';
import { DiskSpaceBanner } from '../components/DiskSpaceBanner';
import { SafeRestartBanner } from '../components/SafeRestartBanner';
import { WeakPasswordBanner } from '../components/WeakPasswordBanner';
import { HamiLayoutHeader } from '../components/representative/HamiLayoutHeader';
import { HamiNewsBar } from '../components/representative/HamiNewsBar';
import { FLOATING_STACK_SPACE_CLASS, HamiFloatingButton, useHamiFabAllowed, useScrollActivity } from '../components/representative/HamiFloatingButton';
import { usePreferencesStore } from '../stores/preferencesStore';
import { resolveAssistantEnabled } from '@hammoc/shared';
import { useClickOutside } from '../hooks/useClickOutside';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { useWebSocket } from '../hooks/useWebSocket';
import { joinProjectRoom, leaveProjectRoom } from '../services/socket';

const tabs: Array<{ id: string; labelKey: string; icon: typeof LayoutDashboard; path: string }> = [
  { id: 'overview', labelKey: 'tabs.overview', icon: LayoutDashboard, path: '' },
  { id: 'board', labelKey: 'tabs.board', icon: Kanban, path: '/board' },
  { id: 'sessions', labelKey: 'tabs.sessions', icon: MessageSquare, path: '/sessions' },
  // Story 54.3: the script-runner hub (instance detail = /runner/:instanceId).
  { id: 'runner', labelKey: 'tabs.runner', icon: ListOrdered, path: '/runner' },
  { id: 'files', labelKey: 'tabs.files', icon: FolderOpen, path: '/files' },
  { id: 'git', labelKey: 'tabs.git', icon: GitBranch, path: '/git' },
  { id: 'terminal', labelKey: 'tabs.terminal', icon: Terminal, path: '/terminal' },
  { id: 'settings', labelKey: 'tabs.projectSettings', icon: FolderCog, path: '/settings' },
];

/** Story 63.3: the residence's sub-pages besides its conversation list — no tab of their own
 * (the runs page joined them on 2026-10-21; decisions and unread became notifications on
 * 2026-12-23 — their old addresses redirect there). */
const HAMI_PAGES = ['notifications', 'decisions', 'unread', 'runs'];

export function ProjectTabLayout() {
  const { t } = useTranslation('common');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { projects, fetchProjects } = useProjectStore();
  const { connectionStatus, reconnectAttempt, lastError, connect } = useWebSocket();

  // Story 17.5: Terminal access control
  const terminalAccess = useTerminalStore((state) => state.terminalAccess);
  const isTerminalEnabled = terminalAccess?.enabled !== false;
  const isTerminalAccessible = terminalAccess?.allowed ?? true;

  // Ensure the list holds this project (a page refresh on /project/:slug, or a project —
  // the residence included — made after this browser read the list): re-read it once per
  // slug, and only then call a slug the list still lacks a plain project (RU-09.2.1 v2 #13).
  const inList = projects.some((p) => p.projectSlug === projectSlug);
  const [listCheckedFor, setListCheckedFor] = useState<string | undefined>(undefined);
  const listRequestedFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!projectSlug || inList || listRequestedFor.current === projectSlug) return;
    listRequestedFor.current = projectSlug;
    fetchProjects().finally(() => setListCheckedFor(projectSlug));
  }, [projectSlug, inList, fetchProjects]);

  // Join the project's socket.io room for the whole project scope. The server's
  // join-room adapter starts a chokidar file watcher on first join, so every
  // in-project tab (files, editor, git, terminal, etc.) gets external-change
  // notifications. Uses ref-counted join — tab-specific hooks that also join
  // (sessions) stack cleanly.
  useEffect(() => {
    if (!projectSlug) return;
    joinProjectRoom(projectSlug);
    return () => {
      leaveProjectRoom(projectSlug);
    };
  }, [projectSlug]);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const overflowMenuRef = useRef<HTMLDivElement>(null);
  useClickOutside(overflowMenuRef, () => setOverflowMenuOpen(false));
  // role="menu" — Escape closes it through the shared overlay stack.
  const closeOverflowMenu = useCallback(() => setOverflowMenuOpen(false), []);
  useOverlayEscape(overflowMenuOpen, closeOverflowMenu);

  const activeTabRef = useRef<HTMLButtonElement | null>(null);
  const tabBarRef = useRef<HTMLElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const project = useMemo(
    () => projects.find((p) => p.projectSlug === projectSlug),
    [projects, projectSlug],
  );
  const projectFullPath = project?.originalPath || projectSlug || '';
  const isHami = project?.isRepresentativeResidence === true;
  // Until the list holds this slug (or a re-read found it missing) the page cannot tell a
  // project from the residence — hold the identity and tabs back rather than flash the
  // residence as a project.
  const projectKnown = project !== undefined || listCheckedFor === projectSlug;

  const projectDirName = useMemo(() => {
    const parts = projectFullPath.replace(/\\/g, '/').split('/');
    return parts[parts.length - 1] || projectFullPath;
  }, [projectFullPath]);

  // Determine active tab from URL (reverse order for longest prefix match)
  const activeTabId = useMemo(() => {
    const basePath = `/project/${projectSlug}`;
    for (const tab of [...tabs].reverse()) {
      if (tab.path && location.pathname.startsWith(`${basePath}${tab.path}`)) {
        return tab.id;
      }
    }
    return 'overview';
  }, [location.pathname, projectSlug]);
  const hamiPage = HAMI_PAGES.find((page) => location.pathname === `/project/${projectSlug}/${page}`);
  // A runner launched in the residence lists its group card there; its "details" and the
  // unread list's run link open the instance page (RU-09.2.1 v2 #14 — owner decision ①).
  const isRunnerDetail = /^\/runner\/[^/]+\/?$/.test(location.pathname.slice(`/project/${projectSlug}`.length));

  const handleBack = () => navigate('/');

  const handleTabClick = (tabPath: string) => {
    navigate(`/project/${projectSlug}${tabPath}`);
  };

  // Keep the active tab in view when it changes or on deep-link entry
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  // Track horizontal scroll position so edge fade indicators know whether more tabs exist in that direction
  const updateScrollIndicators = useCallback(() => {
    const el = tabBarRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 0);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    updateScrollIndicators();
    const el = tabBarRef.current;
    if (!el) return;
    el.addEventListener('scroll', updateScrollIndicators, { passive: true });
    window.addEventListener('resize', updateScrollIndicators);
    return () => {
      el.removeEventListener('scroll', updateScrollIndicators);
      window.removeEventListener('resize', updateScrollIndicators);
    };
    // The tab bar mounts only once the project is known (and never for the residence).
  }, [updateScrollIndicators, projectKnown, isHami]);

  // Re-measure when the visible tab set or active tab changes (terminal hide, activeTab change that triggers scrollIntoView)
  useEffect(() => {
    updateScrollIndicators();
  }, [activeTabId, isTerminalEnabled, updateScrollIndicators]);

  const assistantEnabled = usePreferencesStore((s) => resolveAssistantEnabled(s.preferences));
  const hamiFabAllowed = useHamiFabAllowed();
  const showHamiFab = hamiFabAllowed && projectKnown && !isHami && activeTabId !== 'files' && activeTabId !== 'terminal';
  const { scrolling, onScroll } = useScrollActivity();

  if (isHami && !assistantEnabled) {
    return <Navigate to="/" replace />;
  }
  if (isHami && activeTabId !== 'sessions' && !hamiPage && !isRunnerDetail) {
    return <Navigate to={`/project/${projectSlug}/sessions`} replace />;
  }
  // Only once the list tells the residence apart — earlier, the residence's own
  // pages opened by address would bounce through the overview.
  if (hamiPage && projectKnown && !isHami) {
    return <Navigate to={`/project/${projectSlug}`} replace />;
  }

  return (
    <div className="h-dvh flex flex-col bg-[var(--bg-page)] transition-colors duration-200">
      {isHami && projectSlug ? (
        <>
          <HamiLayoutHeader projectSlug={projectSlug} />
          <HamiNewsBar projectSlug={projectSlug} />
        </>
      ) : (
      <header className="flex-shrink-0 sticky top-0 z-10 bg-surface-header dark:bg-surface-chrome border-b border-slate-200 dark:border-slate-700/50">
        {/* Top row: project info + actions */}
        <div className="content-container flex items-center justify-between px-4 py-3 min-h-14">
          <div className="flex items-stretch min-w-0 flex-1">
            <button
              onClick={handleBack}
              className="self-center p-2 -ml-2 mr-2 hover:bg-white/10 dark:hover:bg-surface-subtle rounded-lg text-white/80 dark:text-gray-200"
              aria-label={t('layout.back')}
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <BrandLogo />
            <div className="w-px self-stretch bg-gray-200 dark:bg-surface-subtle mx-3" />
            {projectKnown && (
              <div className="min-w-0 flex-1">
                <h1 className="text-base font-semibold truncate text-white dark:text-white">{projectDirName}</h1>
                <p className="text-xs text-white/60 dark:text-gray-400 truncate">{projectFullPath}</p>
              </div>
            )}
          </div>

          {/* Right side actions */}
          <div className="flex items-center gap-1 ml-4">
            <ConnectionStatusIndicator
              status={connectionStatus}
              reconnectAttempt={reconnectAttempt}
              lastError={lastError}
              onReconnect={connect}
              compact
            />
            <LayoutToggleButton className="hidden sm:block!" />
            <button
              onClick={() => window.location.reload()}
              aria-label={t('layout.refresh')}
              className="hidden sm:block! p-2 rounded-lg hover:bg-white/10 dark:hover:bg-surface-subtle text-white/80 dark:text-gray-200 transition-colors"
            >
              <RefreshCw className="w-5 h-5" aria-hidden="true" />
            </button>
            <button
              onClick={() => navigate('/settings')}
              aria-label={t('project.settings')}
              className="hidden sm:block! p-2 rounded-lg hover:bg-white/10 dark:hover:bg-surface-subtle text-white/80 dark:text-gray-200 transition-colors"
            >
              <Settings className="w-5 h-5" aria-hidden="true" />
            </button>
            {/* Narrow screen: overflow menu */}
            <div className="relative sm:hidden" ref={overflowMenuRef}>
              <button
                onClick={() => setOverflowMenuOpen(!overflowMenuOpen)}
                className="p-2 hover:bg-white/10 dark:hover:bg-surface-subtle rounded-lg text-white/80 dark:text-gray-200"
                aria-label={t('project.menuLabel')}
                aria-expanded={overflowMenuOpen}
                aria-haspopup="menu"
              >
                <MoreVertical className="w-5 h-5" />
              </button>
              {overflowMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full mt-2 w-48 bg-white dark:bg-surface-raised rounded-lg shadow-lg border border-gray-300 dark:border-surface-line z-50 py-1"
                >
                  <button
                    role="menuitem"
                    onClick={() => window.location.reload()}
                    className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2"
                  >
                    <RefreshCw className="w-4 h-4" />
                    {t('layout.refresh')}
                  </button>
                  <div className="border-t border-gray-300 dark:border-surface-line my-1" />
                  <button
                    role="menuitem"
                    onClick={() => { navigate('/settings'); setOverflowMenuOpen(false); }}
                    className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2"
                  >
                    <Settings className="w-4 h-4" />
                    {t('project.settings')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Tab bar */}
        {projectKnown && (
        <div className="content-container relative">
          {/* Edge fade indicators — signal that more tabs exist beyond the viewport */}
          {canScrollLeft && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 w-12 z-10 bg-gradient-to-r from-surface-header via-surface-header/90 dark:from-surface-chrome dark:via-surface-chrome/90 to-transparent"
            />
          )}
          {canScrollRight && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 w-12 z-10 bg-gradient-to-l from-surface-header via-surface-header/90 dark:from-surface-chrome dark:via-surface-chrome/90 to-transparent"
            />
          )}
          <nav
            ref={tabBarRef}
            className="flex px-2 sm:px-4 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            aria-label={t('layout.projectTabs')}
          >
          {tabs.map((tab) => {
            // Story 17.5: AC1 — hide terminal tab when disabled
            if (tab.id === 'terminal' && !isTerminalEnabled) return null;

            const isActive = activeTabId === tab.id;
            const Icon = tab.icon;

            // Story 17.5: AC4 — disable terminal tab for non-local clients
            const isDisabled = tab.id === 'terminal' && !isTerminalAccessible;

            return (
              <button
                key={tab.id}
                ref={isActive ? activeTabRef : undefined}
                onClick={isDisabled ? undefined : () => handleTabClick(tab.path)}
                disabled={isDisabled}
                className={`flex items-center gap-2 px-[13px] sm:px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  isDisabled
                    ? 'border-transparent opacity-50 cursor-not-allowed text-gray-500 dark:text-gray-400'
                    : isActive
                    ? 'border-blue-300 text-blue-200 dark:text-blue-400'
                    : 'border-transparent text-white/50 dark:text-gray-300 hover:text-white/80 dark:hover:text-gray-300 hover:border-white/30 dark:hover:border-surface-line-strong'
                }`}
                aria-current={isActive ? 'page' : undefined}
                aria-disabled={isDisabled || undefined}
                aria-label={isDisabled ? t('layout.terminalDisabled') : undefined}
              >
                <Icon className="w-4 h-4" />
                <span className="hidden sm:inline!">{t(tab.labelKey)}</span>
              </button>
            );
          })}
          </nav>
        </div>
        )}
      </header>
      )}

      <SafeRestartBanner />
      <DiskSpaceBanner />
      <WeakPasswordBanner />

      {/* Tab content */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <main className="flex-1 overflow-auto" onScroll={showHamiFab ? onScroll : undefined}>
        {/* BS-47: with the Hami button, the content ends with room for it — the
            padding keeps a full-height page (board) above it, the spacer extends a
            scrolling page's end past it. */}
        <div className={`content-container h-full ${showHamiFab ? FLOATING_STACK_SPACE_CLASS : ''}`}>
          {/* Tab pages are lazy chunks — while one loads, only this content area waits;
              the tab bar above stays put. */}
          <Suspense
            fallback={
              <div className="h-full flex items-center justify-center">
                <LoadingSpinner size="lg" />
              </div>
            }
          >
            <Outlet />
          </Suspense>
          {showHamiFab && <div aria-hidden="true" className="h-[72px]" data-testid="hami-fab-spacer" />}
        </div>
      </main>
      {showHamiFab && (
        <div className="pointer-events-none absolute inset-0">
          <div className="content-container relative h-full">
            <div className={`absolute bottom-4 right-4 transition-opacity duration-200 ${scrolling ? 'opacity-40' : ''}`} data-testid="floating-stack">
              <HamiFloatingButton surface="window" />
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
