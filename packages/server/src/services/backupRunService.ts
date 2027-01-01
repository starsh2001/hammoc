/**
 * Story 49.2: the backup runner — one round at a time, owned by the server.
 *
 * ## Why the server owns the state
 *
 * A backup takes tens of minutes and belongs to the machine, not to a browser tab. If progress
 * lived in the client, two open browsers would show two different numbers and a reload would
 * show none. So this service holds the state, `getState()` hands out a snapshot of it, and every
 * change is pushed to all sockets — the queue runner's shape, reused wholesale.
 *
 * It is **not persisted**, also like the queue: a server restart means the child process died,
 * so `idle` is the honest answer. One mark does outlive it (ISSUE-197): a backup round leaves
 * `~/.hammoc/backup-in-progress.json` while it runs, and the next boot starts a round again
 * when a restart or crash cut it — restic reuses what the cut round already recorded, so the
 * new round carries on rather than starting over. The two things that genuinely have to outlive the process are
 * elsewhere — the last-success timestamp is Story 49.3's, and the round's plan report lives
 * inside the snapshot itself, because 49.4 needs it for a snapshot the owner picks later rather
 * than for whichever round happened last.
 *
 * ## The lock covers preparation, not just execution
 *
 * The obvious lock — "is status `running`?" — is wrong here. `start()` does real work before
 * restic exists: readiness gate, redaction, and a snapshot listing that is a remote round-trip
 * (seconds on S3, up to the 60s cap). With a status-only lock that entire window is unlocked,
 * so a double-click, two browsers, or 49.3's scheduler racing a manual run would start **two**
 * backups — and since only one is tracked, the other could be neither cancelled nor watched.
 * Hence `preparing`, an internal flag taken synchronously on entry and released in `finally`.
 * It is deliberately not broadcast: a rejected start must leave the visible state untouched.
 */

import fs from 'node:fs/promises';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type {
  BackupPlanReport,
  BackupRestoreDetail,
  BackupRestoreGuidance,
  BackupRestoreRequest,
  BackupRestoreResponse,
  BackupRunFailureReason,
  BackupRunOperation,
  BackupRunProgress,
  BackupRunResponse,
  BackupRunState,
  BackupRunTrigger,
  BackupSettingsSummary,
  UserPreferences,
} from '@hammoc/shared';
import {
  buildBackupPlan,
  resolveStagingDir,
  serializePlanReport,
  CREDENTIAL_EXCLUSIONS,
  REDACTIONS,
  FILE_LIST_FILENAME,
  PLAN_REPORT_FILENAME,
  BACKUP_IN_PROGRESS_MARKER,
  type BackupPlan,
  type BackupRedactionJob,
} from '../utils/backupPlan.js';
import { buildRestoreGuidance } from '../utils/backupRestoreGuidance.js';
import { detectSecretsInValue } from '../utils/secretHeuristic.js';
import {
  backupSettingsService,
  isBackupReady,
  type BackupRoundKey,
  type BackupRunOutcomeRecord,
} from './backupSettingsService.js';
import {
  resticService,
  classifyResticFailure,
  summarizeStderr,
  toSnapshotInternalPath,
  type ResticSnapshot,
} from './resticService.js';
import type { ResticService } from './resticService.js';
import { projectService } from './projectService.js';
import { notificationService } from './notificationService.js';
import {
  getIO,
  getActiveStreamStartTimes,
  getActiveSessionCountsByProject,
  evictIdleResidentEnginesForRestore,
} from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';
import { relocationGate } from './projectRelocationGate.js';
import { codexHomeDir as resolveCodexHome } from '../utils/codexHome.js';
import { claudeConfigDir as resolveClaudeConfigDir } from '../utils/claudeConfigDir.js';

const log = createLogger('backupRunService');

/** The prefix of the credential-exclusion keys that live in the Codex home. */
const CODEX_HOME_PREFIX = '.codex/';
/** The prefix of the credential-exclusion keys that live in Claude's config folder. */
const CLAUDE_CONFIG_PREFIX = '.claude/';

/**
 * Minimum gap between progress broadcasts, in milliseconds.
 *
 * restic emits a `status` line roughly every 100ms even when its stdout is a pipe (measured on
 * 0.19.1), so an un-throttled relay would put ~600 socket frames per minute on every connected
 * browser for a bar that moves imperceptibly between them. 500ms is slow enough to make that
 * cost negligible and fast enough that the bar still reads as live.
 *
 * State transitions bypass this entirely — "started", "finished", "cancelled" are the frames
 * the owner is actually waiting for, and delaying one by half a second to save a frame would be
 * trading the thing that matters for the thing that does not.
 */
const PROGRESS_BROADCAST_INTERVAL_MS = 500;

/** Restic exit code meaning "snapshot written, but some sources were unreadable" (spike §0.5). */
const EXIT_PARTIAL = 3;

/** How a run was asked for, plus the first-backup acknowledgement. */
export interface BackupRunStartOptions {
  trigger?: BackupRunTrigger;
  /** The owner has seen the size/duration notice. Only consulted when the repository is empty. */
  acknowledgeFirstBackup?: boolean;
}

/** Injection seam. Everything here is replaced wholesale in tests — no real restic ever runs. */
export interface BackupRunServiceDeps {
  restic?: Pick<ResticService, 'backup' | 'listSnapshots' | 'getBinaryStatus'> &
    // Story 49.4: `restore` joins the seam, but as a PARTIAL member so every pre-49.4 test
    // stand-in (three methods) keeps compiling and its assertions stay byte-identical (AC10).
    Partial<Pick<ResticService, 'restore'>>;
  /** Push a state change to every connected browser. Absent in tests that do not assert it. */
  broadcast?: (state: BackupRunState) => void;
  notify?: typeof notificationService.notifyBackupResult;
  /** Story 49.4 (Task 4.5): restore-result notification. Defaults to the notification service. */
  notifyRestore?: typeof notificationService.notifyRestoreResult;
  /** Story 49.3: schedule-ledger write. Defaults to the settings service. */
  recordOutcome?: typeof backupSettingsService.recordRunOutcome;
  /** Home directory the plan roots derive from. Tests point this at a fixture. */
  homeDir?: () => string;
  /** The Codex home (rollouts, `auth.json`). Default: `<homeDir>/.codex` when `homeDir` is
   *  injected (fixture isolation), else CODEX_HOME / ~/.codex — the home Codex itself uses
   *  (RU-09.1.2 v2 #54). */
  codexHomeDir?: () => string;
  /** Claude's config folder (conversation records, file history, `.credentials.json`). Default:
   *  `<homeDir>/.claude` when `homeDir` is injected (fixture isolation), else CLAUDE_CONFIG_DIR /
   *  ~/.claude — the folder the engine itself uses (RU-09.1.2 v2 #55). */
  claudeConfigDir?: () => string;
  /** Registered project roots. Defaults to the existing project scan — never a new scan. */
  listProjectRoots?: () => Promise<string[]>;
  // ── Story 49.4 (AC6): the in-place write guards, all existing mechanisms, injected so unit
  // tests exercise the refusals without a socket layer. ──
  /** Running streams (sessionId → startedAt). Defaults to the websocket ledger. */
  getActiveStreams?: () => Map<string, number>;
  /** Running-session counts by project, for the refusal detail. */
  getActiveCountsByProject?: () => Map<string, number>;
  /** Evict idle resident engines; `skipped` = engines still generating (refusal input). */
  recycleIdleEngines?: () => Promise<{ recycled: string[]; skipped: string[] }>;
  /** THE same-machine judgment (Task 5.1). Defaults to the settings service's. */
  isSameMachineSnapshot?: (snapshot: { hostname?: string; paths?: string[] }) => Promise<boolean>;
  /**
   * Hand the restored preferences back through the settings save path (RU-13.4 v2 #7).
   * Defaults to `applyPreferencesPatch` — the locked atomic write plus every after-step a
   * preferences change triggers (notification reload, multi-device broadcast).
   */
  applyRestoredPreferences?: (patch: Record<string, unknown>) => Promise<void>;
  /** Drop the transcript parse caches after an in-place restore rewrote transcripts (#9). */
  invalidateSessionCaches?: () => Promise<void>;
  /** Take the owner's choices from a restored `backup.json` (#1). Defaults to the settings service. */
  applyRestoredBackupSettings?: (restored: Record<string, unknown>) => Promise<unknown>;
}

/** The backup feature's own settings file in `~/.hammoc` — restored through staging (#1). */
const BACKUP_SETTINGS_FILENAME = 'backup.json';

/** The redacted files a snapshot carries — each one's copy-back goes through its owner's writer. */
type RedactionName = (typeof REDACTIONS)[number]['name'];

/**
 * Did this restore round restore `filePath`? Either it is one of the restored paths or it
 * lies under one. Post-processing reads staging files only on this answer (RU-13.4 v2 #5):
 * the staging folder has fixed names, so a copy left behind by a cancelled restore or a
 * crashed backup would otherwise be taken for this round's.
 */
function restoredThisRound(filePath: string, restorePaths: readonly string[]): boolean {
  const key = restorePathKey(filePath);
  return restorePaths.some((restored) => {
    const root = restorePathKey(restored);
    return key === root || key.startsWith(root + path.sep);
  });
}

/**
 * Preference keys an in-place restore leaves at their live value (RU-13.4 v2 #24). They are
 * the notification channels — where alerts go is this machine's link to outside services,
 * not an owner taste worth bringing back. An older snapshot's copy would switch Telegram and
 * web push off (or point them at a stale chat / address) and silence every alert from the
 * restore's own result notice onwards. The snapshot still carries them (only the token is
 * redacted), so a folder-mode restore still shows the old values. Each key is kept whole:
 * mixing a live `enabled` with a snapshot `chatId` or `notifyBackup` recreates the breakage.
 */
