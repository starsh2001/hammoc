/**
 * HTML preview assets (RU-12.2 v2 #22, owner decision 2026-10-27).
 *
 * The HTML preview renders in a sandboxed iframe without `allow-same-origin` —
 * an opaque origin, so the session cookie never rides its requests and a
 * relative `./style.css` or `./logo.png` could not be fetched. Each preview is
 * given a short-lived token that grants read-only access to the HTML file's own
 * folder; the preview's base URL points at that token, and the token — not the
 * cookie — is what lets those requests through. The sandbox stays as it is.
 *
 * A token reaches only files inside its folder: no absolute paths, no `..`, and
 * no link or junction that lands outside the folder's real location. Hidden
 * entries below the folder (`.env`, `.git/…`) are never served — a page has no
 * use for them as assets, and the previewed page's own scripts run in the sandbox
 * (RU-12.2 v2 verify5 new-1).
 */

import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { isWithin, realTargetOf } from '../utils/pathContainment.js';
import { validateReadPath } from '../middleware/pathGuard.js';
import { networkSharePath } from '../utils/networkShareGrants.js';
import os from 'os';

/** How long a preview's asset token stays valid. Every re-render of the preview mints a new one. */
export const HTML_PREVIEW_ASSET_TTL_MS = 15 * 60_000;

/** Live tokens kept at most — typing in the editor re-renders the preview and mints one each time. */
export const HTML_PREVIEW_ASSET_MAX_GRANTS = 100;

/** Mount point of the asset route; the token and the folder-relative path follow it. */
export const HTML_PREVIEW_ASSET_ROUTE = '/api/html-preview-assets';

/**
 * BS-49: what a preview let out of its isolation (after a warning, with the
 * security-override switch on) may also reach:
 * - `data`: every file in the folder is readable by the page's scripts (CORS for all types);
 * - `outside`: any readable local file — the folder's parents and hidden entries too —
 *   addressed through the absolute-path base (`…/<token>/abs/<path>/`). Includes `data`.
 * - `secrets`: the sensitive places too (SENSITIVE_HOME_ENTRIES — credentials, keys,
 *   Hammoc's own data), which every other scope refuses. Includes `outside`.
 */
export interface GrantScope {
  data?: boolean;
  outside?: boolean;
  secrets?: boolean;
  /**
   * The editor's id for the preview (its frame name), so the editor can take the grant back
   * when the preview closes, changes level or re-renders (revokeHtmlPreviewGrants).
   */
  previewId?: string;
}

interface Grant extends GrantScope {
  folder: string;
  expiresAt: number;
}

const grants = new Map<string, Grant>();

function prune(now: number): void {
  for (const [token, grant] of grants) {
    if (grant.expiresAt <= now) grants.delete(token);
  }
  // Map iteration is insertion order — the oldest grants go first.
  while (grants.size >= HTML_PREVIEW_ASSET_MAX_GRANTS) {
    const oldest = grants.keys().next().value as string;
    grants.delete(oldest);
  }
}

/** Grant read-only access to `folder` for one preview; returns the token. */
export function grantHtmlPreviewFolder(folder: string, now = Date.now(), scope: GrantScope = {}): string {
  prune(now);
  const token = randomBytes(24).toString('base64url');
  grants.set(token, {
    folder: path.resolve(folder),
    expiresAt: now + HTML_PREVIEW_ASSET_TTL_MS,
    data: scope.data === true || scope.outside === true || scope.secrets === true,
    outside: scope.outside === true || scope.secrets === true,
    secrets: scope.secrets === true,
    previewId: scope.previewId,
  });
  return token;
}

/**
 * BS-49: take back grants — those minted for one preview (`previewId`), or every grant that
 * reaches past the standard folder scope (`'elevated'`: the security-override switch went off).
 */
export function revokeHtmlPreviewGrants(which: { previewId: string } | 'elevated'): void {
  for (const [token, grant] of grants) {
    if (which === 'elevated' ? grant.data || grant.outside || grant.secrets : grant.previewId === which.previewId) grants.delete(token);
  }
}

/**
 * Places under the home folder that hold credentials and keys — Hammoc's own data (session
 * secret, password hash: a page could forge a lasting sign-in), the AI engines' sign-ins,
 * SSH/GPG keys, cloud and registry credentials. Refused to every preview below the `secrets`
 * scope, which the person grants in the warning dialog (owner decision 2026-12-23: block what
 * is better blocked by default, let the warning open it). The screen's blocked-request report
 * names them by the same list (HTML preview support script).
 */
export const SENSITIVE_HOME_ENTRIES: readonly string[] = [
  // Hammoc and the AI engines
  '.hammoc', '.claude', '.claude.json', '.codex',
  // keys
  '.ssh', '.gnupg',
  // cloud and cluster sign-ins (Linux/macOS and Windows locations)
  '.aws', '.azure', '.kube', '.config/gcloud', 'AppData/Roaming/gcloud', '.vault-token',
  '.terraform.d/credentials.tfrc.json',
  // registries, package managers, git hosts
  '.docker', '.npmrc', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml', '.m2/settings.xml',
  '.gradle/gradle.properties', '.config/gh', 'AppData/Roaming/GitHub CLI', '.netrc', '.git-credentials',
  // databases
  '.pgpass',
];

