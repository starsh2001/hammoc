/**
 * Story 49.1: the restic process wrapper — Epic 49's ONLY new mechanism.
 *
 * Everything else this epic needs (PATH resolution, settings persistence, credential
 * hardening, progress broadcast, schedulers, notifications) already exists as an idiom and is
 * reused. This file is the single exception, and it is deliberately small.
 *
 * ## The argv invariant
 *
 * **The first element of every argv is a subcommand; global flags may follow it, never
 * precede it. Secrets and the repository string travel only by environment variable**
 * (`RESTIC_REPOSITORY`, `RESTIC_PASSWORD`, `AWS_DEFAULT_REGION`, `AWS_ACCESS_KEY_ID`,
 * `AWS_SECRET_ACCESS_KEY`). Two reasons, unchanged since 49.1 wrote them:
 *
 *   1. The whitelist check (AC5) judges argv[0]. A *leading* global flag would push the
 *      subcommand out of position and quietly defeat the check.
 *   2. Secrets in argv are world-readable in the process list; the repository string embeds
 *      the endpoint and bucket and has no reason to appear in a log line either.
 *
 * 49.1 stated this as "no global flags, ever", which was true of what it shipped. Story 49.2
 * carries `--json` and `--no-lock` — both global options — and does so *after* the subcommand,
 * which preserves both properties above verbatim. Hence the wording above. Restated rather
 * than relaxed: nothing that the old sentence protected has been given up.
 *
 * Verified empirically against restic 0.19.1: `init`/`check` with a bare subcommand
 * (docs/spike-49.1-restic-append-only-lock.md §3.3), and `backup --json` / `snapshots
 * --no-lock --json` with trailing global options (docs/spike-49.2-restic-backup-run.md).
 *
 * ## Logging rule
 *
 * Log argv. Never log env. stderr handed upward is scrubbed of known secret values first.
 *
 * ## No general-purpose exec
 *
 * This module exports no "run restic with these arguments" function. Such a function would
 * make AC5's exhaustive argv test vacuous the moment a caller used it.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BackupBinaryStatus,
  BackupDestination,
  BackupReconnectRequest,
  BackupReconnectResponse,
  BackupVerifyFailureReason,
  BackupVerifyResult,
} from '@hammoc/shared';
import { DEFAULT_BACKUP_SETUP_COMMANDS } from '@hammoc/shared';
import { resolveCommandOnServerPathAsync } from '../utils/serverPathResolver.js';
import { getManagedResticPath, getManagedRclonePath } from './resticInstallService.js';
import {
  backupSettingsService,
  buildRepositoryPath,
  destinationNeedsConnector,
  type BackupCredentialsFile,
  type BackupRoundKey,
} from './backupSettingsService.js';
import { buildGdriveRemoteEnv } from '../utils/backupGdriveRemote.js';
import { GdriveAuthError, googleDriveAuthService, googleOAuthClient } from './googleDriveAuthService.js';
import {
  buildNasHostKeyEnv,
  buildNasRemoteEnv,
  nasKnownHostsLine,
  emptyRcloneConfigPath,
  obscureRclonePassword,
} from '../utils/backupNasRemote.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('resticService');

/**
 * The seven repository subcommands Epic 49 is allowed to run (hard constraint 1).
 *
 * This set does not grow. `forget` and `prune` — the two commands that can destroy history —
 * are absent by design, and their absence is asserted on every test run rather than trusted.
 */
export const ALLOWED_SUBCOMMANDS = [
  'init',
  'backup',
  'snapshots',
  'diff',
  'restore',
  'stats',
  'check',
] as const;

/**
 * The single fixed-argv exception to the whitelist.
 *
 * Reading the binary's version is a *binary health probe*, not a repository operation, so it
 * does not belong in the seven. It is admitted by a different rule: the enforcement function
 * opens only when the **entire argv array equals this constant**.
 *
 * The distinction is the whole point. Adding `'version'` to ALLOWED_SUBCOMMANDS would judge
 * argv[0] alone and thereby open a channel for `['version', <anything>]`. Array equality
 * opens nothing — there is exactly one argv that passes, and it carries no caller input.
 * `['version','--json']` is refused, and a test asserts that refusal.
 */
export const VERSION_PROBE_ARGV = ['version'] as const;

/**
 * Minimum supported restic, derived from what this epic consumes — not picked for looks.
 *
 * **0.14.0 (2022-08-25)** is the release that introduced repository format version 2 with
 * compression (changelog "Enhancement #21: Add compression support"). Epic 49 backs up Claude
 * session transcripts, which are JSONL — text that compresses heavily — so format v2 is the
 * binding requirement rather than a nicety. The `--json` output surfaces the epic also
 * consumes (`backup`, `snapshots`, `diff`, `stats`) all predate this floor.
 *
 * If anyone wants to lower this, the thing to verify is that `diff --json` exists at the
 * proposed floor; its introduction is older than the published changelog's coverage and was
 * not individually confirmed here. Do not move the number without redoing that derivation.
 */
export const MIN_RESTIC_VERSION = '0.14.0';

/** How long a failed binary resolution is trusted before looking again. Matches Codex's window. */
const RESTIC_RESOLVE_MISS_TTL = 15_000;

/**
 * Time cap for `diff` (Story 49.4 Task 2.2).
 *
 * A small diff answered in 765ms on 0.19.1 (spike 49.4 §0.6), but a diff walks BOTH snapshot
 * trees and fetches tree blobs from the destination, so a large diff over S3 is legitimately
 * tens of seconds. 120s — double the verification cap, because the round-trip count is higher —
 * bounds restic's endless retry chain against a dead destination without cutting off a diff
 * that is actually working. `restore` deliberately has NO cap (multi-GB rounds, like `backup`);
 * the cancel signal is its only stop.
 */
const DIFF_TIMEOUT_MS = 120_000;

/**
 * Time cap for `stats` (Story 49.6 Task 2.1).
 *
 * 538–548ms on a small local repository, 3.1s once leftover packs and a cold cache were in
 * play (spike 49.6 §4). Same value and same rationale as {@link DIFF_TIMEOUT_MS}: stats
 * fetches index and snapshot metadata from the destination — a diff-class round-trip count —
 * and the cap exists to bound restic's endless retry chain against a dead destination, not
 * to race a healthy one. With `--no-lock` a capped stats leaves nothing behind.
 */
const STATS_TIMEOUT_MS = 120_000;

/**
 * Time cap for each leg of the connection round-trip (`snapshots --no-lock`, then `init`).
 *
 * restic retries a failing backend with exponential backoff and does not give up on its own
 * within any useful window — against a connection-refused S3 endpoint 0.19.1 was still retrying
 * (1s, 2s, 4s … 1m7s apart) after five minutes. Without a cap the save request stays open that
 * long, the screen sits locked on a spinner, and Node's own request timeout eventually drops the
 * response — reason and, on the minting round, the one-time password with it.
 *
 * 60s because a reachable destination answers `snapshots`/`init` on a fresh or small repository
 * in seconds, while by the 60s mark restic has failed six times in a row and its next attempt is
 * half a minute out — waiting longer adds latency, not information. Both legs together stay well
 * inside Node's 5-minute request timeout.
 *
 * The cap belongs to *round-trip probes*, which is why it is a per-call option and not a property
 * of the wrapper: `backup` (49.2) is long-running by nature and must never inherit it. Story 49.2
 * applies the same cap to the pre-run snapshot lookup, which is the same kind of probe — a
 * lock-free read that can be cut off without leaving anything behind. It lives here rather than
 * in a restic flag because restic exposes no way to bound its own retry chain.
 */
const VERIFY_LEG_TIMEOUT_MS = 60_000;

/**
 * Cap on retained stderr, in characters.
 *
 * `backup` writes one stderr line per unreadable source file. A round that cannot read a few
 * thousand files would otherwise accumulate megabytes of text in memory for the sole purpose of
 * being handed to `classifyResticFailure`, which only ever reads the *last* fatal line. So the
 * buffer keeps the tail and drops the head — the end is where the cause is.
 */
const STDERR_RETAIN_CHARS = 64 * 1024;

