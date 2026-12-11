/**
 * Orphan engine cleanup (Story 54.1, AC2 — the RU-14 7th-pass handover: a
 * crashed server's engine could keep a turn running before any transcript
 * exists, where the runner's quiet-transcript wait has nothing to judge by).
 *
 * Server-global, not runner-specific. Every server run appends itself to a
 * run record under the Hammoc home. One home has ONE live server (the
 * data-folder lock, dataFolderLock.ts — RU-13.1 v2 #45); the record is still
 * a SET because the runs that ended abnormally stay on it until a boot
 * examines them. At boot the record's DEAD runs are examined and their
 * engines cleaned up.
 *
 * Measured 2026-09-26 (win32, SDK 0.3.280 — contract ⑥ "54.1 확정 사항"):
 *  · the SDK spawns the engine as a direct, non-detached child, and Node puts
 *    such children in a kill-on-close job object — force-killing the server
 *    took the engine down with it at once (the turn never finished). So on
 *    Windows this is a safety net for engines that escaped the job;
 *  · an engine that DOES outlive its parent (spawned outside the job) keeps
 *    writing its turn to the end, and its ParentProcessId still names the
 *    dead server — the criterion used here;
 *  · POSIX has no job object and re-parents orphans (to init or a
 *    subreaper), so the parent link is gone — and an orphan engine keeps
 *    its turn running. Story 54.1 only LISTED them (no Hammoc marker to
 *    tell them by); the engine record below is that marker, so POSIX now
 *    cleans up exactly like Windows (RU-14.3 v2 #4, owner decision
 *    2026-10-27 — measured on Linux in Docker: a SIGKILLed server's engine
 *    survives re-parented, and the next boot kills it).
 *
 * A runner's recovery judgment waits for the boot cleanup
 * (orphanCleanupSettled): an orphan still running the very turn being
 * judged would otherwise look "stopped" to the quiet-transcript wait during
 * a long tool call, and the resumed turn would run beside it.
 *
 * Engine identity (RU-15.1 v2 #12, owner decision 2026-10-27): an orphan is
 * claimed by WHO IT IS, never guessed from a name, a time and a dead parent
 * pid — a dead run's pid recycled by an unrelated process that spawned its
 * own claude.exe and exited looked exactly like a true orphan. While a server
 * runs, every engine launch (Claude SDK / CLI, Codex) asks for an engine
 * census: the server's own engine processes — read off the process table
 * while the server is alive, so its pid cannot belong to anyone else — are
 * recorded as pid + name + start time in this run's engine record. At boot a
 * dead run's orphans are exactly the processes still matching that record.
 *
 * Safety (every one required): the current server pid is never touched; a
 * run counts as dead only when its pid is gone or now belongs to a process
 * started at another time; an engine is claimed only when it matches an
 * identity the dead run recorded; the kill re-verifies pid + name + start
 * time (killSnapshotSurvivors). An engine the run never got to record (a
 * crash within the census delay of its launch) is left alone — a missed
 * cleanup, never a wrong kill.
 * Scope: the engine process itself — its background descendants follow the
 * engine-teardown policy (`backgroundProcessSurvival`).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandRunner, ProcIdentity, ProcessTableRow, ReaperPlatform } from '../utils/engineProcessReaper.js';
import { createLogger } from '../utils/logger.js';
import { removeLockIfStill, sleepSync, takeOverStaleLock } from '../utils/staleLockFile.js';

const log = createLogger('orphanEngineCleanup');

/** The process-table toolkit, loaded on use: the engine launch sites import
 * this module (noteEngineLaunched) and must not pull process tooling in. */
const reaper = () => import('../utils/engineProcessReaper.js');
const currentPlatform = (): ReaperPlatform => (process.platform === 'win32' ? 'win32' : 'posix');

/** A run's pid is "the same process" when the OS start time is this close to
 * the recorded start (ps lstart has 1 s resolution). */
const SAME_RUN_TOLERANCE_MS = 10_000;
/** Descendant walk bounds — the engineProcessReaper tree bounds. */
const MAX_TREE_DEPTH = 5;
const MAX_TREE_SIZE = 64;

