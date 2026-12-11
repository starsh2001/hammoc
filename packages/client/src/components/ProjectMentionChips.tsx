/**
 * ProjectMentionChips — the projects picked with `@` (Story 63.4), shown inside the
 * input box above the text while their `@name` is in it. The × drops the pick and
 * its tokens; hovering a chip shows the full path.
 */

import { useTranslation } from 'react-i18next';
import { FolderOpen, X } from 'lucide-react';
import { useProjectStore } from '../stores/projectStore';
import type { ProjectMention } from '../utils/projectMentions';

interface ProjectMentionChipsProps {
  chips: ProjectMention[];
  onRemove: (slug: string) => void;
  /** The message is held for sending (RU-03.2.1 v2 verify17): the picks are not removable. */
  disabled?: boolean;
}

export function ProjectMentionChips({ chips, onRemove, disabled }: ProjectMentionChipsProps) {
  const { t } = useTranslation('common');
  const projects = useProjectStore((s) => s.projects);
  if (chips.length === 0) return null;

  return (
    <ul className="flex min-w-0 flex-wrap gap-1 px-1.5 pt-1.5" aria-label={t('hami.mention.chipsAria')} data-testid="project-mention-chips">
      {chips.map((chip) => (
        <li
          key={chip.slug}
          title={projects.find((p) => p.projectSlug === chip.slug)?.originalPath ?? chip.slug}
          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-cyan-500/10 py-0.5 pl-1.5 pr-0.5 text-xs text-cyan-800 dark:bg-cyan-400/10 dark:text-cyan-200"
          data-testid="project-mention-chip"
        >
          <FolderOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 max-w-[16rem] truncate">{chip.name}</span>
          <button
            type="button"
            onClick={() => onRemove(chip.slug)}
            disabled={disabled || undefined}
            onPointerDown={(e) => e.preventDefault()}
            aria-label={t('hami.mention.remove', { name: chip.name })}
            className="shrink-0 rounded p-0.5 hover:bg-cyan-500/20"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}
