/**
 * Story 49.1: Backup settings HTTP handlers (Epic 49).
 *
 * ## Graceful shape
 *
 * Probe and verification failures answer `200 + reason`, never 500. `/api/codex-status` and
 * `/api/codex-usage` set this convention, and it is what keeps the backup settings screen in a
 * *guidance* state rather than an error banner when restic is not installed. Server boot is
 * likewise independent of restic's presence.
 *
 * ## Secret surfaces
 *
 * Exactly two responses may carry the repository password, and both are deliberate:
 *
 *   1. `PUT /destination` — only on the round that mints it (AC3's one-time reveal)
 *   2. `GET /password`    — the explicit re-reveal
 *
 * Every other response body is the secret-free summary projection. A third surface would be a
 * defect, and the route test asserts the count rather than trusting review.
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import type {
  BackupBinaryStatus,
  BackupDestination,
  BackupNasHostKeyResponse,
  BackupSettingsSummary,
  BackupSetupInputState,
} from '@hammoc/shared';
import { BACKUP_SCHEDULE_INTERVALS } from '@hammoc/shared';
import { backupSettingsService, isBackupReady } from '../services/backupSettingsService.js';
import { backupRunService } from '../services/backupRunService.js';
import { backupScheduleService } from '../services/backupScheduleService.js';
import {
  checkLocalDestination,
  confirmedDestination,
  destinationSchema,
  nasAddressSchema,
} from '../utils/backupDestinationRules.js';
import { probeSshHostKey, SshProbeError } from '../utils/sshHostKeyProbe.js';
import { resticService } from '../services/resticService.js';
import {
  backupSetupInputLedger,
  disconnectBackupDestination,
  installBackupComponent,
} from '../services/backupSetupService.js';
import {
  BACKUP_SNAPSHOT_ID_PATTERN,
  applyBackupTargets,
  diffSnapshots,
  listSnapshotSummaries,
  readMaintenanceGuidance,
  refreshBackupCapacity,
  rescanBackupBinary,
  setManualBinaryPath,
} from '../services/backupAdminService.js';
import { createLogger } from '../utils/logger.js';
import { GdriveAuthError, googleDriveAuthService } from '../services/googleDriveAuthService.js';

const log = createLogger('backupController');

const postNasHostKeySchema = z.object({
  address: nasAddressSchema,
  port: z.number().int().min(1).max(65535).optional(),
  /** The algorithm already pinned for this server, asked for first (see the probe). */
  preferAlgorithm: z.string().optional(),
});

/** The destination-kind secrets a save or reconnect may carry — never echoed back. */
const destinationSecretsSchema = {
  s3AccessKeyId: z.string().optional(),
  s3SecretAccessKey: z.string().optional(),
  nasPassword: z.string().optional(),
  /** Story BS-50: a finished Google sign-in — the server swaps it for the token it holds. */
  gdriveLogin: z.string().optional(),
};

const gdriveFoldersSchema = z.object({ loginId: z.string().min(1).optional() });
const gdriveCreateFolderSchema = z.object({
  loginId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(200),
});

/**
 * Story BS-50: a Google Drive destination takes its account and its token from the sign-in
 * the request names — never from the request itself. Other kinds pass through. `expired` =
 * the named sign-in is gone (or was never finished); the person signs in again.
 */
function withGdriveLogin(
  destination: BackupDestination,
  loginId: string | undefined,
): { destination: BackupDestination; gdriveRefreshToken?: string } | 'expired' {
  if (destination.kind !== 'gdrive' || !loginId) return { destination };
  const login = googleDriveAuthService.finishedLogin(loginId);
  if (!login) return 'expired';
  const { account: _fromRequest, ...rest } = destination;
  return {
    destination: { ...rest, ...(login.account ? { account: login.account } : {}) },
    gdriveRefreshToken: login.refreshToken,
  };
}

/** The refresh token a Drive call made by the screen runs on: a fresh sign-in, else the stored one. */
async function gdriveTokenFor(loginId: string | undefined): Promise<string | undefined> {
  if (loginId) return googleDriveAuthService.finishedLogin(loginId)?.refreshToken;
  const [summary, credentials] = await Promise.all([
    backupSettingsService.getSummary(),
    backupSettingsService.readCredentials(),
  ]);
  return summary.destination?.kind === 'gdrive' ? credentials.gdriveRefreshToken : undefined;
}