export interface ServerRunRecord {
  pid: number;
  /** Epoch ms the server process started. */
  startedAt: number;
  host: string;
}

export interface OrphanCleanupDeps {
  run?: CommandRunner;
  platform?: ReaperPlatform;
  recordPath?: string;
  self?: ServerRunRecord;
  /** The engine-teardown policy for the orphan's descendants. */
  survival?: () => Promise<boolean>;
}

export interface OrphanCleanupResult {
  deadRuns: number;
  killed: number[];
}

/** `<Hammoc home>/.hammoc/server-runs.json` (HAMMOC_HOME_OVERRIDE-aware). */
export function defaultRunRecordPath(): string {
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', 'server-runs.json');
}

/** Computed ONCE per process (RU-15 #3): the boot write and the shutdown
 * forget must carry the SAME startedAt. Recomputing it from uptime at
 * shutdown drifts when the wall clock is stepped during the server's life
 * (NTP step, manual change, a sleeping monotonic clock), so `sameRun` missed
 * the record and a cleanly-ended run stayed on file — the next boot then
 * treated it as a dead run, widening the pid-reuse misfire window. */
let thisRun: ServerRunRecord | undefined;

export function currentServerRun(): ServerRunRecord {
  thisRun ??= { pid: process.pid, startedAt: Math.round(Date.now() - process.uptime() * 1000), host: os.hostname() };
  return thisRun;
}

function readRuns(file: string): ServerRunRecord[] {
  try {
    if (!existsSync(file)) return [];
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is ServerRunRecord =>
        typeof r === 'object' && r !== null &&
        Number.isInteger((r as ServerRunRecord).pid) &&
        typeof (r as ServerRunRecord).startedAt === 'number' &&
        typeof (r as ServerRunRecord).host === 'string',
    );
  } catch {
    return []; // a torn record only forfeits cleanup — never a guess
  }
}

