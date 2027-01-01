/**
 * ProjectCard - Displays a single project card with context menu
 * [Source: Story 3.2 - Task 3]
 */

import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { MessageSquare, Clock, MoreVertical, Trash2, Wand2, ArrowLeftRight, EyeOff, Eye, AlertTriangle, Pin, PinOff, FolderInput, Archive } from 'lucide-react';
import type { ProjectInfo, DashboardProjectStatus, Methodology, MethodologyBundle } from '@hammoc/shared';
import { formatRelativeTime, formatProjectPath } from '../utils/formatters';
import { getMethodologyBadge } from '../utils/methodologyPresentation';
import { visibleBounds } from '../utils/visibleBounds';
import { ConfirmModal } from './ConfirmModal';
import { MethodologyTransitionDialog } from './MethodologyTransitionDialog';
import { ProjectStatusIndicators } from './projectStatus/ProjectStatusIndicators';
import type { ProjectStatusCheck } from '../hooks/useDashboard';

// mt-1 / mb-1 between the ⋮ button and its menu, and the space kept free at
// the edge of the visible area the menu has to fit in.
const MENU_GAP = 4;
const MENU_MARGIN = 8;

/**
 * Where the ⋮ menu opens: below the button, above it, or — when neither side
 * has room for the whole menu (a low landscape phone) — at `top` px inside the
 * menu's positioned wrapper, pushed into the visible area over the button.
 */
type MenuPlacement = { side: 'down' } | { side: 'up' } | { side: 'shifted'; top: number };

interface ProjectCardProps {
  project: ProjectInfo;
  onClick: (projectSlug: string) => void;
  onDelete?: (projectSlug: string, deleteFiles?: boolean) => void;
  onInstallMethodology?: (projectSlug: string, methodology: Methodology, version: string) => void;
  onTransitionMethodology?: (
    projectSlug: string,
    target: Methodology,
    archivePaths: string[],
    version?: string,
  ) => void;
  onHide?: (projectSlug: string) => void;
  onUnhide?: (projectSlug: string) => void;
  isHidden?: boolean;
  onPin?: (projectSlug: string) => void;
  onUnpin?: (projectSlug: string) => void;
  /** Story BS-35: open the "Move location…" dialog for this project. */
  onRelocate?: (projectSlug: string) => void;
  /** ISSUE-195: open the "Archive…" dialog for this project. */
  onArchive?: (projectSlug: string) => void;
  methodologyBundles?: MethodologyBundle[];
  dashboardStatus?: DashboardProjectStatus;
  /** Story 66.4 (AC 3): whether the status row is confirmed — not confirmed, the card says so instead of it. */
  statusCheck?: ProjectStatusCheck;
  /**
   * Story 66.4 (AC 1): the list is being re-read — the card is dimmed, all but its status line
   * (which says its own state; opacity multiplies, so the line stays outside the dimmed parts).
   */
  dim?: boolean;
  /** RU-09.1.1 v2 #80: the delete closes an unfinished move of this project — the dialog says so. */
  closesUnfinishedRelocation?: boolean;
}

