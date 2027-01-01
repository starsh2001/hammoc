/**
 * Incremental parse cache for Claude session transcripts (Story 57.1), with an
 * on-disk copy of the parsed records for long transcripts (Story 66.2).
 *
 * Every turn end, session join, mid-stream rejoin and branch switch re-derives
 * the session's canonical message set from its JSONL transcript. Re-reading the
 * whole file each time made a turn end cost O(conversation length) — a 26MB
 * transcript re-parsed from byte 0 after every reply. Claude Code only ever
 * APPENDS to a transcript, so this cache keeps the parsed RAW RECORDS with the
 * byte offset consumed so far and reads only what was appended since.
 *
 * The output is defined as "exactly what `parseJSONLFile` returns for the same
 * file state" — the full parse is the reference, and the golden tests compare
 * against it byte for byte. Only raw records are cached: the tree build, compact
 * re-parenting, branch pick and view transform still run whole on every call
 * (the transform merges tool results and assigns position-dependent ids, so a
 * tail-only transform would diverge).
 *
 * Follows the Codex rollout cache idioms (codexRolloutCache.ts): chunked reads
 * split at the last newline BYTE (UTF-8 safe), the partial last line carried
 * forward, an event-loop yield between chunks, per-key lock chaining, and a
 * memory LRU bounded by count and by size.
 *
 * On-disk copy (Story 66.2): a transcript of 8MB or more, `<records root>/<slug>/<id>.jsonl`,
 * keeps the records its memory entry holds (unread payloads already dropped) one JSON per
 * line in `<slug>/history-cache/<id>.claude-records`, beside a small `<id>.claude-meta` —
 * cache version, consumed offset, head/tail fingerprints, the transcript's mtime, line state.
 * An open with no memory entry (a server restart, an entry pushed out) loads the copy and
 * reads only the transcript bytes appended past it: a 1.7GB transcript cost 6–13s to parse
 * whole each time (57.1 had ruled persistence out when the largest cold build cost ~130ms —
 * docs/spike-57.1-turn-cost-baseline.md). The records file is only ever appended to and the
 * meta replaced atomically (tmp + rename); writes run after the answer, per transcript in
 * order, yielding between chunks, never into a project being relocated (BS-35), and a failed
 * write leaves one warn line and the memory entry. The names end neither in `.json` (the
 * Codex image cleanup counts `history-cache/*.json` as Codex caches) nor in `.jsonl` (tools
 * globbing `projects/**\/*.jsonl` would count a copy as a second transcript).
 *
 * Invalidation: cache version, file shrinking below the consumed offset, an
 * explicit `invalidate()` (Hammoc's own rewrites/deletes call it — the copy goes
 * too), and a BOUNDARY FINGERPRINT — the first bytes of the file and the bytes
 * just before the consumed offset are re-read and compared on every call, which
 * catches an equal-or-larger overwrite (restore, rewrite, external edit). A copy
 * is refused on the same rules, and also when the transcript did not grow past
 * it yet its mtime moved (an equal-size rewrite), when it is shorter than its
 * meta, holds an unreadable line or another record count — it is removed and the
 * transcript parsed whole. A file whose head and tail survive while only its
 * middle changes is not detected in memory, nor — when it also grew — through a
 * copy, which carries that limit across restarts (documented limit; every rewrite
 * Hammoc makes invalidates explicitly, and Claude Code only appends). Any failure
 * inside the cache path drops the entry and answers from the full parse, so a
 * cache defect can never surface as a load error.
 */

import { promises as fsp, type Stats } from 'fs';
import path from 'path';
import v8 from 'v8';
import type { RawJSONLMessage } from '@hammoc/shared';
import { parseJSONLFile, takeJSONLLine, finishJSONLLines, type JSONLLineState } from './historyParser.js';
import { relocationGate } from './projectRelocationGate.js';
import { claudeConfigDir } from '../utils/claudeConfigDir.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('claudeTranscriptCache');

/**
 * Version of the parse an entry holds — and, since Story 66.2, an on-disk copy, which
 * outlives the process. Bump it whenever the parse rules change (`parseJSONLLine`,
 * `dropUnreadPayloads`, the line rules of `takeJSONLLine` / `finishJSONLLines`): a copy
 * made under the old rules is told apart by this number alone.
 */
const CACHE_VERSION = 1;
/**
 * Entries kept in memory, at most. 4 was sized for 26MB transcripts (57.1); memory is
 * bounded by the size budget below since 2026-12-06, and the count was what pushed most
 * entries out — 68% of December's 1s+ rebuilds had 4+ other conversations read in
 * between (Story 66.2). The count still keeps the usual size small: a heap always filled
 * to the budget lengthens the major GC's mark phase.
 */
const MAX_ENTRIES = 16;
/**
 * Total size the entries may hold, in retained JSON characters (see
 * `JSONLLineState.retainedChars`). A count alone did not bound memory: it was set
 * when a large transcript was 26MB (~38MB of heap), and real transcripts reached
 * 1GB+ — four of them crossed the 4GB heap limit and the server died (2026-12-06).
 * Parsed records measured 1.1–1.9× their JSON size on the heap, so an eighth of
 * the heap limit keeps the cache at roughly a quarter of the heap or less.
 */