async function sensitivePaths(): Promise<string[]> {
  const homes = [os.homedir(), process.env.HAMMOC_HOME_OVERRIDE].filter((h): h is string => !!h);
  const named = homes.flatMap((home) => SENSITIVE_HOME_ENTRIES.map((entry) => path.resolve(home, entry)));
  // Their real locations too, should one be a link or junction.
  const real = await Promise.all(named.map((p) => realTargetOf(p).catch(() => p)));
  return [...new Set([...named, ...real])];
}

/** Is either spelling of a file (as asked, or its real location) in a sensitive place? */
async function isSensitive(asked: string, real: string): Promise<boolean> {
  const places = await sensitivePaths();
  return [asked, real].some((p) => places.some((place) => isWithin(p, place)));
}

/** Path prefix (after the token) of an absolute-path asset address. */
const ABSOLUTE_PREFIX = 'abs/';

/**
 * The base URL a preview's relative references resolve against. Given the folder of an
 * `outside` grant, the base spells that folder's absolute path, so `../` climbs to the real
 * parent folders (`D:\repo\site` → `…/<token>/abs/D:/repo/site/`, `/home/u/site` →
 * `…/<token>/abs/home/u/site/`).
 */
export function htmlPreviewAssetBase(token: string, outsideFolder?: string): string {
  if (!outsideFolder) return `${HTML_PREVIEW_ASSET_ROUTE}/${token}/`;
  const segments = path.resolve(outsideFolder).split(/[\\/]/).filter(Boolean)
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'));
  return `${HTML_PREVIEW_ASSET_ROUTE}/${token}/${ABSOLUTE_PREFIX}${segments.join('/')}/`;
}

/** Does the token let the page's scripts read every file it reaches (not only page assets)? */
export function htmlPreviewGrantReadsAll(token: string): boolean {
  return grants.get(token)?.data === true;
}

/** True when a path below the folder passes through a dot-named file or folder. */
function isHiddenBelow(folder: string, target: string): boolean {
  return path.relative(folder, target).split(/[\\/]/).some((segment) => segment.startsWith('.'));
}

/**
 * The file a token's request names, or null when the token is unknown or expired,
 * the path leaves the folder or names a hidden entry, or it is not a file.
 */
export async function resolveHtmlPreviewAsset(
  token: string,
  relativePath: string,
  now = Date.now(),
): Promise<string | null> {
  const grant = grants.get(token);
  if (!grant) return null;
  if (grant.expiresAt <= now) {
    grants.delete(token);
    return null;
  }
  if (!relativePath || relativePath.includes('\0')) return null;
  if (grant.outside) return resolveOutside(grant, relativePath);
  if (path.isAbsolute(relativePath) || /^[\\/]/.test(relativePath) || /^[a-zA-Z]:/.test(relativePath)) return null;

  const resolved = path.resolve(grant.folder, relativePath);
  if (!isWithin(resolved, grant.folder) || resolved === path.resolve(grant.folder)) return null;
  if (isHiddenBelow(grant.folder, resolved)) return null;
  try {
    const [realFile, realFolder] = await Promise.all([realTargetOf(resolved), realTargetOf(grant.folder)]);
    // A visible link that lands on a hidden entry (`cfg` → `.git`) is refused too.
    if (!isWithin(realFile, realFolder) || isHiddenBelow(realFolder, realFile)) return null;
    // Never a sensitive place — even for an HTML file previewed from inside one (QA SEC-009);
    // only the `secrets` scope (outside path below) opens them.
    if (await isSensitive(resolved, realFile)) return null;
    if (!(await fs.stat(realFile)).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

/**
 * An `outside` grant's file: an absolute-path address names any readable local file (the
 * file endpoints' read rules — network shares refused unless granted); a plain relative
 * one still resolves against the folder. Hidden entries are served.
 */
async function resolveOutside(grant: Grant, relativePath: string): Promise<string | null> {
  let target: string;
  if (relativePath.startsWith(ABSOLUTE_PREFIX)) {
    const rest = relativePath.slice(ABSOLUTE_PREFIX.length);
    target = /^[A-Za-z]:/.test(rest) ? path.resolve(rest) : path.resolve('/' + rest);
  } else {
    target = path.resolve(grant.folder, relativePath);
  }
  try {
    const file = validateReadPath(grant.folder, target);
    // Never a network share (even one granted for opening — that grant is for that file in
    // the editor, not for a page's assets); a sensitive place only with the `secrets` scope.
    if (networkSharePath(file)) return null;
    const real = await realTargetOf(file);
    if (!grant.secrets && (await isSensitive(file, real))) return null;
    if (!(await fs.stat(real)).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/** Test seam: forget every grant. */
export function resetHtmlPreviewGrantsForTests(): void {
  grants.clear();
}
