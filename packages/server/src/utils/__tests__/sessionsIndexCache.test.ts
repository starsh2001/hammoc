/**
 * Story 66.3 (AC 3): a parsed `sessions-index.json` is used again while the file's (ino, size,
 * mtime) stay as they were looked at — and only then: a file replaced, rewritten, removed or
 * changed too recently to trust is read again; a broken one is never kept; what is kept is frozen
 * and bounded (8 files, 32 MB of text, the most recent one kept even alone over it).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  readSessionsIndexJson,
  readSessionsIndexWithStamp,
  resetSessionsIndexCacheForTests,
  sessionsIndexCacheContents,
  SESSIONS_INDEX_CACHE_MAX_BYTES,
  SESSIONS_INDEX_CACHE_MAX_ENTRIES,
} from '../sessionsIndexCache.js';
import { STAMP_SETTLE_MS } from '../fileStamp.js';
import { SessionService } from '../../services/sessionService.js';

let dir = '';

/** A time long past, its own for each `n`: a file written then has rested. */
const past = (n: number): Date => new Date(Date.UTC(2025, 0, 1) + n * 1000);

async function writeAtRest(file: string, value: unknown, n: number): Promise<void> {
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  await fs.utimes(file, past(n), past(n));
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'index-cache-'));
  resetSessionsIndexCacheForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetSessionsIndexCacheForTests();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('sessionsIndexCache (Story 66.3, AC 3)', () => {
  it('the same stamp: the kept value, not read again', async () => {
    const file = path.join(dir, 'a.json');
    await writeAtRest(file, { entries: [{ sessionId: 's1' }] }, 1);
    const readFile = vi.spyOn(fs, 'readFile');

    const first = await readSessionsIndexJson(file);
    const second = await readSessionsIndexJson(file);

    expect(second).toBe(first);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(sessionsIndexCacheContents().paths).toEqual([file]);
  });

  it('replaced by a rename (same size and time), rewritten in place, removed: read again, or gone', async () => {
    const file = path.join(dir, 'a.json');
    await writeAtRest(file, { entries: [{ sessionId: 's1' }] }, 1);
    expect(await readSessionsIndexJson(file)).toEqual({ entries: [{ sessionId: 's1' }] });

    await writeAtRest(`${file}.tmp`, { entries: [{ sessionId: 's2' }] }, 1);
    // Only the inode tells this replacement apart (same size, same time), and on Windows Node
    // gives an NTFS file id as a double that drops its low bits past 2^53: two files made one
    // after the other share it now and then (~1 in 100 on a busy volume). No real write keeps
    // the time — the case is checked where the stat tells the two files apart.
    const told = (await fs.stat(`${file}.tmp`)).ino !== (await fs.stat(file)).ino;
    await fs.rename(`${file}.tmp`, file);
    if (told) expect(await readSessionsIndexJson(file)).toEqual({ entries: [{ sessionId: 's2' }] });

    await writeAtRest(file, { entries: [{ sessionId: 's3' }] }, 2);
    expect(await readSessionsIndexJson(file)).toEqual({ entries: [{ sessionId: 's3' }] });

    await fs.rm(file);
    await expect(readSessionsIndexJson(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(sessionsIndexCacheContents().paths).toEqual([]);
  });

  it('a broken file, or JSON that is no object, is never kept: read at every call, failing as before', async () => {
    const broken = path.join(dir, 'broken.json');
    const list = path.join(dir, 'list.json');
    await writeAtRest(broken, '{ broken', 1);
    await writeAtRest(list, [1, 2], 2);

    await expect(readSessionsIndexJson(broken)).rejects.toThrow(SyntaxError);
    await expect(readSessionsIndexJson(broken)).rejects.toThrow(SyntaxError);
    expect(await readSessionsIndexJson(list)).toEqual([1, 2]);
    expect(sessionsIndexCacheContents().paths).toEqual([]);
  });

  it('what is kept is frozen: a reader that changes it fails at once instead of passing its change on', async () => {
    const file = path.join(dir, 'a.json');
    await writeAtRest(file, { entries: [{ sessionId: 's1', modified: 'x' }] }, 1);
    const value = (await readSessionsIndexJson(file)) as { entries: Array<{ modified: string }> };

    expect(() => {
      value.entries[0].modified = 'y';
    }).toThrow(TypeError);
    expect(() => value.entries.push({ modified: 'z' })).toThrow(TypeError);
    expect(await readSessionsIndexJson(file)).toEqual({ entries: [{ sessionId: 's1', modified: 'x' }] });
  });

  it('a file changed too recently to trust is read at every call and not kept, until it rests', async () => {
    const file = path.join(dir, 'a.json');
    await fs.writeFile(file, JSON.stringify({ entries: [] }));
    const readFile = vi.spyOn(fs, 'readFile');

    expect((await readSessionsIndexWithStamp(file)).stamp).toBeNull();
    await readSessionsIndexJson(file);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(sessionsIndexCacheContents().paths).toEqual([]);

    const rested = new Date(Date.now() - STAMP_SETTLE_MS - 1000);
    await fs.utimes(file, rested, rested);
    expect((await readSessionsIndexWithStamp(file)).stamp).not.toBeNull();
    expect(sessionsIndexCacheContents().paths).toEqual([file]);
  });

  it(`at most ${SESSIONS_INDEX_CACHE_MAX_ENTRIES} files: the least recently read goes first`, async () => {
    const files = Array.from({ length: SESSIONS_INDEX_CACHE_MAX_ENTRIES + 1 }, (_, i) => path.join(dir, `i${i}.json`));
    for (const [i, file] of files.entries()) await writeAtRest(file, { entries: [], i }, i + 1);

    for (const file of files.slice(0, -1)) await readSessionsIndexJson(file);
    await readSessionsIndexJson(files[0]); // read again: now the most recent
    await readSessionsIndexJson(files[files.length - 1]);

    expect(sessionsIndexCacheContents().paths).toEqual([...files.slice(2, -1), files[0], files[files.length - 1]]);
  });

  it('reads of one file at once keep it once: its bytes are counted once, and leave with it', async () => {
    const file = path.join(dir, 'a.json');
    await writeAtRest(file, { entries: [], pad: 'x'.repeat(1000) }, 1);

    await Promise.all([readSessionsIndexJson(file), readSessionsIndexJson(file), readSessionsIndexJson(file)]);
    expect(sessionsIndexCacheContents()).toEqual({ paths: [file], bytes: (await fs.stat(file)).size });

    await writeAtRest(file, { entries: [], pad: 'y'.repeat(2000) }, 2);
    await readSessionsIndexJson(file);
    expect(sessionsIndexCacheContents()).toEqual({ paths: [file], bytes: (await fs.stat(file)).size });
  });

  it('at most 32 MB of file text — the most recent one is kept even alone over it', async () => {
    const padded = (bytes: number): string => JSON.stringify({ entries: [], pad: 'x'.repeat(bytes) });
    const [a, b, c] = ['a', 'b', 'c'].map((n) => path.join(dir, `${n}.json`));
    await writeAtRest(a, padded(SESSIONS_INDEX_CACHE_MAX_BYTES / 2 + 1024), 1);
    await writeAtRest(b, padded(SESSIONS_INDEX_CACHE_MAX_BYTES / 2 + 1024), 2);

    await readSessionsIndexJson(a);
    await readSessionsIndexJson(b);
    expect(sessionsIndexCacheContents().paths).toEqual([b]);

    await writeAtRest(c, padded(SESSIONS_INDEX_CACHE_MAX_BYTES + 1024), 3);
    await readSessionsIndexJson(c);
    expect(sessionsIndexCacheContents()).toEqual({ paths: [c], bytes: (await fs.stat(c)).size });
  });
});

describe('the readers (Story 66.3, AC 3)', () => {
  const slug = 'index-cache-readers';
  let service: SessionService;
  let indexPath = '';

  beforeEach(async () => {
    service = new SessionService();
    const projectDir = path.join(os.homedir(), '.claude', 'projects', slug);
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.mkdir(projectDir, { recursive: true });
    indexPath = path.join(projectDir, 'sessions-index.json');
    await writeAtRest(indexPath, { version: 1, originalPath: dir, entries: [{ sessionId: 's1', firstPrompt: 'hi', messageCount: 1, created: '2026-01-01T00:00:00.000Z', modified: '2026-01-01T00:00:00.000Z' }] }, 1);
  });

  afterEach(async () => {
    await fs.rm(path.dirname(indexPath), { recursive: true, force: true });
  });

  it('a write under the index lock is seen by the very next readers', async () => {
    expect(await service.getSessionProvider(slug, 's1')).toBe('claude');
    expect(sessionsIndexCacheContents().paths).toEqual([indexPath]);

    await service.upsertCodexSessionEntry(slug, 'c1', 'a codex question');

    expect(await service.getSessionProvider(slug, 'c1')).toBe('codex');
    expect((await service.getSessionIndexEntries(slug, ['s1', 'c1'])).size).toBe(2);
  });

  it('a broken index: the strict reader throws at every call, the others find nothing — nothing kept', async () => {
    await writeAtRest(indexPath, '{ broken', 2);

    await expect(service.getSessionIndexEntry(slug, 's1', { strict: true })).rejects.toThrow(SyntaxError);
    await expect(service.getSessionIndexEntry(slug, 's1', { strict: true })).rejects.toThrow(SyntaxError);
    expect(await service.getSessionIndexEntry(slug, 's1')).toBeNull();
    expect(sessionsIndexCacheContents().paths).toEqual([]);
  });
});