const MAX_RETAINED_CHARS = Math.floor(v8.getHeapStatistics().heap_size_limit / 8);
/** Read granularity; an event-loop yield lands between chunks. */
const READ_CHUNK_BYTES = 8 * 1024 * 1024;
/** Bytes compared at the file head and just before the consumed offset. */
const FINGERPRINT_BYTES = 256;
/**
 * Story 66.2: transcripts this large or larger keep an on-disk copy. Below it a cold parse
 * costs 49ms at the median (4–8MB, 124ms at most) — a copy would only add files and a write
 * per turn. Same value as Codex's tail-first threshold.
 */
const COPY_THRESHOLD_BYTES = 8 * 1024 * 1024;
/** Story 66.2: serialized characters a copy write puts out between event-loop yields. */
const COPY_WRITE_CHUNK_CHARS = 4 * 1024 * 1024;
const COPY_DIR = 'history-cache';
const COPY_RECORDS_SUFFIX = '.claude-records';
const COPY_META_SUFFIX = '.claude-meta';
const COPY_META_TMP_SUFFIX = `${COPY_META_SUFFIX}.tmp`;

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

export type TranscriptReadOutcome =
  /** Entry reused; only appended bytes were read. */
  | 'hit'
  /** No entry yet — built from byte 0. */
  | 'build'
  /** Entry or copy invalidated (version / shrink / fingerprint / copy check) — rebuilt from byte 0. */
  | 'rebuild'
  /** Story 66.2: no entry — loaded from the on-disk copy; only appended bytes were read from the transcript. */
  | 'copy'
  /** File absent or not stat-able — answered by the full parse. */
  | 'missing'
  /** Bypass switch on — answered by the full parse. */
  | 'bypass'
  /** The cache path threw — entry dropped, answered by the full parse. */
  | 'fallback';

/** Per-call read report — feeds the turn-cost log line (Story 57.1 AC3). */
export interface TranscriptReadStats {
  outcome: TranscriptReadOutcome;
  /** Bytes this call read from the transcript (appended range + fingerprints; whole file on a full parse). */
  bytesRead: number;
  /** Story 66.2: bytes this call read from the on-disk copy (0 unless the outcome is `copy`). */
  copyBytesRead?: number;
}

/**
 * Story 66.2 (AC 6): why a read wants the records. A `view` read (the session buffer, the
 * history API, the relink) is a conversation being worked with — its entry becomes the most
 * recent. A `probe` (the tail check behind resident-engine reclaiming, the background-task
 * ledger, the live count) needs the whole transcript too, but must not push those out: it
 * uses an entry as it stands, keeps one it built only where there is room, and its entries
 * are the first to go.
 */
export type TranscriptReadPurpose = 'view' | 'probe';

export interface TranscriptReadOptions {
  purpose?: TranscriptReadPurpose;
  /** Short name of the reader for the eviction log line (`buffer`, `history-api`, `relink`, `tail`). */
  reader?: string;
}

interface ReadCause {
  purpose: TranscriptReadPurpose;
  reader: string;
}

/** The full parse's line state (shared rules) plus where this entry stands in the file. */
interface CacheEntry extends JSONLLineState {
  version: number;
  /** Byte offset just past the last complete line consumed. */
  byteOffset: number;
  /** First min(FINGERPRINT_BYTES, byteOffset) bytes of the file. */
  head: Buffer;
  /** Last min(FINGERPRINT_BYTES, byteOffset) bytes before byteOffset. */
  tail: Buffer;
  /** Story 66.2: the transcript's mtime at the read that last moved `byteOffset` — the copy's meta keeps it. */
  mtimeMs: number;
  /** Story 66.2 (AC 6): a probe entry — kept only where there was room, evicted first. */
  probe: boolean;
  /** Story 66.2: where the on-disk copy stands once the writes queued for this entry land (null — not in step). */
  copyAt: CopyPoint | null;
}

interface CopyPoint {
  byteOffset: number;
  recordCount: number;
}

/** Story 66.2: the meta beside a copy's records file. */
interface CopyMeta {
  version: number;
  byteOffset: number;
  /** base64 */
  head: string;
  /** base64 */
  tail: string;
  mtimeMs: number;
  lineIndex: number;
  started: boolean;
  trimTail: RawJSONLMessage | null;
  retainedChars: number;
  /** Length of the records file this meta vouches for — anything past it is an append whose meta never landed. */
  copyBytes: number;
  recordCount: number;
}

interface CopyPaths {
  slug: string;
  dir: string;
  records: string;
  meta: string;
}

