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

/** How long a preview's asset token stays valid. Every re-render of the preview mints a new one. */
export const HTML_PREVIEW_ASSET_TTL_MS = 15 * 60_000;

/** Live tokens kept at most — typing in the editor re-renders the preview and mints one each time. */
export const HTML_PREVIEW_ASSET_MAX_GRANTS = 100;

/** Mount point of the asset route; the token and the folder-relative path follow it. */
export const HTML_PREVIEW_ASSET_ROUTE = '/api/html-preview-assets';

interface Grant {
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
export function grantHtmlPreviewFolder(folder: string, now = Date.now()): string {
  prune(now);
  const token = randomBytes(24).toString('base64url');
  grants.set(token, { folder: path.resolve(folder), expiresAt: now + HTML_PREVIEW_ASSET_TTL_MS });
  return token;
}

/** The base URL a preview's relative references resolve against. */
export function htmlPreviewAssetBase(token: string): string {
  return `${HTML_PREVIEW_ASSET_ROUTE}/${token}/`;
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
  if (path.isAbsolute(relativePath) || /^[\\/]/.test(relativePath) || /^[a-zA-Z]:/.test(relativePath)) return null;

  const resolved = path.resolve(grant.folder, relativePath);
  if (!isWithin(resolved, grant.folder) || resolved === path.resolve(grant.folder)) return null;
  if (isHiddenBelow(grant.folder, resolved)) return null;
  try {
    const [realFile, realFolder] = await Promise.all([realTargetOf(resolved), realTargetOf(grant.folder)]);
    // A visible link that lands on a hidden entry (`cfg` → `.git`) is refused too.
    if (!isWithin(realFile, realFolder) || isHiddenBelow(realFolder, realFile)) return null;
    if (!(await fs.stat(realFile)).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

/** Test seam: forget every grant. */
export function resetHtmlPreviewGrantsForTests(): void {
  grants.clear();
}
