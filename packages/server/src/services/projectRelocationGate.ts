/**
 * Story BS-35 — the relocation window's state, and nothing else.
 *
 * Every entry point that could write into a moving project (a turn, a terminal,
 * a schedule firing, a cache persist, an HTTP write…) asks THIS module whether
 * the project is moving. It is deliberately dependency-free (no service imports)
 * so the low-level services can consult it without an import cycle, and every
 * check is one field read while no move is running — the cost the story allows
 * the normal paths.
 *
 * Two sets:
 *  · the active window — the old and new slug + path of the one move running now
 *    (AC10). Entered synchronously together with the state-type blocker checks
 *    (AC9 step 2), left after the success cleanup or the failure resync.
 *  · unfinished moves (AC12) — journals the tool left half-done, read from the
 *    journals (at boot, before a move's state check, on every schedule tick —
 *    RU-09.1.1 v2 #55) or left by a rollback/undo that could not finish. The
 *    schedule defers on them and another move is refused over them; they do not
 *    close the window on anything else.
 */
import path from 'node:path';
import { claudeEnginePath, movingFolders, projectSlugKey } from '../utils/claudeProjectSlug.js';

export interface RelocationWindowInput {
  relocationId: string;
  slugs: string[];
  paths: string[];
}

interface ActiveWindow {
  relocationId: string;
  slugKeys: Set<string>;
  roots: string[];
}

/** A path in the form the file system compares (NTFS ignores case). */
function comparablePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** A path as asked about: the folder may be spelled through a link the window's roots do not name (RU-09.1.1 v2 #43). */
function spellings(p: string): string[] {
  return [comparablePath(p), comparablePath(claudeEnginePath(p))];
}

let active: ActiveWindow | null = null;
/**
 * journalId → the move's own slug pair, and every slug its records may be split across: that
 * pair and the pairs of the projects inside it the move took along (RU-09.1.1 v2 #55 new-inside).
 */
const unfinished = new Map<string, { fromSlug: string; toSlug: string; slugKeys: Set<string>; pairs: Array<{ from: string; to: string }> }>();
/** Bumped by every change to `unfinished`: a journal read that saw it change meanwhile is stale. */
let unfinishedVersion = 0;
/**
 * slug key → HTTP requests the guard let through and that have not finished (RU-09.1.1 v2
 * #21): a write that passed just before the window opened must land before the folder moves.
 */
const inflightRequests = new Map<string, { count: number; idle: Array<() => void> }>();
let unfinishedRefresher: (() => Promise<void>) | null = null;
let unfinishedCloser: ((slugs: readonly string[]) => Promise<void>) | null = null;
let engineSlugAdopter: (() => void) | null = null;
let engineRenameReader: (() => Promise<Array<{ from: string; to: string }>>) | null = null;

