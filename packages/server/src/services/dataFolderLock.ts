/**
 * One live server per data folder (RU-13.1 v2 #45, owner decision Q46 ⓐ).
 *
 * The data folder (`~/.hammoc`, HAMMOC_HOME_OVERRIDE-aware — the same folder the reservation
 * ledger, backup settings and run records live in) carries machine-level work: the
 * reservation scheduler, the backup scheduler, the disk and login watchers, the boot-time
 * syncs. Each runs on in-process state (the reservation ledger's lock is a promise chain), so
 * two servers on one data folder each ran all of it — a reservation fired by whichever server
 * scanned first, with THAT server's notification settings. The port check never saw it: the
 * second server simply used another port.
 *
 * The server entry point (index.ts `main`, nothing else — the script-runner harness, tests,
 * the context-builder runner and the MCP tools import the same services and must not lock)
 * claims `server.lock` before any boot work. The lock is an O_EXCL file whose content names
 * the owner: a random token, pid, process start, host name, port and bind address. The owner
 * refreshes the file's mtime every few seconds (heartbeat) and removes it on exit — only
 * while the token is still its own.
 *
 * A left-over lock is judged, not assumed:
 *  1. same host name → by process identity (pid + OS start time — the orphan cleanup's
 *     judgment, serverRunAliveIn): no such pid (a zombie left by a parent that never reaps
 *     counts as none — the POSIX table read leaves it out), a pid now held by a process started at
 *     another time, or our own pid (a restarted container's server is pid 1 again) = dead,
 *     taken over at once;
 *  2. the process table cannot be read while the pid exists → heartbeat;
 *  3. another host name (another container or machine on a shared folder — its pids are not
 *     ours to read) → heartbeat: dead once the last beat is older than the stale window.
 * A takeover removes only the very lock content it judged (takeOverStaleLock), so two boots
 * racing for one dead lock never both win. A live owner on the SAME host is waited for
 * briefly before refusing: the in-app restart, the launcher respawn and `node --watch` start
 * the new server while the old one may still be exiting.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProcessTableRow } from '../utils/engineProcessReaper.js';
import { productionHomes } from '../utils/hammocSelfRoots.js';
import { createLogger } from '../utils/logger.js';
import { removeLockIfStill, takeOverStaleLock } from '../utils/staleLockFile.js';
import { currentServerRun, serverRunAliveIn, type ServerRunRecord } from './orphanEngineCleanup.js';

const log = createLogger('dataFolderLock');

export const DATA_FOLDER_LOCK_NAME = 'server.lock';
/** The owner refreshes the lock's mtime this often. */
export const HEARTBEAT_MS = 5_000;
/** A lock whose last beat is older than this is dead (judged by heartbeat). */
export const STALE_MS = 30_000;
/** How long a boot waits for a live owner on the same host to finish exiting. */
const SAME_HOST_PATIENCE_MS = 10_000;
const RETRY_MS = 250;
/** Hard bound on the whole acquisition (patience + takeovers that cannot complete). */
const ACQUIRE_BOUND_MS = SAME_HOST_PATIENCE_MS + 5_000;

export interface DataFolderOwner {
  token: string;
  pid: number;
  /** Epoch ms the owning process started (currentServerRun). */
  startedAt: number;
  host: string;
  port: number;
  bindHost: string;
  /** Epoch ms the lock was taken. */
  since: number;
}

export interface DataFolderLockDeps {
  lockPath?: string;
  self?: ServerRunRecord;
  now?: () => number;
  pidExists?: (pid: number) => boolean;
  /** The process table — null when it cannot be read. */
  listProcessTable?: () => Promise<ProcessTableRow[] | null>;
  creationTimeMs?: (creationDate: string) => number | null;
  sleep?: (ms: number) => Promise<void>;
  patienceMs?: number;
}

export type DataFolderLockRefusal = {
  ok: false;
  lockPath: string;
  /** The owner on file — null when the lock could not be read (being written, or torn). */
  owner: DataFolderOwner | null;
  /** How the owner was judged alive. */
  via: 'process' | 'heartbeat';
  /** ms since the owner's last heartbeat (heartbeat judgments). */
  lastBeatAgoMs?: number;
};

