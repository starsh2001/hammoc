/**
 * GroveSpec upgrade (Story BS-52) — Hammoc moves a project's GroveSpec onto a
 * newer bundled version. The runtime and the skills are replaced; when the move
 * crosses a format (0.x → 1.0), the bundled runtime's own `grovespec migrate`
 * moves the records. Each step is a commit of its own, as GroveSpec's upgrade
 * notes ask, and a refused step takes the branch back to where it started.
 */

/** A newer bundled GroveSpec than the one a project carries. */
export interface GrovespecUpgradeOffer {
  /** The project's `.grovespec/VERSION`. */
  from: string;
  /** The newest bundled version. */
  to: string;
  /** True when the move crosses a format: the records are migrated too (never without a config — no records yet). */
  migrates: boolean;
}

/** `POST /api/projects/:projectSlug/grovespec-upgrade` body. */
export interface GrovespecUpgradeRequest {
  /** A bundled version newer than the installed one; the newest when absent. */
  version?: string;
}

/** One commit the upgrade made. */
export interface GrovespecUpgradeCommit {
  sha: string;
  subject: string;
}

/**
 * The migrations a format-1 project goes through, in order (GroveSpec 1.0 upgrade
 * notes): `packages` stamps format 2, `specs` renames the nodes TASK-N → SPEC-N.
 */
export const GROVESPEC_UPGRADE_MIGRATIONS = ['changelog', 'issues', 'packages', 'specs'] as const;
export type GrovespecUpgradeMigration = (typeof GROVESPEC_UPGRADE_MIGRATIONS)[number];

/**
 * Why nothing changed:
 * - `not-installed` — no readable `.grovespec/VERSION`;
 * - `up-to-date` — no newer bundled version (or the asked one is not newer);
 * - `busy` — a turn, a queued chain item or a script runner is live in the project;
 * - `not-a-repository` / `no-commit` — the project folder is not in a git
 *   repository, or the repository has no commit yet;
 * - `staged` — the index holds staged changes (they would ride along in the upgrade's commits);
 * - `dirty-runtime` — uncommitted changes to the runtime or the skills it replaces;
 * - `files` — the new runtime could not be put in place (`lines` say why); the old one was put back;
 * - `migration` — the bundled runtime's `migrate` refused (`lines` say why, `step` which one);
 * - `dirty-records` — the bundled runtime's `migrate` refused over uncommitted changes
 *   to files it moves (the specs, the tree, the brief…): nothing of the old model is in
 *   flight, committing them or setting them aside is the whole answer (`lines` are
 *   GroveSpec's words with the files, `step` which migration);
 * - `git` — a git step failed (`lines` carry git's words).
 */
export type GrovespecUpgradeRefusalReason =
  | 'not-installed'
  | 'up-to-date'
  | 'busy'
  | 'not-a-repository'
  | 'no-commit'
  | 'staged'
  | 'dirty-runtime'
  | 'files'
  | 'migration'
  | 'dirty-records'
  | 'git';

export interface GrovespecUpgradeDone {
  upgraded: true;
  from: string;
  to: string;
  /** The commits made, oldest first. */
  commits: GrovespecUpgradeCommit[];
}

export interface GrovespecUpgradeRefused {
  upgraded: false;
  reason: GrovespecUpgradeRefusalReason;
  /** What was in the way, verbatim — the runtime's or git's lines, or the paths at issue. */
  lines: string[];
  /** The migration that refused (`reason: 'migration'` or `'dirty-records'`). */
  step?: GrovespecUpgradeMigration;
  /**
   * Set when commits had already been made: `done` — they were undone and the
   * branch is back at `start`; `failed` — they could not be undone (`start` is
   * where the branch was, `lines` end with git's words).
   */
  rollback?: 'done' | 'failed';
  /** The commit the upgrade started from (set with `rollback`). */
  start?: string;
  from?: string;
  to?: string;
}

export type GrovespecUpgradeResult = GrovespecUpgradeDone | GrovespecUpgradeRefused;
