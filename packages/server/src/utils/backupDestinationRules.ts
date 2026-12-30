/**
 * Destination rules shared by the backup REST controller and the setup-assistant MCP tools
 * (Story BS-39). Both paths save a destination through `backupSettingsService.setDestination`;
 * the checks that sit in front of that call live here once, so a second caller cannot
 * judge a destination differently from the settings screen.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import type { BackupDestination } from '@hammoc/shared';
import { BACKUP_NAS_PROTOCOLS } from '@hammoc/shared';
import { normalizeNasHostKey } from './backupNasRemote.js';

/** One host (or, for webdav, one URL) — see the `nas` branch of {@link destinationSchema}. */
export const nasAddressSchema = z.string().trim().min(1).regex(/^[^\s,*?!]+$/);

export const destinationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), path: z.string().min(1) }),
  z.object({
    kind: z.literal('s3'),
    endpoint: z.string().min(1),
    region: z.string().optional(),
    bucket: z.string().min(1),
    prefix: z.string().optional(),
  }),
  // Story BS-23. The address is a host for ftp/sftp and a URL for webdav; the protocol check
  // is the only shape rule — everything else is answered by the connection round-trip.
  z.object({
    kind: z.literal('nas'),
    protocol: z.enum(BACKUP_NAS_PROTOCOLS),
    // One host (or, for webdav, one URL): whitespace, commas and known_hosts wildcards would
    // turn the sftp pin line into a broader pattern or an extra line.
    address: nasAddressSchema,
    port: z.number().int().min(1).max(65535).optional(),
    user: z.string().min(1),
    path: z.string().optional(),
    // sftp only — the server identity the owner confirmed (re-checked by confirmedDestination).
    hostKey: z.object({ algorithm: z.string().min(1), key: z.string().min(1) }).optional(),
  }),
  // Story BS-50. The folder is one Hammoc created (listed or created through the Drive calls);
  // its id goes into an env value, so only Drive's id alphabet is accepted.
  z.object({
    kind: z.literal('gdrive'),
    folderId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
    folderName: z.string().trim().min(1).max(200),
    account: z.string().max(320).optional(),
  }),
]);

/**
 * The submitted destination with its host key checked (BS-23 host-key pin): an `sftp`
 * destination must carry a confirmed key — the connector would otherwise refuse every
 * server anyway, and a save that cannot connect is better refused here, in words. The
 * fingerprint is re-derived from the key; a submitted one is never trusted. Other kinds and
 * protocols drop the field. Null = refuse.
 */
export function confirmedDestination(destination: BackupDestination): BackupDestination | null {
  if (destination.kind !== 'nas') return destination;
  const { hostKey, ...rest } = destination;
  if (destination.protocol !== 'sftp') return rest;
  const normalized = hostKey ? normalizeNasHostKey(hostKey) : null;
  return normalized ? { ...rest, hostKey: normalized } : null;
}

/** A local destination must be an existing directory — the repository is created inside it. */
export async function checkLocalDestination(dirPath: string): Promise<'ok' | 'missing' | 'not-directory'> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory() ? 'ok' : 'not-directory';
  } catch {
    return 'missing';
  }
}