function gdriveFailure(err: unknown): { ok: false; reason: GdriveAuthError['reason']; errorMessage?: string } {
  if (err instanceof GdriveAuthError) return { ok: false, reason: err.reason, errorMessage: err.message };
  return { ok: false, reason: 'unknown', errorMessage: err instanceof Error ? err.message : String(err) };
}

const putDestinationSchema = z.object({
  destination: destinationSchema,
  ...destinationSecretsSchema,
  /**
   * ISSUE-135: the owner saw "this destination already holds repositories" and answered
   * "create a new one anyway". Absent on the first attempt, which is what makes the prompt
   * happen at all.
   */
  confirmNewIdentity: z.boolean().optional(),
  /**
   * RU-13.5 v2 #21: the secret-input card this save was made from. The verdict below is
   * pinned onto that card's request so every viewer shows the same failure line.
   */
  setupInput: z.object({ sessionId: z.string().min(1), requestId: z.string().min(1) }).optional(),
});

const postResolveSetupInputSchema = z.object({ id: z.string().min(1) });

const putBinarySchema = z.object({
  /** `null`/empty clears the override and hands resolution back to PATH detection. */
  manualResticPath: z.string().nullable().optional(),
});

const putEnabledSchema = z.object({ enabled: z.boolean() });

// Out-of-enum intervals are a format error → 400, the same line the `enabled` boolean draws.
// Graceful shape is for probe/verify outcomes, not malformed bodies.
const putScheduleSchema = z.object({ interval: z.enum(BACKUP_SCHEDULE_INTERVALS) });

const postRunSchema = z.object({ acknowledgeFirstBackup: z.boolean().optional() });

// Story 49.4: snapshot ids as restic prints them — full (64) or short (8+) hex.
const snapshotIdSchema = z.string().regex(BACKUP_SNAPSHOT_ID_PATTERN);

const diffQuerySchema = z.object({ from: snapshotIdSchema, to: snapshotIdSchema });

const postRestoreSchema = z.object({
  snapshotId: snapshotIdSchema,
  mode: z.enum(['in-place', 'folder']),
  targetPath: z.string().min(1).optional(),
  includePaths: z.array(z.string().min(1)).max(500).optional(),
  confirmOverwrite: z.boolean().optional(),
});

const postReconnectSchema = z.object({
  destination: destinationSchema,
  password: z.string().min(1),
  machineId: z.string().min(1).optional(),
  ...destinationSecretsSchema,
});

const postDiscoverSchema = z.object({ path: z.string().min(1) });

// Story 49.5: the acknowledgement names its interval so a stale banner cannot erase a
// newer alert. Alert ids are stored in the user-facing short form, same charset as diffs.
const postLossAckSchema = z.object({
  fromId: snapshotIdSchema,
  toId: snapshotIdSchema,
});

// RU-13.4 v2 #12: the dismissal names the notice's `since` for the same reason.
const postLossDetectionFailureDismissSchema = z.object({
  since: z.number().int().nonnegative(),
});

// Story 49.6: bytes, whole and positive — or null to clear (unset IS the default state).
const putCapacityThresholdSchema = z.object({
  warnBytes: z.number().int().positive().nullable(),
});

const putTargetsSchema = z.object({
  includeFileHistory: z.boolean().optional(),
  classification: z
    .object({
      scope: z.enum(['global', 'project']),
      name: z.string(),
      // `null` withdraws a decision — an explicit value, because JSON has no way to say
      // "remove this key" with `undefined`.
      decision: z.enum(['include', 'ignore']).nullable(),
    })
    .optional(),
});

/** Keep only the secrets that were actually sent — an absent field must not erase a stored one. */
function pickSecrets(body: { s3AccessKeyId?: string; s3SecretAccessKey?: string; nasPassword?: string }) {
  return {
    ...(body.s3AccessKeyId ? { s3AccessKeyId: body.s3AccessKeyId } : {}),
    ...(body.s3SecretAccessKey ? { s3SecretAccessKey: body.s3SecretAccessKey } : {}),
    ...(body.nasPassword ? { nasPassword: body.nasPassword } : {}),
  };
}