interface CopyJob {
  key: string;
  paths: CopyPaths;
  generation: number;
  /** The entry's records array — only ever pushed to, so [0, toCount) stays what it was. */
  records: RawJSONLMessage[];
  /** The copy this job extends; the whole copy is written when the one on disk is not exactly this. */
  from: CopyPoint | null;
  toCount: number;
  meta: Omit<CopyMeta, 'copyBytes' | 'recordCount'>;
}

function isCopyMeta(value: unknown): value is CopyMeta {
  const m = value as Record<string, unknown> | null;
  const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
  return !!m && typeof m === 'object'
    && Number.isInteger(m.version) && count(m.byteOffset)
    && typeof m.head === 'string' && typeof m.tail === 'string'
    && typeof m.mtimeMs === 'number' && count(m.lineIndex) && typeof m.started === 'boolean'
    && (m.trimTail === null || (typeof m.trimTail === 'object' && !Array.isArray(m.trimTail)))
    && typeof m.retainedChars === 'number' && count(m.copyBytes) && count(m.recordCount);
}

/** The transcript id a `history-cache` file name belongs to, when it is a Claude copy's. */
function copyIdOf(name: string): string | null {
  for (const suffix of [COPY_RECORDS_SUFFIX, COPY_META_SUFFIX, COPY_META_TMP_SUFFIX]) {
    if (name.endsWith(suffix) && name.length > suffix.length) return name.slice(0, -suffix.length);
  }
  return null;
}

export interface ClaudeTranscriptCacheTuning {
  maxEntries: number;
  maxRetainedChars: number;
  readChunkBytes: number;
  fingerprintBytes: number;
  /** Story 66.2: transcripts at least this large keep an on-disk copy (tests: 0; Infinity: none). */
  copyThresholdBytes: number;
  /** Story 66.2: the Claude records root — a copy is kept only for `<root>/<slug>/<id>.jsonl`. */
  recordsRoot: () => string;
}

export class ClaudeTranscriptCache {
  /**
   * Rollback / reference switch: on → every call is a plain full parse. Golden
   * tests use it to produce the reference output; flipping it in code is the
   * epic's rollback path. No env var or setting on purpose.
   */
  bypass = false;

  private entries = new Map<string, CacheEntry>();
  private locks = new Map<string, Promise<unknown>>();
  /** Bumped by invalidate(); an in-flight read never re-stores a superseded entry. */
  private generations = new Map<string, number>();
  /** Story 66.2: copy writes, chained per transcript — settled before a copy is read, removed or relocated. */
  private persists = new Map<string, Promise<void>>();
  private tuning: ClaudeTranscriptCacheTuning;

  constructor(tuning?: Partial<ClaudeTranscriptCacheTuning>) {
    this.tuning = {
      maxEntries: MAX_ENTRIES,
      maxRetainedChars: MAX_RETAINED_CHARS,
      readChunkBytes: READ_CHUNK_BYTES,
      fingerprintBytes: FINGERPRINT_BYTES,
      copyThresholdBytes: COPY_THRESHOLD_BYTES,
      recordsRoot: () => path.join(claudeConfigDir(), 'projects'),
      ...tuning,
    };
  }

  /**
   * Raw records of a transcript — identical to `parseJSONLFile(filePath)` for
   * the file's current state. The returned array is the caller's to mutate; the
   * records in it are shared with the cache (and written to its copy after the
   * answer), so no caller changes a record.
   */
  async getRecords(
    filePath: string,
    stats?: TranscriptReadStats,
    read: TranscriptReadOptions = {},
  ): Promise<RawJSONLMessage[]> {
    const report = stats ?? { outcome: 'hit', bytesRead: 0 };
    report.bytesRead = 0;
    report.copyBytesRead = 0;
    if (this.bypass) {
      report.outcome = 'bypass';
      return this.fullParse(filePath, report);
    }
    const cause: ReadCause = { purpose: read.purpose ?? 'view', reader: read.reader ?? 'other' };
    let key = filePath;
    try {
      key = path.resolve(filePath);
      // Captured at call time: a read queued before an invalidate() must not re-store.
      const generation = this.generations.get(key) ?? 0;
      return await this.withLock(key, () => this.readLocked(key, filePath, generation, report, cause));
    } catch (err) {
      log.warn(
        `transcript cache failed, answering from full parse: ${key} — ${err instanceof Error ? err.message : String(err)}`,
      );
      this.entries.delete(key);
      report.outcome = 'fallback';
      return this.fullParse(filePath, report);
    }
  }

  /**
   * Drop a transcript's entry — call wherever Hammoc rewrites or deletes the file. The
   * memory entry goes at once (a read in the same tick no longer gets it); the on-disk copy
   * goes on the transcript's own turn, after a copy write in flight (Story 66.2) — await the
   * result where the next step must not meet the old copy.
   */
  invalidate(filePath: string): Promise<void> {
    const key = path.resolve(filePath);
    this.entries.delete(key);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    const paths = this.copyPathsOf(key);
    if (!paths) return Promise.resolve();
    return this.withLock(key, async () => {
      await this.persists.get(key);
      await this.removeCopyFiles(paths);
    }).catch(() => {});
  }

