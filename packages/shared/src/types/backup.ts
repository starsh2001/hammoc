/**
 * Story 49.1: Session backup domain contract (Epic 49).
 *
 * Shapes here follow two existing conventions on purpose:
 *
 *  - **graceful shape** — probe/verify failures are `200 + reason`, never a 500.
 *    `CLIStatus` / `CodexStatusResponse` set this, and it is what keeps the backup
 *    settings screen in a *guidance* state (not an error banner) when restic is absent.
 *  - **reason enums are localized client-side** — the server hands back an enum and the
 *    client maps it through `t()`. `CodexUsageResponse.unavailableReason` set this.
 *
 * The client-side localization rule holds for **screen text only**. Story 49.2 adds
 * Telegram result notifications, and Telegram bodies are rendered by the server, so the
 * server locale files do carry `notification.backup.*` keys. The split is: screen text →
 * client `t()`, Telegram/push text → server `req.t()`/i18next.
 *
 * @see packages/shared/src/types/cli.ts
 */

/**
 * restic binary health, as observed by the server.
 *
 * Mirrors `CLIStatus`/`CodexStatus`: absence is a *field*, not an error. The binary is
 * resolved in a fixed priority order — owner-supplied manual path, then the Hammoc-managed
 * download at `~/.hammoc/bin` (post-Epic-49 addition; see
 * {@link BackupBinaryInstallResponse}), then the server PATH. "Not installed" remains a
 * first-class, expected state that the UI renders as install guidance plus the managed
 * install button.
 */
export interface BackupBinaryStatus {
  installed: boolean;
  /** Absolute path the binary resolved to. Absent when unresolved. */
  resolvedPath?: string;
  /**
   * Raw `restic version` stdout, carried verbatim (`restic 0.19.1 compiled with go1.26.4
   * on windows/amd64`). Codex precedent: surface the CLI's own words and parse minimally.
   */
  version?: string;
  /** Parsed version ≥ {@link BackupBinaryStatus.minVersion}. Absent when version is unknown. */
  versionSupported?: boolean;
  /** Floor this build requires, as a semver string. Derived from the features Epic 49 consumes. */
  minVersion: string;
  /** Platform-appropriate install guidance shown when `installed` is false. */
  setupCommands: { install: string };
  /** True when the resolved path came from the owner's manual override rather than PATH. */
  manualPath?: boolean;
  /**
   * Story BS-23: whether the network-storage connector (rclone) is installed — the
   * Hammoc-managed download at `~/.hammoc/bin` only (the pinned version the NAS round-trips
   * were measured against; an rclone on the server PATH does not count — the install button
   * is one click). Only `nas` destinations need it, so
   * its absence is not an error and never blocks `local`/`s3` readiness. It rides this type
   * because every status envelope already carries it.
   */
  connectorInstalled?: boolean;
  /**
   * Story BS-50: whether this build carries a Google OAuth client, i.e. whether a Google
   * Drive sign-in can start at all. Rides here for the same reason as `connectorInstalled`.
   */
  gdriveAvailable?: boolean;
}

/**
 * Where backups go.
 *
 * **Secrets are deliberately absent from this type.** Access keys, secret keys and the
 * repository password never appear here, which removes the type-level route by which a
 * secret could ride into a summary DTO. The `toSummary` discipline
 * (`accountStorageService`) is thereby enforced by the contract, not by reviewer vigilance.
 */
export type BackupDestination =
  | { kind: 'local'; path: string }
  | { kind: 's3'; endpoint: string; region?: string; bucket: string; prefix?: string }
  | BackupNasDestination
  | BackupGdriveDestination;

/**
 * Story BS-50: a folder in the owner's Google Drive, reached through the rclone connector's
 * `drive` backend under the `drive.file` scope — Hammoc sees only folders and files it
 * created itself, never the rest of the Drive.
 *
 * The folder is held by its Drive ID, not its name: the owner may move or rename it in the
 * Drive web UI and backups carry on. `folderName` and `account` are display-only, captured
 * when the destination was saved. The OAuth refresh token is NOT here (secrets never are).
 */
export interface BackupGdriveDestination {
  kind: 'gdrive';
  folderId: string;
  folderName: string;
  /** The Google account's e-mail address, as Drive reported it at sign-in. */
  account?: string;
}

/**
 * Story BS-23: a network storage reached through the rclone connector.
 *
 * `address` is a host name for `ftp`/`sftp` and a full URL for `webdav` — one field because
 * it is one question on screen ("where is it?"). `path` is the folder on that storage, kept
 * as typed: a leading slash is meaningful (absolute vs. relative to the login folder).
 */
export interface BackupNasDestination {
  kind: 'nas';
  protocol: BackupNasProtocol;
  address: string;
  /** Absent = the protocol's default port. Not used by `webdav` (the URL carries it). */
  port?: number;
  user: string;
  path?: string;
  /**
   * `sftp` only: the server identity the owner confirmed when saving (trust on first use).
   * The connector accepts this key and no other — a different server answering at the same
   * address (a replaced NAS, or a device impersonating it) is refused, never sent the
   * password. Absent on an `sftp` destination = not confirmed yet = every connection refused.
   */
  hostKey?: BackupNasHostKey;
}

/** An SSH server's public host key, as pinned for an `sftp` destination. */
export interface BackupNasHostKey {
  /** The negotiated host-key algorithm (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `rsa-sha2-512`…). */
  algorithm: string;
  /** The public key blob, base64 — the same text a `known_hosts` line carries. */
  key: string;
  /** `SHA256:<base64>` — the form OpenSSH and NAS admin screens show. Derived from `key`. */
  fingerprint: string;
}

/** POST /api/backup/nas/host-key — read an SFTP server's host key for the owner to confirm. */
export interface BackupNasHostKeyRequest {
  address: string;
  port?: number;
  /** The algorithm already pinned for this server — asked for first, so a server that only
   * added a key type still presents the confirmed key. */
  preferAlgorithm?: string;
}

