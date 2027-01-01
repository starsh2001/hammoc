import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export async function exists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Whether `p` leads to something: a link whose target is gone does not. */
export async function reachable(p) {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function isDir(p) {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function readdirSafe(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Recursive file walk; symlinks are not followed. */
export async function* walk(dir) {
  for (const e of await readdirSafe(dir)) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

/** Bytes taken by a file, or by every file under a directory (0 when missing). */
export async function sizeOf(p) {
  const st = await fsp.lstat(p).catch(() => null);
  if (!st) return 0;
  if (!st.isDirectory()) return st.isFile() ? st.size : 0;
  let total = 0;
  for await (const f of walk(p)) total += (await fsp.stat(f).catch(() => null))?.size ?? 0;
  return total;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * rename() that rides out the short locks Windows antivirus and indexers take
 * on freshly written files (EPERM / EBUSY / EACCES).
 */
export async function renameRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (e) {
      const transient = process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code);
      if (!transient || attempt >= 7) throw e;
      await sleep(40 * 2 ** attempt);
    }
  }
}

export async function hashFile(file) {
  const hash = crypto.createHash('sha1');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * A zstd-compressed record (`*.zst`): Codex keeps a thread it has not used for a while as
 * `rollout-….jsonl.zst` and unpacks it when the thread resumes. Its lines are read and written
 * through zstd, which Node.js has from 22.15.
 */
export const isZstd = (file) => file.endsWith('.zst');
export const zstdAvailable = () => typeof zlib.createZstdDecompress === 'function' && typeof zlib.createZstdCompress === 'function';

/** The file's bytes — decompressed for a `.zst`. */
function openContent(file) {
  const raw = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  if (!isZstd(file)) return raw;
  const inflate = zlib.createZstdDecompress();
  raw.on('error', (e) => inflate.destroy(e));
  inflate.on('close', () => raw.destroy());
  return raw.pipe(inflate);
}

/**
 * Yields each line of a file as a Buffer that still ends with its own "\n"
 * (so CRLF and a missing final newline survive byte for byte). Streams, so
 * multi-gigabyte session logs never have to fit in memory. A `.zst` is read decompressed.
 */
export async function* readLines(file) {
  const stream = openContent(file);
  let pending = [];
  for await (const chunk of stream) {
    let start = 0;
    let idx;
    while ((idx = chunk.indexOf(0x0a, start)) !== -1) {
      const piece = chunk.subarray(start, idx + 1);
      if (pending.length) {
        pending.push(piece);
        yield Buffer.concat(pending);
        pending = [];
      } else {
        yield piece;
      }
      start = idx + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length) yield Buffer.concat(pending);
}

/** Counts replacements a line transform would make, without writing. */
export async function countLines(file, transform) {
  let count = 0;
  for await (const buf of readLines(file)) count += transform(buf.toString('utf8')).count;
  return count;
}

function tempNameFor(file) {
  return `${file}.agent-repo-move-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
}

/**
 * Writes the transformed file next to the original; unchanged lines are copied as raw bytes. A
 * `.zst` is written compressed again, so it stays the file its program expects.
 */
export async function transformLinesToTemp(file, transform) {
  const tmp = tempNameFor(file);
  let count = 0;
  async function* lines() {
    for await (const buf of readLines(file)) {
      const r = transform(buf.toString('utf8'));
      count += r.count;
      yield r.count ? Buffer.from(r.text, 'utf8') : buf;
    }
  }
  const ws = fs.createWriteStream(tmp, { mode: 0o600 });
  try {
    if (isZstd(file)) await pipeline(Readable.from(lines(), { objectMode: false }), zlib.createZstdCompress(), ws);
    else await pipeline(Readable.from(lines(), { objectMode: false }), ws);
  } catch (e) {
    ws.destroy();
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  return { tmp, count };
}

export async function writeTemp(file, text) {
  const tmp = tempNameFor(file);
  await fsp.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
  return tmp;
}

async function copyFileOver(src, dst) {
  await fsp.copyFile(src, dst);
}

/**
 * Puts `tmp` in place of `target`; the original ends up at `backup` (a rename
 * when on the same volume, otherwise a copy). If installing `tmp` fails, the
 * original is put back before the error is rethrown.
 */
export async function swapIntoPlace(target, tmp, backup) {
  await fsp.mkdir(path.dirname(backup), { recursive: true });
  let moved = false;
  try {
    await renameRetry(target, backup);
    moved = true;
  } catch (e) {
    if (e.code !== 'EXDEV') {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    await copyFileOver(target, backup);
  }
  try {
    await renameRetry(tmp, target);
  } catch (e) {
    if (moved) await renameRetry(backup, target).catch(() => {});
    else await fsp.rm(backup, { force: true }).catch(() => {});
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

/**
 * Moves a file or directory. Across volumes it copies to a staging name next to
 * the destination and renames it into place; the source is deleted only when
 * `keepSource` is false (the repository move defers that until every other step
 * has succeeded, so a failure never leaves a half-deleted original).
 */
export async function movePath(from, to, { keepSource = false } = {}) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await renameRetry(from, to);
    return 'rename';
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  const staging = `${to}.agent-repo-move-staging-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsp.cp(from, staging, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    await renameRetry(staging, to);
  } catch (e) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  if (!keepSource) await fsp.rm(from, { recursive: true, force: true });
  return 'copy';
}

export async function atomicWriteJson(file, data) {
  const tmp = tempNameFor(file);
  await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await renameRetry(tmp, file);
}

/** Runs async jobs with a fixed concurrency, preserving result order. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