export type DataFolderLockResult = { ok: true; lock: DataFolderLock } | DataFolderLockRefusal;

export function defaultDataFolderLockPath(): string {
  return path.join(productionHomes().hammocHome, DATA_FOLDER_LOCK_NAME);
}

function defaultPidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseOwner(raw: string): DataFolderOwner | null {
  try {
    const o = JSON.parse(raw) as Partial<DataFolderOwner>;
    if (
      typeof o.token === 'string' && Number.isInteger(o.pid) && typeof o.startedAt === 'number' &&
      typeof o.host === 'string' && typeof o.port === 'number' && typeof o.bindHost === 'string' &&
      typeof o.since === 'number'
    ) {
      return o as DataFolderOwner;
    }
  } catch {
    /* torn or foreign content */
  }
  return null;
}

/** A held data-folder lock: heartbeat while the server runs, release on exit. */
export class DataFolderLock {
  private beat: ReturnType<typeof setInterval> | undefined;

  constructor(
    readonly lockPath: string,
    private readonly content: string,
    readonly owner: DataFolderOwner,
  ) {}

  /**
   * Refresh the lock every HEARTBEAT_MS. When the file no longer carries this owner's
   * content (another server took it over while this one was frozen past the stale window),
   * the beat stops and `onLost` is told who holds it now — the caller must not go on running
   * the data folder's work beside that server.
   */
  startHeartbeat(onLost: (current: DataFolderOwner | null) => void, beatMs: number = HEARTBEAT_MS): void {
    this.stopHeartbeat();
    this.beat = setInterval(() => {
      const outcome = this.beatOnce();
      if (outcome.lost) {
        this.stopHeartbeat();
        onLost(outcome.current);
      }
    }, beatMs);
    this.beat.unref?.();
  }