export type BackupNasHostKeyResponse =
  | { ok: true; hostKey: BackupNasHostKey }
  | { ok: false; reason: 'network' | 'unknown'; errorMessage?: string };

/** Story BS-50: a top-level Drive folder Hammoc created (the only kind `drive.file` sees). */
export interface BackupGdriveFolder {
  id: string;
  name: string;
}

/**
 * POST /api/backup/gdrive/login — start a Google sign-in (device authorization flow). The
 * person opens `verificationUrl` on any device and types `userCode`; the screen then polls
 * with `loginId`. The device code itself stays on the server.
 */
export type BackupGdriveLoginStartResponse =
  | { ok: true; loginId: string; userCode: string; verificationUrl: string; expiresAt: number; intervalMs: number }
  | { ok: false; reason: 'not-configured' | 'network' | 'unknown'; errorMessage?: string };

/** POST /api/backup/gdrive/login/:loginId/poll — where the sign-in stands. */
export type BackupGdriveLoginPollResponse =
  | { state: 'pending' }
  | { state: 'done'; account?: string; folders: BackupGdriveFolder[] }
  | { state: 'denied' | 'expired' | 'unknown-login' }
  | { state: 'failed'; reason: 'network' | 'unknown'; errorMessage?: string };

/**
 * POST /api/backup/gdrive/folders (list) and /api/backup/gdrive/folder (create). `loginId`
 * names a finished sign-in not saved yet; absent = the sign-in stored with the destination.
 */
export interface BackupGdriveFoldersRequest {
  loginId?: string;
}
export interface BackupGdriveCreateFolderRequest {
  loginId?: string;
  name: string;
}
export type BackupGdriveFoldersResponse =
  | { ok: true; folders: BackupGdriveFolder[] }
  | { ok: false; reason: BackupGdriveFailure; errorMessage?: string };
export type BackupGdriveCreateFolderResponse =
  | { ok: true; folder: BackupGdriveFolder }
  | { ok: false; reason: BackupGdriveFailure; errorMessage?: string };
/** Why a Drive call made by the server itself failed. */
export type BackupGdriveFailure = 'not-configured' | 'signed-out' | 'network' | 'unknown';

/**
 * Connection methods offered for `nas`. SMB is deliberately absent: it has not been measured
 * against a real share (BS-23 AC14 — rclone cannot serve SMB, so no local stand-in exists),
 * and an unmeasured option is not offered.
 */
export const BACKUP_NAS_PROTOCOLS = ['ftp', 'sftp', 'webdav'] as const;
export type BackupNasProtocol = (typeof BACKUP_NAS_PROTOCOLS)[number];

/** Backup destination kinds, for exhaustive switches and zod unions. */
export const BACKUP_DESTINATION_KINDS = ['local', 's3', 'nas', 'gdrive'] as const;
export type BackupDestinationKind = (typeof BACKUP_DESTINATION_KINDS)[number];

/**
 * Secret-free projection of the persisted backup settings — the only shape any REST
 * response carries.
 *
 * `destination` and `repositoryPath` are both optional because the repository path is
 * *derived* from a destination: with no destination there is no path, and inventing an
 * empty string would collapse "not configured" and "configured but pathless" into one
 * indistinguishable state for the screen.
 */
export interface BackupSettingsSummary {
  destination?: BackupDestination;
  /** Stable random identity for this machine. Never derived from hostname/MAC. */
  machineId: string;
  /** `<destination>/hammoc/<machineId>` — present only once a destination exists. */
  repositoryPath?: string;
  /**
   * Whether every credential the *current destination kind* requires is present.
   *
   * `local` needs the repository password only; `s3` needs password + access key + secret.
   * Reading this narrowly as "are S3 keys set" would leave a local destination permanently
   * un-enablable, since `isBackupReady` consumes this axis.
   */
  hasCredentials: boolean;
  /** The owner has been shown the repository password once and confirmed storing it (AC3 gate). */
  passwordAcknowledged: boolean;
  /** Epoch ms of the last successful connection round-trip. */
  lastVerifiedAt?: number;
  enabled: boolean;
  /** Owner-supplied absolute path to the restic binary, when PATH detection is not enough. */
  manualResticPath?: string;
  /**
   * Story 49.2 (AC1): include `~/.claude/file-history` in the backup. Default **false**.
   *
   * Off by default because it is the single largest root (582MB measured) and its contents
   * are prior revisions of files whose authoritative copy already lives in the project's git
   * history. Paying that upload for a duplicate is the owner's call, not the default.
   */
  includeFileHistory: boolean;
  /**
   * Story 49.2 (AC2c): owner decisions about config-root top-level entries the code does not
   * classify. Keyed by entry name within a scope; `project` decisions apply to *every*
   * project's `.hammoc`, because an unclassified entry is nearly always a new Hammoc feature
   * creating the same name everywhere.
   *
   * Neither decision can override {@link BackupPlanReport}'s code constants — an `include`
   * naming an excluded or redacted file is refused by the server. Hard constraint 4 must not
   * degrade into a settings toggle.
   */
  classificationDecisions: BackupClassificationDecisions;
  /**
   * Story 49.3 (AC1/AC3/AC5): schedule ledger, none of it secret so it rides the summary
   * projection whole. The streak-notified flag is deliberately absent — it is the
   * notification policy's private bookkeeping, not screen information.
   */
  schedule: BackupScheduleSummary;
  /**
   * Story 49.5 (AC3/AC5): the latest mass-loss alert, acknowledged or not. Carried on the
   * summary so one `GET /status` round-trip draws the banner — no new socket event, no
   * second read. Absent means no alert has ever fired (or a newer interval replaced it).
   */
  lossAlert?: BackupLossAlert;
  /**
   * RU-13.4 v2 #12: the mass-loss check could not run for the backups since `since` (the
   * snapshot listing or the diff failed), so losses in that stretch were never judged.
   * A later check that judges its own backup does not judge that stretch, so the record
   * stays until the owner dismisses it.
   */
  lossDetectionFailure?: BackupLossDetectionFailure;
  /**
   * Story 49.5 (AC2): the EFFECTIVE detection thresholds — code defaults with any
   * `backup.json` overrides already folded in, every field present. The screen and the
   * integration tests read the same numbers the detector judges with.
   */
  lossThresholds: BackupLossThresholds;
  /**
   * Story 49.6 (AC1): persisted size measurements + derived growth. Absent until the first
   * measurement — a screen with no data renders guidance, not zeros.
   */
  capacity?: BackupCapacityState;
  /**
   * Story 49.6 (AC2): the EFFECTIVE capacity threshold (same `resolve*` convention as
   * `lossThresholds`). `warnBytes` absent = unset = no card, which is the default.
   */
  capacityThresholds: BackupCapacityThresholds;
}

