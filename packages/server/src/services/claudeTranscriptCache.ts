/**
 * Incremental parse cache for Claude session transcripts (Story 57.1).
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
 * memory LRU. Memory only — no disk persistence (Story 57.1 measurement: the
 * cold rebuild of the largest real transcript costs ~130ms, see
 * docs/spike-57.1-turn-cost-baseline.md).
 *
 * Invalidation: cache version, file shrinking below the consumed offset, an
 * explicit `invalidate()` (Hammoc's own rewrites/deletes call it), and a
 * BOUNDARY FINGERPRINT — the first bytes of the file and the bytes just before
 * the consumed offset are re-read and compared on every call, which catches an
 * equal-or-larger overwrite (restore, rewrite, external edit). A file whose head
 * and tail survive while only its middle changes is not detected (documented
 * limit). Any failure inside the cache path drops the entry and answers from the
 * full parse, so a cache defect can never surface as a load error.
 */

import { promises as fsp } from 'fs';
import path from 'path';
import v8 from 'v8';
import type { RawJSONLMessage } from '@hammoc/shared';
import { parseJSONLFile, takeJSONLLine, finishJSONLLines, type JSONLLineState } from './historyParser.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('claudeTranscriptCache');

const CACHE_VERSION = 1;
/** Entries kept in memory, at most. */
const MAX_ENTRIES = 4;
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

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export type TranscriptReadOutcome =
  /** Entry reused; only appended bytes were read. */
  | 'hit'
  /** No entry yet — built from byte 0. */
  | 'build'
  /** Entry invalidated (version / shrink / fingerprint) — rebuilt from byte 0. */
  | 'rebuild'
  /** File absent or not stat-able — answered by the full parse. */
  | 'missing'
  /** Bypass switch on — answered by the full parse. */
  | 'bypass'
  /** The cache path threw — entry dropped, answered by the full parse. */
  | 'fallback';

/** Per-call read report — feeds the turn-cost log line (Story 57.1 AC3). */
export interface TranscriptReadStats {
  outcome: TranscriptReadOutcome;
  /** Bytes this call read from disk (appended range + fingerprints; whole file on a full parse). */
  bytesRead: number;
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
}

export interface ClaudeTranscriptCacheTuning {
  maxEntries: number;
  maxRetainedChars: number;
  readChunkBytes: number;
  fingerprintBytes: number;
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
  private tuning: ClaudeTranscriptCacheTuning;

  constructor(tuning?: Partial<ClaudeTranscriptCacheTuning>) {
    this.tuning = {
      maxEntries: MAX_ENTRIES,
      maxRetainedChars: MAX_RETAINED_CHARS,
      readChunkBytes: READ_CHUNK_BYTES,
      fingerprintBytes: FINGERPRINT_BYTES,
      ...tuning,
    };
  }

  /**
   * Raw records of a transcript — identical to `parseJSONLFile(filePath)` for
   * the file's current state. The returned array is the caller's to mutate.
   */
  async getRecords(filePath: string, stats?: TranscriptReadStats): Promise<RawJSONLMessage[]> {
    const report = stats ?? { outcome: 'hit', bytesRead: 0 };
    report.bytesRead = 0;
    if (this.bypass) {
      report.outcome = 'bypass';
      return this.fullParse(filePath, report);
    }
    let key = filePath;
    try {
      key = path.resolve(filePath);
      // Captured at call time: a read queued before an invalidate() must not re-store.
      const generation = this.generations.get(key) ?? 0;
      return await this.withLock(key, () => this.readLocked(key, filePath, generation, report));
    } catch (err) {
      log.warn(
        `transcript cache failed, answering from full parse: ${key} — ${err instanceof Error ? err.message : String(err)}`,
      );
      this.entries.delete(key);
      report.outcome = 'fallback';
      return this.fullParse(filePath, report);
    }
  }

  /** Drop a transcript's entry — call wherever Hammoc rewrites or deletes the file. */
  invalidate(filePath: string): void {
    const key = path.resolve(filePath);
    this.entries.delete(key);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
  }

  /**
   * Story BS-35 (AC14): drop every entry under a folder — the old project folder of a
   * relocated project (its transcripts now live, rewritten, under the new one).
   */
  invalidateDirectory(dir: string): void {
    const root = path.resolve(dir);
    const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const prefix = fold(root + path.sep);
    for (const key of [...this.entries.keys(), ...this.generations.keys()]) {
      if (fold(key).startsWith(prefix)) this.invalidate(key);
    }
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
    report.bytesRead = await fsp.stat(filePath).then((s) => s.size, () => 0);
    return parseJSONLFile(filePath);
  }

  private async readLocked(
    key: string,
    filePath: string,
    generation: number,
    report: TranscriptReadStats,
  ): Promise<RawJSONLMessage[]> {
    let size: number;
    try {
      size = (await fsp.stat(filePath)).size;
    } catch {
      // Absent (deleted session) or unreadable — the full parse decides ([] when absent).
      this.entries.delete(key);
      report.outcome = 'missing';
      return parseJSONLFile(filePath);
    }

    const handle = await fsp.open(filePath, 'r');
    try {
      let entry = this.entries.get(key);
      let outcome: TranscriptReadOutcome = entry ? 'hit' : 'build';
      if (entry) {
        const reason = await this.staleReason(entry, handle, size, report);
        if (reason) {
          log.info(`transcript changed under cache (${reason}) — rebuilding: ${key}`);
          this.entries.delete(key);
          entry = undefined;
          outcome = 'rebuild';
        }
      }
      if (!entry) entry = this.emptyEntry();

      const fragment = await this.consume(entry, handle, size, report);
      if (entry.byteOffset > size) {
        throw new Error(`consumed offset ${entry.byteOffset} past file size ${size}`);
      }

      if ((this.generations.get(key) ?? 0) === generation) {
        // LRU touch — re-insertion moves the key to the back of the Map order.
        this.entries.delete(key);
        this.entries.set(key, entry);
        this.evictOverflow();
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

  /**
   * Bound in-memory retention by count and by total size, least recently used
   * first. The newest entry always stays even alone over the size budget: it is
   * the session being worked in, and dropping it would only re-parse the same
   * transcript from byte 0 on its next turn end.
   */
  private evictOverflow(): void {
    let total = 0;
    for (const e of this.entries.values()) total += e.retainedChars;
    while (
      this.entries.size > this.tuning.maxEntries
      || (this.entries.size > 1 && total > this.tuning.maxRetainedChars)
    ) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      total -= this.entries.get(oldest)?.retainedChars ?? 0;
      this.entries.delete(oldest);
    }
  }
}

export const claudeTranscriptCache = new ClaudeTranscriptCache();
