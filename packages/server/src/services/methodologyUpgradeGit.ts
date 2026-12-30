/**
 * The git and file steps a methodology upgrade is made of — GroveSpec's
 * (Story BS-52) and WeaveDoc's (Story BS-54). Each upgrade decides what it
 * replaces and what it runs; these helpers commit exactly the paths a step
 * wrote, put paths back as HEAD has them, and undo the upgrade's commits
 * without touching anyone else's uncommitted work.
 */

import fs from 'fs/promises';
import path from 'path';
import { createGit, createWriteGit } from './gitService.js';

/** Paths per `git add` / `git checkout` call — Windows caps a command line near 32K characters. */
const PATH_CHUNK = 150;

export interface StatusEntry {
  /** Repository-relative, as git prints it. */
  path: string;
  /** Something of it is staged (index ≠ HEAD). */
  staged: boolean;
}

/** One commit an upgrade made. */
export interface UpgradeCommit {
  sha: string;
  subject: string;
}

/** `git status --porcelain=v2 -z --untracked-files=all`, read into entries (both sides of a rename). */
export async function statusEntries(top: string): Promise<StatusEntry[]> {
  const out = await createGit(top).raw(['-c', 'core.quotepath=false', 'status', '--porcelain=v2', '-z', '--untracked-files=all']);
  const records = out.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec === '' || rec.startsWith('#')) continue;
    const fields = rec.split(' ');
    const staged = (rec.startsWith('1 ') || rec.startsWith('2 ') || rec.startsWith('u ')) && fields[1]?.[0] !== '.';
    if (rec.startsWith('1 ')) entries.push({ path: fields.slice(8).join(' '), staged });
    else if (rec.startsWith('2 ')) {
      entries.push({ path: fields.slice(9).join(' '), staged });
      if (records[i + 1] !== undefined) entries.push({ path: records[++i], staged });
    } else if (rec.startsWith('u ')) entries.push({ path: fields.slice(10).join(' '), staged: true });
    else if (rec.startsWith('? ')) entries.push({ path: rec.slice(2), staged: false });
  }
  return entries;
}

function chunks<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += PATH_CHUNK) out.push(list.slice(i, i + PATH_CHUNK));
  return out;
}

const literal = (p: string): string => `:(literal)${p}`;

/**
 * git's words from a failed command, fit to show. Its warnings are left out —
 * `git add` prints one per file (a line-ending notice), and twenty of them used to
 * fill every line before the failure itself.
 */
export function gitWords(e: unknown): string[] {
  const text = e instanceof Error ? e.message : String(e);
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l !== '');
  const said = lines.filter((l) => !l.startsWith('warning: '));
  return (said.length > 0 ? said : lines).slice(0, 20);
}

/**
 * The waits before each new try of a git write. On Windows another process can
 * hold `.git/index` for a moment — a status cache such as TortoiseGit's opens it
 * after every burst of file changes, just when git renames `index.lock` over it —
 * and git then fails the whole command. A step of hundreds of files hit it in its
 * commit and again in the rollback that followed.
 */
const RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** git could not take the index lock — another git process holds it — and changed nothing. */
const lockHeld = (e: unknown): boolean => /[\\/]index\.lock'?: File exists/i.test(errorText(e));

/**
 * git did its work and could not write the index back. Every command here that
 * fails so has moved no ref; a commit git says it made ("repository has been
 * updated") is not one of these.
 */
const diedWritingIndex = (e: unknown): boolean =>
  !/repository has been updated/i.test(errorText(e)) && /(unable to|could not) write new[ _]index file/i.test(errorText(e));

/** git failed on a held index: it could not lock it, or could not write it back. */
export function isHeldIndex(e: unknown): boolean {
  return lockHeld(e) || diedWritingIndex(e);
}

interface Retry {
  /** The failures worth a new try (default: a held index). */
  when?: (e: unknown) => boolean;
  /** Runs before every new try, after the wait; throws to stop trying. */
  guard?: () => Promise<void>;
}

/** A git write, tried again after a wait while it fails on a held index. */
async function writeGit(top: string, args: string[], { when = isHeldIndex, guard }: Retry = {}): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await createWriteGit(top).raw(args);
    } catch (e) {
      if (attempt >= RETRY_DELAYS_MS.length || !when(e)) throw e;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
      if (guard) await guard();
    }
  }
}

export async function headOf(top: string): Promise<string> {
  return (await createGit(top).revparse(['HEAD'])).trim();
}

/** Stage exactly these repository-relative paths (new, changed or deleted) and commit them. */
export async function commitPaths(top: string, paths: string[], subject: string): Promise<UpgradeCommit> {
  for (const part of chunks(paths)) await writeGit(top, ['add', '-A', '--', ...part.map(literal)]);
  await writeGit(top, ['commit', '-q', '-m', subject]);
  return { sha: await headOf(top), subject };
}

/**
 * Put these repository-relative paths back as HEAD has them: unstage, restore
 * the tracked ones, delete the rest. Only ever called on paths that were clean
 * when the upgrade began — what is there now is the upgrade's own writing.
 */