/** Non-secret schedule state carried on the settings summary (Story 49.3). */
export interface BackupScheduleSummary {
  interval: BackupScheduleInterval;
  /**
   * Epoch ms of the last round that produced a snapshot — `succeeded` AND `partial` both
   * count (exit code 3 still wrote one), and the trigger does not matter: a manual success
   * resets the cycle, because re-running ten minutes after the owner just did is waste.
   */
  lastSuccessAt?: number;
  /** `failed` rounds since the last success. `cancelled` moves it neither way. */
  consecutiveFailures: number;
}

/** Owner classification decisions, per config-root scope. */
export interface BackupClassificationDecisions {
  global: Record<string, BackupClassificationDecision>;
  project: Record<string, BackupClassificationDecision>;
}

/** `include` = back it up from now on. `ignore` = leave it out AND stop reporting it. */
export type BackupClassificationDecision = 'include' | 'ignore';

/** Which config root an entry belongs to. */
export type BackupPlanScope = 'global' | 'project';

/** One config-root top-level entry named in a plan report. */
export interface BackupPlanEntry {
  scope: BackupPlanScope;
  /** The config root the entry sits directly under (`~/.hammoc` or `<project>/.hammoc`). */
  rootPath: string;
  /** The top-level entry name — never a nested path. */
  name: string;
}

/**
 * What the plan decided to leave out, and why (Story 49.2 AC2c).
 *
 * Carries **names, paths and dot-paths only — never values**. This object is serialized into
 * the snapshot itself (deterministically, so identical plans produce identical bytes) because
 * Story 49.4 needs to know what was missing from the *snapshot being restored*, and the live
 * run state cannot answer that: it is memory-only, so a server restart erases it, and even
 * intact it describes the latest run rather than the past snapshot the owner picked.
 */
export interface BackupPlanReport {
  /** Entries no constant and no owner decision covers — left out this round, fail-closed. */
  unclassified: BackupPlanEntry[];
  /** Entries the owner explicitly chose to leave out. Reported once here, not every round. */
  ignored: BackupPlanEntry[];
  /** Redaction verification tripped — the run never started. Dot-paths only, no values. */
  redactionBlocked?: { paths: string[] };
  /**
   * Files that could not be redacted (the original did not parse as JSON) and were therefore
   * left out. Distinct from `redactionBlocked`: the backup still runs. One corrupt settings
   * file must not stop the session transcripts from being backed up.
   */
  redactionSkipped?: { files: string[] };
}

/**
 * Why a connection round-trip failed.
 *
 * Strictly the *verification* axis. Gate/readiness failures (no destination, missing
 * credentials, un-acknowledged password) are **not** members: the summary DTO's own fields
 * already tell the screen which axis blocked it, and folding them in here would let a
 * "verification failed" string render for a verification that never ran.
 */
export type BackupVerifyFailureReason =
  | 'binary-missing'
  | 'version-unsupported'
  /** Story BS-23: a `nas` destination, but the network-storage connector is not installed. */
  | 'connector-missing'
  | 'credentials-rejected'
  | 'bucket-missing'
  | 'network'
  | 'permission-denied'
  | 'repo-locked'
  /** An `sftp` server whose identity is not the one confirmed at save (or none was). */
  | 'host-key-mismatch'
  /**
   * RU-13.4 v2 #16: a repository this machine has seen at the destination is not there now —
   * an unplugged disk or an unmounted share, never a cue to create a new one.
   */
  | 'repository-missing'
  /**
   * Story BS-50: Google refused the stored sign-in (revoked, expired, or none stored) — the
   * owner signs in again. Judged by the server before restic starts: through the connector a
   * refused token only shows up as restic retrying HTTP 500s.
   */
  | 'gdrive-signed-out'
  | 'unknown';

export interface BackupVerifyResult {
  ok: boolean;
  reason?: BackupVerifyFailureReason;
  /**
   * Debug aid only — a **scrubbed summary**, never raw restic stderr.
   *
   * Passing stderr through verbatim is the most likely way a repository password or access
   * key reaches a user-visible string, which AC3 forbids. The wrapper scrubs known secret
   * values before anything lands here.
   */
  errorMessage?: string;
}

// ───────────────────────── Story 49.2: backup execution ─────────────────────────

/**
 * Lifecycle of one backup round.
 *
 * `partial` is its own terminal state rather than a flavour of failure: restic exit code 3
 * means "the snapshot was written but at least one source file could not be read" (measured
 * on 0.19.1), so the round produced a usable snapshot and calling it `failed` would tell the
 * owner to re-run something that mostly worked.
 */
export type BackupRunStatus =
  | 'idle'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled';

/**
 * What set the round off. `'schedule'` is Story 49.3's resident timer calling the same
 * `start()` entry point a manual click uses — the trigger is the only difference between the
 * two, which is what lets notification policy branch on it without a second execution path.
 */
