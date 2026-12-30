/**
 * Backup API (Story 49.1, Epic 49) — session backup settings REST client.
 *
 * Every response but {@link backupApi.revealPassword} and the creating round of
 * {@link backupApi.setDestination} is secret-free by construction: the server projects its
 * persisted state through one summary function and the password never joins it.
 *
 * Failures arrive as `200 + reason`, not as thrown errors — a missing restic binary is an
 * expected state the screen renders as guidance, so there is nothing to catch here.
 */

import { api } from './client';
import type {
  BackupBinaryInstallResponse,
  BackupBinaryStatus,
  BackupCapacityRefreshResponse,
  BackupCapacityThresholdResponse,
  BackupGdriveCreateFolderResponse,
  BackupGdriveFoldersResponse,
  BackupGdriveLoginPollResponse,
  BackupGdriveLoginStartResponse,
  BackupLossAlertAckResponse,
  BackupLossDetectionFailureDismissResponse,
  BackupMaintenanceGuidanceResponse,
  BackupPasswordResponse,
  BackupReconnectDiscoverResponse,
  BackupReconnectRequest,
  BackupReconnectResponse,
  BackupRestoreRequest,
  BackupRestoreResponse,
  BackupRunResponse,
  BackupRunState,
  BackupScheduleInterval,
  BackupScheduleResponse,
  BackupScheduleState,
  BackupSettingsSummary,
  BackupSetupInputOrigin,
  BackupSetupInputState,
  BackupSnapshotDiffResponse,
  BackupSnapshotsResponse,
  BackupDestination,
  BackupNasHostKeyRequest,
  BackupNasHostKeyResponse,
  BackupTargetsRequest,
  BackupTargetsResponse,
  BackupVerifyResult,
} from '@hammoc/shared';

/** Shared envelope: one round-trip carries everything the settings screen needs to render. */
export interface BackupStatusPayload {
  binary: BackupBinaryStatus;
  settings: BackupSettingsSummary;
  ready: boolean;
  verify?: BackupVerifyResult;
  /** Present ONLY on the destination save that mints the repository password (AC3). */
  password?: string;
  /**
   * Story 49.2 runner state. Carried by `GET /status` alone — the mutation envelopes leave it
   * out, and the store treats absence as "leave what you have" for exactly that reason.
   */
  run?: BackupRunState;
  /**
   * Story 49.3 scheduler view. Rides with every answer that carries `binary`/`settings`/`ready`
   * — the view is computed from the settings (RU-13.5 v2 verify8 신규-B); answers without it
   * leave the view the screen already has, the same absence rule as `run`.
   */
  schedule?: BackupScheduleState;
  /**
   * ISSUE-135: the destination already holds repositories belonging to other machine ids and
   * this machine has none of its own yet, so **nothing was saved**. The screen offers adoption
   * (reconnect) before letting a second identity exist beside the first.
   */
  existingMachineIds?: string[];
}

/** The destination-kind secrets a save may carry. Absent = keep what is stored. */
export interface BackupDestinationSecrets {
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  nasPassword?: string;
  /** Story BS-50: a finished Google sign-in — the server holds its token. */
  gdriveLogin?: string;
}

