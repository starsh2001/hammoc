/**
 * Story 49.6 (AC3/AC4): build the DISPLAY-ONLY manual maintenance procedure.
 *
 * ## Why a pure function, and why on the server
 *
 * `forget`/`prune`/`unlock` exist in Hammoc exclusively as the strings this module returns
 * (hard constraint 1). Making the generator a pure function — inputs in, strings out, no
 * wrapper, no child_process, no restic import — is what makes "display-only" a TESTABLE
 * property rather than a promise: the test asserts this module's import list, and the
 * wrapper's exhaustive argv test separately asserts `forget`/`prune` never reach a process
 * (the `backupRestoreGuidance.ts` pure-module precedent, and the same reason the strings
 * are built server-side at all: the repository string depends on destination + machineId,
 * which the client must not re-derive).
 *
 * ## The password rule
 *
 * The repository password is NOT an input and appears in no output. The `<password>`
 * placeholder marks where the owner pastes it after re-revealing via the existing
 * `GET /api/backup/password` — the password body surface stays at exactly three (49.4's
 * route-test assertion, unchanged by this story).
 *
 * ## Stale locks (AC4 — verdict cited, not re-measured)
 *
 * Spike 49.1 §4.3/§4.4 settled this: without delete permission a stale lock never clears
 * (unlock is implemented as lock-file deletion → Access denied; no auto-expiry; lock-taking
 * commands exit 11), while `--no-lock` reads keep working. So the procedure offers the two
 * real recovery paths — `restic unlock` under delete-capable credentials, or deleting the
 * `locks/` files at the destination directly — and notes that snapshot browsing/diff never
 * needed the lock in the first place.
 */

import type {
  BackupDestination,
  BackupMaintenanceGuidance,
  BackupMaintenanceStep,
} from '@hammoc/shared';
import { buildRepositoryPath } from '../services/backupSettingsService.js';
import { buildNasHostKeyEnv, buildNasRemoteEnv, emptyRcloneConfigPath } from './backupNasRemote.js';
import { GDRIVE_REMOTE_NAME, GDRIVE_TOKEN_ENV } from './backupGdriveRemote.js';

export interface MaintenanceGuidanceInput {
  destination: BackupDestination;
  machineId: string;
  /** Decides shell syntax for the copyable lines (`$env:` vs `export`). */
  platform: NodeJS.Platform;
  /** `sftp` only: the known_hosts file holding the confirmed key (the same file the wrapper
   * uses) — without it a pasted command would let rclone accept ANY server's key. */
  nasKnownHostsFile?: string;
  /** `nas`/`gdrive`: the folder holding the managed connector (rclone). NAS readiness accepts only
   * that copy, so the owner's shell usually has no rclone on PATH — the wrapper puts this
   * folder first on PATH for every call, and the pasted commands must do the same. */
  nasConnectorDir?: string;
}

/** One `NAME=value` line in the platform's shell syntax. Values are quoted verbatim. */
function envLine(platform: NodeJS.Platform, name: string, value: string): string {
  return platform === 'win32' ? `$env:${name} = "${value}"` : `export ${name}="${value}"`;
}

/**
 * The default retention window in the copyable `forget` line. A concrete value so the
 * command runs as pasted; the screen text says to adjust it. 90 days keeps three months
 * of history, which comfortably covers the epic's founding scenario (restoring recent
 * sessions) while actually freeing space on a repository that grew for years.
 */
export const DEFAULT_KEEP_WITHIN = '90d';

