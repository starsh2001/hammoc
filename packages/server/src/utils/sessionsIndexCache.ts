/**
 * Parsed `sessions-index.json` files, reused while the file is unchanged (Story 66.3 — Epic 66
 * decision 7, "2.0.1 follow-up").
 *
 * The largest index (hammoc's) is ~11 MB: parsing it took ~50 ms on every session list page,
 * every provider lookup of a message send and every project-list build. A read looks at the
 * file first (one stat) and parses it again only when its inode, size or mtime moved: Hammoc
 * writes an index by renaming a temp file over it (a new inode), the CLI rewrites it in place
 * (a new size or mtime) — both are seen, whoever wrote. The inode backs the mtime up, it does not
 * replace it: on Windows Node gives an NTFS file id as a double, which drops its low bits past
 * 2^53 (every id on a busy volume), so two files can share one. A write is told by its new mtime
 * all the same — Hammoc's renames are written now, and a stamp is trusted only once its file has
 * rested. The look comes before the read, so a write landing in between leaves the kept value
 * under the older stamp and the next read parses again (the safe side). A file changed too
 * recently for its stamp to be trusted ({@link stampSettled}) is parsed at every read and not
 * kept until it rests.
 *
 * For READ-ONLY readers only. Every read-modify-write runs under the index lock and reads the
 * disk (`SessionService.withIndexLock` · `runUnderIndexLock`, the project relocation's index
 * rewrite): a write always starts from what is on disk. Values are kept deep-frozen — a reader
 * that changed one would throw at once instead of passing its change to every later reader;
 * one that must change what it read takes a copy.
 *
 * Only a successful parse of a JSON object is kept: a missing or broken file is read (and
 * fails) as before, every time. At most {@link SESSIONS_INDEX_CACHE_MAX_ENTRIES} files and
 * {@link SESSIONS_INDEX_CACHE_MAX_BYTES} of file text are kept, least recently read dropped
 * first — the most recent one stays even alone over the limit (the 66.2 transcript-copy rule).
 * Memory only: a restart parses afresh.
 */
import fs from 'fs/promises';
import { stampSettled } from './fileStamp.js';
import { markRequestStage, timeRequestStage } from './requestTiming.js';

export const SESSIONS_INDEX_CACHE_MAX_ENTRIES = 8;
export const SESSIONS_INDEX_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/** What a look at an index file saw: its identity and content markers before it was read. */
export interface SessionsIndexStamp {
  ino: number;
  size: number;
  mtimeMs: number;
}

interface Kept {
  stamp: SessionsIndexStamp;
  value: unknown;
}

/** Least recently read first (a read moves its entry to the end). */
const kept = new Map<string, Kept>();
let keptBytes = 0;

/**
 * `JSON.parse(await fs.readFile(indexPath, 'utf-8'))` — the same value and the same errors —
 * with a JSON object result reused (frozen) while the file is unchanged.
 */
export async function readSessionsIndexJson(indexPath: string): Promise<unknown> {
  return (await readSessionsIndexWithStamp(indexPath)).value;
}

/**
 * {@link readSessionsIndexJson}, with the stamp the file had when it was looked at before the
 * read — null when none could be trusted (the read itself then tells what is wrong, or the value
 * stands without a stamp and is not kept).
 */
export async function readSessionsIndexWithStamp(indexPath: string): Promise<{ value: unknown; stamp: SessionsIndexStamp | null }> {
  const stamp = await stampOf(indexPath);
  const known = kept.get(indexPath);
  if (known && stamp && sameStamp(known.stamp, stamp)) {
    kept.delete(indexPath);
    kept.set(indexPath, known);
    markRequestStage('index.kept', 0, 1);
    return { value: known.value, stamp };
  }
  if (known) forget(indexPath, known);
  const value = await timeRequestStage('index.parse', async (): Promise<unknown> => JSON.parse(await fs.readFile(indexPath, 'utf-8')), 1);
  if (stamp && value !== null && typeof value === 'object' && !Array.isArray(value)) keep(indexPath, stamp, deepFreeze(value));
  return { value, stamp };
}

/** Drop everything kept (tests). */
export function resetSessionsIndexCacheForTests(): void {
  kept.clear();
  keptBytes = 0;
}

/** What is kept now, least recently read first (tests). */
export function sessionsIndexCacheContents(): { paths: string[]; bytes: number } {
  return { paths: [...kept.keys()], bytes: keptBytes };
}

/** The file's stamp now, or null when none can be trusted: missing, unreadable, a stat without the numbers, or changed too recently. */
async function stampOf(indexPath: string): Promise<SessionsIndexStamp | null> {
  try {
    const lookedAt = Date.now();
    const st = await fs.stat(indexPath);
    // A stat that does not report these (never on a real file system) gives nothing to compare.
    if (typeof st?.ino !== 'number' || typeof st.size !== 'number' || typeof st.mtimeMs !== 'number') return null;
    if (!stampSettled(st.mtimeMs, lookedAt)) return null;
    return { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function sameStamp(a: SessionsIndexStamp, b: SessionsIndexStamp): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function keep(indexPath: string, stamp: SessionsIndexStamp, value: unknown): void {
  // Reads of one file at once each parse and keep it: the later one replaces the earlier, whose
  // bytes go with it — counted twice, they would never leave the total and squeeze the limit.
  const replaced = kept.get(indexPath);
  if (replaced) forget(indexPath, replaced);
  kept.set(indexPath, { stamp, value });
  keptBytes += stamp.size;
  for (const [oldest, entry] of kept) {
    if (kept.size <= 1 || (kept.size <= SESSIONS_INDEX_CACHE_MAX_ENTRIES && keptBytes <= SESSIONS_INDEX_CACHE_MAX_BYTES)) break;
    forget(oldest, entry);
  }
}

function forget(indexPath: string, entry: Kept): void {
  kept.delete(indexPath);
  keptBytes -= entry.stamp.size;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
  }
  return value;
}