export type BackupRunTrigger = 'manual' | 'schedule';

/**
 * Live progress, in Hammoc's vocabulary rather than restic's.
 *
 * Field names are deliberately *not* restic's (`percent_done`, `files_done`, …): the shared
 * contract has to survive a restic upgrade renaming its JSON keys, so the mapping lives in
 * one place on the server and this type stays put.
 *
 * Everything except `errorCount` is optional because restic's `status` lines omit fields it
 * has not computed yet. `secondsRemaining` in particular was absent from **every** status
 * line captured on 0.19.1 — the screen hides the field rather than showing a fake ETA.
 */
export interface BackupRunProgress {
  /** 0..1, as restic reports it. */
  percentDone?: number;
  filesDone?: number;
  totalFiles?: number;
  bytesDone?: number;
  totalBytes?: number;
  secondsRemaining?: number;
  /** The file restic is reading right now, for a "something is happening" line. */
  currentFile?: string;
  /** How many source files could not be read. Drives the `partial` explanation. */
  errorCount: number;
}

/** What the round produced. `snapshotId` is present on `partial` too (restic exit code 3). */
export interface BackupRunResult {
  /** restic's short snapshot id (8 hex chars) — what the owner sees and 49.4 selects by. */
  snapshotId?: string;
  filesNew?: number;
  filesChanged?: number;
  /** Bytes added to the repository this round (post-dedup, pre-compression). */
  dataAdded?: number;
  durationSeconds?: number;
}

/**
 * Why a run failed.
 *
 * Built by **extending** {@link BackupVerifyFailureReason} rather than growing it. 49.1's rule
 * — the verify enum stays strictly about verification and never absorbs gate/readiness axes —
 * still holds, and a new name is how you extend a closed set without reopening it.
 *
 * Note what is *not* here: `not-ready`. A readiness gate rejects the request before a run
 * exists, so it travels on the request response, not on run state (Story 49.2 Task 5.2).
 */
export type BackupRunFailureReason = BackupVerifyFailureReason | 'redaction-leak';

/** Failure detail carried on run state. `errorMessage` is a scrubbed summary, never raw stderr. */
export interface BackupRunFailure {
  reason: BackupRunFailureReason;
  /** Whether re-running has any chance of a different outcome. */
  retryable: boolean;
  errorMessage?: string;
}

/**
 * Server-owned state of the backup runner — the shape every browser sees.
 *
 * Owned by the server and pushed over the socket, exactly like the queue runner: two browsers
 * watching the same backup must see the same numbers, and a browser that reconnects mid-run
 * must be able to catch up in one REST round-trip.
 *
 * Not persisted. A server restart resets it to `idle`, which is correct — the run died with
 * the process. Long-lived knowledge (last successful time) is Story 49.3's; the round's plan
 * report survives inside the snapshot, not here.
 */
export interface BackupRunState {
  status: BackupRunStatus;
  /**
   * Story 49.4: which operation this round is. Absent = `'backup'` — payloads written
   * before 49.4 lacked the field, and absence-as-backup keeps them correct unmigrated.
   * Restore rounds ride the SAME state and the same `backup:progress` broadcast (no new
   * socket event), which is also what makes backup↔restore mutually exclusive for free.
   */
  operation?: BackupRunOperation;
  trigger?: BackupRunTrigger;
  startedAt?: number;
  finishedAt?: number;
  /** True when the repository already held snapshots — the screen says "incremental". */
  incremental?: boolean;
  progress?: BackupRunProgress;
  result?: BackupRunResult;
  failure?: BackupRunFailure;
  /** Story 49.4: present while (and after) `operation` is `'restore'`. */
  restoreDetail?: BackupRestoreDetail;
  /** Story 49.4 AC8: computed once, on the terminal frame of a finished restore round. */
  restoreGuidance?: BackupRestoreGuidance;
  /** Always present, empty arrays included, so the screen never branches on `undefined`. */
  report: BackupPlanReport;
}

/** Body of `POST /api/backup/run`. */
export interface BackupRunRequest {
  /** The owner saw the first-backup notice (size/duration) and chose to go ahead. */
  acknowledgeFirstBackup?: boolean;
}

/**
 * Response to a run request — graceful shape throughout.
 *
 * `started: false` covers three different situations, told apart by the other fields:
 * a run (or its preparation) is already in flight (neither flag set), the repository is empty
 * and the owner has not been warned yet (`requiresFirstBackupAck`), or readiness/enablement
 * blocks it (`rejected`). In all three, `run` is the **unchanged** current state — a refused
 * request must not erase the previous round's result from every browser.
 */
export interface BackupRunResponse {
  started: boolean;
  requiresFirstBackupAck?: true;
  /** `relocating` (Story BS-35): a project relocation is moving folders and rewriting records. */
  rejected?: 'not-ready' | 'relocating';
  run: BackupRunState;
}

/** Body of `PUT /api/backup/targets`. Both fields are independent and optional. */
export interface BackupTargetsRequest {
  includeFileHistory?: boolean;
  classification?: {
    scope: BackupPlanScope;
    name: string;
    /** `null` withdraws a previous decision, returning the entry to unclassified. */
    decision: BackupClassificationDecision | null;
  };
}

/** Why a classification decision was refused. Graceful shape — 200 plus this reason. */
export type BackupTargetsRejection = 'protected-entry' | 'invalid-name';

/** Response to `PUT /api/backup/targets`. */
export interface BackupTargetsResponse {
  settings: BackupSettingsSummary;
  rejected?: BackupTargetsRejection;
}