export function buildMaintenanceGuidance(input: MaintenanceGuidanceInput): BackupMaintenanceGuidance {
  const { destination, machineId, platform, nasKnownHostsFile, nasConnectorDir } = input;
  const repositoryPath = buildRepositoryPath(destination, machineId);

  const steps: BackupMaintenanceStep[] = [];

  // (a) environment preparation — repository string first, then the password placeholder,
  // then (S3 only) delete-capable object-storage keys. The keys Hammoc stores are expected
  // to be append-only (the epic's recommended setup), which is exactly why cleanup needs a
  // DIFFERENT, delete-capable pair pasted here.
  steps.push({
    id: 'env-repository',
    commands: [envLine(platform, 'RESTIC_REPOSITORY', repositoryPath)],
  });
  steps.push({
    id: 'env-password',
    commands: [envLine(platform, 'RESTIC_PASSWORD', '<password>')],
  });
  if (destination.kind === 's3') {
    steps.push({
      id: 'env-s3-keys',
      commands: [
        envLine(platform, 'AWS_ACCESS_KEY_ID', '<delete-capable-access-key-id>'),
        envLine(platform, 'AWS_SECRET_ACCESS_KEY', '<delete-capable-secret-access-key>'),
        ...(destination.region ? [envLine(platform, 'AWS_DEFAULT_REGION', destination.region)] : []),
      ],
    });
  }
  if (destination.kind === 'nas') {
    // Story BS-23: the same remote definition the wrapper injects, with the password left
    // as a placeholder — the stored NAS password appears in no output, like the repository
    // password. rclone wants its obscured form, hence the `rclone obscure` hint on that line.
    steps.push({
      id: 'env-nas',
      commands: [
        ...Object.entries({
          ...buildNasRemoteEnv(destination),
          ...(nasKnownHostsFile ? buildNasHostKeyEnv(destination, nasKnownHostsFile) : {}),
        }).map(([name, value]) => envLine(platform, name, value)),
        envLine(platform, 'RCLONE_CONFIG_HAMMOCNAS_PASS', '<rclone obscure output of the NAS password>'),
        // The same two things the wrapper sets on every NAS call: an empty rclone config, so
        // the owner's personal `rclone.conf` cannot blend a same-named remote into ours, and
        // the managed connector folder first on PATH, where restic looks for `rclone`.
        envLine(platform, 'RCLONE_CONFIG', emptyRcloneConfigPath(platform)),
        ...(nasConnectorDir
          ? [
              envLine(
                platform,
                'PATH',
                platform === 'win32' ? `${nasConnectorDir};$env:PATH` : `${nasConnectorDir}:$PATH`,
              ),
            ]
          : []),
      ],
    });
  }

  if (destination.kind === 'gdrive') {
    // Story BS-50: Hammoc's sign-in reaches only what Hammoc's OAuth app created, and its token
    // is never shown. So the manual path signs rclone in with rclone's OWN app at full Drive
    // scope (`rclone authorize drive` opens a browser and prints the token) and points it at
    // the same folder by ID. Display-only, token as a placeholder.
    const token = '<token printed by: rclone authorize drive>';
    steps.push({
      id: 'env-gdrive',
      commands: [
        envLine(platform, `RCLONE_CONFIG_${GDRIVE_REMOTE_NAME.toUpperCase()}_TYPE`, 'drive'),
        envLine(platform, `RCLONE_CONFIG_${GDRIVE_REMOTE_NAME.toUpperCase()}_SCOPE`, 'drive'),
        envLine(platform, `RCLONE_CONFIG_${GDRIVE_REMOTE_NAME.toUpperCase()}_ROOT_FOLDER_ID`, destination.folderId),
        // Single quotes: the pasted token is JSON, full of double quotes.
        platform === 'win32' ? `$env:${GDRIVE_TOKEN_ENV} = '${token}'` : `export ${GDRIVE_TOKEN_ENV}='${token}'`,
        envLine(platform, 'RCLONE_CONFIG', emptyRcloneConfigPath(platform)),
        ...(nasConnectorDir
          ? [envLine(platform, 'PATH', platform === 'win32' ? `${nasConnectorDir};$env:PATH` : `${nasConnectorDir}:$PATH`)]
          : []),
      ],
    });
  }

  // (b) cleanup — two commands, deliberately separate: `forget` drops snapshot records,
  // `prune` is the pass that actually rewrites packs and frees space.
  steps.push({ id: 'forget', commands: [`restic forget --keep-within ${DEFAULT_KEEP_WITHIN}`] });
  steps.push({ id: 'prune', commands: ['restic prune'] });

  // (c) stale-lock release — the two paths the 49.1 verdict left open, then the reassurance
  // that `--no-lock` reads (Hammoc's snapshot list/diff) never depended on the lock.
  steps.push({ id: 'unlock', commands: ['restic unlock'] });
  if (destination.kind === 'local') {
    // POSIX shells do not expand a wildcard inside quotes, so only the directory is quoted
    // and `/*` stays outside (RU-13.4 v2 #17) — `rm -f "…/locks/*"` silently removed nothing.
    // PowerShell's Remove-Item expands the wildcard in its path argument itself.
    steps.push({
      id: 'delete-locks',
      commands: [
        platform === 'win32'
          ? `Remove-Item "${repositoryPath}\\locks\\*" -Force`
          : `rm -f "${repositoryPath.replace(/\\/g, '/')}/locks"/*`,
      ],
    });
  } else {
    // Object storage / NAS: the lock files live under `<repository>/locks/` at the
    // destination and are deleted from the provider's console or the NAS's file browser —
    // there is no local command line to hand out.
    steps.push({ id: 'delete-locks', commands: [] });
  }
  steps.push({ id: 'no-lock-reads', commands: [] });

  return { repositoryPath, destinationKind: destination.kind, steps };
}