function writeRuns(file: string, runs: ServerRunRecord[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(runs, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** Lock acquisition bounds: a guarded section is a few ms of sync file work,
 * so a holder older than the stale bound is a crashed process, and a boot
 * that cannot acquire within the wait bound proceeds UNLOCKED (a possibly
 * lost enrollment is a smaller failure than a boot that cannot record
 * itself — the pre-lock behavior). */
const RUN_LOCK_STALE_MS = 10_000;
const RUN_LOCK_WAIT_MS = 2_000;
const RUN_LOCK_RETRY_MS = 25;

/**
 * Cross-process exclusion for the run record (RU-15 2회차 #5): the record is
 * a SET shared by every server of this home, but read→modify→rename is only
 * atomic per WRITE — two servers booting in the same window could each read
 * the other-less list and one enrollment vanish, silently shrinking the
 * crash-cleanup net. An O_EXCL lock file (timestamped, stale-takeover
 * bounded) makes each read-modify-write section exclusive.
 */
function withRunRecordLock<T>(file: string, fn: () => T): T {
  const lockPath = `${file}.lock`;
  // A stamp no other acquisition can repeat: a takeover and a release act
  // only on the very lock they read.
  const stamp = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() });
  const deadline = Date.now() + RUN_LOCK_WAIT_MS;
  let locked = false;
  while (!locked && Date.now() < deadline) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(lockPath, stamp, { flag: 'wx' });
      locked = true;
    } catch {
      let held: string;
      let heldSince: number;
      try {
        held = readFileSync(lockPath, 'utf8');
        heldSince = stampedAt(held) ?? statSync(lockPath).mtimeMs; // torn stamp — age by mtime
      } catch {
        if (!existsSync(lockPath)) continue; // lock vanished between attempts — retry the create now
        sleepSync(RUN_LOCK_RETRY_MS);
        continue;
      }
      if (Date.now() - heldSince > RUN_LOCK_STALE_MS) {
        takeOverStaleLock(lockPath, held, RUN_LOCK_STALE_MS);
        continue;
      }
      sleepSync(RUN_LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    if (locked) removeLockIfStill(lockPath, stamp);
  }
}

function stampedAt(stamp: string): number | undefined {
  try {
    const at = (JSON.parse(stamp) as { at?: unknown }).at;
    return typeof at === 'number' ? at : undefined;
  } catch {
    return undefined;
  }
}

const sameRun = (a: ServerRunRecord, b: ServerRunRecord) =>
  a.pid === b.pid && a.host === b.host && Math.abs(a.startedAt - b.startedAt) <= SAME_RUN_TOLERANCE_MS;

/**
 * Whether a server run of THIS host is still the same live process in a process table:
 * its pid is listed and the OS start time agrees with the recorded start (a pid now held by
 * a process started at another time is a recycled pid — the run is dead). An unparsable OS
 * start time counts as alive: never a guess toward "dead". Shared by the orphan cleanup and
 * the data-folder lock (RU-13.1 v2 #45).
 */
export function serverRunAliveIn(
  rows: readonly ProcessTableRow[],
  run: Pick<ServerRunRecord, 'pid' | 'startedAt'>,
  creationTimeMs: (creationDate: string) => number | null,
): boolean {
  const row = rows.find((r) => r.identity.pid === run.pid);
  if (!row) return false;
  const started = creationTimeMs(row.identity.creationDate);
  return started === null || Math.abs(started - run.startedAt) <= SAME_RUN_TOLERANCE_MS;
}

// ── Engine record (RU-15.1 v2 #12) ─────────────────────────────────────────

/** Two readings of one process's start time agree this closely (WMIC is
 * sub-ms but its string carries the CURRENT UTC offset; ps lstart is 1 s). */
const SAME_START_TOLERANCE_MS = 1_000;
/** A census waits this long after a launch so the engine process exists. */
const CENSUS_DELAY_MS = 1_500;

/** The engine executables Hammoc launches: Claude (SDK and CLI) and Codex. */
function isEngineProcess(row: ProcessTableRow, platform: ReaperPlatform): boolean {
  if (platform === 'win32') {
    const name = row.identity.name.toLowerCase();
    return name === 'claude.exe' || name === 'codex.exe';
  }
  // POSIX: the executable, or the script a node shim runs (`node …/claude …`).
  const [first = '', second = ''] = row.args.split(/\s+/);
  const base = (p: string) => p.split('/').pop() ?? '';
  return [base(first), base(second)].some((b) => b === 'claude' || b === 'codex' || b.startsWith('codex-'));
}

/** Where a run's engine record lives: beside the run record, one file per run. */
function engineRecordPath(recordPath: string, run: ServerRunRecord): string {
  const host = run.host.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(path.dirname(recordPath), 'server-engines', `${host}-${run.pid}-${run.startedAt}.json`);
}

function readEngineRecord(file: string): ProcIdentity[] {
  try {
    if (!existsSync(file)) return [];
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is ProcIdentity =>
        typeof e === 'object' && e !== null &&
        Number.isInteger((e as ProcIdentity).pid) &&
        typeof (e as ProcIdentity).name === 'string' &&
        typeof (e as ProcIdentity).creationDate === 'string',
    );
  } catch {
    return []; // a torn record only forfeits cleanup — never a guess
  }
}

/** Whether a live process IS a recorded engine: same pid, name and start time. */
function matchesRecorded(live: ProcIdentity, recorded: ProcIdentity, creationTimeMs: (d: string) => number | null): boolean {
  if (live.pid !== recorded.pid || live.name.toLowerCase() !== recorded.name.toLowerCase()) return false;
  const a = creationTimeMs(live.creationDate);
  const b = creationTimeMs(recorded.creationDate);
  return a !== null && b !== null && Math.abs(a - b) <= SAME_START_TOLERANCE_MS;
}

/**
 * This server's own engines in a process table: its direct children that are
 * engines, plus — on Windows, where Codex is launched through cmd.exe — the
 * engines under a direct cmd.exe child. Nothing deeper: a `claude` an engine's
 * tool runs is that engine's workload, not an engine Hammoc launched.
 */
function ownEngines(rows: ProcessTableRow[], selfPid: number, platform: ReaperPlatform): ProcIdentity[] {
  const parents = new Set([selfPid]);
  if (platform === 'win32') {
    for (const row of rows) {
      if (row.parentPid === selfPid && row.identity.name.toLowerCase() === 'cmd.exe') parents.add(row.identity.pid);
    }
  }
  return rows
    .filter((row) => parents.has(row.parentPid) && row.identity.pid !== selfPid && isEngineProcess(row, platform))
    .map((row) => row.identity);
}

