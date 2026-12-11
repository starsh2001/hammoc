/**
 * Path identity and containment on the host filesystem — `path.resolve`, Windows
 * case folding, and a separator boundary (so `/a/bc` is not inside `/a/b`).
 *
 * Moved out of projectRelocationService (Story 61.1) so the Hammoc MCP grade gate's
 * "not your own project" check uses the same rule instead of a second copy.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export function comparablePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `candidate` is `root` itself or lies under it. */
export function isWithin(candidate: string, root: string): boolean {
  const c = comparablePath(candidate);
  const r = comparablePath(root);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export function samePath(a: string, b: string): boolean {
  return comparablePath(a) === comparablePath(b);
}

/**
 * The path as the file system names it — symbolic links, junctions and Windows 8.3 short
 * names resolved (`fs.promises.realpath`). A path that does not exist yet keeps its missing
 * tail on top of its nearest existing ancestor's real path. Guards that must not be passed by
 * another spelling of the same folder compare these (RU-09.1.1 v2 #14).
 */
export async function realPathOf(p: string): Promise<string> {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Link hops followed before a chain is treated as a loop. */
const MAX_LINK_HOPS = 40;

/**
 * Where `p` lands on disk — symbolic links and junctions resolved, including a
 * dangling link (a write through it creates its target). A missing tail keeps
 * its names on top of the nearest existing ancestor's real path. A link loop
 * throws `ELOOP`. Moved out of harnessPaths so the file explorer's path guard
 * applies the same link policy (RU-12.1.1 v2 #7).
 */
export async function realTargetOf(p: string): Promise<string> {
  let current = path.resolve(p);
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
    const tail: string[] = [];
    let head = current;
    let real: string;
    for (;;) {
      try {
        real = await fs.realpath(head);
        break;
      } catch {
        const parent = path.dirname(head);
        if (parent === head) return current;
        tail.unshift(path.basename(head));
        head = parent;
      }
    }
    if (tail.length === 0) return real;
    // Only the first missing name can be a (dangling or looping) link — its
    // parent exists, the names after it do not.
    const first = path.join(real, tail[0]);
    let link: string | null = null;
    try {
      if ((await fs.lstat(first)).isSymbolicLink()) link = await fs.readlink(first);
    } catch {
      // absent
    }
    if (link === null) return path.join(real, ...tail);
    current = path.resolve(real, link, ...tail.slice(1));
  }
  const err = new Error('too many links in path') as NodeJS.ErrnoException;
  err.code = 'ELOOP';
  throw err;
}

/**
 * True when `target` exists and its REAL path (symbolic links and junctions
 * resolved) lies outside `root`'s real path — the case a text-only check
 * (`path.resolve` + `path.relative`) cannot see. A target that cannot be
 * resolved (absent, unreadable) is not reported here: the caller's own read
 * then reports it as absent or unreadable.
 */
export async function realPathEscapes(target: string, root: string): Promise<boolean> {
  let real: string;
  try {
    real = await fs.realpath(target);
  } catch {
    return false;
  }
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  return !isWithin(real, realRoot);
}

/**
 * Whether `a` and `b` reach one entry on disk (the same device and file id). Two spellings
 * that differ only in case are two paths to Hammoc's comparison off Windows, but one folder
 * on a file system that ignores case — macOS by default, a Windows or macOS folder mounted
 * into Docker (RU-09.1.1 v2 #47 · verify57 new-A). A file system with no file ids says no.
 */
export async function sameEntry(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([a, b].map((p) => fs.lstat(p, { bigint: true }).catch(() => null)));
  return !!sa && !!sb && sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
}
