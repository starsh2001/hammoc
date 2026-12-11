/**
 * Story BS-23: how a `nas` destination becomes something restic can open.
 *
 * restic reaches SMB/FTP/SFTP/WebDAV-class storage through its rclone backend
 * (`rclone:<remote>:<path>`), and rclone accepts a remote's whole definition from
 * environment variables — `RCLONE_CONFIG_<NAME>_<OPTION>`. So a NAS destination needs no
 * rclone config file and no rclone invocation by Hammoc: this module turns the destination
 * into env entries, the wrapper adds them to restic's environment, and restic starts rclone
 * itself. Measured on restic 0.19.1 + rclone 1.75.1 for all three protocols.
 *
 * Pure on purpose — destination in, strings out — so every branch is testable without a
 * binary, and so the remote name has exactly one definition.
 */

import { createCipheriv, randomBytes } from 'node:crypto';
import type { BackupNasDestination, BackupNasHostKey } from '@hammoc/shared';
import { fingerprintOf, keyTypeOfAlgorithm, keyTypeOfBlob } from './sshHostKeyProbe.js';

/**
 * The remote name, fixed in code. The owner never types or sees a "remote" — they enter an
 * address and an account, and this is the name the two generated halves (repository string
 * and env keys) agree on.
 */
export const NAS_REMOTE_NAME = 'hammocnas';

const ENV_PREFIX = `RCLONE_CONFIG_${NAS_REMOTE_NAME.toUpperCase()}_`;

/**
 * rclone's "obscure" encoding: AES-256-CTR under a key that is public in rclone's source
 * (`fs/config/obscure`), random IV prepended, unpadded base64url. rclone REQUIRES password
 * options in this form. It is an encoding, not protection — anyone can reverse it — which
 * is why the plaintext stays in the hardened credentials file and this value exists only in
 * a child process's environment.
 *
 * Reimplemented rather than calling `rclone obscure` so Hammoc never executes rclone
 * directly (hard constraint 1 stays a statement about one wrapper and one binary).
 * Compatibility measured both ways against rclone 1.75.1 (`rclone reveal` of this output).
 */
const OBSCURE_KEY = Buffer.from(
  '9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638',
  'hex',
);

export function obscureRclonePassword(plain: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-ctr', OBSCURE_KEY, iv);
  return Buffer.concat([iv, cipher.update(plain, 'utf8'), cipher.final()]).toString('base64url');
}

/** `<path>/hammoc/<machineId>` on the remote — the same convention every destination uses. */
export function buildNasRepositoryPath(destination: BackupNasDestination, machineId: string): string {
  return `rclone:${NAS_REMOTE_NAME}:${nasRepositoryFolder(destination, machineId)}`;
}

function nasRepositoryFolder(destination: BackupNasDestination, machineId: string): string {
  // A leading slash is kept: on SFTP/FTP it is the difference between an absolute path and
  // one relative to the login folder. Trailing slashes and backslashes are only noise.
  // The slash is judged BEFORE the trailing ones go: `/` alone is the storage root, not
  // "no folder".
  const raw = (destination.path ?? '').trim().replace(/\\/g, '/');
  const lead = raw.startsWith('/') ? '/' : '';
  const folder = raw.replace(/^\/+|\/+$/g, '');
  return `${lead}${folder ? `${folder}/` : ''}hammoc/${machineId}`;
}

/** The port a `ftp`/`sftp` remote dials when none is given (rclone's defaults). */
const NAS_DEFAULT_PORT = { ftp: 21, sftp: 22 } as const;

/**
 * Where a NAS repository lives, as one string — the identity the "repositories seen here"
 * record keys on (RU-13.4 v2 #27). The repository string cannot serve: the remote is defined
 * by env, so it carries only the fixed remote name and the folder, and every NAS with the same
 * folder (the empty default above all) would read as one place. This adds what tells two NAS
 * locations apart — protocol, server, effective port, account — normalized so one place has
 * one key: host trimmed, unbracketed and lower-cased, an omitted port read as the protocol's
 * default, a WebDAV URL in its parsed form. The pinned host key is left out on purpose: a
 * server that changed its key is the identity check's business, and keying on it would read
 * the same repository as a never-seen place — the side that ends in `init`.
 */
export function nasRepositoryKey(destination: BackupNasDestination, machineId: string): string {
  let server: string;
  if (destination.protocol === 'webdav') {
    const typed = destination.address.trim();
    try {
      server = new URL(typed).href.replace(/\/+$/, '');
    } catch {
      server = typed.replace(/\/+$/, '');
    }
  } else {
    const host = destination.address.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
    const port = destination.port ?? NAS_DEFAULT_PORT[destination.protocol];
    server = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  }
  return `nas:${destination.protocol}://${destination.user}@${server}:${nasRepositoryFolder(destination, machineId)}`;
}

