/**
 * Parsed-transcript cache for Codex rollout files (2026-09-13 outage fix).
 *
 * The rollout store is append-only and Codex records tool output VERBATIM,
 * so a screenshot-heavy session grows a transcript that is expensive to parse
 * (the outage: a 537MB rollout parsed whole on a cold session open pinned the
 * event loop for five minutes). This cache makes the full parse a ONCE-per-
 * session cost:
 *
 * - **Incremental**: the parse state (prompt-event set, line counter) and the
 *   accumulated messages persist with the BYTE OFFSET consumed so far; every
 *   later open parses only the appended bytes. Tool outputs whose call sits in
 *   an earlier chunk merge onto the cached message via the accumulator's
 *   call-id map (rebuilt on load).
 * - **Tail-first cold open**: a large file with no cache is answered from a
 *   window at the END of the file (the UI shows the latest page first), while
 *   a background full build sweeps the whole file once and then replaces the
 *   window — `complete` tells callers which world they are in, and
 *   `whenComplete` lets a caller holding the window swap in the whole later.
 * - **Bounded**: reads are chunked with event-loop yields between chunks, so
 *   even the background sweep of a monster file never stalls the server.
 *
 * Persistence: one JSON file per session under
 * `<projectDir>/history-cache/<sessionId>.json` (beside the session image dir
 * convention `<projectDir>/images/<sessionId>`), written atomically
 * (tmp + rename). Invalidation is structural: version bump, rollout path
 * change, or the file shrinking below the consumed offset (rotation/truncate)
 * all discard the cache and rebuild.
 *
 * Forks (RU-08 v2 #1 / ISSUE-171): a forked thread's transcript starts with
 * its source's prefix up to the fork's cut (resolveCodexForkAncestry). The
 * prefixes are parsed ahead of the fork's own file on every build from byte
 * 0 and recorded with the entry; a recorded source that is gone or shorter
 * than its cut invalidates the cache. When the store could not be read while
 * resolving them, the result is served but never persisted, and the next open
 * resolves again.
 */

import { promises as fsp } from 'fs';
import path from 'path';
import type { HistoryMessage } from '@hammoc/shared';
import {
  parseCodexRolloutChunk,
  parseCodexAncestry,
  resolveCodexForkAncestry,
  collectCodexUserPromptEventsFromFile,
  createCodexParseState,
  createCodexParseAccumulator,
  type CodexParseState,
  type CodexParseAccumulator,
  type CodexImageContext,
  type CodexRolloutLocator,
  type CodexRolloutSegment,
} from './codexHistoryParser.js';
import { createLogger } from '../utils/logger.js';
import { relocationGate } from './projectRelocationGate.js';
import { existingRolloutForm, openRolloutStream, rolloutTextSize, sameRollout } from './codexRolloutFile.js';

const log = createLogger('codexRolloutCache');

const CACHE_VERSION = 16;
/** Files at or under this size are built inline on a cold open (fast enough). */
const TAIL_FIRST_THRESHOLD_BYTES = 8 * 1024 * 1024;
/** Growing tail windows tried on a cold open of a large file. */
const TAIL_WINDOWS_BYTES = [4 * 1024 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024];
/** Stop growing the tail window once this many messages restored. */
const TAIL_TARGET_MESSAGES = 120;
/** Read granularity; an event-loop yield lands between chunks. */
const READ_CHUNK_BYTES = 8 * 1024 * 1024;
/** In-memory entries kept; least-recently-used beyond this are persisted and dropped. */
const MAX_MEMORY_ENTRIES = 8;

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface CacheEntry {
  rolloutPath: string;
  /** Byte offset just past the last complete line consumed. */
  byteOffset: number;
  /** True once a sweep from byte 0 has covered the file start. */
  complete: boolean;
  /** A fork's inherited source prefixes, parsed ahead of the file (oldest first). */
  ancestry: CodexRolloutSegment[];
  /** The ancestry could not be resolved (store unreadable) — never persisted, re-resolved next open. */
  ancestryProvisional: boolean;
  state: CodexParseState;
  acc: CodexParseAccumulator;
  /** Background full build in flight (tail-first cold open); null otherwise. */
  buildPromise: Promise<void> | null;
  dirty: boolean;
  persisting: boolean;
}