const LIVE_KEPT_PREFERENCE_KEYS = ['telegram', 'webPush'] as const satisfies readonly (keyof UserPreferences)[];

/** `restored` with {@link LIVE_KEPT_PREFERENCE_KEYS} set to the live value (absent live → absent). */
function keepLivePreferenceKeys(
  restored: Record<string, unknown>,
  live: Record<string, unknown> | null,
): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...restored };
  for (const key of LIVE_KEPT_PREFERENCE_KEYS) {
    if (live && key in live) kept[key] = live[key];
    else delete kept[key];
  }
  return kept;
}

/** A patch that turns the live object into `restored` exactly — live-only keys are cleared. */
function replacementPatch(
  restored: Record<string, unknown>,
  live: Record<string, unknown> | null,
): Record<string, unknown> {
  const patch: Record<string, unknown> = { ...restored };
  for (const key of Object.keys(live ?? {})) {
    if (!(key in restored)) patch[key] = null;
  }
  return patch;
}

/** What {@link BackupRunService.prepareRound} hands back: a round ready to run, or a redaction block. */
type PreparedRound =
  | { kind: 'blocked'; report: BackupPlanReport; stagedCopies: string[] }
  | {
      kind: 'ready';
      plan: BackupPlan;
      report: BackupPlanReport;
      reportPath: string;
      fileListPath: string;
      stagedCopies: string[];
    };

/** Every file a backup round can write into `staging` — the cleanup list when preparation threw. */
function roundArtifactPaths(staging: string): string[] {
  return [
    ...REDACTIONS.map((redaction) => path.join(staging, redaction.name)),
    path.join(staging, PLAN_REPORT_FILENAME),
    path.join(staging, FILE_LIST_FILENAME),
  ];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Story 49.3: what a round-finished subscriber receives — a defensive state copy plus the
 * ledger record for that same round. The record travels IN the payload on purpose: a
 * subscriber that re-read the summary instead would race the next round's ledger write.
 * `outcome` is absent on `cancelled` (nothing was recorded — see recordRunOutcome).
 *
 * `repository` is the round's key on a backup round that wrote a snapshot (`succeeded` /
 * `partial`): where that snapshot lives, and the credentials that open it. A subscriber that
 * reads the snapshot back takes it from here, never from the settings — the owner may have
 * saved another destination since the round started (RU-13.4 v2 verify16). It holds secrets,
 * which is why it travels beside the state (broadcast to browsers) and never inside it.
 */
export type BackupRoundFinishedListener = (
  state: BackupRunState,
  outcome?: BackupRunOutcomeRecord,
  repository?: BackupRoundKey,
) => void;

/**
 * Which failures are worth retrying — the full enum, no gaps.
 *
 * Filled exhaustively on purpose: a missing key here becomes an empty line on the screen and in
 * the Telegram body, and "the notification said nothing" is a worse bug than a wrong word.
 *
 * `repo-locked` is `false` for a reason that is not obvious: retrying *would* often work, but
 * Hammoc must never run `unlock` (hard constraint 1), and a silently-retrying loop against a
 * lock nobody removes runs forever. Marking it non-retryable is what forces the screen to tell
 * the owner to go release it at the destination.
 */
const RETRYABLE_BY_REASON: Record<BackupRunFailureReason, boolean> = {
  network: true,
  unknown: true,
  'credentials-rejected': false,
  // Story BS-50: only signing in again fixes it.
  'gdrive-signed-out': false,
  'bucket-missing': false,
  'permission-denied': false,
  'repo-locked': false,
  'redaction-leak': false,
  // Both of these are blocked earlier by the readiness gate, so reaching them means the binary
  // vanished mid-run. Kept in the table anyway — see the note above about empty lines.
  'binary-missing': false,
  'version-unsupported': false,
  // Story BS-23: same class — the readiness gate blocks it first; reaching it means the
  // managed connector file vanished mid-run.
  'connector-missing': false,
  // Story BS-23 host-key pin: a different server answering does not become the right one by
  // asking again — the owner decides (re-confirm, or go find the impostor).
  'host-key-mismatch': false,
  // RU-13.4 v2 #16: the disk or share comes back once reconnected — then trying again works.
  'repository-missing': true,
};

const EMPTY_REPORT: BackupPlanReport = { unclassified: [], ignored: [] };

