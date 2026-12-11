/**
 * Story 60.1: where the representative agent lives.
 *
 * The residence is an ordinary Hammoc project rooted at `~/.hammoc/representative`
 * (honoring `HAMMOC_HOME_OVERRIDE`). It is kept in the project scan so every slug
 * lookup works unchanged; only the surfaces that LIST projects for the user ask
 * {@link isRepresentativeResidenceSlug} and drop it (Epic 60 hard constraint 1).
 *
 * Pure path helpers on purpose — projectService marks scan rows with this, and the
 * residence service (which imports projectService) builds on it, so it must not
 * import either.
 */

import path from 'path';
import { getHammocHomeRoot } from './harnessPaths.js';
import { encodeClaudeProjectSlug, projectSlugKey } from './claudeProjectSlug.js';

/** Absolute path of the residence folder. */
export function getRepresentativeResidencePath(): string {
  return path.join(getHammocHomeRoot(), 'representative');
}

/** The residence's Claude project slug (same encoding the CLI/SDK uses). */
export function getRepresentativeResidenceSlug(): string {
  return encodeClaudeProjectSlug(getRepresentativeResidencePath());
}

/** Is this slug the residence? Key-folded — Windows slugs differ in casing. */
export function isRepresentativeResidenceSlug(projectSlug: string): boolean {
  return projectSlugKey(projectSlug) === projectSlugKey(getRepresentativeResidenceSlug());
}