export const relocationGate = {
  /** True while a move (or undo) holds the window — the single-run lock. */
  isActive(): boolean {
    return active !== null;
  },

  currentId(): string | null {
    return active?.relocationId ?? null;
  },

  /** Enter the window. Synchronous; false when another move already holds it. */
  enter(input: RelocationWindowInput): boolean {
    if (active) return false;
    active = {
      relocationId: input.relocationId,
      slugKeys: new Set(input.slugs.filter(Boolean).map(projectSlugKey)),
      roots: input.paths.filter(Boolean).flatMap(movingFolders).map(comparablePath),
    };
    return true;
  },

  /** Add slugs to the window it holds (the tool's actual new slug, known after planning). */
  extend(relocationId: string, slugs: string[]): void {
    if (active?.relocationId !== relocationId) return;
    for (const slug of slugs) if (slug) active.slugKeys.add(projectSlugKey(slug));
  },

  /** Leave the window (no-op unless `relocationId` holds it). */
  exit(relocationId: string): void {
    if (active?.relocationId === relocationId) active = null;
  },

  /** Is this project slug inside the active window? */
  blocksSlug(slug: string | null | undefined): boolean {
    if (!active || !slug) return false;
    return active.slugKeys.has(projectSlugKey(slug));
  },

  /** Is this path one of the moving folders, or inside one? */
  blocksPath(p: string | null | undefined): boolean {
    if (!active || !p) return false;
    const candidates = spellings(p);
    return active.roots.some((root) => candidates.some((candidate) => isWithin(candidate, root)));
  },

  /**
   * Is this path a moving folder, inside one, or above one? A rename of a folder above a
   * moving one moves it too (the directory browser — RU-09.1.2 v2 #4).
   */
  overlapsPath(p: string | null | undefined): boolean {
    if (!active || !p) return false;
    const candidates = spellings(p);
    return active.roots.some((root) => candidates.some((candidate) => isWithin(candidate, root) || isWithin(root, candidate)));
  },

  /** Either axis — for callers holding both a slug and a path. */
  blocksProject(slug: string | null | undefined, p?: string | null): boolean {
    return relocationGate.blocksSlug(slug) || relocationGate.blocksPath(p);
  },

  // ── requests the HTTP guard let through (RU-09.1.1 v2 #21) ──

  /**
   * A guarded request (a write, or one that runs a process in the project folder) passed for
   * this project. Returns its release — idempotent; the guard calls it when the response ends.
   */
  trackRequest(slug: string): () => void {
    const key = projectSlugKey(slug);
    const entry = inflightRequests.get(key) ?? { count: 0, idle: [] };
    entry.count += 1;
    inflightRequests.set(key, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.count -= 1;
      if (entry.count > 0) return;
      if (inflightRequests.get(key) === entry) inflightRequests.delete(key);
      for (const wake of entry.idle.splice(0)) wake();
    };
  },

  /** Resolves once every guarded request already passed for these projects has finished. */
  async settleRequests(slugs: string[]): Promise<void> {
    const keys = new Set(slugs.filter(Boolean).map(projectSlugKey));
    await Promise.all(
      [...keys].map((key) => {
        const entry = inflightRequests.get(key);
        return entry ? new Promise<void>((resolve) => entry.idle.push(resolve)) : undefined;
      }),
    );
  },

  // ── AC12: unfinished moves (schedule deferral only) ──

  /**
   * `inside`: the slug pairs of the projects inside the moving one the move took along — kept as
   * pairs, each one project's two names (RU-09.1.1 v2 #72).
   */
  markUnfinished(journalId: string, fromSlug: string, toSlug: string, inside: ReadonlyArray<{ from: string; to: string }> = []): void {
    const pairs = [{ from: fromSlug, to: toSlug }, ...inside.map(({ from, to }) => ({ from, to }))];
    unfinished.set(journalId, { fromSlug, toSlug, slugKeys: new Set(pairs.flatMap((p) => [p.from, p.to]).map(projectSlugKey)), pairs });
    unfinishedVersion += 1;
  },

  clearUnfinished(journalId: string): void {
    if (unfinished.delete(journalId)) unfinishedVersion += 1;
  },

  unfinishedVersion(): number {
    return unfinishedVersion;
  },

  hasUnfinished(): boolean {
    return unfinished.size > 0;
  },

  unfinishedJournals(): Array<{ journalId: string; fromSlug: string; toSlug: string }> {
    return [...unfinished.entries()].map(([journalId, v]) => ({ journalId, fromSlug: v.fromSlug, toSlug: v.toSlug }));
  },

  /**
   * The other name of each project this slug names in an unfinished move — the moving project's
   * other end, or the other slug of a project inside it the move took along (RU-09.1.1 v2 #72):
   * one project's records, split by the move.
   */
  otherNamesOf(slug: string): string[] {
    const key = projectSlugKey(slug);
    const others = new Map<string, string>();
    for (const v of unfinished.values()) {
      for (const { from, to } of v.pairs) {
        const other = projectSlugKey(from) === key ? to : projectSlugKey(to) === key ? from : null;
        if (other && projectSlugKey(other) !== key) others.set(projectSlugKey(other), other);
      }
    }
    return [...others.values()];
  },

  /** Is this slug's record possibly split by an unfinished move? */
  isUnfinishedSlug(slug: string | null | undefined): boolean {
    if (!slug || unfinished.size === 0) return false;
    const key = projectSlugKey(slug);
    for (const v of unfinished.values()) {
      if (v.slugKeys.has(key)) return true;
    }
    return false;
  },

  /** Unfinished journals touching this slug, except `exceptJournalId` (an undo of itself). */
  unfinishedFor(slug: string, exceptJournalId?: string): string[] {
    const key = projectSlugKey(slug);
    const out: string[] = [];
    for (const [journalId, v] of unfinished) {
      if (journalId === exceptJournalId) continue;
      if (v.slugKeys.has(key)) out.push(journalId);
    }
    return out;
  },

  /**
   * The relocation service registers how to bring the set in line with the journals; the
   * schedule tick calls it on every tick — a move the tool's command line left unfinished
   * while Hammoc runs must defer its slugs, and a CLI undo must release them (RU-09.1.1 v2 #55).
   */
  setUnfinishedRefresher(fn: (() => Promise<void>) | null): void {
    unfinishedRefresher = fn;
  },

  async refreshUnfinished(): Promise<void> {
    if (!unfinishedRefresher) return;
    await unfinishedRefresher();
  },

  /**
   * The relocation service registers how a deleted project's unfinished moves are closed
   * (RU-09.1.1 v2 #80); the project delete asks with every name of the project. Unregistered
   * (no move was ever looked at), there is nothing to close.
   */
  setUnfinishedCloser(fn: ((slugs: readonly string[]) => Promise<void>) | null): void {
    unfinishedCloser = fn;
  },

  async closeUnfinishedOf(slugs: readonly string[]): Promise<void> {
    if (!unfinishedCloser) return;
    await unfinishedCloser(slugs);
  },

  /**
   * The relocation service registers how a long path's records under the name Hammoc wrote
   * before it shortened long names like the engine are renamed (RU-09.1.1 v2 #38); a project
   * scan that meets one asks. Unregistered, the scan only lists.
   */
  setEngineSlugAdopter(fn: (() => void) | null): void {
    engineSlugAdopter = fn;
  },

  requestEngineSlugAdoption(): void {
    engineSlugAdopter?.();
  },

  /**
   * The relocation service registers how the finished renames of a path's records to the
   * engine's name are read (#38 · #41); the project scan asks, so a screen still holding the old
   * name finds the project (RU-09.1.1 v2 #90). Unregistered, there are none.
   */
  setEngineRenameReader(fn: (() => Promise<Array<{ from: string; to: string }>>) | null): void {
    engineRenameReader = fn;
  },

  async engineRenames(): Promise<Array<{ from: string; to: string }>> {
    return engineRenameReader ? engineRenameReader() : [];
  },

  /** Test seam. */
  resetForTests(): void {
    active = null;
    unfinished.clear();
    unfinishedVersion = 0;
    inflightRequests.clear();
    unfinishedRefresher = null;
    unfinishedCloser = null;
    engineSlugAdopter = null;
    engineRenameReader = null;
  },
};