  /**
   * Story BS-35 (AC14): drop every entry under a folder — the old project folder of a
   * relocated project (its transcripts now live, rewritten, under the new one). Story 66.2:
   * the Claude copies there go too — a project folder's, or every project folder's when
   * `dir` is the records root (a restore in place); Codex cache files stay.
   */
  invalidateDirectory(dir: string): Promise<void> {
    const root = path.resolve(dir);
    const prefix = fold(root + path.sep);
    const keys = new Set([...this.entries.keys(), ...this.generations.keys(), ...this.locks.keys(), ...this.persists.keys()]);
    const pending: Promise<void>[] = [];
    for (const key of keys) {
      if (fold(key).startsWith(prefix)) pending.push(this.invalidate(key));
    }
    // Copies of transcripts this process never read are on disk too.
    pending.push(this.removeCopiesUnder(root));
    return Promise.all(pending).then(() => undefined);
  }

  /**
   * Story 66.2 (BS-35 AC11): wait for every copy write already queued — a relocation calls
   * this (after closing the window to new writes) before the tool moves the folders.
   */
  async settlePersists(): Promise<void> {
    await Promise.all([...this.persists.values()].map((p) => p.catch(() => {})));
  }

  /**
   * Story 66.2 (AC 4): remove what no transcript reads any more — copies whose transcript is
   * gone (Claude Code deletes sessions past `cleanupPeriodDays` on its own, and such a copy
   * would stay forever), a records file or a meta without its other half, temp files a
   * stopped write left. Once at server start; `skipSlug` names slugs an unfinished move holds.
   * Returns how many files went.
   */
  async sweepOrphanCopies(skipSlug: (slug: string) => boolean = () => false): Promise<number> {
    const root = path.resolve(this.tuning.recordsRoot());
    const slugs = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    let removed = 0;
    const exists = (p: string) => fsp.stat(p).then(() => true, () => false);
    for (const slug of slugs) {
      if (!slug.isDirectory() || skipSlug(slug.name) || relocationGate.blocksSlug(slug.name)) continue;
      const slugDir = path.join(root, slug.name);
      const names = await fsp.readdir(path.join(slugDir, COPY_DIR)).catch(() => [] as string[]);
      const ids = new Set(names.map(copyIdOf).filter((id): id is string => id !== null));
      for (const id of ids) {
        const key = path.join(slugDir, `${id}.jsonl`);
        const paths = this.copyPathsOf(key);
        if (!paths) continue;
        await this.withLock(key, async () => {
          await this.persists.get(key);
          if (this.entries.has(key)) return; // in use — its own writes keep it in step
          const doomed = [`${paths.meta}.tmp`];
          if (!(await exists(key))) {
            doomed.push(paths.meta, paths.records);
          } else {
            const [hasRecords, hasMeta] = await Promise.all([exists(paths.records), exists(paths.meta)]);
            if (hasRecords !== hasMeta) doomed.push(hasRecords ? paths.records : paths.meta);
          }
          for (const file of doomed) {
            if (await fsp.rm(file).then(() => true, () => false)) removed++;
          }
        }).catch(() => {});
      }
    }
    if (removed > 0) log.info(`transcript copies: removed ${removed} orphaned file(s) at startup`);
    return removed;
  }

  /** Visible for testing */
  get size(): number {
    return this.entries.size;
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return next;
  }

  private async fullParse(filePath: string, report: TranscriptReadStats): Promise<RawJSONLMessage[]> {
    // Story 66.4: counted as the parse reads, like the cached read — a join waiting on it reports it.
    report.bytesRead = 0;
    return parseJSONLFile(filePath, (bytes) => {
      report.bytesRead += bytes;
    });
  }

