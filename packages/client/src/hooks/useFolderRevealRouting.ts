/**
 * Story BS-48: bring a file explorer on screen for a folder link. The explorer showing
 * the project takes the request itself (expands, focuses, enters the folder); this hook
 * only decides which explorer that is:
 * - a conversation of that project with the regular quick panel → its files tab;
 * - that project's file explorer tab already open → nothing to do;
 * - anywhere else (Hami's conversation, whose panel has no files tab, another screen,
 *   another project's link) → that project's file explorer tab.
 * The file editor covers the page and an overlaid quick panel, so it makes way (asking first
 * over unsaved edits); a quick panel docked beside it stays in view and leaves it open.
 * Mounted once in AppContent, inside the router.
 */
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useFolderRevealStore } from '../stores/folderRevealStore';
import { usePanelStore } from '../stores/panelStore';
import { useProjectStore } from '../stores/projectStore';
import { useFileStore } from '../stores/fileStore';
import { projectSlugOfAddress } from './useProjectDeletedRedirect';
import { useIsMobile } from './useIsMobile';

/** The page width a docked quick panel leaves at least — narrower, and the panel overlays it. */
const MIN_CONTENT_WIDTH = 480;

export function useFolderRevealRouting(): void {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const isMobile = useIsMobile();
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const request = useFolderRevealStore((s) => s.request);

  useEffect(() => {
    if (!request) return;
    const { projectSlug, path } = request;
    const current = pathnameRef.current;
    const editor = useFileStore.getState();
    if (projectSlugOfAddress(current) === projectSlug) {
      // `/project/<slug>/<screen>[/...]`
      const screen = current.split('/')[3];
      if (screen === 'files') {
        editor.yieldToFolderReveal(projectSlug, path);
        return;
      }
      if (screen === 'session') {
        const project = useProjectStore.getState().projects.find((p) => p.projectSlug === projectSlug);
        if (!project?.isRepresentativeResidence) {
          const panel = usePanelStore.getState();
          panel.openPanel('files');
          if (isMobileRef.current || window.innerWidth - panel.panelWidth < MIN_CONTENT_WIDTH) {
            editor.yieldToFolderReveal(projectSlug, path);
          }
          return;
        }
      }
    }
    editor.yieldToFolderReveal(projectSlug, path);
    navigate(`/project/${encodeURIComponent(projectSlug)}/files`);
  }, [request, navigate]);
}
