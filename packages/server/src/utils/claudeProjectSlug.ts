import fs from 'node:fs';
import path from 'node:path';
import { isWithin, samePath } from './pathContainment.js';
import { judgedInReadScope } from './readScope.js';

/**
 * Claude Code project-directory slug encoding.
 *
 * Claude Code (CLI/SDK) maps a project's working directory to a folder name
 * under ~/.claude/projects/ by replacing every character outside [a-zA-Z0-9-]
 * with a hyphen — including a leading path separator, so POSIX absolute paths
 * keep a LEADING hyphen:
 *
 *   /home/me/my_project    -> -home-me-my-project
 *   C:\Users\me\.myproject -> C--Users-me--myproject
 *
 * Hammoc must reproduce this byte-for-byte: any divergence splits one project
 * across two directories (the SDK writes JSONL into one, Hammoc reads the
 * other) and the session list silently shows empty. A pre-1.9.1 encoder
 * stripped the leading hyphen, which broke every POSIX install while leaving
 * Windows (drive-letter prefix, never hyphen-first) untouched.
 *
 * The name comes from the folder the engine really works in, at any length (RU-09.1.1 v2 #41):
 * see {@link claudeEnginePath}. A name longer than {@link CLAUDE_SLUG_MAX} is cut to its first
 * 200 characters (UTF-16 units) followed by `-` and a base-36 hash of that path (#38). Rule of
 * the pinned Claude Agent SDK / CLI 0.3.310 (sdk.mjs `Mu`/`ml`/`dRe`/`ab`, the CLI's
 * `bSe = 200`), the same as the bundled agent-repo-move 0.5.5 `enginePath` + `slugify` —
 * re-check both on an engine update.
 */
export function encodeClaudeProjectSlug(projectPath: string): string {
  return slugOf(claudeEnginePath(projectPath));
}

/** Longest project folder name the engine writes in full. */
export const CLAUDE_SLUG_MAX = 200;

/** Every character outside [a-zA-Z0-9-] as `-`, never shortened. */
function fullClaudeProjectSlug(projectPath: string): string {
  return projectPath.replace(/[^a-zA-Z0-9-]/g, '-');
}

/** The folder name of a path taken as it stands. */
function slugOf(p: string): string {
  const flat = fullClaudeProjectSlug(p);
  return flat.length <= CLAUDE_SLUG_MAX ? flat : `${flat.slice(0, CLAUDE_SLUG_MAX)}-${slugHash(p)}`;
}