interface PersistedCache {
  version: number;
  rolloutPath: string;
  byteOffset: number;
  complete: boolean;
  ancestry: CodexRolloutSegment[];
  lineIndex: number;
  hasUserMessageEvents: boolean;
  realUserPrompts: string[];
  pendingUserMessages: CodexParseState['pendingUserMessages'];
  openHarness?: CodexParseState['openHarness'];
  yieldedShells?: CodexParseState['yieldedShells'];
  withheldAnswerIds?: CodexParseState['withheldAnswerIds'];
  messages: HistoryMessage[];
}

/** Resolved fork lineage for a build from byte 0. */
interface Lineage {
  ancestry: CodexRolloutSegment[];
  provisional: boolean;
}

export interface CodexCacheRequest {
  sessionId: string;
  rolloutPath: string;
  /** Base dir for the cache file (the project dir the image convention uses). */
  projectDir: string;
  imageContext?: CodexImageContext;
  /** Finds a fork source's rollout by thread id. Absent → forks restore as their own turns only. */
  locateRollout?: CodexRolloutLocator;
  /**
   * Await the background full build before answering — used when the caller
   * needs history OLDER than the tail window (scroll-up pagination).
   */
  waitComplete?: boolean;
  /**
   * Story 66.4: counts the rollout bytes this call reads to answer, as it reads them (a join
   * waiting for it sends progress notices). The background full build is not this call's.
   */
  progress?: { bytesRead: number };
}

export interface CodexCacheResult {
  messages: HistoryMessage[];
  complete: boolean;
}

/**
 * Read the last complete lines within a byte window at the end of a file.
 * Returns the decoded lines and whether the window reached the file start
 * (callers preserve their "scanned the whole file" semantics with it).
 */
export async function readRolloutTailLines(
  filePath: string,
  maxBytes: number
): Promise<{ lines: string[]; coveredStart: boolean }> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.allocUnsafe(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    let chunk = buffer.subarray(0, bytesRead);
    const coveredStart = start === 0;
    if (!coveredStart) {
      // Drop the partial first line (its head lies before the window).
      const firstNewline = chunk.indexOf(0x0a);
      if (firstNewline === -1) return { lines: [], coveredStart: false };
      chunk = chunk.subarray(firstNewline + 1);
    }
    const lines = chunk
      .toString('utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0);
    return { lines, coveredStart };
  } finally {
    await handle.close();
  }
}

/** Size/window knobs — injectable so tests exercise the tail-first path
 *  without multi-MB fixtures. Production uses the defaults above. */
export interface CodexCacheTuning {
  tailThresholdBytes: number;
  tailWindowsBytes: number[];
  tailTargetMessages: number;
}

export class CodexRolloutCache {
  private entries = new Map<string, CacheEntry>();
  private locks = new Map<string, Promise<unknown>>();
  /** Writers outlive evicted entries; serialize and retain them until invalidation drains them. */
  private persists = new Map<string, Promise<void>>();
  private tuning: CodexCacheTuning;

  constructor(tuning?: Partial<CodexCacheTuning>) {
    this.tuning = {
      tailThresholdBytes: TAIL_FIRST_THRESHOLD_BYTES,
      tailWindowsBytes: TAIL_WINDOWS_BYTES,
      tailTargetMessages: TAIL_TARGET_MESSAGES,
      ...tuning,
    };
  }

