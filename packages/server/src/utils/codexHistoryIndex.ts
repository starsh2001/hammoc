/**
 * ISSUE-196 follow-up: the Codex engine's history index (thread_history_N.sqlite), worked on
 * in a worker thread.
 *
 * node:sqlite runs every statement synchronously on the thread that calls it, and this index
 * is large — [observed] 2026-12-29: 27.6GB, of which 26.5GB were free pages after a cleanup
 * round dropped 4,315 threads' rows. On the server's main thread each statement held the
 * event loop: a thread's DELETE for seconds, and one `PRAGMA incremental_vacuum(25600)` for
 * 6–8 minutes (removing a page from a huge freelist walks the freelist, so the shrink cost
 * grows far faster than the free space — the whole shrink would have taken over a day).
 * The server answered nothing meanwhile. Here the connection lives in its own thread, so the
 * main thread only waits on messages.
 *
 * The shrink is a plain VACUUM — it copies only the live pages ([observed] the 27.6GB index
 * held 1.13GB, copied in 9s) and keeps the file's auto-vacuum mode. It holds the write lock
 * for that time, so the caller runs it only while no Codex conversation is answering.
 *
 * A running statement cannot be interrupted, and the worker is never terminated while its
 * connection is open: a thread killed mid-statement would leave the file's handles — and so
 * its locks — inside this process until it exits, blocking the engine.
 */
import { Worker } from 'worker_threads';

/** Self-contained classic-script worker (eval) — no file resolution issues across tsc dist
 *  output, a bundle, and vitest's TS source execution. */
const WORKER_SOURCE = `
const { parentPort } = require('worker_threads');
let db = null;
let tables = [];
const quote = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const pragma = (name) => Object.values(db.prepare('PRAGMA ' + name).get())[0];
const handlers = {
  open(file) {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 30000');
    // Every table keyed by thread — all of them derive from the records.
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    tables = names.filter((n) => db.prepare('PRAGMA table_info(' + quote(n) + ')').all().some((c) => c.name === 'thread_id'));
    return null;
  },
  reset(threadId) {
    if (tables.length === 0) return null;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of tables) db.prepare('DELETE FROM ' + quote(t) + ' WHERE thread_id = ?').run(threadId);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { /* no transaction left to undo */ }
      throw e;
    }
    return null;
  },
  pages() {
    return { pageSize: pragma('page_size'), pageCount: pragma('page_count'), freePages: pragma('freelist_count') };
  },
  vacuum() {
    const pageSize = pragma('page_size');
    const before = pragma('page_count');
    db.exec('VACUUM');
    // WAL mode: the file shrinks at a checkpoint. An engine reader can keep part of it for later.
    try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all(); } catch (_) { /* the engine checkpoints later */ }
    return Math.max(0, (before - pragma('page_count')) * pageSize);
  },
  close() {
    if (db) { db.close(); db = null; }
    return null;
  },
};
parentPort.on('message', (m) => {
  try {
    parentPort.postMessage({ id: m.id, ok: true, value: handlers[m.op](m.arg) });
  } catch (e) {
    parentPort.postMessage({ id: m.id, ok: false, error: String((e && e.message) || e) });
  }
});
`;

export interface CodexHistoryIndexPages {
  pageSize: number;
  pageCount: number;
  freePages: number;
}

export interface CodexHistoryIndex {
  /** Drop every row of the thread (the engine rebuilds them from the record on resume). */
  resetThread(threadId: string): Promise<void>;
  pages(): Promise<CodexHistoryIndexPages>;
  /** Rewrite the file with its live pages only; resolves to the bytes given back. */
  vacuum(): Promise<number>;
  close(): Promise<void>;
}

interface Reply {
  id: number;
  ok: boolean;
  value?: unknown;
  error?: string;
}

/** Open the index in a worker thread; rejects when it cannot be opened. */
export async function openCodexHistoryIndex(file: string): Promise<CodexHistoryIndex> {
  const worker = new Worker(WORKER_SOURCE, { eval: true });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 0;
  let dead: Error | null = null;
  const failAll = (err: Error): void => {
    dead = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  worker.on('message', (m: Reply) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value);
    else p.reject(new Error(m.error ?? 'history index operation failed'));
  });
  worker.on('error', (err) => failAll(err));
  worker.on('exit', (code) => failAll(new Error(`history index worker exited (${code})`)));

  const call = <T>(op: string, arg?: unknown): Promise<T> => {
    if (dead) return Promise.reject(dead);
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ id, op, arg });
    });
  };

  try {
    await call('open', file);
  } catch (err) {
    await worker.terminate();
    throw err;
  }

  let closed = false;
  return {
    resetThread: (threadId) => call<null>('reset', threadId).then(() => undefined),
    pages: () => call<CodexHistoryIndexPages>('pages'),
    vacuum: () => call<number>('vacuum'),
    async close() {
      if (closed) return;
      closed = true;
      // The connection closes first; only a worker without one is ended.
      await call('close').catch(() => undefined);
      await worker.terminate();
    },
  };
}
