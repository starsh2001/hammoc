/**
 * ISSUE-196: Codex image cleanup — frees the disk space finished Codex conversations spend
 * on pictures the engine will never send again (the cut itself: utils/codexRolloutImageTrim).
 *
 * A round, per record (largest first, records idle for `idleDays` only):
 *   1. read the record once to find its last compaction, then again through the cut into a
 *      temp file beside it (zstd again when the record was compressed);
 *   2. swap only if the record is byte-for-byte the one that was read (size + mtime) and no
 *      Hammoc conversation is answering in it: original → .bak, temp → original, mtime kept;
 *   3. drop the record's rows from the engine's history index (thread_history_N.sqlite). The
 *      index stores BYTE OFFSETS into the record and does not notice a rewrite — [observed]
 *      0.177.4: a shrunk record kept serving the stale rows with the old end offset — while
 *      a record without rows is rebuilt from the new file on its next resume ([observed]);
 *   4. drop Hammoc's parsed-history cache for the thread and the session image-store copies
 *      of pictures that are gone from the record (copies still referenced stay);
 *   5. delete the .bak. A failure in 2–3 puts the original back.
 * After the last record, an index that is mostly free pages is rewritten with its live pages
 * only (utils/codexHistoryIndex — every index statement runs in a worker thread, never on the
 * server's event loop) — unless a Codex conversation is answering, when it waits for a later
 * round. The check reads the free space, not this round's changes, so a later round also
 * gives back what an earlier one could not.
 *
 * Left alone: records written within the idle window, records a Hammoc conversation is
 * answering in, records another conversation's history points into by byte position (a
 * fork's `history_base.end_byte_offset` — [observed] 7 of 7392), and compressed records
 * when this Node.js has no zstd. A crash mid-swap leaves `.hammoc-trim.*` files that the
 * next round settles first.
 */
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import type { Readable, Writable } from 'node:stream';
import type {
  CodexImageCleanupPreview,
  CodexImageCleanupSkipReason,
  CodexImageCleanupState,
} from '@hammoc/shared';
import { codexHomeDir } from '../utils/codexHome.js';
import { claudeConfigDir } from '../utils/claudeConfigDir.js';
import { isCompactionLine, keptImageFiles, trimRolloutLine } from '../utils/codexRolloutImageTrim.js';
import { openCodexHistoryIndex, type CodexHistoryIndex } from '../utils/codexHistoryIndex.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexImageCleanup');

const ROLLOUT_NAME_RE = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/;
const TMP_SUFFIX = '.hammoc-trim.tmp';
const BAK_SUFFIX = '.hammoc-trim.bak';
const HISTORY_INDEX_RE = /^thread_history_(\d+)\.sqlite$/;
const DEFAULT_IDLE_DAYS = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_LINE_MAX_BYTES = 8 * 1024 * 1024;
/** The index is rewritten when free pages make up this share of it, or this many bytes —
 *  a rewrite copies every live page, so a little free space is left for the engine to reuse. */
const SHRINK_MIN_FREE_SHARE = 0.25;
const SHRINK_MIN_FREE_BYTES = 1024 * 1024 * 1024;

interface RolloutFile {
  threadId: string;
  path: string;
  compressed: boolean;
  size: number;
  mtimeMs: number;
}

export interface CodexImageCleanupDeps {
  codexHome?: () => string;
  claudeProjectsDir?: () => string;
  isSessionStreaming?: (sessionId: string) => boolean;
  invalidateHistoryCache?: (sessionId: string, projectDir: string) => Promise<void>;
  backupRunning?: () => boolean;
  lastBackupAt?: () => Promise<number | undefined>;
  openHistoryIndex?: (file: string) => Promise<CodexHistoryIndex>;
  /** Some Codex conversation is answering here now — it may write the history index. */
  codexAnswering?: () => boolean;
  now?: () => number;
}

