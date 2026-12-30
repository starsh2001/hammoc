/**
 * methodologyPresentation - card badge presentation map for methodologies (Epic 43, Story 43.3)
 *
 * Pure data (label + color classes) keyed by the first-class `Methodology`
 * discriminator. Deliberately split from the overview dispatcher
 * (`pages/MethodologyOverview.tsx`): badges ride in the lightweight project-list
 * bundle, while heavy overview components stay in the project-detail bundle —
 * merging them would drag the overview chunk into the list bundle and break code
 * splitting (SM Decision 2).
 *
 * `colorClass` carries ONLY color-related Tailwind classes. The structural badge
 * classes (layout/sizing/typography) stay in ProjectCard so the existing BMad
 * badge renders byte-for-byte identically after generalization.
 *
 * A consumer epic adds a methodology badge by appending one row here — no other
 * change needed.
 */

import type { Methodology } from '@hammoc/shared';

export interface MethodologyBadge {
  /** Brand proper noun shown in the badge (not i18n'd — SM Decision 4). */
  label: string;
  /** Color-only Tailwind classes; structural classes live in ProjectCard. */
  colorClass: string;
}

const METHODOLOGY_BADGES: Partial<Record<Methodology, MethodologyBadge>> = {
  bmad: {
    label: 'BMad v4',
    colorClass: 'bg-blue-100 dark:bg-blue-900 text-blue-800 dark:text-blue-200',
  },
  grovespec: {
    label: 'GroveSpec',
    colorClass: 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200',
  },
  weavedoc: {
    // Violet, not amber: it matches the WeaveDoc overview accent, and amber
    // already means "needs attention" inside that overlay (human-turn card,
    // parseErrors banner, stale documents) — a methodology identity color must
    // not collide with a warning color on the same screen (ISSUE-127).
    label: 'WeaveDoc',
    colorClass: 'bg-violet-100 dark:bg-violet-900 text-violet-800 dark:text-violet-200',
  },
};

/**
 * Resolve the badge for a methodology, or `null` when none should render.
 *
 * `none`, unknown values, and `undefined` (stale fixtures / not-yet-loaded
 * projects) all fall through to `null` — the lookup is defensive so a project
 * without a valid methodology simply shows no badge.
 */
export function getMethodologyBadge(m: Methodology): MethodologyBadge | null {
  return METHODOLOGY_BADGES[m] ?? null;
}
