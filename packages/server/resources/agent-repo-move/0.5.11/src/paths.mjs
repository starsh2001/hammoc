import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { splitAbsPath } from './rewriter.mjs';

export function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Strips a `\\?\` prefix; rejects UNC shares, which the tools do not record consistently. */
export function normalizeInput(p, platform) {
  let s = String(p);
  if (platform === 'win32') {
    if (/^\\\\\?\\UNC\\/i.test(s) || /^(\\\\|\/\/)[^?\\/]/.test(s)) throw new Error(`UNC paths are not supported: ${p}`);
    if (s.startsWith('\\\\?\\')) s = s.slice(4);
  }
  return s;
}

/** Absolute, no trailing separator, upper-case drive letter on Windows. */
export function normalizeAbs(p, platform) {
  const api = pathApi(platform);
  let r = api.resolve(normalizeInput(p, platform));
  const root = api.parse(r).root;
  while (r.length > root.length && /[\\/]$/.test(r)) r = r.slice(0, -1);
  if (platform === 'win32' && /^[a-z]:/.test(r)) r = r[0].toUpperCase() + r.slice(1);
  return r;
}

/**
 * Characters that would have to be escaped differently in every file format
 * we rewrite (JSON, TOML, JS); refusing them up front keeps raw substitution safe.
 */
export function destinationProblem(to, platform) {
  if (/["\u0000-\u001f]/.test(to)) return 'contains a double quote or a control character';
  if (platform !== 'win32' && to.includes('\\')) return 'contains a backslash';
  return null;
}

export function stripVerbatim(p) {
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

/**
 * Longest project directory name Claude Code writes in full. Rule of the Claude
 * Agent SDK and CLI 0.3.310 (sdk.mjs `Mu`/`dRe`/`ab`, the CLI's `bSe = 200`): a
 * longer name is cut to its first 200 characters (UTF-16 units) and given "-" and a
 * base-36 hash of the path itself. The path is the one the engine works in, not the one
 * it was started with: see {@link enginePath}.
 */
export const SLUG_MAX = 200;

/** Every character outside [a-zA-Z0-9] as "-", never shortened (the rule before 0.5.2, and Hammoc's before it adopted the length rule). */
export function fullSlug(p) {
  return stripVerbatim(p).replace(/[^a-zA-Z0-9]/g, '-');
}

/** The engine's 32-bit string hash (h = h * 31 + UTF-16 unit, wrapping), as |h| in base 36. */
export function slugHash(p) {
  let h = 0;
  for (let i = 0; i < p.length; i++) h = ((h << 5) - h + p.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/**
 * Claude Code / Hammoc project directory name for a path. Takes the path as it stands;
 * for the name of a project, pass its {@link enginePath} (links change the name at any
 * length, and the hash of a long name changes with every letter's case).
 */
export function slugify(p) {
  const s = stripVerbatim(p);
  const flat = fullSlug(s);
  return flat.length <= SLUG_MAX ? flat : `${flat.slice(0, SLUG_MAX)}-${slugHash(s)}`;
}

/**
 * For a path whose name is shortened: the start every directory name of that path
 * shares, whatever spelling it was hashed from (the engine also reads the sessions
 * of such directories, after checking their cwd). Null when the name is not shortened.
 */
export function slugPrefix(p) {
  const flat = fullSlug(p);
  return flat.length <= SLUG_MAX ? null : `${flat.slice(0, SLUG_MAX)}-`;
}

/**
 * Project directory names a path's records may sit under, the current rule first:
 * a path whose name is shortened now was written in full by agent-repo-move before
 * 0.5.2 and by Hammoc before it adopted the length rule.
 */
export function slugNames(p) {
  const now = slugify(p);
  const old = fullSlug(p);
  return now === old ? [now] : [now, old];
}

/**
 * The project folder name Hammoc up to 1.9.0 wrote for a path (its `encodeProjectPath`): the path
 * exactly as it was registered, every character outside [a-zA-Z0-9-] as "-", one leading "-"
 * dropped, never shortened. No file-system spelling and no link followed: on POSIX the name has no
 * leading hyphen, and on Windows a path registered by its 8.3 short name keeps that spelling.
 * The name proves nothing by itself — the old name of `/-x/y` is the current name of `/x/y` — so it
 * counts only for a folder whose own records name the path. Give it the path as the records do.
 */
export function oldHammocSlug(p) {
  return fullSlug(p).replace(/^-/, '');
}

/** The form the engine gives a path it has resolved: NFC on macOS, untouched elsewhere (sdk.mjs 0.3.310 `oS`, `Ve`). */
export function engineForm(p, platform) {
  return platform === 'darwin' ? p.normalize('NFC') : p;
}

/**
 * The path Claude Code works in, and names the project folder after, for a project at `p`.
 * The engine reads its folder at start (sdk.mjs 0.3.310 `iS`, `jX`; the SDK's `Tv` likewise):
 * the kernel's path on Linux (links already followed), `fs.realpathSync` elsewhere, NFC on
 * macOS. Links are followed at every length; a path reached through one writes under the
 * real folder's name.
 *
 * It has to be `fs.realpathSync` itself. Measured with claude.exe 0.3.310 on Windows, the
 * folder name follows it exactly: a junction becomes the target as stored in it (even in
 * another case, or with 8.3 names) and the other segments keep their spelling.
 * `fs.realpathSync.native` and `fs.promises.realpath` give the file system's spelling, which
 * is not the name the engine writes. The engine does not correct the case it is started
 * with, so a project's name depends on how it is launched; the on-disk spelling (`trueCase`)
 * stands for that here, being what launching from a shell or from Hammoc normally gives.
 *
 * A path that does not exist yet (a move's destination, a folder that went away) has no
 * answer from the engine, which only works in folders that exist: the links down to its
 * nearest existing ancestor are followed and the rest is kept, because that is the path
 * the engine will read once those folders are made, and made folders are not links. A link
 * whose target is gone is followed to that target as it is stored: where it led is where the
 * engine worked while it led somewhere.
 */
export async function enginePath(p, platform, ci) {
  const abs = await trueCase(normalizeAbs(p, platform), platform, ci);
  return engineForm(followLinks(abs, pathApi(platform)), platform);
}

/**
 * Where a recorded path really leads, as the engine would name it ({@link enginePath}, without
 * looking up the on-disk case — compare it with `eqPath` / `isInside`): what decides whether a
 * record spelled through a link is in a folder (RU-09.1.1 #46).
 */
export function pointsAt(p, platform) {
  let abs = normalizeAbs(p, platform);
  if (platform === 'win32' && abs.includes('~')) {
    try {
      abs = normalizeAbs(fs.realpathSync.native(abs), platform);
    } catch {
      // keep the short name; the links are followed below
    }
  }
  return engineForm(followLinks(abs, pathApi(platform)), platform);
}

const MAX_LINK_HOPS = 40;

/**
 * `abs` with every link on the way followed, as `fs.realpathSync` gives it; a part that does
 * not exist is kept as given, and a link whose target is gone is followed to the target stored
 * in it (`fs.realpathSync` refuses one; a junction keeps its target after the folder is gone).
 */
function followLinks(abs, api, hops = 0) {
  const rest = [];
  for (let at = abs; ; at = api.dirname(at)) {
    try {
      return api.join(fs.realpathSync(at), ...rest);
    } catch {
      const target = hops < MAX_LINK_HOPS ? storedTarget(at) : null;
      if (target !== null) {
        const parent = api.dirname(at) === at ? at : followLinks(api.dirname(at), api, hops + 1);
        return followLinks(api.join(api.resolve(parent, target), ...rest), api, hops + 1);
      }
      if (api.dirname(at) === at) return abs;
      rest.unshift(api.basename(at));
    }
  }
}

/** The target a link stores, or null when `p` is not a link. */
function storedTarget(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : null;
  } catch {
    return null;
  }
}

/**
 * A path named by the project a plan moves: as it was given, in the disk's spelling, as the
 * engine knows it, or by another spelling the records give it (a link leading to the folder
 * itself — RU-09.1.1 #46).
 */
export function isProjectPath(ctx, p) {
  return eqPath(p, ctx.from, ctx.ci) || eqPath(p, ctx.given, ctx.ci) || eqPath(p, ctx.fromEngine, ctx.ci) || (ctx.spellings ?? []).some((s) => s.self && eqPath(p, s.from, ctx.ci));
}

/** Keep the drive-letter case of an existing slug directory name. */
export function withDriveCase(slug, like) {
  if (!/^[A-Za-z]--/.test(slug) || !/^[A-Za-z]--/.test(like)) return slug;
  const lower = like[0] === like[0].toLowerCase();
  return (lower ? slug[0].toLowerCase() : slug[0].toUpperCase()) + slug.slice(1);
}

function comparable(p) {
  return stripVerbatim(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function eqPath(a, b, ci) {
  return ci ? comparable(a).toLowerCase() === comparable(b).toLowerCase() : comparable(a) === comparable(b);
}

export function isInside(child, parent, ci) {
  const c = ci ? comparable(child).toLowerCase() : comparable(child);
  const p = ci ? comparable(parent).toLowerCase() : comparable(parent);
  return c.startsWith(`${p}/`);
}

function swapCase(s) {
  return [...s].map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase())).join('');
}

/**
 * Whether the file system holding `abs` ignores case. Windows volumes do;
 * elsewhere it is probed (macOS can be case-sensitive APFS, Linux can mount
 * case-insensitive volumes): the same name with flipped case must resolve to
 * the same file.
 */
export async function detectCaseInsensitive(abs, platform) {
  if (platform === 'win32') return true;
  const api = pathApi(platform);
  let p = abs;
  for (;;) {
    const base = api.basename(p);
    if (/[a-zA-Z]/.test(base)) {
      const st = await fsp.stat(p).catch(() => null);
      if (st) {
        const flipped = await fsp.stat(api.join(api.dirname(p), swapCase(base))).catch(() => null);
        return Boolean(flipped && flipped.ino === st.ino && flipped.dev === st.dev);
      }
    }
    const parent = api.dirname(p);
    if (parent === p) return platform === 'darwin';
    p = parent;
  }
}

/**
 * The on-disk spelling of an existing path on case-insensitive file systems
 * (segments that do not exist keep the given spelling). Expands Windows 8.3
 * short names, which a project is rarely started from.
 */
export async function trueCase(abs, platform, ci) {
  if (!ci) return abs;
  if (platform === 'win32' && abs.includes('~')) {
    try {
      return normalizeAbs(fs.realpathSync.native(abs), platform);
    } catch {
      // fall through to the segment walk
    }
  }
  const api = pathApi(platform);
  const parts = splitAbsPath(abs);
  let cur = parts.kind === 'win' ? `${parts.drive.toUpperCase()}:\\` : '/';
  for (const seg of parts.segs) {
    let names = [];
    try {
      names = await fsp.readdir(cur);
    } catch {
      names = [];
    }
    const hit = names.find((n) => n === seg) ?? names.find((n) => n.toLowerCase() === seg.toLowerCase());
    cur = api.join(cur, hit ?? seg);
  }
  return cur;
}

/** Like trueCase, but keeps the requested spelling of the last segment (case-only renames). */
export async function trueCaseParent(abs, platform, ci) {
  const api = pathApi(platform);
  return api.join(await trueCase(api.dirname(abs), platform, ci), api.basename(abs));
}

/**
 * True when a sibling directory extends the base name with whitespace
 * ("repo copy" next to "repo"); then a space after the path is not a safe
 * boundary for rewriting.
 */
export async function hasSpaceExtendedSibling(abs, platform, ci) {
  const api = pathApi(platform);
  const base = ci ? api.basename(abs).toLowerCase() : api.basename(abs);
  let names = [];
  try {
    names = await fsp.readdir(api.dirname(abs));
  } catch {
    return false;
  }
  return names.some((n) => {
    const x = ci ? n.toLowerCase() : n;
    return x !== base && x.startsWith(base) && /^\s/.test(x.slice(base.length));
  });
}
