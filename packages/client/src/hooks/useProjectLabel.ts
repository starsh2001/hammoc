/**
 * useProjectLabel — how the Hami lists name a project (Story 63.3): the
 * residence by the assistant's name, a listed project by its folder name. A
 * project the list does not have (left out because its folder is gone, or not
 * loaded on this screen) by the name its row carries — the server knows it for
 * a runner row or item (RU-03.2.2 v2 #29) — and only when that is missing too,
 * by its slug.
 */

import { useCallback } from 'react';
import { useProjectStore } from '../stores/projectStore';
import { useRepresentativeName } from './useRepresentativeName';
import { projectFolderName } from '../utils/projectMentions';

export function useProjectLabel(): (projectSlug: string, rowName?: string) => string {
  const projects = useProjectStore((s) => s.projects);
  const assistantName = useRepresentativeName();
  return useCallback((projectSlug: string, rowName?: string) => {
    const project = projects.find((p) => p.projectSlug === projectSlug);
    if (!project) return rowName || projectSlug;
    if (project.isRepresentativeResidence) return assistantName;
    return projectFolderName(project.originalPath);
  }, [projects, assistantName]);
}