const zstdSupported = (): boolean =>
  typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === 'function' &&
  typeof (zlib as { createZstdCompress?: unknown }).createZstdCompress === 'function';

/** node:sqlite (Node.js 22.5+), loaded on first use through require — a static import would
 *  fail the whole server on an older Node.js, and a bundler-resolved import drops the prefix. */
const requireBuiltin = createRequire(import.meta.url);
async function sqliteAvailable(): Promise<boolean> {
  try {
    requireBuiltin('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

const emptyState = (): CodexImageCleanupState => ({
  status: 'idle',
  total: 0,
  done: 0,
  changed: 0,
  bytesBefore: 0,
  bytesAfter: 0,
  imagesRemoved: 0,
  generatedStripped: 0,
  imageCopyBytesFreed: 0,
  historyIndexBytesFreed: 0,
  skippedChanged: 0,
  errors: [],
});

class CancelledError extends Error {}

export class CodexImageCleanupService {
  private state: CodexImageCleanupState = emptyState();
  private cancelRequested = false;
  private round: Promise<void> | null = null;
  /** First-line verdicts, keyed by path + size + mtime (a record that changes is re-read). */
  private forkSourceCache = new Map<string, string | null>();

  constructor(private readonly deps: CodexImageCleanupDeps = {}) {}

  private codexHome(): string {
    return this.deps.codexHome?.() ?? codexHomeDir();
  }

  private claudeProjectsDir(): string {
    return this.deps.claudeProjectsDir?.() ?? path.join(claudeConfigDir(), 'projects');
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async isStreaming(threadId: string): Promise<boolean> {
    if (this.deps.isSessionStreaming) return this.deps.isSessionStreaming(threadId);
    const { isSessionStreaming } = await import('../handlers/websocket.js');
    return isSessionStreaming(threadId);
  }

  private async codexAnswering(): Promise<boolean> {
    if (this.deps.codexAnswering) return this.deps.codexAnswering();
    const { isAnyCodexStreamRunning } = await import('../handlers/websocket.js');
    return isAnyCodexStreamRunning();
  }

  private async backupRunning(): Promise<boolean> {
    if (this.deps.backupRunning) return this.deps.backupRunning();
    const { backupRunService } = await import('./backupRunService.js');
    return backupRunService.isRunningOrPreparing();
  }

  private async lastBackupAt(): Promise<number | undefined> {
    if (this.deps.lastBackupAt) return this.deps.lastBackupAt();
    try {
      const { backupSettingsService } = await import('./backupSettingsService.js');
      return (await backupSettingsService.getSummary()).schedule.lastSuccessAt;
    } catch {
      return undefined;
    }
  }

  private async invalidateHistoryCache(threadId: string, projectDir: string): Promise<void> {
    if (this.deps.invalidateHistoryCache) return this.deps.invalidateHistoryCache(threadId, projectDir);
    const { codexRolloutCache } = await import('./codexRolloutCache.js');
    await codexRolloutCache.invalidate(threadId, projectDir);
  }

  getState(): CodexImageCleanupState {
    return { ...this.state, errors: [...this.state.errors] };
  }

  cancel(): CodexImageCleanupState {
    if (this.state.status === 'running') this.cancelRequested = true;
    return this.getState();
  }

  /** Test seam: wait for the round in flight. */
  async settle(): Promise<void> {
    await this.round;
  }

  // ---------------------------------------------------------------------------
  // Store walk
  // ---------------------------------------------------------------------------

  private async listRollouts(): Promise<{ rollouts: RolloutFile[]; leftovers: string[] }> {
    const root = path.join(this.codexHome(), 'sessions');
    const rollouts: RolloutFile[] = [];
    const leftovers: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < 3) await walk(full, depth + 1);
          continue;
        }
        if (e.name.endsWith(TMP_SUFFIX) || e.name.endsWith(BAK_SUFFIX)) {
          leftovers.push(full);
          continue;
        }
        const m = ROLLOUT_NAME_RE.exec(e.name);
        if (!m) continue;
        try {
          const st = await fs.stat(full);
          rollouts.push({ threadId: m[1], path: full, compressed: !!m[2], size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          /* vanished mid-walk */
        }
      }
    };
    await walk(root, 0);
    return { rollouts, leftovers };
  }

  private openLines(file: string, compressed: boolean): { lines: readline.Interface; close: () => void } {
    const raw = createReadStream(file);
    const input: Readable = compressed ? raw.pipe((zlib as unknown as { createZstdDecompress(): import('node:stream').Transform }).createZstdDecompress()) : raw;
    raw.on('error', (err) => input.destroy(err));
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    return {
      lines,
      close: () => {
        lines.close();
        raw.destroy();
        input.destroy();
      },
    };
  }

  /** The thread a fork's record points into by byte position, or null. */
  private async forkSourceOf(r: RolloutFile): Promise<string | null> {
    const key = `${r.path}|${r.size}|${r.mtimeMs}`;
    if (this.forkSourceCache.has(key)) return this.forkSourceCache.get(key)!;
    let verdict: string | null = null;
    if (!r.compressed || zstdSupported()) {
      const { lines, close } = this.openLines(r.path, r.compressed);
      try {
        for await (const first of lines) {
          if (first.length <= FIRST_LINE_MAX_BYTES && first.includes('"forked_from_id"')) {
            const payload = (JSON.parse(first) as { payload?: { history_base?: { thread_id?: unknown; end_byte_offset?: unknown } } }).payload;
            const base = payload?.history_base;
            if (typeof base?.thread_id === 'string' && typeof base.end_byte_offset === 'number') verdict = base.thread_id;
          }
          break;
        }
      } catch {
        verdict = null;
      } finally {
        close();
      }
    }
    this.forkSourceCache.set(key, verdict);
    return verdict;
  }

  private async historyIndexFile(): Promise<string | null> {
    let best: { n: number; file: string } | null = null;
    try {
      for (const name of await fs.readdir(this.codexHome())) {
        const m = HISTORY_INDEX_RE.exec(name);
        if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), file: path.join(this.codexHome(), name) };
      }
    } catch {
      return null;
    }
    return best?.file ?? null;
  }

  private async classify(idleDays: number): Promise<{
    candidates: RolloutFile[];
    all: RolloutFile[];
    leftovers: string[];
    skipped: Partial<Record<CodexImageCleanupSkipReason, number>>;
  }> {
    const { rollouts, leftovers } = await this.listRollouts();
    const cutoff = this.now() - idleDays * DAY_MS;
    const sources = new Set<string>();
    for (const r of rollouts) {
      const source = await this.forkSourceOf(r);
      if (source) sources.add(source);
    }
    const skipped: Partial<Record<CodexImageCleanupSkipReason, number>> = {};
    const skip = (reason: CodexImageCleanupSkipReason): void => {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    };
    const candidates: RolloutFile[] = [];
    const zstd = zstdSupported();
    for (const r of rollouts) {
      if (r.mtimeMs > cutoff) skip('recent');
      else if (sources.has(r.threadId)) skip('fork-source');
      else if (r.compressed && !zstd) skip('zstd-unsupported');
      else if (await this.isStreaming(r.threadId)) skip('running');
      else candidates.push(r);
    }
    candidates.sort((a, b) => b.size - a.size);
    return { candidates, all: rollouts, leftovers, skipped };
  }

  // ---------------------------------------------------------------------------
  // Preview / start
  // ---------------------------------------------------------------------------

  async preview(idleDays = DEFAULT_IDLE_DAYS): Promise<CodexImageCleanupPreview> {
    const days = normalizeIdleDays(idleDays);
    const { candidates, all, skipped } = await this.classify(days);
    const indexFile = await this.historyIndexFile();
    const historyIndexBytes = indexFile ? (await fs.stat(indexFile).catch(() => null))?.size : undefined;
    const backupRunning = await this.backupRunning();
    const preview: CodexImageCleanupPreview = {
      idleDays: days,
      candidates: candidates.length,
      candidateBytes: candidates.reduce((n, r) => n + r.size, 0),
      totalRecords: all.length,
      totalBytes: all.reduce((n, r) => n + r.size, 0),
      skipped,
      ...(historyIndexBytes !== undefined && { historyIndexBytes }),
      backupRunning,
    };
    const lastBackupAt = await this.lastBackupAt();
    if (lastBackupAt !== undefined) preview.lastBackupAt = lastBackupAt;
    const block = await this.blockReason(backupRunning);
    if (block) preview.blocked = { code: block };
    return preview;
  }

  private async blockReason(backupRunning: boolean): Promise<NonNullable<CodexImageCleanupPreview['blocked']>['code'] | null> {
    if (this.state.status === 'running') return 'already-running';
    if (backupRunning) return 'backup-running';
    if (!this.deps.openHistoryIndex && !(await sqliteAvailable())) return 'sqlite-unsupported';
    return null;
  }

  /** Start a round in the background; the returned state is its first frame. */
  async start(idleDays = DEFAULT_IDLE_DAYS): Promise<{ state: CodexImageCleanupState } | { blocked: NonNullable<CodexImageCleanupPreview['blocked']>['code'] }> {
    const block = await this.blockReason(await this.backupRunning());
    if (block) return { blocked: block };
    const days = normalizeIdleDays(idleDays);
    this.cancelRequested = false;
    this.state = { ...emptyState(), status: 'running', phase: 'records', idleDays: days, startedAt: this.now() };
    this.round = this.runRound(days).catch((err) => {
      log.error(`cleanup round failed: ${(err as Error).stack ?? err}`);
      this.state = { ...this.state, status: 'failed', failure: (err as Error).message, finishedAt: this.now(), current: undefined, phase: undefined };
    });
    return { state: this.getState() };
  }

  // ---------------------------------------------------------------------------
  // Round
  // ---------------------------------------------------------------------------

  private async runRound(idleDays: number): Promise<void> {
    const { candidates, leftovers } = await this.classify(idleDays);
    const indexFile = await this.historyIndexFile();
    let index: CodexHistoryIndex | null = null;
    if (indexFile) {
      try {
        index = await (this.deps.openHistoryIndex ?? openCodexHistoryIndex)(indexFile);
      } catch (err) {
        throw new Error(`The Codex history index could not be opened: ${(err as Error).message}`);
      }
    }
    try {
      const resetIndex = async (threadId: string): Promise<void> => {
        if (index) await index.resetThread(threadId);
      };
      await this.settleLeftovers(leftovers, resetIndex);
      const places = await this.indexHammocPlaces();
      this.state.total = candidates.length;
      for (const r of candidates) {
        if (this.cancelRequested) break;
        this.state.current = r.threadId;
        try {
          await this.cleanOne(r, resetIndex, places);
        } catch (err) {
          if (err instanceof CancelledError) break;
          log.warn(`cleanup of ${r.threadId} failed: ${(err as Error).message}`);
          this.state.errors.push({ threadId: r.threadId, message: (err as Error).message });
        }
        this.state.done++;
        await new Promise((resolve) => setImmediate(resolve));
      }
      this.state.current = undefined;
      if (index && !this.cancelRequested) await this.shrinkIndex(index);
    } finally {
      await index?.close().catch((err) => log.warn(`history index not closed: ${(err as Error).message}`));
    }
    this.state = {
      ...this.state,
      status: this.cancelRequested ? 'cancelled' : 'completed',
      finishedAt: this.now(),
      current: undefined,
      phase: undefined,
    };
    log.info(
      `cleanup ${this.state.status}: ${this.state.changed}/${this.state.done} records changed, ` +
        `${this.state.bytesBefore}→${this.state.bytesAfter} bytes, ${this.state.imagesRemoved} pictures, ` +
        `${this.state.generatedStripped} generated, copies ${this.state.imageCopyBytesFreed}, index ${this.state.historyIndexBytesFreed}` +
        (this.state.historyIndexDeferred ? ' (index rewrite deferred: a Codex conversation was answering)' : ''),
    );
  }

  /** A crash mid-swap: a temp is dropped, a .bak beside its record means the swap landed (index reset again), a lone .bak is put back. */
  private async settleLeftovers(leftovers: string[], resetIndex: (threadId: string) => Promise<void>): Promise<void> {
    for (const file of leftovers) {
      try {
        if (file.endsWith(TMP_SUFFIX)) {
          await fs.rm(file, { force: true });
          continue;
        }
        const original = file.slice(0, -BAK_SUFFIX.length);
        const m = ROLLOUT_NAME_RE.exec(path.basename(original));
        if (existsSync(original)) {
          if (m) await resetIndex(m[1]);
          await fs.rm(file, { force: true });
        } else {
          await fs.rename(file, original);
        }
      } catch (err) {
        log.warn(`leftover ${file} not settled: ${(err as Error).message}`);
      }
    }
  }

  /** Thread id → Hammoc project folders holding its image copies / parsed-history cache. */
  private async indexHammocPlaces(): Promise<{ images: Map<string, string[]>; caches: Map<string, string[]> }> {
    const images = new Map<string, string[]>();
    const caches = new Map<string, string[]>();
    const add = (map: Map<string, string[]>, id: string, dir: string): void => {
      const list = map.get(id);
      if (list) list.push(dir);
      else map.set(id, [dir]);
    };
    const root = this.claudeProjectsDir();
    let slugs: string[] = [];
    try {
      slugs = await fs.readdir(root);
    } catch {
      return { images, caches };
    }
    for (const slug of slugs) {
      const dir = path.join(root, slug);
      for (const id of await fs.readdir(path.join(dir, 'images')).catch(() => [] as string[])) add(images, id, dir);
      for (const f of await fs.readdir(path.join(dir, 'history-cache')).catch(() => [] as string[])) {
        if (f.endsWith('.json')) add(caches, f.slice(0, -'.json'.length), dir);
      }
    }
    return { images, caches };
  }

  private async cleanOne(
    r: RolloutFile,
    resetIndex: (threadId: string) => Promise<void>,
    places: { images: Map<string, string[]>; caches: Map<string, string[]> },
  ): Promise<void> {
    // Pass 1: where the last compaction is.
    let lastCompaction = -1;
    let lineCount = 0;
    {
      const { lines, close } = this.openLines(r.path, r.compressed);
      try {
        for await (const line of lines) {
          if (isCompactionLine(line)) lastCompaction = lineCount;
          lineCount++;
          if (lineCount % 2000 === 0 && this.cancelRequested) throw new CancelledError();
        }
      } finally {
        close();
      }
    }

    // Pass 2: the cut, into a temp file beside the record.
    const tmp = r.path + TMP_SUFFIX;
    const fileExists = new Map<string, boolean>();
    const generatedExists = (p: string): boolean => {
      let hit = fileExists.get(p);
      if (hit === undefined) {
        hit = existsSync(p);
        fileExists.set(p, hit);
      }
      return hit;
    };
    const removed = new Set<string>();
    const kept = new Set<string>();
    let imagesRemoved = 0;
    let generatedStripped = 0;
    let index = 0;
    const fileOut = createWriteStream(tmp);
    const sink: Writable = r.compressed
      ? (zlib as unknown as { createZstdCompress(): import('node:stream').Transform }).createZstdCompress()
      : fileOut;
    if (r.compressed) sink.pipe(fileOut);
    const finished = once(fileOut, 'close');
    const { lines, close } = this.openLines(r.path, r.compressed);
    try {
      for await (const line of lines) {
        const cut = trimRolloutLine(line, index < lastCompaction, generatedExists);
        imagesRemoved += cut.imagesRemoved;
        if (cut.generatedStripped) generatedStripped++;
        for (const f of cut.removedFiles) removed.add(f);
        keptImageFiles(line, cut.line, kept);
        index++;
        if (!sink.write(cut.line + '\n')) await once(sink, 'drain');
        if (index % 2000 === 0 && this.cancelRequested) throw new CancelledError();
      }
      sink.end();
      await finished;
    } catch (err) {
      sink.destroy();
      fileOut.destroy();
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    } finally {
      close();
    }

    if (index !== lineCount) {
      await fs.rm(tmp, { force: true });
      throw new Error(`the record changed while it was read (${lineCount} → ${index} lines)`);
    }
    if (imagesRemoved === 0 && generatedStripped === 0) {
      await fs.rm(tmp, { force: true });
      return;
    }

    // Swap — only the exact bytes that were read, and only while nobody answers in it.
    const st = await fs.stat(r.path);
    if (st.size !== r.size || st.mtimeMs !== r.mtimeMs || (await this.isStreaming(r.threadId))) {
      await fs.rm(tmp, { force: true });
      this.state.skippedChanged++;
      return;
    }
    const after = (await fs.stat(tmp)).size;
    const bak = r.path + BAK_SUFFIX;
    await fs.rename(r.path, bak);
    try {
      await fs.rename(tmp, r.path);
    } catch (err) {
      await fs.rename(bak, r.path);
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    try {
      await resetIndex(r.threadId);
    } catch (err) {
      await fs.rm(r.path, { force: true });
      await fs.rename(bak, r.path);
      throw new Error(`the Codex history index could not be updated: ${(err as Error).message}`);
    }
    await fs.utimes(r.path, st.atime, st.mtime).catch(() => {});
    await fs.rm(bak, { force: true });

    this.state.changed++;
    this.state.bytesBefore += r.size;
    this.state.bytesAfter += after;
    this.state.imagesRemoved += imagesRemoved;
    this.state.generatedStripped += generatedStripped;

    // Hammoc's own views of the thread.
    const cacheDirs = places.caches.get(r.threadId) ?? [];
    for (const dir of cacheDirs.length > 0 ? cacheDirs : [this.claudeProjectsDir()]) {
      await this.invalidateHistoryCache(r.threadId, dir).catch(() => {});
    }
    for (const dir of places.images.get(r.threadId) ?? []) {
      const imageDir = path.join(dir, 'images', r.threadId);
      for (const f of removed) {
        if (kept.has(f)) continue;
        const file = path.join(imageDir, f);
        const size = (await fs.stat(file).catch(() => null))?.size;
        if (size === undefined) continue;
        await fs.rm(file, { force: true }).then(() => {
          this.state.imageCopyBytesFreed += size;
        }, () => {});
      }
    }
  }

  /**
   * Give the index's free pages back to the disk: one rewrite of the live pages, in the
   * index's worker thread. Skipped — for a later round — while a Codex conversation answers:
   * the rewrite holds the write lock for its whole run, longer than the engine waits for it.
   */
  private async shrinkIndex(index: CodexHistoryIndex): Promise<void> {
    try {
      const { pageSize, pageCount, freePages } = await index.pages();
      if (freePages === 0) return;
      if (freePages < pageCount * SHRINK_MIN_FREE_SHARE && freePages * pageSize < SHRINK_MIN_FREE_BYTES) return;
      if (await this.codexAnswering()) {
        this.state.historyIndexDeferred = true;
        return;
      }
      this.state.phase = 'index';
      this.state.historyIndexBytesFreed = await index.vacuum();
    } catch (err) {
      log.warn(`history index not shrunk: ${(err as Error).message}`);
    }
  }
}

function normalizeIdleDays(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_IDLE_DAYS;
  return Math.min(3650, Math.max(1, n));
}

export const codexImageCleanupService = new CodexImageCleanupService();