export function ProjectCard({ project, onClick, onDelete, onInstallMethodology, onTransitionMethodology, onHide, onUnhide, isHidden, onPin, onUnpin, onRelocate, onArchive, methodologyBundles = [], dashboardStatus, statusCheck = 'confirmed', dim = false, closesUnfinishedRelocation = false }: ProjectCardProps) {
  const { t } = useTranslation('common');
  const [menuOpen, setMenuOpen] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [showInstallConfirm, setShowInstallConfirm] = useState(false);
  const [showTransitionDialog, setShowTransitionDialog] = useState(false);
  const [selectedMethodology, setSelectedMethodology] = useState<Methodology>(methodologyBundles[0]?.methodology ?? 'none');
  const [selectedVersion, setSelectedVersion] = useState(methodologyBundles[0]?.versions[0] ?? '');
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuListRef = useRef<HTMLDivElement>(null);
  const [menuPlacement, setMenuPlacement] = useState<MenuPlacement | null>(null);
  // The live dashboard status carries the same server count as the project
  // list (dashboardService copies ProjectInfo.sessionCount) but is pushed on
  // every session change, while the list is only refetched on mount/reconnect.
  // Read the live value so the card never lags the summary total; fall back to
  // the list value until the first status arrives — and whenever the held status is not confirmed
  // (being checked, or the check failed): an old live value would read as current (Story 66.4).
  const sessionCount = (statusCheck === 'confirmed' ? dashboardStatus?.totalSessionCount : undefined) ?? project.sessionCount;
  const dimmed = `transition-opacity ${dim ? 'opacity-60' : ''}`;

  const handleClick = () => {
    if (!menuOpen) {
      onClick(project.projectSlug);
    }
  };

  const handleMenuToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen((prev) => !prev);
  };

  const handleHideClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    if (isHidden) {
      onUnhide?.(project.projectSlug);
    } else {
      onHide?.(project.projectSlug);
    }
  };

  const handlePinClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    if (project.pinned) {
      onUnpin?.(project.projectSlug);
    } else {
      onPin?.(project.projectSlug);
    }
  };

  const handleRelocateClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onRelocate?.(project.projectSlug);
  };

  const handleArchiveClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    onArchive?.(project.projectSlug);
  };

  const handleDeleteClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    setShowDeleteConfirm(true);
  };

  const handleInstallClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    const first = methodologyBundles[0];
    setSelectedMethodology(first?.methodology ?? 'none');
    setSelectedVersion(first?.versions[0] ?? '');
    setShowInstallConfirm(true);
  };

  const handleInstallMethodologyChange = (m: Methodology) => {
    setSelectedMethodology(m);
    const bundle = methodologyBundles.find((b) => b.methodology === m);
    setSelectedVersion(bundle?.versions[0] ?? '');
  };

  const handleInstallConfirm = () => {
    setShowInstallConfirm(false);
    if (selectedMethodology !== 'none' && selectedVersion) {
      onInstallMethodology?.(project.projectSlug, selectedMethodology, selectedVersion);
    }
  };

  const handleInstallCancel = () => {
    setShowInstallConfirm(false);
  };

  const handleTransitionClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuOpen(false);
    setShowTransitionDialog(true);
  };

  const handleDeleteConfirm = () => {
    setShowDeleteConfirm(false);
    onDelete?.(project.projectSlug, deleteFiles);
    setDeleteFiles(false);
  };

  const handleDeleteCancel = () => {
    setShowDeleteConfirm(false);
    setDeleteFiles(false);
  };

  // Close menu on outside click
  const handleOutsideClick = useCallback((e: MouseEvent) => {
    if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
      setMenuOpen(false);
    }
  }, []);

  useEffect(() => {
    if (menuOpen) {
      document.addEventListener('mousedown', handleOutsideClick);
      return () => document.removeEventListener('mousedown', handleOutsideClick);
    }
  }, [menuOpen, handleOutsideClick]);

  // Escape closes the menu too, through the app's shared overlay stack (the topmost
  // open layer takes the key) — the card's own key handling only opens it.
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useOverlayEscape(menuOpen, closeMenu);

  // The card sits in the list's scroll box, and an absolute menu cannot paint
  // past it: always opening below cut the lower items off on a card near the
  // bottom edge. Measure the visible area (the window cut down by the clipping
  // ancestors) and the menu's real height: open
  // below if it fits, else above if it fits, else push it into the visible area
  // over the button. The menu is never shortened — every item stays in view
  // without scrolling the list or the menu.
  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuPlacement(null);
      return;
    }
    if (!menuButtonRef.current || !menuListRef.current || !menuRef.current) return;
    const button = menuButtonRef.current.getBoundingClientRect();
    const bounds = visibleBounds(menuButtonRef.current);
    const height = menuListRef.current.offsetHeight;
    if (button.bottom + MENU_GAP + height <= bounds.bottom - MENU_MARGIN) {
      setMenuPlacement({ side: 'down' });
    } else if (button.top - MENU_GAP - height >= bounds.top + MENU_MARGIN) {
      setMenuPlacement({ side: 'up' });
    } else {
      // Bottom edge inside the visible area; a menu taller than the whole area
      // keeps its top edge in view instead.
      const viewportTop = Math.max(bounds.top, bounds.bottom - MENU_MARGIN - height);
      setMenuPlacement({ side: 'shifted', top: viewportTop - menuRef.current.getBoundingClientRect().top });
    }
  }, [menuOpen]);

  // Methodology badge (Epic 43): generalized from the former BMad-only badge.
  // Defensive lookup returns null for none/unknown/undefined (stale fixtures).
  const methodologyBadge = getMethodologyBadge(project.methodology);

  // Coexisting markers (Story 48.3). The field only ships when 2+ markers were
  // found, so its presence IS the condition. The "active" name comes from the
  // EFFECTIVE methodology, matching the badge above it — a warning quoting a
  // different value would contradict the badge inside one card. `none` has no
  // badge, so it falls back to the picker's word for it rather than leaking the
  // raw enum (a project can carry markers AND a manual override of 'none').
  const hasMultipleMethodologies = !!project.detectedMethodologies;
  const activeMethodologyLabel = methodologyBadge?.label ?? t('methodologyPicker.none');

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        onClick={handleClick}
        onKeyDown={(e) => {
          // Only the card's OWN key presses open it: Enter/Space on the kebab
          // button or a menu item bubbles up here and must keep its native
          // activation instead of being swallowed into a navigation.
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleClick();
          }
        }}
        className={`relative w-full text-left bg-gray-50 dark:bg-surface-card rounded-lg border border-gray-300 dark:border-surface-line-card p-4 transition-all duration-200 hover:shadow-md hover:border-gray-300 dark:hover:border-surface-line-card-hover focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-surface-page cursor-pointer ${menuOpen ? 'z-20' : ''}`}
        aria-label={t('project.ariaLabel', { name: project.originalPath.split(/[/\\]/).filter(Boolean).pop() || project.originalPath, count: sessionCount })}
      >
        {/* Kebab menu. A hidden card is dimmed on its button and body, never on
            this root: opacity < 1 makes the root a stacking context that traps
            the menu under the cards painted after it. The open card is lifted
            (z-20 above) so its menu also clears the neighbours' z-10 kebabs. */}
        {(onDelete || onInstallMethodology || onTransitionMethodology || onHide || onUnhide || onPin || onUnpin || onRelocate || onArchive) && (
          <div ref={menuRef} className="absolute top-2 right-2 z-10">
            <button
              ref={menuButtonRef}
              type="button"
              onClick={handleMenuToggle}
              aria-label={t('project.menu')}
              aria-expanded={menuOpen}
              className={`p-1 rounded-md text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors ${isHidden ? 'opacity-50' : ''}`}
            >
              <MoreVertical className="w-4 h-4" aria-hidden="true" />
            </button>

            {menuOpen && (
              <div
                ref={menuListRef}
                className={`absolute right-0 ${menuPlacement?.side === 'up' ? 'bottom-full mb-1' : menuPlacement?.side === 'shifted' ? '' : 'top-full mt-1'} w-40 bg-white dark:bg-surface-raised rounded-md shadow-lg border border-gray-300 dark:border-surface-line py-1`}
                style={
                  !menuPlacement
                    ? { visibility: 'hidden' }
                    : menuPlacement.side === 'shifted'
                      ? { top: menuPlacement.top }
                      : undefined
                }
                data-placement={menuPlacement?.side}
                role="menu"
              >
                {/* Gated on installable bundles like the switch item below — with an
                    empty bundle list the install modal would seed methodology 'none'
                    and dead-end (raw-enum message, confirm is a silent no-op). A
                    methodology folder the server could not read is not "none":
                    no install is offered over it (RU-04.1 #35). */}
                {onInstallMethodology && project.methodology === 'none' && methodologyBundles.length > 0 &&
                  !project.unreadableMethodologyMarkers?.length && (
                  <button
                    type="button"
                    onClick={handleInstallClick}
                    role="menuitem"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors"
                  >
                    <Wand2 className="w-4 h-4" aria-hidden="true" />
                    {t('project.installMethodology')}
                  </button>
                )}
                {/* Switch is available for active-methodology projects (archive/replace)
                    AND for none projects when something is installable — the latter is the
                    round-trip return leg (restore from archive, or fresh install via the
                    archive-aware flow). Without it, an archived methodology could never
                    be restored through the UI. */}
                {onTransitionMethodology && (project.methodology !== 'none' || methodologyBundles.length > 0) && (
                  <button
                    type="button"
                    onClick={handleTransitionClick}
                    role="menuitem"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors"
                  >
                    <ArrowLeftRight className="w-4 h-4" aria-hidden="true" />
                    {t('methodologyTransition.menuLabel')}
                  </button>
                )}
                {(onPin || onUnpin) && (
                  <button
                    type="button"
                    onClick={handlePinClick}
                    role="menuitem"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle transition-colors"
                  >
                    {project.pinned ? <PinOff className="w-4 h-4" aria-hidden="true" /> : <Pin className="w-4 h-4" aria-hidden="true" />}
                    <span>{project.pinned ? t('project.unpin') : t('project.pin')}</span>
                  </button>
                )}
                {(onHide || onUnhide) && (
                  <button
                    type="button"
                    onClick={handleHideClick}
                    role="menuitem"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle transition-colors"
                  >
                    {isHidden ? <Eye className="w-4 h-4" aria-hidden="true" /> : <EyeOff className="w-4 h-4" aria-hidden="true" />}
                    <span>{isHidden ? t('project.unhide') : t('project.hide')}</span>
                  </button>
                )}
                {onRelocate && (
                  <button
                    type="button"
                    onClick={handleRelocateClick}
                    role="menuitem"
                    data-testid="project-menu-relocate"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle transition-colors"
                  >
                    <FolderInput className="w-4 h-4" aria-hidden="true" />
                    {t('project.relocate')}
                  </button>
                )}
                {onArchive && (
                  <button
                    type="button"
                    onClick={handleArchiveClick}
                    role="menuitem"
                    data-testid="project-menu-archive"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-surface-subtle transition-colors"
                  >
                    <Archive className="w-4 h-4" aria-hidden="true" />
                    {t('project.archive.menu')}
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    onClick={handleDeleteClick}
                    role="menuitem"
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                    {t('project.deleteProject')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div className={isHidden ? 'opacity-50' : undefined}>
          <div className={dimmed} data-testid="project-card-dimmable">
          {/* Full path + methodology badge */}
          <div className="flex items-center gap-1.5 pr-6 mb-1">
            {project.pinned && (
              <Pin
                className="w-3 h-3 flex-shrink-0 text-amber-500 dark:text-amber-400"
                aria-label={t('project.pinnedBadge')}
                data-testid="project-pinned-icon"
              />
            )}
            {methodologyBadge && (
              <span className={`flex-shrink-0 inline-flex items-center px-1 py-0 rounded text-[10px] leading-[14px] font-medium ${methodologyBadge.colorClass}`}>
                {methodologyBadge.label}
              </span>
            )}
            {/* The full path, folded at the FRONT when the card is too narrow:
                the line runs right-to-left so the ellipsis lands on the left and
                the tail (the folders that tell same-named projects apart) stays
                visible, while the isolated LTR span keeps the separators in
                order. The title shows the original path on hover. */}
            <p
              dir="rtl"
              title={project.originalPath}
              data-testid="project-card-path"
              className="text-xs text-gray-500 dark:text-gray-400 truncate text-left"
            >
              <bdi dir="ltr">{formatProjectPath(project.originalPath)}</bdi>
            </p>
          </div>

          {/* Multiple methodology markers (Story 48.3). Deliberately NOT role="alert":
              a card is static content and a list mounts many at once, so a live
              region would shove the whole list at a screen reader on every load.
              The wording itself states the condition, so color and icon are not
              load-bearing. */}
          {hasMultipleMethodologies && (
            <div className="flex items-center gap-1 pr-6 mb-1 text-[11px] text-amber-700 dark:text-amber-400">
              <AlertTriangle className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
              <span className="truncate">
                {t('methodologyPicker.multipleDetectedShort', { active: activeMethodologyLabel })}
              </span>
            </div>
          )}

          {/* Project Name */}
          <h3 className="font-medium text-gray-900 dark:text-white truncate pr-6">
            {project.originalPath.split(/[/\\]/).filter(Boolean).pop() || project.originalPath}
          </h3>
          </div>

          {/* Dashboard Status Indicators — never dimmed with the list (Story 66.4) */}
          <ProjectStatusIndicators status={dashboardStatus} check={statusCheck} />

          {/* Meta Information */}
          <div className={`flex items-center justify-between text-sm text-gray-500 dark:text-gray-300 mt-2 ${dimmed}`} data-testid="project-card-meta">
            {/* Session Count */}
            <div className="flex items-center gap-1.5">
              <MessageSquare className="w-4 h-4" aria-hidden="true" />
              <span>{sessionCount}</span>
            </div>

            {/* Last Modified */}
            <div className="flex items-center gap-1.5">
              <Clock className="w-4 h-4" aria-hidden="true" />
              <span>{formatRelativeTime(project.lastModified)}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Delete confirmation modal */}
      <ConfirmModal
        isOpen={showDeleteConfirm}
        title={t('project.deleteTitle')}
        message={t('project.deleteMessage')}
        confirmText={t('button.delete')}
        cancelText={t('button.cancel')}
        variant="danger"
        onConfirm={handleDeleteConfirm}
        onCancel={handleDeleteCancel}
      >
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={deleteFiles}
            onChange={(e) => setDeleteFiles(e.target.checked)}
            className="w-4 h-4 rounded border-gray-300 dark:border-surface-line-strong text-red-600 focus:ring-red-500 dark:bg-surface-subtle"
          />
          <span className="text-sm text-gray-700 dark:text-gray-200">
            {t('project.deleteFiles')}
          </span>
        </label>
        {deleteFiles && (
          <p className="mt-1.5 text-xs text-red-500 dark:text-red-400">
            {t('project.deleteFilesWarning')}
          </p>
        )}
        {/* RU-09.1.1 v2 #27·#30: the delete stops these, it does not refuse — the live counts say what. */}
        {(dashboardStatus?.activeSessionCount ?? 0) > 0 && (
          <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400" data-testid="delete-stops-turns">
            {t('project.deleteStopsTurns', { count: dashboardStatus!.activeSessionCount })}
          </p>
        )}
        {(dashboardStatus?.terminalCount ?? 0) > 0 && (
          <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400" data-testid="delete-closes-terminals">
            {t('project.deleteClosesTerminals', { count: dashboardStatus!.terminalCount })}
          </p>
        )}
        {closesUnfinishedRelocation && (
          <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400" data-testid="delete-closes-relocation">
            {t(deleteFiles ? 'project.deleteClosesRelocation' : 'project.deleteClosesRelocationKeepsFolder')}
          </p>
        )}
      </ConfirmModal>

      {/* Methodology install confirmation modal (Story 43.4) */}
      <ConfirmModal
        isOpen={showInstallConfirm}
        title={t('methodologyPicker.installTitle')}
        message={t('methodologyPicker.installMessage', {
          methodology: getMethodologyBadge(selectedMethodology)?.label ?? selectedMethodology,
        })}
        confirmText={t('button.install')}
        cancelText={t('button.cancel')}
        onConfirm={handleInstallConfirm}
        onCancel={handleInstallCancel}
      >
        {methodologyBundles.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <label htmlFor="methodology-install-select" className="text-sm text-gray-700 dark:text-gray-200 whitespace-nowrap w-16">
                {t('methodologyPicker.label')}
              </label>
              <select
                id="methodology-install-select"
                value={selectedMethodology}
                onChange={(e) => handleInstallMethodologyChange(e.target.value as Methodology)}
                className="flex-1 px-2 py-1.5 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-subtle text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {methodologyBundles.map((b) => (
                  <option key={b.methodology} value={b.methodology}>
                    {getMethodologyBadge(b.methodology)?.label ?? b.methodology}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor="methodology-install-version" className="text-sm text-gray-700 dark:text-gray-200 whitespace-nowrap w-16">
                {t('methodologyPicker.version')}
              </label>
              <select
                id="methodology-install-version"
                value={selectedVersion}
                onChange={(e) => setSelectedVersion(e.target.value)}
                className="flex-1 px-2 py-1.5 text-sm rounded-md border border-gray-300 dark:border-surface-line-strong bg-white dark:bg-surface-subtle text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {(methodologyBundles.find((b) => b.methodology === selectedMethodology)?.versions ?? []).map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            </div>
          </div>
        )}
      </ConfirmModal>

      {/* Methodology transition dialog (Story 43.5) */}
      {onTransitionMethodology && (
        <MethodologyTransitionDialog
          isOpen={showTransitionDialog}
          projectSlug={project.projectSlug}
          activeMethodology={project.methodology}
          bundles={methodologyBundles}
          onClose={() => setShowTransitionDialog(false)}
          onConfirm={(target, archivePaths, version) =>
            onTransitionMethodology(project.projectSlug, target, archivePaths, version)
          }
        />
      )}
    </>
  );
}
