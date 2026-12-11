/**
 * Content version — the second half of the editors' optimistic lock
 * (RU-15.1 v2 #3, owner decision 2026-10-27).
 *
 * Every editor save used to guard against a concurrent external write by
 * comparing the file's mtime with the one the client last read. On a volume
 * with a coarse mtime (FAT32 / exFAT: 2 s, some SMB shares) a write landing in
 * the same tick leaves the mtime unchanged, so the comparison passed and the
 * save silently overwrote it. The version token names the CONTENT the client
 * last read (byte size + SHA-256 prefix): a save that carries it is refused
 * whenever the content on disk differs, whatever the mtime says. A save that
 * carries only an mtime (an older client or tool) keeps the mtime comparison.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { decodeText, type TextEncoding } from './textEncoding.js';

/** `<byte size>:<sha256 hex prefix>` of the content as stored on disk. */
export function contentVersion(content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return `${bytes.byteLength}:${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`;
}

/** What the caller last read: either half may be absent (no guard on that half). */
export interface ExpectedVersion {
  expectedMtime?: string;
  expectedVersion?: string;
}

/**
 * Whether the stored file is no longer the one the caller read. `current` is
 * the file's mtime and its content (undefined = the file is gone). With
 * neither half expected there is no guard. The content is hashed only when
 * a version is expected.
 */
export function isStaleWrite(
  current: { mtime: string; content: string | Uint8Array } | undefined,
  expected: ExpectedVersion,
): boolean {
  if (expected.expectedMtime === undefined && expected.expectedVersion === undefined) return false;
  if (current === undefined) return true;
  if (expected.expectedMtime !== undefined && current.mtime !== expected.expectedMtime) return true;
  return expected.expectedVersion !== undefined && contentVersion(current.content) !== expected.expectedVersion;
}

/**
 * The file's mtime and its text (utf-8 unless `encoding` says otherwise) read
 * through one handle, so the two name the same generation. Editors take the
 * version of this text on both sides — the read the client holds and the
 * check before a write — decoded the same way, so a file with invalid utf-8
 * still compares equal to itself. ENOENT propagates.
 */
export async function readTextGeneration(
  absolutePath: string,
  encoding: TextEncoding = 'utf-8',
): Promise<{ mtime: string; content: string }> {
  const handle = await fs.open(absolutePath, 'r');
  try {
    const [stat, bytes] = await Promise.all([handle.stat(), handle.readFile()]);
    return { mtime: stat.mtime.toISOString(), content: decodeText(bytes, encoding) };
  } finally {
    await handle.close();
  }
}
