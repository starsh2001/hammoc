/**
 * Story 49.1: Backup settings — persistence, secrets, machine identity (Epic 49).
 *
 * ## Why two files
 *
 * State lands in **two** files under `~/.hammoc`:
 *
 *   - `backup.json`             — non-secret body (destination, machine id, gate flag,
 *                                 last verification, enabled toggle, manual restic path)
 *   - `backup-credentials.json` — secrets only (repository password, S3 access key/secret)
 *
 * This split is deliberate and must not be "tidied up" back into one file. Story 49.2
 * enforces backup exclusion **per file**. Mixing secrets into a file that also holds
 * backup-worthy settings reproduces exactly the trap `preferences.json` is already in with
 * its Telegram bot token: file-level exclusion cannot express it, so a field-level redaction
 * pass becomes necessary. Keeping secrets in their own file means 49.2 adds one name to an
 * exclusion list and is done. Merging them creates a second redaction target for free.
 *
 * ## Reference direction
 *
 * This service must never import `resticService`. The wrapper imports *this* (it needs the
 * manual path, destination and credentials), so a reverse import would make the two new
 * services mutually dependent. Judgments that need binary state take it as an argument —
 * see {@link isBackupReady}.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import type {
  BackupBinaryStatus,
  BackupCapacityMeasurement,
  BackupCapacityState,
  BackupCapacityThresholds,
  BackupClassificationDecision,
  BackupClassificationDecisions,
  BackupDestination,
  BackupLossAlert,
  BackupLossDetectionFailure,
  BackupLossThresholds,
  BackupPlanScope,
  BackupScheduleInterval,
  BackupSettingsSummary,
  BackupTargetsRejection,
} from '@hammoc/shared';
import { BACKUP_SCHEDULE_INTERVALS } from '@hammoc/shared';
import { assertClassifiableName, NAS_KNOWN_HOSTS_DIR } from '../utils/backupPlan.js';
import {
  buildNasRepositoryPath,
  isLegacyNasRepositoryKey,
  nasRepositoryKey,
} from '../utils/backupNasRemote.js';
import { resolveLossThresholds } from '../utils/backupLossDetection.js';
import { buildGdriveRepositoryPath, gdriveRepositoryKey } from '../utils/backupGdriveRemote.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backupSettingsService');

/**
 * Hammoc home override, shared verbatim with `utils/snippetPaths.ts`. One name is the whole
 * point: test isolation (AC8 — never touch the real home) has a single source of truth.
 *
 * `preferencesService` honours it too (added after a real-home reset incident). The one
 * remaining holdout is `accountStorageService`, which still calls `os.homedir()` directly;
 * the test suite's global homedir sandbox (`vitest.setup.ts`) covers that gap.
 */
const HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

/** Rename refusals that clear once the other handle closes (see writeJson). */
const RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** How long a refused settings rename keeps retrying before the write gives up. */
const RENAME_RETRY_MS = 3000;

/** Repository password entropy. Not meant to be memorised — the AC3 gate forces external storage. */
const PASSWORD_BYTES = 32;

/**
 * Story 49.3 (AC5): consecutive failures before the "backup keeps failing" notification.
 *
 * One failure is routinely a transient (a network blip mid-upload); three in a row on a
 * 6-hour cadence means close to a day without a backup, which is when the owner needs to
 * know. The counter and its notified flag are PERSISTED, not memory-only: on a machine
 * rebooted daily an in-memory counter would never reach the threshold, and a dead
 * destination would fail silently forever.
 */
export const FAILURE_STREAK_THRESHOLD = 3;

/**
 * What one round did to the schedule ledger — returned by {@link BackupSettingsService.recordRunOutcome}
 * and carried on the runner's round-finished listener payload. A server-internal contract,
 * deliberately not a shared type: no screen ever sees it.
 */
export interface BackupRunOutcomeRecord {
  consecutiveFailures: number;
  /** True exactly once per streak: the round that reached {@link FAILURE_STREAK_THRESHOLD}. */
  crossedThreshold: boolean;
  /** True when this success ended a streak the owner was already notified about. */
  recovered: boolean;
}

/** Non-secret settings body persisted at `~/.hammoc/backup.json`. */
export interface BackupSettingsFile {
  destination?: BackupDestination;
  machineId: string;
  passwordAcknowledged: boolean;
  lastVerifiedAt?: number;
  enabled: boolean;
  manualResticPath?: string;
  /** Story 49.2 (AC1). Absent in files written by 49.1 — read as `false`. */
  includeFileHistory?: boolean;
  /** Story 49.2 (AC2c). Absent in files written by 49.1 — read as two empty maps. */
  classificationDecisions?: BackupClassificationDecisions;
  /**
   * Story 49.3. Absent in files written by 49.1/49.2 — read as `interval: 'manual'`,
   * `consecutiveFailures: 0`, flag false. `failureStreakNotified` never rides the summary
   * projection — it is notification bookkeeping, not screen information.
   */
  schedule?: {
    interval?: BackupScheduleInterval;
    lastSuccessAt?: number;
    consecutiveFailures?: number;
    failureStreakNotified?: boolean;
  };
  /**
   * Story 49.5 (AC5): the latest mass-loss alert — exactly one, interval-identified.
   * A new interval's alert REPLACES this record (SM Decision 4: the banner is about the
   * latest event; past intervals were already notified and remain re-queryable on the
   * diff screen). Never deleted on acknowledge — the record is the "same interval, no
   * re-notification" evidence, and erasing it would erase that judgment's input.
   */
  lossAlert?: BackupLossAlert;
  /**
   * Story 49.5 (AC2): partial threshold overrides. Absent fields fall to the code
   * defaults (`utils/backupLossDetection.ts`). File-only — no screen writes this.
   */
  lossThresholds?: Partial<BackupLossThresholds>;
  /**
   * Story 49.6 (AC1): size measurement ledger — last measurement + capped history.
   * The monthly-growth approximation is deliberately NOT here: it is derived from the
   * history's two ends at summary time, and persisting a derived value only creates a
   * second copy to drift (the `nextDueAt` rule from 49.3, applied again).
   */
  capacity?: {
    last?: BackupCapacityMeasurement;
    history?: BackupCapacityMeasurement[];
  };
  /**
   * Story 49.6 (AC2): capacity guidance threshold. A PARALLEL key to `lossThresholds`
   * (different consumers — 49.5 handoff ②), sharing only the `resolve*` convention.
   * Absent = unset = no card, which is the no-cleanup default (hard constraint 7).
   */
  capacityThresholds?: BackupCapacityThresholds;
  /**
   * RU-13.4 v2 #12: the mass-loss check could not judge the backups since `since` — the
   * snapshot listing or the diff failed. A later pass that judges only ends the stretch
   * (`judgedAt`): it compares its own pair, so the failed stretch is still unchecked and the
   * record stays until the owner dismisses it. Present = the owner is told.
   */
  lossDetectionFailure?: BackupLossDetectionFailure;
  /**
   * RU-13.4 v2 #16: repositories this machine has seen exist — {@link repositoryKey} of every
   * repository a connection check reached or created. A repository that was here and is now
   * missing is a disconnected disk or an unreachable share, never a cue to `init` a new one.
   * Machine state: never rides the summary, never restored.
   */
  confirmedRepositories?: string[];
}

/**
 * RU-13.4 v2 #1 (owner decision 2026-10-27): what an in-place restore brings back from the
 * snapshot's `backup.json`. Only the choices a person made about WHAT is backed up and how it
 * is judged come back; this machine's connection, ledger and alert state stay live. The
 * snapshot's destination may be a drive letter or address that no longer exists, its
 * verification vouched for a repository that may have moved, and its streak, alert and
 * schedule ledger describe a past this machine has since lived through (Story 49.4 Task 7.5
 * let the schedule ledger roll back on purpose; the owner decision replaces that). `enabled`
 * stays live too: switching backups on is gated on this machine's readiness
 * ({@link BackupSettingsService.setEnabled}), so it belongs to the machine.
 *
 * A record over every key, so a new field does not compile until it is classified.
 * `schedule` stays live except its `interval`, which is a person's choice.
 */