/** Full payload behind `GET /api/backup/status` — one round-trip draws the whole screen. */
export interface BackupStatusResponse {
  binary: BackupBinaryStatus;
  settings: BackupSettingsSummary;
  /** Derived readiness predicate — the single axis 49.2/49.3 will gate execution on. */
  ready: boolean;
  /**
   * Current runner state (Story 49.2). Present so a freshly opened or reconnected browser
   * picks up an in-flight run without waiting for the next progress push.
   *
   * Deliberately does **not** include the first-backup determination: that needs a remote
   * round-trip (`snapshots`) and this endpoint is hit every time the screen opens.
   */
  run: BackupRunState;
  /** Scheduler view (Story 49.3) — memory + local file only, never a remote round-trip. */
  schedule: BackupScheduleState;
}

/**
 * One-time password reveal (AC3).
 *
 * Only two surfaces ever carry the password in a body: the destination-save round that
 * *creates* a repository, and this explicit re-reveal. Everything else is summary-only.
 */
export interface BackupPasswordResponse {
  password?: string;
  /** Present instead of `password` when there is nothing to reveal yet. */
  reason?: 'not-configured';
  /**
   * Story 49.4 (AC9): reconnecting after home loss needs password + machine id + repository
   * path, so the reveal screen shows all three and says "store these together". The password
   * alone opens a repository nobody can find.
   */
  machineId?: string;
  repositoryPath?: string;
}

// ───────────────────────── Story 49.3: schedule ─────────────────────────

/**
 * How often the resident timer fires a backup. `'manual'` (the default) means never —
 * turning the schedule off IS this value, so there is no separate activation toggle to
 * fall out of sync with it (SM Decision 1; the feature-wide switch is 49.1's `enabled`).
 *
 * A discrete enum rather than a free-form duration on purpose: the screen choices, the
 * i18n keys and the persisted value all share one vocabulary, and backup cadence has no
 * use for minute-level precision. The enum→milliseconds table is a server constant.
 */
export const BACKUP_SCHEDULE_INTERVALS = ['manual', '6h', '12h', 'daily', 'weekly'] as const;
export type BackupScheduleInterval = (typeof BACKUP_SCHEDULE_INTERVALS)[number];

/**
 * Why the last scheduled firing did not start a run.
 *
 * `first-backup-pending` is the one that must reach the screen as an instruction, not a
 * note: the scheduler never acknowledges the first-backup notice on the owner's behalf
 * (a multi-GB initial upload is the owner's call — 49.2 AC7), so an empty repository plus
 * an armed schedule skips forever until the owner runs one manual backup.
 */
export type BackupScheduleSkipReason = 'overlap' | 'not-ready' | 'first-backup-pending';

/**
 * What the scheduler itself knows, computed on request and never persisted.
 *
 * `nextDueAt` is derived (last success + interval, also past the retry-suppression point),
 * so persisting it would only create a second copy to drift. `lastSkip` is memory-only:
 * a restart loses it, and the next firing writes it again — it is not information that
 * stays valid long enough to be worth a file.
 */
export interface BackupScheduleState {
  /** Absent when the interval is `'manual'` or the backup feature is disabled. */
  nextDueAt?: number;
  lastSkip?: { at: number; reason: BackupScheduleSkipReason };
}

/** Body of `PUT /api/backup/schedule`. */
export interface BackupScheduleRequest {
  interval: BackupScheduleInterval;
}

/** Response to `PUT /api/backup/schedule`. */
export interface BackupScheduleResponse {
  settings: BackupSettingsSummary;
}

// ───────────────────────── Story 49.4: browse + restore ─────────────────────────

/**
 * One snapshot, as the listing screen sees it (Story 49.4 AC1).
 *
 * restic's raw field names (`short_id`, `summary.total_bytes_processed`, …) never leak into
 * this type — the mapping lives on the server, so a restic upgrade renaming its JSON keys
 * touches one file (the 49.2 rule, applied again). `sizeBytes`/`fileCount` come from the
 * snapshot object's `summary` field (present on 0.17+, measured on 0.19.1 — spike 49.4 §0.7);
 * they are optional because older repositories may hold snapshots without it.
 */
export interface BackupSnapshotSummary {
  id: string;
  shortId?: string;
  /** Epoch ms. Absent when restic's timestamp fails to parse. */
  time?: number;
  /**
   * True when this snapshot was written by a DIFFERENT machine (host or path evidence
   * mismatch — hard constraint 3). The server judges this; the client only renders the lock.
   */
  foreign: boolean;
  /** Backup target paths exactly as recorded (Windows absolute). Drives the include picker. */
  paths: string[];
  sizeBytes?: number;
  fileCount?: number;
}

/** Response of `GET /api/backup/snapshots` — graceful shape, a probe failure is a value. */
export interface BackupSnapshotsResponse {
  ok: boolean;
  snapshots?: BackupSnapshotSummary[];
  reason?: BackupVerifyFailureReason;
  errorMessage?: string;
}

/** One changed path between two snapshots. */
export interface BackupDiffEntry {
  /** Snapshot-internal path (`/C/Users/…`) as `diff --json` reports it. */
  path: string;
  kind: 'added' | 'removed' | 'changed';
}

/**
 * Aggregated diff between two snapshots (Story 49.4 AC2).
 *
 * Counts are exhaustive; `entries` is a display excerpt capped by a server constant
 * (`entriesTruncated` says the cap was hit). Story 49.5's mass-deletion detection consumes
 * this same type as its input — the aggregation lives in ONE pure module (`utils/backupDiff.ts`).
 */
export interface BackupSnapshotDiff {
  fromId: string;
  toId: string;
  added: number;
  removed: number;
  changed: number;
  entries: BackupDiffEntry[];
  entriesTruncated: boolean;
}

/** Response of `GET /api/backup/snapshots/diff` — graceful shape. */
export interface BackupSnapshotDiffResponse {
  ok: boolean;
  diff?: BackupSnapshotDiff;
  reason?: BackupVerifyFailureReason;
  errorMessage?: string;
}

