/**
 * RU-09.1.1 v2 #90 — which project a name from before Hammoc named folders like the engine
 * stands for, as the last project scan found it. A 1.9.0 screen still open after the upgrade, or a
 * bookmark, addresses a POSIX project by the name its folder had then (no leading `-`); the REST
 * routes and the socket's joins read the project's current name here.
 *
 * Dependency-free like the relocation gate: the project service writes the table on every scan
 * and registers how to scan when none has run yet; the readers need not import it.
 */
import { projectSlugKey } from './claudeProjectSlug.js';

/** Old name's key → the current slug of the one listed project it names; null before the first scan. */
let aliases: Map<string, string> | null = null;
let scan: (() => Promise<unknown>) | null = null;
let scanning: Promise<unknown> | null = null;

/** The project scan's table (see `legacyNameTable` in the project service). */
export function setLegacySlugAliases(next: Map<string, string>): void {
  aliases = next;
}

/** The project service registers how a table is made when none is there yet. */
export function setLegacySlugScan(fn: (() => Promise<unknown>) | null): void {
  scan = fn;
}

/** A current name wins over an old one: a project registered under `slug` takes it back. */
export function dropLegacySlugAlias(slug: string): void {
  aliases?.delete(projectSlugKey(slug));
}

/** The current slug of the project `slug` is an old name of, as far as the table goes now — `slug` itself otherwise. */
export function knownCurrentSlug(slug: string): string {
  return aliases?.get(projectSlugKey(slug)) ?? slug;
}

/**
 * The slug a request for `slug` is for. Answered at once while there is a table — a screen's join
 * and its leave keep their order — and after the first scan when there is none yet.
 */
export function currentProjectSlug(slug: string): string | Promise<string> {
  if (aliases || !scan) return knownCurrentSlug(slug);
  scanning ??= scan()
    .catch(() => undefined)
    .finally(() => {
      scanning = null;
    });
  return scanning.then(() => knownCurrentSlug(slug));
}

/** Test seam. */
export function resetLegacySlugAliasesForTests(): void {
  aliases = null;
  scan = null;
  scanning = null;
}
