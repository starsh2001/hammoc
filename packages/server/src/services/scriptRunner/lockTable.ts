/**
 * Persisted runner session locks (RU-14 8th pass).
 *
 * The ownership ledger is memory-only, and the premise that a resume replay
 * re-acquires every lock does not cover a STOPPED instance: a paused or
 * error-paused instance keeps its locks (contract ①, AC4), but after a
 * restart they were gone until someone resumed it — every session it held
 * was open to any input meanwhile. Recomputing the locks from checkpoints
 * cannot close that window faithfully: the runtime also hands locks back on
 * paths that leave no checkpoint record (an abandoned acquisition at body
 * end, a tree's end, a member re-acquiring after its root ended).
 *
 * So the lock state itself is persisted: every change the ledger makes to a
 * RUNNER-owned entry (an owner with a member identity) is written, session by
 * session, to the project's table `<script-runner root>/<projectSlug>/session-locks.json`
 * (a sibling of the instance directories, like named-sessions.json), and
 * the registry's restore re-registers it. Non-runner owners are not this
 * module's concern. Writes are synchronous and atomic (temp + rename); a
 * write that fails is retried with the project's next change and on a timer
 * until it lands.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getInstanceDir, getProjectDir } from './paths.js';
import type { SessionOwnershipLedger } from './sessionOwnership.js';

export interface PersistedLock {
  /** The tree (root instance) the entry is registered under. */
  instanceId: string;
  /** The member that acquired the session. */
  memberInstanceId: string;
  displayName?: string;
}

function tablePath(projectSlug: string, rootOverride?: string): string {
  return path.join(getProjectDir(projectSlug, rootOverride), 'session-locks.json');
}

/** The project's persisted runner locks (sessionId → owner); empty when none
 * were ever written. An unreadable table throws — the caller surfaces it. */
export function readLockTable(projectSlug: string, rootOverride?: string): Record<string, PersistedLock> {
  const file = tablePath(projectSlug, rootOverride);
  const out: Record<string, PersistedLock> = Object.create(null) as Record<string, PersistedLock>;
  if (!existsSync(file)) return out;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, PersistedLock>;
  for (const [sessionId, lock] of Object.entries(parsed)) out[sessionId] = lock;
  return out;
}

function writeLockTable(projectSlug: string, rootOverride: string | undefined, table: Record<string, PersistedLock>): void {
  const file = tablePath(projectSlug, rootOverride);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** Drop entries from the project's table (the restore's pruning). */
export function dropLocks(projectSlug: string, rootOverride: string | undefined, sessionIds: string[]): void {
  if (sessionIds.length === 0) return;
  const table = readLockTable(projectSlug, rootOverride);
  for (const sessionId of sessionIds) delete table[sessionId];
  writeLockTable(projectSlug, rootOverride, table);
}

/**
 * Record the CURRENT owner of each given session — per session, never a
 * whole-ledger rewrite: a runner working before the restart restore ran must
 * not erase the locks the restore is about to re-register. Only members that
 * live under this root are written (one ledger may serve several roots).
 */
function recordLocks(
  ledger: SessionOwnershipLedger,
  projectSlug: string,
  sessionIds: Iterable<string>,
  rootOverride?: string,
): void {
  const table = readLockTable(projectSlug, rootOverride);
  let changed = false;
  for (const sessionId of sessionIds) {
    const owner = ledger.ownerOf(sessionId);
    const ours =
      owner?.memberInstanceId !== undefined &&
      owner.projectSlug === projectSlug &&
      existsSync(getInstanceDir(projectSlug, owner.memberInstanceId, rootOverride));
    if (ours) {
      table[sessionId] = {
        instanceId: owner.instanceId,
        memberInstanceId: owner.memberInstanceId!,
        ...(owner.displayName !== undefined ? { displayName: owner.displayName } : {}),
      };
      changed = true;
    } else if (sessionId in table) {
      delete table[sessionId];
      changed = true;
    }
  }
  if (changed) writeLockTable(projectSlug, rootOverride, table);
}

const persisted = new WeakMap<SessionOwnershipLedger, Set<string>>();

/**
 * Keep the ledger's runner locks persisted under `rootOverride` from now on
 * (idempotent per ledger and root). Every runner calls this for the ledger it
 * uses, so no runner-owned entry changes unrecorded.
 */
export function persistRunnerLocks(ledger: SessionOwnershipLedger, rootOverride?: string): void {
  const key = rootOverride ?? '';
  let roots = persisted.get(ledger);
  if (!roots) {
    roots = new Set();
    persisted.set(ledger, roots);
  }
  if (roots.has(key)) return;
  roots.add(key);
  // Sessions whose write failed (a file held by an indexer/antivirus on
  // Windows), per project — re-recorded with the project's next change, so
  // one lost write cannot leave a stale lock for every later restart. The
  // ledger isolates listener faults, so the retry is the only recovery.
  // RU-14.1 v2 #5: and not only with the next change — a run that changes no
  // lock again (it pauses right after) would keep the lock out of the table
  // until a restart loses it. A timer retries on its own until it lands.
  const unwritten = new Map<string, Set<string>>();
  const retries = new Map<string, { timer: NodeJS.Timeout; delayMs: number }>();
  const write = (projectSlug: string, sessionId?: string): void => {
    const pending = unwritten.get(projectSlug) ?? new Set<string>();
    if (sessionId !== undefined) pending.add(sessionId);
    const retry = retries.get(projectSlug);
    if (retry) clearTimeout(retry.timer);
    try {
      recordLocks(ledger, projectSlug, pending, rootOverride);
      unwritten.delete(projectSlug);
      retries.delete(projectSlug);
    } catch (err) {
      unwritten.set(projectSlug, pending);
      const delayMs = retry ? Math.min(retry.delayMs * 2, LOCK_WRITE_RETRY_MAX_MS) : LOCK_WRITE_RETRY_MS;
      const timer = setTimeout(() => {
        try {
          write(projectSlug);
        } catch {
          // rescheduled inside write()
        }
      }, delayMs);
      timer.unref();
      retries.set(projectSlug, { timer, delayMs });
      throw err;
    }
  };
  ledger.subscribe((change) => {
    // RU-14.2 v2 #1: a project unload only forgets the entry — the lock stays
    // held on disk for the reload. A write still pending for it would now read
    // the forgotten (empty) ledger entry and erase the lock, so drop it too.
    if (change.forgotten) {
      unwritten.get(change.projectSlug)?.delete(change.sessionId);
      return;
    }
    write(change.projectSlug, change.sessionId);
  });
}

/** First retry delay of a failed lock-table write; doubles up to the max. */
const LOCK_WRITE_RETRY_MS = 250;
const LOCK_WRITE_RETRY_MAX_MS = 30_000;
