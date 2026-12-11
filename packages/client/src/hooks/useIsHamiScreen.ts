/**
 * Story 63.5: where Hami's tab and news go — the chat page's route (its quick panel
 * holds the Hami tab) and Hami's own screens (the residence's pages and
 * conversations), which show no Hami window, bubble or small alert.
 */

import { matchPath } from 'react-router-dom';
import { useProjectStore } from '../stores/projectStore';

export const CHAT_ROUTE = '/project/:projectSlug/session/:sessionId';

/** The screen at this path is Hami's own. */
export function useIsHamiScreen(pathname: string): boolean {
  const projects = useProjectStore((s) => s.projects);
  const slug = matchPath('/project/:projectSlug/*', pathname)?.params.projectSlug;
  return !!slug && projects.some((p) => p.projectSlug === slug && p.isRepresentativeResidence === true);
}