export async function restorePaths(top: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  for (const part of chunks(paths)) await writeGit(top, ['reset', '-q', '--', ...part.map(literal)]);
  const tracked = new Set<string>();
  for (const part of chunks(paths)) {
    const listed = await createGit(top).raw(['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...part.map(literal)]);
    for (const p of listed.split('\0')) if (p) tracked.add(p);
  }
  const gone = paths.filter((p) => !tracked.has(p));
  for (const p of gone) await fs.rm(path.join(top, p), { force: true });
  await pruneEmptyDirs(top, gone);
  const back = paths.filter((p) => tracked.has(p));
  for (const part of chunks(back)) await writeGit(top, ['checkout', '-q', 'HEAD', '--', ...part.map(literal)]);
}

/** Remove the folders the deleted files leave empty (a new skill's folder), never `top` itself. */
async function pruneEmptyDirs(top: string, removed: string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const p of removed) {
    for (let d = path.posix.dirname(p.replace(/\\/g, '/')); d !== '.' && d !== ''; d = path.posix.dirname(d)) dirs.add(d);
  }
  // Deepest first, so a parent is judged after its children went.
  for (const d of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    try {
      await fs.rmdir(path.join(top, d));
    } catch {
      // Not empty, or already gone — either way it stays as it is.
    }
  }
}

export async function copyTree(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
  }
}

export async function dirNames(dir: string, keep: (name: string) => boolean): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && keep(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

/** simple-git's failures carry git's own output; a file-system error carries an errno code. */
export function isGitFailure(e: unknown): boolean {
  return !(typeof (e as NodeJS.ErrnoException)?.code === 'string' && /^E[A-Z]+$/.test((e as NodeJS.ErrnoException).code as string));
}

/** The part of a refusal the rollback fills in. */
interface Undoable {
  lines: string[];
  rollback?: 'done' | 'failed';
  start?: string;
}

/** The branch is no longer the upgrade's to move; the message says why. */
class NotOurs extends Error {}

/**
 * Why the branch is no longer the upgrade's to move, or null: HEAD still on
 * `branch`, at the upgrade's last commit, with nothing but the upgrade's own
 * commits since `start` (someone else's commit between them would be dropped too).
 */
async function movedOn(top: string, start: string, commits: UpgradeCommit[], branch: string): Promise<string | null> {
  const head = await headOf(top);
  const ours = commits[commits.length - 1].sha;
  if (head !== ours) return `HEAD moved to ${head} during the upgrade — not undone; the upgrade started at ${start}`;
  if ((await branchOf(top)) !== branch) return `HEAD left ${branch} during the upgrade — not undone; the upgrade started at ${start}`;
  const chain = (await createGit(top).raw(['rev-list', '--first-parent', '--reverse', `${start}..${ours}`])).split(/\r?\n/).filter(Boolean);
  if (chain.join(' ') !== commits.map((c) => c.sha).join(' ')) {
    return `another commit landed between the upgrade's commits — not undone; the upgrade started at ${start}`;
  }
  return null;
}

/** The ref HEAD is on (`refs/heads/main`), or `HEAD` when detached. */
export async function branchOf(top: string): Promise<string> {
  return (await createGit(top).raw(['rev-parse', '--symbolic-full-name', 'HEAD'])).trim();
}

/**
 * Undo the upgrade: put back what the failed step wrote (`written` — paths that
 * were clean before it ran), then take `branch` (the ref HEAD was on when the
 * upgrade began) back to `start` with `git reset --keep`, which refuses rather
 * than overwrite a local change. Never moves a branch someone else moved
 * meanwhile — checked again before every new try.
 */
export async function rollBack<R extends Undoable>(
  top: string,
  start: string,
  branch: string,
  commits: UpgradeCommit[],
  written: string[],
  answer: R,
): Promise<R> {
  const notUndone = (...lines: string[]): R => ({ ...answer, rollback: 'failed', start, lines: [...answer.lines, ...lines] });
  let halfway = false;
  try {
    await restorePaths(top, written);
    if (commits.length > 0) {
      const moved = await movedOn(top, start, commits, branch);
      if (moved !== null) return notUndone(moved);
      const guard = async (): Promise<void> => {
        const why = await movedOn(top, start, commits, branch);
        if (why !== null) throw new NotOurs(why);
      };
      try {
        // Tried again only while it could not take the lock: then it changed nothing.
        await writeGit(top, ['reset', '-q', '--keep', start], { when: lockHeld, guard });
      } catch (e) {
        if (!diedWritingIndex(e)) throw e;
        // It found no local change, rewrote the files as `start` has them, and died
        // writing the index — before moving HEAD. What is left is the mixed reset
        // `--keep` ends with anyway: index and HEAD to `start`, files left alone.
        halfway = true;
        await guard();
        await writeGit(top, ['reset', '-q', start], { guard });
      }
    }
  } catch (e) {
    const half = halfway ? ["the working tree already has the upgrade's files as they were at the start — git status shows them as changes"] : [];
    if (e instanceof NotOurs) return notUndone(e.message, ...half);
    return notUndone('undoing the upgrade failed:', ...gitWords(e), ...half);
  }
  return commits.length > 0 ? { ...answer, rollback: 'done', start } : answer;
}
