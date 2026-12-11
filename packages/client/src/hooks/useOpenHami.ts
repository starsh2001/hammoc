/**
 * useOpenHami — go to Hami's screen (its conversation list), creating the residence
 * on first use (Story 60.1 open request — a person's click). Used by the project
 * list's Hami card (its name) and Hami's tab ("Open Hami screen"). One open at a time.
 */

import { useCallback, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { representativeApi } from '../services/api/representative';
import { useProjectStore } from '../stores/projectStore';
import { useRepresentativeName } from './useRepresentativeName';

export function useOpenHami(): { open: () => Promise<void>; opening: boolean } {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const name = useRepresentativeName();
  const [opening, setOpening] = useState(false);
  const busyRef = useRef(false);

  const open = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setOpening(true);
    try {
      const { projectSlug, created } = await representativeApi.open();
      // The chat screen finds its working folder in the project list, so a residence
      // that just came into being must be in the list before we navigate.
      const { projects, fetchProjects } = useProjectStore.getState();
      if (created || !projects.some((p) => p.projectSlug === projectSlug)) {
        await fetchProjects();
      }
      navigate(`/project/${projectSlug}/sessions`);
    } catch {
      toast.error(t('hami.openFailed', { name }));
    } finally {
      busyRef.current = false;
      setOpening(false);
    }
  }, [navigate, name, t]);

  return { open, opening };
}