const RESTORED_SETTINGS_FIELDS: Record<keyof BackupSettingsFile, 'snapshot' | 'live'> = {
  destination: 'live',
  machineId: 'live',
  passwordAcknowledged: 'live',
  lastVerifiedAt: 'live',
  enabled: 'live',
  manualResticPath: 'live',
  includeFileHistory: 'snapshot',
  classificationDecisions: 'snapshot',
  schedule: 'live',
  lossAlert: 'live',
  lossThresholds: 'snapshot',
  capacity: 'live',
  capacityThresholds: 'snapshot',
  lossDetectionFailure: 'live',
  confirmedRepositories: 'live',
};

/**
 * One repository location's identity in {@link BackupSettingsFile.confirmedRepositories}.
 * Windows folds case — `E:\Backup` and `e:\backup` are one folder. A NAS repository string
 * names no server, so a NAS keys on {@link nasRepositoryKey} instead (RU-13.4 v2 #27).
 */
export function repositoryKey(destination: BackupDestination, machineId: string): string {
  if (destination.kind === 'nas') return nasRepositoryKey(destination, machineId);
  if (destination.kind === 'gdrive') return gdriveRepositoryKey(destination, machineId);
  const repository = buildRepositoryPath(destination, machineId);
  return destination.kind === 'local' && process.platform === 'win32'
    ? repository.toLowerCase()
    : repository;
}

/** Secret-only body persisted at `~/.hammoc/backup-credentials.json`. */
export interface BackupCredentialsFile {
  repositoryPassword?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  /** Story BS-23: the NAS account password, plaintext (rclone's obscured form is derived per call). */
  nasPassword?: string;
  /** Story BS-50: the Google OAuth refresh token (access tokens are memory-only). */
  gdriveRefreshToken?: string;
}

/**
 * Everything one round needs to open its repository — destination, machine id and the
 * credentials that open it — read ONCE, at the round's start (RU-13.4 v2 verify16).
 *
 * A round outlives the settings it started with: the owner may save another destination,
 * other keys or a reconnected identity while it prepares or runs. Every restic call of the
 * round and every consumer of its result (the ledger credit, the mass-loss pass) takes this
 * one value, so none of them re-reads the files and lands on a different repository, or on
 * the right repository with another one's keys. In memory only — never persisted, broadcast
 * or logged. The reconnect probe is the same shape with candidate values.
 */
export interface BackupRoundKey {
  destination: BackupDestination;
  machineId: string;
  credentials: BackupCredentialsFile;
}

/** The destination-specific secrets a save or reconnect may carry. */
export type BackupDestinationSecrets = Pick<
  BackupCredentialsFile,
  's3AccessKeyId' | 's3SecretAccessKey' | 'nasPassword' | 'gdriveRefreshToken'
>;