/**
 * Where a restore writes (Story 49.4 AC5).
 *
 * `in-place` puts each snapshot path back at its original absolute location (merge
 * semantics — files the snapshot does not contain are preserved, hard constraint 5 / SM
 * Decision 2). `folder` extracts into an empty or freshly created directory.
 */
export type BackupRestoreMode = 'in-place' | 'folder';

/** Body of `POST /api/backup/restore`. */
export interface BackupRestoreRequest {
  snapshotId: string;
  mode: BackupRestoreMode;
  /** Required for `folder` mode; must be an empty or nonexistent directory. */
  targetPath?: string;
  /**
   * Subset of the snapshot's recorded `paths[]` to restore (AC4's explicit selection).
   * Absent means the whole snapshot.
   */
  includePaths?: string[];
  /** In-place only: the owner confirmed overwriting live files. Enforced by the SERVER. */
  confirmOverwrite?: boolean;
}

/**
 * Why a restore request was refused — graceful shape, `200 + reason` (Story 49.4 AC3/5/6).
 *
 * `confirm-required` exists because a UI checkbox alone is a door that leaks across two
 * browsers and a retried request; the server is the one that refuses.
 */
export type BackupRestoreRejection =
  | 'foreign-machine'
  | 'active-sessions'
  | 'overlap'
  | 'not-ready'
  | 'confirm-required'
  | 'invalid-target'
  | 'snapshot-missing'
  /** Story BS-35: a project relocation is moving folders and rewriting records. */
  | 'relocating';

/** Response to a restore request — the 49.2 run-response shape, reused. */
export interface BackupRestoreResponse {
  started: boolean;
  rejected?: BackupRestoreRejection;
  /** Present on `active-sessions`: what is in the way, so the screen can name it. */
  activeSessions?: { count: number; byProject?: Record<string, number> };
  run: BackupRunState;
}

/** Restore-specific detail carried on {@link BackupRunState} while `operation` is `'restore'`. */
export interface BackupRestoreDetail {
  snapshotId: string;
  mode: BackupRestoreMode;
  /** Folder mode's extraction directory. */
  targetPath?: string;
}

/**
 * Which run the state machine is describing. Absent means `'backup'` — every payload
 * written before Story 49.4 lacked the field, and reading absence as backup keeps those
 * consumers (and any stored fixture) correct without migration.
 */
export type BackupRunOperation = 'backup' | 'restore';

/** What a post-restore guidance item is about (Story 49.4 AC8). */
export type BackupRestoreGuidanceKind =
  | 'credential-file'
  | 'redacted-field'
  | 'web-push'
  | 'tls'
  | 'claude-login'
  | 'codex-login'
  | 'auth-secrets'
  | 'unclassified';

/**
 * `empty` = the thing is missing on disk right now — act. `kept` = a live file survived the
 * restore untouched (its value is the CURRENT one, not the snapshot's) — informational only.
 * Two states on purpose (SM Decision 8): alarming on healthy credentials during a routine
 * same-machine restore would teach the owner to ignore the guidance entirely.
 */
export interface BackupRestoreGuidanceItem {
  kind: BackupRestoreGuidanceKind;
  state: 'empty' | 'kept';
  /** Names only (unclassified entry names, file names) — never values, never secrets. */
  detail?: string[];
}

/** The post-restore "what is missing and how to get it back" payload (AC8). */
export interface BackupRestoreGuidance {
  items: BackupRestoreGuidanceItem[];
  /**
   * False when the restored snapshot carried no plan report (a pre-49.2 format round) —
   * the unclassified section renders as "no information" rather than "nothing missing".
   */
  planReportAvailable: boolean;
}

/** Body of `POST /api/backup/reconnect` (Story 49.4 AC9). */
export interface BackupReconnectRequest {
  destination: BackupDestination;
  /** The owner's stored repository password. One of exactly three password-carrying bodies. */
  password: string;
  /** Required for S3 and NAS (no listing); optional for local when discovery found exactly one. */
  machineId?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  /** The NAS account password (Story BS-23) — a storage login, not the repository password. */
  nasPassword?: string;
  /** Story BS-50: a finished Google sign-in to store with this destination (never the token). */
  gdriveLogin?: string;
}

/**
 * Why a reconnect was refused. `path-evidence-mismatch` is the "this is a different
 * machine" verdict: the repository opened, but no snapshot path lies under the current
 * home directory (AC3's evidence judgment, shared). `repository-not-found` replaces the
 * verify reason `repository-missing` here: no repository under the machine id at that
 * destination is a wrong id or path, not a repository that went out of reach (RU-13.4 v2 #23).
 */
export type BackupReconnectRejection =
  | Exclude<BackupVerifyFailureReason, 'repository-missing'>
  | 'path-evidence-mismatch'
  | 'no-snapshots'
  | 'machine-id-required'
  | 'repository-not-found';

/** Response of `POST /api/backup/reconnect` — graceful shape. */
export interface BackupReconnectResponse {
  ok: boolean;
  settings?: BackupSettingsSummary;
  snapshotCount?: number;
  rejected?: BackupReconnectRejection;
  errorMessage?: string;
}

/** Body of `POST /api/backup/reconnect/discover` — local destinations only. */
export interface BackupReconnectDiscoverRequest {
  path: string;
}

/** Machine-id candidates found under `<path>/hammoc/` — a read-only local listing. */
export interface BackupReconnectDiscoverResponse {
  candidates: string[];
}

// ───────────────────────── Story 49.5: mass-loss detection ─────────────────────────

/**
 * One detected mass-loss event, identified by its snapshot interval (Story 49.5 AC5).
 *
 * Individual file paths are deliberately ABSENT — from persistence, the socket and the
 * banner alike. The detailed listing is Story 49.4's diff screen re-querying the same
 * `fromId→toId` interval; carrying paths here would put a project layout into a persisted
 * file and a Telegram-adjacent payload for no reader that needs it. restic's raw field
 * names never leak into this type (the epic-wide rule).
 */