  private async readLocked(
    key: string,
    filePath: string,
    generation: number,
    report: TranscriptReadStats,
    cause: ReadCause,
  ): Promise<RawJSONLMessage[]> {
    let stat: Stats;
    try {
      stat = await fsp.stat(filePath);
    } catch (err) {
      // Absent (deleted session) or unreadable — the full parse decides ([] when absent).
      this.entries.delete(key);
      report.outcome = 'missing';
      // Story 66.2: a transcript that is gone (deleted outside Hammoc — Claude Code's own
      // cleanup of old sessions) takes its copy along. Only one that is gone: any other stat
      // failure says nothing about the copy.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') await this.dropCopyLocked(key);
      return parseJSONLFile(filePath);
    }
    const size = stat.size;
    const current = () => (this.generations.get(key) ?? 0) === generation;
    const paths = size >= this.tuning.copyThresholdBytes ? this.copyPathsOf(key) : null;

    const handle = await fsp.open(filePath, 'r');
    try {
      let entry = this.entries.get(key);
      let outcome: TranscriptReadOutcome = entry ? 'hit' : 'build';
      let rebuiltKind: 'view' | 'probe' | null = null;
      if (entry) {
        const reason = await this.staleReason(entry, handle, size, report);
        if (reason) {
          log.info(`transcript changed under cache (${reason}) — rebuilding: ${key}`);
          rebuiltKind = entry.probe ? 'probe' : 'view';
          this.entries.delete(key);
          entry = undefined;
          outcome = 'rebuild';
        }
      }
      // A read queued before an invalidation never takes the copy that invalidation removes.
      if (!entry && paths && current()) {
        const loaded = await this.loadCopy(key, paths, handle, size, stat.mtimeMs, report);
        if (loaded.entry) {
          entry = loaded.entry;
          outcome = 'copy';
        } else if (loaded.refused) {
          outcome = 'rebuild';
        }
      }
      if (!entry) entry = this.emptyEntry();

      const before = entry.byteOffset;
      const fragment = await this.consume(entry, handle, size, report);
      if (entry.byteOffset > size) {
        throw new Error(`consumed offset ${entry.byteOffset} past file size ${size}`);
      }
      if (entry.byteOffset !== before || outcome === 'build' || outcome === 'rebuild') entry.mtimeMs = stat.mtimeMs;

      if (current()) {
        this.place(key, entry, rebuiltKind, cause);
        if (paths) this.scheduleCopy(key, paths, entry, generation);
      }
      report.outcome = outcome;
      // The fragment (a line still being written) is parsed provisionally and never
      // committed — it is re-read until its newline arrives.
      return finishJSONLLines(entry, fragment.toString('utf-8'));
    } finally {
      await handle.close();
    }
  }

  private emptyEntry(): CacheEntry {
    return {
      version: CACHE_VERSION,
      records: [],
      byteOffset: 0,
      lineIndex: 0,
      started: false,
      trimTail: null,
      retainedChars: 0,
      head: Buffer.alloc(0),
      tail: Buffer.alloc(0),
      mtimeMs: 0,
      probe: false,
      copyAt: null,
    };
  }

  /** Why an entry no longer describes the file, or null when it still does. */
  private async staleReason(
    entry: CacheEntry,
    handle: fsp.FileHandle,
    size: number,
    report: TranscriptReadStats,
  ): Promise<string | null> {
    if (entry.version !== CACHE_VERSION) return 'version';
    if (size < entry.byteOffset) return 'shrank';
    const head = await this.readAt(handle, 0, entry.head.length, report);
    if (!head.equals(entry.head)) return 'head fingerprint';
    const tail = await this.readAt(handle, entry.byteOffset - entry.tail.length, entry.tail.length, report);
    if (!tail.equals(entry.tail)) return 'tail fingerprint';
    return null;
  }

