/**
 * Lock-file helpers shared by the cross-process locks under the Hammoc home: the server
 * run record's section lock (orphanEngineCleanup) and the data-folder lock that keeps one
 * live server per home (dataFolderLock, RU-13.1 v2 #45).
 *
 * A lock is an O_EXCL-created file whose CONTENT is unique to one acquisition; every
 * removal compares that content first, so a takeover or a release acts only on the very
 * lock it read.
 */
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

const TAKEOVER_RETRY_MS = 25;

/** Block this thread for `ms` (used only around a few ms of sync lock work). */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Remove the lock only while it still carries `content`. */
export function removeLockIfStill(lockPath: string, content: string): void {
  try {
    if (readFileSync(lockPath, 'utf8') === content) rmSync(lockPath, { force: true });
  } catch {
    /* already gone — or unreadable now, and a stale takeover will reclaim it */
  }
}

/**
 * Remove a lock judged stale — only that lock (RU-15.1 v2 #11). Two processes can judge
 * the same crashed holder stale; a bare remove let the slower one delete the lock the
 * faster one had just taken, and both entered. A takeover of one lock content is claimed
 * with an O_EXCL marker named after it, so one process at a time compares and removes: no
 * one else may remove that content meanwhile (its holder is dead), so the compare stays
 * true until the remove. A marker a crashed taker left behind ages out after
 * `markerStaleMs`. The caller retries its create afterwards either way.
 */
export function takeOverStaleLock(lockPath: string, staleContent: string, markerStaleMs: number): void {
  const marker = `${lockPath}.takeover-${createHash('sha1').update(staleContent).digest('hex').slice(0, 16)}`;
  try {
    writeFileSync(marker, '', { flag: 'wx' });
  } catch {
    try {
      if (Date.now() - statSync(marker).mtimeMs > markerStaleMs) rmSync(marker, { force: true });
    } catch {
      /* the other taker finished — retry */
    }
    sleepSync(TAKEOVER_RETRY_MS);
    return;
  }
  try {
    removeLockIfStill(lockPath, staleContent);
  } finally {
    try {
      rmSync(marker, { force: true });
    } catch {
      /* ages out like a crashed taker's */
    }
  }
}