export interface BackupLossAlert {
  /** Interval identity — the two snapshot ids the diff ran between. */
  fromId: string;
  toId: string;
  /** Epoch ms of the two snapshots, when their timestamps parsed. */
  fromTime?: number;
  toTime?: number;
  /** Exhaustive removed-file count for the interval (never the capped excerpt length). */
  removed: number;
  /** removed / previous snapshot's total file count. Absent when the denominator was. */
  removedRatio?: number;
  detectedAt: number;
  /** True once the owner confirmed "known deletion" — hides the banner, keeps the record. */
  acknowledged: boolean;
}

/** RU-13.4 v2 #12: a stretch of backups the mass-loss check could not judge. */
export interface BackupLossDetectionFailure {
  /** Epoch ms of the first failed check since the last one that judged. */
  since: number;
  /** Epoch ms of the latest failed check. */
  lastAt: number;
  /**
   * Epoch ms of a later check that judged its own backup: the failing stretch is over (the
   * next failure notifies again), but the backups since `since` stay unchecked.
   */
  judgedAt?: number;
}

/**
 * Body of `POST /api/backup/loss-detection-failure/dismiss` (RU-13.4 v2 #12). Names the
 * notice's `since` so a dismissal aimed at a stale notice cannot erase a newer one.
 */
export interface BackupLossDetectionFailureDismissRequest {
  since: number;
}

/** Response of `POST /api/backup/loss-detection-failure/dismiss`. `ignored` present on mismatch. */
export interface BackupLossDetectionFailureDismissResponse {
  settings: BackupSettingsSummary;
  ignored?: 'stretch-mismatch';
}

/**
 * Detection thresholds (Story 49.5 AC2) — every field required, because this shape carries
 * the EFFECTIVE values (code defaults + `backup.json` overrides already folded). The
 * defaults and their rationale live next to the detector (`utils/backupLossDetection.ts`);
 * overrides are a file-only advanced setting with no screen surface.
 */
export interface BackupLossThresholds {
  /** Minimum removed-file count before an interval is even a candidate. */
  removedMin: number;
  /** Minimum removed/total ratio (0..1). Neutral when the denominator is unavailable. */
  ratioMin: number;
  /** At or above this count the age-bias suppression is ignored — this scale IS an incident. */
  removedExtreme: number;
  /** Deletions older than this are considered routine cleanup (Claude Code cleanupPeriodDays). */
  cleanupAgeDays: number;
}

/**
 * Body of `POST /api/backup/loss-alert/ack` (Story 49.5 AC5). The interval is named
 * explicitly so an acknowledgement aimed at a stale banner cannot erase a NEWER alert —
 * a mismatch is ignored and the current state returned (graceful shape).
 */
export interface BackupLossAlertAckRequest {
  fromId: string;
  toId: string;
}

/** Response of `POST /api/backup/loss-alert/ack`. `ignored` present on interval mismatch. */
export interface BackupLossAlertAckResponse {
  settings: BackupSettingsSummary;
  ignored?: 'interval-mismatch';
}

// ───────────────────────── Story 49.6: capacity + manual maintenance ─────────────────────────

/**
 * One repository-size measurement (Story 49.6 AC1).
 *
 * `totalBytes` is `stats --mode raw-data`'s answer — post-dedup, post-compression occupancy,
 * measured to track the actual disk usage within 3% (spike 49.6 §2.2). restic's raw field
 * names (`total_size`, `total_blob_count`, …) never leak into this type — the epic-wide rule.
 */
export interface BackupCapacityMeasurement {
  measuredAt: number;
  /** Actual repository occupancy in bytes (dedup + compression applied). */
  totalBytes: number;
  /** Pre-compression size of the same data — shows what compression is saving. */
  uncompressedBytes?: number;
  blobCount?: number;
  snapshotCount?: number;
}

/**
 * Capacity guidance threshold (Story 49.6 AC2). **Default is unset** — no threshold, no
 * card: at ~15GB/year the no-cleanup default (hard constraint 7) needs no number attached.
 * A PARALLEL key to `lossThresholds`, never an extension of it — different consumers
 * (49.5 handoff recommendation ②).
 */
export interface BackupCapacityThresholds {
  /** Repository size (bytes) at which the settings screen shows the guidance card. */
  warnBytes?: number;
}

/**
 * Capacity state carried on the settings summary — one `GET /status` round-trip draws the
 * capacity section (the 49.5 banner precedent). Persisted measurements only: status adds
 * NO remote round-trip (the 49.1 status/snapshots split, applied again).
 */
export interface BackupCapacityState {
  last?: BackupCapacityMeasurement;
  /** Oldest-first measurement history, capped server-side (60 entries ≈ two months daily). */
  history: BackupCapacityMeasurement[];
  /**
   * Month-normalized growth approximation, derived from the history's two ends at summary
   * time — never persisted (derived values are computed, not stored). Absent with <2 points.
   */
  monthlyGrowthBytes?: number;
}

/** Why a manual capacity refresh did not produce a measurement. Graceful shape. */
export type BackupCapacityRefreshFailure = BackupVerifyFailureReason | 'not-ready';

/** Response of `POST /api/backup/capacity/refresh` (no body). */
export interface BackupCapacityRefreshResponse {
  ok: boolean;
  /** Refreshed summary — carries the new measurement when `ok`. */
  settings: BackupSettingsSummary;
  reason?: BackupCapacityRefreshFailure;
  /** Scrubbed summary, never raw stderr — the 49.1 rule. */
  errorMessage?: string;
}

/** Body of `PUT /api/backup/capacity/threshold`. `null` clears the threshold (no card). */
export interface BackupCapacityThresholdRequest {
  warnBytes: number | null;
}

/** Response of `PUT /api/backup/capacity/threshold`. */
export interface BackupCapacityThresholdResponse {
  settings: BackupSettingsSummary;
}