  /** One heartbeat — exposed for tests. */
  beatOnce(): { lost: false } | { lost: true; current: DataFolderOwner | null } {
    let raw: string | null;
    try {
      raw = readFileSync(this.lockPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { lost: false }; // busy now — next beat
      raw = null;
    }
    if (raw === this.content) {
      try {
        const now = new Date();
        utimesSync(this.lockPath, now, now);
      } catch (err) {
        log.warn(`data-folder lock heartbeat not written: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { lost: false };
    }
    if (raw === null) {
      // Removed under the running server (a folder cleanup): put this owner's lock back.
      try {
        writeFileSync(this.lockPath, this.content, { flag: 'wx' });
        return { lost: false };
      } catch {
        try {
          raw = readFileSync(this.lockPath, 'utf8');
        } catch {
          return { lost: false }; // next beat decides
        }
        if (raw === this.content) return { lost: false };
      }
    }
    return { lost: true, current: parseOwner(raw) };
  }

  stopHeartbeat(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = undefined;
  }

  /** Sync (the `exit` path): remove the lock only while it is still this owner's. */
  release(): void {
    this.stopHeartbeat();
    removeLockIfStill(this.lockPath, this.content);
  }
}

/**
 * Claim the data folder for this server. Resolves `{ ok: false }` when another live server
 * holds it; throws only when the lock file cannot be created at all (an unwritable data
 * folder — the server could not work there anyway).
 */
export async function acquireDataFolderLock(
  where: { port: number; bindHost: string },
  deps: DataFolderLockDeps = {},
): Promise<DataFolderLockResult> {
  const lockPath = deps.lockPath ?? defaultDataFolderLockPath();
  const self = deps.self ?? currentServerRun();
  const now = deps.now ?? Date.now;
  const pidExists = deps.pidExists ?? defaultPidExists;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const patienceMs = deps.patienceMs ?? SAME_HOST_PATIENCE_MS;
  const reaper = async () => {
    const mod = await import('../utils/engineProcessReaper.js');
    return {
      listProcessTable: deps.listProcessTable ?? (() => mod.listProcessTable()),
      creationTimeMs: deps.creationTimeMs ?? mod.creationTimeMs,
    };
  };

  const owner: DataFolderOwner = {
    token: randomUUID(),
    pid: self.pid,
    startedAt: self.startedAt,
    host: self.host,
    port: where.port,
    bindHost: where.bindHost,
    since: now(),
  };
  const content = JSON.stringify(owner);
  const start = now();
  const patientUntil = start + patienceMs;
  const giveUpAt = start + patienceMs + (ACQUIRE_BOUND_MS - SAME_HOST_PATIENCE_MS);

  /** Whether the lock's owner is alive, and how that was told. */
  const judge = async (
    held: DataFolderOwner | null,
    mtimeMs: number,
  ): Promise<{ alive: boolean; via: 'process' | 'heartbeat'; lastBeatAgoMs?: number }> => {
    if (held && held.host === self.host) {
      if (held.pid === self.pid || !pidExists(held.pid)) return { alive: false, via: 'process' };
      const { listProcessTable, creationTimeMs } = await reaper();
      const rows = await listProcessTable();
      if (rows !== null) return { alive: serverRunAliveIn(rows, held, creationTimeMs), via: 'process' };
    }
    const lastBeatAgoMs = Math.max(0, now() - mtimeMs);
    return { alive: lastBeatAgoMs <= STALE_MS, via: 'heartbeat', lastBeatAgoMs };
  };

  let lastRefusal: DataFolderLockRefusal | undefined;
  for (;;) {
    try {
      mkdirSync(path.dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, content, { flag: 'wx' });
      return { ok: true, lock: new DataFolderLock(lockPath, content, owner) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let raw: string;
    let mtimeMs: number;
    try {
      raw = readFileSync(lockPath, 'utf8');
      mtimeMs = statSync(lockPath).mtimeMs;
    } catch {
      continue; // released between the create and the read — create again
    }
    const held = parseOwner(raw);
    const verdict = await judge(held, mtimeMs);
    if (!verdict.alive) {
      log.info(
        held
          ? `data-folder lock of a server that is gone taken over (pid ${held.pid} on ${held.host}, judged by ${verdict.via})`
          : 'unreadable data-folder lock past the stale window taken over',
      );
      takeOverStaleLock(lockPath, raw, STALE_MS);
    } else {
      lastRefusal = { ok: false, lockPath, owner: held, via: verdict.via, lastBeatAgoMs: verdict.lastBeatAgoMs };
      // Same host (or a lock still being written): the owner may be exiting right now.
      const patient = held === null || held.host === self.host;
      if (!patient || now() >= patientUntil) return lastRefusal;
      await sleep(RETRY_MS);
    }
    if (now() >= giveUpAt) {
      return lastRefusal ?? { ok: false, lockPath, owner: held, via: verdict.via, lastBeatAgoMs: verdict.lastBeatAgoMs };
    }
  }
}

/** The boot log lines for a refusal (English, like the port-in-use refusal). */
export function describeDataFolderLockRefusal(refusal: DataFolderLockRefusal): string[] {
  const folder = path.dirname(refusal.lockPath);
  const lines = [`✗ Another Hammoc server is already using this data folder: ${folder}`];
  const o = refusal.owner;
  if (o) {
    lines.push(
      `  That server: pid ${o.pid} on host ${o.host}, port ${o.port} (bound to ${o.bindHost}), running since ${new Date(o.since).toISOString()}.`,
    );
  } else {
    lines.push(`  Its lock file (${refusal.lockPath}) is being written or could not be read.`);
  }
  lines.push(
    '  Two servers on one data folder would each run the same schedules, backups and notifications.',
    '  Use that server, or stop it and start this one again. To run a second server, start it under another home folder.',
  );
  if (refusal.via === 'heartbeat' && refusal.lastBeatAgoMs !== undefined) {
    const ago = Math.round(refusal.lastBeatAgoMs / 1000);
    const wait = Math.max(1, Math.ceil((STALE_MS - refusal.lastBeatAgoMs) / 1000));
    lines.push(
      `  Its last sign of life was ${ago}s ago. If that server is already gone, its lock is taken over automatically — try again in ${wait}s.`,
    );
  }
  return lines;
}
