/**
 * Story BS-50: how a `gdrive` destination becomes something restic can open.
 *
 * Same shape as the NAS remote (`backupNasRemote.ts`): restic reaches Google Drive through its
 * rclone backend, rclone takes the whole remote definition from `RCLONE_CONFIG_<NAME>_*`
 * environment variables, and Hammoc never runs rclone itself. Measured on rclone 1.75.1: a
 * remote defined only by env refreshes an expired access token from the refresh token and
 * carries on; its attempt to save the new token goes to the empty config path and leaves no
 * file behind.
 *
 * Pure on purpose — destination and token in, strings out.
 */

import type { BackupGdriveDestination } from '@hammoc/shared';

/** The remote name, fixed in code — the repository string and the env keys agree on it. */
export const GDRIVE_REMOTE_NAME = 'hammocgdrive';

const ENV_PREFIX = `RCLONE_CONFIG_${GDRIVE_REMOTE_NAME.toUpperCase()}_`;

/**
 * The only Drive scope Hammoc ever asks for: files and folders this OAuth app created. The
 * owner's other Drive content is out of reach by construction (owner decision 2026-12-23).
 */
export const GDRIVE_SCOPE = 'drive.file';

/** What rclone's `token` option holds — Go's `oauth2.Token` as JSON. */
export interface GdriveRcloneToken {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token stops working. */
  expiresAt: number;
}

/**
 * `hammoc/<machineId>` under the chosen folder. The folder itself is the remote's root
 * (`root_folder_id`), so the repository string names no folder: two destinations differ in
 * the env, not here — which is why the confirmed-repositories record keys on
 * {@link gdriveRepositoryKey} instead.
 */
export function buildGdriveRepositoryPath(machineId: string): string {
  return `rclone:${GDRIVE_REMOTE_NAME}:hammoc/${machineId}`;
}

/** One repository location's identity — the folder ID plus the per-machine path. */
export function gdriveRepositoryKey(destination: BackupGdriveDestination, machineId: string): string {
  return `gdrive:${destination.folderId}:hammoc/${machineId}`;
}

/**
 * The remote definition as env entries. `token` is absent when no sign-in is available — the
 * remote is still defined so the shape is the same, but the wrapper never starts restic in
 * that state (the sign-in is judged first).
 */
export function buildGdriveRemoteEnv(
  destination: BackupGdriveDestination,
  client: { clientId: string; clientSecret: string },
  token?: GdriveRcloneToken,
): Record<string, string> {
  return {
    [`${ENV_PREFIX}TYPE`]: 'drive',
    [`${ENV_PREFIX}CLIENT_ID`]: client.clientId,
    [`${ENV_PREFIX}CLIENT_SECRET`]: client.clientSecret,
    [`${ENV_PREFIX}SCOPE`]: GDRIVE_SCOPE,
    [`${ENV_PREFIX}ROOT_FOLDER_ID`]: destination.folderId,
    ...(token ? { [`${ENV_PREFIX}TOKEN`]: rcloneTokenJson(token) } : {}),
  };
}

/** rclone's token option value. `expiry` is RFC 3339, as Go's `time.Time` marshals. */
export function rcloneTokenJson(token: GdriveRcloneToken): string {
  return JSON.stringify({
    access_token: token.accessToken,
    token_type: 'Bearer',
    refresh_token: token.refreshToken,
    expiry: new Date(token.expiresAt).toISOString(),
  });
}

/** The env key holding the token — the maintenance guidance writes a placeholder under it. */
export const GDRIVE_TOKEN_ENV = `${ENV_PREFIX}TOKEN`;