/** Raised when a persisted file exists but cannot be parsed. Never swallowed — see readSettings. */
export class BackupSettingsCorruptError extends Error {
  constructor(filePath: string, cause: unknown) {
    super(
      `Backup settings file is present but unreadable: ${filePath}. ` +
        `Refusing to regenerate — a fresh machine id would orphan the existing repository. ` +
        `Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'BackupSettingsCorruptError';
  }
}

/**
 * The one function that shapes a restic repository string. 49.2, 49.4 and 49.6 all call this
 * — hard constraint 2 ("one repository per machine") is a path convention, and a convention
 * with two implementations is two conventions.
 *
 * - `local` → `<path>/hammoc/<machineId>`
 * - `s3`    → `s3:<endpoint>/<bucket>[/<prefix>]/hammoc/<machineId>`
 * - `nas`   → `rclone:<fixed remote>:[<path>/]hammoc/<machineId>` (Story BS-23)
 * - `gdrive` → `rclone:<fixed remote>:hammoc/<machineId>` under the chosen folder (Story BS-50)
 *
 * The endpoint's scheme is kept as typed. restic reads a scheme-less `s3:host/…` as HTTPS and
 * only `s3:http://host/…` as plain HTTP (observed on 0.19.1), so stripping `http://` would make
 * a plain-HTTP S3-compatible server — MinIO on a LAN — unreachable.
 */
export function buildRepositoryPath(destination: BackupDestination, machineId: string): string {
  if (destination.kind === 'local') {
    return path.join(destination.path, 'hammoc', machineId);
  }
  if (destination.kind === 'nas') return buildNasRepositoryPath(destination, machineId);
  if (destination.kind === 'gdrive') return buildGdriveRepositoryPath(machineId);
  const endpoint = destination.endpoint.replace(/\/+$/, '');
  const prefix = destination.prefix?.replace(/^\/+|\/+$/g, '');
  const segments = [endpoint, destination.bucket, ...(prefix ? [prefix] : []), 'hammoc', machineId];
  return `s3:${segments.join('/')}`;
}

/**
 * Story 49.6 (Task 3.3): how many measurements the capacity history keeps.
 *
 * 60 because the densest automatic cadence is one measurement per backup round and the
 * densest schedule is not far from daily in practice — 60 entries is about two months of
 * daily trend, which is plenty to read a monthly growth line from. Oldest entries fall off
 * first; the trend needs the recent window, not the archive.
 */
export const CAPACITY_HISTORY_CAP = 60;

/** Milliseconds in the month the growth approximation normalizes to (30 days). */
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Story 49.6 (AC2): fold the persisted threshold into its effective value — the same
 * `resolve*` convention slot as `resolveLossThresholds`, deliberately a separate function
 * on a separate key (the two have different consumers and different defaults: loss
 * thresholds default to numbers, the capacity threshold defaults to UNSET).
 */
export function resolveCapacityThresholds(
  stored?: BackupCapacityThresholds,
): BackupCapacityThresholds {
  return typeof stored?.warnBytes === 'number' && stored.warnBytes > 0
    ? { warnBytes: stored.warnBytes }
    : {};
}

/**
 * Story 49.6 (AC1): month-normalized growth from the history's two ends —
 * `(size delta / time delta) × 30 days`. Two ends rather than a regression because the
 * question on screen is "roughly how fast is this growing", not a forecast. Undefined
 * with fewer than two points or a non-positive time delta (two measurements in the same
 * millisecond would otherwise divide by zero).
 */
export function computeMonthlyGrowthBytes(
  history: readonly BackupCapacityMeasurement[],
): number | undefined {
  if (history.length < 2) return undefined;
  const first = history[0];
  const last = history[history.length - 1];
  const elapsed = last.measuredAt - first.measuredAt;
  if (elapsed <= 0) return undefined;
  return Math.round(((last.totalBytes - first.totalBytes) / elapsed) * MONTH_MS);
}

/**
 * Does the current destination have every credential its kind requires?
 *
 * `local` needs the repository password alone; `s3` additionally needs the access key pair,
 * and `nas` the storage account's password.
 * Reading this as "are the S3 keys set" would leave a local destination permanently
 * un-enablable, because {@link isBackupReady} gates on this axis.
 */
export function hasRequiredCredentials(
  destination: BackupDestination | undefined,
  credentials: BackupCredentialsFile,
): boolean {
  if (!destination) return false;
  if (!credentials.repositoryPassword) return false;
  if (destination.kind === 's3') {
    return Boolean(credentials.s3AccessKeyId && credentials.s3SecretAccessKey);
  }
  if (destination.kind === 'nas') return Boolean(credentials.nasPassword);
  if (destination.kind === 'gdrive') return Boolean(credentials.gdriveRefreshToken);
  return true;
}

/**
 * Does restic reach this destination through the connector (rclone)? NAS (Story BS-23) and
 * Google Drive (Story BS-50) do; without the connector every call to them fails.
 */
export function destinationNeedsConnector(destination: BackupDestination | undefined): boolean {
  return destination?.kind === 'nas' || destination?.kind === 'gdrive';
}

/**
 * THE readiness predicate 49.2/49.3 will gate execution on — five axes, one expression,
 * plus a sixth that exists only for `nas`: restic reaches that storage through the
 * connector, so without it every call fails (Story BS-23).
 *
 * Pure and state-injected, following `isClaudeAvailable`. Binary status arrives as an
 * argument rather than an import precisely so this module never reaches for `resticService`
 * (see the reference-direction note at the top of the file).
 */
export function isBackupReady(summary: BackupSettingsSummary, binary: BackupBinaryStatus): boolean {
  return (
    binary.installed &&
    binary.versionSupported === true &&
    Boolean(summary.destination) &&
    (!destinationNeedsConnector(summary.destination) || binary.connectorInstalled === true) &&
    summary.hasCredentials &&
    summary.passwordAcknowledged &&
    typeof summary.lastVerifiedAt === 'number'
  );
}

/**
 * Story 49.4 (AC3/AC9): path evidence — does any snapshot path lie under `homeDir`?
 *
 * The machine id alone cannot separate "the same machine whose home was wiped" (legitimate,
 * the epic's founding scenario) from "a different machine" (refused, hard constraint 3). The
 * snapshot's recorded `paths[]` can: they are the Windows absolute paths of backup time, and
 * hard constraint 3's actual reason — project slugs encode absolute paths, session ids
 * collide — is a statement about paths. So "same machine" is judged by the home directory
 * matching, which this function checks literally.
 *
 * Windows compares paths case-insensitively (`projectSlugKey` folds for the same reason).
 * The comparison appends a separator before prefix-testing — `C:\Users\a` must not claim
 * `C:\Users\ab`, the same trap `.hammoc-backup-staging`/`.hammoc` documents.
 */
export function snapshotPathEvidenceMatches(
  paths: readonly string[] | undefined,
  homeDir: string,
): boolean {
  if (!paths || paths.length === 0) return false;
  const fold = (p: string): string => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const home = fold(homeDir);
  return paths.some((entry) => {
    const candidate = fold(entry);
    return candidate === home || candidate.startsWith(home + path.sep);
  });
}

/** Key-order-independent JSON, so two equal destinations compare equal however they were built. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Is `candidate` the destination `configured` describes? */
function sameDestination(configured: BackupDestination | undefined, candidate: BackupDestination): boolean {
  return configured !== undefined && canonicalJson(configured) === canonicalJson(candidate);
}

/** {@link BackupSettingsFile.confirmedRepositories} with `key` in it (unchanged when already there). */
function withRepository(stored: readonly string[] | undefined, key: string): string[] {
  const list = Array.isArray(stored) ? stored.filter((entry) => typeof entry === 'string') : [];
  return list.includes(key) ? list : [...list, key];
}

/**
 * RU-13.4 v2 #16: before a verification stamp is cleared, the repository it vouched for goes
 * into {@link BackupSettingsFile.confirmedRepositories}. A stamp written before that record
 * existed (an upgraded install) is otherwise the only proof a repository lived at the
 * destination, and the first failed check would spend it, leaving the next check free to
 * `init` on an empty mount point.
 */
function withStampedRepository(
  current: BackupSettingsFile,
): Pick<BackupSettingsFile, 'confirmedRepositories'> {
  if (typeof current.lastVerifiedAt !== 'number' || !current.destination) return {};
  return {
    confirmedRepositories: withRepository(
      current.confirmedRepositories,
      repositoryKey(current.destination, current.machineId),
    ),
  };
}

/**
 * RU-13.4 v2 #25: the schedule ledger's last success vouches for one repository, exactly as a
 * verification stamp does. Moving to another repository (a new destination, or a reconnect
 * that adopts another machine id) drops it, so the schedule counts from the new repository —
 * an empty one gets its first-backup instruction at the next tick, not one interval late — and
 * the screen no longer shows the old repository's success as this one's. Re-saving the same
 * repository (new credentials, say) keeps it. The failure streak stays: it is this machine's
 * record of backups that did not happen, wherever they were aimed.
 */
function withScheduleFor(
  current: BackupSettingsFile,
  destination: BackupDestination,
  machineId: string,
): Pick<BackupSettingsFile, 'schedule'> {
  const schedule = current.schedule;
  if (schedule?.lastSuccessAt === undefined) return {};
  if (current.destination && repositoryKey(current.destination, current.machineId) === repositoryKey(destination, machineId)) {
    return {};
  }
  const { lastSuccessAt: _vouchedForThePreviousRepository, ...rest } = schedule;
  return { schedule: rest };
}

/**
 * RU-13.4 v2 #27: NAS entries written before {@link nasRepositoryKey} existed hold only the
 * remote's folder, so one of them cannot say which NAS it was seen on. The one that matches the
 * configured NAS destination's old form is taken as that destination's — its protection (#16)
 * carries on — and every other old NAS entry is dropped: that place reads as never seen again,
 * so the next check there creates its repository if it has none. Applied on read, so the next
 * settings write persists the new form.
 */
function upgradeNasRepositoryKeys(file: BackupSettingsFile): string[] {
  const stored = (file.confirmedRepositories ?? []).filter((entry) => typeof entry === 'string');
  if (!stored.some(isLegacyNasRepositoryKey)) return stored;
  const configured = file.destination?.kind === 'nas' ? file.destination : undefined;
  const legacyOfConfigured = configured ? buildNasRepositoryPath(configured, file.machineId) : undefined;
  let upgraded: string[] = [];
  for (const entry of stored) {
    if (!isLegacyNasRepositoryKey(entry)) upgraded = withRepository(upgraded, entry);
    else if (configured && entry === legacyOfConfigured) {
      upgraded = withRepository(upgraded, nasRepositoryKey(configured, file.machineId));
    }
  }
  return upgraded;
}

/**
 * RU-13.4 v2 #29: a credentials patch that erases the destination secrets `kind` does not use.
 * A save or reconnect only adds its own kind's secrets, so without this an S3 key pair stayed on
 * disk after a move to a local folder, and a NAS password after a move to S3. The repository
 * password is the machine's, not the destination kind's, and is never touched here.
 */
function secretsUnusedBy(kind: BackupDestination['kind']): Partial<BackupCredentialsFile> {
  const erase = null as unknown as undefined;
  return {
    ...(kind !== 's3' ? { s3AccessKeyId: erase, s3SecretAccessKey: erase } : {}),
    ...(kind !== 'nas' ? { nasPassword: erase } : {}),
    ...(kind !== 'gdrive' ? { gdriveRefreshToken: erase } : {}),
  };
}

/** Fill in the two scopes a 49.1-era `backup.json` has never heard of. */
function normalizeDecisions(
  stored: BackupClassificationDecisions | undefined,
): BackupClassificationDecisions {
  return {
    global: { ...(stored?.global ?? {}) },
    project: { ...(stored?.project ?? {}) },
  };
}

/**
 * Merge a patch into a persisted body.
 *
 * `undefined` means "leave alone" and `null` means "erase" — the same split `preferencesService`
 * uses, and for the same reason: JSON.stringify drops undefined, so a caller that wants a field
 * gone has to say so with a value.
 */
function applyPatch<T extends object>(current: T, patch: Partial<T>): T {
  const merged = { ...current } as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged as unknown as T;
}

class BackupSettingsService {
  /**
   * Cached once loaded. The machine id changes only through this service — a reconnect adopts
   * another one, a disconnect mints a new one — and both refresh this cache as they write.
   */
  private cachedMachineId: string | null = null;

  /** Tail of the settings write queue — see {@link withWriteLock}. */
  private writeChain: Promise<unknown> = Promise.resolve();

  /** Connection judgments under way — see {@link whileVerifying}. */
  private verificationsInFlight = 0;
  private verificationTransitions = 0;

  // ── paths ──

  private getDataDir(): string {
    return path.join(this.getHomeRoot(), '.hammoc');
  }

  /** Home directory, honouring the test override — the base for path-evidence judgments. */
  private getHomeRoot(): string {
    const override = process.env[HOME_OVERRIDE_ENV];
    if (override && override.length > 0) return override;
    return os.homedir();
  }

  private getSettingsPath(): string {
    return path.join(this.getDataDir(), 'backup.json');
  }

  private getCredentialsPath(): string {
    return path.join(this.getDataDir(), 'backup-credentials.json');
  }

  /**
   * Story BS-23 (host-key pin): the file an `sftp` remote's `known_hosts_file` names, holding
   * `line` (empty = no confirmed key = every server refused). Named by its content, so
   * concurrent connections for different destinations — a save's verification beside a
   * scheduled run — never rewrite a file the other is reading; written once, via rename.
   */
  async materializeNasKnownHosts(line: string): Promise<string> {
    const dir = path.join(this.getDataDir(), NAS_KNOWN_HOSTS_DIR);
    const file = path.join(dir, createHash('sha256').update(line).digest('hex').slice(0, 16));
    try {
      await fs.access(file);
      return file;
    } catch {
      // absent — written below
    }
    await fs.mkdir(dir, { recursive: true });
    await this.pruneNasKnownHosts(dir);
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(temp, line, 'utf-8');
    await fs.rename(temp, file);
    return file;
  }

  /** Pin files of earlier keys and left-over temp files, once nothing can still be reading
   * them (a connection reads its file at start; an hour is far past any round). */
  private async pruneNasKnownHosts(dir: string): Promise<void> {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      const file = path.join(dir, name);
      try {
        if ((await fs.stat(file)).mtimeMs < cutoff) await fs.rm(file, { force: true });
      } catch {
        // gone already, or unreadable — not worth failing a connection over
      }
    }
  }

  // ── low-level IO ──

  /**
   * Read and parse `filePath`.
   *
   * Absent file → `null` (a first run, entirely normal). Present but unparseable → **throw**.
   * The distinction matters more here than anywhere else in the repo: silently treating a
   * corrupt `backup.json` as absent would mint a new machine id, and the machine would lose
   * the address of its own repository at the exact moment it needs to restore from it.
   */
  private async readJson<T>(filePath: string): Promise<T | null> {
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new BackupSettingsCorruptError(filePath, err);
    }
    try {
      return JSON.parse(content) as T;
    } catch (err) {
      throw new BackupSettingsCorruptError(filePath, err);
    }
  }

  /**
   * Write pretty JSON atomically: a temp file in the same directory, narrowed, then renamed
   * over the target. Every restic call, the 60-second schedule tick and `GET /status` read
   * these files, and a reader that caught a truncated `backup.json` mid-write would raise
   * {@link BackupSettingsCorruptError} — and a process dying mid-write would leave a truncated
   * file that, by design, is never regenerated (RU-13.4 v2 #3). Narrowing the temp file before
   * the rename also means the target is never visible with inherited permissions.
   */
  private async writeJson(filePath: string, body: unknown): Promise<void> {
    await fs.mkdir(this.getDataDir(), { recursive: true });
    const temp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(body, null, 2), 'utf-8');
      await this.hardenFilePermissions(temp);
      // Windows refuses a rename onto a file any other handle has open — an unlocked reader
      // here, antivirus, an indexer — for milliseconds at a time. Retried with backoff, the
      // same rule as the sessions index (sessionService `writeSessionsIndex`).
      const deadline = Date.now() + RENAME_RETRY_MS;
      for (let attempt = 1; ; attempt++) {
        try {
          await fs.rename(temp, filePath);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (!code || !RENAME_TRANSIENT_CODES.has(code) || Date.now() >= deadline) throw err;
          await new Promise((resolve) => setTimeout(resolve, Math.min(10 * 2 ** attempt, 250)));
        }
      }
    } catch (err) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Run one read-modify-write of the settings files at a time (RU-13.4 v2 #3). A round's
   * ledger write, the detached capacity and mass-loss records, and a screen save all rewrite
   * `backup.json`; unserialized, the later write erased the earlier one's change.
   */
  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.catch(() => {});
    return next;
  }