/**
 * How an aborted child is brought down (RU-13.4 v2 verify 신규-1).
 *
 * An abort (time cap or owner cancel) sends SIGTERM once. A started child settles on its real
 * end (#10), so a child that ignores or cannot act on SIGTERM — restic whose signal handler is
 * itself stuck removing its lock on a hung NFS mount — would hold the round and the run lock
 * until a server restart. So the abort escalates: SIGKILL after {@link ABORT_KILL_GRACE_MS},
 * and if the process still has not exited {@link KILLED_SETTLE_GRACE_MS} later (blocked in an
 * uninterruptible syscall), the seam settles anyway — with SIGKILL pending the process can run
 * no further user code, so nothing restic would write is left behind the released guard.
 */
const ABORT_KILL_GRACE_MS = 10_000;
const KILLED_SETTLE_GRACE_MS = 5_000;

/**
 * After restic itself has exited, how long to wait for its pipes to close. A grandchild that
 * inherited stderr (the rclone or ssh restic launches for a NAS/SFTP repository) can keep the
 * pipe open past restic's exit, and 'close' waits for every holder — the exit is the end.
 */
const EXIT_DRAIN_GRACE_MS = 2_000;

export interface ResticProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the wrapper killed the process for exceeding its per-call time cap. */
  timedOut?: true;
}