/** The run the census records for — set once the boot enrolled this run. */
let censusDeps: Required<Pick<OrphanCleanupDeps, 'recordPath' | 'self'>> & Pick<OrphanCleanupDeps, 'run' | 'platform'> | undefined;
let censusTimer: ReturnType<typeof setTimeout> | undefined;
let censusRunning = false;
let censusAgain = false;

/**
 * Record this server's live engines in its run's engine record (replacing
 * the last census — an engine that has ended drops out). Returns what was
 * recorded, or null when the process table could not be read (the previous
 * record stays).
 */
export async function recordLiveEngines(
  deps: Pick<OrphanCleanupDeps, 'run' | 'platform' | 'recordPath' | 'self'> = {},
): Promise<ProcIdentity[] | null> {
  const self = deps.self ?? currentServerRun();
  const platform = deps.platform ?? currentPlatform();
  const { listProcessTable } = await reaper();
  const rows = await listProcessTable(deps.run, platform);
  if (rows === null) return null;
  const engines = ownEngines(rows, self.pid, platform);
  const file = engineRecordPath(deps.recordPath ?? defaultRunRecordPath(), self);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(engines, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    log.warn(`engine record not written: ${err instanceof Error ? err.message : String(err)}`);
  }
  return engines;
}

/**
 * An engine was just launched (Claude SDK / CLI, Codex): take an engine
 * census shortly, once the process exists. Bursts share one census. Inert
 * until the boot has enrolled this run (cleanupOrphanEngines) — there is no
 * record to write to before that, and a process that never enrolls (a test,
 * a tool) never reads the process table for it.
 */
export function noteEngineLaunched(): void {
  if (!censusDeps || censusTimer) return;
  censusTimer = setTimeout(() => {
    censusTimer = undefined;
    void takeCensus();
  }, CENSUS_DELAY_MS);
  censusTimer.unref?.();
}