/** Is `key` a NAS entry in the form written before {@link nasRepositoryKey} existed? */
export function isLegacyNasRepositoryKey(key: string): boolean {
  return key.startsWith(`rclone:${NAS_REMOTE_NAME}:`);
}

/**
 * The remote definition as env entries. `obscuredPassword` is absent when no password is
 * stored yet — the remote is still defined, and the connection then fails as an ordinary
 * credentials rejection rather than as "remote not found".
 */
export function buildNasRemoteEnv(
  destination: BackupNasDestination,
  obscuredPassword?: string,
): Record<string, string> {
  const env: Record<string, string> = {
    [`${ENV_PREFIX}TYPE`]: destination.protocol,
    [`${ENV_PREFIX}USER`]: destination.user,
  };
  if (destination.protocol === 'webdav') {
    env[`${ENV_PREFIX}URL`] = destination.address;
    // Plain WebDAV. Vendor-specific quirks (Nextcloud chunking etc.) are not needed for a
    // restic repository's small immutable files.
    env[`${ENV_PREFIX}VENDOR`] = 'other';
  } else {
    // rclone's SFTP dial joins host and port verbatim: a bare IPv6 address fails ("too many
    // colons in address", measured on 1.75.1) — it must arrive bracketed.
    const host = destination.address.trim();
    env[`${ENV_PREFIX}HOST`] =
      destination.protocol === 'sftp' && host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    if (destination.port !== undefined) env[`${ENV_PREFIX}PORT`] = String(destination.port);
  }
  if (obscuredPassword) env[`${ENV_PREFIX}PASS`] = obscuredPassword;
  return env;
}

/**
 * The host-key pin of an `sftp` remote: rclone checks the server against `knownHostsFile`
 * (holding {@link nasKnownHostsLine}) and negotiates only the confirmed key's algorithm, so
 * the key it is shown is the one that was confirmed. Without `known_hosts_file` rclone
 * accepts ANY server key — the gap this closes. The caller always passes a file: an
 * unconfirmed destination gets an empty one, which refuses every server.
 */
export function buildNasHostKeyEnv(
  destination: BackupNasDestination,
  knownHostsFile: string,
): Record<string, string> {
  if (destination.protocol !== 'sftp') return {};
  return {
    [`${ENV_PREFIX}KNOWN_HOSTS_FILE`]: knownHostsFile,
    ...(destination.hostKey ? { [`${ENV_PREFIX}HOST_KEY_ALGORITHMS`]: destination.hostKey.algorithm } : {}),
  };
}

/**
 * The `known_hosts` line for an `sftp` destination's confirmed key, or '' when none is
 * confirmed. The host is ALWAYS written `[host]:port`: the known_hosts parser rclone uses
 * (Go `x/crypto/ssh/knownhosts`) splits a bracketed pattern into host and port, so this one
 * form matches a name, an IPv4 and an IPv6 address on any port — whereas the `[addr]`
 * shape `knownhosts.Normalize` produces for IPv6 on port 22 is refused by that same parser
 * ("missing port in address"), which would fail every connection.
 */
export function nasKnownHostsLine(destination: BackupNasDestination): string {
  if (destination.protocol !== 'sftp' || !destination.hostKey) return '';
  const host = destination.address.trim().replace(/^\[(.*)\]$/, '$1');
  const pattern = `[${host}]:${destination.port ?? 22}`;
  const keyType = keyTypeOfBlob(Buffer.from(destination.hostKey.key, 'base64'));
  return `${pattern} ${keyType} ${destination.hostKey.key}
`;
}

/**
 * A host key as submitted by a client, checked and with its fingerprint re-derived from the
 * key itself (a submitted fingerprint is never trusted). Null when the algorithm is not one
 * the probe offers or the blob does not carry that algorithm's key type.
 */
export function normalizeNasHostKey(raw: { algorithm: string; key: string }): BackupNasHostKey | null {
  const expected = keyTypeOfAlgorithm(raw.algorithm);
  if (!expected || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw.key)) return null;
  const blob = Buffer.from(raw.key, 'base64');
  if (keyTypeOfBlob(blob) !== expected) return null;
  return { algorithm: raw.algorithm, key: blob.toString('base64'), fingerprint: fingerprintOf(blob) };
}

/**
 * A config path that holds nothing. Without it rclone reads the owner's personal
 * `rclone.conf`, where a same-named remote would blend into ours. `os.devNull` is NOT usable
 * here: on Windows it is `\\.\nul`, which rclone rejects ("path consists entirely of
 * separators"), while the bare device name works (measured).
 */
export function emptyRcloneConfigPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}