/** Per-call execution options. Absent means "no cap" — the default for every subcommand. */
export interface ResticRunOptions {
  timeoutMs?: number;
  /**
   * Caller-owned cancellation, distinct from the time cap. `backup` is cancellable by the
   * owner and must never be time-capped, so the two axes cannot share one signal.
   */
  cancelSignal?: AbortSignal;
  /**
   * Receive output a line at a time instead of one string at the end.
   *
   * When present the wrapper stops accumulating stdout (a multi-GB backup emits progress for
   * tens of minutes, and none of it is wanted after the fact) and hands every line here,
   * already scrubbed of known secret values.
   *
   * Both streams are delivered, tagged. restic writes `status`/`summary` to stdout but
   * `error`/`exit_error` to **stderr** (measured on 0.19.1) — a consumer listening to stdout
   * alone would count zero read failures on every partially-failed run.
   */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

/**
 * Process-creation seam. Tests spy here to observe the argv that actually went out.
 *
 * `signal` aborts when the call's time cap expires *or* the caller cancels; the implementation
 * must end the process and settle. The wrapper, not the seam, decides which of the two happened.
 */
export type ResticSpawn = (
  binaryPath: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  hooks?: ResticSpawnHooks,
) => Promise<ResticProcessResult>;

/** Streaming hooks handed to the seam when the caller wants lines rather than a final string. */
export interface ResticSpawnHooks {
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

/**
 * A snapshot as `snapshots --json` reports it. Only the fields Epic 49 reads are typed —
 * restic emits more, and typing fields nobody consumes just invites drift on the next upgrade.
 */
export interface ResticSnapshot {
  id: string;
  short_id?: string;
  time?: string;
  hostname?: string;
  tags?: string[];
  /** Target paths exactly as they were handed to `backup` (Windows absolute, backslashes). */
  paths?: string[];
  /**
   * Per-snapshot size summary, present on repositories written by restic 0.17+ (measured on
   * 0.19.1 — spike 49.4 §0.7). Story 49.4's list reads size/file-count from HERE, never via
   * per-snapshot `stats` round-trips (a list open must not cost N remote calls).
   */
  summary?: {
    total_files_processed?: number;
    total_bytes_processed?: number;
  };
}

/**
 * What `stats --json --mode raw-data` reports (measured on 0.19.1 — spike 49.6 §2.2). Only
 * the fields Story 49.6 consumes are typed; restic emits more (compression ratios etc.) and
 * typing unconsumed fields just invites drift on the next upgrade.
 */
export interface ResticRawDataStats {
  /** Post-dedup, post-compression repository occupancy in bytes. */
  total_size?: number;
  total_uncompressed_size?: number;
  total_blob_count?: number;
  snapshots_count?: number;
}

/** Result of a stats probe. Failure is a value, not an exception — same shape as the listing. */
export type ResticStatsResult =
  | { ok: true; stats: ResticRawDataStats; raw: ResticProcessResult }
  | {
      ok: false;
      reason: BackupVerifyFailureReason;
      errorMessage?: string;
      raw: ResticProcessResult;
    };

/** Result of a snapshot listing. Failure is a value, not an exception — this is a probe. */
export type ResticSnapshotListResult =
  | { ok: true; snapshots: ResticSnapshot[]; raw: ResticProcessResult }
  | {
      ok: false;
      reason: BackupVerifyFailureReason;
      errorMessage?: string;
      raw: ResticProcessResult;
    };

/** Everything `backup` needs from the plan. The machine identity is only checked, never trusted. */
export interface ResticBackupInput {
  /** Absolute path of the `--files-from-verbatim` list: one absolute target path per line. */
  fileListPath: string;
  /** Root-anchored exclude patterns. A bare pattern would match under every target root. */
  excludePatterns: readonly string[];
  /**
   * The round's key, read at its start (RU-13.4 v2 #25, verify16). The process writes to this
   * repository with these credentials, not to whatever is configured when it is spawned —
   * otherwise a destination saved during preparation sends the snapshot to one repository
   * while the ledger credits another, or opens the planned one with the new one's keys. The
   * machine id must still be the configured one (see {@link ResticService.backup}).
   */
  repository: BackupRoundKey;
}

export interface ResticServiceDeps {
  spawnRestic?: ResticSpawn;
  /** Override for {@link VERIFY_LEG_TIMEOUT_MS} — tests only, so a hang can be proven in milliseconds. */
  verifyLegTimeoutMs?: number;
}

/**
 * Which repository a call opens:
 *  - a {@link BackupRoundKey} — a backup or restore round's key (read once at the round's
 *    start), or the reconnect probe's candidate values (Story 49.4 AC9). Used INSTEAD of the
 *    persisted files, never merged with them: nothing is read from settings or credentials.
 *  - a bare destination — a candidate destination opened with the stored credentials and
 *    machine id (connection verification, `init`).
 *  - nothing — whatever is configured now. Only the "current destination" surfaces take this
 *    path: the capacity measurement (the screen's "size of the destination now"), the
 *    snapshot browser and its compare. A round's calls and its consumers never do.
 */
export type ResticTarget = BackupDestination | BackupRoundKey;

function isRoundKey(target: ResticTarget): target is BackupRoundKey {
  return 'credentials' in target;
}

/** Raised when argv fails the whitelist. The process is never created. */
export class ResticCommandRejectedError extends Error {
  constructor(argv: readonly string[]) {
    super(`restic invocation refused — argv is neither a whitelisted subcommand nor the version probe: ${JSON.stringify(argv)}`);
    this.name = 'ResticCommandRejectedError';
  }
}

/**
 * Windows absolute path → snapshot-internal path: `C:\Users\x y` → `/C/Users/x y`.
 *
 * restic records a backed-up Windows path in the snapshot TREE with the drive letter as the
 * first path segment and forward slashes (measured, spike 49.2 §0.2 / 49.4 §0.2). Subtree
 * restore (`restore <snap>:<subtree>`) and `--include` both speak this form. Non-Windows
 * absolute paths are already in tree form and pass through with separators normalized.
 */
export function toSnapshotInternalPath(absolutePath: string): string {
  const forward = absolutePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(forward);
  if (drive) return `/${drive[1]}${drive[2] ?? ''}`;
  return forward.startsWith('/') ? forward : `/${forward}`;
}

/**
 * What one wrapper `restore` call restores (Story 49.4 Task 2.1).
 *
 * One call = ONE subtree of one snapshot into one target directory. The full-tree form
 * (`restore <snap> --target <dir>`) is deliberately not offered: it restores the snapshot's
 * synthesized ancestor nodes (`/C`, `/C/Users`, …) complete with the REAL `C:\Users` ACLs
 * captured at backup time, which both fails the round (timestamp restore → exit 1) and leaves
 * directories the owner cannot delete (measured, spike 49.4 §0.2). The runner iterates the
 * snapshot's recorded paths and calls this once per path.
 */
export interface ResticRestoreInput {
  snapshotId: string;
  /** Snapshot-internal subtree (`/C/Users/…`) — from {@link toSnapshotInternalPath}. */
  subtree: string;
  /** Absolute directory the subtree's CONTENTS are written into. */
  targetDir: string;
  /** Include patterns relative to the subtree root (`/backup.json`). Bare patterns forbidden. */
  includePaths?: readonly string[];
  /** The restore round's key — the repository its snapshot was looked up in (RU-13.4 v2 verify16). */
  repository: BackupRoundKey;
}

/** `restic 0.19.1 compiled with go1.26.4 on windows/amd64` → `0.19.1`. */
export function parseResticVersion(raw: string): string | null {
  const match = /restic\s+v?(\d+\.\d+\.\d+)/i.exec(raw);
  return match ? match[1] : null;
}

/** `a >= b` over dotted numeric versions. */
export function versionAtLeast(actual: string, minimum: string): boolean {
  const a = actual.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = minimum.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

/**
 * Whether restic's stderr names the repository itself as absent.
 *
 * `unable to open config file` is not that sign: it heads every failed config read, and
 * restic 0.17+ prints it bare (exit 1) for causes other than absence — a 5xx at the end of
 * its retries, say — while the absence it prefixes with `repository does not exist` (exit
 * 10). Only before 0.17 does an absence arrive as the bare prefix, and then the cause after it
 * is a "not found" one (RU-13.4 v2 new-B).
 */
function reportsAbsentRepository(stderr: string): boolean {
  return /repository does not exist|unable to open config file:[^\n]*(?:no such file or directory|cannot find the (?:path|file) specified|key does not exist|nosuchkey|<config\/?> does not exist|404 not found)/i.test(
    stderr,
  );
}

/** Bucket/container absence in (lower-cased) stderr — the classifier and the cap share it. */
const BUCKET_MISSING = /nosuchbucket|bucket .*does not exist|the specified bucket does not exist|container .*not found/;

/**
 * The reason of a restic call that did not succeed — {@link classifyResticFailure}, except for
 * a call the wrapper cut off at its time cap. Such a stderr is restic's retry chatter, and
 * reading it for "repository absent" or for an exit code would aim `init` at a destination that
 * never answered, so it is `network` — unless the chatter names a missing bucket (RU-13.4 v2
 * #28): restic retries that cause until the cap, and it is a verdict that never leads to `init`.
 */
export function resticFailureReason(result: ResticProcessResult): BackupVerifyFailureReason {
  if (result.timedOut) return BUCKET_MISSING.test(result.stderr.toLowerCase()) ? 'bucket-missing' : 'network';
  return classifyResticFailure(result.code, result.stderr);
}

const GDRIVE_SIGNED_OUT_MARK = 'hammoc: google drive sign-in refused';
const GDRIVE_UNREACHABLE_MARK = 'hammoc: google drive unreachable';

/**
 * Story BS-50: the stderr of a restic call that never started because the Google sign-in could
 * not produce a token. `Fatal:`-prefixed so the summary keeps it; Google's error text carries
 * no token (the refresh token is never echoed), and the wrapper scrubs on top.
 */
export function gdriveFailureLine(err: GdriveAuthError): string {
  if (err.reason === 'signed-out' || err.reason === 'not-configured') {
    return `Fatal: ${GDRIVE_SIGNED_OUT_MARK}: ${err.message}`;
  }
  if (err.reason === 'network') return `Fatal: ${GDRIVE_UNREACHABLE_MARK}: ${err.message}`;
  return `Fatal: hammoc: google drive token refresh failed: ${err.message}`;
}

/**
 * Translate a restic failure into a reason the client can localize (AC6).
 *
 * Pure on purpose: every branch is exercisable from a stderr fixture with no network and no
 * binary. Exit codes are restic's own documented set (from its man page, verified on 0.19.1):
 * 0 success · 1 fatal · 3 source partly unreadable · 10 repository absent · 11 already locked
 * · 12 wrong password. The stderr strings below were captured from real 0.19.1 runs.
 *
 * Unrecognised failures fall to `'unknown'` rather than being forced into the nearest bucket —
 * a wrong cause on screen costs more debugging time than an honest "unknown".
 *
 * Story BS-23: through the rclone backend restic's own last line is the same for every cause
 * (`error talking HTTP to rclone: exit status 1`); the cause is on the `rclone: … CRITICAL:`
 * line before it. The whole retained stderr is matched, so those lines are already in reach —
 * the NAS strings below were captured from rclone 1.75.1 (FTP 530, SSH auth, WebDAV 401).
 */
export function classifyResticFailure(
  exitCode: number | null,
  stderr: string,
): BackupVerifyFailureReason {
  const text = stderr.toLowerCase();

  // Story BS-50: the wrapper's own verdict on a Google sign-in, written before any restic ran
  // (see gdriveFailureLine) — restic itself never says why Google refused.
  if (text.includes(GDRIVE_SIGNED_OUT_MARK)) return 'gdrive-signed-out';
  if (text.includes(GDRIVE_UNREACHABLE_MARK)) return 'network';

  // Story BS-23: an SFTP server whose host key is not the confirmed one (or none was
  // confirmed; or it no longer offers the confirmed key's algorithm). Before the network
  // branch — this is an identity verdict, not reachability.
  if (/knownhosts: key (?:is unknown|mismatch)|no common algorithm for host key/.test(text)) return 'host-key-mismatch';

  // restic could not start the connector at all (`exec: "rclone": executable file not found`;
  // the quotes arrive backslash-escaped inside a `--json` exit_error line).
  if (/exec: \\?"rclone\\?": executable file not found/.test(text)) return 'connector-missing';

  // Bucket/container absence is checked first: its stderr also mentions "does not exist",
  // which the repository-absent branch would otherwise swallow.
  if (BUCKET_MISSING.test(text)) {
    return 'bucket-missing';
  }
  // RU-13.4 v2 #23: restic names this cause exactly. Every caller but two reaches it on a
  // destination the owner already set up, so it reads "the repository that was there is out
  // of reach". The two exceptions decide for themselves: the connection check creates a
  // never-seen location, and reconnect means "no repository under that machine id".
  if (exitCode === 10) return 'repository-missing';
  if (exitCode === 12 || /wrong password or no key found/.test(text)) return 'credentials-rejected';
  if (
    /no credentials found|accessdenied|access denied|invalidaccesskeyid|signaturedoesnotmatch|403 forbidden|invalid credentials|not logged in|login incorrect|unable to authenticate|401 unauthorized/.test(
      text,
    )
  ) {
    return 'credentials-rejected';
  }
  if (exitCode === 11 || /repository is already locked|unable to create lock|locked exclusively/.test(text)) {
    return 'repo-locked';
  }
  if (/no such host|connection refused|i\/o timeout|network is unreachable|dial tcp|tls handshake|temporary failure in name resolution/.test(text)) {
    return 'network';
  }
  if (/permission denied|operation not permitted|access is denied|eacces|eperm|read-only file system/.test(text)) {
    return 'permission-denied';
  }
  // The same absence without exit code 10 (restic before 0.17 exits 1).
  if (reportsAbsentRepository(text)) return 'repository-missing';
  return 'unknown';
}

/**
 * Split a growing byte stream into complete lines.
 *
 * Chunk boundaries fall wherever the OS pipe decides, so a JSON progress line routinely
 * arrives in two pieces; emitting per chunk would hand the parser fragments. The remainder is
 * held until a newline completes it, and whatever is left at close is flushed as a final line.
 */
function createLineSplitter(emit: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = '';
  return {
    push(chunk: string) {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        emit(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
    },
    flush() {
      if (buffer.length > 0) {
        emit(buffer.replace(/\r$/, ''));
        buffer = '';
      }
    },
  };
}

/**
 * The real process seam.
 *
 * Exported for tests: line reassembly across pipe-chunk boundaries and the stderr tail cap are
 * both easy to get subtly wrong, and neither is observable through the injected stand-in that
 * every other test uses. Exporting it does not widen the command surface — the whitelist is
 * enforced in {@link ResticService.run}, which is where argv is judged and where the
 * exhaustive test looks.
 */
export const defaultResticSpawn: ResticSpawn = (binaryPath, argv, env, signal, hooks) =>
  new Promise<ResticProcessResult>((resolve) => {
    // stdin is closed on purpose: with an open pipe restic waits at its interactive password
    // prompt whenever RESTIC_PASSWORD is absent, and the request hangs instead of failing.
    // `signal` makes Node send SIGTERM on abort; the escalation below makes sure it ends.
    const child = spawn(binaryPath, [...argv], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(signal ? { signal } : {}),
    });
    let stdout = '';
    let stderr = '';

    // With a line hook the caller consumes output as it arrives and the accumulated copy is
    // dead weight — for `backup` it is also unbounded, so it is simply not kept.
    const stdoutSplitter = hooks?.onStdoutLine ? createLineSplitter(hooks.onStdoutLine) : undefined;
    const stderrSplitter = hooks?.onStderrLine ? createLineSplitter(hooks.onStderrLine) : undefined;

    child.stdout?.on('data', (chunk) => {
      if (exited) armDrain();
      if (stdoutSplitter) stdoutSplitter.push(String(chunk));
      else stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (exited) armDrain();
      const text = String(chunk);
      stderrSplitter?.push(text);
      // stderr is always accumulated — failure classification reads it — but only the tail.
      stderr = (stderr + text).slice(-STDERR_RETAIN_CHARS);
    });

    let spawnError = '';
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let abandonTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    const clearEndTimers = () => {
      clearTimeout(killTimer);
      clearTimeout(abandonTimer);
      clearTimeout(drainTimer);
    };
    const settle = (result: ResticProcessResult) => {
      if (settled) return;
      settled = true;
      clearEndTimers();
      signal?.removeEventListener('abort', onAbort);
      stdoutSplitter?.flush();
      stderrSplitter?.flush();
      resolve(result);
    };
    // Escalation for a child that outlives the abort's SIGTERM — see ABORT_KILL_GRACE_MS.
    const onAbort = () => {
      killTimer = setTimeout(() => {
        if (settled || child.pid === undefined) return;
        log.warn(`restic (pid ${child.pid}) still running ${ABORT_KILL_GRACE_MS}ms after abort — SIGKILL`);
        child.kill('SIGKILL');
        abandonTimer = setTimeout(() => {
          log.warn(`restic (pid ${child.pid}) did not exit after SIGKILL — settling without it`);
          settle({ code: null, stdout, stderr: `${stderr}${spawnError}` });
        }, KILLED_SETTLE_GRACE_MS);
      }, ABORT_KILL_GRACE_MS);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    // An 'error' on a child that DID start is not its end: an abort fires 'error' the moment
    // the kill signal is sent, while restic (POSIX) is still finishing its writes. Settling
    // there would release the in-place restore's write guard and the run lock early
    // (RU-13.4 v2 #10), so a started child settles on 'close' alone. A child that never
    // started (ENOENT, EACCES) has no pid and may never emit 'close' — that one settles now.
    child.on('error', (err) => {
      if (child.pid === undefined) {
        settle({ code: null, stdout, stderr: `${stderr}${err.message}` });
        return;
      }
      spawnError = err.message;
    });
    // restic has exited: the kill escalation is moot, and a grandchild still holding the pipes
    // must not stand in for it — see EXIT_DRAIN_GRACE_MS.
    // The wait restarts on every chunk, so output restic left in the pipe is still read in full.
    const armDrain = () => {
      clearTimeout(drainTimer);
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle({ code: exitCode, stdout, stderr: `${stderr}${spawnError}` });
      }, EXIT_DRAIN_GRACE_MS);
    };
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(killTimer);
      clearTimeout(abandonTimer);
      armDrain();
    });
    child.on('close', (code) => settle({ code, stdout, stderr: `${stderr}${spawnError}` }));
  });

