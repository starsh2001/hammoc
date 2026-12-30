/**
 * Story BS-49: network share paths a person chose to open after a warning.
 *
 * Reads refuse network shares (`\\server\share\…`, `//server/share/…`) — reaching one can
 * hand the server's Windows credentials to that host. With the security-override switch
 * on, the screen asks first and then grants that one path for a short while; the read
 * guard lets a granted path (or anything under a granted folder) through. Device paths
 * (`\\?\…`, `\\.\…`) are never granted.
 */

import path from 'path';

/** How long a granted share path stays open. */
export const NETWORK_SHARE_GRANT_TTL_MS = 15 * 60_000;

const grants = new Map<string, number>();

/** A network share path in one spelling (`\\host\share\x`, lower-cased) — or null if it is not one. */
export function networkSharePath(requested: string): string | null {
  const unified = requested.replace(/\//g, '\\');
  if (!/^\\\\[^\\?.][^\\]*\\[^\\]+/.test(unified)) return null;
  return path.win32.normalize(unified).replace(/\\+$/, '').toLowerCase();
}

/**
 * Shares that are not file shares — named pipes and mailslots (`\\host\pipe\…`), the IPC share —
 * are never granted: opening one talks to a local or remote service, not a file.
 */
const NON_FILE_SHARES = new Set(['pipe', 'mailslot', 'ipc$']);

/** Can `requested` be granted? A file-share path, on a Windows server (shares are Windows paths). */
export function isGrantableNetworkShare(requested: string, platform: NodeJS.Platform = process.platform): boolean {
  const key = networkSharePath(requested);
  if (!key || platform !== 'win32') return false;
  return !NON_FILE_SHARES.has(key.split('\\')[3] ?? '');
}

/** Grant `requested` (a file-share path) until the TTL; false when it cannot be granted. */
export function grantNetworkShare(requested: string, now = Date.now()): boolean {
  const key = networkSharePath(requested);
  if (!key || !isGrantableNetworkShare(requested)) return false;
  for (const [k, expiresAt] of grants) if (expiresAt <= now) grants.delete(k);
  grants.set(key, now + NETWORK_SHARE_GRANT_TTL_MS);
  return true;
}

/** Is `requested` a granted share path, or inside a granted share folder? */
export function isGrantedNetworkShare(requested: string, now = Date.now()): boolean {
  const key = networkSharePath(requested);
  if (!key) return false;
  for (const [granted, expiresAt] of grants) {
    if (expiresAt <= now) continue;
    if (key === granted || key.startsWith(granted + '\\')) return true;
  }
  return false;
}

/** Take back every grant — the security-override switch went off. */
export function revokeNetworkShareGrants(): void {
  grants.clear();
}

/** Test seam. */
export function resetNetworkShareGrantsForTests(): void {
  grants.clear();
}