async function takeCensus(): Promise<void> {
  const deps = censusDeps;
  if (!deps) return;
  if (censusRunning) {
    censusAgain = true;
    return;
  }
  censusRunning = true;
  try {
    await recordLiveEngines(deps);
  } catch (err) {
    log.warn(`engine census failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    censusRunning = false;
    if (censusAgain) {
      censusAgain = false;
      noteEngineLaunched();
    }
  }
}

/** Stop recording: forget the enrolled run and any pending census (clean shutdown; tests). */
export function stopEngineCensus(): void {
  if (censusTimer) clearTimeout(censusTimer);
  censusTimer = undefined;
  censusDeps = undefined;
  censusRunning = false;
  censusAgain = false;
}

/** Live descendants of `rootPid` in the table (bounded BFS). */
function descendantsOf(rootPid: number, rows: ProcessTableRow[]): ProcIdentity[] {
  const out: ProcIdentity[] = [];
  let frontier = [rootPid];
  for (let depth = 0; depth < MAX_TREE_DEPTH && frontier.length > 0 && out.length < MAX_TREE_SIZE; depth++) {
    const next: number[] = [];
    for (const row of rows) {
      if (!frontier.includes(row.parentPid) || row.identity.pid === process.pid) continue;
      if (out.some((d) => d.pid === row.identity.pid)) continue;
      out.push({ ...row.identity, parentPid: row.parentPid });
      next.push(row.identity.pid);
      if (out.length >= MAX_TREE_SIZE) break;
    }
    frontier = next;
  }
  return out;
}

/** The boot cleanup, in flight or done (RU-14.3 v2 #4). */
let bootCleanup: Promise<unknown> | undefined;

/**
 * Settles once the boot's orphan cleanup has finished — at once when none
 * was started (a test, a tool, the harness). Never rejects: the cleanup
 * swallows its own failures.
 */
export async function orphanCleanupSettled(): Promise<void> {
  await bootCleanup;
}

/**
 * Record this server run and clean up the engines the record's dead runs
 * left behind. Fire-and-forget at boot: never throws, never blocks the boot,
 * and scans the process table only when another run of this host is on
 * record — the scan is what tells a dead run from a live one (a clean
 * shutdown forgets itself, so a lone server's boot costs one file write).
 */
export function cleanupOrphanEngines(deps: OrphanCleanupDeps = {}): Promise<OrphanCleanupResult> {
  const done = cleanUp(deps);
  bootCleanup = done;
  return done;
}

async function cleanUp(deps: OrphanCleanupDeps): Promise<OrphanCleanupResult> {
  const result: OrphanCleanupResult = { deadRuns: 0, killed: [] };
  const file = deps.recordPath ?? defaultRunRecordPath();
  const self = deps.self ?? currentServerRun();
  const platform = deps.platform ?? currentPlatform();
  try {
    const others = withRunRecordLock(file, () => {
      const rest = readRuns(file).filter((r) => !sameRun(r, self));
      writeRuns(file, [...rest, self]);
      return rest;
    });
    // Enrolled: from here every engine launch is recorded under this run.
    censusDeps = { recordPath: file, self, ...(deps.run ? { run: deps.run } : {}), platform };
    const candidates = others.filter((r) => r.host === self.host);
    if (candidates.length === 0) return result;

    const { creationTimeMs, killSnapshotSurvivors, listProcessTable } = await reaper();
    const rows = await listProcessTable(deps.run, platform);
    if (rows === null) {
      log.warn('orphan engine cleanup skipped — the process table could not be read; the runs stay on record');
      return result;
    }
    const dead = candidates.filter((r) => !serverRunAliveIn(rows, r, creationTimeMs));
    result.deadRuns = dead.length;
    for (const run of dead) {
      // Only what the dead run recorded as its own engines (RU-15.1 v2 #12).
      const recorded = readEngineRecord(engineRecordPath(file, run));
      const orphans = rows.filter(
        (row) => row.identity.pid !== self.pid && recorded.some((engine) => matchesRecorded(row.identity, engine, creationTimeMs)),
      );
      if (orphans.length === 0) continue;
      // Loaded on use: the engine launch sites import this module, and the
      // teardown policy pulls in the session and preference services.
      const keepDescendants = await (deps.survival ?? (async () => (await import('./backgroundTaskService.js')).survivalEnabled()))();
      for (const orphan of orphans) {
        const snapshot = {
          root: orphan.identity,
          descendants: keepDescendants ? [] : descendantsOf(orphan.identity.pid, rows),
        };
        const reaped = await killSnapshotSurvivors(snapshot, deps.run, platform);
        result.killed.push(...reaped.killed);
        log.info(
          `orphan engine of dead server run pid=${run.pid}: killed=[${reaped.killed.join(',')}] skipped=[${reaped.skipped.join(',')}]` +
            (keepDescendants ? ' (background descendants left running — backgroundProcessSurvival)' : ''),
        );
      }
    }
    // The dead runs are done with — re-read so a server that booted meanwhile keeps its entry.
    withRunRecordLock(file, () => {
      writeRuns(file, readRuns(file).filter((r) => !dead.some((d) => sameRun(d, r))));
    });
    for (const run of dead) removeEngineRecord(file, run);
  } catch (err) {
    log.warn(`orphan engine cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

function removeEngineRecord(recordPath: string, run: ServerRunRecord): void {
  try {
    rmSync(engineRecordPath(recordPath, run), { force: true });
  } catch {
    /* an engine record outliving its run is never read again */
  }
}

/** Clean shutdown: drop this run from the record (sync — the shutdown path). */
export function forgetServerRun(recordPath: string = defaultRunRecordPath(), self: ServerRunRecord = currentServerRun()): void {
  if (censusDeps && sameRun(censusDeps.self, self)) stopEngineCensus();
  try {
    withRunRecordLock(recordPath, () => {
      const runs = readRuns(recordPath);
      const rest = runs.filter((r) => !sameRun(r, self));
      if (rest.length !== runs.length) writeRuns(recordPath, rest);
    });
  } catch {
    // the next boot sees this run dead and finds nothing to clean
  }
  removeEngineRecord(recordPath, self);
}