class ResticService {
  private readonly spawnRestic: ResticSpawn;
  private readonly verifyLegTimeoutMs: number;

  /**
   * Never final. A miss is retried after a cooldown and a cached hit whose file has vanished
   * is dropped — restic can be installed or removed while the server runs, and the answer has
   * to follow reality without a restart.
   */
  private resolvedResticPath: string | null = null;
  private missedResolveAt = 0;
  /** The PATH lookup in flight — concurrent resolutions share it instead of each spawning one. */
  private pathLookup: Promise<string | null> | null = null;
  /** Bumped by {@link invalidateResolvedPath}: a lookup started before it must not write the cache. */
  private resolveGeneration = 0;

  constructor(deps: ResticServiceDeps = {}) {
    this.spawnRestic = deps.spawnRestic ?? defaultResticSpawn;
    this.verifyLegTimeoutMs = deps.verifyLegTimeoutMs ?? VERIFY_LEG_TIMEOUT_MS;
  }

  /** Drop the cached path so the next call re-resolves. Used by manual-path save and rescan. */
  invalidateResolvedPath(): void {
    this.resolvedResticPath = null;
    this.missedResolveAt = 0;
    this.pathLookup = null;
    this.resolveGeneration += 1;
  }

  /**
   * Resolve the restic binary: owner-supplied manual path, then the Hammoc-managed
   * download at `~/.hammoc/bin`, then the server PATH.
   *
   * The managed binary outranks PATH on purpose: the owner who clicked "install" chose the
   * version Hammoc pinned and verified, and a stray older binary on PATH must not silently
   * shadow it. It sits BELOW the manual path for the same reason the manual path exists at
   * all — an explicit owner-typed location is the strongest statement of intent there is.
   *
   * The manual and managed paths are checked with `fs.existsSync` only — the same treatment
   * `resolveCommandOnServerPathAsync` gives an absolute path — and neither is cached: existence
   * checks are cheap, and the managed file can appear mid-process (that is the whole point
   * of the install button).
   */
  async resolveResticPath(): Promise<string | null> {
    const settings = await backupSettingsService.getSummary();
    if (settings.manualResticPath) {
      return fs.existsSync(settings.manualResticPath) ? settings.manualResticPath : null;
    }

    const managed = getManagedResticPath();
    if (fs.existsSync(managed)) return managed;

    if (this.resolvedResticPath !== null) {
      if (this.resolvedResticPath === '') {
        if (Date.now() - this.missedResolveAt < RESTIC_RESOLVE_MISS_TTL) return null;
        this.resolvedResticPath = null;
      } else if (fs.existsSync(this.resolvedResticPath)) {
        return this.resolvedResticPath;
      } else {
        this.resolvedResticPath = null;
      }
    }

    if (!this.pathLookup) {
      const lookup = this.lookUpResticOnPath().finally(() => {
        if (this.pathLookup === lookup) this.pathLookup = null;
      });
      this.pathLookup = lookup;
    }
    return this.pathLookup;
  }

  /**
   * The server-PATH leg of {@link resolveResticPath}. Asynchronous on purpose (RU-13.4 v2 #22):
   * every backup entry point resolves through here, and on a server without restic the miss
   * is retried every RESTIC_RESOLVE_MISS_TTL — a synchronous `where.exe`/`which` held the whole
   * event loop (chat streams, every API) for up to its 5s cap each time.
   */
  private async lookUpResticOnPath(): Promise<string | null> {
    const generation = this.resolveGeneration;
    const { resolved } = await resolveCommandOnServerPathAsync('restic');
    if (generation !== this.resolveGeneration) return resolved; // invalidated meanwhile — a newer lookup owns the cache
    if (resolved) {
      this.resolvedResticPath = resolved;
      return resolved;
    }
    this.resolvedResticPath = ''; // miss — retried after RESTIC_RESOLVE_MISS_TTL
    this.missedResolveAt = Date.now();
    return null;
  }

  /**
   * Folder holding the network-storage connector (Story BS-23), or null when it is not
   * installed. Only the Hammoc-managed download counts: it is the pinned version the NAS
   * round-trips were measured against, and a plain existence check needs no cache. An rclone
   * that happens to be on the server PATH still works — restic finds it by name — but it
   * does not satisfy readiness; the install button is one click.
   */
  private resolveConnectorDir(): string | null {
    const managed = getManagedRclonePath();
    return fs.existsSync(managed) ? path.dirname(managed) : null;
  }