  /** Serialize all mutations per session — increments, builds swaps, evictions. */
  private withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(
      sessionId,
      next.catch(() => {})
    );
    return next;
  }

  async getMessages(req: CodexCacheRequest): Promise<CodexCacheResult> {
    let result = await this.withLock(req.sessionId, () => this.getMessagesLocked(req));
    if (req.waitComplete && !result.complete) {
      const entry = this.entries.get(req.sessionId);
      if (entry?.buildPromise) {
        await entry.buildPromise.catch(() => {});
        result = await this.withLock(req.sessionId, () => this.getMessagesLocked(req));
      }
    }
    return result;
  }

  /**
   * Wait out the session's background full build, if one is in flight, and tell
   * whether the session's entry now covers the whole transcript. False when the
   * build failed (the next open retries it) or its result was superseded/evicted
   * — a caller holding a tail-window answer then keeps it (RU-01.1.2 v2 #2).
   */
  async whenComplete(sessionId: string): Promise<boolean> {
    const build = this.entries.get(sessionId)?.buildPromise;
    // The swap into `entries` happens inside the build promise, under the lock.
    if (build) await build.catch(() => {});
    return this.entries.get(sessionId)?.complete === true;
  }

  /**
   * Story BS-35 (AC11): wait for every persist already in flight — the relocation
   * calls this before the tool renames the project folder the cache files live in.
   */
  async settlePersists(): Promise<void> {
    await Promise.all([...this.persists.values()].map((p) => p.catch(() => {})));
  }

  /** Drop a session's cache after any atomic writer has finished. */
  async invalidate(sessionId: string, projectDir: string): Promise<void> {
    await this.withLock(sessionId, async () => {
      this.entries.delete(sessionId);
      await this.persists.get(sessionId);
      await fsp.rm(this.cacheFilePath(projectDir, sessionId), { force: true }).catch(() => {});
      await fsp.rm(`${this.cacheFilePath(projectDir, sessionId)}.tmp`, { force: true }).catch(() => {});
    });
  }

  private async getMessagesLocked(req: CodexCacheRequest): Promise<CodexCacheResult> {
    const { sessionId, rolloutPath, projectDir, imageContext } = req;

    let entry = this.entries.get(sessionId);
    // ISSUE-198: Codex swaps a rollout between `.jsonl` and `.jsonl.zst` — same text, same offsets.
    if (entry && !sameRollout(entry.rolloutPath, rolloutPath)) entry = undefined;
    else if (entry) entry.rolloutPath = rolloutPath;
    // Built while the store was unreadable: resolve the fork lineage again (a
    // build still in flight finishes first — it swaps in, then this applies).
    if (entry?.ancestryProvisional && !entry.buildPromise) entry = undefined;
    if (!entry) {
      entry = await this.loadFromDisk(projectDir, sessionId, rolloutPath);
      if (entry) this.entries.set(sessionId, entry);
    } else {
      // LRU touch — re-insertion moves the key to the back of the Map order.
      this.entries.delete(sessionId);
      this.entries.set(sessionId, entry);
    }

    let size: number;
    try {
      size = await rolloutTextSize(rolloutPath);
    } catch {
      // Rollout gone (rotated away mid-call) — answer from what we have.
      return entry
        ? { messages: entry.acc.messages, complete: entry.complete }
        : { messages: [], complete: true };
    }

    if (entry && size < entry.byteOffset) {
      // Shrunk below the consumed offset — not append-only anymore. Rebuild.
      log.warn(`rollout shrank below cached offset — rebuilding: session=${sessionId}`);
      this.entries.delete(sessionId);
      entry = undefined;
    }

    if (!entry) {
      const lineage = await this.resolveAncestry(sessionId, rolloutPath, req);
      const inherited = lineage.ancestry.reduce((sum, s) => sum + s.endByte, 0);
      if (size + inherited <= this.tuning.tailThresholdBytes) {
        entry = await this.buildFull(sessionId, rolloutPath, size, imageContext, lineage, req.progress);
      } else {
        entry = await this.buildTailFirst(sessionId, rolloutPath, size, req, lineage);
      }
      this.entries.set(sessionId, entry);
    } else {
      if (size > entry.byteOffset) {
        await this.consumeAppended(entry, rolloutPath, size, sessionId, imageContext, req.progress);
      }
      // A failed background build left a tail window — try the full build again
      // rather than serving the window until eviction or restart (RU-08 v2 #11).
      if (!entry.complete && !entry.buildPromise) {
        entry.buildPromise = this.runFullBuildInBackground(sessionId, rolloutPath, req, entry);
      }
    }

    this.schedulePersist(projectDir, sessionId, entry);
    this.evictOverflow();
    return { messages: entry.acc.messages, complete: entry.complete };
  }

  // -------------------------------------------------------------------------
  // Parse paths
  // -------------------------------------------------------------------------

  /** A fork's source prefixes; an unreadable store answers none, marked provisional. */
  private async resolveAncestry(
    sessionId: string,
    rolloutPath: string,
    req: CodexCacheRequest
  ): Promise<Lineage> {
    if (!req.locateRollout) return { ancestry: [], provisional: false };
    try {
      return { ancestry: await resolveCodexForkAncestry(rolloutPath, req.locateRollout), provisional: false };
    } catch (err) {
      log.warn(`fork source lookup failed — serving the fork's own turns for now: session=${sessionId}`, err);
      return { ancestry: [], provisional: true };
    }
  }

  /** Cold build of a small file: one inline sweep (global pass 1, chunked pass 2). */
  private async buildFull(
    sessionId: string,
    rolloutPath: string,
    size: number,
    imageContext: CodexImageContext | undefined,
    lineage: Lineage,
    progress?: { bytesRead: number }
  ): Promise<CacheEntry> {
    // ISSUE-198: a source may have been compressed or unpacked since its cut was resolved. One
    // holding less text than its cut (a compressed file still being written) is read as it is
    // but kept provisional — never persisted, resolved again on the next open.
    const ancestry: CodexRolloutSegment[] = [];
    let provisional = lineage.provisional;
    for (const segment of lineage.ancestry) {
      const source = existingRolloutForm(segment.path) ?? segment.path;
      if ((await rolloutTextSize(source).catch(() => 0)) < segment.endByte) provisional = true;
      ancestry.push({ path: source, endByte: segment.endByte });
    }
    const entry: CacheEntry = {
      rolloutPath,
      byteOffset: 0,
      complete: false,
      ancestry,
      ancestryProvisional: provisional,
      state: createCodexParseState(),
      acc: createCodexParseAccumulator(),
      buildPromise: null,
      dirty: true,
      persisting: false,
    };
    for (const segment of entry.ancestry) {
      await collectCodexUserPromptEventsFromFile(segment.path, entry.state, segment.endByte);
    }
    await collectCodexUserPromptEventsFromFile(rolloutPath, entry.state);
    await parseCodexAncestry(entry.ancestry, entry.state, entry.acc, sessionId, imageContext);
    await this.consumeAppended(entry, rolloutPath, size, sessionId, imageContext, progress);
    entry.complete = true;
    return entry;
  }

  /**
   * Cold open of a large file: parse a growing end-window for an immediate
   * answer, then sweep the whole file in the background and swap the result in.
   */
  private async buildTailFirst(
    sessionId: string,
    rolloutPath: string,
    size: number,
    req: CodexCacheRequest,
    lineage: Lineage
  ): Promise<CacheEntry> {
    const { imageContext } = req;
    // A window reaching the file start is still not the whole transcript when
    // inherited fork history precedes it.
    const inheritsHistory = lineage.ancestry.length > 0;
    let tail: CacheEntry | null = null;
    for (const windowBytes of this.tuning.tailWindowsBytes) {
      const start = Math.max(0, size - windowBytes);
      const lineStart = await this.firstLineStartAt(rolloutPath, start);
      if (lineStart === null) continue; // no complete line in window — grow
      const candidate: CacheEntry = {
        rolloutPath,
        byteOffset: lineStart,
        complete: start === 0 && !inheritsHistory,
        ancestry: lineage.ancestry,
        ancestryProvisional: lineage.provisional,
        state: createCodexParseState(),
        acc: createCodexParseAccumulator(),
        buildPromise: null,
        dirty: true,
        persisting: false,
      };
      await this.consumeAppended(candidate, rolloutPath, size, sessionId, imageContext, req.progress);
      tail = candidate;
      if (candidate.complete || candidate.acc.messages.length >= this.tuning.tailTargetMessages) break;
    }
    if (!tail) {
      // Degenerate file (one giant unterminated line) — empty until it completes.
      tail = {
        rolloutPath,
        byteOffset: size,
        complete: false,
        ancestry: lineage.ancestry,
        ancestryProvisional: lineage.provisional,
        state: createCodexParseState(),
        acc: createCodexParseAccumulator(),
        buildPromise: null,
        dirty: false,
        persisting: false,
      };
    }
    if (!tail.complete) {
      log.info(
        `tail-first open: session=${sessionId}, file=${Math.round(size / 1024 / 1024)}MB, ` +
          `tail messages=${tail.acc.messages.length} — full build continues in background`
      );
      tail.buildPromise = this.runFullBuildInBackground(sessionId, rolloutPath, req, tail);
    }
    return tail;
  }

  private runFullBuildInBackground(
    sessionId: string,
    rolloutPath: string,
    req: CodexCacheRequest,
    tail: CacheEntry
  ): Promise<void> {
    return (async () => {
      try {
        // Heavy sweep OUTSIDE the session lock — increments on the tail entry
        // keep serving. The swap (and a catch-up for lines appended past the
        // sweep's end) happens under the lock.
        const size = await rolloutTextSize(rolloutPath);
        const built = await this.buildFull(sessionId, rolloutPath, size, req.imageContext, {
          ancestry: tail.ancestry,
          provisional: tail.ancestryProvisional,
        });
        await this.withLock(sessionId, async () => {
          const current = this.entries.get(sessionId);
          if (!current || !sameRollout(current.rolloutPath, rolloutPath)) return; // superseded
          built.rolloutPath = current.rolloutPath; // the form it is in now
          const nowSize = await rolloutTextSize(built.rolloutPath).catch(() => built.byteOffset);
          if (nowSize > built.byteOffset) {
            await this.consumeAppended(built, built.rolloutPath, nowSize, sessionId, req.imageContext);
          }
          built.dirty = true;
          this.entries.set(sessionId, built);
          this.schedulePersist(req.projectDir, sessionId, built);
          log.info(
            `background build complete: session=${sessionId}, messages=${built.acc.messages.length}`
          );
        });
      } catch (err) {
        log.warn(`background build failed (retried on the next open): session=${sessionId}`, err);
        tail.buildPromise = null;
      }
    })();
  }

  /**
   * Consume `[entry.byteOffset, size)` in bounded chunks: split at the last
   * newline BYTE per chunk (UTF-8 safe — 0x0A never occurs inside a multibyte
   * sequence), carry the partial line forward, yield the loop between chunks.
   * A trailing line without its newline (a write in progress) stays unconsumed.
   */
  private async consumeAppended(
    entry: CacheEntry,
    rolloutPath: string,
    size: number,
    sessionId: string,
    imageContext?: CodexImageContext,
    progress?: { bytesRead: number }
  ): Promise<void> {
    if (size <= entry.byteOffset) return;
    const stream = openRolloutStream(rolloutPath, { start: entry.byteOffset, end: size - 1, highWaterMark: READ_CHUNK_BYTES });
    let carry: Buffer = Buffer.alloc(0);
    // A `.zst` decompresses in 16KB pieces: gather them and join once per read's worth —
    // joining each piece onto the carry would copy it over and over.
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const parseCompleteLines = async (): Promise<void> => {
      carry = Buffer.concat(carry.length > 0 ? [carry, ...pending] : pending);
      pending = [];
      pendingBytes = 0;
      const lastNewline = carry.lastIndexOf(0x0a);
      if (lastNewline === -1) return; // giant line spanning chunks — keep growing
      const lines = carry
        .subarray(0, lastNewline + 1)
        .toString('utf-8')
        .split('\n')
        .filter((l) => l.trim().length > 0);
      parseCodexRolloutChunk(lines, entry.state, entry.acc, sessionId, imageContext);
      entry.byteOffset += lastNewline + 1;
      entry.dirty = true;
      carry = Buffer.from(carry.subarray(lastNewline + 1));
      await yieldLoop();
    };
    try {
      for await (const chunk of stream) {
        pending.push(chunk as Buffer);
        pendingBytes += (chunk as Buffer).length;
        // Story 66.4: live, per piece read — a join waiting for this read reports it.
        if (progress) progress.bytesRead += (chunk as Buffer).length;
        if (pendingBytes >= READ_CHUNK_BYTES) await parseCompleteLines();
      }
      await parseCompleteLines();
    } finally {
      stream.destroy();
    }
  }

  /** Byte offset of the first line START at or after `start` (null if none). */
  private async firstLineStartAt(rolloutPath: string, start: number): Promise<number | null> {
    if (start === 0) return 0;
    const stream = openRolloutStream(rolloutPath, { start, highWaterMark: READ_CHUNK_BYTES });
    try {
      let pos = start;
      for await (const chunk of stream) {
        const idx = (chunk as Buffer).indexOf(0x0a);
        if (idx !== -1) return pos + idx + 1;
        pos += (chunk as Buffer).length;
      }
      return null;
    } finally {
      stream.destroy();
    }
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private cacheFilePath(projectDir: string, sessionId: string): string {
    return path.join(projectDir, 'history-cache', `${sessionId}.json`);
  }

  private async loadFromDisk(
    projectDir: string,
    sessionId: string,
    rolloutPath: string
  ): Promise<CacheEntry | undefined> {
    try {
      const raw = await fsp.readFile(this.cacheFilePath(projectDir, sessionId), 'utf-8');
      const doc = JSON.parse(raw) as PersistedCache;
      if (doc.version !== CACHE_VERSION || !sameRollout(doc.rolloutPath, rolloutPath)) return undefined;
      const ancestry: CodexRolloutSegment[] = [];
      for (const segment of Array.isArray(doc.ancestry) ? doc.ancestry : []) {
        // The inherited prefix is immutable while its source keeps at least those bytes — in
        // whichever form the source is now.
        const source = existingRolloutForm(segment.path);
        const sourceSize = source ? await rolloutTextSize(source).catch(() => undefined) : undefined;
        if (!source || sourceSize === undefined || sourceSize < segment.endByte) return undefined;
        ancestry.push({ path: source, endByte: segment.endByte });
      }
      const state: CodexParseState = {
        lineIndex: doc.lineIndex,
        hasUserMessageEvents: doc.hasUserMessageEvents,
        realUserPrompts: new Set(doc.realUserPrompts),
        pendingUserMessages: doc.pendingUserMessages ?? [],
        ...(doc.openHarness ? { openHarness: doc.openHarness } : {}),
        ...(doc.yieldedShells ? { yieldedShells: doc.yieldedShells } : {}),
        ...(doc.withheldAnswerIds ? { withheldAnswerIds: doc.withheldAnswerIds } : {}),
      };
      return {
        rolloutPath,
        byteOffset: doc.byteOffset,
        complete: doc.complete,
        ancestry,
        ancestryProvisional: false,
        state,
        acc: createCodexParseAccumulator(doc.messages),
        buildPromise: null,
        dirty: false,
        persisting: false,
      };
    } catch {
      return undefined; // no cache / unreadable — cold path
    }
  }

  /** Fire-and-forget atomic write; a write in flight suppresses re-entry and
   *  the still-dirty entry is picked up by the next call's persist. */
  private schedulePersist(projectDir: string, sessionId: string, entry: CacheEntry): void {
    if (!entry.dirty || entry.persisting || !entry.complete || entry.ancestryProvisional) return;
    // Story BS-35 (AC10): the project folder is being relocated — a write now would
    // re-create the old slug folder under the tool. The entry stays dirty; the next read
    // after the move persists it (under the new folder, the cleanup invalidates it anyway).
    if (relocationGate.blocksSlug(path.basename(projectDir))) return;
    entry.persisting = true;
    entry.dirty = false;
    const doc: PersistedCache = {
      version: CACHE_VERSION,
      rolloutPath: entry.rolloutPath,
      byteOffset: entry.byteOffset,
      complete: entry.complete,
      ancestry: entry.ancestry,
      lineIndex: entry.state.lineIndex,
      hasUserMessageEvents: entry.state.hasUserMessageEvents,
      realUserPrompts: [...entry.state.realUserPrompts],
      pendingUserMessages: entry.state.pendingUserMessages,
      openHarness: entry.state.openHarness,
      yieldedShells: entry.state.yieldedShells,
      withheldAnswerIds: entry.state.withheldAnswerIds,
      messages: entry.acc.messages,
    };
    // Keep messages, pending prompts and byteOffset from the same locked snapshot.
    const serialized = JSON.stringify(doc);
    const previous = this.persists.get(sessionId) ?? Promise.resolve();
    const pending = previous.then(async () => {
      const target = this.cacheFilePath(projectDir, sessionId);
      const tmp = `${target}.tmp`;
      // Re-checked at write time: queued behind another write, a relocation may have
      // started meanwhile.
      if (relocationGate.blocksSlug(path.basename(projectDir))) {
        entry.dirty = true;
        entry.persisting = false;
        return;
      }
      try {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(tmp, serialized, 'utf-8');
        await fsp.rename(tmp, target);
      } catch (err) {
        log.warn(`cache persist failed: session=${sessionId}`, err);
        entry.dirty = true;
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } finally {
        entry.persisting = false;
      }
    }).finally(() => {
      if (this.persists.get(sessionId) === pending) this.persists.delete(sessionId);
    });
    this.persists.set(sessionId, pending);
  }

  /** Bound in-memory retention; persisted entries reload cheaply on demand. */
  private evictOverflow(): void {
    while (this.entries.size > MAX_MEMORY_ENTRIES) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      const entry = this.entries.get(oldest);
      if (entry?.buildPromise) {
        // Never evict mid-build; re-insert as most recent and stop.
        this.entries.delete(oldest);
        this.entries.set(oldest, entry);
        return;
      }
      this.entries.delete(oldest);
    }
  }
}

export const codexRolloutCache = new CodexRolloutCache();
