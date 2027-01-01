/**
 * ProjectListPage - Displays the project list
 * [Source: Story 3.2 - Task 4]
 * [Extended: Story 3.6 - Task 7: New project dialog integration]
 */

import { useEffect, useCallback, useMemo, useState, useRef, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { CreateProjectResponse, DashboardProjectStatus, Methodology, ProjectInfo, RelocationRecord } from '@hammoc/shared';
import { resolveAssistantEnabled } from '@hammoc/shared';
import { RefreshCw, FolderOpen, AlertCircle, Settings, Plus, Eye, EyeOff, MoreVertical, Pin, ChevronDown, ArrowUpDown, Archive } from 'lucide-react';
import { useProjectStore } from '../stores/projectStore';
import { useDashboardStore } from '../stores/dashboardStore';
import { BackgroundRefreshIndicator, LIST_STATE_DELAY_MS } from '../components/BackgroundRefreshIndicator';
import { EmptyStateIcon } from '../components/EmptyStateIcon';
import { useAuthStore } from '../stores/authStore';
import { ProjectCard } from '../components/ProjectCard';
import { ProjectCardSkeleton } from '../components/ProjectCardSkeleton';
import { DashboardSummaryBar } from '../components/projectStatus/DashboardSummaryBar';
import { HamiCard } from '../components/projectStatus/HamiCard';
import { BackupLossAlertBanner } from '../components/BackupLossAlertBanner';
import { DiskSpaceBanner } from '../components/DiskSpaceBanner';
import { SafeRestartBanner } from '../components/SafeRestartBanner';
import { WeakPasswordBanner } from '../components/WeakPasswordBanner';
import { NewProjectDialog } from '../components/NewProjectDialog';
import { ProjectRelocationDialog } from '../components/ProjectRelocationDialog';
import { ProjectArchiveDialog } from '../components/ProjectArchiveDialog';
import { ArchivedProjectsDialog } from '../components/ArchivedProjectsDialog';
import { projectsApi } from '../services/api/projects';
import { UnfinishedRelocationBanner } from '../components/UnfinishedRelocationBanner';
import { BrandLogo } from '../components/BrandLogo';
import { LayoutToggleButton } from '../components/LayoutToggleButton';
import { useClickOutside } from '../hooks/useClickOutside';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { useDashboard } from '../hooks/useDashboard';
import { useDelayedFlag } from '../hooks/useDelayedFlag';
import { usePreferencesStore } from '../stores/preferencesStore';
import { api } from '../services/api/client';

// Sort orders for the project grid. 'recent' keeps the store's order — the
// server ranks by last activity and the client moves a card up when a stream
// starts, so re-sorting here would fight that. 'name' is a plain client sort.
type ProjectSortOrder = 'recent' | 'name';

const PROJECT_SORT_KEY = 'hammoc:projectSortOrder';

// Collapsible project sections, in render order — the session list's rule:
// a project belongs to the first one it matches (a pinned project stays
// pinned while it streams), and 'rest' is everything else.
type ProjectSectionKey = 'pinned' | 'active' | 'unread' | 'rest';

const PROJECT_SECTION_COLLAPSE_KEYS: Record<ProjectSectionKey, string> = {
  pinned: 'hammoc:pinnedProjectsCollapsed',
  active: 'hammoc:activeProjectsCollapsed',
  unread: 'hammoc:unreadProjectsCollapsed',
  rest: 'hammoc:restProjectsCollapsed',
};

function projectSection(project: ProjectInfo, status: DashboardProjectStatus | undefined): ProjectSectionKey {
  if (project.pinned) return 'pinned';
  if (status && status.activeSessionCount > 0) return 'active';
  if (status?.unreadSessionCount) return 'unread';
  return 'rest';
}

/** Display name = last path segment (same derivation as ProjectCard's title). */
function projectDisplayName(originalPath: string): string {
  return originalPath.split(/[/\\]/).filter(Boolean).pop() || originalPath;
}

function ProjectListPageSkeleton() {
  const { t } = useTranslation('common');
  return (
    <div
      className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4"
      aria-label={t('loading')}
      role="status"
    >
      {Array.from({ length: 6 }).map((_, index) => (
        <ProjectCardSkeleton key={index} />
      ))}
    </div>
  );
}

export function ProjectListPage() {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { projects, isLoading, isRefreshing, error, fetchProjects, clearError, deleteProject, installMethodology, transitionMethodology, methodologyBundles, fetchMethodologyBundles, showHidden, hideProject, unhideProject, setShowHidden, pinProject, unpinProject, unfinishedRelocations, relocationRuns, fetchUnfinishedRelocations, undoRelocation, hasListed, listSource } = useProjectStore();
  const { logout } = useAuthStore();
  const { totals, getProjectStatus, projectStatusCheck } = useDashboard();
  const assistantEnabled = usePreferencesStore((s) => resolveAssistantEnabled(s.preferences));
  const [isNewProjectDialogOpen, setIsNewProjectDialogOpen] = useState(false);
  // Story BS-35: the project whose "Move location…" dialog is open — captured when it
  // opens, because a finished move takes the old entry out of the list while the dialog
  // still shows the result.
  const [relocateProject, setRelocateProject] = useState<(typeof projects)[number] | null>(null);
  // ISSUE-195: the project whose "Archive…" dialog is open, captured like the move's — the
  // archive takes it out of the list while the dialog is still up.
  const [archiveProject, setArchiveProject] = useState<(typeof projects)[number] | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  // How many archives the data folder keeps — the "Archived projects" entry shows only then.
  const [archiveCount, setArchiveCount] = useState(0);
  // RU-09.1.1 v2 #80: deleting a project closes the unfinished move it is split by, when no end
  // of it — nor of a project it took along inside (verify89 new-D) — stays a project; the delete
  // dialog says so. "Stays a project" is the server's judgement (a record folder, a card or not),
  // carried on the move — not the cards shown, which leave out a project whose path is gone
  // (verify90 new-E).
  const closesUnfinishedRelocation = useCallback(
    (slug: string) =>
      (unfinishedRelocations ?? []).some(
        (r) => [r.fromSlug, r.toSlug].includes(slug) && (r.listedSlugs ?? []).every((s) => s === slug),
      ),
    [unfinishedRelocations],
  );
  // RU-09.1.1 v2 #85 (owner answer Q68 ⓐ): a move whose folders went outside Hammoc has no card
  // left to delete from — the banner offers that delete for the names of the move still kept as
  // projects, but only while none of them is a card (hidden ones count) and the list was read —
  // and only when one of them is the move's own (from / to) name: the server closes a move with
  // the delete of its own project, not of a project it only took along inside (#80).
  const removableRelocationNames = useCallback(
    (r: RelocationRecord) => {
      const names = r.listedSlugs ?? [];
      if (!hasListed || error !== null || names.length === 0) return [];
      if (names.some((slug) => projects.some((p) => p.projectSlug === slug))) return [];
      // Spelled as the server spells a name on Windows, where it compares them case-blind.
      const ownNames = new Set([r.fromSlug, r.toSlug].filter((slug): slug is string => !!slug).map((slug) => slug.toLowerCase()));
      const own = (slug: string) => ownNames.has(slug.toLowerCase());
      if (!names.some(own)) return [];
      // The move's own names last: the server closes the move on the delete of one of them once no
      // other name of it — a project it took along inside too — is still a project.
      return [...names.filter((slug) => !own(slug)), ...names.filter(own)];
    },
    [hasListed, error, projects],
  );
  // One delete each, in the order above — the last one closes the move; a refused delete stops
  // here and leaves the move open.
  const removeRelocationNames = useCallback(
    async (names: string[]) => {
      for (const slug of names) {
        if (!(await deleteProject(slug, false))) return;
        useDashboardStore.getState().removeProject(slug);
      }
    },
    [deleteProject],
  );
  const openRelocation = useCallback(
    (slug: string) => setRelocateProject(projects.find((p) => p.projectSlug === slug) ?? null),
    [projects],
  );
  const openArchive = useCallback(
    (slug: string) => setArchiveProject(projects.find((p) => p.projectSlug === slug) ?? null),
    [projects],
  );
  const loadArchiveCount = useCallback(() => {
    projectsApi
      .listArchives()
      .then((res) => setArchiveCount(res.archives.length))
      .catch(() => { /* the entry stays as it was */ });
  }, []);
  useEffect(() => {
    loadArchiveCount();
  }, [loadArchiveCount]);
  // An archive or a restore changes the project list and the archive count together.
  const handleArchivesChanged = useCallback(() => {
    fetchProjects();
    loadArchiveCount();
  }, [fetchProjects, loadArchiveCount]);
  // Story BS-35 (AC20): moves the tool left unfinished — the banner above the grid.
  useEffect(() => {
    void fetchUnfinishedRelocations?.();
  }, [fetchUnfinishedRelocations]);
  const [serverVersion, setServerVersion] = useState('');
  const [serverHostname, setServerHostname] = useState('');
  const [serverAddress, setServerAddress] = useState('');

  // Overflow menu state (narrow screens)
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const overflowMenuRef = useRef<HTMLDivElement>(null);
  useClickOutside(overflowMenuRef, () => setOverflowMenuOpen(false));
  // role="menu" (both placements share this state) — Escape closes it through
  // the shared overlay stack.
  const closeOverflowMenu = useCallback(() => setOverflowMenuOpen(false), []);
  useOverlayEscape(overflowMenuOpen, closeOverflowMenu);

  // Sort order — persisted per device; 'recent' keeps the activity-aware store order.
  const [sortOrder, setSortOrder] = useState<ProjectSortOrder>(() => {
    try {
      return localStorage.getItem(PROJECT_SORT_KEY) === 'name' ? 'name' : 'recent';
    } catch {
      return 'recent';
    }
  });
  const handleSortChange = useCallback((value: ProjectSortOrder) => {
    setSortOrder(value);
    try {
      localStorage.setItem(PROJECT_SORT_KEY, value);
    } catch { /* private mode — sort preference just won't persist */ }
  }, []);

  // Collapse state per section, persisted per device.
  const [collapsedSections, setCollapsedSections] = useState(() => {
    const read = (section: ProjectSectionKey) => {
      try {
        return localStorage.getItem(PROJECT_SECTION_COLLAPSE_KEYS[section]) === '1';
      } catch {
        return false;
      }
    };
    return { pinned: read('pinned'), active: read('active'), unread: read('unread'), rest: read('rest') };
  });
  const toggleSectionCollapsed = useCallback((section: ProjectSectionKey) => {
    setCollapsedSections((prev) => {
      const next = !prev[section];
      try {
        localStorage.setItem(PROJECT_SECTION_COLLAPSE_KEYS[section], next ? '1' : '0');
      } catch { /* private mode — collapse state just won't persist */ }
      return { ...prev, [section]: next };
    });
  }, []);

  // The representative's residence is in the store (chat screens resolve its working
  // folder there) but is not a project the owner lists — not even with "show hidden"
  // (Story 60.1). It is reached through the representative row instead.
  const listableProjects = useMemo(() => projects.filter((p) => !p.isRepresentativeResidence), [projects]);

  // Filter projects based on hidden state (server-based via .hammoc/settings.json),
  // apply the chosen sort, then split into sections.
  const visibleProjects = useMemo(() => {
    const filtered = showHidden ? listableProjects : listableProjects.filter((p) => !p.hidden);
    if (sortOrder === 'name') {
      return [...filtered].sort((a, b) =>
        projectDisplayName(a.originalPath).localeCompare(projectDisplayName(b.originalPath), undefined, { numeric: true, sensitivity: 'base' })
      );
    }
    return filtered;
  }, [listableProjects, showHidden, sortOrder]);
  // Activity comes from the live dashboard status, so a card changes section
  // on its own as turns start and end and as unread sessions get read.
  const projectSections = useMemo(() => {
    const sections: Record<ProjectSectionKey, ProjectInfo[]> = { pinned: [], active: [], unread: [], rest: [] };
    for (const project of visibleProjects) {
      sections[projectSection(project, getProjectStatus(project.projectSlug))].push(project);
    }
    return sections;
  }, [visibleProjects, getProjectStatus]);

  const hiddenCount = useMemo(
    () => listableProjects.filter((p) => p.hidden).length,
    [listableProjects]
  );

  // Story 66.4 (AC 1, 3): a re-read of the list a real answer drew dims the cards after a moment —
  // all but their status lines, which say the dashboard read's own state. The totals dim while
  // they sum a card not confirmed (being checked, or the check failed).
  const listDimmed = useDelayedFlag(isRefreshing && listSource?.origin === 'server', LIST_STATE_DELAY_MS);
  const totalsUnconfirmed = visibleProjects.some((p) => {
    const check = projectStatusCheck(p.projectSlug);
    return check === 'checking' || check === 'failed';
  });
  const totalsDimmed = useDelayedFlag(totalsUnconfirmed, LIST_STATE_DELAY_MS);

  // Fetch server info (version, hostname, IP/port)
  useEffect(() => {
    api.get<{ version: string; hostname: string; localIP: string | null; port: number }>('/server/info')
      .then((data) => {
        setServerVersion(data.version);
        setServerHostname(data.hostname);
        const ip = data.localIP || 'localhost';
        setServerAddress(`${ip.includes(':') ? `[${ip}]` : ip}:${data.port}`);
      })
      .catch(() => { /* ignore */ });
  }, []);

  // Fetch projects and installable methodologies on mount
  useEffect(() => {
    fetchProjects();
    fetchMethodologyBundles();
  }, [fetchProjects, fetchMethodologyBundles]);

  // Handle logout
  const handleLogout = useCallback(async () => {
    await logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  // Handle project card click
  const handleProjectClick = useCallback(
    (projectSlug: string) => {
      navigate(`/project/${projectSlug}`);
    },
    [navigate]
  );

  // Handle refresh (full page reload)
  const handleRefresh = useCallback(() => {
    window.location.reload();
  }, []);

  // Handle retry after error (force reload from server)
  const handleRetry = useCallback(() => {
    clearError();
    fetchProjects();
  }, [clearError, fetchProjects]);

  // Handle project delete
  const handleProjectDelete = useCallback(
    async (projectSlug: string, deleteFiles?: boolean) => {
      // RU-09.2.1 v2 #16: the summary totals add up the status rows, and no full status
      // response follows a delete — the deleted project's row leaves them here.
      if (await deleteProject(projectSlug, deleteFiles)) {
        useDashboardStore.getState().removeProject(projectSlug);
      }
    },
    [deleteProject]
  );

  // Handle methodology install for existing project (Story 43.4)
  const handleInstallMethodology = useCallback(
    async (projectSlug: string, methodology: Methodology, version: string) => {
      const result = await installMethodology(projectSlug, methodology, version);
      if (result.success) {
        toast.success(t('project.methodologyInstallSuccess'));
      } else {
        toast.error(result.error || t('project.methodologyInstallFailed'));
      }
    },
    [installMethodology, t]
  );

  // Handle methodology transition for existing project (Story 43.5)
  const handleTransitionMethodology = useCallback(
    async (projectSlug: string, target: Methodology, archivePaths: string[], version?: string) => {
      const result = await transitionMethodology(projectSlug, target, archivePaths, version);
      if (result.success) {
        toast.success(t('notification:project.transitionSuccess'));
      } else {
        toast.error(result.error || t('notification:project.transitionError'));
      }
    },
    [transitionMethodology, t]
  );

  // Handle new project success - navigate to new session
  const handleNewProjectSuccess = useCallback(
    (
      projectSlug: string,
      isExisting: boolean,
      bmadSetupError?: string,
      bmadSetupErrorCode?: CreateProjectResponse['bmadSetupErrorCode'],
    ) => {
      if (isExisting) {
        toast.info(t('project.navigateToExisting'));
        navigate(`/project/${projectSlug}`);
      } else {
        if (bmadSetupError) {
          // NOTE: type is 'info' not 'error' — project creation itself succeeded (PO v1.1)
          // Story 9.2 AC6 (RU-13.6 v2 verify30 #40): say how to install it again — but only for a
          // failed install, where the card menu's "Install methodology" can succeed. A refused home
          // folder or an empty bundle list would be refused there too, so no hint for those.
          const message =
            bmadSetupErrorCode === 'METHODOLOGY_SETUP_FAILED'
              ? t('project.createdButMethodologyFailedRetry', { error: bmadSetupError })
              : t('project.createdButMethodologyFailed', { error: bmadSetupError });
          toast.info(message, {
            duration: 7000,
          });
        } else {
          toast.success(t('project.newProjectCreated'));
        }
        navigate(`/project/${projectSlug}`);
      }
    },
    [navigate]
  );

  // Error state — only with no project to show: a failed re-read leaves the list drawn, and the
  // header says the refresh failed (Story 66.4 AC 2).
  if (error && listableProjects.length === 0) {
    return (
      <div className="h-dvh flex flex-col bg-[var(--bg-page)] transition-colors duration-200">
        {/* Header — same layer as the main header below (RU-09.2.1 v2 #30). */}
        <header className="flex-shrink-0 sticky top-0 z-30 bg-surface-header dark:bg-surface-chrome border-b border-slate-200 dark:border-slate-700/50">
          <div className="content-container flex items-center justify-between px-4 py-3 min-h-16">
            <div className="flex items-center min-w-0 flex-1">
              <BrandLogo />
              <div className="w-px self-stretch bg-gray-200 dark:bg-surface-subtle mx-3" />
              <h1 className="min-w-0 truncate text-base font-semibold text-white dark:text-white">{serverHostname || t('project.title')}</h1>
            </div>
            <div className="flex items-center gap-1 ml-4">
              <LayoutToggleButton className="hidden sm:block!" />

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
                  <div role="menu" className="absolute right-0 top-full mt-2 w-48 bg-white dark:bg-surface-raised rounded-lg shadow-lg border border-gray-300 dark:border-surface-line z-50 py-1">
                    <button role="menuitem" onClick={() => { navigate('/settings'); setOverflowMenuOpen(false); }} className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2">
                      <Settings className="w-4 h-4" />
                      {t('project.settings')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        {/* Error Content */}
        <main className="flex-grow flex flex-col items-center justify-center p-6">
          <AlertCircle className="w-16 h-16 text-red-500 mb-4" aria-hidden="true" />
          <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">
            {t('error.errorOccurred')}
          </h3>
          <p className="text-gray-500 dark:text-gray-300 mb-4 text-center">
            {error}
          </p>
          <button
            onClick={handleRetry}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-surface-page"
          >
            {t('button.retry')}
          </button>
        </main>
      </div>
    );
  }

  return (
    <div className="h-dvh flex flex-col bg-[var(--bg-page)] transition-colors duration-200">
      {/* Header. z-30 sits above the project cards' kebab wrappers (z-10, z-20
          while a card menu is open): the list box makes no stacking context
          (it must not — the cards' fixed confirm dialogs at z-50/z-70 would be
          trapped under this header), so those kebabs compete with the header
          in the page's root layer and, at an equal z, the later-painted card
          would draw over this header's ⋮ menu (RU-09.2.1 v2 #30). */}
      <header className="flex-shrink-0 sticky top-0 z-30 bg-surface-header dark:bg-surface-chrome border-b border-slate-200 dark:border-slate-700/50">
        <div className="content-container flex items-center justify-between px-4 py-3 min-h-16">
          <div className="flex items-stretch min-w-0 flex-1">
            <BrandLogo />
            <div className="w-px self-stretch bg-gray-200 dark:bg-surface-subtle mx-3" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center">
                <h1 className="min-w-0 truncate text-base font-semibold text-white dark:text-white">{serverHostname || t('project.title')}</h1>
                <BackgroundRefreshIndicator
                  isRefreshing={isRefreshing}
                  className="ml-2"
                  listState={{ source: listSource, failed: error !== null }}
                  textClassName="text-white/70"
                />
              </div>
              {serverAddress && (
                <p className="text-xs text-white/60 dark:text-gray-300 font-mono truncate">
                  {serverAddress}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1 ml-4">
            {/* New Project Button - wide screen only */}
            <button
              onClick={() => setIsNewProjectDialogOpen(true)}
              className="hidden sm:inline-flex! items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-100 dark:bg-blue-600 hover:bg-blue-200 dark:hover:bg-blue-500 text-gray-900 dark:text-white text-sm transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('project.newProject')}
            </button>
            <div className="hidden sm:block! w-px h-5 bg-gray-200 dark:bg-surface-subtle ml-2" />
            {hiddenCount > 0 && (
              <button
                onClick={() => setShowHidden(!showHidden)}
                className={`hidden sm:block! p-2 rounded-lg transition-colors ${
                  showHidden
                    ? 'bg-blue-500/20 dark:bg-blue-600 text-blue-300 dark:text-white'
                    : 'hover:bg-white/10 dark:hover:bg-surface-subtle text-white/80 dark:text-gray-200'
                }`}
                aria-label={showHidden ? t('project.hideHidden') : t('project.showHidden', { count: hiddenCount })}
                title={showHidden ? t('project.hideHidden') : t('project.showHidden', { count: hiddenCount })}
              >
                {showHidden ? <Eye className="w-5 h-5" aria-hidden="true" /> : <EyeOff className="w-5 h-5" aria-hidden="true" />}
              </button>
            )}
            {archiveCount > 0 && (
              <button
                onClick={() => setArchivedOpen(true)}
                className="hidden sm:block! p-2 rounded-lg hover:bg-white/10 dark:hover:bg-surface-subtle text-white/80 dark:text-gray-200 transition-colors"
                aria-label={t('project.archive.listButton', { count: archiveCount })}
                title={t('project.archive.listButton', { count: archiveCount })}
                data-testid="archived-projects-button"
              >
                <Archive className="w-5 h-5" aria-hidden="true" />
              </button>
            )}
            <button
              onClick={handleRefresh}
              disabled={isLoading || isRefreshing}
              className="hidden sm:block! p-2 rounded-lg hover:bg-white/10 dark:hover:bg-surface-subtle disabled:opacity-50 text-white/80 dark:text-gray-200"
              aria-label={isLoading || isRefreshing ? t('project.refreshing') : t('project.refresh')}
            >
              <RefreshCw
                className={`w-5 h-5 ${isLoading || isRefreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
            </button>
            <LayoutToggleButton className="hidden sm:block!" />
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
                <div role="menu" className="absolute right-0 top-full mt-2 w-48 bg-white dark:bg-surface-raised rounded-lg shadow-lg border border-gray-300 dark:border-surface-line z-50 py-1">
                  <button role="menuitem" onClick={() => { setIsNewProjectDialogOpen(true); setOverflowMenuOpen(false); }} className="w-full px-4 py-2 text-left text-blue-600 dark:text-blue-400 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2">
                    <Plus className="w-4 h-4" />
                    {t('project.newProject')}
                  </button>
                  {hiddenCount > 0 && (
                    <button role="menuitem" onClick={() => { setShowHidden(!showHidden); setOverflowMenuOpen(false); }} className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2">
                      {showHidden ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
                      <span>{showHidden ? t('project.hideHidden') : t('project.showHidden', { count: hiddenCount })}</span>
                    </button>
                  )}
                  {archiveCount > 0 && (
                    <button role="menuitem" onClick={() => { setArchivedOpen(true); setOverflowMenuOpen(false); }} className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2">
                      <Archive className="w-4 h-4" />
                      <span>{t('project.archive.listButton', { count: archiveCount })}</span>
                    </button>
                  )}
                  <button role="menuitem" onClick={() => { handleRefresh(); setOverflowMenuOpen(false); }} disabled={isLoading || isRefreshing} className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle disabled:opacity-50 flex items-center gap-2">
                    <RefreshCw className={`w-4 h-4 ${isLoading || isRefreshing ? 'animate-spin' : ''}`} />
                    {t('project.refresh')}
                  </button>
                  <div className="border-t border-gray-300 dark:border-surface-line my-1" />
                  <button role="menuitem" onClick={() => { navigate('/settings'); setOverflowMenuOpen(false); }} className="w-full px-4 py-2 text-left text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle flex items-center gap-2">
                    <Settings className="w-4 h-4" />
                    {t('project.settings')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <SafeRestartBanner />
      <DiskSpaceBanner />
      <WeakPasswordBanner />

      {/* Main Content */}
      <main className="flex-1 overflow-auto" role="main">
        <div className="content-container p-4">
        {/* Mass-loss alert banner (Story 49.5) — home is the surface the owner always passes */}
        <BackupLossAlertBanner autoLoad />

        {/* Story BS-35 (AC20): a relocation the tool could not finish — undo it from here. */}
        {unfinishedRelocations && unfinishedRelocations.length > 0 && (
          <UnfinishedRelocationBanner
            unfinished={unfinishedRelocations}
            runs={relocationRuns ?? {}}
            onUndo={undoRelocation}
            removableNames={removableRelocationNames}
            onRemove={removeRelocationNames}
          />
        )}

        {/* Loading State */}
        {isLoading && <ProjectListPageSkeleton />}

        {/* Empty State */}
        {!isLoading && visibleProjects.length === 0 && (
          <div className="flex flex-col items-center justify-center py-24 px-6 animate-in fade-in duration-500">
            <EmptyStateIcon icon={FolderOpen} size="lg" className="mb-8" />
            <h3 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">
              {t('project.empty.title')}
            </h3>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-8 max-w-xs text-center leading-relaxed">
              {t('project.empty.description')}
            </p>
            <button
              onClick={() => setIsNewProjectDialogOpen(true)}
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-blue-500 hover:bg-blue-600 active:bg-blue-700 text-white rounded-xl text-sm font-medium shadow-sm shadow-blue-500/25 hover:shadow-md hover:shadow-blue-500/30 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-surface-page"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('project.createNewProject')}
            </button>
          </div>
        )}

        {/* Hami — the representative (BS-45): first on the page, same visibility as the summary bar */}
        {/* BS-47: the assistant can be turned off in Settings › General. */}
        {!isLoading && visibleProjects.length > 0 && assistantEnabled && <HamiCard />}

        {/* Dashboard Summary Bar */}
        {!isLoading && visibleProjects.length > 0 && (
          <DashboardSummaryBar totals={totals} projectCount={visibleProjects.length} dim={totalsDimmed} />
        )}

        {/* Project Grid */}
        {!isLoading && visibleProjects.length > 0 && (() => {
          const renderProjectCard = (project: (typeof visibleProjects)[number]) => (
            <ProjectCard
              key={project.projectSlug}
              project={project}
              onClick={handleProjectClick}
              onDelete={handleProjectDelete}
              onInstallMethodology={handleInstallMethodology}
              onTransitionMethodology={handleTransitionMethodology}
              onHide={hideProject}
              onUnhide={showHidden ? unhideProject : undefined}
              isHidden={!!project.hidden}
              onPin={pinProject}
              onUnpin={unpinProject}
              onRelocate={openRelocation}
              onArchive={openArchive}
              methodologyBundles={methodologyBundles}
              dashboardStatus={getProjectStatus(project.projectSlug)}
              statusCheck={projectStatusCheck(project.projectSlug)}
              dim={listDimmed}
              closesUnfinishedRelocation={closesUnfinishedRelocation(project.projectSlug)}
            />
          );
          const renderSection = (section: ProjectSectionKey, label: string, icon: ReactNode) => {
            const items = projectSections[section];
            if (items.length === 0) return null;
            const collapsed = collapsedSections[section];
            return (
              <div className="space-y-2" data-testid={`${section}-projects-section`}>
                {/* Section header = label + rule; cards below keep full grid width */}
                <button
                  onClick={() => toggleSectionCollapsed(section)}
                  aria-expanded={!collapsed}
                  className="w-full flex items-center gap-2 py-1 text-xs font-medium text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white transition-colors"
                  data-testid={`${section}-projects-toggle`}
                >
                  <ChevronDown
                    className={`w-3.5 h-3.5 transition-transform ${collapsed ? '-rotate-90' : ''}`}
                    aria-hidden="true"
                  />
                  {icon}
                  {label}
                  <span className="text-gray-400 dark:text-gray-500">{items.length}</span>
                  <span className="flex-1 h-px bg-gray-300 dark:bg-surface-line" aria-hidden="true" />
                </button>
                {!collapsed && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                    {items.map(renderProjectCard)}
                  </div>
                )}
              </div>
            );
          };
          return (
            <>
              {/* Sort control */}
              <div className="flex justify-end mb-2">
                <label className="inline-flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-300">
                  <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                  <select
                    value={sortOrder}
                    onChange={(e) => handleSortChange(e.target.value as ProjectSortOrder)}
                    aria-label={t('project.sortLabel')}
                    className="text-xs bg-transparent text-gray-600 dark:text-gray-300 border border-gray-300 dark:border-surface-line rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-surface-raised cursor-pointer"
                    data-testid="project-sort-select"
                  >
                    <option value="recent">{t('project.sortRecent')}</option>
                    <option value="name">{t('project.sortName')}</option>
                  </select>
                </label>
              </div>

              <div className="space-y-6">
                {renderSection('pinned', t('project.pinnedSection'), <Pin className="w-3.5 h-3.5" aria-hidden="true" />)}
                {renderSection('active', t('project.activeSection'), <span className="w-2 h-2 rounded-full bg-green-500" aria-hidden="true" />)}
                {renderSection('unread', t('project.unreadSection'), <span className="w-2 h-2 rounded-full bg-blue-500" aria-hidden="true" />)}
                {/* Rest is a section like the others, even when it's the only one
                    (mobile feedback, 2026-09-24) */}
                {renderSection('rest', t('project.restSection'), <span className="w-2 h-2 rounded-full bg-gray-400 dark:bg-gray-600" aria-hidden="true" />)}
              </div>
            </>
          );
        })()}
        </div>
      </main>

      {/* Footer */}
      <footer className="flex-shrink-0 border-t border-gray-300 dark:border-surface-line bg-[var(--bg-footer)] px-4 py-2">
        <div className="content-container flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
          <span>Hammoc{serverVersion ? ` v${serverVersion}` : ''}</span>
          <button
            onClick={handleLogout}
            className="hover:text-red-500 dark:hover:text-red-400 transition-colors"
          >
            {t('project.logout')}
          </button>
        </div>
      </footer>

      {/* Story BS-35: project relocation dialog. A move keeps running when it closes. */}
      {relocateProject && <ProjectRelocationDialog project={relocateProject} onClose={() => setRelocateProject(null)} />}
      {archiveProject && (
        <ProjectArchiveDialog
          project={archiveProject}
          onClose={() => setArchiveProject(null)}
          onArchived={handleArchivesChanged}
        />
      )}
      {archivedOpen && <ArchivedProjectsDialog onClose={() => setArchivedOpen(false)} onChanged={handleArchivesChanged} />}

      {/* New Project Dialog */}
      <NewProjectDialog
        isOpen={isNewProjectDialogOpen}
        onClose={() => setIsNewProjectDialogOpen(false)}
        onSuccess={handleNewProjectSuccess}
      />
    </div>
  );
}