  // ── the single gateway ──

  /**
   * The one place argv is judged, and the one place a restic process is created.
   *
   * Two branches, in this order:
   *   1. argv equals VERSION_PROBE_ARGV **element for element** → allowed (the fixed exception)
   *   2. argv[0] is in ALLOWED_SUBCOMMANDS → allowed
   * Anything else throws before a process exists.
   *
   * What is judged is the argv handed to this function — not the appearance of a string
   * anywhere in the codebase. A repo-wide grep for `forget`/`prune` would fail on day one
   * against unrelated identifiers (`observabilityService` has its own `prune`), which is why
   * the guarantee lives here and in the test that spies on this seam.
   */
  private assertArgvAllowed(argv: readonly string[]): void {
    const isVersionProbe =
      argv.length === VERSION_PROBE_ARGV.length &&
      argv.every((value, index) => value === VERSION_PROBE_ARGV[index]);
    if (isVersionProbe) return;

    const subcommand = argv[0];
    if (subcommand && (ALLOWED_SUBCOMMANDS as readonly string[]).includes(subcommand)) return;

    throw new ResticCommandRejectedError(argv);
  }

  /** Build the child environment. Secrets and the repository string travel here, never in argv. */
  private async buildEnv(
    target?: ResticTarget,
    /** `remote: false` — the version probe, which touches no repository (no Google refresh). */
    options: { remote: boolean } = { remote: true },
  ): Promise<{ env: NodeJS.ProcessEnv; secrets: string[] }> {
    // A key is the whole repository — destination, machine id and credentials together — so
    // the files are not read at all: a save landing meanwhile cannot pair the key's repository
    // with another destination's keys (RU-13.4 v2 verify16). The reconnect probe rides the
    // same path with candidate values — a failed reconnect must not have touched the files.
    let destination: BackupDestination | undefined;
    let machineId: string;
    let credentials: BackupCredentialsFile;
    if (target && isRoundKey(target)) {
      ({ destination, machineId, credentials } = target);
    } else {
      const [settings, storedCredentials] = await Promise.all([
        backupSettingsService.ensureSettings(),
        backupSettingsService.readCredentials(),
      ]);
      destination = target ?? settings.destination;
      machineId = settings.machineId;
      credentials = storedCredentials;
    }

    // The wrapper owns the RESTIC_* and AWS_* namespaces outright, so none are inherited from
    // the server's environment. An owner who uses restic personally often exports
    // RESTIC_PASSWORD_FILE, and restic ranks that above RESTIC_PASSWORD: the repository would
    // be initialised with the owner's personal password while the password Hammoc revealed
    // opens nothing (observed on 0.19.1). Inherited RESTIC_REPOSITORY_FILE likewise fails every
    // call ("-r and --repository-file are mutually exclusive"), and an inherited
    // AWS_SESSION_TOKEN would be paired with keys it does not belong to. Windows env names are
    // case-insensitive, hence the `i` flag.
    //
    // RCLONE_* is owned the same way (Story BS-23): an owner who uses rclone personally may
    // export RCLONE_CONFIG or remote definitions, and restic's rclone child would inherit them.
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(RESTIC|AWS|RCLONE)_/i.test(key)),
    );
    const secrets: string[] = [];

    if (destination) {
      env.RESTIC_REPOSITORY = buildRepositoryPath(destination, machineId);
      if (destination.kind === 's3' && destination.region) env.AWS_DEFAULT_REGION = destination.region;
    }
    if (destination?.kind === 'nas') {
      const obscured = credentials.nasPassword
        ? obscureRclonePassword(credentials.nasPassword)
        : undefined;
      Object.assign(env, buildNasRemoteEnv(destination, obscured));
      // SFTP: only the server identity the owner confirmed is accepted (an unconfirmed
      // destination pins nothing, which refuses every server — never "accept any").
      if (destination.protocol === 'sftp') {
        const knownHosts = await backupSettingsService.materializeNasKnownHosts(nasKnownHostsLine(destination));
        Object.assign(env, buildNasHostKeyEnv(destination, knownHosts));
      }
      if (credentials.nasPassword && obscured) secrets.push(credentials.nasPassword, obscured);
    }
    if (destination?.kind === 'gdrive' && options.remote) {
      // Story BS-50: the sign-in is judged HERE, before restic exists. Through the connector a
      // refused token only shows as restic retrying HTTP 500s with no cause on stderr
      // (measured), so a refusal throws GdriveAuthError and `run` answers it in words. The
      // access token handed over is fresh, so rclone refreshes only in rounds past an hour.
      const client = googleOAuthClient();
      if (!client) throw new GdriveAuthError('not-configured', 'this build carries no Google OAuth client');
      const token = await googleDriveAuthService.rcloneToken(credentials.gdriveRefreshToken);
      Object.assign(env, buildGdriveRemoteEnv(destination, client, token));
      secrets.push(token.accessToken, token.refreshToken);
    }
    if (destinationNeedsConnector(destination)) {
      env.RCLONE_CONFIG = emptyRcloneConfigPath();

      // restic starts `rclone` by name. Its own `-o rclone.program=<path>` option is not
      // usable for this: the value is shell-split and a Windows path loses its backslashes
      // (measured on 0.19.1 — `exec: "C:": executable file not found`). Putting the managed
      // folder first on PATH needs no argv at all, so the argv invariant is untouched.
      const connectorDir = this.resolveConnectorDir();
      if (connectorDir) {
        const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
        env[pathKey] = [connectorDir, env[pathKey]].filter(Boolean).join(path.delimiter);
      }
    }
    if (credentials.repositoryPassword) {
      env.RESTIC_PASSWORD = credentials.repositoryPassword;
      secrets.push(credentials.repositoryPassword);
    }
    if (credentials.s3AccessKeyId) {
      env.AWS_ACCESS_KEY_ID = credentials.s3AccessKeyId;
      secrets.push(credentials.s3AccessKeyId);
    }
    if (credentials.s3SecretAccessKey) {
      env.AWS_SECRET_ACCESS_KEY = credentials.s3SecretAccessKey;
      secrets.push(credentials.s3SecretAccessKey);
    }
    return { env, secrets };
  }

  /** Remove known secret values from text before it travels upward or into a log. */
  private scrub(text: string, secrets: string[]): string {
    let out = text;
    for (const secret of secrets) {
      if (secret.length > 0) out = out.split(secret).join('[redacted]');
    }
    return out;
  }

  private async run(
    argv: readonly string[],
    target?: ResticTarget,
    options: ResticRunOptions = {},
  ): Promise<ResticProcessResult> {
    this.assertArgvAllowed(argv);

    const binaryPath = await this.resolveResticPath();
    if (!binaryPath) {
      return { code: null, stdout: '', stderr: 'restic binary not found' };
    }

    const isVersionProbe =
      argv.length === VERSION_PROBE_ARGV.length && argv.every((value, index) => value === VERSION_PROBE_ARGV[index]);
    let built: { env: NodeJS.ProcessEnv; secrets: string[] };
    try {
      built = await this.buildEnv(target, { remote: !isVersionProbe });
    } catch (err) {
      // Story BS-50: a Google Drive sign-in that could not be turned into a token. No restic
      // process exists; the line below is what the classifier and the summary read.
      if (err instanceof GdriveAuthError) return { code: null, stdout: '', stderr: gdriveFailureLine(err) };
      throw err;
    }
    const { env, secrets } = built;
    log.debug(`restic ${argv.join(' ')}`); // argv only — env carries secrets and is never logged

    // One controller drives the child, fed by up to two independent sources: the per-call time
    // cap and the caller's cancellation. They are kept separate at the wrapper's surface
    // because `backup` has a cancel signal and deliberately has no cap, and folding them into
    // one option would make that combination unexpressible.
    const wantsAbort = options.timeoutMs !== undefined || options.cancelSignal !== undefined;
    const controller = wantsAbort ? new AbortController() : undefined;

    // `timedOut` is set only by the cap's own timer. Both sources abort the same controller,
    // so `signal.aborted` alone cannot tell a cap expiry from an owner cancellation — and only
    // the former should be reported as a network failure.
    let timedOut = false;
    const timeoutTimer =
      controller && options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, options.timeoutMs)
        : undefined;
    const onCancel = () => controller?.abort();
    options.cancelSignal?.addEventListener('abort', onCancel, { once: true });
    if (options.cancelSignal?.aborted) controller?.abort();

    const hooks: ResticSpawnHooks | undefined = options.onLine
      ? {
          // Scrub BEFORE the line leaves the wrapper. Everything downstream — progress state,
          // socket payloads, notification bodies — inherits this one guarantee instead of each
          // re-deriving it.
          onStdoutLine: (line) => options.onLine?.(this.scrub(line, secrets), 'stdout'),
          onStderrLine: (line) => options.onLine?.(this.scrub(line, secrets), 'stderr'),
        }
      : undefined;

    let result: ResticProcessResult;
    try {
      result = await this.spawnRestic(binaryPath, argv, env, controller?.signal, hooks);
    } finally {
      clearTimeout(timeoutTimer);
      options.cancelSignal?.removeEventListener('abort', onCancel);
    }
    if (timedOut) log.warn(`restic ${argv[0]} exceeded ${options.timeoutMs}ms — process killed`);

    return {
      code: result.code,
      stdout: this.scrub(result.stdout, secrets),
      stderr: this.scrub(result.stderr, secrets),
      ...(timedOut ? { timedOut: true as const } : {}),
    };
  }

  // ── public surface ──

  /**
   * Binary health (AC1). Runs the fixed-argv version probe — this method takes no parameters,
   * because a parameter here is exactly how a general-purpose exec function gets born.
   */
  async getBinaryStatus(): Promise<BackupBinaryStatus> {
    const platform = process.platform;
    const install =
      platform === 'win32'
        ? DEFAULT_BACKUP_SETUP_COMMANDS.win32
        : platform === 'darwin'
          ? DEFAULT_BACKUP_SETUP_COMMANDS.darwin
          : DEFAULT_BACKUP_SETUP_COMMANDS.linux;

    const settings = await backupSettingsService.getSummary();
    const binaryPath = await this.resolveResticPath();
    const connectorInstalled = this.resolveConnectorDir() !== null;
    if (!binaryPath) {
      return {
        installed: false,
        minVersion: MIN_RESTIC_VERSION,
        setupCommands: { install },
        connectorInstalled,
        gdriveAvailable: googleOAuthClient() !== null,
      };
    }

    // Capped like every other probe (RU-13.4 v2 #15): the manual path accepts any file, and a
    // binary that never answers would otherwise hang the status screen and — awaited inside
    // the run/restore preparation lock — every later backup and restore with it. A capped-out
    // probe reports no version, which readiness reads as "not supported".
    const result = await this.run(VERSION_PROBE_ARGV, undefined, { timeoutMs: this.verifyLegTimeoutMs });
    const raw = result.timedOut ? '' : `${result.stdout}${result.stderr}`.trim();
    const parsed = parseResticVersion(raw);

    return {
      installed: true,
      resolvedPath: binaryPath,
      ...(raw ? { version: raw.split(/\r?\n/)[0] } : {}),
      ...(parsed ? { versionSupported: versionAtLeast(parsed, MIN_RESTIC_VERSION) } : {}),
      minVersion: MIN_RESTIC_VERSION,
      setupCommands: { install },
      ...(settings.manualResticPath ? { manualPath: true } : {}),
      connectorInstalled,
      gdriveAvailable: googleOAuthClient() !== null,
    };
  }

  /**
   * `restic snapshots --no-lock --json` — the lock-free repository read (Story 49.2 AC8).
   *
   * Three callers, one method: the connection round-trip below, the pre-run first-backup
   * determination, and Story 49.4's machine cross-check. Built here so 49.4 extends rather
   * than reinvents.
   *
   * `--no-lock` is load-bearing, not an optimization. On an append-only destination restic
   * cannot remove a lock file (removal is a delete, which the policy forbids), so any command
   * that takes one and is then cut off leaves it behind forever — which is precisely what the
   * old `check`-based verification did once the repository grew past the 60s cap. A read that
   * never takes a lock cannot leave one, and it works even when a stale lock is already there
   * (measured, spike §0.4e).
   *
   * A parse failure comes back as `ok: false`, not an exception: this is a probe, and a probe
   * that throws turns a diagnosable "unknown" into a 500.
   *
   * The verification time cap applies **by default** rather than on request. Every caller wants
   * it — an unreachable destination keeps restic retrying for many minutes, which would hang a
   * verification request or wedge the runner's preparation lock — and defaulting it here keeps
   * `VERIFY_LEG_TIMEOUT_MS` private to this module instead of making each caller carry the
   * number. Cutting this call short is free: it holds no lock, so there is nothing to leave behind.
   */
  async listSnapshots(target?: ResticTarget, options?: ResticRunOptions): Promise<ResticSnapshotListResult> {
    const result = await this.run(['snapshots', '--no-lock', '--json'], target, {
      ...options,
      // Not a plain spread on purpose: a caller passing `{ timeoutMs: undefined }` would
      // otherwise erase the default cap this method promises above (QA REL-001's recurrence path).
      timeoutMs: options?.timeoutMs ?? this.verifyLegTimeoutMs,
    });
    if (result.code !== 0) {
      return {
        ok: false,
        raw: result,
        reason: resticFailureReason(result),
        ...(summarizeStderr(result.stderr) ? { errorMessage: summarizeStderr(result.stderr) } : {}),
      };
    }
    try {
      const parsed = JSON.parse(result.stdout) as ResticSnapshot[];
      if (!Array.isArray(parsed)) throw new Error('snapshots output is not an array');
      return { ok: true, raw: result, snapshots: parsed };
    } catch (err) {
      return {
        ok: false,
        raw: result,
        reason: 'unknown',
        errorMessage: `unparseable snapshots output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * `restic backup` — the one and only way this codebase creates a snapshot.
   *
   * The parameters are the *plan's output* plus the two streaming concerns. The machine id is
   * never taken from the caller: the wrapper reads it from settings, because a caller that can
   * name the host and tag is a caller that can write a snapshot under another machine's
   * identity — and hard constraint 3 ("restore only on the same machine") is enforced entirely
   * by those two fields being trustworthy. The round's planned machine id is only compared with
   * it: when a reconnect adopted another identity after the round was planned, the round can
   * neither write under the old identity nor move to a repository it did not plan, so it ends
   * without spawning (RU-13.4 v2 #25).
   *
   * argv notes:
   *  - `--json` is a global option, placed after the subcommand (see the argv invariant).
   *  - `--group-by host` is not cosmetic. restic picks the parent snapshot by matching host
   *    **and the exact target-path list** by default, so adding one project or one new
   *    top-level entry orphans the parent and the round re-reads every file, reporting all of
   *    them as new. Measured on 0.19.1: adding a single path took a round from 0-new/8-unmodified
   *    to 8-new/0-unmodified, and `--group-by host` restored it (spike §0.2).
   *  - No time cap, ever. A first backup is hours of legitimate work; 49.1 asserted this in a
   *    test and that assertion stands.
   */
  async backup(
    input: ResticBackupInput,
    options: Pick<ResticRunOptions, 'cancelSignal' | 'onLine'> = {},
  ): Promise<ResticProcessResult> {
    const machineId = await backupSettingsService.getMachineId();
    if (input.repository.machineId !== machineId) {
      return {
        code: null,
        stdout: '',
        stderr: 'machine identity changed after this round was planned; the next round uses the new one',
      };
    }
    const argv = [
      'backup',
      '--json',
      '--group-by',
      'host',
      '--host',
      machineId,
      '--tag',
      `machine:${machineId}`,
      '--files-from-verbatim',
      input.fileListPath,
      ...input.excludePatterns.flatMap((pattern) => ['--exclude', pattern]),
    ];
    return this.run(argv, input.repository, options);
  }

  /**
   * `restic restore <snap>:<subtree> --json --no-lock --target <dir>` (Story 49.4 Task 2.1).
   *
   * Always the SUBTREE form — see {@link ResticRestoreInput} for why the full-tree form is
   * not offered. argv notes:
   *  - `--json`/`--no-lock` are global options placed after the subcommand (the argv invariant).
   *  - `--no-lock` is load-bearing, not hygiene: a restore cut off mid-run otherwise leaves a
   *    lock behind, and on an append-only destination nothing can remove it (measured — with
   *    the flag, a cancelled restore left zero locks; spike 49.4 §0.1).
   *  - **No time cap, ever** — a multi-GB restore is hours of legitimate work, the same policy
   *    `backup` has. The caller's cancel signal is the only way to stop it.
   *  - Include patterns are subtree-root-anchored (`/backup.json`). A bare pattern matches at
   *    every depth (spike 49.4 §0.4), the same trap 49.2 measured for excludes.
   */
  async restore(
    input: ResticRestoreInput,
    options: Pick<ResticRunOptions, 'cancelSignal' | 'onLine'> = {},
  ): Promise<ResticProcessResult> {
    const argv = [
      'restore',
      `${input.snapshotId}:${input.subtree}`,
      '--json',
      '--no-lock',
      '--target',
      input.targetDir,
      ...(input.includePaths ?? []).flatMap((pattern) => ['--include', pattern]),
    ];
    // The round's key: the snapshot was picked from this repository's listing (RU-13.4 v2 verify16).
    return this.run(argv, input.repository, options);
  }

  /**
   * `restic diff <from> <to> --json --no-lock` (Story 49.4 Task 2.2).
   *
   * Output is consumed through the line callback — a mass-deletion diff is tens of thousands
   * of `change` lines, and accumulating them into one string is exactly what the streaming
   * seam exists to avoid. The aggregation itself lives in `utils/backupDiff.ts` (one pure
   * module, shared with Story 49.5's detection).
   *
   * Time-capped by default at {@link DIFF_TIMEOUT_MS} — a diff fetches tree blobs from the
   * destination, so a dead endpoint would otherwise keep restic retrying forever. Cutting a
   * diff short is free: with `--no-lock` there is nothing to leave behind.
   */
  async diff(
    fromSnapshotId: string,
    toSnapshotId: string,
    options: ResticRunOptions = {},
    /** The repository both snapshots live in — a round's key; absent = the configured one. */
    repository?: BackupRoundKey,
  ): Promise<ResticProcessResult> {
    return this.run(['diff', fromSnapshotId, toSnapshotId, '--json', '--no-lock'], repository, {
      ...options,
      timeoutMs: options.timeoutMs ?? DIFF_TIMEOUT_MS,
    });
  }

  /**
   * `restic stats --json --no-lock --mode raw-data` — repository occupancy (Story 49.6 AC1).
   *
   * The ONLY wrapper method Story 49.6 adds; `forget`/`prune`/`unlock` deliberately have no
   * method here whatever the capacity numbers say (hard constraint 1 — the same line 49.1
   * held when the stale-lock verdict landed). Cleanup exists in this codebase exclusively as
   * display-only strings (`utils/backupMaintenanceGuidance.ts`).
   *
   * argv notes (all settled by spike 49.6):
   *  - `raw-data` because it answers "how big has the repository grown" — post-dedup,
   *    post-compression occupancy, within 3% of measured disk usage. The default mode sums
   *    restore sizes across snapshots and grows with snapshot count, not with the repository.
   *  - `--no-lock` because taking even a shared lock is a WRITE: on an append-only
   *    destination a stats cut off at the cap would leave its own lock behind forever, and a
   *    lock-free read keeps working under a stale exclusive lock (49.1 §4.2(d), re-measured
   *    for stats in spike 49.6 §3).
   *  - Time-capped by default at {@link STATS_TIMEOUT_MS} — the diff rationale verbatim.
   */
  async stats(options?: ResticRunOptions): Promise<ResticStatsResult> {
    const result = await this.run(['stats', '--json', '--no-lock', '--mode', 'raw-data'], undefined, {
      ...options,
      timeoutMs: options?.timeoutMs ?? STATS_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      return {
        ok: false,
        raw: result,
        reason: resticFailureReason(result),
        ...(summarizeStderr(result.stderr) ? { errorMessage: summarizeStderr(result.stderr) } : {}),
      };
    }
    try {
      const parsed = JSON.parse(result.stdout) as ResticRawDataStats;
      if (typeof parsed?.total_size !== 'number') throw new Error('stats output has no total_size');
      return { ok: true, raw: result, stats: parsed };
    } catch (err) {
      return {
        ok: false,
        raw: result,
        reason: 'unknown',
        errorMessage: `unparseable stats output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** `restic init` — creates the repository. */
  async initRepository(
    destination?: BackupDestination,
    options?: ResticRunOptions,
  ): Promise<ResticProcessResult> {
    return this.run(['init'], destination, options);
  }

  /**
   * Connection round-trip (49.1 AC6, revised by 49.2 AC8).
   *
   * `snapshots --no-lock --json` runs first. If it reports the repository is absent (exit 10),
   * `init` creates it. The order matters: probing with `init` first would aim a creation command
   * at an existing repository — restic refuses, but the intent would already be wrong, and "it
   * happens to be rejected" is not a safety property.
   *
   * **Why the first leg is no longer `check`** (49.1 QA finding REL-002). `check` takes an
   * exclusive lock the moment it starts. Cut it off at the 60s cap and the lock survives — and
   * on an append-only destination nothing can remove it, because removal is a delete. So the
   * old shape was fine only while the repository stayed small enough for `check` to finish in
   * under a minute. Story 49.2 is what fills the repository, so it is also what would have
   * turned every re-verification into a permanent `repo-locked`. A lock-free read cannot start
   * that failure mode, and it answers the same question (can I reach and decrypt this
   * repository?) — measured to produce the identical exit codes for both the absent-repository
   * and wrong-password cases (spike 49.2 §0.6).
   *
   * **What is given up.** `check` implicitly proved *write* access by creating that lock; a
   * lock-free read proves only read access. A credential that can read but not write now gets
   * through verification and fails at the first backup with `permission-denied` instead. That
   * trade is worth taking: a wrong-looking error on the first backup is recoverable, whereas a
   * verification that bricks itself with an unremovable lock is not.
   *
   * Each leg is time-capped (VERIFY_LEG_TIMEOUT_MS). A leg that hits the cap is reported as
   * `'network'` straight away — its stderr is only restic's retry chatter, and reading it as
   * "repository absent" would fire `init` at a destination that never answered. The one cause
   * read from it is a missing bucket ({@link resticFailureReason}, RU-13.4 v2 #28) — restic
   * retries that until the cap, and naming it never leads to `init`.
   *
   * The whole round-trip runs inside {@link backupSettingsService.whileVerifying}: until it
   * answers, an unverified destination is "not judged yet", not "failed" (RU-13.5 v2
   * verify11 #18).
   */
  async verifyConnection(destination?: BackupDestination): Promise<BackupVerifyResult> {
    return backupSettingsService.whileVerifying(() => this.runVerification(destination));
  }

  private async runVerification(destination?: BackupDestination): Promise<BackupVerifyResult> {
    // The destination this round-trip is about, fixed up front: the verdict is recorded only
    // while it is still the configured one (RU-13.4 v2 #11).
    const target = destination ?? (await backupSettingsService.getSummary()).destination;
    const binary = await this.getBinaryStatus();
    if (!binary.installed) {
      await backupSettingsService.clearVerified(target);
      return { ok: false, reason: 'binary-missing' };
    }
    if (binary.versionSupported === false) {
      await backupSettingsService.clearVerified(target);
      return { ok: false, reason: 'version-unsupported' };
    }
    // Story BS-23/BS-50: a connector round-trip without the connector would only produce
    // restic's "exec rclone not found" after its retry chain — name the one blocking axis up front.
    if (destinationNeedsConnector(target) && !binary.connectorInstalled) {
      await backupSettingsService.clearVerified(target);
      return { ok: false, reason: 'connector-missing' };
    }

    const legOptions: ResticRunOptions = { timeoutMs: this.verifyLegTimeoutMs }; // `init` leg; the listing leg caps itself
    const fail = async (result: ResticProcessResult): Promise<BackupVerifyResult> => {
      await backupSettingsService.clearVerified(target);
      return {
        ok: false,
        reason: resticFailureReason(result),
        errorMessage: summarizeStderr(result.stderr),
      };
    };

    const listed = await this.listSnapshots(target);
    if (listed.ok) {
      await backupSettingsService.markVerified(Date.now(), target);
      return { ok: true };
    }

    const probe = listed.raw;
    const repositoryAbsent =
      !probe.timedOut &&
      (probe.code === 10 || reportsAbsentRepository(probe.stderr));
    if (!repositoryAbsent) return fail(probe);

    // A repository this machine has seen here is not "absent", it is out of reach — an
    // unplugged disk leaves its empty mount point behind, and `init` there would start a new
    // repository on the wrong filesystem (RU-13.4 v2 #16). Only a never-seen location is created.
    if (target && (await backupSettingsService.hasConfirmedRepository(target))) {
      await backupSettingsService.clearVerified(target);
      return { ok: false, reason: 'repository-missing' };
    }

    const created = await this.initRepository(target, legOptions);
    if (created.code === 0) {
      await backupSettingsService.markVerified(Date.now(), target);
      return { ok: true };
    }
    return fail(created);
  }

  /**
   * Story 49.4 (AC9): reconnect to an EXISTING repository after home loss.
   *
   * The founding scenario locks itself out structurally: `~/.hammoc` gone means a fresh
   * machine id (different repository path) and a freshly minted password (the old one had no
   * input channel until now) — so the machine gate correctly calls its own old snapshots
   * foreign, forever. This method is the doorway back, and it is deliberately narrow:
   *
   *   1. Probe with CANDIDATE credentials only — `snapshots --no-lock` (60s cap), nothing
   *      persisted yet. A failed reconnect leaves the existing settings untouched.
   *   2. Adopt ONLY on path evidence — some snapshot's recorded home must be the current
   *      home (the same judgment AC3's gate uses). A repository whose snapshots point at a
   *      different home is a different machine: refuse and point at migration.
   *
   * Failure classification is 49.1's `classifyResticFailure` verbatim (measured: wrong
   * password → 12 → `credentials-rejected`, absent machine-id path → 10; spike 49.4 §0.8).
   */
  async reconnectRepository(
    // Story BS-50: the controller swaps the request's `gdriveLogin` for the sign-in's token.
    request: Omit<BackupReconnectRequest, 'gdriveLogin'> & { gdriveRefreshToken?: string },
  ): Promise<BackupReconnectResponse> {
    const binary = await this.getBinaryStatus();
    if (!binary.installed) return { ok: false, rejected: 'binary-missing' };
    if (binary.versionSupported === false) return { ok: false, rejected: 'version-unsupported' };
    if (destinationNeedsConnector(request.destination) && !binary.connectorInstalled) {
      return { ok: false, rejected: 'connector-missing' };
    }

    let machineId = request.machineId;
    if (!machineId) {
      if (request.destination.kind !== 'local') {
        // S3 and NAS offer no free listing — the owner reads the folder name off the bucket
        // console or the NAS's file browser (MANUAL documents the steps) and submits it.
        return { ok: false, rejected: 'machine-id-required' };
      }
      const candidates = await backupSettingsService.discoverLocalMachineIds(
        request.destination.path,
      );
      if (candidates.length !== 1) return { ok: false, rejected: 'machine-id-required' };
      machineId = candidates[0];
    }

    const secrets = {
      ...(request.s3AccessKeyId ? { s3AccessKeyId: request.s3AccessKeyId } : {}),
      ...(request.s3SecretAccessKey ? { s3SecretAccessKey: request.s3SecretAccessKey } : {}),
      ...(request.nasPassword ? { nasPassword: request.nasPassword } : {}),
      ...(request.gdriveRefreshToken ? { gdriveRefreshToken: request.gdriveRefreshToken } : {}),
    };
    const listed = await this.listSnapshots({
      destination: request.destination,
      machineId,
      credentials: { repositoryPassword: request.password, ...secrets },
    });
    if (!listed.ok) {
      return {
        ok: false,
        // RU-13.4 v2 #23: here an absent repository is the machine id (or destination) the
        // owner typed, not a repository that went out of reach — its own wording.
        rejected: listed.reason === 'repository-missing' ? 'repository-not-found' : listed.reason,
        ...(listed.errorMessage ? { errorMessage: listed.errorMessage } : {}),
      };
    }
    if (listed.snapshots.length === 0) {
      // An empty repository cannot testify about its machine — adopting it would be blind,
      // and there is nothing in it to restore anyway.
      return { ok: false, rejected: 'no-snapshots' };
    }
    const evidence = listed.snapshots.some((snapshot) =>
      backupSettingsService.pathEvidenceMatchesCurrentHome(snapshot.paths),
    );
    if (!evidence) return { ok: false, rejected: 'path-evidence-mismatch' };

    const settings = await backupSettingsService.adoptReconnected({
      destination: request.destination,
      machineId,
      password: request.password,
      secrets,
    });
    return { ok: true, settings, snapshotCount: listed.snapshots.length };
  }
}

/**
 * Condense stderr to a debug aid.
 *
 * Never the raw stream: restic echoes the repository string (endpoint, bucket) and, on some
 * backends, parts of a rejected credential. Only `Fatal:` lines survive, truncated — enough to
 * tell two failures apart, not enough to carry a secret onward. The wrapper has already
 * scrubbed known secret values before this runs; this is the second layer.
 *
 * A connector line outranks `Fatal:` (Story BS-23): through the rclone backend restic's fatal
 * line is the same for every cause, and the `rclone: … CRITICAL:` line is the one that tells
 * two failures apart. Its timestamp prefix is dropped.
 *
 * A `--json` run writes its failures as JSON lines instead (RU-13.4 v2 #26): the fatal cause is
 * an `exit_error` line's `message` — it outranks a plain `Fatal:` line — and a per-item `error`
 * line contributes only its message text. Neither is ever shown as raw JSON, and a file that
 * could not be read no longer hides the fatal cause that ended the run.
 */
function summarizeStderr(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim());
  const connector = lines
    .map((line) => /^rclone: .*?CRITICAL: (.+)$/.exec(line)?.[1])
    .find((message) => message !== undefined);
  const json = lines.map(readJsonFailureLine);
  const exitError = json.find((entry) => entry?.type === 'exit_error')?.message;
  const fatal = lines.find((line) => /^fatal:/i.test(line));
  const anyLine = lines
    .map((line, index) => (json[index] ? json[index]!.message : line))
    .find((line) => line.length > 0);
  const chosen = (connector ?? exitError ?? fatal ?? anyLine ?? '').trim();
  if (!chosen) return undefined;
  return chosen.length > 300 ? `${chosen.slice(0, 300)}…` : chosen;
}

/**
 * A restic `--json` failure line — `{"message_type":"exit_error","message":"Fatal: …"}` or
 * `{"message_type":"error","error":{"message":"…"},…}` (0.19.1) — as its type and message
 * text. Anything else (plain text, other JSON, a broken object) is undefined.
 */
function readJsonFailureLine(line: string): { type: 'exit_error' | 'error'; message: string } | undefined {
  if (!line.startsWith('{')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as { message_type?: unknown; message?: unknown; error?: unknown };
  if (record.message_type === 'exit_error') {
    return typeof record.message === 'string' && record.message.trim()
      ? { type: 'exit_error', message: record.message.trim() }
      : undefined;
  }
  if (record.message_type === 'error') {
    const nested = record.error;
    const message =
      typeof nested === 'string'
        ? nested
        : nested && typeof nested === 'object' && typeof (nested as { message?: unknown }).message === 'string'
          ? (nested as { message: string }).message
          : undefined;
    return message?.trim() ? { type: 'error', message: message.trim() } : undefined;
  }
  return undefined;
}

export { summarizeStderr };
export const resticService = new ResticService();
export { ResticService };