export const backupApi = {
  // ── Story BS-50: Google Drive sign-in and folders ──
  startGdriveLogin: () => api.post<BackupGdriveLoginStartResponse>('/backup/gdrive/login', {}),
  pollGdriveLogin: (loginId: string) =>
    api.post<BackupGdriveLoginPollResponse>(`/backup/gdrive/login/${encodeURIComponent(loginId)}/poll`, {}),
  cancelGdriveLogin: (loginId: string) =>
    api.delete<{ ok: true }>(`/backup/gdrive/login/${encodeURIComponent(loginId)}`),
  listGdriveFolders: (loginId?: string) =>
    api.post<BackupGdriveFoldersResponse>('/backup/gdrive/folders', loginId ? { loginId } : {}),
  createGdriveFolder: (name: string, loginId?: string) =>
    api.post<BackupGdriveCreateFolderResponse>('/backup/gdrive/folder', { name, ...(loginId ? { loginId } : {}) }),

  status: () => api.get<BackupStatusPayload>('/backup/status'),

  /** Save (or clear, with `null`) the manual restic path, then re-resolve. */
  setBinaryPath: (manualResticPath: string | null) =>
    api.post<BackupStatusPayload>('/backup/binary', { manualResticPath }),

  /**
   * Managed install: the server downloads the pinned restic release into `~/.hammoc/bin`.
   * A long call by nature (a ~10MB download) — the button shows its own progress state.
   * Failures are `200 + reason`, and the binary/settings/ready envelope rides back either way.
   */
  installBinary: () => api.post<BackupBinaryInstallResponse>('/backup/binary/install', {}),

  /** Drop the resolution cache and look again — does not wait out the miss TTL. */
  rescanBinary: () => api.post<BackupStatusPayload>('/backup/binary/rescan', {}),

  /**
   * Managed install of the network-storage connector (Story BS-23) — the same pipeline and
   * envelope as the restic install, for the one destination kind that needs it.
   */
  installConnector: () => api.post<BackupBinaryInstallResponse>('/backup/connector/install', {}),

  /** Read an SFTP server's host key for the owner to confirm (BS-23 host-key pin). */
  probeNasHostKey: (request: BackupNasHostKeyRequest) =>
    api.post<BackupNasHostKeyResponse>('/backup/nas/host-key', request),

  setDestination: (
    destination: BackupDestination,
    credentials?: BackupDestinationSecrets,
    /** ISSUE-135: "yes, create a new repository next to the ones already here." */
    confirmNewIdentity?: boolean,
    /** RU-13.5 v2 #21: the secret-input card this save is made from (its verdict is pinned there). */
    setupInput?: BackupSetupInputOrigin,
  ) =>
    api.put<BackupStatusPayload>('/backup/destination', {
      destination,
      ...credentials,
      ...(confirmNewIdentity ? { confirmNewIdentity: true } : {}),
      ...(setupInput ? { setupInput } : {}),
    }),

  /**
   * Disconnect (RU-13.4 v2 #29): the server forgets the destination and every stored secret,
   * switches backup off and mints a new machine id. The repository itself is never touched.
   */
  disconnectDestination: () => api.delete<BackupStatusPayload>('/backup/destination'),

  verify: () => api.post<BackupStatusPayload>('/backup/verify', {}),

  /** Explicit re-reveal. The only GET that carries a secret. */
  revealPassword: () => api.get<BackupPasswordResponse>('/backup/password'),

  acknowledgePassword: () => api.post<BackupStatusPayload>('/backup/password/acknowledge', {}),

  /** Refused enables answer 200 with the summary unchanged — the screen reads the blocking axis off it. */
  setEnabled: (enabled: boolean) => api.put<BackupStatusPayload>('/backup/enabled', { enabled }),

  /**
   * Start a round (Story 49.2). Resolves as soon as the backup is *underway* — a first backup
   * runs for hours and is followed over the socket, not over this request.
   *
   * Every refusal is a 200 with a flag: already running, first-backup notice not acknowledged,
   * or the readiness gate is shut.
   */
  startRun: (acknowledgeFirstBackup?: boolean) =>
    api.post<BackupRunResponse>('/backup/run', { acknowledgeFirstBackup }),

  cancelRun: () => api.post<{ run: BackupRunState }>('/backup/run/cancel', {}),

  /** file-history opt-in and owner classification decisions. Refusals are 200 + `rejected`. */
  setTargets: (body: BackupTargetsRequest) =>
    api.put<BackupTargetsResponse>('/backup/targets', body),

  /**
   * Backup cadence (Story 49.3). `'manual'` turns the schedule off — that IS the off switch,
   * there is no separate toggle. Applies from the next scheduler tick, no restart.
   */
  setSchedule: (interval: BackupScheduleInterval) =>
    api.put<BackupScheduleResponse>('/backup/schedule', { interval }),

  // ── Story 49.4: browse + restore ──

  /** Snapshot listing — a remote round-trip, called only when the restore section opens. */
  snapshots: () => api.get<BackupSnapshotsResponse>('/backup/snapshots'),

  /** Aggregated diff between two snapshots. Counts exhaustive, entry list capped. */
  snapshotDiff: (from: string, to: string) =>
    api.get<BackupSnapshotDiffResponse>(
      `/backup/snapshots/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    ),

  /**
   * Start a restore round. Every gate (machine cross-check, overwrite confirmation, active
   * write guard) is enforced server-side; refusals are `200 + rejected`.
   */
  startRestore: (request: BackupRestoreRequest) =>
    api.post<BackupRestoreResponse>('/backup/restore', request),

  cancelRestore: () => api.post<{ run: BackupRunState }>('/backup/restore/cancel', {}),

  /** Reconnect to an existing repository after home loss (AC9). Carries the password. */
  reconnect: (request: BackupReconnectRequest) =>
    api.post<BackupReconnectResponse>('/backup/reconnect', request),

  /** Machine-id candidates below a local destination path — read-only listing. */
  discoverReconnect: (path: string) =>
    api.post<BackupReconnectDiscoverResponse>('/backup/reconnect/discover', { path }),

  /**
   * Confirm a mass-loss alert as a known deletion (Story 49.5 AC5). Interval-named so a
   * stale banner cannot erase a newer alert; a mismatch answers 200 + `ignored`.
   */
  ackLossAlert: (fromId: string, toId: string) =>
    api.post<BackupLossAlertAckResponse>('/backup/loss-alert/ack', { fromId, toId }),

  /**
   * Dismiss the "check did not run" notice (RU-13.4 v2 #12). Named by its `since` so a stale
   * banner cannot erase a newer notice; a mismatch answers 200 + `ignored`.
   */
  dismissLossDetectionFailure: (since: number) =>
    api.post<BackupLossDetectionFailureDismissResponse>('/backup/loss-detection-failure/dismiss', { since }),

  // ── Story 49.6: capacity + manual maintenance ──

  /** Measure the repository size now. Failures are `200 + reason`; the summary rides back. */
  refreshCapacity: () => api.post<BackupCapacityRefreshResponse>('/backup/capacity/refresh', {}),

  /** Set (`bytes`) or clear (`null`) the capacity guidance threshold. */
  setCapacityThreshold: (warnBytes: number | null) =>
    api.put<BackupCapacityThresholdResponse>('/backup/capacity/threshold', { warnBytes }),

  /**
   * The display-only manual cleanup/unlock procedure. Static per configuration, so it is
   * fetched when the owner opens the procedure — never part of the status envelope.
   */
  maintenanceGuidance: () =>
    api.get<BackupMaintenanceGuidanceResponse>('/backup/maintenance-guidance'),

  // ── Story BS-39: setup assistant input card ──

  /** The secret-input card pending for a chat session (null when none). */
  getSetupInput: (sessionId: string) =>
    api.get<BackupSetupInputState>(`/backup/setup-input/${encodeURIComponent(sessionId)}`),

  /** Take the card down — completed or skipped. `id` = the request the card was opened for. */
  resolveSetupInput: (sessionId: string, id: string) =>
    api.post<BackupSetupInputState>(`/backup/setup-input/${encodeURIComponent(sessionId)}/resolve`, { id }),
};