  /**
   * Restrict a file to the owning user.
   * - Unix: `chmod 0600`.
   * - Windows: POSIX modes are a no-op, so strip inherited ACEs and grant the current user only.
   *
   * Applied to **both** files, not just the secret one: `backup.json` carries the destination
   * endpoint and bucket, and narrowing it costs nothing while removing a judgment call.
   *
   * Failure is logged and non-fatal — it must never block the write. Note this deliberately
   * does NOT use `proper-lockfile`; that discipline belongs to the `~/.claude` credential path.
   * The in-process write lock and the temp+rename in {@link writeJson} are enough here.
   */
  private async hardenFilePermissions(filePath: string): Promise<void> {
    if (process.platform === 'win32') {
      await this.hardenWindowsAcl(filePath);
      return;
    }
    try {
      await fs.chmod(filePath, 0o600);
    } catch (err) {
      log.warn(`chmod 0600 failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** `icacls <file> /inheritance:r /grant:r "<USER>:F"` — best-effort, non-fatal. */
  private hardenWindowsAcl(filePath: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const user = process.env.USERNAME || process.env.USER;
      if (!user) {
        log.warn('icacls hardening skipped: no USERNAME/USER in environment');
        resolve();
        return;
      }
      try {
        // Absolute path on purpose: the server's PATH may not include System32, and a bare
        // `icacls` spawn then fails with ENOENT and silently skips hardening (observed).
        const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
        const icaclsPath = path.join(systemRoot, 'System32', 'icacls.exe');
        const child = spawn(icaclsPath, [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
          windowsHide: true,
        });
        child.on('error', (err) => {
          log.warn(`icacls hardening failed for ${filePath}: ${err.message}`);
          resolve();
        });
        child.on('exit', (code) => {
          if (code !== 0) log.warn(`icacls exited with code ${code} for ${filePath}`);
          resolve();
        });
      } catch (err) {
        log.warn(`icacls spawn failed: ${err instanceof Error ? err.message : String(err)}`);
        resolve();
      }
    });
  }

  // ── settings ──

  /**
   * Load settings, minting the machine id on first run only.
   *
   * The id is `randomUUID()`, **not** derived from hostname or MAC. Derived ids drift when
   * hardware is swapped or a machine is renamed, and the drift surfaces as "this machine can
   * no longer reach its own repository" — at restore time, which is the worst possible moment.
   */
  async ensureSettings(): Promise<BackupSettingsFile> {
    const existing = await this.readSettingsFile();
    if (existing) return existing;
    // Minting is a write, so it queues behind any write in flight — and re-reads under the
    // lock, in case the write ahead of it minted the id already.
    return this.withWriteLock(async () => (await this.readSettingsFile()) ?? this.mintSettings());
  }

  /** The persisted body when it already carries a machine id, else null (an id must be minted). */
  private async readSettingsFile(): Promise<BackupSettingsFile | null> {
    const existing = await this.readJson<BackupSettingsFile>(this.getSettingsPath());
    if (!existing || typeof existing.machineId !== 'string' || existing.machineId.length === 0) {
      return null;
    }
    this.cachedMachineId = existing.machineId;
    return {
      ...existing,
      passwordAcknowledged: existing.passwordAcknowledged === true,
      enabled: existing.enabled === true,
      ...(Array.isArray(existing.confirmedRepositories)
        ? { confirmedRepositories: upgradeNasRepositoryKeys(existing) }
        : {}),
    };
  }

  /** Caller holds the write lock. */
  private async mintSettings(): Promise<BackupSettingsFile> {
    const existing = await this.readJson<BackupSettingsFile>(this.getSettingsPath());
    // Either a first run (no file) or a file that parsed but carries no id. Both mint one;
    // a file that FAILED to parse never reaches here — readJson throws instead, which is the
    // whole point (see its comment).
    const created: BackupSettingsFile = {
      ...(existing ?? {}),
      machineId: randomUUID(),
      passwordAcknowledged: existing?.passwordAcknowledged === true,
      enabled: existing?.enabled === true,
    };
    await this.writeJson(this.getSettingsPath(), created);
    this.cachedMachineId = created.machineId;
    log.info('Backup machine identity established');
    return created;
  }

  /**
   * The single write path for `backup.json`. A patch computed from the current body is given
   * as a function so the read happens under the write lock (RU-13.4 v2 #3); a function
   * returning null writes nothing.
   */
  private writeSettings(
    patch:
      | Partial<BackupSettingsFile>
      | ((current: BackupSettingsFile) => Partial<BackupSettingsFile> | null),
  ): Promise<BackupSettingsFile> {
    return this.withWriteLock(async () => {
      const current = (await this.readSettingsFile()) ?? (await this.mintSettings());
      const resolved = typeof patch === 'function' ? patch(current) : patch;
      if (resolved === null) return current;
      const merged = applyPatch(current, resolved);
      await this.writeJson(this.getSettingsPath(), merged);
      return merged;
    });
  }

  async getMachineId(): Promise<string> {
    if (this.cachedMachineId) return this.cachedMachineId;
    const settings = await this.ensureSettings();
    return settings.machineId;
  }

  /**
   * Does a recorded machine id belong to *this* machine? (AC4)
   *
   * Compares an id handed in by the caller against this machine's own. It does not read the
   * repository — where the recorded value comes from (snapshot `--host`/`--tag` vs a marker
   * file) is settled by the Task 8 probe and extracted by 49.2/49.4. Keeping the comparison
   * here means 49.4 and 49.6 cannot drift into judging it differently.
   *
   * **Fail-closed**: absent, null or empty → `false`. "Unknown identity" is precisely the
   * situation hard constraint 3 exists to refuse; treating it as a match would invert the
   * constraint.
   */
  async matchesThisMachine(recordedMachineId: string | null | undefined): Promise<boolean> {
    if (typeof recordedMachineId !== 'string' || recordedMachineId.length === 0) return false;
    const mine = await this.getMachineId();
    return recordedMachineId === mine;
  }

  /**
   * Story 49.4 (AC3, Task 5.1): THE same-machine judgment — host identity AND path evidence.
   *
   * One function on purpose: the snapshot list uses it to mark `foreign` and `startRestore`
   * uses it to refuse, and two judgments would let the lock icon and the refusal disagree
   * (the `computeNextDueAt` sharing rule from 49.3, applied again). Both axes are required:
   *
   *  - host ≡ this machine id — the identity restic recorded via `--host` at backup time.
   *  - path evidence — some recorded path lies under the current home
   *    ({@link snapshotPathEvidenceMatches}); this is what hard constraint 3's stated
   *    reason (slugs encode absolute paths) literally checks.
   *
   * Fail-closed like {@link matchesThisMachine}: an absent host or empty path list refuses.
   *
   * `asMachineId` — the identity a round ran under ({@link BackupRoundKey.machineId}). A pass
   * that reads back the repository a round wrote must judge that repository's snapshots
   * against the round's identity, not the one configured now: a reconnect adopted while the
   * round ran changes the configured id, and every predecessor in the round's repository
   * would then read as foreign (RU-13.4 v2 verify17 신규-C). Absent → this machine's id now.
   */
  async isSnapshotFromThisMachine(
    snapshot: {
      hostname?: string;
      paths?: string[];
    },
    asMachineId?: string,
  ): Promise<boolean> {
    const idMatches =
      asMachineId === undefined
        ? await this.matchesThisMachine(snapshot.hostname)
        : typeof snapshot.hostname === 'string' &&
          snapshot.hostname.length > 0 &&
          snapshot.hostname === asMachineId;
    if (!idMatches) return false;
    return snapshotPathEvidenceMatches(snapshot.paths, this.getHomeRoot());
  }

  /** Path evidence alone — the reconnect judgment (AC9), where the machine id was lost. */
  pathEvidenceMatchesCurrentHome(paths: readonly string[] | undefined): boolean {
    return snapshotPathEvidenceMatches(paths, this.getHomeRoot());
  }

  /**
   * Story 49.4 (AC9, Task 5.3): persist a VERIFIED reconnect — destination, repository
   * password, and the adopted machine id, through the existing write paths (permission
   * narrowing included).
   *
   * Called only after the probe round-trip succeeded AND path evidence matched; nothing is
   * written before that (a failed reconnect must not damage the existing settings).
   * `passwordAcknowledged` is set true — the owner just TYPED the stored password, which is
   * the very proof the AC3 gate asks for. `enabled` is left alone: reconnecting is about
   * reaching the old repository, not about turning scheduled backups on.
   */
  async adoptReconnected(input: {
    destination: BackupDestination;
    machineId: string;
    password: string;
    secrets?: BackupDestinationSecrets;
  }): Promise<BackupSettingsSummary> {
    const credentials = await this.writeCredentials({
      repositoryPassword: input.password,
      ...input.secrets,
      ...secretsUnusedBy(input.destination.kind),
    });
    const settings = await this.writeSettings((current) => ({
      destination: input.destination,
      machineId: input.machineId,
      passwordAcknowledged: true,
      lastVerifiedAt: Date.now(),
      ...withScheduleFor(current, input.destination, input.machineId),
      // The probe just listed this repository's snapshots — it exists here (RU-13.4 v2 #16).
      confirmedRepositories: withRepository(
        current.confirmedRepositories,
        repositoryKey(input.destination, input.machineId),
      ),
    }));
    // The cached id predates the adoption and is now wrong — refresh it (Task 5.3).
    this.cachedMachineId = input.machineId;
    return this.toSummary(settings, credentials);
  }

  /**
   * ISSUE-135: repositories already sitting at a destination that are **not** this machine's.
   *
   * Local only — listing a directory is free, while an S3 equivalent would be a remote
   * round-trip on a path that must stay cheap. Own id filtered out: finding your own
   * repository where you left it is the normal case, not a warning.
   */
  private async findForeignRepositories(destination: BackupDestination): Promise<string[]> {
    if (destination.kind !== 'local') return [];
    const mine = await this.getMachineId();
    const candidates = await this.discoverLocalMachineIds(destination.path);
    return candidates.filter((candidate) => candidate !== mine);
  }

  /**
   * Story 49.4 (AC9, Task 5.4): machine-id candidates under a LOCAL destination —
   * the directory names below `<path>/hammoc/`. A read-only listing, no remote round-trip;
   * S3 candidates are entered manually (bucket-console procedure documented in MANUAL).
   */
  async discoverLocalMachineIds(destinationPath: string): Promise<string[]> {
    try {
      const entries = await fs.readdir(path.join(destinationPath, 'hammoc'), {
        withFileTypes: true,
      });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      return []; // absent directory = no candidates, not an error
    }
  }

  // ── credentials ──

  async readCredentials(): Promise<BackupCredentialsFile> {
    const stored = await this.readJson<BackupCredentialsFile>(this.getCredentialsPath());
    return stored ?? {};
  }

  private writeCredentials(patch: Partial<BackupCredentialsFile>): Promise<BackupCredentialsFile> {
    return this.withWriteLock(async () => {
      const current = await this.readCredentials();
      const merged = applyPatch(current, patch);
      await this.writeJson(this.getCredentialsPath(), merged);
      return merged;
    });
  }

  // ── projection ──

  /**
   * The ONLY conversion from persisted state to a response body. Controllers never serialise
   * the raw objects — the `toSummary` idiom from `accountStorageService`, for the same reason:
   * a projection that exists in one place cannot leak a secret in another.
   */
  private toSummary(settings: BackupSettingsFile, credentials: BackupCredentialsFile): BackupSettingsSummary {
    return {
      ...(settings.destination ? { destination: settings.destination } : {}),
      machineId: settings.machineId,
      ...(settings.destination
        ? { repositoryPath: buildRepositoryPath(settings.destination, settings.machineId) }
        : {}),
      hasCredentials: hasRequiredCredentials(settings.destination, credentials),
      passwordAcknowledged: settings.passwordAcknowledged === true,
      ...(typeof settings.lastVerifiedAt === 'number' ? { lastVerifiedAt: settings.lastVerifiedAt } : {}),
      enabled: settings.enabled === true,
      ...(settings.manualResticPath ? { manualResticPath: settings.manualResticPath } : {}),
      // Both 49.2 fields are non-secret by construction — a boolean and a map of entry names
      // to include/ignore — so they ride the summary projection unfiltered. Defaults are
      // applied here rather than at each read site so a 49.1-era file behaves as if it had
      // always carried them.
      includeFileHistory: settings.includeFileHistory === true,
      classificationDecisions: normalizeDecisions(settings.classificationDecisions),
      // Story 49.3: same treatment — defaults live here so a pre-49.3 file behaves as if it
      // had always carried the field. The notified flag stays out (see BackupSettingsFile).
      schedule: {
        interval: settings.schedule?.interval ?? 'manual',
        ...(typeof settings.schedule?.lastSuccessAt === 'number'
          ? { lastSuccessAt: settings.schedule.lastSuccessAt }
          : {}),
        consecutiveFailures: settings.schedule?.consecutiveFailures ?? 0,
      },
      // Story 49.5: the alert record rides whole (no secrets by construction — ids, counts,
      // timestamps, a flag), and the thresholds ride as EFFECTIVE values so the banner and
      // the detector can never disagree about what the numbers were.
      ...(settings.lossAlert ? { lossAlert: settings.lossAlert } : {}),
      // RU-13.4 v2 #12: timestamps only — what failed stays in the server log.
      ...(settings.lossDetectionFailure ? { lossDetectionFailure: settings.lossDetectionFailure } : {}),
      lossThresholds: resolveLossThresholds(settings.lossThresholds),
      // Story 49.6: persisted measurements ride whole (no secrets by construction — sizes,
      // counts, timestamps); the growth line is DERIVED here, never stored. Absent until the
      // first measurement so the screen renders guidance, not zeros.
      ...(settings.capacity ? { capacity: this.toCapacityState(settings.capacity) } : {}),
      capacityThresholds: resolveCapacityThresholds(settings.capacityThresholds),
    };
  }

  /** Persisted capacity ledger → summary shape, growth included (Story 49.6 AC1). */
  private toCapacityState(capacity: NonNullable<BackupSettingsFile['capacity']>): BackupCapacityState {
    const history = capacity.history ?? [];
    const monthlyGrowthBytes = computeMonthlyGrowthBytes(history);
    return {
      ...(capacity.last ? { last: capacity.last } : {}),
      history,
      ...(monthlyGrowthBytes !== undefined ? { monthlyGrowthBytes } : {}),
    };
  }

  async getSummary(): Promise<BackupSettingsSummary> {
    const [settings, credentials] = await Promise.all([this.ensureSettings(), this.readCredentials()]);
    return this.toSummary(settings, credentials);
  }

  /**
   * A round's start: the summary its gates judge and the {@link BackupRoundKey} it runs on,
   * from ONE read of both files — so the readiness the gates saw and the repository the round
   * opens cannot come from two different moments. `key` is absent without a destination.
   */
  async readRoundStart(): Promise<{ summary: BackupSettingsSummary; key?: BackupRoundKey }> {
    const [settings, credentials] = await Promise.all([this.ensureSettings(), this.readCredentials()]);
    return {
      summary: this.toSummary(settings, credentials),
      ...(settings.destination
        ? { key: { destination: settings.destination, machineId: settings.machineId, credentials: { ...credentials } } }
        : {}),
    };
  }

  // ── public mutations ──

  /**
   * Persist a destination (and any credentials that came with it).
   *
   * Returns the generated repository password **only on the round that mints it** — that is
   * the single one-time reveal AC3 describes. Re-saving the same destination, or saving a new
   * one when a password already exists, returns nothing; re-reveal goes through
   * {@link revealPassword} alone.
   *
   * ## ISSUE-135: do not mint a second identity next to an existing repository
   *
   * The epic's founding scenario is a wiped home. That wipe takes `backup.json` with it, so
   * the reinstalled Hammoc mints a *fresh* machine id — and the obvious next move, re-entering
   * the same destination, then creates an empty repository beside the old one under a name
   * nobody will look for. Backups resume, every check is green, and the history the owner
   * actually wants is stranded one directory over until the day they try to restore.
   *
   * So on the round that would create a brand-new identity (no repository password yet) at a
   * **local** destination that already holds repositories not belonging to this machine, this
   * method persists **nothing** and hands the candidate ids back. The owner decides: adopt one
   * via {@link adoptReconnected} (the reconnect path), or say explicitly that a new repository
   * is what they meant (`confirmNewIdentity`). The judgment stays with the owner precisely
   * because auto-adoption would put two PCs on one repository — the thing hard constraint 2
   * forbids. S3 destinations cannot be listed without a round-trip, so they never prompt.
   */
  async setDestination(
    destination: BackupDestination,
    credentials?: BackupDestinationSecrets,
    options?: { confirmNewIdentity?: boolean },
  ): Promise<{
    summary: BackupSettingsSummary;
    generatedPassword?: string;
    existingMachineIds?: string[];
  }> {
    const existingCredentials = await this.readCredentials();

    if (!existingCredentials.repositoryPassword && options?.confirmNewIdentity !== true) {
      const foreign = await this.findForeignRepositories(destination);
      if (foreign.length > 0) {
        // Nothing written — a prompt, not a failure. The caller re-sends with confirmation or
        // walks the owner to the reconnect form instead.
        return { summary: await this.getSummary(), existingMachineIds: foreign };
      }
    }

    let generatedPassword: string | undefined;
    const credentialPatch: Partial<BackupCredentialsFile> = {
      ...credentials,
      ...secretsUnusedBy(destination.kind),
    };
    if (!existingCredentials.repositoryPassword) {
      generatedPassword = randomBytes(PASSWORD_BYTES).toString('base64url');
      credentialPatch.repositoryPassword = generatedPassword;
    }

    const nextCredentials = await this.writeCredentials(credentialPatch);
    // A new destination invalidates the previous round-trip: the repository the old timestamp
    // vouched for is not the one now configured.
    const settings = await this.writeSettings((current) => ({
      destination,
      lastVerifiedAt: null as unknown as undefined,
      ...withStampedRepository(current),
      ...withScheduleFor(current, destination, current.machineId),
      // An acknowledgement vouches for one password. A freshly minted one — e.g. the secret
      // file is gone while backup.json survived, which is exactly what 49.2's per-file
      // exclusion leaves behind after a restore — must pass the AC3 gate again.
      ...(generatedPassword ? { passwordAcknowledged: false } : {}),
    }));

    return {
      summary: this.toSummary(settings, nextCredentials),
      ...(generatedPassword ? { generatedPassword } : {}),
    };
  }

  /** Reveal the repository password on explicit request (AC3 re-reveal path). */
  async revealPassword(): Promise<string | undefined> {
    const credentials = await this.readCredentials();
    return credentials.repositoryPassword;
  }

  /** The owner confirmed storing the password elsewhere — this is what opens the AC3 gate. */
  async acknowledgePassword(): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings({ passwordAcknowledged: true });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * Toggle the backup feature.
   *
   * Enabling is refused unless the gate is open and every readiness axis holds. This is
   * enforced **here**, not only in the UI: hard constraint 6 (losing the password is total
   * loss) cannot rest on a screen remembering to disable a switch.
   */
  async setEnabled(enabled: boolean, binary: BackupBinaryStatus): Promise<BackupSettingsSummary> {
    if (!enabled) {
      const settings = await this.writeSettings({ enabled: false });
      return this.toSummary(settings, await this.readCredentials());
    }
    const summary = await this.getSummary();
    if (!isBackupReady(summary, binary)) return summary; // refused — caller reads the axes back off the summary
    const settings = await this.writeSettings({ enabled: true });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * RU-13.4 v2 #29 (owner answer Q51 ⓑ): disconnect — the opposite of saving a destination.
   * The destination, its verification stamp and every stored secret go, backups switch off, and
   * this machine takes a NEW machine id. Nothing in the repository is touched (no restic call):
   * its snapshots stay where they are, reachable through "reconnect to an existing backup" with
   * the repository password and machine id the owner stored.
   *
   * A new machine id is what makes the state afterwards "this PC connecting for the first
   * time". Keeping the old id while the password goes would point the next save of the same
   * destination at the old repository (`<destination>/hammoc/<id>`) with a freshly minted
   * password, and every check there would end in `credentials-rejected` — with no way out for
   * S3 or NAS (the new-identity prompt, ISSUE-135, is local-only and filters out its own id).
   * With a new id, the old repository reads as someone else's: a local folder gets the ISSUE-135
   * prompt, and S3 / NAS start a new repository beside it.
   *
   * Kept, as on a destination change: the cadence, classification decisions, thresholds, the
   * failure streak, the alert records, the capacity ledger and the repositories seen before
   * (#16 — the one the stamp vouched for is added). The last success goes: it vouched for the
   * old repository (#25). A round already running keeps the {@link BackupRoundKey} it read at
   * its start and finishes on it; its success is not credited, because no repository is
   * configured any more ({@link recordRunOutcome}).
   *
   * Secrets are erased first: a failure between the two writes then leaves the destination
   * configured (and the disconnect action on screen) rather than a destination-less state
   * whose secrets no action can reach.
   */
  async disconnectDestination(): Promise<BackupSettingsSummary> {
    return this.withWriteLock(async () => {
      const current = (await this.readSettingsFile()) ?? (await this.mintSettings());
      const credentials: BackupCredentialsFile = {};
      await this.writeJson(this.getCredentialsPath(), credentials);
      const erase = null as unknown as undefined;
      const { lastSuccessAt: _vouchedForTheOldRepository, ...schedule } = current.schedule ?? {};
      const settings = applyPatch(current, {
        destination: erase,
        lastVerifiedAt: erase,
        enabled: false,
        passwordAcknowledged: false,
        machineId: randomUUID(),
        ...withStampedRepository(current),
        ...(current.schedule ? { schedule } : {}),
      });
      await this.writeJson(this.getSettingsPath(), settings);
      this.cachedMachineId = settings.machineId;
      log.info('Backup destination disconnected — new machine identity established');
      return this.toSummary(settings, credentials);
    });
  }

  /**
   * Story 49.2 (AC1): opt `~/.claude/file-history` in or out.
   *
   * A plain preference with no gate — the directory holds prior file revisions whose
   * authoritative copy is in git, so including it is a cost/redundancy call the owner makes,
   * not a safety one.
   */
  async setIncludeFileHistory(include: boolean): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings({ includeFileHistory: include });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * Story 49.2 (AC2c): record — or withdraw — the owner's decision about one unclassified
   * top-level entry.
   *
   * Refusals are values, not exceptions (graceful shape), and there are two of them. Both are
   * enforced **here** rather than only in the controller, for the reason 49.1 gave when it put
   * the enable-gate in this service: a safety property that lives in a request handler is a
   * safety property one new caller away from being gone.
   *
   *  - `invalid-name` — anything that is not a single top-level entry name.
   *  - `protected-entry` — a name the exclusion or redaction constants already own. If an
   *    owner decision could overturn those constants, hard constraint 4 would have become a
   *    settings toggle, which is exactly what AC2 says it must not be.
   *
   * `decision: null` withdraws, returning the entry to unclassified — so it is left out again
   * and shows up in the report again. That is the correct meaning of "I take it back".
   */
  async setClassificationDecision(
    scope: BackupPlanScope,
    name: string,
    decision: BackupClassificationDecision | null,
  ): Promise<{ summary: BackupSettingsSummary; rejected?: BackupTargetsRejection }> {
    const verdict = assertClassifiableName(scope, name);
    if (!verdict.ok) {
      return { summary: await this.getSummary(), rejected: verdict.reason };
    }

    const settings = await this.writeSettings((current) => {
      const decisions = normalizeDecisions(current.classificationDecisions);
      if (decision === null) delete decisions[scope][name];
      else decisions[scope][name] = decision;
      return { classificationDecisions: decisions };
    });
    return { summary: this.toSummary(settings, await this.readCredentials()) };
  }

  async setManualResticPath(manualPath: string | null): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings({
      manualResticPath: (manualPath && manualPath.length > 0 ? manualPath : null) as unknown as undefined,
    });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * Story 49.3 (AC1): persist the backup cadence.
   *
   * Out-of-enum values never reach here — the controller's zod schema answers 400, the same
   * line 49.2 drew for the `enabled` boolean (a malformed body is a format error, not a
   * graceful-shape refusal). Changing the interval touches neither `lastSuccessAt` nor the
   * failure counter: a cadence change is no reason to erase failure history.
   */
  async setScheduleInterval(interval: BackupScheduleInterval): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings((current) => ({
      schedule: { ...(current.schedule ?? {}), interval },
    }));
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * Story 49.3 (AC3/AC5): fold one finished round into the schedule ledger, atomically.
   *
   * This method is ledger + facts ONLY — the notification decision belongs to the
   * scheduler's subscriber, and this service never imports `notificationService` (the
   * reference-direction rule at the top of the file: settings is a leaf).
   *
   * The runner calls it for `succeeded`/`partial` (both wrote a snapshot — exit code 3 means
   * "written, but some sources were unreadable", and the cycle's question is "did a new
   * restorable point appear") and for `failed`. `cancelled` never reaches here: counting it
   * would turn three owner cancellations into a false alarm, resetting on it would let a
   * cancellation erase a real failure streak.
   *
   * `repository` names the destination and machine id the round wrote to. A round outlives the
   * settings it started with — the owner may save another destination while it runs — and the
   * last success vouches for one repository (RU-13.4 v2 #25), so a success on a repository that
   * is no longer configured leaves `lastSuccessAt` alone; the streak still resets, because the
   * backup did happen on this machine. Absent = the configured one (the test-fixture shorthand).
   */
  async recordRunOutcome(
    outcome: 'success' | 'failure',
    repository?: { destination: BackupDestination; machineId: string },
  ): Promise<BackupRunOutcomeRecord> {
    let record: BackupRunOutcomeRecord = { consecutiveFailures: 0, crossedThreshold: false, recovered: false };
    await this.writeSettings((current) => {
      const schedule = current.schedule ?? {};
      const previousFailures = schedule.consecutiveFailures ?? 0;
      const previouslyNotified = schedule.failureStreakNotified === true;

      if (outcome === 'success') {
        record = { consecutiveFailures: 0, crossedThreshold: false, recovered: previouslyNotified };
        const onConfigured =
          !repository ||
          (current.destination !== undefined &&
            repositoryKey(current.destination, current.machineId) ===
              repositoryKey(repository.destination, repository.machineId));
        return {
          schedule: {
            ...schedule,
            ...(onConfigured ? { lastSuccessAt: Date.now() } : {}),
            consecutiveFailures: 0,
            failureStreakNotified: false,
          },
        };
      }

      const consecutiveFailures = previousFailures + 1;
      // True exactly on the round that reaches the threshold with the flag still down — later
      // failures in the same streak keep the flag up, so re-notification cannot happen.
      const crossedThreshold = consecutiveFailures >= FAILURE_STREAK_THRESHOLD && !previouslyNotified;
      record = { consecutiveFailures, crossedThreshold, recovered: false };
      return {
        schedule: {
          ...schedule,
          consecutiveFailures,
          failureStreakNotified: previouslyNotified || crossedThreshold,
        },
      };
    });
    return record;
  }

  /**
   * Story 49.5 (Task 5.1/4.4): persist a mass-loss alert through the existing single write
   * path (atomicity + permission narrowing included). The caller has already decided this
   * interval deserves recording — this method only answers whether the SAME interval is
   * already on file (acknowledged or not), in which case nothing is written and the caller
   * must not re-notify (AC5's repetition suppression). A new interval replaces the record.
   */
  async recordLossAlert(alert: BackupLossAlert): Promise<{ recorded: boolean }> {
    let recorded = false;
    await this.writeSettings((current) => {
      const existing = current.lossAlert;
      if (existing && existing.fromId === alert.fromId && existing.toId === alert.toId) return null;
      recorded = true;
      return { lossAlert: alert };
    });
    return { recorded };
  }

  /**
   * Story 49.5 (AC5, Task 5.2): the owner confirmed a "known deletion".
   *
   * Idempotent, and interval-checked: an acknowledgement naming a STALE interval is ignored
   * (`ignored: true`) so a banner racing a newer alert cannot silence it. The record itself
   * survives with `acknowledged: true` — deleting it would delete the evidence the
   * same-interval re-notification suppression judges by (see BackupSettingsFile.lossAlert).
   */
  async acknowledgeLossAlert(
    fromId: string,
    toId: string,
  ): Promise<{ summary: BackupSettingsSummary; ignored?: true }> {
    let ignored = false;
    await this.writeSettings((current) => {
      const alert = current.lossAlert;
      if (!alert || alert.fromId !== fromId || alert.toId !== toId) {
        ignored = true;
        return null;
      }
      return alert.acknowledged ? null : { lossAlert: { ...alert, acknowledged: true } };
    });
    return { summary: await this.getSummary(), ...(ignored ? { ignored: true as const } : {}) };
  }

  /**
   * Story 49.6 (Task 3.3): fold one size measurement into the capacity ledger — `last`
   * replaced, history appended and capped at {@link CAPACITY_HISTORY_CAP} (oldest out
   * first). Goes through the existing single write path (atomicity + permission narrowing).
   */
  async recordCapacityMeasurement(
    measurement: BackupCapacityMeasurement,
  ): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings((current) => ({
      capacity: {
        last: measurement,
        history: [...(current.capacity?.history ?? []), measurement].slice(-CAPACITY_HISTORY_CAP),
      },
    }));
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * Story 49.6 (AC2): set or clear the capacity threshold. `null` removes the key entirely —
   * unset IS the default (no card), so clearing must not leave a zero behind.
   */
  async setCapacityThreshold(warnBytes: number | null): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings({
      capacityThresholds: (warnBytes === null
        ? null
        : { warnBytes }) as unknown as BackupCapacityThresholds | undefined,
    });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * Record a successful connection round-trip (AC6).
   *
   * `verified` names the destination the round-trip actually reached. A round-trip outlives
   * the request that started it, so by the time it answers the owner may have saved another
   * destination; its verdict is then about a repository that is no longer configured and is
   * dropped (RU-13.4 v2 #11). Absent = no check (the test-fixture shorthand).
   */
  async markVerified(at = Date.now(), verified?: BackupDestination): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings((current) => {
      if (verified && !sameDestination(current.destination, verified)) return null;
      // A verified round-trip reached (or just created) the repository — remember that it
      // lives here (RU-13.4 v2 #16).
      return {
        lastVerifiedAt: at,
        ...(current.destination
          ? {
              confirmedRepositories: withRepository(
                current.confirmedRepositories,
                repositoryKey(current.destination, current.machineId),
              ),
            }
          : {}),
      };
    });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * RU-13.4 v2 #16: has a repository been seen at `destination` before? Then its absence now
   * means the disk or share is not there, and nothing may be created in its place.
   *
   * A verification stamp on the configured destination counts too: it was written by a
   * round-trip that reached the repository, before this record existed (the upgrade path —
   * the stamp is cleared on every destination change, so it only ever vouches for this one).
   */
  async hasConfirmedRepository(destination: BackupDestination): Promise<boolean> {
    const current = await this.ensureSettings();
    if (current.confirmedRepositories?.includes(repositoryKey(destination, current.machineId))) {
      return true;
    }
    return sameDestination(current.destination, destination) && typeof current.lastVerifiedAt === 'number';
  }

  /**
   * RU-13.4 v2 #1: put a snapshot's `backup.json` back — only the fields
   * {@link RESTORED_SETTINGS_FIELDS} marks `snapshot`, each replaced exactly (a field the
   * snapshot lacked is cleared to its default), plus the schedule's interval. Everything else
   * keeps its live value.
   */
  async applyRestoredSettings(restored: Record<string, unknown>): Promise<BackupSettingsSummary> {
    const settings = await this.writeSettings((current) => {
      const patch: Record<string, unknown> = {};
      for (const [key, source] of Object.entries(RESTORED_SETTINGS_FIELDS)) {
        if (source === 'snapshot') patch[key] = restored[key] ?? null;
      }
      const restoredInterval = (restored.schedule as { interval?: unknown } | undefined)?.interval;
      const { interval: _liveInterval, ...ledger } = current.schedule ?? {};
      patch.schedule = {
        ...ledger,
        // A pre-49.3 snapshot carries no interval — the default, manual, is what it meant.
        ...((BACKUP_SCHEDULE_INTERVALS as readonly unknown[]).includes(restoredInterval)
          ? { interval: restoredInterval as BackupScheduleInterval }
          : {}),
      };
      return patch as Partial<BackupSettingsFile>;
    });
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * RU-13.4 v2 #12: a mass-loss pass could not judge its backup. Returns `first: true` when
   * no failing stretch is open — the one that tells the owner; later failures in the same
   * stretch only move `lastAt` (the failure-streak rule: one message per streak). `since`
   * keeps the oldest unchecked backup the owner has not dismissed.
   */
  async recordLossDetectionFailure(at: number): Promise<{ first: boolean }> {
    let first = false;
    await this.writeSettings((current) => {
      const open = current.lossDetectionFailure;
      first = !open || typeof open.judgedAt === 'number';
      return { lossDetectionFailure: { since: open?.since ?? at, lastAt: at } };
    });
    return { first };
  }

  /**
   * RU-13.4 v2 #12: a mass-loss pass judged its backup. The failing stretch is over, so the
   * next failure tells the owner again; the record stays, because this pass judged only its
   * own pair, never the stretch that failed.
   */
  async markLossDetectionJudged(at: number): Promise<void> {
    await this.writeSettings((current) => {
      const open = current.lossDetectionFailure;
      return open && typeof open.judgedAt !== 'number'
        ? { lossDetectionFailure: { ...open, judgedAt: at } }
        : null;
    });
  }

  /**
   * RU-13.4 v2 #12: the owner saw the "check did not run" notice and dismisses it. Named by
   * `since` so a dismissal aimed at a stale notice cannot erase a newer one (`ignored`).
   */
  async dismissLossDetectionFailure(
    since: number,
  ): Promise<{ summary: BackupSettingsSummary; ignored?: true }> {
    let ignored = false;
    await this.writeSettings((current) => {
      if (current.lossDetectionFailure?.since !== since) {
        ignored = true;
        return null;
      }
      return { lossDetectionFailure: null as unknown as undefined };
    });
    return { summary: await this.getSummary(), ...(ignored ? { ignored: true as const } : {}) };
  }

  /**
   * Clear the verification stamp after a failed round-trip, so readiness follows reality —
   * the reality of `verified`, under the same rule as {@link markVerified}.
   */
  async clearVerified(verified?: BackupDestination): Promise<BackupSettingsSummary> {
    // With no destination configured there is no other destination's stamp to protect.
    const settings = await this.writeSettings((current) =>
      verified && current.destination && !sameDestination(current.destination, verified)
        ? null
        : { lastVerifiedAt: null as unknown as undefined, ...withStampedRepository(current) },
    );
    return this.toSummary(settings, await this.readCredentials());
  }

  /**
   * RU-13.5 v2 verify11 #18: a connection judgment still under way.
   *
   * "No verification stamp" has two meanings the file cannot tell apart: a round-trip FAILED
   * (readiness follows reality — the scheduler counts that refusal, RU-13.4 v2 #13), or one
   * has not ANSWERED yet — a destination save clears the stamp and verifies right after, a
   * round-trip that takes tens of seconds against a NAS or S3. Only the process knows the
   * second, so it is memory-only: a restart that cut a round-trip short leaves a plain
   * unverified destination, which is then counted like any other.
   *
   * `work` is the span in which an unverified destination is "not judged yet" — the save's
   * clearing write through the verdict's write. Nested spans (the save around the
   * round-trip's own) are fine.
   */
  async whileVerifying<T>(work: () => Promise<T>): Promise<T> {
    this.verificationsInFlight += 1;
    this.verificationTransitions += 1;
    try {
      return await work();
    } finally {
      this.verificationsInFlight -= 1;
      this.verificationTransitions += 1;
    }
  }

  /**
   * Snapshot of {@link whileVerifying} activity. Two snapshots around a readiness read tell
   * whether that read could have seen a judgment in progress: one was in flight at the first,
   * or one began or ended between them (`transitions` moved).
   */
  verificationActivity(): { inFlight: number; transitions: number } {
    return { inFlight: this.verificationsInFlight, transitions: this.verificationTransitions };
  }

  /** Test seam: drop the cached machine id so a fresh home override is picked up. */
  resetCacheForTests(): void {
    this.cachedMachineId = null;
  }
}

export const backupSettingsService = new BackupSettingsService();
