/**
 * Reading a Codex rollout whichever form it is in (ISSUE-198).
 *
 * Codex keeps a thread's transcript as `rollout-<time>-<id>.jsonl` while it is in use, and swaps
 * it for a zstd-compressed `rollout-<time>-<id>.jsonl.zst` once the thread has sat idle for a while
 * (10–14 days observed on 0.177.4; the file keeps its mtime). Resuming the thread swaps it back. Only one of
 * the two names exists at a time, and both hold the same text.
 *
 * Every reader works on that text — the decompressed bytes of a `.zst` — so byte offsets (the
 * history cache's consumed offset, a fork's cut into its source, a turn's start) mean the same
 * position in either form, and stay valid across the swap.
 */

import { createReadStream, existsSync, promises as fsp } from 'fs';
import { pipeline, Readable, type Transform } from 'stream';
import zlib from 'zlib';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexRolloutFile');

const ZST = '.zst';

export const isCompressedRollout = (file: string): boolean => file.endsWith(`.jsonl${ZST}`);

/** The `.jsonl` name both forms share — equal for the two names of one rollout. */
export const rolloutIdentity = (file: string): string => (isCompressedRollout(file) ? file.slice(0, -ZST.length) : file);

export const sameRollout = (a: string, b: string): boolean => rolloutIdentity(a) === rolloutIdentity(b);

/**
 * The rollout a recorded path names, in whichever form it is now — the path itself, else its
 * other form (Codex compressed or unpacked it since), else null.
 */
export function existingRolloutForm(file: string): string | null {
  if (existsSync(file)) return file;
  const other = isCompressedRollout(file) ? rolloutIdentity(file) : `${file}${ZST}`;
  return existsSync(other) ? other : null;
}

const createZstdDecompress = (zlib as unknown as { createZstdDecompress?: () => Transform }).createZstdDecompress;

/** zstd arrived in Node.js 22.15; an older runtime cannot read a compressed rollout. */
export const zstdAvailable = (): boolean => typeof createZstdDecompress === 'function';

export interface RolloutRange {
  /** First byte of the text to read (default 0). */
  start?: number;
  /** Last byte to read, inclusive — `createReadStream`'s convention (default: to the end). */
  end?: number;
  /** Read size for a plain file. */
  highWaterMark?: number;
}

let warnedNoZstd = false;

async function* decompressedRange(file: string, start: number, end: number | undefined): AsyncGenerator<Buffer> {
  if (!zstdAvailable()) {
    if (!warnedNoZstd) log.warn(`Node.js ${process.version} has no zstd (22.15+): compressed Codex conversations cannot be read`);
    warnedNoZstd = true;
    throw new Error(`cannot read compressed Codex rollout ${file}: this Node.js has no zstd (22.15+)`);
  }
  const source = createReadStream(file);
  const inflate = createZstdDecompress!();
  pipeline(source, inflate, () => {});
  let pos = 0;
  try {
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      const from = Math.max(0, start - pos);
      const to = end === undefined ? chunk.length : Math.min(chunk.length, end + 1 - pos);
      pos += chunk.length;
      if (to > from) yield chunk.subarray(from, to);
      if (end !== undefined && pos > end) return;
    }
  } finally {
    inflate.destroy();
    source.destroy();
  }
}

/**
 * The rollout's text bytes `[start, end]` as a byte stream. A `.zst` is decompressed from its
 * beginning (zstd has no random access), so a late `start` costs the bytes before it.
 */
export function openRolloutStream(file: string, range: RolloutRange = {}): Readable {
  const { start = 0, end, highWaterMark } = range;
  if (!isCompressedRollout(file)) {
    return createReadStream(file, { start, ...(end !== undefined && { end }), ...(highWaterMark && { highWaterMark }) });
  }
  return Readable.from(decompressedRange(file, start, end), { objectMode: false });
}

const sizeMemo = new Map<string, { mtimeMs: number; fileSize: number; textSize: number }>();
const SIZE_MEMO_MAX = 256;

/**
 * The rollout's text length — what a plain file's `stat().size` is. A `.zst` is counted by
 * decompressing it once; the count is kept while the file's mtime and size stay the same (a
 * compressed rollout is not written to — Codex unpacks it before appending). Throws as `stat` does.
 */
export async function rolloutTextSize(file: string): Promise<number> {
  const st = await fsp.stat(file);
  if (!isCompressedRollout(file)) return st.size;
  const known = sizeMemo.get(file);
  if (known && known.mtimeMs === st.mtimeMs && known.fileSize === st.size) return known.textSize;
  let textSize = 0;
  for await (const chunk of openRolloutStream(file)) textSize += (chunk as Buffer).length;
  sizeMemo.delete(file);
  sizeMemo.set(file, { mtimeMs: st.mtimeMs, fileSize: st.size, textSize });
  if (sizeMemo.size > SIZE_MEMO_MAX) sizeMemo.delete(sizeMemo.keys().next().value as string);
  return textSize;
}