/** Bad request body → 400. Everything else in this controller prefers `200 + reason`. */
function badRequest(res: Response, message: string): void {
  res.status(400).json({ error: { code: 'INVALID_REQUEST', message } });
}

/**
 * Express 4 does not catch rejections from async handlers, so every handler is wrapped.
 *
 * Note what does NOT reach here: a missing restic binary and a failed verification are normal
 * states answered with `200 + reason`. What does reach here is genuinely exceptional — chiefly
 * an unreadable `backup.json`, which the settings service refuses to paper over because
 * regenerating the machine id would orphan the repository.
 */
function guard(
  fn: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      log.error(`backup request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.status(500).json({
          error: {
            code: 'BACKUP_ERROR',
            message: err instanceof Error ? err.message : 'Backup request failed',
          },
        });
      }
    }
  };
}

/**
 * The status-shaped envelope every settings-returning answer shares: binary, summary, readiness
 * — and the scheduler view (RU-13.5 v2 verify8 신규-B). "Next due" is computed from the settings
 * (interval, enabled, last success, the repository), and the screen keeps whatever view it was
 * last given, so an answer that hands back changed settings without the view they imply leaves a
 * stale "next due" on screen (switching backup off kept showing one). Building the envelope here,
 * once, is what keeps the view riding with every settings answer instead of with `GET /status`
 * alone.
 */
async function statusEnvelope(binary: BackupBinaryStatus, settings: BackupSettingsSummary) {
  return {
    binary,
    settings,
    ready: isBackupReady(settings, binary),
    // Memory + the same local settings file — no remote round-trip is added.
    schedule: await backupScheduleService.getState(),
  };
}

const handlers = {
  /**
   * GET /api/backup/status
   * Binary status + secret-free settings summary + readiness — one round-trip draws the screen.
   */
  async getStatus(_req: Request, res: Response): Promise<void> {
    const binary = await resticService.getBinaryStatus();
    const settings = await backupSettingsService.getSummary();
    // `run` rides along so a browser that just opened — or just reconnected — picks up an
    // in-flight backup without waiting for the next progress push. It is read from memory; the
    // first-backup determination, which needs a remote round-trip, deliberately does not happen
    // here because this endpoint is hit every time the settings screen opens.
    res.json({
      ...(await statusEnvelope(binary, settings)),
      run: backupRunService.getState(),
    });
  },

  /**
   * POST /api/backup/run — start a round (Story 49.2 AC3/AC4/AC7).
   *
   * Returns as soon as the round is *underway*, not when it finishes: a first backup is hours
   * of work, and the screen follows it over the socket. Every refusal is `200` with a flag —
   * already running, first-backup notice not yet acknowledged, or readiness gate shut — and in
   * all of them `run` is the unchanged current state.
   */
  async startRun(req: Request, res: Response): Promise<void> {
    const parsed = postRunSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badRequest(res, 'acknowledgeFirstBackup must be a boolean');
    const result = await backupRunService.start({
      trigger: 'manual',
      ...(parsed.data.acknowledgeFirstBackup ? { acknowledgeFirstBackup: true } : {}),
    });
    res.json(result);
  },

  /** POST /api/backup/run/cancel — ask the round to stop. Not an error when nothing is running. */
  async cancelRun(_req: Request, res: Response): Promise<void> {
    res.json({ run: backupRunService.cancel() });
  },

  /**
   * PUT /api/backup/targets — what the next round includes (Story 49.2 AC1/AC2c).
   *
   * Two independent knobs in one endpoint because they answer the same question from the same
   * screen section: the optional `file-history` root, and one classification decision about an
   * unclassified config entry.
   *
   * A refused classification is `200 + rejected`, and the refusal itself lives in the settings
   * service rather than here — a rule that guards hard constraint 4 must not be one new caller
   * away from being skipped.
   */
  async setTargets(req: Request, res: Response): Promise<void> {
    const parsed = putTargetsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badRequest(res, 'Invalid targets payload');

    res.json(await applyBackupTargets(parsed.data));
  },

  /** POST /api/backup/binary — save (or clear) the manual restic path, then re-resolve. */
  async setBinaryPath(req: Request, res: Response): Promise<void> {
    const parsed = putBinarySchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'manualResticPath must be a string or null');

    res.json(await setManualBinaryPath(parsed.data.manualResticPath ?? null));
  },

  /**
   * POST /api/backup/binary/install — the managed install (owner request, 2026-09-23).
   *
   * Downloads the pinned restic release into `~/.hammoc/bin`; the resolver prefers that
   * location over PATH. Failures are `200 + reason` (graceful shape) — a dead network is a
   * guidance state, not a 500.
   *
   * On success the manual path is CLEARED: the install click is a newer statement of intent
   * than any stored override, and a stale manual path pointing at a vanished binary would
   * otherwise shadow the file that was just installed (manual outranks managed by design).
   */
  async installBinary(_req: Request, res: Response): Promise<void> {
    const result = await installBackupComponent('restic');

    const binary = await resticService.getBinaryStatus();
    const settings = await backupSettingsService.getSummary();
    res.json({
      ok: result.ok,
      ...(result.ok ? {} : { reason: result.reason }),
      ...(!result.ok && result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(await statusEnvelope(binary, settings)),
    });
  },

  /**
   * POST /api/backup/nas/host-key — the host key an SFTP server presents, for the owner to
   * confirm before an `sftp` destination is saved (BS-23 host-key pin). Opens no session and
   * sends no credential. Graceful shape: `{ ok: false, reason }` when no key could be read.
   */
  async probeNasHostKey(req: Request, res: Response): Promise<void> {
    const parsed = postNasHostKeySchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'address must be a non-empty string');
    try {
      const hostKey = await probeSshHostKey(parsed.data.address, parsed.data.port ?? 22, undefined, parsed.data.preferAlgorithm);
      res.json({ ok: true, hostKey } satisfies BackupNasHostKeyResponse);
    } catch (err) {
      const probeError = err instanceof SshProbeError ? err : new SshProbeError('unknown', String(err));
      res.json({ ok: false, reason: probeError.reason, errorMessage: probeError.message } satisfies BackupNasHostKeyResponse);
    }
  },

  /**
   * POST /api/backup/connector/install — the network-storage connector (Story BS-23).
   *
   * Same managed pipeline and the same graceful shape as the restic install. Nothing to
   * clear afterwards: the connector has no manual-path override, and the wrapper looks for
   * the managed file by existence on every call.
   */
  async installConnector(_req: Request, res: Response): Promise<void> {
    const result = await installBackupComponent('connector');
    const binary = await resticService.getBinaryStatus();
    const settings = await backupSettingsService.getSummary();
    res.json({
      ok: result.ok,
      ...(result.ok ? {} : { reason: result.reason }),
      ...(!result.ok && result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(await statusEnvelope(binary, settings)),
    });
  },

  /**
   * POST /api/backup/binary/rescan
   * Drop the cached resolution and look again — the button that does not wait out the miss TTL.
   */
  async rescanBinary(_req: Request, res: Response): Promise<void> {
    res.json(await rescanBackupBinary());
  },

  /**
   * POST /api/backup/gdrive/login — start a Google sign-in (Story BS-50). Answers the code
   * and address the person uses on any device; the device code stays here.
   */
  async startGdriveLogin(_req: Request, res: Response): Promise<void> {
    res.json(await googleDriveAuthService.startLogin());
  },

  /** POST /api/backup/gdrive/login/:loginId/poll — where the sign-in stands. */
  async pollGdriveLogin(req: Request, res: Response): Promise<void> {
    res.json(await googleDriveAuthService.pollLogin(req.params.loginId));
  },

  /** DELETE /api/backup/gdrive/login/:loginId — the person cancelled the sign-in. */
  async cancelGdriveLogin(req: Request, res: Response): Promise<void> {
    googleDriveAuthService.cancelLogin(req.params.loginId);
    res.json({ ok: true });
  },

  /** POST /api/backup/gdrive/folders — the backup folders Hammoc created in this Drive. */
  async listGdriveFolders(req: Request, res: Response): Promise<void> {
    const parsed = gdriveFoldersSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badRequest(res, 'Invalid folders payload');
    try {
      const folders = await googleDriveAuthService.listFolders(await gdriveTokenFor(parsed.data.loginId));
      res.json({ ok: true, folders });
    } catch (err) {
      res.json(gdriveFailure(err));
    }
  },

  /** POST /api/backup/gdrive/folder — create a backup folder at the top of My Drive. */
  async createGdriveFolder(req: Request, res: Response): Promise<void> {
    const parsed = gdriveCreateFolderSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'A folder name is required');
    try {
      const folder = await googleDriveAuthService.createFolder(
        await gdriveTokenFor(parsed.data.loginId),
        parsed.data.name,
      );
      res.json({ ok: true, folder });
    } catch (err) {
      res.json(gdriveFailure(err));
    }
  },

  /**
   * PUT /api/backup/destination
   * Save destination + credentials, then verify the round-trip immediately.
   *
   * The generated repository password rides along **only on the round that creates it**.
   *
   * ISSUE-135: when the destination already holds someone else's repositories and this machine
   * has none of its own yet, the round answers `existingMachineIds` and saves nothing — see
   * `backupSettingsService.setDestination`.
   */
  async setDestination(req: Request, res: Response): Promise<void> {
    const parsed = putDestinationSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'Invalid destination payload');

    const confirmed = confirmedDestination(parsed.data.destination as BackupDestination);
    if (!confirmed) return badRequest(res, 'An SFTP destination needs a confirmed server host key');
    // A build without a Google OAuth client cannot sign in or refresh, so a Drive destination
    // saved there could only ever fail — refuse it as the screen's "not available" already says.
    if (confirmed.kind === 'gdrive' && !googleDriveAuthService.isConfigured()) {
      return badRequest(res, 'Google Drive is not available in this build');
    }
    const signedIn = withGdriveLogin(confirmed, parsed.data.gdriveLogin);
    if (signedIn === 'expired') return badRequest(res, 'The Google sign-in has expired — sign in again');
    const destination = signedIn.destination;
    if (destination.kind === 'local') {
      const local = await checkLocalDestination(destination.path);
      if (local === 'not-directory') return badRequest(res, 'Local destination is not a directory');
      if (local === 'missing') return badRequest(res, 'Local destination does not exist');
    }

    // The save clears the verification stamp and the round-trip below writes the verdict; in
    // between the destination is not judged yet, and a schedule tick must not read it as a
    // failed one (RU-13.5 v2 verify11 #18) — so both run inside one verification span.
    const saved = await backupSettingsService.whileVerifying(async () => {
      const { generatedPassword, existingMachineIds } = await backupSettingsService.setDestination(
        destination,
        {
          ...pickSecrets(parsed.data),
          ...(signedIn.gdriveRefreshToken ? { gdriveRefreshToken: signedIn.gdriveRefreshToken } : {}),
        },
        { confirmNewIdentity: parsed.data.confirmNewIdentity === true },
      );
      // ISSUE-135: repositories already live here and none is ours — nothing was persisted,
      // so there is no configured destination to verify.
      if (existingMachineIds && existingMachineIds.length > 0) return { existingMachineIds };
      return { generatedPassword, verify: await resticService.verifyConnection(destination) };
    });

    // ISSUE-135: answer with the candidates so the screen can offer adoption before a second
    // identity exists.
    if (!('verify' in saved)) {
      const binaryStatus = await resticService.getBinaryStatus();
      const currentSettings = await backupSettingsService.getSummary();
      res.json({ ...(await statusEnvelope(binaryStatus, currentSettings)), existingMachineIds: saved.existingMachineIds });
      return;
    }

    const { generatedPassword, verify } = saved;
    // Persisted: the sign-in's token now lives in the credentials file only, and any token cached
    // for a previous sign-in must not outlive it in memory.
    if (parsed.data.gdriveLogin) googleDriveAuthService.cancelLogin(parsed.data.gdriveLogin);
    googleDriveAuthService.forgetAccessTokens();
    const binary = await resticService.getBinaryStatus();
    const settings = await backupSettingsService.getSummary();
    // A save onto a local folder leaves no storage secret to ask for (RU-13.4 v2 #30).
    backupSetupInputLedger.withdrawStale(settings);
    const origin = parsed.data.setupInput;
    if (origin && verify) backupSetupInputLedger.recordSaveOutcome(origin.sessionId, origin.requestId, verify);

    res.json({
      ...(await statusEnvelope(binary, settings)),
      verify,
      // One-time reveal (AC3). Absent on every re-save and re-verify round; re-reveal has its
      // own endpoint.
      ...(generatedPassword ? { password: generatedPassword } : {}),
    });
  },

  /**
   * DELETE /api/backup/destination — disconnect (RU-13.4 v2 #29): this PC forgets the
   * destination and every stored secret, backups switch off, and a new machine id is minted.
   * A pure settings action — the repository and its snapshots are never touched.
   */
  async disconnectDestination(_req: Request, res: Response): Promise<void> {
    const settings = await disconnectBackupDestination();
    const binary = await resticService.getBinaryStatus();
    res.json(await statusEnvelope(binary, settings));
  },

  /** POST /api/backup/verify — re-run the connection round-trip. */
  async verify(_req: Request, res: Response): Promise<void> {
    const verify = await resticService.verifyConnection();
    const binary = await resticService.getBinaryStatus();
    const settings = await backupSettingsService.getSummary();
    res.json({ ...(await statusEnvelope(binary, settings)), verify });
  },

  /**
   * GET /api/backup/password — explicit re-reveal (AC3, extended by Story 49.4 AC9).
   *
   * Machine id and repository path ride along so "store this elsewhere" covers everything a
   * reconnect after home loss will ask for — a stored password alone opens a repository
   * nobody can find.
   */
  async revealPassword(_req: Request, res: Response): Promise<void> {
    const password = await backupSettingsService.revealPassword();
    if (!password) {
      res.json({ reason: 'not-configured' });
      return;
    }
    const settings = await backupSettingsService.getSummary();
    res.json({
      password,
      machineId: settings.machineId,
      ...(settings.repositoryPath ? { repositoryPath: settings.repositoryPath } : {}),
    });
  },

  /**
   * GET /api/backup/snapshots — the restore section's listing (Story 49.4 AC1).
   *
   * A remote round-trip (60s cap), so it is deliberately NOT part of the status envelope —
   * the screen calls it only when the restore section opens, the same line 49.1 drew when it
   * kept the first-backup determination out of /status. Read-only: there is no delete action
   * here, in the routes, or anywhere else (hard constraint 1).
   */
  async getSnapshots(_req: Request, res: Response): Promise<void> {
    res.json(await listSnapshotSummaries());
  },

  /** GET /api/backup/snapshots/diff?from=&to= — two-point comparison (Story 49.4 AC2). */
  async getSnapshotDiff(req: Request, res: Response): Promise<void> {
    const parsed = diffQuerySchema.safeParse(req.query);
    if (!parsed.success) return badRequest(res, 'from and to must be snapshot ids');

    res.json(await diffSnapshots(parsed.data.from, parsed.data.to));
  },

  /**
   * POST /api/backup/restore — start a restore round (Story 49.4 AC3/4/5/6).
   *
   * Every gate — machine cross-check, overwrite confirmation, active-write guard — is
   * enforced inside the runner, not here (a safety property in a request handler is one new
   * caller away from gone). Refusals are `200 + rejected`, and `run` is the unchanged state.
   */
  async startRestore(req: Request, res: Response): Promise<void> {
    const parsed = postRestoreSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'Invalid restore payload');
    res.json(await backupRunService.startRestore(parsed.data));
  },

  /** POST /api/backup/restore/cancel — the existing cancel path, operation-agnostic. */
  async cancelRestore(_req: Request, res: Response): Promise<void> {
    res.json({ run: backupRunService.cancel() });
  },

  /**
   * POST /api/backup/reconnect — adopt an existing repository after home loss (AC9).
   *
   * The third and last body that may carry the repository password (49.1's two plus this) —
   * the route test asserts the count.
   */
  async reconnect(req: Request, res: Response): Promise<void> {
    const parsed = postReconnectSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'Invalid reconnect payload');
    const confirmed = confirmedDestination(parsed.data.destination as BackupDestination);
    if (!confirmed) return badRequest(res, 'An SFTP destination needs a confirmed server host key');
    // A build without a Google OAuth client cannot sign in or refresh, so a Drive destination
    // saved there could only ever fail — refuse it as the screen's "not available" already says.
    if (confirmed.kind === 'gdrive' && !googleDriveAuthService.isConfigured()) {
      return badRequest(res, 'Google Drive is not available in this build');
    }
    const signedIn = withGdriveLogin(confirmed, parsed.data.gdriveLogin);
    if (signedIn === 'expired') return badRequest(res, 'The Google sign-in has expired — sign in again');
    // No fresh sign-in named: a Google Drive reconnect runs on the stored one, the same rule as the
    // screen's folder calls — the form shows that sign-in as usable, so the round must use it too.
    const gdriveRefreshToken =
      signedIn.gdriveRefreshToken ?? (signedIn.destination.kind === 'gdrive' ? await gdriveTokenFor(undefined) : undefined);
    const result = await resticService.reconnectRepository({
      destination: signedIn.destination,
      password: parsed.data.password,
      ...(parsed.data.machineId ? { machineId: parsed.data.machineId } : {}),
      ...pickSecrets(parsed.data),
      ...(gdriveRefreshToken ? { gdriveRefreshToken } : {}),
    });
    if (result.ok) {
      if (parsed.data.gdriveLogin) googleDriveAuthService.cancelLogin(parsed.data.gdriveLogin);
      googleDriveAuthService.forgetAccessTokens();
    }
    // An adopted local repository leaves no storage secret to ask for (RU-13.4 v2 #30).
    if (result.ok && result.settings) backupSetupInputLedger.withdrawStale(result.settings);
    res.json(result);
  },

  /** POST /api/backup/reconnect/discover — machine-id candidates under a local path (AC9). */
  async discoverReconnect(req: Request, res: Response): Promise<void> {
    const parsed = postDiscoverSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'path must be a non-empty string');
    res.json({ candidates: await backupSettingsService.discoverLocalMachineIds(parsed.data.path) });
  },

  /**
   * POST /api/backup/loss-alert/ack — "known deletion" confirmation (Story 49.5 AC5).
   *
   * Server-persisted, not browser-local: two browsers must see the same banner state, and
   * a restart must not resurrect an acknowledged alert. An interval mismatch is ignored
   * with the current state returned (graceful shape) — the alert itself flows on
   * `GET /status`, which needed no new endpoint (the summary carries it; a local file
   * read, so the status envelope is the right carrier — the same line 49.1 drew when it
   * kept the remote snapshot listing OUT of status).
   */
  async acknowledgeLossAlert(req: Request, res: Response): Promise<void> {
    const parsed = postLossAckSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'fromId and toId must be snapshot ids');
    const outcome = await backupSettingsService.acknowledgeLossAlert(
      parsed.data.fromId,
      parsed.data.toId,
    );
    res.json({
      settings: outcome.summary,
      ...(outcome.ignored ? { ignored: 'interval-mismatch' } : {}),
    });
  },

  /**
   * POST /api/backup/loss-detection-failure/dismiss — the owner saw the "check did not run"
   * notice (RU-13.4 v2 #12). A later check that judges never clears it, because it did not
   * judge that stretch; only this does. A stale `since` is ignored with the current state.
   */
  async dismissLossDetectionFailure(req: Request, res: Response): Promise<void> {
    const parsed = postLossDetectionFailureDismissSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'since must be an epoch-ms timestamp');
    const outcome = await backupSettingsService.dismissLossDetectionFailure(parsed.data.since);
    res.json({
      settings: outcome.summary,
      ...(outcome.ignored ? { ignored: 'stretch-mismatch' } : {}),
    });
  },

  /**
   * POST /api/backup/capacity/refresh — measure the repository size now (Story 49.6 AC1).
   *
   * No body. The response always carries the refreshed summary — on success it holds the
   * new measurement, on failure the previous state plus the classified reason (graceful
   * shape). Overlapping calls join the in-flight measurement inside the service.
   */
  async refreshCapacity(_req: Request, res: Response): Promise<void> {
    res.json(await refreshBackupCapacity());
  },

  /** PUT /api/backup/capacity/threshold — set (`warnBytes`) or clear (`null`) the card threshold. */
  async setCapacityThreshold(req: Request, res: Response): Promise<void> {
    const parsed = putCapacityThresholdSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'warnBytes must be a positive integer or null');
    res.json({ settings: await backupSettingsService.setCapacityThreshold(parsed.data.warnBytes) });
  },

  /**
   * GET /api/backup/maintenance-guidance — the display-only manual procedure (Story 49.6 AC3/4).
   *
   * Read-only and local: settings file in, strings out — zero remote round-trips, zero
   * process creation, and NO password in the body (the `<password>` placeholder points at
   * the existing re-reveal, keeping the password surface at exactly three). Static per
   * configuration, which is why it is its own endpoint and not part of the status envelope.
   */
  async getMaintenanceGuidance(_req: Request, res: Response): Promise<void> {
    res.json(await readMaintenanceGuidance());
  },

  /**
   * GET /api/backup/setup-input/:sessionId — the secret-input card pending for a chat session
   * (Story BS-39), read once when the session opens; later changes arrive on the socket.
   */
  async getSetupInput(req: Request, res: Response): Promise<void> {
    const sessionId = req.params.sessionId;
    res.json({ sessionId, request: backupSetupInputLedger.get(sessionId) } satisfies BackupSetupInputState);
  },

  /**
   * POST /api/backup/setup-input/:sessionId/resolve — the card was completed or skipped; take
   * it down everywhere. The secret itself never came here: it went through the destination
   * save or the password acknowledgement, and the card's chat message is fixed text.
   */
  async resolveSetupInput(req: Request, res: Response): Promise<void> {
    const parsed = postResolveSetupInputSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'id must be a non-empty string');
    const sessionId = req.params.sessionId;
    backupSetupInputLedger.resolve(sessionId, parsed.data.id);
    res.json({ sessionId, request: backupSetupInputLedger.get(sessionId) } satisfies BackupSetupInputState);
  },

  /** POST /api/backup/password/acknowledge — the owner stored it elsewhere; opens the gate. */
  async acknowledgePassword(_req: Request, res: Response): Promise<void> {
    const settings = await backupSettingsService.acknowledgePassword();
    const binary = await resticService.getBinaryStatus();
    res.json(await statusEnvelope(binary, settings));
  },

  /**
   * PUT /api/backup/schedule — persist the backup cadence (Story 49.3 AC1).
   *
   * Takes effect from the next tick without a restart: the scheduler re-reads settings on
   * every judgment, so saving IS applying. Turning the schedule off is `interval: 'manual'`
   * — there is deliberately no separate activation toggle (SM Decision 1).
   */
  async setSchedule(req: Request, res: Response): Promise<void> {
    const parsed = putScheduleSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'interval must be one of manual|6h|12h|daily|weekly');
    const settings = await backupSettingsService.setScheduleInterval(parsed.data.interval);
    res.json({ settings });
  },

  /**
   * PUT /api/backup/enabled
   *
   * A refused enable is **not** an error: the response is the refreshed summary, and the screen
   * reads which axis blocked it off the summary's own fields (`destination`, `hasCredentials`,
   * `passwordAcknowledged`, `lastVerifiedAt`) plus the binary status it already holds. No new
   * reason enum — `BackupVerifyFailureReason` is for verification round-trips, and mixing gate
   * axes into it would render "verification failed" for a verification that never ran.
   */
  async setEnabled(req: Request, res: Response): Promise<void> {
    const parsed = putEnabledSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, 'enabled must be a boolean');

    const binary = await resticService.getBinaryStatus();
    const settings = await backupSettingsService.setEnabled(parsed.data.enabled, binary);
    if (parsed.data.enabled && !settings.enabled) {
      log.info('Backup enable refused — readiness gate not satisfied');
    }
    res.json(await statusEnvelope(binary, settings));
  },
};

/**
 * The exported surface. Wrapping happens once, here, so a new handler cannot be added
 * unwrapped by accident.
 */
export const backupController = Object.fromEntries(
  Object.entries(handlers).map(([name, fn]) => [name, guard(fn)]),
) as { [K in keyof typeof handlers]: (req: Request, res: Response) => Promise<void> };