  private async readAt(
    handle: fsp.FileHandle,
    position: number,
    length: number,
    report: TranscriptReadStats,
  ): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    report.bytesRead += bytesRead;
    return buffer.subarray(0, bytesRead);
  }

  /**
   * Consume `[byteOffset, size)` in chunks, committing records and offset per
   * chunk together. Returns the trailing bytes after the last newline — a line
   * still being written — which stay unconsumed.
   */
  private async consume(
    entry: CacheEntry,
    handle: fsp.FileHandle,
    size: number,
    report: TranscriptReadStats,
  ): Promise<Buffer> {
    let carry: Buffer = Buffer.alloc(0);
    let readPos = entry.byteOffset;
    while (readPos < size) {
      const chunk = await this.readAt(handle, readPos, Math.min(this.tuning.readChunkBytes, size - readPos), report);
      if (chunk.length === 0) break;
      readPos += chunk.length;
      carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;

      const lastNewline = carry.lastIndexOf(0x0a);
      if (lastNewline === -1) continue; // a line spanning chunks — keep growing

      const complete = carry.subarray(0, lastNewline + 1);
      const lines = complete.toString('utf-8').split('\n');
      lines.pop(); // the empty string after the final newline
      for (const line of lines) takeJSONLLine(entry, line);
      entry.byteOffset += complete.length;
      this.advanceFingerprints(entry, complete);
      carry = Buffer.from(carry.subarray(lastNewline + 1));
      if (readPos < size) await yieldLoop();
    }
    return carry;
  }

  private advanceFingerprints(entry: CacheEntry, consumed: Buffer): void {
    const fp = this.tuning.fingerprintBytes;
    if (entry.head.length < fp) {
      entry.head = Buffer.from(Buffer.concat([entry.head, consumed]).subarray(0, fp));
    }
    entry.tail =
      consumed.length >= fp
        ? Buffer.from(consumed.subarray(consumed.length - fp))
        : Buffer.from(Buffer.concat([entry.tail, consumed]).subarray(-fp));
  }

  // -------------------------------------------------------------------------
  // Memory order (Story 66.2, AC 6)
  // -------------------------------------------------------------------------

  /**
   * Where a read leaves its entry. A view read makes it the most recent view entry (a probe
   * entry it used included). A probe leaves an entry it found where it was; one it rebuilt
   * goes back as what it was; one it built is kept only where there is room for it, as a
   * probe entry — it never pushes another entry out to get in.
   */
  private place(key: string, entry: CacheEntry, rebuiltKind: 'view' | 'probe' | null, cause: ReadCause): void {
    if (cause.purpose === 'view') {
      entry.probe = false;
      // LRU touch — re-insertion moves the key to the back of the Map order.
      this.entries.delete(key);
      this.entries.set(key, entry);
    } else if (this.entries.get(key) === entry) {
      // used as it stands — its place and kind do not change
    } else if (rebuiltKind && !this.entries.has(key)) {
      entry.probe = rebuiltKind === 'probe';
      this.entries.set(key, entry);
    } else if (!this.entries.has(key) && this.hasRoomFor(entry)) {
      entry.probe = true;
      this.entries.set(key, entry);
    } else {
      return;
    }
    this.evictOverflow(cause);
  }

  private hasRoomFor(entry: CacheEntry): boolean {
    if (this.entries.size >= this.tuning.maxEntries) return false;
    let total = entry.retainedChars;
    for (const e of this.entries.values()) total += e.retainedChars;
    return total <= this.tuning.maxRetainedChars;
  }

  /**
   * Bound in-memory retention by count and by total size — probe entries first, then the
   * least recently used. The newest view entry always stays even alone over the size budget:
   * it is the session being worked in, and dropping it would only re-read the same transcript
   * on its next turn end. Each eviction leaves one INFO line naming what pushed it out.
   */
  private evictOverflow(cause: ReadCause): void {
    let total = 0;
    for (const e of this.entries.values()) total += e.retainedChars;
    for (;;) {
      const overCount = this.entries.size > this.tuning.maxEntries;
      if (!overCount && total <= this.tuning.maxRetainedChars) return;
      const victim = this.pickVictim();
      if (!victim) return;
      const [key, entry] = victim;
      this.entries.delete(key);
      total -= entry.retainedChars;
      log.info(
        `transcriptCache: evicted ${key} reason=${overCount ? 'count' : 'size'} kind=${entry.probe ? 'probe' : 'view'} `
        + `by=${cause.purpose}:${cause.reader}`,
      );
    }
  }

  private pickVictim(): [string, CacheEntry] | undefined {
    let newestView: string | undefined;
    for (const [key, e] of this.entries) if (!e.probe) newestView = key;
    for (const pair of this.entries) if (pair[1].probe) return pair;
    for (const pair of this.entries) if (pair[0] !== newestView) return pair;
    return undefined;
  }

  // -------------------------------------------------------------------------
  // On-disk copy (Story 66.2)
  // -------------------------------------------------------------------------

  /** Where `key`'s copy lives — null unless `key` is `<records root>/<slug>/<id>.jsonl`. */
  private copyPathsOf(key: string): CopyPaths | null {
    const base = path.basename(key);
    if (!base.endsWith('.jsonl') || base.length === '.jsonl'.length) return null;
    const slugDir = path.dirname(key);
    if (fold(path.dirname(slugDir)) !== fold(path.resolve(this.tuning.recordsRoot()))) return null;
    const id = base.slice(0, -'.jsonl'.length);
    const dir = path.join(slugDir, COPY_DIR);
    return {
      slug: path.basename(slugDir),
      dir,
      records: path.join(dir, `${id}${COPY_RECORDS_SUFFIX}`),
      meta: path.join(dir, `${id}${COPY_META_SUFFIX}`),
    };
  }

  /**
   * The entry an on-disk copy describes, when it still describes this transcript (SM decision
   * 2). `refused` — a copy was there and did not: it is removed (outside a relocation) and the
   * caller parses the transcript whole.
   */
  private async loadCopy(
    key: string,
    paths: CopyPaths,
    handle: fsp.FileHandle,
    size: number,
    mtimeMs: number,
    report: TranscriptReadStats,
  ): Promise<{ entry?: CacheEntry; refused?: boolean }> {
    // A write queued for this transcript lands first — a copy is read whole or not at all.
    await this.persists.get(key);
    const meta = await this.readMeta(paths.meta);
    if (meta === null) return {}; // no copy (a records file alone is the next write's to replace)
    let reason: string | null = meta === 'corrupt' ? 'meta unreadable' : await this.copyMismatch(meta, handle, size, mtimeMs, report);
    let records: RawJSONLMessage[] | undefined;
    if (!reason && meta !== 'corrupt') {
      const read = await this.readCopyRecords(paths.records, meta, report);
      if (typeof read === 'string') reason = read;
      else records = read;
    }
    if (reason || !records || meta === 'corrupt') {
      log.info(`transcript copy refused (${reason}) — parsing the transcript whole: ${key}`);
      if (!relocationGate.blocksSlug(paths.slug)) await this.removeCopyFiles(paths);
      return { refused: true };
    }
    return {
      entry: {
        version: CACHE_VERSION,
        records,
        byteOffset: meta.byteOffset,
        lineIndex: meta.lineIndex,
        started: meta.started,
        trimTail: meta.trimTail,
        retainedChars: meta.retainedChars,
        head: Buffer.from(meta.head, 'base64'),
        tail: Buffer.from(meta.tail, 'base64'),
        mtimeMs: meta.mtimeMs,
        probe: false,
        copyAt: { byteOffset: meta.byteOffset, recordCount: meta.recordCount },
      },
    };
  }

  /** A copy's meta — null when there is none, `corrupt` when it cannot be used. */
  private async readMeta(file: string): Promise<CopyMeta | null | 'corrupt'> {
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf-8');
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'corrupt';
    }
    try {
      const meta: unknown = JSON.parse(raw);
      return isCopyMeta(meta) ? meta : 'corrupt';
    } catch {
      return 'corrupt';
    }
  }

  /** Why a copy no longer describes the transcript, or null when it still does. */
  private async copyMismatch(
    meta: CopyMeta,
    handle: fsp.FileHandle,
    size: number,
    mtimeMs: number,
    report: TranscriptReadStats,
  ): Promise<string | null> {
    if (meta.version !== CACHE_VERSION) return 'version';
    if (size < meta.byteOffset) return 'shrank';
    const head = Buffer.from(meta.head, 'base64');
    const tail = Buffer.from(meta.tail, 'base64');
    if (head.length > meta.byteOffset || tail.length > meta.byteOffset) return 'meta unreadable';
    if (!(await this.readAt(handle, 0, head.length, report)).equals(head)) return 'head fingerprint';
    if (!(await this.readAt(handle, meta.byteOffset - tail.length, tail.length, report)).equals(tail)) {
      return 'tail fingerprint';
    }
    // Not grown past the copy, yet written since: rewritten in place at the same size.
    if (size === meta.byteOffset && mtimeMs !== meta.mtimeMs) return 'rewritten in place';
    return null;
  }

  /** The records a copy's meta vouches for, or why they cannot be had. */
  private async readCopyRecords(file: string, meta: CopyMeta, report: TranscriptReadStats): Promise<RawJSONLMessage[] | string> {
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(file, 'r');
    } catch {
      return 'records missing';
    }
    try {
      if ((await handle.stat()).size < meta.copyBytes) return 'records shorter than meta';
      const records: RawJSONLMessage[] = [];
      let carry: Buffer = Buffer.alloc(0);
      let position = 0;
      while (position < meta.copyBytes) {
        const chunk = Buffer.allocUnsafe(Math.min(this.tuning.readChunkBytes, meta.copyBytes - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) return 'records shorter than meta';
        position += bytesRead;
        report.copyBytesRead = (report.copyBytesRead ?? 0) + bytesRead;
        carry = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
        const lastNewline = carry.lastIndexOf(0x0a);
        if (lastNewline === -1) continue; // a line spanning chunks — keep growing
        for (const line of carry.subarray(0, lastNewline).toString('utf-8').split('\n')) {
          let record: unknown;
          try {
            record = JSON.parse(line);
          } catch {
            return 'unreadable record line';
          }
          if (typeof record !== 'object' || record === null || Array.isArray(record)) return 'unreadable record line';
          records.push(record as RawJSONLMessage);
        }
        carry = Buffer.from(carry.subarray(lastNewline + 1));
        if (position < meta.copyBytes) await yieldLoop();
      }
      if (carry.length > 0) return 'unterminated record line';
      if (records.length !== meta.recordCount) return 'record count';
      return records;
    } finally {
      await handle.close();
    }
  }

  /**
   * Queue the write that brings the copy up to `entry` — after the answer, per transcript in
   * order. Nothing is queued while the copy is in step, or while the project is being relocated
   * (BS-35 AC10 — the next read after the move writes it).
   */
  private scheduleCopy(key: string, paths: CopyPaths, entry: CacheEntry, generation: number): void {
    const at = entry.copyAt;
    if (at && at.byteOffset === entry.byteOffset && at.recordCount === entry.records.length) return;
    if (relocationGate.blocksSlug(paths.slug)) return;
    const job: CopyJob = {
      key,
      paths,
      generation,
      records: entry.records,
      from: at,
      toCount: entry.records.length,
      meta: {
        version: CACHE_VERSION,
        byteOffset: entry.byteOffset,
        head: entry.head.toString('base64'),
        tail: entry.tail.toString('base64'),
        mtimeMs: entry.mtimeMs,
        lineIndex: entry.lineIndex,
        started: entry.started,
        trimTail: entry.trimTail,
        retainedChars: entry.retainedChars,
      },
    };
    entry.copyAt = { byteOffset: entry.byteOffset, recordCount: entry.records.length };
    const run = async (): Promise<void> => {
      // After the answer: the read's caller finishes its own synchronous work first.
      await yieldLoop();
      await this.writeCopy(job);
    };
    const pending = (this.persists.get(key) ?? Promise.resolve()).then(run, run).finally(() => {
      if (this.persists.get(key) === pending) this.persists.delete(key);
    });
    this.persists.set(key, pending);
  }

  private async writeCopy(job: CopyJob): Promise<void> {
    const superseded = () => (this.generations.get(job.key) ?? 0) !== job.generation;
    // Re-checked at write time: queued behind another write, an invalidation or a relocation
    // may have come meanwhile (a relocation's cleanup drops this entry and the copy alike).
    if (superseded() || relocationGate.blocksSlug(job.paths.slug)) return;
    const tmp = `${job.paths.meta}.tmp`;
    try {
      await fsp.mkdir(job.paths.dir, { recursive: true });
      let base: { copyBytes: number; recordCount: number } | null = null;
      if (job.from) {
        const meta = await this.readMeta(job.paths.meta);
        if (meta && meta !== 'corrupt' && meta.version === CACHE_VERSION
          && meta.byteOffset === job.from.byteOffset && meta.recordCount === job.from.recordCount) {
          const length = await fsp.stat(job.paths.records).then((s) => s.size, () => -1);
          if (length >= meta.copyBytes) {
            // Longer: an append whose meta never landed — cut back to what the meta vouches for.
            if (length > meta.copyBytes) await fsp.truncate(job.paths.records, meta.copyBytes);
            base = { copyBytes: meta.copyBytes, recordCount: meta.recordCount };
          }
        }
      }
      // A whole write drops the meta first: a stop mid-write leaves no meta vouching for half a file.
      if (!base) await fsp.rm(job.paths.meta, { force: true });
      const written = await this.writeRecords(job, base ? base.recordCount : 0, base ? 'a' : 'w', superseded);
      if (written === null || superseded()) return; // the invalidation removes the files after this job
      const meta: CopyMeta = { ...job.meta, copyBytes: (base?.copyBytes ?? 0) + written, recordCount: job.toCount };
      await fsp.writeFile(tmp, JSON.stringify(meta), 'utf-8');
      await fsp.rename(tmp, job.paths.meta);
    } catch (err) {
      // The entry keeps the point this job aimed at, so the same state is not retried read
      // after read; the next write (once the transcript grows) finds the meta on disk not at
      // that point and writes the copy whole.
      log.warn(`transcript copy not written (memory only): ${job.key} — ${err instanceof Error ? err.message : String(err)}`);
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** Append records `[from, job.toCount)` as JSON lines — bytes written, or null when superseded midway. */
  private async writeRecords(
    job: CopyJob,
    from: number,
    flags: 'a' | 'w',
    superseded: () => boolean,
  ): Promise<number | null> {
    const handle = await fsp.open(job.paths.records, flags);
    let written = 0;
    try {
      let parts: string[] = [];
      let chars = 0;
      const flush = async (): Promise<void> => {
        if (parts.length === 0) return;
        const buffer = Buffer.from(parts.join(''), 'utf-8');
        parts = [];
        chars = 0;
        for (let offset = 0; offset < buffer.length;) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
          offset += bytesWritten;
        }
        written += buffer.length;
      };
      for (let i = from; i < job.toCount; i++) {
        const line = `${JSON.stringify(job.records[i])}\n`;
        parts.push(line);
        chars += line.length;
        if (chars >= COPY_WRITE_CHUNK_CHARS) {
          await flush();
          await yieldLoop();
          if (superseded()) return null;
        }
      }
      await flush();
      return written;
    } finally {
      await handle.close();
    }
  }

  private async removeCopyFiles(paths: CopyPaths): Promise<void> {
    for (const file of [paths.meta, `${paths.meta}.tmp`, paths.records]) {
      await fsp.rm(file, { force: true }).catch(() => {});
    }
  }

  /** The missing-transcript branch of a read — already on the transcript's lock. */
  private async dropCopyLocked(key: string): Promise<void> {
    const paths = this.copyPathsOf(key);
    if (!paths || relocationGate.blocksSlug(paths.slug)) return;
    await this.persists.get(key);
    await this.removeCopyFiles(paths);
  }

  /** The Claude copies under a project folder, or under every project folder of the records root. */
  private async removeCopiesUnder(dir: string): Promise<void> {
    const root = path.resolve(this.tuning.recordsRoot());
    let slugDirs: string[];
    if (fold(dir) === fold(root)) {
      const slugs = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
      slugDirs = slugs.filter((s) => s.isDirectory()).map((s) => path.join(root, s.name));
    } else if (fold(path.dirname(dir)) === fold(root)) {
      slugDirs = [dir];
    } else {
      return; // not a project folder — it holds no copies
    }
    for (const slugDir of slugDirs) {
      const names = await fsp.readdir(path.join(slugDir, COPY_DIR)).catch(() => [] as string[]);
      const ids = new Set(names.map(copyIdOf).filter((id): id is string => id !== null));
      for (const id of ids) {
        const key = path.join(slugDir, `${id}.jsonl`);
        const paths = this.copyPathsOf(key);
        if (!paths) continue;
        await this.withLock(key, async () => {
          await this.persists.get(key);
          await this.removeCopyFiles(paths);
        }).catch(() => {});
      }
    }
  }
}

export const claudeTranscriptCache = new ClaudeTranscriptCache();