/** The engine's 32-bit string hash (h = h * 31 + UTF-16 unit, wrapping), as |h| in base 36. */
function slugHash(p: string): string {
  let h = 0;
  for (let i = 0; i < p.length; i++) h = ((h << 5) - h + p.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/** A path this machine could work in. Another platform's, or a relative one, is named as given. */
function isLocalAbsolute(p: string): boolean {
  return process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : path.isAbsolute(p);
}

/** The form the engine gives a path it has resolved: NFC on macOS, untouched elsewhere. */
function engineForm(p: string): string {
  return process.platform === 'darwin' ? p.normalize('NFC') : p;
}

/**
 * The path the engine works in, and names the project folder after, for a project at
 * `projectPath`: links and junctions on the way followed, NFC on macOS (the bundle's
 * `enginePath`). It has to be `fs.realpathSync` itself — measured with claude.exe 0.3.310 on
 * Windows, the folder name follows it exactly: a junction becomes the target as stored in it and
 * the other segments keep their spelling, which `.native` and `fs.promises.realpath` would
 * change. The engine does not correct the case it is started with; the on-disk spelling
 * ({@link diskSpelling}) stands for that here. A path that does not exist yet has its links
 * followed down to the nearest existing ancestor, the rest kept: that is the path the engine
 * will read once those folders are made. A link whose target is gone is followed to the target
 * stored in it — where it led is where the engine worked while it led somewhere (agent-repo-move
 * 0.5.5 `followLinks`, RU-09.1.1 v2 #46: the bundle and Hammoc must name such a path alike).
 */
export function claudeEnginePath(projectPath: string): string {
  if (!isLocalAbsolute(projectPath)) return projectPath;
  // Worked out once per path in a read (Story 66.3 — `readScope`): a project-list read asked it
  // ~4,000 times for 262 folders, each a file-system walk.
  return judgedInReadScope(`engine\0${projectPath}`, () => engineForm(followLinks(diskSpelling(path.resolve(projectPath)))));
}

/** Most links followed for one path, as the bundle (and `fs.realpathSync`'s own loop limit). */
const MAX_LINK_HOPS = 40;

/**
 * `abs` with every link on the way followed, as `fs.realpathSync` gives it; a part that does not
 * exist is kept as given, and a link whose target is gone is followed to the target stored in it
 * (`fs.realpathSync` refuses one; a junction keeps its target after the folder is gone).
 */
function followLinks(abs: string, hops = 0): string {
  const rest: string[] = [];
  for (let at = abs; ; at = path.dirname(at)) {
    try {
      return path.join(fs.realpathSync(at), ...rest);
    } catch {
      const target = hops < MAX_LINK_HOPS ? storedTarget(at) : null;
      if (target !== null) {
        const parent = path.dirname(at) === at ? at : followLinks(path.dirname(at), hops + 1);
        return followLinks(path.join(path.resolve(parent, target), ...rest), hops + 1);
      }
      if (path.dirname(at) === at) return abs;
      rest.unshift(path.basename(at));
    }
  }
}

/** The target a link stores, or null when `p` is not a link. */
function storedTarget(p: string): string | null {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : null;
  } catch {
    return null;
  }
}

/**
 * On Windows the resolved path as the file system spells it, links not followed (drive letter
 * upper case, each existing folder's own case, 8.3 short names expanded) — the bundle's
 * `trueCase`; a segment that does not exist keeps its spelling. Elsewhere the path as given.
 */
function diskSpelling(abs: string): string {
  if (process.platform !== 'win32' || !isLocalAbsolute(abs)) return abs;
  return judgedInReadScope(`spelled\0${abs}`, () => diskSpellingNow(abs));
}

function diskSpellingNow(abs: string): string {
  try {
    // One call when only the case differs (no link on the way — its target is not this path's spelling).
    const real = fs.realpathSync.native(abs);
    if (real.toLowerCase() === abs.toLowerCase() || abs.includes('~')) return real[0].toUpperCase() + real.slice(1);
  } catch {
    // not there (yet) — walk what is
  }
  return spelledFolderByFolder(abs);
}

/**
 * A resolved Windows path spelled one folder at a time, so no link is followed: each folder by its
 * own name, and from the first that is not there the rest as given. A parent is listed only for
 * what its entry alone does not tell (a link's own name): a listing costs by the size of the
 * folder, and this runs on every read of every project for each path a journal still names — a
 * path gone from a 34,000-entry temp folder had that folder listed 1,800 times per project list.
 */
function spelledFolderByFolder(abs: string): string {
  const [drive, ...rest] = abs.split('\\');
  const segments = rest.filter(Boolean);
  let cur = `${drive.toUpperCase()}\\`;
  for (let i = 0; i < segments.length; i++) {
    const own = ownName(cur, segments[i]);
    if (own === null) return path.win32.join(cur, ...segments.slice(i));
    cur = path.win32.join(cur, own ?? listedName(cur, segments[i]));
  }
  return cur;
}

/**
 * The name folder `at` gives its entry `seg`, asked of the entry itself: null when nothing is
 * there, undefined when only the folder's listing tells (a link, whose real path is its target's).
 */
function ownName(at: string, seg: string): string | null | undefined {
  const full = path.win32.join(at, seg);
  try {
    if (fs.lstatSync(full).isSymbolicLink()) return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
  try {
    const name = path.win32.basename(fs.realpathSync.native(full));
    return name.toLowerCase() === seg.toLowerCase() || seg.includes('~') ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The name of `seg` in the listing of folder `at`, or the segment as given. */
function listedName(at: string, seg: string): string {
  let names: string[] = [];
  try {
    names = fs.readdirSync(at);
  } catch {
    names = [];
  }
  return names.find((n) => n === seg) ?? names.find((n) => n.toLowerCase() === seg.toLowerCase()) ?? longName(at, seg);
}

/** The long name of an 8.3 segment of existing folder `at`, or the segment as given: a path's name must not change as its last folders come to be. */
function longName(at: string, seg: string): string {
  if (!seg.includes('~')) return seg;
  try {
    return path.win32.basename(fs.realpathSync.native(path.win32.join(at, seg)));
  } catch {
    return seg;
  }
}

/**
 * `p` with no Windows 8.3 short name in it, any other path as given. The engine does not expand
 * them: started there it names its folder after the short spelling, which no name Hammoc works out
 * matches (measured with claude.exe 0.3.310 — RU-01.2.1 v2 verify22 new-B). A project is
 * registered, and so run, by its long spelling.
 */
export function longSpelledPath(p: string): string {
  if (process.platform !== 'win32' || !p.includes('~') || !isLocalAbsolute(p)) return p;
  const abs = path.resolve(p);
  // A `~` alone proves nothing: a folder can be called that, and then the path, links included, is as given (RU-09.1.1 v2 verify72 new-D).
  return spelledFolderByFolder(abs).toLowerCase() === abs.toLowerCase() ? p : diskSpelling(abs);
}

/**
 * The other names a project at `projectPath` kept records under before Hammoc named folders like
 * the engine: a long path's name written in full (#38), the names of the spelling a link gives the
 * path (#41), and the name Hammoc up to 1.9.0 wrote — the path exactly as registered (no file-system
 * spelling, no link followed), one leading `-` dropped (agent-repo-move 0.5.8 `oldHammocSlug`,
 * verify22 new-A). Give it the path as the folder's own records spell it: the last name proves
 * nothing by itself, the old name of `/-x/y` being the current name of `/x/y`. Only for finding
 * and merging those older records — never a name to write under.
 */
export function legacyClaudeProjectSlugs(projectPath: string): string[] {
  if (!isLocalAbsolute(projectPath)) return [];
  const engine = claudeEnginePath(projectPath);
  const spelled = diskSpelling(path.resolve(projectPath));
  const current = projectSlugKey(slugOf(engine));
  const names = [fullClaudeProjectSlug(engine), slugOf(spelled), fullClaudeProjectSlug(spelled), fullClaudeProjectSlug(projectPath).replace(/^-/, '')];
  return [...new Map(names.filter((n) => projectSlugKey(n) !== current).map((n) => [projectSlugKey(n), n])).values()];
}

/**
 * The name the records of the project at `projectPath` — `root` itself or inside it — go by once
 * `root` has moved to `toRoot`, worked out before the move (the bundle's `engineDestination`). A
 * move of a link renames the link and a folder a link inside the project leads out to stays: for
 * both the engine goes on working where it did, under the same name.
 */
export function movedClaudeProjectSlug(projectPath: string, root: string, toRoot: string): string {
  const now = claudeEnginePath(projectPath);
  const ends = movedEnginePaths(root, toRoot);
  if (!ends || !isWithin(now, ends.fromEngine)) return slugOf(now);
  return slugOf(engineForm(path.join(ends.toEngine, path.relative(ends.fromEngine, now))));
}

/**
 * Where the folder at `root` really is before and after a move to `toRoot`, worked out before the
 * move (the bundle's `fromEngine` · `toEngine`); null for a move of a link, which moves no folder.
 */
export function movedEnginePaths(root: string, toRoot: string): { fromEngine: string; toEngine: string } | null {
  if (isLink(root)) return null;
  return { fromEngine: claudeEnginePath(root), toEngine: engineForm(path.join(claudeEnginePath(path.dirname(toRoot)), path.basename(toRoot))) };
}

/**
 * Where the project at `projectPath` lies inside `root`, or null when it does not move with
 * `root`. Inside as spelled, or inside the folder `root` leads to: with a link on the way a project
 * and the folder around it can be spelled apart (RU-09.1.1 v2 #43). A move of a link renames the
 * link: no folder goes with it. This tells what stops or waits for a move — which records moved
 * with it is for the tool to say (its plan, or the journal of the move).
 */
export function pathInsideRoot(projectPath: string, root: string): string | null {
  const inside = (p: string, r: string) => (isWithin(p, r) && !samePath(p, r) ? path.relative(path.resolve(r), path.resolve(p)) : null);
  const spelled = inside(projectPath, root);
  if (spelled !== null || isLink(root)) return spelled;
  return inside(claudeEnginePath(projectPath), claudeEnginePath(root));
}

/**
 * Whether `a` and `b` are one folder — the engine's path of each. A link that no longer leads
 * there tells nothing: its spelling is then another path's (#33).
 */
export function sameFolder(a: string, b: string): boolean {
  return samePath(a, b) || samePath(claudeEnginePath(a), claudeEnginePath(b));
}

/** Where `p` is in the folder at `root` under any spelling of the two: `''` that folder, the way down from it, or null outside it. */
export function whereInFolder(p: string, root: string): string | null {
  const within = (a: string, b: string) => (isWithin(a, b) ? path.relative(path.resolve(b), path.resolve(a)) : null);
  const asGiven = within(p, root);
  // A folder that is there lies in no folder that is not, however the two are spelled: said
  // before either is spelled out, which every read of every project asks of each path an
  // unfinished move names — and those are gone as often as not.
  if (asGiven !== null || (leadsSomewhere(p) === true && leadsSomewhere(root) === false)) return asGiven;
  return within(claudeEnginePath(p), claudeEnginePath(root));
}

/** Whether `p` leads to something: false when nothing is there, null when it cannot be told. */
function leadsSomewhere(p: string): boolean | null {
  return judgedInReadScope(`leads\0${p}`, () => leadsSomewhereNow(p));
}

function leadsSomewhereNow(p: string): boolean | null {
  try {
    fs.statSync(p);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? false : null;
  }
}

/**
 * Where a move's spelling table takes `p` (agent-repo-move 0.5.7 `pathPairs` — RU-09.1.1 v2 #48):
 * by the first pair whose `from` is `p` or holds it (the deepest come first), or null when none
 * does. Kept by a move that took the two spellings of its folder to one path; turned around for
 * its undo, it gives each path the spelling it had before the move.
 */
export function spelledPath(p: string, pairs: ReadonlyArray<{ from: string; to: string }>): string | null {
  const pair = pairs.find((s) => isWithin(p, s.from));
  return pair ? path.join(pair.to, path.relative(path.resolve(pair.from), path.resolve(p))) : null;
}

/** The paths a move of `root` takes away: the path, and the folder it leads to — a link's move leaves that folder where it is. */
export function movingFolders(root: string): string[] {
  return isLink(root) ? [root] : [root, claudeEnginePath(root)];
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Comparison key for a project slug. A folder name keeps the case of the
 * working-directory string the engine was started with, and on Windows the SAME directory
 * can legitimately be reported with different drive-letter/path casing (e.g.
 * `d:\repo\app` vs `D:\repo\app`) — the filesystem treats them as one project,
 * so slug comparisons must too. On POSIX, paths differing in case are genuinely
 * different directories, so the slug is its own key.
 *
 * Every slug-identity comparison (active-stream attribution, project scan
 * dedup, MCP current-project marking) must go through this key — a raw `===`
 * on slugs silently splits one Windows project in two.
 */
export function projectSlugKey(slug: string): string {
  return process.platform === 'win32' ? slug.toLowerCase() : slug;
}

/**
 * Shape guard for explicit `projectSlug` tool/API arguments (RU-05 #2 — the
 * ONE shared ladder; three MCP registrars used to replicate it with a
 * first-character [A-Za-z0-9] rule that rejected EVERY POSIX slug: the
 * encoder above preserves the leading path separator as a hyphen, so on
 * Linux/macOS all registered slugs start with `-`). Traversal is blocked by
 * the character set itself — no path separators can appear, and a slug is
 * consumed as ONE path segment (a leading `-` or embedded `..` cannot climb
 * anywhere). Leading `.` stays rejected: no real encoding produces it, and
 * it keeps `.`/`..` out by construction.
 */
export function isValidProjectSlugShape(slug: string): boolean {
  return /^[A-Za-z0-9-][A-Za-z0-9._-]*$/.test(slug);
}
