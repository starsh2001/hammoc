/**
 * WeaveDoc upgrade (Story BS-54) — Hammoc moves a project's WeaveDoc onto a
 * newer bundled version. The runtime and the skills are replaced; when the
 * mine is still schema 3, the bundled runtime's own `migrate v4` moves it to
 * schema 4. Each step is a commit of its own, and a refused migration takes
 * the branch back to where it started.
 */

import type { GrovespecUpgradeCommit } from './grovespecUpgrade.js';

/** A newer bundled WeaveDoc than the one a project carries, or a schema-3 mine the bundle can move. */
export interface WeavedocUpgradeOffer {
  /** The project's `.weavedoc/VERSION`. */
  from: string;
  /** The newest bundled version. */
  to: string;
  /** True when the mine is schema 3: the bundled runtime's `migrate v4` moves it after the swap. */
  migrates: boolean;
}

/** `POST /api/projects/:projectSlug/weavedoc-upgrade` body. */
export interface WeavedocUpgradeRequest {
  /** A bundled version (newer than the installed one, or equal when the mine still needs `migrate v4`); the newest when absent. */
  version?: string;
}

/** One commit the upgrade made. */
export type WeavedocUpgradeCommit = GrovespecUpgradeCommit;

/**
 * Why nothing changed:
 * - `not-installed` — no readable `.weavedoc/VERSION`;
 * - `up-to-date` — no newer bundled version and nothing to migrate;
 * - `needs-bridge` — the mine is schema 1 or 2: it reaches schema 3 only through
 *   the pinned bridge runtimes, which Hammoc does not carry;
 * - `busy` — a turn, a queued chain item or a script runner is live in the project;
 * - `not-a-repository` / `no-commit` — the project folder is not in a git
 *   repository, or the repository has no commit yet;
 * - `staged` — the index holds staged changes (they would ride along in the upgrade's commits);
 * - `dirty-runtime` — uncommitted changes to the runtime or the skills it replaces;
 * - `dirty-mine` — uncommitted changes to mine files `migrate v4` rewrites;
 * - `files` — the new runtime could not be put in place (`lines` say why); the old one was put back;
 * - `migration` — the bundled runtime's `migrate v4` refused or failed (`lines` carry its words);
 * - `git` — a git step failed (`lines` carry git's words).
 */
export type WeavedocUpgradeRefusalReason =
  | 'not-installed'
  | 'up-to-date'
  | 'needs-bridge'
  | 'busy'
  | 'not-a-repository'
  | 'no-commit'
  | 'staged'
  | 'dirty-runtime'
  | 'dirty-mine'
  | 'files'
  | 'migration'
  | 'git';

export interface WeavedocUpgradeDone {
  upgraded: true;
  from: string;
  to: string;
  /** True when `migrate v4` ran: the mine is schema 4 and its clean-up worklist waits for map. */
  migrated: boolean;
  /** The commits made, oldest first (none when the runtime was already this version and only the move ran). */
  commits: WeavedocUpgradeCommit[];
}

export interface WeavedocUpgradeRefused {
  upgraded: false;
  reason: WeavedocUpgradeRefusalReason;
  /** What was in the way, verbatim — the runtime's or git's lines, or the paths at issue. */
  lines: string[];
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

export type WeavedocUpgradeResult = WeavedocUpgradeDone | WeavedocUpgradeRefused;
