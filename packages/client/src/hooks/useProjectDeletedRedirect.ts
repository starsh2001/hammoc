/**
 * RU-09.1.1 v2 #29: a project deleted on another screen (or by a tool) leaves every address
 * under `/project/<slug>` pointing at nothing. A screen showing one goes back to the project
 * list and says why with a toast — the deletion counterpart of following a relocated project
 * (useProjectRelocationRedirect). The screen that deleted it is the project list itself.
 */
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { ProjectListChangeEvent } from '@hammoc/shared';
import { getSocket } from '../services/socket';

/** The project slug of a `/project/<slug>[/...]` address, or null. */
export function projectSlugOfAddress(pathname: string): string | null {
  const prefix = '/project/';
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf('/');
  const slug = slash < 0 ? rest : rest.slice(0, slash);
  return slug ? decodeURIComponent(slug) : null;
}

export function useProjectDeletedRedirect(): void {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    const socket = getSocket();
    const onListChange = (event: ProjectListChangeEvent) => {
      if (event.change !== 'deleted' || projectSlugOfAddress(pathnameRef.current) !== event.projectSlug) return;
      navigate('/', { replace: true });
      toast.info(t('project.deletedElsewhere'));
    };
    socket.on('project:list-change', onListChange);
    return () => {
      socket.off('project:list-change', onListChange);
    };
  }, [navigate, t]);
}