/** Delete a path if it is there. Cleanup must never be the reason a round reports failure. */
async function removeQuietly(filePath: string): Promise<void> {
  try {
    await fs.rm(filePath, { force: true });
  } catch (err) {
    log.warn(`could not remove ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Delete a dot-path from a parsed JSON object, pruning nothing else. */
function deleteAtDotPath(root: unknown, dotPath: string): void {
  const segments = dotPath.split('.');
  let cursor = root;
  for (const segment of segments.slice(0, -1)) {
    if (!cursor || typeof cursor !== 'object') return;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (cursor && typeof cursor === 'object') {
    delete (cursor as Record<string, unknown>)[segments[segments.length - 1]];
  }
}

/**
 * Every dot-path whose string value still contains `needle`.
 *
 * Used only after the exact-value check has already said "this secret survived" — this answers
 * the follow-up question of *where*, which is the part the owner can act on. Returns paths, never
 * values: this list travels into run state, the socket, and the plan report inside the snapshot.
 */
function findValueLocations(root: unknown, needle: string): string[] {
  const found: string[] = [];
  const walk = (value: unknown, trail: string[]): void => {
    if (typeof value === 'string') {
      if (value.includes(needle)) found.push(trail.join('.'));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, [...trail, String(index)]));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        walk(child, [...trail, key]);
      }
    }
  };
  walk(root, []);
  return found;
}

/**
 * Write a dot-path's value, creating intermediate objects. Story 49.4 Task 7.1: reinjecting
 * the LIVE redaction-field value into the restored copy before it takes the original's place.
 */
function setAtDotPath(root: unknown, dotPath: string, value: unknown): void {
  if (!root || typeof root !== 'object') return;
  const segments = dotPath.split('.');
  let cursor = root as Record<string, unknown>;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (!next || typeof next !== 'object') {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

/** Case/separator-folded key for matching a requested include path against `paths[]`. */
function restorePathKey(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * `C:\Users\x` → `['C', 'Users', 'x']` — the folder-mode layout segments. Deliberately the
 * SAME shape restic itself produces for a full-tree restore (drive letter as first segment),
 * so a folder extraction looks identical whichever tool made it; the difference is that WE
 * mkdir the ancestors as plain directories instead of letting restic restore the real
 * `C:\Users` ACLs onto them (spike 49.4 §0.2 — that form both fails the round and leaves
 * undeletable directories).
 */
function folderModeSegments(absolutePath: string): string[] {
  return toSnapshotInternalPath(absolutePath).split('/').filter(Boolean);
}

/** Read a dot-path's value, for the exact-value leak check. */
function readAtDotPath(root: unknown, dotPath: string): unknown {
  let cursor = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

class BackupRunService {
  private state: BackupRunState = { status: 'idle', report: EMPTY_REPORT };

  /**
   * Held from the first line of `start()` until the run is either underway or refused.
   * Not part of {@link BackupRunState} — see the file header.
   */
  private preparing = false;

  /**
   * Story 49.4 (AC6c): true while an in-place restore is being PREPARED — the window between
   * the active-stream check and the running state taking over as the judgment. Not broadcast,
   * same as `preparing`.
   */
  private preparingInPlaceRestore = false;

  private cancelController: AbortController | null = null;
  private lastBroadcastAt = 0;
  private progressTimer: NodeJS.Timeout | null = null;
  private roundListeners: BackupRoundFinishedListener[] = [];

  private readonly deps: BackupRunServiceDeps;

  constructor(deps: BackupRunServiceDeps = {}) {
    this.deps = deps;
  }

  // ── state ──

  /** A defensive copy: callers serialize this into responses and must not alias the live object. */
  getState(): BackupRunState {
    return JSON.parse(JSON.stringify(this.state)) as BackupRunState;
  }

  /** True while a round is underway *or* being prepared — the single lock (Task 5.3). */
  private isBusy(): boolean {
    return this.preparing || this.state.status === 'running' || this.state.status === 'cancelling';
  }

  /**
   * Story BS-35 (AC7): is a backup or restore running, preparation window included?
   * The project relocation refuses to start while one is — a restore rewrites the very
   * records a move rewrites, and a backup would snapshot them half-moved.
   */
  isRunningOrPreparing(): boolean {
    return this.isBusy();
  }

  /**
   * Story 49.3: subscribe to round endings.
   *
   * Fires on every terminal transition — `succeeded`/`partial`/`failed`/`cancelled` — and
   * that includes the pre-round (`withoutRound`) failures: a snapshot listing that could not
   * reach the destination is a failed *attempt*, the same judgment 49.2 applied to state and
   * notification. What never fires it is a refusal (busy, not-ready, first-backup ack):
   * a request that was turned away is not a round.
   *
   * Returns an unsubscribe function. Listener exceptions are caught and logged — a scheduler
   * bug must never turn a finished backup into a failure.
   */
  onRoundFinished(listener: BackupRoundFinishedListener): () => void {
    this.roundListeners.push(listener);
    return () => {
      this.roundListeners = this.roundListeners.filter((entry) => entry !== listener);
    };
  }

  /**
   * Push state to every connected browser.
   *
   * `io.emit` with no room, deliberately. A backup belongs to the machine and has no project to
   * scope it to, and every socket has already passed cookie-session auth at connect time — so
   * "all sockets" is exactly "all authenticated browsers". The usage poller's `rateLimit:update`
   * is the same shape for the same reason.
   *
   * Absent socket server (server boot, unit tests) is not an error — progress is a courtesy,
   * and the round's outcome is readable from `GET /api/backup/status` regardless.
   */
  private emit(state: BackupRunState): void {
    if (this.deps.broadcast) {
      this.deps.broadcast(state);
      return;
    }
    try {
      getIO().emit('backup:progress', state);
    } catch {
      // Socket.io not initialised — nothing to notify.
    }
  }

  private broadcast(immediate: boolean): void {
    const now = Date.now();
    if (immediate) {
      if (this.progressTimer) {
        clearTimeout(this.progressTimer);
        this.progressTimer = null;
      }
      this.lastBroadcastAt = now;
      this.emit(this.getState());
      return;
    }
    const elapsed = now - this.lastBroadcastAt;
    if (elapsed >= PROGRESS_BROADCAST_INTERVAL_MS) {
      this.lastBroadcastAt = now;
      this.emit(this.getState());
      return;
    }
    // Coalesce rather than drop: schedule one frame at the end of the window, so the last
    // progress line before a quiet stretch still reaches the screen.
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      this.lastBroadcastAt = Date.now();
      this.emit(this.getState());
    }, PROGRESS_BROADCAST_INTERVAL_MS - elapsed);
    this.progressTimer.unref?.();
  }

  // ── entry point ──

  /**
   * The one way a backup starts (Task 5.1).
   *
   * Story 49.3's scheduler calls this same method with `trigger: 'schedule'` — there is no
   * second path, so there is no second set of gates to keep in sync.
   *
   * Three ways it can decline without a run ever existing, and all three leave the broadcast
   * state exactly as it was. That matters: overwriting the previous round's result with
   * `failed` because *this* request was refused would erase a successful backup's record from
   * every open browser.
   */
  async start(options: BackupRunStartOptions = {}): Promise<BackupRunResponse> {
    // Synchronous, before the first await — this is what makes the lock a lock.
    if (this.isBusy()) return { started: false, run: this.getState() };
    // Story BS-35 (AC10): a relocation is moving folders and rewriting session records —
    // whatever the project, a snapshot now would capture them half-moved.
    if (relocationGate.isActive()) return { started: false, rejected: 'relocating', run: this.getState() };
    this.preparing = true;

    let started = false;
    try {
      // The round's key is read here, once, with the summary its gates judge: the first-backup
      // check, restic's write, the ledger's credit and the mass-loss pass all open this one
      // repository with these credentials, however the configured destination, keys or
      // identity change meanwhile (RU-13.4 v2 #25, verify16).
      const [{ summary, key }, binary] = await Promise.all([
        backupSettingsService.readRoundStart(),
        this.restic().getBinaryStatus(),
      ]);

      // Two axes, both required. `enabled` is the feature switch 49.1 built; `isBackupReady`
      // is re-checked because readiness can be lost after enabling — 49.1's QA made the toggle
      // independently switchable precisely because that happens.
      // Readiness requires a destination, so a ready summary always came with a key.
      if (!summary.enabled || !isBackupReady(summary, binary) || !key) {
        return { started: false, rejected: 'not-ready', run: this.getState() };
      }

      // The repository is the source of truth for "has this machine ever backed up", not a flag
      // in a settings file — a restored-but-empty settings file would lie, the repository cannot.
      // No options on purpose: the wrapper's default 60s cap must apply here, or an unreachable
      // destination keeps restic retrying while the preparation lock stays held — no start, no
      // cancel, no visible signal (QA REL-001).
      const listed = await this.restic().listSnapshots(key);
      if (!listed.ok) {
        // Not a refusal: we tried to run and could not reach the destination. That is a failed
        // attempt and belongs in the visible state.
        await this.finish({
          status: 'failed',
          withoutRound: { trigger: options.trigger ?? 'manual' },
          failure: {
            reason: listed.reason,
            retryable: RETRYABLE_BY_REASON[listed.reason],
            ...(listed.errorMessage ? { errorMessage: listed.errorMessage } : {}),
          },
        });
        await this.notifyResult();
        return { started: false, run: this.getState() };
      }

      const incremental = listed.snapshots.length > 0;
      if (!incremental && !options.acknowledgeFirstBackup) {
        return { started: false, requiresFirstBackupAck: true, run: this.getState() };
      }

      // Preparation writes to disk (staging copies, plan report, file list) and scans the
      // projects; any of it can throw — a full disk, a permission error. Such a throw is a
      // failed attempt like an unreachable destination, not a server error: it must reach the
      // visible state and the failure streak, or a scheduled backup fails silently every
      // cycle (RU-13.4 v2 #6).
      const trigger = options.trigger ?? 'manual';
      const staging = resolveStagingDir(this.homeDir());
      let prepared: PreparedRound;
      try {
        prepared = await this.prepareRound(summary, staging);
      } catch (err) {
        log.error(`backup preparation threw: ${err instanceof Error ? err.message : String(err)}`);
        // Whatever this attempt managed to write — every name it could have written, since
        // the throw may have come mid-way.
        await this.cleanup(roundArtifactPaths(staging));
        await this.finish({
          status: 'failed',
          withoutRound: { trigger },
          failure: { reason: 'unknown', retryable: true, errorMessage: 'backup preparation failed' },
        });
        await this.notifyResult();
        return { started: false, run: this.getState() };
      }

      if (prepared.kind === 'blocked') {
        // A leak check that trips is a bug in *our* redaction, not a transient failure. The run
        // never starts, and the dot-paths (never the values) tell the owner which field tripped.
        // Copies written before the offending one still exist; remove them all.
        await this.cleanup(prepared.stagedCopies);
        await this.finish({
          status: 'failed',
          withoutRound: { trigger },
          report: prepared.report,
          failure: { reason: 'redaction-leak', retryable: false },
        });
        await this.notifyResult();
        return { started: false, run: this.getState() };
      }

      this.begin({
        trigger,
        incremental,
        report: prepared.report,
      });
      started = true;

      // Deliberately not awaited: the HTTP response returns now and the round continues in the
      // background, exactly as the first-backup notice promises ("closing the window is fine").
      void this.execute({
        // The repository this round writes to — the ledger credits its success to it, not to
        // whatever destination is configured when it ends (RU-13.4 v2 #25).
        repository: key,
        fileListPath: prepared.fileListPath,
        excludePatterns: prepared.plan.excludePatterns,
        // Every round-scoped artifact, listed explicitly. Derived from what this round actually
        // wrote rather than from a second copy of the redaction constants, so adding a
        // redaction target cannot leave a stale file behind on disk.
        artifacts: [prepared.fileListPath, prepared.reportPath, ...prepared.stagedCopies],
      });
      return { started: true, run: this.getState() };
    } finally {
      // Released on every preparation exit — refusal, failure, throw — but NOT when the run is
      // underway: the round keeps holding it until its teardown is done (see execute()).
      if (!started) this.preparing = false;
    }
  }

  /**
   * Plan, redact and write the round's inputs into `staging` — everything `start()` does on
   * disk before restic exists. Throws on IO failure; the caller turns that into a failed
   * attempt.
   */
  private async prepareRound(summary: BackupSettingsSummary, staging: string): Promise<PreparedRound> {
    const plan = await this.buildPlan(summary);
    await fs.mkdir(staging, { recursive: true });

    const redaction = await this.applyRedactions(plan);
    const skipped =
      redaction.skippedFiles.length > 0 ? { redactionSkipped: { files: redaction.skippedFiles } } : {};
    if (redaction.blockedPaths.length > 0) {
      return {
        kind: 'blocked',
        report: { ...plan.report, redactionBlocked: { paths: redaction.blockedPaths }, ...skipped },
        stagedCopies: redaction.stagedCopies,
      };
    }

    const report: BackupPlanReport = { ...plan.report, ...skipped };
    const reportPath = path.join(staging, PLAN_REPORT_FILENAME);
    await fs.writeFile(reportPath, serializePlanReport(report), 'utf-8');

    // The file list itself stays out of the backup: it is restic's input, not content worth
    // preserving, and its bytes change every round, which would show up as snapshot drift.
    const fileListPath = path.join(staging, FILE_LIST_FILENAME);
    const targets = [...plan.targetPaths, ...redaction.stagedCopies, reportPath];
    await fs.writeFile(fileListPath, `${targets.join('\n')}\n`, 'utf-8');

    return { kind: 'ready', plan, report, reportPath, fileListPath, stagedCopies: redaction.stagedCopies };
  }

  /** Ask the current round to stop. Not an error when nothing is running (Task 6.2). */
  cancel(): BackupRunState {
    if (this.state.status !== 'running') return this.getState();
    this.state.status = 'cancelling';
    this.broadcast(true);
    // One child, no shell, so one signal is enough — the tree-kill that `codexLoginService`
    // needs exists only because it launches through `cmd`.
    this.cancelController?.abort();
    return this.getState();
  }

  // ── Story 49.4: the restore round ──

  /**
   * Is an IN-PLACE restore rewriting the disk right now? (AC6c)
   *
   * Consulted by the turn-start gate in `handleChatSend` — a synchronous field read, so the
   * normal chat path pays nothing. Covers the preparation window too: the active-stream
   * check happens during preparation, and a turn slipping in between that check and the
   * first restic write is precisely the gap this gate exists to close.
   */
  isInPlaceRestoreActive(): boolean {
    if (this.preparingInPlaceRestore) return true;
    return (
      (this.state.status === 'running' || this.state.status === 'cancelling') &&
      this.state.operation === 'restore' &&
      this.state.restoreDetail?.mode === 'in-place'
    );
  }

  /**
   * The one way a restore starts (Story 49.4 Task 4.1). Shares `start()`'s lock verbatim —
   * the synchronous `preparing` flag plus the running status — which is what makes backup
   * and restore mutually exclusive with zero new mechanism, and lets 49.3's scheduler skip
   * an overlapping firing through its existing `overlap` path.
   *
   * Gate order: readiness-lite → snapshot lookup + machine cross-check → per-mode
   * preconditions → restic. Every refusal answers `200 + reason` and leaves the visible
   * state untouched (the 49.2 rule — a refusal must not erase the last round's result).
   *
   * Readiness here is deliberately NOT `enabled` and NOT the full `isBackupReady`: a restore
   * must work with the backup feature switched off and unverified, because the disaster this
   * epic was founded on (a wiped home) is exactly a machine in that state. What a restore
   * actually needs is a destination, its credentials, and a working binary — nothing else.
   */
  async startRestore(request: BackupRestoreRequest): Promise<BackupRestoreResponse> {
    // Synchronous, before the first await — the same lock discipline as start().
    if (this.isBusy()) return { started: false, rejected: 'overlap', run: this.getState() };
    // Story BS-35 (AC10): never restore into records a relocation is rewriting.
    if (relocationGate.isActive()) return { started: false, rejected: 'relocating', run: this.getState() };
    this.preparing = true;

    let started = false;
    try {
      // The round's key, read once (RU-13.4 v2 verify16): the snapshot is looked up and
      // restored from the same repository, with the same credentials, whatever is saved between.
      const [{ summary, key }, binary] = await Promise.all([
        backupSettingsService.readRoundStart(),
        this.restic().getBinaryStatus(),
      ]);
      const restoreReady = binary.installed && binary.versionSupported !== false && summary.hasCredentials;
      // No key = no destination.
      if (!restoreReady || !key) return { started: false, rejected: 'not-ready', run: this.getState() };

      // Snapshot lookup — a remote round-trip, still under the preparation lock (60s cap).
      const listed = await this.restic().listSnapshots(key);
      if (!listed.ok) {
        await this.finish({
          status: 'failed',
          operation: 'restore',
          withoutRound: { trigger: 'manual' },
          failure: {
            reason: listed.reason,
            retryable: RETRYABLE_BY_REASON[listed.reason],
            ...(listed.errorMessage ? { errorMessage: listed.errorMessage } : {}),
          },
        });
        await this.notifyRestoreOutcome();
        return { started: false, run: this.getState() };
      }
      const snapshot = listed.snapshots.find(
        (candidate) => candidate.id === request.snapshotId || candidate.short_id === request.snapshotId,
      );
      if (!snapshot) return { started: false, rejected: 'snapshot-missing', run: this.getState() };

      // Hard constraint 3, enforced by the SERVER — the UI lock is a courtesy (AC3).
      if (!(await this.isSameMachine()(snapshot))) {
        return { started: false, rejected: 'foreign-machine', run: this.getState() };
      }

      const allPaths = snapshot.paths ?? [];
      if (allPaths.length === 0) {
        return { started: false, rejected: 'snapshot-missing', run: this.getState() };
      }
      let restorePaths = allPaths;
      if (request.includePaths && request.includePaths.length > 0) {
        const known = new Map(allPaths.map((p) => [restorePathKey(p), p]));
        const selected: string[] = [];
        for (const wanted of request.includePaths) {
          const match = known.get(restorePathKey(wanted));
          if (!match) return { started: false, rejected: 'invalid-target', run: this.getState() };
          selected.push(match);
        }
        restorePaths = selected;
      }

      if (request.mode === 'folder') {
        // An empty or nonexistent directory only — extraction never pours onto data (AC5).
        if (!request.targetPath) {
          return { started: false, rejected: 'invalid-target', run: this.getState() };
        }
        try {
          const entries = await fs.readdir(request.targetPath);
          if (entries.length > 0) {
            return { started: false, rejected: 'invalid-target', run: this.getState() };
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            return { started: false, rejected: 'invalid-target', run: this.getState() };
          }
        }
      } else {
        // Overwrite confirmation is enforced HERE — a UI checkbox alone leaks across two
        // browsers and a retried request (AC5).
        if (request.confirmOverwrite !== true) {
          return { started: false, rejected: 'confirm-required', run: this.getState() };
        }
        // From here on a new turn must not slip in between the checks and the first write.
        this.preparingInPlaceRestore = true;

        // AC6a: zero running streams, judged off the existing ledger.
        const streams = this.getActiveStreamsDep()();
        if (streams.size > 0) {
          const byProject = Object.fromEntries(this.getActiveCountsDep()());
          return {
            started: false,
            rejected: 'active-sessions',
            activeSessions: { count: streams.size, byProject },
            run: this.getState(),
          };
        }
        // AC6b: evict idle resident engines. `skipped` entries are NOT idle — they are
        // detached generations still appending to transcripts — so they refuse the start
        // the same way a running stream does. An eviction that merely FAILED to close is
        // logged inside the registry and does not block (an idle engine writes nothing).
        const { recycled, skipped } = await this.recycleIdleEnginesDep()();
        if (recycled.length > 0) log.info(`evicted ${recycled.length} idle resident engine(s) for restore`);
        if (skipped.length > 0) {
          return {
            started: false,
            rejected: 'active-sessions',
            activeSessions: { count: skipped.length },
            run: this.getState(),
          };
        }
      }

      const detail: BackupRestoreDetail = {
        snapshotId: shortSnapshotId(snapshot.id),
        mode: request.mode,
        ...(request.targetPath ? { targetPath: request.targetPath } : {}),
      };
      this.beginRestore(detail);
      started = true;

      // Deliberately not awaited — same as start(): the response returns now, the round
      // continues in the background and the screen follows it over backup:progress.
      void this.executeRestore({
        repository: key,
        snapshot,
        restorePaths,
        mode: request.mode,
        ...(request.targetPath ? { targetPath: request.targetPath } : {}),
      });
      return { started: true, run: this.getState() };
    } finally {
      // The preparation-window flag hands over to the state-based judgment the moment
      // beginRestore() has run (status 'running' + restoreDetail), so it clears on EVERY
      // exit; `preparing` follows the 49.2 rule (released unless the run took over).
      this.preparingInPlaceRestore = false;
      if (!started) this.preparing = false;
    }
  }

  // ── the round ──

  private async execute(input: {
    repository: BackupRoundKey;
    fileListPath: string;
    excludePatterns: string[];
    /** Everything this round wrote to the staging dir, removed in `finally`. */
    artifacts: string[];
  }): Promise<void> {
    const controller = new AbortController();
    this.cancelController = controller;
    const startedAt = Date.now();
    let summaryLine: ResticSummaryLine | undefined;

    try {
      const result = await this.restic().backup(
        { fileListPath: input.fileListPath, excludePatterns: input.excludePatterns, repository: input.repository },
        {
          cancelSignal: controller.signal,
          onLine: (line) => {
            const parsed = this.consumeLine(line);
            if (parsed) summaryLine = parsed;
          },
        },
      );

      // `summary` arrives exactly once, just before restic exits.
      const summary: ResticSummaryLine | undefined = summaryLine;

      const cancelled = controller.signal.aborted;
      if (cancelled) {
        await this.finish({
          status: 'cancelled',
          result: { durationSeconds: (Date.now() - startedAt) / 1000 },
        });
        return; // no notification — the owner did this on purpose
      }

      if (result.code === 0 || result.code === EXIT_PARTIAL) {
        await this.finish({
          status: result.code === 0 ? 'succeeded' : 'partial',
          repository: input.repository,
          result: {
            // A snapshot id is present on `partial` too — exit code 3 means "written, but some
            // sources were unreadable", so the round produced something restorable.
            ...(summary?.snapshot_id ? { snapshotId: shortSnapshotId(summary.snapshot_id) } : {}),
            ...(typeof summary?.files_new === 'number' ? { filesNew: summary.files_new } : {}),
            ...(typeof summary?.files_changed === 'number'
              ? { filesChanged: summary.files_changed }
              : {}),
            ...(typeof summary?.data_added === 'number' ? { dataAdded: summary.data_added } : {}),
            durationSeconds: summary?.total_duration ?? (Date.now() - startedAt) / 1000,
          },
        });
      } else {
        const reason = classifyResticFailure(result.code, result.stderr);
        await this.finish({
          status: 'failed',
          failure: {
            reason,
            retryable: RETRYABLE_BY_REASON[reason],
            ...(summarizeStderr(result.stderr) ? { errorMessage: summarizeStderr(result.stderr) } : {}),
          },
        });
      }
      await this.notifyResult();
    } catch (err) {
      log.error(`backup round threw: ${err instanceof Error ? err.message : String(err)}`);
      await this.finish({
        status: 'failed',
        failure: { reason: 'unknown', retryable: true, errorMessage: 'backup round failed' },
      });
      await this.notifyResult();
    } finally {
      this.cancelController = null;
      await this.cleanup(input.artifacts);
      // The lock is released only now (RU-13.4 v2 #2). The terminal frame went out from
      // finish(), but the ledger write, the notification and this cleanup still belonged to
      // the round: a round started in between would have had its fixed-name staging files
      // deleted and its cancel handle cleared by this one.
      this.preparing = false;
    }
  }

  /**
   * Story 49.4: run one restore round — a SEQUENCE of subtree restores, one per selected
   * snapshot path (the adopted argv form; spike 49.4 §0.2 — the full-tree form restores
   * real `C:\Users` ACLs onto synthesized ancestors and fails every round).
   *
   * Outcome folding per path (measured, spike §0.3): exit 0 = ok · abort = cancelled ·
   * non-zero WITH a `summary` line = partial (open handles etc. — the rest of the files
   * were written; the round continues) · non-zero without = hard failure (stop).
   */
  private async executeRestore(input: {
    /** The repository the snapshot was looked up in — every path is restored from it. */
    repository: BackupRoundKey;
    snapshot: ResticSnapshot;
    restorePaths: string[];
    mode: 'in-place' | 'folder';
    targetPath?: string;
  }): Promise<void> {
    const controller = new AbortController();
    this.cancelController = controller;
    const startedAt = Date.now();
    const pathCount = input.restorePaths.length;

    let completedFiles = 0;
    let totalFilesSeen = 0;
    let sawPartial = false;
    let hardFailure: BackupRunState['failure'] | undefined;
    const inPlace = input.mode === 'in-place';
    const staging = resolveStagingDir(this.homeDir());
    // RU-13.4 v2 #1: the snapshot's `backup.json` never lands on the live one — this machine's
    // destination, identity and ledger would roll back to the snapshot's (this round's own
    // calls run on its key and no longer read it); it is restored into staging and only the
    // owner's choices are taken from it afterwards.
    const liveSettingsKey = restorePathKey(path.join(this.homeDir(), '.hammoc', BACKUP_SETTINGS_FILENAME));
    let settingsRestored = false;

    try {
      for (const [index, originalPath] of input.restorePaths.entries()) {
        if (controller.signal.aborted) break;

        const parentDir = path.dirname(originalPath);
        const baseName = path.basename(originalPath);
        const settingsToStaging = inPlace && restorePathKey(originalPath) === liveSettingsKey;
        if (settingsToStaging) settingsRestored = true;
        const targetDir = settingsToStaging
          ? staging
          : inPlace
            ? parentDir
            : path.join(input.targetPath!, ...folderModeSegments(parentDir));
        // Folder mode creates the ancestors itself, as plain directories — see
        // folderModeSegments for why restic must not restore them.
        await fs.mkdir(targetDir, { recursive: true });

        let pathSummary: RestoreSummaryLine | undefined;
        let pathFiles = 0;
        const result = await this.resticRestore()(
          {
            snapshotId: input.snapshot.id,
            subtree: toSnapshotInternalPath(parentDir),
            targetDir,
            includePaths: [`/${baseName}`],
            repository: input.repository,
          },
          {
            cancelSignal: controller.signal,
            onLine: (line, stream) => {
              const consumed = this.consumeRestoreLine(line, stream, index, pathCount, completedFiles, totalFilesSeen);
              if (consumed.summary) pathSummary = consumed.summary;
              if (typeof consumed.filesRestored === 'number') pathFiles = consumed.filesRestored;
            },
          },
        );
        if (controller.signal.aborted) break;

        if (result.code === 0) {
          completedFiles += pathSummary?.files_restored ?? pathFiles;
          totalFilesSeen += pathSummary?.total_files ?? 0;
          continue;
        }
        if (pathSummary && (pathSummary.files_restored ?? 0) >= 0) {
          // The summary arrived: restic finished the walk and wrote what it could — the
          // restore-flavored partial (there is no exit-code-3 convention here; spike §0.3).
          sawPartial = true;
          completedFiles += pathSummary.files_restored ?? pathFiles;
          totalFilesSeen += pathSummary.total_files ?? 0;
          continue;
        }
        const reason = classifyResticFailure(result.code, result.stderr);
        hardFailure = {
          reason,
          retryable: RETRYABLE_BY_REASON[reason],
          ...(summarizeStderr(result.stderr) ? { errorMessage: summarizeStderr(result.stderr) } : {}),
        };
        break;
      }

      const durationSeconds = (Date.now() - startedAt) / 1000;
      // Whatever the outcome, an in-place round may already have rewritten transcripts — and
      // the parse caches assume append-only files (RU-13.4 v2 #9). Dropped before the terminal
      // frame, which is what reopens the chat turn gate.
      if (inPlace) await this.invalidateSessionCachesQuietly();
      if (controller.signal.aborted) {
        // Honest cancel report: files already written STAY written (mixed state), and
        // re-running the same restore resumes past them — both measured, spike §0.5. The
        // client renders that fixed truth for a cancelled restore round.
        // The staging copies it restored are not applied, and must not outlive the round
        // (RU-13.4 v2 #5).
        if (inPlace) await this.cleanupRestoredStaging(staging);
        await this.finish({
          status: 'cancelled',
          result: { durationSeconds },
        });
        return; // no notification — the owner did this on purpose (49.2 rule)
      }
      if (hardFailure) {
        if (inPlace) await this.cleanupRestoredStaging(staging);
        await this.finish({ status: 'failed', failure: hardFailure });
        await this.notifyRestoreOutcome();
        return;
      }

      // Copy-back is a WRITE of a restored file, not part of the guidance: a failure here
      // means a file was not restored, so the round is partial (RU-13.4 v2 #8).
      let preserved: boolean | undefined;
      let copyBackFailed = false;
      if (inPlace) {
        try {
          const copyBack = await this.returnRedactedCopies(this.homeDir(), staging, input.restorePaths);
          preserved = copyBack.preserved;
          copyBackFailed = copyBack.failed;
        } catch (err) {
          log.warn(`restored redacted copy-back failed: ${err instanceof Error ? err.message : String(err)}`);
          copyBackFailed = true;
        }
        if (settingsRestored && !(await this.returnRestoredSettings(staging))) copyBackFailed = true;
        if (copyBackFailed) {
          const progress = this.state.progress ?? { errorCount: 0 };
          progress.errorCount += 1;
          this.state.progress = progress;
        }
      }

      const errorCount = this.state.progress?.errorCount ?? 0;
      const status = sawPartial || errorCount > 0 ? 'partial' : 'succeeded';
      // Post-restore processing BEFORE the terminal frame, so the guidance rides it
      // (Task 7 — copy-back above, then plan report, then staging cleanup, in that order).
      let guidance: BackupRestoreGuidance | undefined;
      try {
        guidance = await this.buildPostRestoreGuidance(input.mode, input.restorePaths, input.targetPath, preserved);
      } catch (err) {
        log.warn(`post-restore guidance failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await this.finish({
        status,
        result: {
          snapshotId: shortSnapshotId(input.snapshot.id),
          durationSeconds,
        },
        ...(guidance ? { guidance } : {}),
      });
      await this.notifyRestoreOutcome(completedFiles);
    } catch (err) {
      log.error(`restore round threw: ${err instanceof Error ? err.message : String(err)}`);
      if (input.mode === 'in-place') {
        await this.invalidateSessionCachesQuietly();
        await this.cleanupRestoredStaging(resolveStagingDir(this.homeDir()));
      }
      await this.finish({
        status: 'failed',
        failure: { reason: 'unknown', retryable: true, errorMessage: 'restore round failed' },
      });
      await this.notifyRestoreOutcome();
    } finally {
      this.cancelController = null;
      this.preparing = false; // the round's teardown is done — see execute()
    }
  }

  /** {@link BackupRunServiceDeps.invalidateSessionCaches}, never failing the round. */
  private async invalidateSessionCachesQuietly(): Promise<void> {
    try {
      if (this.deps.invalidateSessionCaches) {
        await this.deps.invalidateSessionCaches();
        return;
      }
      // Imported here, not at the top: these modules sit on the session side of the import
      // graph, and only a finished in-place restore needs them.
      const [{ claudeTranscriptCache }, { codexRolloutCache }, { sessionService }, { sessionBufferManager }] = await Promise.all([
        import('./claudeTranscriptCache.js'),
        import('./codexRolloutCache.js'),
        import('./sessionService.js'),
        import('./sessionBufferManager.js'),
      ]);
      // The in-memory history of an open conversation is a parse of the old records too
      // (SR-C v2 #6) — a join would hand it out instead of reading the restored ones.
      sessionBufferManager.dropIdle();
      const projectsDir = projectService.getClaudeProjectsDir();
      // Story 66.2: every project's on-disk Claude copies go too (a restored copy describes the
      // old records) — waited for, so the first open after the restore never reads one.
      await claudeTranscriptCache.invalidateDirectory(projectsDir);
      const slugs = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
      for (const entry of slugs) {
        if (!entry.isDirectory()) continue;
        const projectDir = sessionService.getProjectDir(entry.name);
        for (const sessionId of await sessionService.listCodexSessionIds(entry.name)) {
          await codexRolloutCache.invalidate(sessionId, projectDir);
        }
      }
    } catch (err) {
      log.warn(`session cache invalidation after restore failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Fold one restore output line into progress state (Story 49.4 Task 4.2).
   *
   * restore's field names differ from backup's — `files_restored`/`bytes_restored`, not
   * `files_done`/`bytes_done` (measured, spike 49.4 §0.1) — and the overall percentage is
   * synthesized across the path sequence: (completed paths + current path's fraction) / N.
   */
  private consumeRestoreLine(
    line: string,
    stream: 'stdout' | 'stderr',
    pathIndex: number,
    pathCount: number,
    completedFiles: number,
    totalFilesSeen: number,
  ): { summary?: RestoreSummaryLine; filesRestored?: number } {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return {}; // plain-text chatter — never fatal (the 49.2 parser rule)
    }
    const type = parsed.message_type;

    if (stream === 'stderr') {
      if (type === 'error') {
        const progress = this.state.progress ?? { errorCount: 0 };
        progress.errorCount += 1;
        this.state.progress = progress;
        this.broadcast(false);
      }
      return {};
    }

    if (type === 'status') {
      const next: BackupRunProgress = { errorCount: this.state.progress?.errorCount ?? 0 };
      const fraction = typeof parsed.percent_done === 'number' ? parsed.percent_done : 0;
      next.percentDone = pathCount > 0 ? (pathIndex + fraction) / pathCount : fraction;
      const filesRestored = typeof parsed.files_restored === 'number' ? parsed.files_restored : undefined;
      if (filesRestored !== undefined) next.filesDone = completedFiles + filesRestored;
      if (typeof parsed.total_files === 'number') next.totalFiles = totalFilesSeen + parsed.total_files;
      if (typeof parsed.bytes_restored === 'number') next.bytesDone = parsed.bytes_restored;
      if (typeof parsed.total_bytes === 'number') next.totalBytes = parsed.total_bytes;
      this.state.progress = next;
      this.broadcast(false);
      return { ...(filesRestored !== undefined ? { filesRestored } : {}) };
    }

    if (type === 'summary') return { summary: parsed as unknown as RestoreSummaryLine };
    return {};
  }

  // ── Story 49.4 Task 7: post-restore processing ──

  /**
   * Plan report, guidance — after the copy-back, which the caller ran first (Task 7.1: the
   * redacted copy returns to `~/.hammoc/preferences.json` FIRST, with live redaction fields
   * reinjected), and only then is the staging area emptied. `preserved` is the copy-back's
   * verdict (in-place only; absent = the copy-back itself failed).
   */
  private async buildPostRestoreGuidance(
    mode: 'in-place' | 'folder',
    restorePaths: readonly string[],
    targetPath?: string,
    preserved?: boolean,
  ): Promise<BackupRestoreGuidance> {
    const home = this.homeDir();

    if (mode === 'in-place') {
      const staging = resolveStagingDir(home);
      try {
        // The report describes this round's snapshot only if this round restored it (#5).
        const reportPath = path.join(staging, PLAN_REPORT_FILENAME);
        const planReport = restoredThisRound(reportPath, restorePaths)
          ? await this.readPlanReport(reportPath)
          : null;
        return buildRestoreGuidance({
          credentialFileExists: await this.checkCredentialFiles(home),
          redactedFieldsPreserved: preserved ?? (await this.liveRedactionsPresent(home)),
          planReport,
        });
      } finally {
        await this.cleanupRestoredStaging(staging);
      }
    }

    // Folder mode: nothing on the live disk was touched, so the existence checks describe
    // the CURRENT machine (informational) and the plan report is read from inside the
    // extracted folder. The redaction verdict is "does the live file still hold the fields".
    const stagingInFolder = path.join(targetPath!, ...folderModeSegments(resolveStagingDir(home)));
    const planReport = await this.readPlanReport(path.join(stagingInFolder, PLAN_REPORT_FILENAME));
    return buildRestoreGuidance({
      credentialFileExists: await this.checkCredentialFiles(home),
      redactedFieldsPreserved: await this.liveRedactionsPresent(home),
      planReport,
    });
  }

  /** Does every live redacted file still carry its fields? */
  private async liveRedactionsPresent(home: string): Promise<boolean> {
    for (const redaction of REDACTIONS) {
      if (!(await this.liveFieldsPresent(path.join(home, '.hammoc', redaction.name), redaction.fields))) {
        return false;
      }
    }
    return true;
  }

  /**
   * Task 7.1: move each restored redacted copy into its real place, reinjecting the LIVE
   * file's redaction-field values first (SM Decision 6 — a restore must never destroy a
   * living credential; "credentials come back by re-issuing" cannot mean "the restore
   * deleted the one you had"). Returns whether every field was reinjected — `false` is
   * exactly the "empty — act now" guidance state. `failed` = a restored copy could not be
   * written back (the live file stays as it was).
   */
  private async returnRedactedCopies(
    home: string,
    staging: string,
    restorePaths: readonly string[],
  ): Promise<{ preserved: boolean; failed: boolean }> {
    let preserved = true;
    let failed = false;
    for (const redaction of REDACTIONS) {
      const stagedPath = path.join(staging, redaction.name);
      const livePath = path.join(home, '.hammoc', redaction.name);

      if (!restoredThisRound(stagedPath, restorePaths)) {
        // This round did not restore the copy, so whatever sits in staging is another round's
        // leftover (a cancelled restore, a crashed backup) — the live file stays (#5).
        preserved = preserved && (await this.liveFieldsPresent(livePath, redaction.fields));
        continue;
      }

      let stagedRaw: string;
      try {
        stagedRaw = await fs.readFile(stagedPath, 'utf-8');
      } catch {
        // The snapshot carried no copy (the original was absent at backup time) — the live
        // file, whatever it is, stays; the verdict is whether its fields are live.
        preserved = preserved && (await this.liveFieldsPresent(livePath, redaction.fields));
        continue;
      }
      let staged: unknown;
      try {
        staged = JSON.parse(stagedRaw);
      } catch {
        staged = undefined;
      }
      if (!isPlainObject(staged)) {
        log.warn(`restored redacted copy is unparseable, leaving live file alone: ${redaction.name}`);
        preserved = false;
        continue;
      }

      let live: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(livePath, 'utf-8'));
        live = isPlainObject(parsed) ? parsed : null;
      } catch {
        live = null; // no live file — nothing to preserve, and that IS the empty state
      }
      let fieldsKept = true;
      for (const field of redaction.fields) {
        const value = live ? readAtDotPath(live, field) : undefined;
        if (typeof value === 'string' && value.length > 0) setAtDotPath(staged, field, value);
        else fieldsKept = false;
      }
      try {
        await this.writeRestoredRedaction(redaction.name, staged, live);
        preserved = preserved && fieldsKept;
      } catch (err) {
        log.warn(
          `could not write back restored ${redaction.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
        failed = true;
        preserved = preserved && (await this.liveFieldsPresent(livePath, redaction.fields));
      }
    }
    return { preserved, failed };
  }

  /**
   * Put one restored redacted file in place through the write path that owns it (RU-13.4 v2
   * #7). A direct file write skipped everything that path does — the locked atomic rename,
   * the notification service re-reading its recipients, the multi-device broadcast. The
   * switch is exhaustive over {@link REDACTIONS}, so a new redaction target fails to compile
   * until it names its writer.
   */
  private async writeRestoredRedaction(
    name: RedactionName,
    restored: Record<string, unknown>,
    live: Record<string, unknown> | null,
  ): Promise<void> {
    switch (name) {
      case 'preferences.json': {
        const apply =
          this.deps.applyRestoredPreferences ??
          (async (patch: Record<string, unknown>) => {
            // Imported here: the apply service reaches the MCP, representative and socket
            // layers, none of which a backup round otherwise needs at load time.
            const { applyPreferencesPatch } = await import('./preferencesApplyService.js');
            await applyPreferencesPatch(patch as Partial<UserPreferences>);
          });
        await apply(replacementPatch(keepLivePreferenceKeys(restored, live), live));
        return;
      }
      default: {
        const unhandled: never = name;
        throw new Error(`no restore writer for redacted file ${String(unhandled)}`);
      }
    }
  }

  /**
   * RU-13.4 v2 #1: take the owner's choices from the snapshot's `backup.json` (restored into
   * staging) through the settings service; the machine's own state stays live. `false` = the
   * copy could not be applied, which makes the round partial — the copy-back rule (#8).
   */
  private async returnRestoredSettings(staging: string): Promise<boolean> {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(staging, BACKUP_SETTINGS_FILENAME), 'utf-8');
    } catch {
      return true; // the snapshot carried none — nothing to take back
    }
    try {
      const restored: unknown = JSON.parse(raw);
      if (!isPlainObject(restored)) throw new Error('not a JSON object');
      const apply =
        this.deps.applyRestoredBackupSettings ??
        backupSettingsService.applyRestoredSettings.bind(backupSettingsService);
      await apply(restored);
      return true;
    } catch (err) {
      log.warn(`could not apply the restored backup settings: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Does the live file exist and carry every redaction field with a non-empty value? */
  private async liveFieldsPresent(livePath: string, fields: readonly string[]): Promise<boolean> {
    try {
      const parsed = JSON.parse(await fs.readFile(livePath, 'utf-8'));
      return fields.every((field) => {
        const value = readAtDotPath(parsed, field);
        return typeof value === 'string' && value.length > 0;
      });
    } catch {
      return false;
    }
  }

  /** Task 7.2: the plan report the snapshot carried, or null (pre-report snapshot format). */
  private async readPlanReport(reportPath: string): Promise<BackupPlanReport | null> {
    try {
      return JSON.parse(await fs.readFile(reportPath, 'utf-8')) as BackupPlanReport;
    } catch {
      return null;
    }
  }

  /**
   * Empty the staging area AFTER the copy-back (49.2's end-of-round convention, restored
   * order guaranteed by the caller). Only the two known artifact names are removed —
   * `.hammoc-backup-staging` is a SIBLING of `.hammoc` whose name string-prefixes it, so no
   * recursive/startsWith cleverness here (the documented trap).
   */
  private async cleanupRestoredStaging(staging: string): Promise<void> {
    for (const redaction of REDACTIONS) {
      await removeQuietly(path.join(staging, redaction.name));
    }
    await removeQuietly(path.join(staging, PLAN_REPORT_FILENAME));
    await removeQuietly(path.join(staging, BACKUP_SETTINGS_FILENAME));
  }

  /** Existence check over the nine exclusions — the guidance input (Task 7.3). */
  private async checkCredentialFiles(home: string): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    const codexHome = this.codexHomeDir();
    const claudeConfig = this.claudeConfigDir();
    for (const relPath of CREDENTIAL_EXCLUSIONS) {
      // `.codex/…` keys name a file in the Codex home, which CODEX_HOME can move off `home`
      // (RU-09.1.2 v2 #54), and `.claude/…` keys one in Claude's config folder, which
      // CLAUDE_CONFIG_DIR can move (#55); the key itself stays as the guidance knows it.
      const absolute = relPath.startsWith(CODEX_HOME_PREFIX)
        ? path.join(codexHome, ...relPath.slice(CODEX_HOME_PREFIX.length).split('/'))
        : relPath.startsWith(CLAUDE_CONFIG_PREFIX)
          ? path.join(claudeConfig, ...relPath.slice(CLAUDE_CONFIG_PREFIX.length).split('/'))
          : path.join(home, ...relPath.split('/'));
      try {
        await fs.stat(absolute);
        out[relPath] = true;
      } catch {
        out[relPath] = false;
      }
    }
    return out;
  }

  /** Restore-result notification (Task 4.5). Cancels are silent — the owner did it. */
  private async notifyRestoreOutcome(filesRestored?: number): Promise<void> {
    const { status, result, failure, progress } = this.state;
    if (status !== 'succeeded' && status !== 'partial' && status !== 'failed') return;
    const notify = this.deps.notifyRestore ?? notificationService.notifyRestoreResult.bind(notificationService);
    try {
      await notify({
        status,
        ...(result?.snapshotId ? { snapshotId: result.snapshotId } : {}),
        ...(typeof filesRestored === 'number' ? { filesRestored } : {}),
        ...(progress?.errorCount ? { errorCount: progress.errorCount } : {}),
        ...(failure ? { failureReason: failure.reason, retryable: failure.retryable } : {}),
      });
    } catch (err) {
      log.warn(`restore notification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Fold one restic output line into progress state.
   *
   * Unparseable lines are dropped without comment. That is not laziness: restic mixes plain
   * text into stderr even under `--json` (a missing source path prints `… does not exist,
   * skipping`), and a parser that treated those as fatal would abort a healthy backup.
   */
  private consumeLine(line: string): ResticSummaryLine | null {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return null;
    }
    const type = parsed.message_type;

    if (type === 'status') {
      const next: BackupRunProgress = {
        errorCount: this.state.progress?.errorCount ?? 0,
      };
      if (typeof parsed.percent_done === 'number') next.percentDone = parsed.percent_done;
      if (typeof parsed.files_done === 'number') next.filesDone = parsed.files_done;
      if (typeof parsed.total_files === 'number') next.totalFiles = parsed.total_files;
      if (typeof parsed.bytes_done === 'number') next.bytesDone = parsed.bytes_done;
      if (typeof parsed.total_bytes === 'number') next.totalBytes = parsed.total_bytes;
      if (typeof parsed.seconds_remaining === 'number') next.secondsRemaining = parsed.seconds_remaining;
      // restic reports a LIST of files it is reading concurrently; the screen shows one line,
      // so the first is taken rather than inventing a joined string.
      const current = parsed.current_files;
      if (Array.isArray(current) && typeof current[0] === 'string') next.currentFile = current[0];
      this.state.progress = next;
      this.broadcast(false);
      return null;
    }

    if (type === 'error') {
      const progress = this.state.progress ?? { errorCount: 0 };
      progress.errorCount += 1;
      this.state.progress = progress;
      this.broadcast(false);
      return null;
    }

    if (type === 'summary') return parsed as unknown as ResticSummaryLine;
    return null;
  }

  // ── plan + redaction ──

  private async buildPlan(summary: BackupSettingsSummary): Promise<BackupPlan> {
    const home = this.homeDir();
    return buildBackupPlan({
      roots: {
        homeDir: home,
        claudeProjectsDir: path.join(this.claudeConfigDir(), 'projects'),
        codexSessionsDir: path.join(this.codexHomeDir(), 'sessions'),
        claudeFileHistoryDir: path.join(this.claudeConfigDir(), 'file-history'),
        globalConfigDir: path.join(home, '.hammoc'),
        projectConfigDirs: await this.listProjectRoots(),
        stagingDir: resolveStagingDir(home),
      },
      decisions: summary.classificationDecisions,
      includeFileHistory: summary.includeFileHistory,
    });
  }

  /**
   * Write a redacted copy of every file that carries a secret in a field, and verify it.
   *
   * Two checks, doing different jobs:
   *
   *  1. **Exact value** — is the secret we just removed still present as a substring of the
   *     serialized copy? This cannot false-positive, and it catches the realistic bug (the
   *     value is duplicated under another key, or the delete silently missed).
   *  2. **Pattern heuristic** — `detectSecretsInValue` over the whole copy. This is the one
   *     that catches a secret field nobody has thought of yet, which the epic recorded as the
   *     known residual risk.
   *
   * The heuristic runs **here and nowhere else**. Applied to backup contents at large it would
   * be actively harmful: measured hit rates on real data were 24–539 per transcript file and
   * 10 of 1,353 prompt-history entries, all of them source paths and thinking signatures rather
   * than secrets. A false positive there would drop genuine data out of the backup — a
   * data-loss feature inside a data-loss-prevention feature. In a redacted copy we know exactly
   * what should be there, so a hit means our own redaction is broken and blocking is right.
   *
   * A file that will not parse as JSON gets no copy and is not backed up — redacting it is
   * impossible and shipping it whole would defeat fail-closed. But the round continues: one
   * corrupt settings file must not stop the session transcripts from being backed up.
   */
  private async applyRedactions(plan: BackupPlan): Promise<{
    stagedCopies: string[];
    blockedPaths: string[];
    skippedFiles: string[];
  }> {
    const stagedCopies: string[] = [];
    const blockedPaths: string[] = [];
    const skippedFiles: string[] = [];

    for (const job of plan.redactionJobs) {
      const outcome = await this.redactOne(job);
      if (outcome.kind === 'missing') continue; // no original, no copy — entirely normal
      if (outcome.kind === 'unparseable') {
        skippedFiles.push(job.sourcePath);
        continue;
      }
      if (outcome.kind === 'blocked') {
        blockedPaths.push(...outcome.paths);
        continue;
      }
      stagedCopies.push(job.stagingPath);
    }
    return { stagedCopies, blockedPaths, skippedFiles };
  }

  private async redactOne(
    job: BackupRedactionJob,
  ): Promise<
    | { kind: 'ok' }
    | { kind: 'missing' }
    | { kind: 'unparseable' }
    | { kind: 'blocked'; paths: string[] }
  > {
    let raw: string;
    try {
      raw = await fs.readFile(job.sourcePath, 'utf-8');
    } catch {
      return { kind: 'missing' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kind: 'unparseable' };
    }

    const removedValues: string[] = [];
    for (const field of job.fields) {
      const value = readAtDotPath(parsed, field);
      if (typeof value === 'string' && value.length > 0) removedValues.push(value);
      deleteAtDotPath(parsed, field);
    }

    const serialized = `${JSON.stringify(parsed, null, 2)}\n`;

    const blocked: string[] = [];
    for (const [index, value] of removedValues.entries()) {
      if (!serialized.includes(value)) continue;
      // Report WHERE the value survived, not which field it was removed from. The owner's
      // question is "which field is still holding it", and naming the source field would point
      // at the one place we know is already clean.
      const survivors = findValueLocations(parsed, value);
      blocked.push(...(survivors.length > 0 ? survivors : [job.fields[index] ?? `field[${index}]`]));
    }
    const heuristic = detectSecretsInValue(parsed);
    if (heuristic.matched) blocked.push(...heuristic.paths);

    if (blocked.length > 0) return { kind: 'blocked', paths: Array.from(new Set(blocked)).sort() };

    await fs.writeFile(job.stagingPath, serialized, 'utf-8');
    return { kind: 'ok' };
  }

  /**
   * Remove every round-scoped artifact. What was backed up lives on inside the snapshot.
   *
   * Runs on every ending — success, failure, cancellation, throw — because the redacted copy is
   * a plaintext settings file sitting outside the hardened `~/.hammoc` directory, and leaving
   * one behind after a crashed round would be a slow leak of exactly the thing this epic is
   * careful about.
   */
  private async cleanup(artifacts: readonly string[]): Promise<void> {
    for (const artifact of artifacts) await removeQuietly(artifact);
  }

  // ── transitions ──

  private begin(input: {
    trigger: BackupRunTrigger;
    incremental: boolean;
    report: BackupPlanReport;
  }): void {
    // `operation` is deliberately NOT set on a backup round — absence means 'backup' in the
    // shared contract, and pre-49.4 consumers (and fixtures) never saw the field.
    this.state = {
      status: 'running',
      trigger: input.trigger,
      startedAt: Date.now(),
      incremental: input.incremental,
      progress: { errorCount: 0 },
      report: input.report,
    };
    this.markInProgress(input.trigger);
    this.broadcast(true);
  }

  /** Story 49.4: a restore round rides the SAME state machine, tagged by `operation`. */
  private beginRestore(detail: BackupRestoreDetail): void {
    this.state = {
      status: 'running',
      operation: 'restore',
      trigger: 'manual',
      startedAt: Date.now(),
      progress: { errorCount: 0 },
      restoreDetail: detail,
      report: EMPTY_REPORT,
    };
    this.broadcast(true);
  }

  private async finish(input: {
    status: BackupRunState['status'];
    result?: BackupRunState['result'];
    failure?: BackupRunState['failure'];
    report?: BackupPlanReport;
    /** Story 49.4: tag a pre-round failure as a restore attempt (withoutRound skips begin). */
    operation?: BackupRunOperation;
    /** Story 49.4 (AC8): rides the terminal frame of a finished restore round. */
    guidance?: BackupRestoreGuidance;
    /**
     * Set when this attempt failed before a round ever began (pre-run snapshot listing,
     * redaction block). Those paths skip `begin()`, so the spread below would carry the
     * PREVIOUS round's result/progress/startedAt/incremental into a state describing THIS
     * attempt — a failed report showing the last round's snapshot id (QA REL-002).
     */
    withoutRound?: { trigger: BackupRunTrigger };
    /** The key of a successful backup round — see recordRunOutcome and the round-finished listener. */
    repository?: BackupRoundKey;
  }): Promise<void> {
    // Whatever ended — success, failure, a cancel — nothing is left to carry on (ISSUE-197).
    this.clearInProgressMark();
    this.state = {
      ...(input.withoutRound
        ? { trigger: input.withoutRound.trigger, report: this.state.report }
        : this.state),
      ...(input.operation ? { operation: input.operation } : {}),
      status: input.status,
      finishedAt: Date.now(),
      ...(input.result ? { result: input.result } : {}),
      ...(input.failure ? { failure: input.failure } : {}),
      ...(input.report ? { report: input.report } : {}),
      ...(input.guidance ? { restoreGuidance: input.guidance } : {}),
    };
    // `preparing` is NOT released here: a round holds the lock through its teardown and
    // releases it at the end of execute()/executeRestore(); a pre-round attempt releases it
    // in start()/startRestore()'s finally (RU-13.4 v2 #2).
    this.preparingInPlaceRestore = false;
    // SR-D v2 #9: the terminal frame waits for the ledger write below — every tab re-reads
    // the status (schedule ledger included) when that frame lands, so sending it first lets
    // the re-read show the previous round's lastSuccessAt / failure streak. A coalesced
    // progress frame still pending would carry the terminal state early the same way.
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }

    // Story 49.3: ledger first, listeners second — subscribers get the record as a payload
    // rather than re-reading state that the next round may already be rewriting.
    // `cancelled` is recorded as neither success nor failure: the owner did it on purpose,
    // and moving the counter either way would falsify the streak (see recordRunOutcome).
    //
    // Story 49.4 (Task 4.3, SM Decision 7): a RESTORE round never touches the ledger.
    // `lastSuccessAt` answers "when did a new restorable point appear" — a restore CONSUMES
    // a point, it does not create one, and recording it would push the next backup cycle
    // out. Listeners still fire, with no outcome payload — the exact shape `cancelled`
    // already has, on which the scheduler's subscriber deliberately does nothing.
    const isRestoreRound = this.state.operation === 'restore';
    let outcome: BackupRunOutcomeRecord | undefined;
    if (!isRestoreRound && (input.status === 'succeeded' || input.status === 'partial' || input.status === 'failed')) {
      const record = this.deps.recordOutcome ?? backupSettingsService.recordRunOutcome.bind(backupSettingsService);
      try {
        outcome =
          input.status === 'failed'
            ? await record('failure')
            : await record('success', input.repository);
      } catch (err) {
        // A ledger write failing must not change what the round WAS. Listeners still fire,
        // just without a record — the same shape as `cancelled`.
        log.warn(`schedule ledger write failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.broadcast(true);
    const snapshot = this.getState();
    for (const listener of this.roundListeners) {
      try {
        listener(snapshot, outcome, input.repository);
      } catch (err) {
        log.warn(`round-finished listener threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async notifyResult(): Promise<void> {
    const { status, result, failure, progress, report, trigger } = this.state;
    if (status !== 'succeeded' && status !== 'partial' && status !== 'failed') return;
    // Story 49.4: restore rounds have their own notification (notifyRestoreOutcome) — the
    // backup body's fields (filesNew, unclassified count) describe a backup and would lie.
    if (this.state.operation === 'restore') return;
    // Story 49.3 (AC5): scheduled rounds get no per-round notification. A 6-hour cadence
    // would make success four messages of noise a day, and failure is covered by the streak
    // threshold (and recovery by the recovery notice). Manual rounds are untouched — the
    // owner just pressed the button and is waiting for the answer.
    if (trigger === 'schedule') return;
    const notify = this.deps.notify ?? notificationService.notifyBackupResult.bind(notificationService);
    try {
      await notify({
        status,
        ...(result?.snapshotId ? { snapshotId: result.snapshotId } : {}),
        ...(typeof result?.filesNew === 'number' ? { filesNew: result.filesNew } : {}),
        ...(typeof result?.filesChanged === 'number' ? { filesChanged: result.filesChanged } : {}),
        ...(typeof result?.dataAdded === 'number' ? { dataAdded: result.dataAdded } : {}),
        ...(progress?.errorCount ? { errorCount: progress.errorCount } : {}),
        ...(report.unclassified.length > 0 ? { unclassifiedCount: report.unclassified.length } : {}),
        ...(failure ? { failureReason: failure.reason, retryable: failure.retryable } : {}),
      });
    } catch (err) {
      // A notification channel being down must never turn a successful backup into a failure.
      log.warn(`backup notification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── seams ──

  private restic(): NonNullable<BackupRunServiceDeps['restic']> {
    return this.deps.restic ?? resticService;
  }

  /** Restore seam: the injected stand-in's `restore` when present, else the real wrapper. */
  private resticRestore(): ResticService['restore'] {
    const injected = this.deps.restic?.restore;
    if (injected) return injected.bind(this.deps.restic);
    return resticService.restore.bind(resticService);
  }

  private getActiveStreamsDep(): () => Map<string, number> {
    return this.deps.getActiveStreams ?? getActiveStreamStartTimes;
  }

  private getActiveCountsDep(): () => Map<string, number> {
    return this.deps.getActiveCountsByProject ?? getActiveSessionCountsByProject;
  }

  private recycleIdleEnginesDep(): () => Promise<{ recycled: string[]; skipped: string[] }> {
    return this.deps.recycleIdleEngines ?? evictIdleResidentEnginesForRestore;
  }

  private isSameMachine(): (snapshot: { hostname?: string; paths?: string[] }) => Promise<boolean> {
    return (
      this.deps.isSameMachineSnapshot ??
      backupSettingsService.isSnapshotFromThisMachine.bind(backupSettingsService)
    );
  }

  /**
   * ISSUE-197: start the backup round a restart or crash cut, once, at boot. The mark goes
   * first, so a round that cannot start now (a destination still unreachable) is reported like
   * any failed attempt and is not tried again on every boot. The person agreed to this round
   * already, a first backup included.
   */
  async resumeInterrupted(): Promise<boolean> {
    let mark: { trigger?: unknown };
    try {
      mark = JSON.parse(readFileSync(this.inProgressMarkPath(), 'utf-8')) as { trigger?: unknown };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`backup in-progress mark unreadable, ignored: ${err instanceof Error ? err.message : String(err)}`);
        this.clearInProgressMark();
      }
      return false;
    }
    this.clearInProgressMark();
    const trigger: BackupRunTrigger = mark.trigger === 'schedule' ? 'schedule' : 'manual';
    log.info('a backup round was cut by the last shutdown — starting it again');
    const result = await this.start({ trigger, acknowledgeFirstBackup: true });
    if (!result.started) log.warn(`the cut backup round did not start again${result.rejected ? ` (${result.rejected})` : ''}`);
    return result.started;
  }

  private inProgressMarkPath(): string {
    return path.join(this.homeDir(), '.hammoc', BACKUP_IN_PROGRESS_MARKER);
  }

  private markInProgress(trigger: BackupRunTrigger): void {
    try {
      const file = this.inProgressMarkPath();
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ trigger, startedAt: Date.now() }), 'utf-8');
    } catch (err) {
      // Only the carry-on after a cut is lost — the round itself runs as before.
      log.warn(`backup in-progress mark not written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private clearInProgressMark(): void {
    try {
      rmSync(this.inProgressMarkPath(), { force: true });
    } catch (err) {
      log.warn(`backup in-progress mark not removed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private homeDir(): string {
    if (this.deps.homeDir) return this.deps.homeDir();
    const override = process.env.HAMMOC_HOME_OVERRIDE;
    return override && override.length > 0 ? override : os.homedir();
  }

  /** The home Codex writes its rollouts and `auth.json` to — not moved by
   *  HAMMOC_HOME_OVERRIDE, which Codex never reads (RU-09.1.2 v2 #54). */
  private codexHomeDir(): string {
    if (this.deps.codexHomeDir) return this.deps.codexHomeDir();
    if (this.deps.homeDir) return path.join(this.deps.homeDir(), '.codex');
    return resolveCodexHome();
  }

  /** The folder Claude writes its records and credential file to — not moved by
   *  HAMMOC_HOME_OVERRIDE, which the engine never reads (RU-09.1.2 v2 #55). */
  private claudeConfigDir(): string {
    if (this.deps.claudeConfigDir) return this.deps.claudeConfigDir();
    if (this.deps.homeDir) return path.join(this.deps.homeDir(), '.claude');
    return resolveClaudeConfigDir();
  }

  /** Reuses the existing project scan — Story 49.2 AC1 forbids inventing a second one. */
  private async listProjectRoots(): Promise<string[]> {
    if (this.deps.listProjectRoots) return this.deps.listProjectRoots();
    const projects = await projectService.scanProjects();
    // `scanProjects` already drops projects whose original path is gone. Hidden projects are
    // NOT dropped, and should not be — hiding is a screen filter, and the records are as worth
    // keeping as any other.
    // Story 60.1: the representative's residence is dropped — the global `representative`
    // entry already holds its whole folder, `.hammoc` included, and the plan does not fold
    // nested roots, so listing it here would plan the same files twice.
    return projects
      .filter((project) => !project.isRepresentativeResidence)
      .map((project) => path.join(project.originalPath, '.hammoc'));
  }

  /** Test seam: return to a clean slate between cases. */
  resetForTests(): void {
    this.state = { status: 'idle', report: EMPTY_REPORT };
    this.preparing = false;
    this.preparingInPlaceRestore = false;
    this.cancelController = null;
    this.lastBroadcastAt = 0;
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = null;
    this.roundListeners = [];
  }
}

/** The `summary` line's fields, as restic 0.19.1 emits them (spike §0.1). */
interface ResticSummaryLine {
  snapshot_id?: string;
  files_new?: number;
  files_changed?: number;
  data_added?: number;
  total_duration?: number;
}

/** restore's `summary` line — different field names from backup's (spike 49.4 §0.1). */
interface RestoreSummaryLine {
  total_files?: number;
  files_restored?: number;
  files_skipped?: number;
  total_bytes?: number;
  bytes_restored?: number;
}

/** restic's `summary` carries the full 64-char id; everything user-facing uses the short form. */
function shortSnapshotId(id: string): string {
  return id.slice(0, 8);
}

export const backupRunService = new BackupRunService();
export { BackupRunService, PROGRESS_BROADCAST_INTERVAL_MS, RETRYABLE_BY_REASON };