/**
 * One step of the manual maintenance procedure (Story 49.6 AC3/AC4).
 *
 * The step id is the client's localization key (`settings` ns) — the server ships structure
 * and copyable command strings only. Commands are code literals, never localized, and NEVER
 * carry the repository password: the `<password>` placeholder points at the existing
 * one-time re-reveal (`GET /api/backup/password`), keeping the password body surface at
 * exactly three (the 49.4 assertion, unchanged).
 */
export type BackupMaintenanceStepId =
  | 'env-repository'
  | 'env-password'
  | 'env-s3-keys'
  | 'env-nas'
  | 'env-gdrive'
  | 'forget'
  | 'prune'
  | 'unlock'
  | 'delete-locks'
  | 'no-lock-reads';

export interface BackupMaintenanceStep {
  id: BackupMaintenanceStepId;
  /** Copyable command lines. Empty when the step is console work or purely informational. */
  commands: string[];
}

/**
 * The DISPLAY-ONLY manual procedure (hard constraint 1): `forget`/`prune`/`unlock` exist in
 * Hammoc only as these strings — there is no wrapper method and no route that executes them,
 * and tests pin the absence of any channel from this text to the wrapper.
 */
export interface BackupMaintenanceGuidance {
  /** The exact repository string the commands operate on (`buildRepositoryPath`'s output). */
  repositoryPath: string;
  destinationKind: BackupDestinationKind;
  steps: BackupMaintenanceStep[];
}

/** Response of `GET /api/backup/maintenance-guidance` — read-only, zero remote round-trips. */
export interface BackupMaintenanceGuidanceResponse {
  ok: boolean;
  guidance?: BackupMaintenanceGuidance;
  /** Present when no destination is configured yet — nothing to write commands about. */
  reason?: 'not-ready';
}

/**
 * Platform-keyed install guidance — the MANUAL fallback path.
 *
 * Epic 49 shipped detect-and-instruct only; the managed install (ISSUE: owner request,
 * 2026-09-23) was added after a real winget failure mode: winget's portable install falls
 * back to "package dir on PATH, original filename kept" when it cannot create its command
 * symlink, so `restic` never resolves even though winget reports success. These commands
 * remain as the escape hatch for platforms the managed download does not cover.
 */
export const DEFAULT_BACKUP_SETUP_COMMANDS = {
  win32: 'winget install --id restic.restic -e',
  darwin: 'brew install restic',
  linux: 'sudo apt install restic   # or: dnf install restic',
} as const;

/**
 * Why a managed restic install produced no usable binary. Graceful shape — `200 + reason`,
 * localized client-side like every other backup reason enum.
 *
 * `checksum-mismatch` is its own member rather than a flavour of `download-failed` on
 * purpose: it is the one failure the owner should NOT blindly retry against a compromised
 * or corrupting network path, and the screen words it accordingly.
 */
export type BackupBinaryInstallFailureReason =
  | 'unsupported-platform'
  | 'download-failed'
  | 'checksum-mismatch'
  | 'write-failed';

/**
 * Response of `POST /api/backup/binary/install`.
 *
 * Carries the same binary/settings/ready envelope as the other binary mutations so the
 * store absorbs it identically — on success `binary.installed` flips in the same frame
 * that reports `ok`.
 */
export interface BackupBinaryInstallResponse {
  ok: boolean;
  reason?: BackupBinaryInstallFailureReason;
  /** Short diagnostic (HTTP status, fs error code) — never a stack, never a secret. */
  errorMessage?: string;
  binary: BackupBinaryStatus;
  settings: BackupSettingsSummary;
  ready: boolean;
}

// ───────────────────────── Story BS-39: setup assistant ─────────────────────────

/**
 * The one next step of a guided backup setup, judged from the secret-free summary, the binary
 * status and the run state (`nextBackupSetupStep` on the server). The AI follows it; the
 * screen never needs it.
 *
 * There is no host-key step: an `sftp` destination is not saved until its fingerprint is
 * confirmed, so "saved but unconfirmed" is not a state the summary can show — the
 * confirmation lives inside `choose-destination`.
 */
export const BACKUP_SETUP_STEPS = [
  'install-restic',
  'choose-destination',
  'install-connector',
  'enter-credentials',
  'verify',
  'store-repository-password',
  'enable',
  'first-backup',
  'done',
] as const;
export type BackupSetupStep = (typeof BACKUP_SETUP_STEPS)[number];

/**
 * What a secret-input card asks for. A closed set on purpose: the AI chooses which card to
 * show, never where its secret goes — the destination is the one already saved.
 */
export const BACKUP_SETUP_INPUT_KINDS = ['storage-credentials', 'repository-password', 'google-drive'] as const;
export type BackupSetupInputKind = (typeof BACKUP_SETUP_INPUT_KINDS)[number];

/** A pending secret-input request, bound to one chat session. Server memory only. */
export interface BackupSetupInputRequest {
  /** Distinguishes a replaced request from the one a card was opened for. */
  id: string;
  kind: BackupSetupInputKind;
  requestedAt: number;
  /**
   * Why the last save made from this card failed its connection check (RU-13.5 v2 #21). Set
   * by the server from its own verdict, so every viewer of the card — and a reload — shows
   * the same failure line. A closed enum, never a secret. Absent until a save fails.
   */
  lastFailure?: BackupVerifyFailureReason;
}

/**
 * Which card a destination save was made from (`PUT /api/backup/destination`), so the server
 * can pin that save's verification failure onto the card's request (RU-13.5 v2 #21).
 */
export interface BackupSetupInputOrigin {
  sessionId: string;
  requestId: string;
}

/** `GET /api/backup/setup-input/:sessionId` and the socket push share this shape. */
export interface BackupSetupInputState {
  sessionId: string;
  request: BackupSetupInputRequest | null;
}
