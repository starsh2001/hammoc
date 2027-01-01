import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

// Story 57.1 golden tests. fs is NOT mocked: the cache's contract is byte-offset
// arithmetic against a real file (partial lines, multibyte boundaries, rewrites).
// The reference is always the full parse — the cache's output must equal it, both
// as raw records and after the whole reload pipeline (tree → branch → view).
let currentFile = '';
vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionProvider: vi.fn(async () => 'claude'),
    getSessionFilePath: vi.fn(() => currentFile),
    getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`),
  },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));
// Tiny chunks and fingerprints so every test crosses chunk and fingerprint
// boundaries without multi-MB fixtures (Codex cache test idiom).
vi.mock('../claudeTranscriptCache.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../claudeTranscriptCache.js')>();
  return { ...mod, claudeTranscriptCache: new mod.ClaudeTranscriptCache({ readChunkBytes: 7, fingerprintBytes: 16 }) };
});

import { ClaudeTranscriptCache, claudeTranscriptCache, type TranscriptReadStats } from '../claudeTranscriptCache.js';
import { parseJSONLFile } from '../historyParser.js';
import type { ImageContentBlock, ToolResultContentBlock } from '@hammoc/shared';
import { SessionBufferManager } from '../sessionBufferManager.js';

const SID = 'session-1';
const SLUG = 'proj';

let tsCounter = 0;
const ts = () => new Date(Date.UTC(2026, 9, 1, 0, 0, tsCounter++)).toISOString();
const user = (uuid: string, parent: string | null, text = `u-${uuid}`, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ uuid, parentUuid: parent, type: 'user', timestamp: ts(), message: { role: 'user', content: text }, ...extra });
const asst = (uuid: string, parent: string | null, text = `a-${uuid}`) =>
  JSON.stringify({
    uuid, parentUuid: parent, type: 'assistant', timestamp: ts(),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
const queueOp = () => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(), content: 'queued' });
const lines = (...ls: string[]) => ls.map((l) => `${l}\n`).join('');

describe('ClaudeTranscriptCache', () => {
  let dir: string;
  let file: string;
  const mgr = new SessionBufferManager();

  const write = (content: string | Buffer) => fs.writeFile(file, content);
  const append = (content: string | Buffer) => fs.appendFile(file, content);

  /**
   * Full parse (bypass) vs cache path, as raw records AND through the reload
   * pipeline. Reference first, so a cache that corrupted shared records would be
   * caught by the next call's comparison against a fresh parse.
   */
  async function expectEquivalent(branchSelections?: Record<string, number>): Promise<TranscriptReadStats> {
    claudeTranscriptCache.bypass = true;
    const refRecords = await claudeTranscriptCache.getRecords(file);
    const refView = await mgr.reloadFromJSONL(SID, SLUG, branchSelections);
    claudeTranscriptCache.bypass = false;

    const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
    const records = await claudeTranscriptCache.getRecords(file, stats);
    expect(records).toEqual(refRecords);
    expect(records).toEqual(await parseJSONLFile(file));
    const view = await mgr.reloadFromJSONL(SID, SLUG, branchSelections);
    expect(view).toEqual(refView);
    return stats;
  }

  beforeEach(async () => {
    tsCounter = 0;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-tcache-'));
    file = path.join(dir, `${SID}.jsonl`);
    currentFile = file;
    claudeTranscriptCache.bypass = false;
    claudeTranscriptCache.invalidate(file);
  });

  afterEach(async () => {
    claudeTranscriptCache.invalidate(file);
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe('append', () => {
    it('stays equal to the full parse across repeated appends, reading only the appended bytes', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      expect((await expectEquivalent()).outcome).toBe('build');

      for (let turn = 2; turn <= 5; turn++) {
        const added = lines(user(`u${turn}`, `a${turn - 1}`), asst(`a${turn}`, `u${turn}`));
        await append(added);
        const stats = await expectEquivalent();
        expect(stats.outcome).toBe('hit');
        // Appended range + head/tail fingerprints (16 bytes each in this suite).
        expect(stats.bytesRead).toBeGreaterThanOrEqual(Buffer.byteLength(added));
        expect(stats.bytesRead).toBeLessThanOrEqual(Buffer.byteLength(added) + 32);
      }
    });

    it('re-reads nothing but fingerprints when the file did not change', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      await expectEquivalent();
      const stats = await expectEquivalent();
      expect(stats).toEqual({ outcome: 'hit', bytesRead: 32, copyBytesRead: 0 });
    });
  });

  describe('unterminated last line', () => {
    it('(a) a truncated JSON tail is left out, then counted once its newline lands', async () => {
      const last = asst('a2', 'u2');
      await write(lines(user('u1', null), asst('a1', 'u1'), user('u2', 'a1')) + last.slice(0, 20));
      await expectEquivalent();
      await append(last.slice(20));
      await expectEquivalent(); // complete JSON, still no newline
      await append(`\n${user('u3', 'a2')}\n`);
      expect((await expectEquivalent()).outcome).toBe('hit');
    });

    it('(b) a complete record without a newline is included provisionally and keeps its line slot', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')) + queueOp()); // uuid-less, no newline
      const first = await claudeTranscriptCache.getRecords(file);
      expect(first.at(-1)?.uuid).toBe('__line-2');
      await expectEquivalent();
      await append(`\n${queueOp()}\n${user('u2', 'a1')}`);
      await expectEquivalent();
      await append('\n');
      await expectEquivalent();
    });

    it('splits a multibyte character across reads and chunks without corruption', async () => {
      const text = '한글 가나다 🎉 emoji 測試';
      await write(lines(user('u1', null, text)));
      await expectEquivalent();
      const next = Buffer.from(`${asst('a1', 'u1', `${text} ✓`)}\n`);
      const cut = next.indexOf(Buffer.from('🎉')) + 2; // mid-emoji (4-byte sequence)
      await append(next.subarray(0, cut));
      await expectEquivalent();
      await append(next.subarray(cut));
      expect((await expectEquivalent()).outcome).toBe('hit');
    });
  });

  describe('rewrites', () => {
    it('rebuilds when the file shrinks below the consumed offset', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1'), user('u2', 'a1')));
      await expectEquivalent();
      await write(lines(user('u1', null)));
      expect((await expectEquivalent()).outcome).toBe('rebuild');
    });

    it('rebuilds on a same-size overwrite (tail fingerprint)', async () => {
      const original = lines(user('u1', null), asst('a1', 'u1', 'AAAA'));
      await write(original);
      await expectEquivalent();
      await write(original.replace('AAAA', 'BBBB')); // same byte length, last line differs
      expect((await expectEquivalent()).outcome).toBe('rebuild');
    });

    it('rebuilds on a larger overwrite that changes the consumed tail', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1', 'first')));
      await expectEquivalent();
      await write(lines(user('u1', null), asst('a1', 'u1', 'rewritten-longer'), user('u2', 'a1')));
      expect((await expectEquivalent()).outcome).toBe('rebuild');
    });

    it('rebuilds when only the head changed (head fingerprint)', async () => {
      // The change must fall inside the head window (16 bytes here) — a change
      // only in the middle of the file is the documented undetected case.
      const first = (tag: string) => JSON.stringify({ tag, uuid: 'u1', parentUuid: null, type: 'user', timestamp: ts(), message: { role: 'user', content: 'x' } });
      const tail = lines(asst('a1', 'u1'), user('u2', 'a1'));
      await write(lines(first('XXXX')) + tail);
      await expectEquivalent();
      await write(lines(first('YYYY')) + tail);
      expect((await expectEquivalent()).outcome).toBe('rebuild');
    });

    // The rewind cleanup drops an empty user line near the end, then the resumed
    // SDK appends a new turn. Explicit invalidation is the primary guard; the
    // fingerprint must catch it on its own as well.
    const emptyUser = JSON.stringify({ uuid: 'e1', parentUuid: 'a1', type: 'user', timestamp: '2026-10-01T00:00:30.000Z', message: { role: 'user', content: [{ type: 'text', text: '' }] } });

    it.each([
      ['explicit invalidation', true],
      ['fingerprint only', false],
    ])('rewind cleanup rewrite + new turn: %s', async (_label, explicit) => {
      const head = lines(user('u1', null), asst('a1', 'u1'));
      await write(head + lines(emptyUser));
      await expectEquivalent();
      await write(head + lines(user('u2', 'a1'), asst('a2', 'u2')));
      if (explicit) claudeTranscriptCache.invalidate(file);
      const stats = await expectEquivalent();
      expect(stats.outcome).toBe(explicit ? 'build' : 'rebuild');
    });

    it('answers [] once the file is deleted and drops the entry', async () => {
      await write(lines(user('u1', null)));
      await expectEquivalent();
      expect(claudeTranscriptCache.size).toBeGreaterThan(0);
      await fs.rm(file);
      const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      expect(await claudeTranscriptCache.getRecords(file, stats)).toEqual([]);
      expect(stats.outcome).toBe('missing');
      expect(claudeTranscriptCache.size).toBe(0);
    });
  });

  describe('line numbering (uuid-less records)', () => {
    it('matches the full parse with unparseable, whitespace-only and CR lines in the appended range', async () => {
      await write(lines(queueOp(), user('u1', null)));
      await expectEquivalent();
      await append(lines('{not json', '   ', '\r', queueOp(), asst('a1', 'u1'), '', queueOp()));
      await append('\n\n');
      await expectEquivalent();
      await append(lines(queueOp()));
      const records = await claudeTranscriptCache.getRecords(file);
      expect(records.filter((r) => r.uuid.startsWith('__line-')).map((r) => r.uuid)).toEqual(
        (await parseJSONLFile(file)).filter((r) => r.uuid.startsWith('__line-')).map((r) => r.uuid),
      );
      await expectEquivalent();
    });

    it('follows the full parse leading trim: BOM and whitespace-only lines before the first record', async () => {
      await write(`\uFEFF \n\t\n  ${queueOp()}\n`);
      await expectEquivalent();
      await append(lines(queueOp()));
      await expectEquivalent();
    });

    it('follows the full parse trailing trim on the last non-blank line', async () => {
      // NBSP is JS whitespace but not JSON whitespace: the full parse keeps this
      // record only while it is the file's last non-blank line.
      await write(`${user('u1', null)}\u00A0\n`);
      expect(await claudeTranscriptCache.getRecords(file)).toHaveLength(1);
      await expectEquivalent();
      await append('  \n');
      await expectEquivalent();
      await append(lines(user('u2', null)));
      await expectEquivalent();
    });
  });

  describe('tree-level cases', () => {
    it('compact boundary appended after a built cache re-parents the same way', async () => {
      await write(lines(user('r1', null), asst('ra1', 'r1'), user('cmd', 'ra1', '<command-name>/compact</command-name>')));
      await expectEquivalent();
      await append(lines(
        JSON.stringify({ uuid: 'cb', parentUuid: null, type: 'system', subtype: 'compact_boundary', timestamp: ts(), content: 'Conversation compacted' }),
        user('summary', 'cb', 'This session is being continued from a previous conversation'),
        // SDK resumes from the file's last line, so post-compact dialogue hangs off
        // the pre-compact tree — repairPostCompactParenting moves it under the summary.
        user('p1', 'cmd', 'after compact'),
        asst('pa1', 'p1'),
      ));
      await expectEquivalent();
      await append(lines(user('p2', 'pa1'), asst('pa2', 'p2')));
      await expectEquivalent();
    });

    it('edit-resend sibling branches: default and explicit selections', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1'), user('u2', 'a1', 'original'), asst('a2', 'u2')));
      await expectEquivalent();
      await append(lines(user('u2b', 'a1', 'edited'), asst('a2b', 'u2b')));
      await expectEquivalent();
      await expectEquivalent({ a1: 0 });
      await expectEquivalent({ a1: 1 });
    });
  });

  describe('fallback and serialization', () => {
    it('a fault inside the cache path answers from the full parse without throwing', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      await expectEquivalent();
      await append(lines(user('u2', 'a1')));
      const spy = vi
        .spyOn(claudeTranscriptCache as unknown as { consume: () => Promise<Buffer> }, 'consume')
        .mockRejectedValueOnce(new Error('EBUSY: injected'));
      const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      await expect(claudeTranscriptCache.getRecords(file, stats)).resolves.toEqual(await parseJSONLFile(file));
      expect(stats.outcome).toBe('fallback');
      spy.mockRestore();
      expect((await expectEquivalent()).outcome).toBe('build'); // entry was dropped
    });

    it('serializes concurrent calls on one transcript — both equal, the second reads no appended bytes', async () => {
      await write(lines(user('u1', null)));
      await expectEquivalent();
      await append(lines(asst('a1', 'u1'), user('u2', 'a1')));
      const s1: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      const s2: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      const [r1, r2] = await Promise.all([
        claudeTranscriptCache.getRecords(file, s1),
        claudeTranscriptCache.getRecords(file, s2),
      ]);
      const ref = await parseJSONLFile(file);
      expect(r1).toEqual(ref);
      expect(r2).toEqual(ref);
      expect(s2.bytesRead).toBe(32); // fingerprints only — the first call already consumed the append
    });

    it('hands out a fresh array each call', async () => {
      await write(lines(user('u1', null), asst('a1', 'u1')));
      const a = await claudeTranscriptCache.getRecords(file);
      a.push(a[0]);
      a.length = 0;
      await expectEquivalent();
    });

    it('bypass answers with a plain full parse', async () => {
      await write(lines(user('u1', null)));
      claudeTranscriptCache.bypass = true;
      const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      expect(await claudeTranscriptCache.getRecords(file, stats)).toEqual(await parseJSONLFile(file));
      expect(stats.outcome).toBe('bypass');
      // Story 66.4: counted from the parse's own reads (a join waiting on it reports them).
      expect(stats.bytesRead).toBe((await fs.stat(file)).size);
      claudeTranscriptCache.bypass = false;
    });

    it('an invalidation during an in-flight read is not undone by that read', async () => {
      await write(lines(user('u1', null)));
      const pending = claudeTranscriptCache.getRecords(file);
      claudeTranscriptCache.invalidate(file);
      await pending;
      const stats = await expectEquivalent();
      expect(stats.outcome).toBe('build');
    });

    it('evicts least-recently-used entries beyond the cap', async () => {
      const cache = new ClaudeTranscriptCache({ maxEntries: 2 });
      const files = await Promise.all(['x', 'y', 'z'].map(async (n) => {
        const f = path.join(dir, `${n}.jsonl`);
        await fs.writeFile(f, lines(user(n, null)));
        return f;
      }));
      for (const f of files) await cache.getRecords(f);
      expect(cache.size).toBe(2);
      const stats: TranscriptReadStats = { outcome: 'hit', bytesRead: 0 };
      await cache.getRecords(files[0], stats);
      expect(stats.outcome).toBe('build'); // x was the oldest — evicted
    });

    it('evicts least-recently-used entries beyond the size budget, keeping the newest even alone over it', async () => {
      const big = 'x'.repeat(400);
      const cache = new ClaudeTranscriptCache({ maxRetainedChars: 1300 });
      const files = await Promise.all(['p', 'q', 'r'].map(async (n) => {
        const f = path.join(dir, `${n}.jsonl`);
        await fs.writeFile(f, lines(user(n, null, big)));
        return f;
      }));
      for (const f of files) await cache.getRecords(f);
      expect(cache.size).toBe(2); // ~520 chars each — a third would pass 1300
      const huge = path.join(dir, 'huge.jsonl');
      await fs.writeFile(huge, lines(user('h', null, 'y'.repeat(2000))));
      await cache.getRecords(huge);
      expect(cache.size).toBe(1);
      const stats: TranscriptReadStats = { outcome: 'build', bytesRead: 0 };
      await cache.getRecords(huge, stats);
      expect(stats.outcome).toBe('hit');
    });
  });

  describe('unread payloads', () => {
    const IMG = 'A'.repeat(5000);
    const toolResultWithImage = (uuid: string, parent: string) => JSON.stringify({
      uuid, parentUuid: parent, type: 'user', timestamp: ts(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [
        { type: 'text', text: 'read ok' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMG } },
      ] }] },
      toolUseResult: { type: 'image', file: { base64: IMG, type: 'image/png', originalSize: 9 } },
    });
    const attachment = (uuid: string) => JSON.stringify({
      uuid, parentUuid: null, type: 'user', timestamp: ts(),
      message: { role: 'user', content: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMG } },
      ] },
    });
    const blob = JSON.stringify({ type: 'api-request-blob', sessionId: SID, hash: 'h1', message: { role: 'user', content: [{ type: 'text', text: IMG }] } });

    it('drops tool-result image bytes, their structured copy and request blobs — and only those', async () => {
      await write(lines(attachment('u1'), asst('a1', 'u1'), toolResultWithImage('u2', 'a1'), blob));
      const records = await parseJSONLFile(file);
      expect(records).toHaveLength(4); // nothing removed as a record
      const [att, , tr, bl] = records;
      expect((att.message!.content[1] as ImageContentBlock).source.data).toBe(IMG); // a user's attachment is kept
      const inner = (tr.message!.content[0] as ToolResultContentBlock).content as unknown[];
      expect(inner[0]).toEqual({ type: 'text', text: 'read ok' });
      expect(inner[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png' } });
      expect(tr.toolUseResult).toEqual({ type: 'image', file: { type: 'image/png', originalSize: 9 } });
      expect(bl.message).toBeUndefined();
      expect(bl.uuid).toBe('__line-3'); // still takes its line slot
      expect(await new ClaudeTranscriptCache({ readChunkBytes: 7 }).getRecords(file)).toEqual(records);
    });

    it('counts only what the records keep toward the size budget', async () => {
      const cache = new ClaudeTranscriptCache({ maxRetainedChars: 4000 });
      const a = path.join(dir, 'a.jsonl');
      const b = path.join(dir, 'b.jsonl');
      await fs.writeFile(a, lines(toolResultWithImage('u1', 'a0'), blob));
      await fs.writeFile(b, lines(toolResultWithImage('u2', 'a0'), blob));
      await cache.getRecords(a);
      await cache.getRecords(b);
      expect(cache.size).toBe(2); // each file is 15KB+, but keeps well under 2000 chars
    });
  });
});

describe('SessionService rewind cleanup invalidates the transcript cache', () => {
  it('drops the entry when the cleanup actually rewrites the file', async () => {
    const { SessionService } = await vi.importActual<typeof import('../sessionService.js')>('../sessionService.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-rewind-'));
    try {
      const svc = new SessionService({ claudeProjectsDir: root });
      const projectPath = path.join(root, 'work');
      const sessionsDir = svc.getSessionsDir(projectPath);
      await fs.mkdir(sessionsDir, { recursive: true });
      const jsonl = path.join(sessionsDir, 'sid.jsonl');
      const empty = JSON.stringify({ type: 'user', uuid: 'e', message: { role: 'user', content: [{ type: 'text', text: '' }] } });
      await fs.writeFile(jsonl, lines(user('u1', null), empty));
      await fs.writeFile(path.join(sessionsDir, 'sid.rewind-dirty'), '');
      const spy = vi.spyOn(claudeTranscriptCache, 'invalidate');
      expect(svc.cleanRewindDirty(projectPath, 'sid')).toBe(true);
      expect(spy).toHaveBeenCalledWith(jsonl);
      spy.mockRestore();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
